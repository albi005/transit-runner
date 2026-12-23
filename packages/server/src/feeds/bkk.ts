import type { CorridorAlert, VehicleMarker } from "@commute/shared";
import { Context, Data, Effect, Layer, Result } from "effect";
import { AppConfig } from "../config.js";
import type { BkkPrecisionEntry } from "./types.js";
import { normalizeMode } from "./types.js";

const BKK_BASE = "https://futar.bkk.hu/api/query/v1/ws/otp/api/where";

export class BkkFeedError extends Data.TaggedError("BkkFeedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface BkkOverlayBundle {
  readonly entries: ReadonlyArray<BkkPrecisionEntry>;
  readonly alerts: ReadonlyArray<CorridorAlert>;
}

export interface BkkFeedShape {
  readonly isEnabled: boolean;
  readonly fetchPrecisionForStops: (
    emmaStopIds: ReadonlyArray<string>,
  ) => Effect.Effect<BkkOverlayBundle, BkkFeedError>;
  readonly fetchVehiclesNear: (
    lat: number,
    lon: number,
    latSpan?: number,
    lonSpan?: number,
  ) => Effect.Effect<ReadonlyArray<VehicleMarker>, BkkFeedError>;
}

export class BkkFeed extends Context.Service<BkkFeed, BkkFeedShape>()("@transit/server/BkkFeed") {}

function fetchBkkJson<T>(apiKey: string, pathAndQuery: string): Effect.Effect<T, BkkFeedError> {
  return Effect.tryPromise({
    try: async () => {
      const sep = pathAndQuery.includes("?") ? "&" : "?";
      const url = `${BKK_BASE}/${pathAndQuery}${sep}key=${encodeURIComponent(apiKey)}&version=4&appVersion=transit-runner-2.0`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 11_000);
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "transit-runner/2.0" },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`BKK FUTÁR HTTP ${res.status}`);
        return (await res.json()) as T;
      } finally {
        clearTimeout(timer);
      }
    },
    catch: (cause) =>
      new BkkFeedError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });
}

interface BkkStopTimesResp {
  data?: {
    entry?: {
      stopId?: string;
      stopTimes?: Array<{
        tripId?: string;
        departureTime?: number;
        predictedDepartureTime?: number;
        arrivalTime?: number;
        predictedArrivalTime?: number;
      }>;
      alertIds?: string[];
    };
    references?: {
      trips?: Record<string, { routeId?: string }>;
      routes?: Record<string, { shortName?: string; type?: string }>;
      alerts?: Record<
        string,
        {
          id?: string;
          header?: { translations?: { hu?: string; en?: string } };
          description?: { translations?: { hu?: string; en?: string } };
          routeIds?: string[];
        }
      >;
    };
  };
}

interface BkkVehiclesResp {
  data?: {
    list?: Array<{
      vehicleId?: string;
      tripId?: string;
      routeId?: string;
      label?: string;
      status?: string;
      bearing?: number;
      speed?: number | null;
      lastUpdateTime?: number;
      location?: { lat?: number; lon?: number };
    }>;
    references?: {
      routes?: Record<string, { shortName?: string; type?: string }>;
    };
  };
}

export const BkkFeedLive: Layer.Layer<BkkFeed, never, AppConfig> = Layer.effect(
  BkkFeed,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const apiKey = config.bkkApiKey;

    if (!apiKey) {
      return {
        isEnabled: false,
        fetchPrecisionForStops: () => Effect.succeed({ entries: [], alerts: [] }),
        fetchVehiclesNear: () => Effect.succeed([]),
      };
    }

    const fetchPrecisionForStops: BkkFeedShape["fetchPrecisionForStops"] = (emmaStopIds) =>
      Effect.gen(function* () {
        // Deduplicate & convert BKK:xxxx -> BKK_xxxx, cap to 16 stops per batch
        const bkkIds = [
          ...new Set(
            emmaStopIds
              .filter((id) => id.startsWith("BKK:") || id.startsWith("BKK_"))
              .map((id) => id.replace(/^BKK:/, "BKK_")),
          ),
        ].slice(0, 16);

        if (bkkIds.length === 0) return { entries: [], alerts: [] };

        const stopResults = yield* Effect.all(
          bkkIds.map((stopId) =>
            fetchBkkJson<BkkStopTimesResp>(
              apiKey,
              `arrivals-and-departures-for-stop.json?stopId=${encodeURIComponent(stopId)}&minutesBefore=1&minutesAfter=75`,
            ).pipe(Effect.result),
          ),
          { concurrency: 5 },
        );

        const entries: BkkPrecisionEntry[] = [];
        const alertMap = new Map<string, CorridorAlert>();

        for (const res of stopResults) {
          if (Result.isFailure(res)) continue;
          const entry = res.success.data?.entry;
          const refs = res.success.data?.references;
          if (!entry?.stopId) continue;

          const normalizedStopId = entry.stopId.replace(/^BKK_/, "BKK:");

          for (const st of entry.stopTimes ?? []) {
            if (!st.tripId) continue;
            const schedSec = st.departureTime ?? st.arrivalTime;
            if (!schedSec) continue;
            const predSec = st.predictedDepartureTime ?? st.predictedArrivalTime ?? null;
            const tripRef = refs?.trips?.[st.tripId];
            const routeRef = tripRef?.routeId ? refs?.routes?.[tripRef.routeId] : undefined;

            entries.push({
              tripId: st.tripId.replace(/^BKK_/, "BKK:"),
              stopId: normalizedStopId,
              line: routeRef?.shortName ?? "",
              scheduledDepMs: schedSec * 1000,
              predictedDepMs: predSec ? predSec * 1000 : null,
              delaySec: predSec ? predSec - schedSec : 0,
              realTime: predSec !== null,
            });
          }

          for (const alertId of entry.alertIds ?? []) {
            if (alertMap.has(alertId)) continue;
            const alert = refs?.alerts?.[alertId];
            if (!alert) continue;
            const header =
              alert.header?.translations?.en ?? alert.header?.translations?.hu ?? "";
            const description =
              alert.description?.translations?.en ?? alert.description?.translations?.hu ?? "";
            if (!header) continue;
            const affectedLines = (alert.routeIds ?? [])
              .map((rid) => refs?.routes?.[rid]?.shortName)
              .filter((x): x is string => Boolean(x));
            alertMap.set(alertId, {
              id: `bkk-${alertId}`,
              source: "bkk",
              header: header.trim(),
              description: description.trim().slice(0, 320),
              affectedLines,
            });
          }
        }

        return {
          entries,
          alerts: [...alertMap.values()],
        };
      });

    const fetchVehiclesNear: BkkFeedShape["fetchVehiclesNear"] = (
      lat,
      lon,
      latSpan = 0.04,
      lonSpan = 0.06,
    ) =>
      Effect.gen(function* () {
        const resp = yield* fetchBkkJson<BkkVehiclesResp>(
          apiKey,
          `vehicles-for-location.json?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}&latSpan=${latSpan}&lonSpan=${lonSpan}`,
        );
        const list = resp.data?.list ?? [];
        const routes = resp.data?.references?.routes ?? {};
        const out: VehicleMarker[] = [];

        for (const v of list) {
          if (!v.vehicleId || !v.location?.lat || !v.location?.lon) continue;
          const route = v.routeId ? routes[v.routeId] : undefined;
          const line = route?.shortName ?? "";
          if (!line) continue;
          out.push({
            vehicleId: v.vehicleId.replace(/^BKK_/, "BKK:"),
            source: "bkk",
            agency: "BKK",
            mode: normalizeMode(route?.type),
            line,
            headsign: v.label ?? null,
            tripId: v.tripId ? v.tripId.replace(/^BKK_/, "BKK:") : null,
            lat: v.location.lat,
            lon: v.location.lon,
            speedKmh:
              typeof v.speed === "number" && Number.isFinite(v.speed)
                ? Math.round(v.speed * 3.6 * 10) / 10
                : null,
            heading: typeof v.bearing === "number" ? v.bearing : null,
            status: v.status ?? null,
            lastUpdatedMs: v.lastUpdateTime ? v.lastUpdateTime * 1000 : Date.now(),
            isStalled: false,
            stalledSeconds: 0,
          });
        }
        return out;
      });

    return {
      isEnabled: true,
      fetchPrecisionForStops,
      fetchVehiclesNear,
    };
  }),
);
