import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import v8 from "node:v8";
import {
  type TransitMode,
  type VehicleMarker,
  encodePolyline,
  estimateUrbanWalkMeters,
  formatBudapestYmd,
  haversineMeters,
} from "@commute/shared";
import { Context, Effect, Layer, Ref, Schedule } from "effect";
import { AppConfig } from "../config.js";
import {
  type GtfsRtTripUpdate,
  decodeGtfsRtTripUpdates,
  decodeGtfsRtVehiclePositions,
  gtfsRtVehiclesToMarkers,
} from "./gtfs-rt.js";
import { RustRaptor } from "./rust-bridge.js";
import { parseCsvLine, readZipDirectory, streamZipLines } from "./zip-stream.js";

const BKK_GTFS_URL = "https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip";
const BKK_RT_TRIP_UPDATES_URL = "https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/TripUpdates.pb";
const BKK_RT_VEHICLES_URL = "https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/VehiclePositions.pb";
const GTFS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CACHE_VERSION = "v1";

export interface RaptorStop {
  readonly idx: number;
  readonly id: string; // e.g. "BKK:F01543"
  readonly rawId: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly parentStation: string | null;
  readonly platformCode: string | null;
}

export interface RaptorRouteInfo {
  readonly routeId: string;
  readonly shortName: string;
  readonly longName: string;
  readonly mode: TransitMode;
  readonly agencyName: string;
  readonly badgeBg: string;
  readonly badgeFg: string;
}

export interface RaptorPattern {
  readonly patternIdx: number;
  readonly routeId: string;
  readonly shortName: string;
  readonly mode: TransitMode;
  readonly agencyName: string;
  readonly badgeBg: string;
  readonly badgeFg: string;
  readonly stopCount: number;
  readonly tripCount: number;
  readonly stopIndices: Int32Array;
  readonly stopSequences: Int32Array;
  readonly tripIds: string[]; // "BKK:C0418310"
  readonly rawTripKeys: string[]; // "20261224|C0418310"
  readonly tripHeadsigns: string[];
  readonly tripShapeIds: string[];
  readonly schedArr: Int32Array; // length = tripCount * stopCount, epoch sec
  readonly schedDep: Int32Array; // length = tripCount * stopCount, epoch sec
  readonly rtArr: Int32Array; // live patched epoch sec
  readonly rtDep: Int32Array; // live patched epoch sec
  readonly tripRtMask: Uint8Array; // 0=sched, 1=rt-patched, 2=canceled
}

export interface SpatialGrid {
  readonly cellLat: number;
  readonly cellLon: number;
  readonly cells: Map<number, number[]>;
}

export interface RaptorTimetable {
  readonly compiledAtMs: number;
  readonly serviceDates: ReadonlyArray<string>; // YYYYMMDD[]
  readonly stops: ReadonlyArray<RaptorStop>;
  readonly stopIdToIdx: Map<string, number>;
  readonly routesById: Map<string, RaptorRouteInfo>;
  readonly patterns: ReadonlyArray<RaptorPattern>;
  readonly stopPatternOffset: Int32Array;
  readonly stopPatternId: Int32Array;
  readonly stopPatternPos: Int16Array;
  readonly footpathOffset: Int32Array;
  readonly footpathTo: Int32Array;
  readonly footpathDistM: Int16Array;
  readonly footpathBaseSec: Int16Array;
  readonly shapes: Map<string, Float32Array>; // flat [lat, lon, ...]
  readonly tripKeyLookup: Map<string, { patternIdx: number; tripIdx: number }>;
  readonly rawTripIdToRefs: Map<string, Array<{ patternIdx: number; tripIdx: number }>>;
  readonly grid: SpatialGrid;
  readonly totalTrips: number;
  readonly totalStopTimes: number;
}

export interface LocalTimetableStatus {
  readonly ready: boolean;
  readonly booting: boolean;
  readonly error: string | null;
  readonly stopsCount: number;
  readonly patternsCount: number;
  readonly tripsCount: number;
  readonly stopTimesCount: number;
  readonly shapesCount: number;
  readonly rtPatchedTrips: number;
  readonly rtVehiclesCount: number;
  readonly rtLastUpdatedMs: number | null;
  readonly compiledAtMs: number | null;
  readonly serviceDates: ReadonlyArray<string>;
}

export interface LocalTimetableShape {
  readonly getTimetable: () => Effect.Effect<RaptorTimetable | null>;
  readonly getTimetableForDate: (ymdCompact: string) => Effect.Effect<RaptorTimetable | null>;
  readonly getGtfsRtVehicles: () => Effect.Effect<ReadonlyArray<VehicleMarker>>;
  readonly getStatus: () => Effect.Effect<LocalTimetableStatus>;
}

export class LocalTimetable extends Context.Service<LocalTimetable, LocalTimetableShape>()(
  "@transit/server/LocalTimetable",
) {}

// ============================================================================
// Date, GTFS time, Spatial Grid, and Shape slicing helpers
// ============================================================================

/**
 * GTFS spec defines trip stop_times relative to "local noon minus 12 hours",
 * which keeps HH:MM:SS exact even across Europe/Budapest DST transitions.
 */
export function budapestServiceOriginEpochSec(ymdCompact: string): number {
  const y = Number.parseInt(ymdCompact.slice(0, 4), 10);
  const m = Number.parseInt(ymdCompact.slice(4, 6), 10);
  const d = Number.parseInt(ymdCompact.slice(6, 8), 10);
  const noonUtcMs = Date.UTC(y, m - 1, d, 12, 0, 0);
  const tzPart = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Budapest",
    timeZoneName: "shortOffset",
  })
    .formatToParts(new Date(noonUtcMs))
    .find((p) => p.type === "timeZoneName")?.value;
  const match = tzPart?.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  let offsetMin = 60;
  if (match) {
    const sign = match[1] === "-" ? -1 : 1;
    offsetMin = sign * (Number(match[2]) * 60 + Number(match[3] ?? "0"));
  }
  // Local noon in UTC epoch sec minus 12h (43200s)
  return Math.floor(noonUtcMs / 1000) - offsetMin * 60 - 43200;
}

export function shiftBudapestYmdCompact(baseEpochMs: number, deltaDays: number): string {
  const shifted = baseEpochMs + deltaDays * 86_400_000;
  return formatBudapestYmd(shifted).replaceAll("-", "");
}

function parseGtfsTimeSec(hms: string): number {
  const c1 = hms.indexOf(":");
  if (c1 <= 0) return -1;
  const c2 = hms.indexOf(":", c1 + 1);
  if (c2 <= c1) return -1;
  const h = Number.parseInt(hms.slice(0, c1), 10);
  const m = Number.parseInt(hms.slice(c1 + 1, c2), 10);
  const s = Number.parseInt(hms.slice(c2 + 1), 10);
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return -1;
  return h * 3600 + m * 60 + s;
}

function mapGtfsRouteType(routeTypeRaw: string, shortName: string): TransitMode {
  const code = Number.parseInt(routeTypeRaw, 10);
  if (code === 0 || code === 900) return "TRAM";
  if (code === 1 || (code >= 400 && code <= 405)) return "SUBWAY";
  if (code === 109 || /^H\d$/i.test(shortName)) return "SUBURBAN_RAILWAY";
  if (code === 2 || (code >= 100 && code <= 117)) return "RAIL";
  if (code >= 200 && code <= 209) return "COACH";
  return "BUS";
}

function defaultBadgeForMode(mode: TransitMode): { bg: string; fg: string } {
  switch (mode) {
    case "SUBWAY":
      return { bg: "#10B981", fg: "#FFFFFF" };
    case "TRAM":
      return { bg: "#FFD800", fg: "#111827" };
    case "RAIL":
      return { bg: "#2563EB", fg: "#FFFFFF" };
    case "SUBURBAN_RAILWAY":
      return { bg: "#821066", fg: "#FFFFFF" };
    case "COACH":
      return { bg: "#F59E0B", fg: "#111827" };
    default:
      return { bg: "#009EE3", fg: "#FFFFFF" };
  }
}

function cellHash(cx: number, cy: number): number {
  return cx * 100_000 + cy;
}

export function buildSpatialGrid(stops: ReadonlyArray<RaptorStop>): SpatialGrid {
  const cellLat = 0.0045; // ~500m
  const cellLon = 0.0065; // ~490m at 47.5N
  const cells = new Map<number, number[]>();
  for (let i = 0; i < stops.length; i++) {
    const cx = Math.floor(stops[i].lat / cellLat);
    const cy = Math.floor(stops[i].lon / cellLon);
    const key = cellHash(cx, cy);
    let bucket = cells.get(key);
    if (!bucket) {
      bucket = [];
      cells.set(key, bucket);
    }
    bucket.push(i);
  }
  return { cellLat, cellLon, cells };
}

export function findStopsInRadius(
  tt: Pick<RaptorTimetable, "stops" | "grid">,
  lat: number,
  lon: number,
  maxMeters: number,
): Array<{ stopIdx: number; distMeters: number }> {
  const { cellLat, cellLon, cells } = tt.grid;
  const rLat = Math.ceil(maxMeters / 480) + 1;
  const rLon = Math.ceil(maxMeters / 470) + 1;
  const cx0 = Math.floor(lat / cellLat);
  const cy0 = Math.floor(lon / cellLon);
  const hits: Array<{ stopIdx: number; distMeters: number }> = [];

  for (let dx = -rLat; dx <= rLat; dx++) {
    for (let dy = -rLon; dy <= rLon; dy++) {
      const bucket = cells.get(cellHash(cx0 + dx, cy0 + dy));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const idx = bucket[i];
        const s = tt.stops[idx];
        const d = haversineMeters(lat, lon, s.lat, s.lon);
        if (d <= maxMeters) {
          hits.push({ stopIdx: idx, distMeters: d });
        }
      }
    }
  }
  hits.sort((a, b) => a.distMeters - b.distMeters);
  return hits;
}

/**
 * Slices a shape polyline between boarding & alighting coordinates and returns
 * a Google-encoded polyline (precision 5) for crisp street-hugging MapLibre rendering.
 */
export function sliceShapeToPolyline(
  shapeFlat: Float32Array | undefined,
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): string | null {
  if (!shapeFlat || shapeFlat.length < 4) return null;
  const n = shapeFlat.length >> 1;
  let bestStart = 0;
  let bestStartDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const dLat = shapeFlat[i * 2] - fromLat;
    const dLon = shapeFlat[i * 2 + 1] - fromLon;
    const d2 = dLat * dLat + dLon * dLon;
    if (d2 < bestStartDist) {
      bestStartDist = d2;
      bestStart = i;
    }
  }

  let bestEnd = bestStart;
  let bestEndDist = Number.POSITIVE_INFINITY;
  for (let i = bestStart; i < n; i++) {
    const dLat = shapeFlat[i * 2] - toLat;
    const dLon = shapeFlat[i * 2 + 1] - toLon;
    const d2 = dLat * dLat + dLon * dLon;
    if (d2 < bestEndDist) {
      bestEndDist = d2;
      bestEnd = i;
    }
  }

  if (bestEnd <= bestStart) return null;
  const coords: Array<[number, number]> = [[fromLon, fromLat]];
  const step = bestEnd - bestStart > 90 ? Math.ceil((bestEnd - bestStart) / 80) : 1;
  for (let i = bestStart; i <= bestEnd; i += step) {
    coords.push([shapeFlat[i * 2 + 1], shapeFlat[i * 2]]);
  }
  coords.push([toLon, toLat]);
  return encodePolyline(coords);
}

// ============================================================================
// Streaming BKK GTFS Compiler
// ============================================================================

async function compileBkkGtfsFromZip(
  zipPath: string,
  serviceDates: ReadonlyArray<string>,
): Promise<RaptorTimetable> {
  const entries = readZipDirectory(zipPath);
  const dateSet = new Set(serviceDates);

  // 1. Parse calendar_dates.txt -> map service_id to active YYYYMMDD[]
  const serviceToDates = new Map<string, string[]>();
  let hdrMap: Record<string, number> = {};
  await streamZipLines(zipPath, entries, "calendar_dates.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      return;
    }
    const cols = parseCsvLine(line);
    const date = cols[hdrMap.date];
    const exType = cols[hdrMap.exception_type];
    if (exType !== "1" || !date || !dateSet.has(date)) return;
    const sid = cols[hdrMap.service_id];
    if (!sid) return;
    let list = serviceToDates.get(sid);
    if (!list) {
      list = [];
      serviceToDates.set(sid, list);
    }
    list.push(date);
  });

  // 2. Parse stops.txt
  const stops: RaptorStop[] = [];
  const rawStopToIdx = new Map<string, number>();
  const stopIdToIdx = new Map<string, number>();
  await streamZipLines(zipPath, entries, "stops.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      return;
    }
    const cols = parseCsvLine(line);
    const rawId = cols[hdrMap.stop_id];
    const name = cols[hdrMap.stop_name] || rawId;
    const lat = Number.parseFloat(cols[hdrMap.stop_lat] ?? "");
    const lon = Number.parseFloat(cols[hdrMap.stop_lon] ?? "");
    if (!rawId || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const locType = cols[hdrMap.location_type];
    // Skip non-boardable station entrances (location_type=2), keep platforms/stops (0/empty)
    if (locType === "2" || locType === "3") return;
    const stopIdx = stops.length;
    const fullId = `BKK:${rawId}`;
    const parent = cols[hdrMap.parent_station] || null;
    stops.push({
      idx: stopIdx,
      id: fullId,
      rawId,
      name,
      lat,
      lon,
      parentStation: parent ? `BKK:${parent}` : null,
      platformCode: null,
    });
    rawStopToIdx.set(rawId, stopIdx);
    stopIdToIdx.set(fullId, stopIdx);
  });

  // 3. Parse routes.txt
  const routesById = new Map<string, RaptorRouteInfo>();
  await streamZipLines(zipPath, entries, "routes.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      return;
    }
    const cols = parseCsvLine(line);
    const routeId = cols[hdrMap.route_id];
    if (!routeId) return;
    const shortName = cols[hdrMap.route_short_name] || cols[hdrMap.route_long_name] || routeId;
    const longName = cols[hdrMap.route_long_name] || cols[hdrMap.route_desc] || "";
    const mode = mapGtfsRouteType(cols[hdrMap.route_type] ?? "3", shortName);
    const def = defaultBadgeForMode(mode);
    const rawBg = (cols[hdrMap.route_color] ?? "").trim();
    const rawFg = (cols[hdrMap.route_text_color] ?? "").trim();
    routesById.set(routeId, {
      routeId,
      shortName,
      longName,
      mode,
      agencyName: mode === "SUBURBAN_RAILWAY" ? "MÁV-HÉV" : "BKK",
      badgeBg: rawBg.length === 6 ? `#${rawBg}` : def.bg,
      badgeFg: rawFg.length === 6 ? `#${rawFg}` : def.fg,
    });
  });

  // 4. Parse pathways.txt (exact BKK metro underpass / escalator times)
  const explicitPathways = new Map<number, Map<number, { distM: number; sec: number }>>();
  await streamZipLines(zipPath, entries, "pathways.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      return;
    }
    const cols = parseCsvLine(line);
    const fromIdx = rawStopToIdx.get(cols[hdrMap.from_stop_id] ?? "");
    const toIdx = rawStopToIdx.get(cols[hdrMap.to_stop_id] ?? "");
    if (fromIdx === undefined || toIdx === undefined || fromIdx === toIdx) return;
    const sec = Math.max(30, Number.parseInt(cols[hdrMap.traversal_time] ?? "60", 10) || 60);
    const distM = Math.max(
      25,
      estimateUrbanWalkMeters(
        stops[fromIdx].lat,
        stops[fromIdx].lon,
        stops[toIdx].lat,
        stops[toIdx].lon,
      ),
    );
    const addEdge = (a: number, b: number) => {
      let m = explicitPathways.get(a);
      if (!m) {
        m = new Map();
        explicitPathways.set(a, m);
      }
      const prev = m.get(b);
      if (!prev || sec < prev.sec) m.set(b, { distM, sec });
    };
    addEdge(fromIdx, toIdx);
    if (cols[hdrMap.is_bidirectional] === "1") addEdge(toIdx, fromIdx);
  });

  // 5. Parse trips.txt -> keep only trips active on serviceDates
  interface ActiveTripMeta {
    readonly rawTripId: string;
    readonly routeId: string;
    readonly headsign: string;
    readonly shapeId: string;
    readonly dates: string[];
  }
  const activeTrips = new Map<string, ActiveTripMeta>();
  const neededShapes = new Set<string>();
  await streamZipLines(zipPath, entries, "trips.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      return;
    }
    const cols = parseCsvLine(line);
    const sid = cols[hdrMap.service_id];
    const dates = sid ? serviceToDates.get(sid) : undefined;
    if (!dates || dates.length === 0) return;
    const rawTripId = cols[hdrMap.trip_id];
    const routeId = cols[hdrMap.route_id];
    if (!rawTripId || !routeId) return;
    const shapeId = cols[hdrMap.shape_id] ?? "";
    if (shapeId) neededShapes.add(shapeId);
    activeTrips.set(rawTripId, {
      rawTripId,
      routeId,
      headsign: cols[hdrMap.trip_headsign] ?? "",
      shapeId,
      dates,
    });
  });

  // 6. Stream stop_times.txt (510 MB uncompressed -> filtered on the fly!)
  // Accumulate flat arrays per active trip (sorted in GTFS stop_times usually, verify seq order)
  interface TripStopList {
    stops: number[];
    seqs: number[];
    arr: number[];
    dep: number[];
    needsSort: boolean;
    lastSeq: number;
  }
  const tripStops = new Map<string, TripStopList>();
  let colTripId = 0;
  let colStopId = 1;
  let colArr = 2;
  let colDep = 3;
  let colSeq = 4;

  await streamZipLines(zipPath, entries, "stop_times.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      colTripId = hdrMap.trip_id ?? 0;
      colStopId = hdrMap.stop_id ?? 1;
      colArr = hdrMap.arrival_time ?? 2;
      colDep = hdrMap.departure_time ?? 3;
      colSeq = hdrMap.stop_sequence ?? 4;
      return;
    }
    // Ultra-fast prefix check before splitting! trip_id is column 0 in BKK GTFS.
    if (colTripId === 0) {
      const c0 = line.indexOf(",");
      if (c0 <= 0) return;
      const tidQuick = line.slice(0, c0);
      if (!activeTrips.has(tidQuick)) return;
    }
    const cols = line.split(",");
    const rawTripId = cols[colTripId];
    if (!activeTrips.has(rawTripId)) return;
    const stopIdx = rawStopToIdx.get(cols[colStopId]);
    if (stopIdx === undefined) return;
    const arrSec = parseGtfsTimeSec(cols[colArr]);
    const depSec = parseGtfsTimeSec(cols[colDep]);
    if (arrSec < 0 || depSec < 0) return;
    const seq = Number.parseInt(cols[colSeq], 10) || 0;

    let entry = tripStops.get(rawTripId);
    if (!entry) {
      entry = { stops: [], seqs: [], arr: [], dep: [], needsSort: false, lastSeq: -1 };
      tripStops.set(rawTripId, entry);
    }
    if (seq < entry.lastSeq) entry.needsSort = true;
    entry.lastSeq = seq;
    entry.stops.push(stopIdx);
    entry.seqs.push(seq);
    entry.arr.push(arrSec);
    entry.dep.push(depSec);
  });

  // 7. Precompute service-day origin epoch seconds
  const dateOriginEpoch = new Map<string, number>();
  for (const d of serviceDates) {
    dateOriginEpoch.set(d, budapestServiceOriginEpochSec(d));
  }

  // 8. Group active trip instances into RAPTOR Patterns
  interface TempTripInstance {
    readonly tripId: string;
    readonly rawTripKey: string;
    readonly headsign: string;
    readonly shapeId: string;
    readonly arrEpoch: number[];
    readonly depEpoch: number[];
    readonly firstDep: number;
  }
  interface TempPattern {
    readonly routeId: string;
    readonly stopIndices: number[];
    readonly stopSequences: number[];
    readonly trips: TempTripInstance[];
  }

  const patternBuckets = new Map<string, TempPattern>();

  for (const [rawTripId, st] of tripStops.entries()) {
    const meta = activeTrips.get(rawTripId);
    if (!meta || st.stops.length < 2) continue;

    let stopIndices = st.stops;
    let stopSeqs = st.seqs;
    let arrRel = st.arr;
    let depRel = st.dep;

    if (st.needsSort) {
      const order = st.seqs.map((_, i) => i).sort((a, b) => st.seqs[a] - st.seqs[b]);
      stopIndices = order.map((i) => st.stops[i]);
      stopSeqs = order.map((i) => st.seqs[i]);
      arrRel = order.map((i) => st.arr[i]);
      depRel = order.map((i) => st.dep[i]);
    }

    const patKey = `${meta.routeId}|${stopIndices.join(",")}`;
    let pat = patternBuckets.get(patKey);
    if (!pat) {
      pat = {
        routeId: meta.routeId,
        stopIndices,
        stopSequences: stopSeqs,
        trips: [],
      };
      patternBuckets.set(patKey, pat);
    }

    const fullTripId = `BKK:${rawTripId}`;
    for (const ymd of meta.dates) {
      const baseEpoch = dateOriginEpoch.get(ymd)!;
      const arrEpoch = new Array<number>(stopIndices.length);
      const depEpoch = new Array<number>(stopIndices.length);
      for (let i = 0; i < stopIndices.length; i++) {
        arrEpoch[i] = baseEpoch + arrRel[i];
        depEpoch[i] = baseEpoch + depRel[i];
      }
      pat.trips.push({
        tripId: fullTripId,
        rawTripKey: `${ymd}|${rawTripId}`,
        headsign: meta.headsign,
        shapeId: meta.shapeId,
        arrEpoch,
        depEpoch,
        firstDep: depEpoch[0],
      });
    }
  }
  tripStops.clear();

  // 9. Compile Patterns into compact TypedArrays + build stop->pattern CSR & trip lookups
  const patterns: RaptorPattern[] = [];
  const stopPatternBuckets: Array<Array<{ patIdx: number; pos: number }>> = Array.from(
    { length: stops.length },
    () => [],
  );
  const tripKeyLookup = new Map<string, { patternIdx: number; tripIdx: number }>();
  const rawTripIdToRefs = new Map<string, Array<{ patternIdx: number; tripIdx: number }>>();
  let totalTrips = 0;
  let totalStopTimes = 0;

  for (const temp of patternBuckets.values()) {
    temp.trips.sort((a, b) => a.firstDep - b.firstDep);
    const patIdx = patterns.length;
    const S = temp.stopIndices.length;
    const T = temp.trips.length;
    const route = routesById.get(temp.routeId);
    const mode = route?.mode ?? "BUS";
    const def = defaultBadgeForMode(mode);

    const stopIndices = Int32Array.from(temp.stopIndices);
    const stopSequences = Int32Array.from(temp.stopSequences);
    const schedArr = new Int32Array(T * S);
    const schedDep = new Int32Array(T * S);
    const tripIds = new Array<string>(T);
    const rawTripKeys = new Array<string>(T);
    const tripHeadsigns = new Array<string>(T);
    const tripShapeIds = new Array<string>(T);

    for (let t = 0; t < T; t++) {
      const tr = temp.trips[t];
      tripIds[t] = tr.tripId;
      rawTripKeys[t] = tr.rawTripKey;
      tripHeadsigns[t] = tr.headsign;
      tripShapeIds[t] = tr.shapeId;
      const off = t * S;
      for (let s = 0; s < S; s++) {
        schedArr[off + s] = tr.arrEpoch[s];
        schedDep[off + s] = tr.depEpoch[s];
      }

      const ref = { patternIdx: patIdx, tripIdx: t };
      tripKeyLookup.set(tr.rawTripKey, ref);
      const rawId = tr.rawTripKey.slice(tr.rawTripKey.indexOf("|") + 1);
      let refList = rawTripIdToRefs.get(rawId);
      if (!refList) {
        refList = [];
        rawTripIdToRefs.set(rawId, refList);
      }
      refList.push(ref);
    }

    const rtArr = new Int32Array(schedArr);
    const rtDep = new Int32Array(schedDep);
    const tripRtMask = new Uint8Array(T);

    for (let pos = 0; pos < S; pos++) {
      stopPatternBuckets[stopIndices[pos]].push({ patIdx, pos });
    }

    patterns.push({
      patternIdx: patIdx,
      routeId: temp.routeId,
      shortName: route?.shortName ?? temp.routeId,
      mode,
      agencyName: route?.agencyName ?? "BKK",
      badgeBg: route?.badgeBg ?? def.bg,
      badgeFg: route?.badgeFg ?? def.fg,
      stopCount: S,
      tripCount: T,
      stopIndices,
      stopSequences,
      tripIds,
      rawTripKeys,
      tripHeadsigns,
      tripShapeIds,
      schedArr,
      schedDep,
      rtArr,
      rtDep,
      tripRtMask,
    });

    totalTrips += T;
    totalStopTimes += T * S;
  }

  // CSR stop -> patterns
  const stopPatternOffset = new Int32Array(stops.length + 1);
  let totalSp = 0;
  for (let i = 0; i < stops.length; i++) {
    stopPatternOffset[i] = totalSp;
    totalSp += stopPatternBuckets[i].length;
  }
  stopPatternOffset[stops.length] = totalSp;

  const stopPatternId = new Int32Array(totalSp);
  const stopPatternPos = new Int16Array(totalSp);
  let spCur = 0;
  for (let i = 0; i < stops.length; i++) {
    for (const item of stopPatternBuckets[i]) {
      stopPatternId[spCur] = item.patIdx;
      stopPatternPos[spCur] = item.pos;
      spCur++;
    }
  }

  // 10. Build spatial grid & precompute compact CSR footpaths (<= 380m + pathways.txt)
  const grid = buildSpatialGrid(stops);
  const fpBuckets: Array<Array<{ to: number; distM: number; sec: number }>> = Array.from(
    { length: stops.length },
    () => [],
  );

  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    const explicit = explicitPathways.get(i);
    const near = findStopsInRadius({ stops, grid }, s.lat, s.lon, 380);
    const merged = new Map<number, { distM: number; sec: number }>();

    if (explicit) {
      for (const [to, val] of explicit.entries()) {
        merged.set(to, val);
      }
    }

    for (const hit of near) {
      if (hit.stopIdx === i) continue;
      if (merged.has(hit.stopIdx)) continue;
      const distM = Math.max(20, Math.round(hit.distMeters * 1.24));
      const sec = Math.max(40, Math.round(distM / 1.28) + 15);
      merged.set(hit.stopIdx, { distM, sec });
    }

    const sorted = [...merged.entries()]
      .map(([to, v]) => ({ to, distM: v.distM, sec: v.sec }))
      .sort((a, b) => a.sec - b.sec)
      .slice(0, 22);
    fpBuckets[i] = sorted;
  }

  const footpathOffset = new Int32Array(stops.length + 1);
  let totalFp = 0;
  for (let i = 0; i < stops.length; i++) {
    footpathOffset[i] = totalFp;
    totalFp += fpBuckets[i].length;
  }
  footpathOffset[stops.length] = totalFp;
  const footpathTo = new Int32Array(totalFp);
  const footpathDistM = new Int16Array(totalFp);
  const footpathBaseSec = new Int16Array(totalFp);
  let fpCur = 0;
  for (let i = 0; i < stops.length; i++) {
    for (const e of fpBuckets[i]) {
      footpathTo[fpCur] = e.to;
      footpathDistM[fpCur] = Math.min(32000, e.distM);
      footpathBaseSec[fpCur] = Math.min(32000, e.sec);
      fpCur++;
    }
  }

  // 11. Stream shapes.txt (only needed active shapes, downsampled every ~25m)
  const rawShapes = new Map<string, Array<{ seq: number; lat: number; lon: number }>>();
  let sColId = 0;
  let sColLat = 2;
  let sColLon = 3;
  let sColSeq = 1;
  await streamZipLines(zipPath, entries, "shapes.txt", (line, idx) => {
    if (!line) return;
    if (idx === 0) {
      hdrMap = indexHeader(line);
      sColId = hdrMap.shape_id ?? 0;
      sColSeq = hdrMap.shape_pt_sequence ?? 1;
      sColLat = hdrMap.shape_pt_lat ?? 2;
      sColLon = hdrMap.shape_pt_lon ?? 3;
      return;
    }
    const c0 = line.indexOf(",");
    if (c0 <= 0) return;
    const shapeIdQuick = line.slice(0, c0);
    if (sColId === 0 && !neededShapes.has(shapeIdQuick)) return;
    const cols = line.split(",");
    const shapeId = cols[sColId];
    if (!neededShapes.has(shapeId)) return;
    const lat = Number.parseFloat(cols[sColLat]);
    const lon = Number.parseFloat(cols[sColLon]);
    const seq = Number.parseInt(cols[sColSeq], 10) || 0;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    let pts = rawShapes.get(shapeId);
    if (!pts) {
      pts = [];
      rawShapes.set(shapeId, pts);
    }
    pts.push({ seq, lat, lon });
  });

  const shapes = new Map<string, Float32Array>();
  for (const [shapeId, pts] of rawShapes.entries()) {
    pts.sort((a, b) => a.seq - b.seq);
    const kept: number[] = [];
    let prevLat = Number.NaN;
    let prevLon = Number.NaN;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (
        i === 0 ||
        i === pts.length - 1 ||
        haversineMeters(prevLat, prevLon, p.lat, p.lon) >= 28
      ) {
        kept.push(p.lat, p.lon);
        prevLat = p.lat;
        prevLon = p.lon;
      }
    }
    shapes.set(shapeId, Float32Array.from(kept));
  }
  rawShapes.clear();

  return {
    compiledAtMs: Date.now(),
    serviceDates,
    stops,
    stopIdToIdx,
    routesById,
    patterns,
    stopPatternOffset,
    stopPatternId,
    stopPatternPos,
    footpathOffset,
    footpathTo,
    footpathDistM,
    footpathBaseSec,
    shapes,
    tripKeyLookup,
    rawTripIdToRefs,
    grid,
    totalTrips,
    totalStopTimes,
  };
}

function indexHeader(headerLine: string): Record<string, number> {
  const clean = headerLine.replace(/^\uFEFF/, "");
  const cols = parseCsvLine(clean);
  const map: Record<string, number> = {};
  for (let i = 0; i < cols.length; i++) {
    map[cols[i].trim()] = i;
  }
  return map;
}

// ============================================================================
// Live GTFS-RT In-Place Patcher (runs in <2ms on every 15s BKK poll!)
// ============================================================================

export function applyGtfsRtUpdatesInPlace(
  tt: RaptorTimetable,
  updates: ReadonlyArray<GtfsRtTripUpdate>,
): number {
  // 1. Reset previously patched trips back to static schedule cleanly
  for (let p = 0; p < tt.patterns.length; p++) {
    const pat = tt.patterns[p];
    const S = pat.stopCount;
    for (let t = 0; t < pat.tripCount; t++) {
      if (pat.tripRtMask[t] !== 0) {
        pat.tripRtMask[t] = 0;
        const off = t * S;
        for (let s = 0; s < S; s++) {
          pat.rtArr[off + s] = pat.schedArr[off + s];
          pat.rtDep[off + s] = pat.schedDep[off + s];
        }
      }
    }
  }

  let patchedCount = 0;

  // 2. Patch active trips with live arrival/departure predictions
  for (const upd of updates) {
    let ref =
      upd.startDate !== null ? tt.tripKeyLookup.get(`${upd.startDate}|${upd.tripId}`) : undefined;
    if (!ref) {
      const refs = tt.rawTripIdToRefs.get(upd.tripId);
      if (refs && refs.length > 0) ref = refs[0];
    }
    if (!ref) continue;

    const pat = tt.patterns[ref.patternIdx];
    const t = ref.tripIdx;
    const S = pat.stopCount;
    const off = t * S;

    if (upd.canceled) {
      pat.tripRtMask[t] = 2;
      patchedCount++;
      continue;
    }

    if (upd.stopTimeUpdates.length === 0) continue;

    // Build quick seq->update and stopId->update maps for this trip
    const bySeq = new Map<number, (typeof upd.stopTimeUpdates)[number]>();
    const byStop = new Map<string, (typeof upd.stopTimeUpdates)[number]>();
    for (const stu of upd.stopTimeUpdates) {
      if (stu.stopSequence !== null) bySeq.set(stu.stopSequence, stu);
      if (stu.stopId !== null) byStop.set(stu.stopId, stu);
    }

    let propagatedDelaySec = 0;
    let sawRealUpdate = false;

    for (let s = 0; s < S; s++) {
      const seq = pat.stopSequences[s];
      const stopRawId = tt.stops[pat.stopIndices[s]].rawId;
      const stu = bySeq.get(seq) ?? byStop.get(stopRawId);

      const schedA = pat.schedArr[off + s];
      const schedD = pat.schedDep[off + s];

      if (stu) {
        if (stu.skipped) {
          pat.rtArr[off + s] = -1;
          pat.rtDep[off + s] = -1;
          sawRealUpdate = true;
          continue;
        }
        let nextA = schedA + propagatedDelaySec;
        let nextD = schedD + propagatedDelaySec;

        if (stu.arrivalEpochSec !== null && stu.arrivalEpochSec > 1_000_000_000) {
          nextA = stu.arrivalEpochSec;
          propagatedDelaySec = nextA - schedA;
          sawRealUpdate = true;
        } else if (stu.arrivalDelaySec !== null) {
          propagatedDelaySec = stu.arrivalDelaySec;
          nextA = schedA + propagatedDelaySec;
          sawRealUpdate = true;
        }

        if (stu.departureEpochSec !== null && stu.departureEpochSec > 1_000_000_000) {
          nextD = stu.departureEpochSec;
          propagatedDelaySec = nextD - schedD;
          sawRealUpdate = true;
        } else if (stu.departureDelaySec !== null) {
          propagatedDelaySec = stu.departureDelaySec;
          nextD = schedD + propagatedDelaySec;
          sawRealUpdate = true;
        } else if (stu.arrivalEpochSec !== null || stu.arrivalDelaySec !== null) {
          nextD = Math.max(nextA, schedD + propagatedDelaySec);
        }

        pat.rtArr[off + s] = nextA;
        pat.rtDep[off + s] = Math.max(nextA, nextD);
      } else if (sawRealUpdate && propagatedDelaySec !== 0) {
        pat.rtArr[off + s] = schedA + propagatedDelaySec;
        pat.rtDep[off + s] = schedD + propagatedDelaySec;
      }
    }

    if (sawRealUpdate) {
      pat.tripRtMask[t] = 1;
      patchedCount++;
    }
  }

  return patchedCount;
}

// ============================================================================
// Disk Cache (v8 binary serialize -> ~100ms reload on restarts!)
// ============================================================================

function saveCompiledCache(cachePath: string, tt: RaptorTimetable): void {
  const tmpPath = `${cachePath}.tmp`;
  // Store lightweight serializable payload (grid is rebuilt in <2ms on load)
  const payload = {
    compiledAtMs: tt.compiledAtMs,
    serviceDates: tt.serviceDates,
    stops: tt.stops,
    routesById: tt.routesById,
    patterns: tt.patterns,
    stopPatternOffset: tt.stopPatternOffset,
    stopPatternId: tt.stopPatternId,
    stopPatternPos: tt.stopPatternPos,
    footpathOffset: tt.footpathOffset,
    footpathTo: tt.footpathTo,
    footpathDistM: tt.footpathDistM,
    footpathBaseSec: tt.footpathBaseSec,
    shapes: tt.shapes,
    totalTrips: tt.totalTrips,
    totalStopTimes: tt.totalStopTimes,
  };
  writeFileSync(tmpPath, v8.serialize(payload));
  renameSync(tmpPath, cachePath);
}

function loadCompiledCache(cachePath: string): RaptorTimetable | null {
  try {
    const raw = readFileSync(cachePath);
    const data = v8.deserialize(raw) as Omit<
      RaptorTimetable,
      "stopIdToIdx" | "tripKeyLookup" | "rawTripIdToRefs" | "grid"
    >;
    const stopIdToIdx = new Map<string, number>();
    for (let i = 0; i < data.stops.length; i++) {
      stopIdToIdx.set(data.stops[i].id, i);
    }
    const tripKeyLookup = new Map<string, { patternIdx: number; tripIdx: number }>();
    const rawTripIdToRefs = new Map<string, Array<{ patternIdx: number; tripIdx: number }>>();
    for (let p = 0; p < data.patterns.length; p++) {
      const pat = data.patterns[p];
      for (let t = 0; t < pat.tripCount; t++) {
        const key = pat.rawTripKeys[t];
        const ref = { patternIdx: p, tripIdx: t };
        tripKeyLookup.set(key, ref);
        const rawId = key.slice(key.indexOf("|") + 1);
        let list = rawTripIdToRefs.get(rawId);
        if (!list) {
          list = [];
          rawTripIdToRefs.set(rawId, list);
        }
        list.push(ref);
      }
    }
    const grid = buildSpatialGrid(data.stops);
    return {
      ...data,
      stopIdToIdx,
      tripKeyLookup,
      rawTripIdToRefs,
      grid,
    };
  } catch {
    return null;
  }
}

async function ensureBkkGtfsZip(gtfsDir: string): Promise<string> {
  mkdirSync(gtfsDir, { recursive: true });
  const zipPath = join(gtfsDir, "budapest_gtfs.zip");
  if (existsSync(zipPath)) {
    const ageMs = Date.now() - statSync(zipPath).mtimeMs;
    if (ageMs < GTFS_MAX_AGE_MS && statSync(zipPath).size > 10_000_000) {
      return zipPath;
    }
  }

  const res = await fetch(BKK_GTFS_URL, {
    headers: { "User-Agent": "TransitRunner/2.0" },
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    if (existsSync(zipPath) && statSync(zipPath).size > 10_000_000) {
      return zipPath;
    }
    throw new Error(`Failed to download BKK GTFS: HTTP ${res.status}`);
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  const tmp = `${zipPath}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, zipPath);
  return zipPath;
}

function pruneOldCaches(gtfsDir: string, keepFile: string): void {
  try {
    for (const f of readdirSync(gtfsDir)) {
      if (f.startsWith("bkk-raptor-") && f.endsWith(".v8") && f !== keepFile) {
        unlinkSync(join(gtfsDir, f));
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

// ============================================================================
// Effect 4 Service Layer
// ============================================================================

export const LocalTimetableLive: Layer.Layer<LocalTimetable, never, AppConfig | RustRaptor> = Layer.effect(
  LocalTimetable,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const rustRaptor = yield* RustRaptor;
    const gtfsDir = join(config.dataDir, "gtfs");

    const timetableRef = yield* Ref.make<RaptorTimetable | null>(null);
    const rtVehiclesRef = yield* Ref.make<ReadonlyArray<VehicleMarker>>([]);
    const statusRef = yield* Ref.make<LocalTimetableStatus>({
      ready: false,
      booting: true,
      error: null,
      stopsCount: 0,
      patternsCount: 0,
      tripsCount: 0,
      stopTimesCount: 0,
      shapesCount: 0,
      rtPatchedTrips: 0,
      rtVehiclesCount: 0,
      rtLastUpdatedMs: null,
      compiledAtMs: null,
      serviceDates: [],
    });

    // Small LRU cache for on-demand future-date planning (outside yesterday..tomorrow)
    const extraDateCache = new Map<string, RaptorTimetable>();

    const loadOrCompileBase = Effect.gen(function* () {
      const t0 = performance.now();
      const nowMs = Date.now();
      const todayYmd = shiftBudapestYmdCompact(nowMs, 0);
      const serviceDates = [
        shiftBudapestYmdCompact(nowMs, -1),
        todayYmd,
        shiftBudapestYmdCompact(nowMs, 1),
      ];
      const cacheName = `bkk-raptor-${CACHE_VERSION}-${todayYmd}.v8`;
      const cachePath = join(gtfsDir, cacheName);

      const loaded = yield* Effect.tryPromise({
        try: async () => {
          const zipPath = await ensureBkkGtfsZip(gtfsDir);
          if (existsSync(cachePath)) {
            const cached = loadCompiledCache(cachePath);
            if (cached && cached.stops.length > 1000) {
              return { tt: cached, fromDiskCache: true };
            }
          }
          const compiled = await compileBkkGtfsFromZip(zipPath, serviceDates);
          saveCompiledCache(cachePath, compiled);
          pruneOldCaches(gtfsDir, cacheName);
          if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
            Bun.gc(true);
          }
          return { tt: compiled, fromDiskCache: false };
        },
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      }).pipe(Effect.result);

      if (loaded._tag === "Failure") {
        yield* Effect.logWarning(`Local BKK GTFS init failed: ${loaded.failure}`);
        yield* Ref.update(statusRef, (s) => ({
          ...s,
          booting: false,
          error: loaded.failure,
        }));
        return;
      }

      const { tt, fromDiskCache } = loaded.success;
      const elapsedMs = Math.round(performance.now() - t0);
      yield* Ref.set(timetableRef, tt);
      yield* rustRaptor.syncBaseTimetable(tt);
      yield* Ref.update(statusRef, (s) => ({
        ...s,
        ready: true,
        booting: false,
        error: null,
        stopsCount: tt.stops.length,
        patternsCount: tt.patterns.length,
        tripsCount: tt.totalTrips,
        stopTimesCount: tt.totalStopTimes,
        shapesCount: tt.shapes.size,
        compiledAtMs: tt.compiledAtMs,
        serviceDates: tt.serviceDates,
      }));
      yield* Effect.logInfo(
        `Local BKK McRAPTOR timetable ready (${fromDiskCache ? "v8 cache" : "compiled"} in ${elapsedMs}ms): ${tt.stops.length} stops, ${tt.patterns.length} patterns, ${tt.totalTrips} trips, ${tt.shapes.size} shapes`,
      );
    });

    // Poll BKK GTFS-RT protobuf streams (TripUpdates.pb + VehiclePositions.pb) every 15s
    const pollGtfsRt = Effect.gen(function* () {
      if (!config.bkkApiKey) return;
      const tt = yield* Ref.get(timetableRef);
      if (!tt) return;

      const key = encodeURIComponent(config.bkkApiKey);
      const res = yield* Effect.tryPromise({
        try: async () => {
          const [tuResp, vpResp] = await Promise.all([
            fetch(`${BKK_RT_TRIP_UPDATES_URL}?key=${key}`, {
              headers: { "User-Agent": "TransitRunner/2.0" },
              signal: AbortSignal.timeout(10_000),
            }),
            fetch(`${BKK_RT_VEHICLES_URL}?key=${key}`, {
              headers: { "User-Agent": "TransitRunner/2.0" },
              signal: AbortSignal.timeout(10_000),
            }),
          ]);

          const updates = tuResp.ok
            ? decodeGtfsRtTripUpdates(new Uint8Array(await tuResp.arrayBuffer()))
            : [];
          const positions = vpResp.ok
            ? decodeGtfsRtVehiclePositions(new Uint8Array(await vpResp.arrayBuffer()))
            : [];
          return { updates, positions };
        },
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      }).pipe(Effect.result);

      if (res._tag === "Failure") return;

      const { updates, positions } = res.success;
      const patched = applyGtfsRtUpdatesInPlace(tt, updates);
      yield* rustRaptor.syncRtDelta(tt);

      const routeLookup = new Map<string, { shortName: string; mode: string }>();
      for (const r of tt.routesById.values()) {
        routeLookup.set(r.routeId, { shortName: r.shortName, mode: r.mode });
      }
      const markers = gtfsRtVehiclesToMarkers(positions, routeLookup);
      yield* Ref.set(rtVehiclesRef, markers);
      yield* Ref.update(statusRef, (s) => ({
        ...s,
        rtPatchedTrips: patched,
        rtVehiclesCount: markers.length,
        rtLastUpdatedMs: Date.now(),
      }));
    });

    // Boot timetable once in background (instant startup!), then sync GTFS-RT every 15s & refresh GTFS every 6h
    yield* Effect.gen(function* () {
      yield* loadOrCompileBase;
      yield* pollGtfsRt;
    }).pipe(Effect.forkScoped);

    yield* pollGtfsRt.pipe(
      Effect.catchCause(() => Effect.void),
      Effect.repeat(Schedule.spaced("15 seconds")),
      Effect.delay("15 seconds"),
      Effect.forkScoped,
    );

    yield* loadOrCompileBase.pipe(
      Effect.catchCause(() => Effect.void),
      Effect.repeat(Schedule.spaced("6 hours")),
      Effect.delay("6 hours"),
      Effect.forkScoped,
    );

    const getTimetableForDate: LocalTimetableShape["getTimetableForDate"] = (ymdCompact) =>
      Effect.gen(function* () {
        const base = yield* Ref.get(timetableRef);
        if (base && base.serviceDates.includes(ymdCompact)) {
          return base;
        }
        const hit = extraDateCache.get(ymdCompact);
        if (hit) return hit;

        const zipPath = join(gtfsDir, "budapest_gtfs.zip");
        if (!existsSync(zipPath)) return base;

        const compiled = yield* Effect.tryPromise({
          try: () => compileBkkGtfsFromZip(zipPath, [ymdCompact]),
          catch: () => null,
        }).pipe(Effect.result);

        if (compiled._tag === "Success" && compiled.success.totalTrips > 0) {
          extraDateCache.set(ymdCompact, compiled.success);
          if (extraDateCache.size > 3) {
            const oldest = extraDateCache.keys().next().value;
            if (oldest) extraDateCache.delete(oldest);
          }
          return compiled.success;
        }
        return base;
      });

    return {
      getTimetable: () => Ref.get(timetableRef),
      getTimetableForDate,
      getGtfsRtVehicles: () => Ref.get(rtVehiclesRef),
      getStatus: () => Ref.get(statusRef),
    };
  }),
);
