import { randomUUID } from "node:crypto";
import { Context, Data, Effect, Layer } from "effect";
import type { MavFareInfo } from "./types.js";

const MAV_API_BASE = "https://jegy-a.mav.hu/IK_API_PROD/api";
const ADULT_KEY = "HU_44_025-065";

export class MavFeedError extends Data.TaggedError("MavFeedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface MavFeedShape {
  readonly fetchFaresForPair: (
    fromStationCode: string,
    toStationCode: string,
    when?: Date,
  ) => Effect.Effect<ReadonlyMap<string, MavFareInfo>, MavFeedError>;
}

export class MavFeed extends Context.Service<MavFeed, MavFeedShape>()("@transit/server/MavFeed") {}

interface RawMavOfferResp {
  route?: Array<{
    travelClasses?: Array<{
      price?: { amount?: number };
    }>;
    details?: {
      routes?: Array<{
        trainDetails?: {
          trainNumber?: string;
          trainKind?: { name?: string };
          fullness?: string;
          placeReservationNeeded?: boolean;
        };
        placeReservationNeeded?: boolean;
      }>;
    };
  }>;
}

export const MavFeedLive: Layer.Layer<MavFeed> = Layer.sync(MavFeed, () => {
  const sessionId = randomUUID();
  const cache = new Map<string, { fares: Map<string, MavFareInfo>; fetchedAtMs: number }>();

  return {
    fetchFaresForPair: (fromStationCode, toStationCode, when = new Date()) =>
      Effect.gen(function* () {
        const hourBucket = Math.floor(when.getTime() / (2 * 3600_000));
        const cacheKey = `${fromStationCode}->${toStationCode}:${hourBucket}`;
        const cached = cache.get(cacheKey);
        if (cached && Date.now() - cached.fetchedAtMs < 600_000) {
          return cached.fares;
        }

        const resp = yield* Effect.tryPromise({
          try: async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 12_000);
            try {
              const res = await fetch(`${MAV_API_BASE}/OfferRequestApi/GetOfferRequest`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Accept: "application/json, text/plain, */*",
                  Language: "hu",
                  UserSessionId: `"${sessionId}"`,
                  Origin: "https://jegy.mav.hu",
                  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
                },
                body: JSON.stringify({
                  offerkind: "InternalTicket",
                  startStationCode: fromStationCode,
                  innerStationsCodes: [],
                  endStationCode: toStationCode,
                  modalities: [],
                  passangers: [
                    {
                      passengerCount: 1,
                      customerTypeKey: ADULT_KEY,
                      customerDiscountsKeys: [],
                      passengerId: 1,
                    },
                  ],
                  isOneWayTicket: true,
                  isTravelEndTime: false,
                  isReturnTravelEndTime: false,
                  isSupplementaryTicketsOnly: false,
                  hasHungaryPass: false,
                  travelStartDate: when.toISOString(),
                  selectedServices: [],
                  selectedSearchServices: [],
                  eszkozSzamok: [],
                }),
                signal: controller.signal,
              });
              if (!res.ok) throw new Error(`MÁV ELVIRA HTTP ${res.status}`);
              return (await res.json()) as RawMavOfferResp;
            } finally {
              clearTimeout(timer);
            }
          },
          catch: (cause) =>
            new MavFeedError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });

        const fares = new Map<string, MavFareInfo>();
        for (const r of resp.route ?? []) {
          const fareHuf = r.travelClasses?.[0]?.price?.amount ?? null;
          for (const leg of r.details?.routes ?? []) {
            const td = leg.trainDetails;
            const num = td?.trainNumber?.replace(/\D/g, "");
            if (!num) continue;
            const trainKind = td?.trainKind?.name ?? null;
            const reservationRequired =
              Boolean(td?.placeReservationNeeded) ||
              Boolean(leg.placeReservationNeeded) ||
              Boolean(trainKind?.toLowerCase().includes("intercity"));
            const fullness = td?.fullness && td.fullness !== "Unknown" ? td.fullness : null;

            const existing = fares.get(num);
            if (!existing || (fareHuf !== null && existing.fareHuf === null)) {
              fares.set(num, {
                trainNumber: num,
                fareHuf,
                reservationRequired,
                fullness,
                trainKind,
              });
            }
          }
        }

        cache.set(cacheKey, { fares, fetchedAtMs: Date.now() });
        if (cache.size > 32) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        return fares;
      }),
  };
});
