import { type BubiDockStatus, haversineMeters } from "@commute/shared";
import { Context, Data, Effect, Layer } from "effect";

const BUBI_INFO_URL = "https://gbfs.urbansharing.com/molbubi.hu/station_information.json";
const BUBI_STATUS_URL = "https://gbfs.urbansharing.com/molbubi.hu/station_status.json";

export class BubiFeedError extends Data.TaggedError("BubiFeedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface BubiStationRecord {
  readonly stationId: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly bikesAvailable: number;
  readonly docksAvailable: number;
  readonly lastUpdatedMs: number;
}

export interface BubiFeedShape {
  readonly fetchAllStations: () => Effect.Effect<ReadonlyArray<BubiStationRecord>, BubiFeedError>;
}

export class BubiFeed extends Context.Service<BubiFeed, BubiFeedShape>()(
  "@transit/server/BubiFeed",
) {}

interface RawStationInfo {
  station_id: string;
  name: string;
  lat: number;
  lon: number;
}

interface RawStationStatus {
  station_id: string;
  num_bikes_available: number;
  num_docks_available: number;
  last_reported?: number;
}

function fetchJson<T>(url: string): Effect.Effect<T, BubiFeedError> {
  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetch(url, {
          headers: {
            "User-Agent": "transit-runner/2.0",
            "Client-Identifier": "transit-runner",
          },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`MOL Bubi GBFS HTTP ${res.status}`);
        return (await res.json()) as T;
      } finally {
        clearTimeout(timer);
      }
    },
    catch: (cause) =>
      new BubiFeedError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });
}

export function findNearestBubiDocks(
  stations: ReadonlyArray<BubiStationRecord>,
  lat: number,
  lon: number,
  areaLabel: string,
  options?: {
    readonly maxMeters?: number;
    readonly limit?: number;
    readonly requireBikes?: boolean;
    readonly requireDocks?: boolean;
  },
): BubiDockStatus[] {
  const maxMeters = options?.maxMeters ?? 550;
  const limit = options?.limit ?? 3;
  return stations
    .map((s) => ({
      s,
      dist: haversineMeters(lat, lon, s.lat, s.lon),
    }))
    .filter(({ s, dist }) => {
      if (dist > maxMeters) return false;
      if (options?.requireBikes && s.bikesAvailable < 1) return false;
      if (options?.requireDocks && s.docksAvailable < 1) return false;
      return true;
    })
    .sort((a, b) => a.dist - b.dist)
    .slice(0, limit)
    .map(({ s, dist }) => ({
      stationId: s.stationId,
      name: s.name,
      areaLabel,
      lat: s.lat,
      lon: s.lon,
      bikesAvailable: s.bikesAvailable,
      docksAvailable: s.docksAvailable,
      walkMeters: Math.round(dist * 1.18),
      lastUpdatedMs: s.lastUpdatedMs,
    }));
}

export const BubiFeedLive: Layer.Layer<BubiFeed> = Layer.sync(BubiFeed, () => {
  let cachedInfo: RawStationInfo[] = [];
  let cachedAtMs = 0;

  return {
    fetchAllStations: () =>
      Effect.gen(function* () {
        const now = Date.now();
        if (cachedInfo.length === 0 || now - cachedAtMs > 3_600_000) {
          const infoResp = yield* fetchJson<{ data?: { stations?: RawStationInfo[] } }>(
            BUBI_INFO_URL,
          );
          cachedInfo = infoResp.data?.stations ?? [];
          cachedAtMs = now;
        }
        const statusResp = yield* fetchJson<{ data?: { stations?: RawStationStatus[] } }>(
          BUBI_STATUS_URL,
        );
        const statusMap = new Map<string, RawStationStatus>();
        for (const st of statusResp.data?.stations ?? []) {
          statusMap.set(st.station_id, st);
        }

        return cachedInfo.map((s): BubiStationRecord => {
          const st = statusMap.get(s.station_id);
          return {
            stationId: s.station_id,
            name: s.name,
            lat: s.lat,
            lon: s.lon,
            bikesAvailable: st?.num_bikes_available ?? 0,
            docksAvailable: st?.num_docks_available ?? 0,
            lastUpdatedMs: st?.last_reported ? st.last_reported * 1000 : now,
          };
        });
      }),
  };
});
