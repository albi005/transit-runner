import { randomUUID } from "node:crypto";
import { Context, Data, Effect, Layer } from "effect";
import type { MavFareInfo } from "./types.js";

const MAV_API_BASE = "https://jegy-a.mav.hu/IK_API_PROD/api";
const ADULT_KEY = "HU_44_025-065";
const STUDENT_YOUTH_KEY = "HU_107_018-025";
const HUNGARY_PASS_DISCOUNT = "HU_ORSZAGBERLET";

export class MavFeedError extends Data.TaggedError("MavFeedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface MavFareOptions {
  readonly when?: Date;
  readonly hasHungaryPass?: boolean;
  readonly hasStudentCard?: boolean;
}

export interface MavFeedShape {
  readonly fetchFaresForPair: (
    fromStationCode: string,
    toStationCode: string,
    options?: MavFareOptions,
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
    fetchFaresForPair: (fromStationCode, toStationCode, options = {}) =>
      Effect.gen(function* () {
        const when = options.when ?? new Date();
        const hasHungaryPass = Boolean(options.hasHungaryPass);
        const hasStudentCard = Boolean(options.hasStudentCard);

        const hourBucket = Math.floor(when.getTime() / (2 * 3600_000));
        const cacheKey = `${fromStationCode}->${toStationCode}:${hourBucket}:hp=${hasHungaryPass ? 1 : 0}:st=${hasStudentCard ? 1 : 0}`;
        const cached = cache.get(cacheKey);
        if (cached && Date.now() - cached.fetchedAtMs < 600_000) {
          return cached.fares;
        }

        const customerTypeKey = hasStudentCard ? STUDENT_YOUTH_KEY : ADULT_KEY;
        const customerDiscountsKeys = hasHungaryPass ? [HUNGARY_PASS_DISCOUNT] : [];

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
                      customerTypeKey,
                      customerDiscountsKeys,
                      passengerId: 1,
                    },
                  ],
                  isOneWayTicket: true,
                  isTravelEndTime: false,
                  isReturnTravelEndTime: false,
                  isSupplementaryTicketsOnly: false,
                  hasHungaryPass,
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
          const rawAmount = r.travelClasses?.[0]?.price?.amount;
          const fareHuf = typeof rawAmount === "number" ? rawAmount : null;

          for (const leg of r.details?.routes ?? []) {
            const td = leg.trainDetails;
            const num = td?.trainNumber?.replace(/\D/g, "");
            if (!num) continue;

            const trainKind = td?.trainKind?.name ?? null;
            const isIcKind = Boolean(
              trainKind && /intercity|eurocity|railjet/i.test(trainKind),
            );
            // With Hungary Pass, any non-zero amount from MÁV ELVIRA is a mandatory seat reservation/supplement
            const reservationRequired =
              Boolean(td?.placeReservationNeeded) ||
              Boolean(leg.placeReservationNeeded) ||
              isIcKind ||
              (hasHungaryPass && fareHuf !== null && fareHuf > 0);
            const fullness = td?.fullness && td.fullness !== "Unknown" ? td.fullness : null;

            const info: MavFareInfo = {
              trainNumber: num,
              fareHuf,
              reservationRequired,
              fullness,
              trainKind,
            };

            // Store both class-specific key (coupled IC vs gyorsvonat) and generic trainNumber fallback
            const classKey = `${num}:${isIcKind ? "ic" : "std"}`;
            if (!fares.has(classKey)) {
              fares.set(classKey, info);
            }
            const existing = fares.get(num);
            if (!existing || (isIcKind && !existing.reservationRequired)) {
              fares.set(num, info);
            }
          }
        }

        cache.set(cacheKey, { fares, fetchedAtMs: Date.now() });
        if (cache.size > 48) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        return fares;
      }),
  };
});
