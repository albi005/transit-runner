import {
  BUDAPEST_RAIL_HUBS,
  type CorridorLeg,
  type GeoPoint,
  type Place,
  type TransitMode,
  type UserProfile,
  decodePolyline,
  encodePolyline,
  estimateUrbanWalkMeters,
  haversineMeters,
  isInBudapest,
} from "@commute/shared";
import { type BubiStationRecord, findNearestBubiDocks } from "../feeds/bubi.js";
import type { RegionalTrip } from "./regional-hydrator.js";
import {
  type RaptorPattern,
  type RaptorStop,
  type RaptorTimetable,
  findStopsInRadius,
  sliceShapeToPolyline,
} from "./timetable.js";

export interface McRaptorQuery {
  readonly timetable: RaptorTimetable | null;
  readonly regionalTrips: ReadonlyArray<RegionalTrip>;
  readonly bubiStations: ReadonlyArray<BubiStationRecord>;
  readonly origin: Place;
  readonly destination: Place;
  readonly startLat: number;
  readonly startLon: number;
  readonly mode: "live" | "depart" | "arrive";
  readonly referenceEpochSec: number;
  readonly profile: UserProfile;
  readonly gps: GeoPoint | null;
}

export interface McRaptorResult {
  readonly itineraries: ReadonlyArray<CorridorLeg[]>;
  readonly stats: {
    readonly raptorMs: number;
    readonly wavesRun: number;
    readonly stopsInGraph: number;
    readonly patternsInGraph: number;
    readonly regionalTripsMerged: number;
    readonly rawPathsFound: number;
  };
}

// ============================================================================
// Unified Virtual Graph (Zero-copy over BKK GTFS + lightweight Regional overlay)
// ============================================================================

interface RegionalPatternCompiled {
  readonly patternIdx: number; // >= basePatternCount
  readonly routeId: string;
  readonly shortName: string;
  readonly mode: TransitMode;
  readonly agencyName: string;
  readonly badgeBg: string;
  readonly badgeFg: string;
  readonly stopIndices: Int32Array;
  readonly trips: ReadonlyArray<{
    readonly tripId: string;
    readonly trainNumber: string | null;
    readonly headsign: string | null;
    readonly geometry: string | null;
    readonly platforms: ReadonlyArray<string | null>;
    readonly schedArr: Int32Array;
    readonly rtArr: Int32Array;
    readonly schedDep: Int32Array;
    readonly rtDep: Int32Array;
    readonly realTime: boolean;
  }>;
}

interface ExtraFootpath {
  readonly to: number;
  readonly distM: number;
  readonly baseSec: number;
}

interface UnifiedGraph {
  readonly base: RaptorTimetable | null;
  readonly baseStopCount: number;
  readonly basePatternCount: number;
  readonly totalStopCount: number;
  readonly regionalStops: RaptorStop[];
  readonly regionalPatterns: RegionalPatternCompiled[];
  // Extra stop->pattern bindings for stops touched by regional patterns (both BKK & regional stops)
  readonly extraStopPatterns: Map<number, Array<{ patIdx: number; pos: number }>>;
  // Extra footpaths linking regional<->regional and regional<->BKK stops
  readonly extraFootpaths: Map<number, ExtraFootpath[]>;
  readonly getStop: (idx: number) => RaptorStop;
}

function buildUnifiedGraph(
  base: RaptorTimetable | null,
  regionalTrips: ReadonlyArray<RegionalTrip>,
): UnifiedGraph {
  const baseStopCount = base ? base.stops.length : 0;
  const basePatternCount = base ? base.patterns.length : 0;
  const regionalStops: RaptorStop[] = [];
  const regStopIdToIdx = new Map<string, number>();

  const getOrCreateStop = (
    stopId: string,
    name: string,
    lat: number,
    lon: number,
    platformCode: string | null,
  ): number => {
    if (base) {
      const bIdx = base.stopIdToIdx.get(stopId);
      if (bIdx !== undefined) return bIdx;
    }
    const existing = regStopIdToIdx.get(stopId);
    if (existing !== undefined) return existing;
    const idx = baseStopCount + regionalStops.length;
    regionalStops.push({
      idx,
      id: stopId,
      rawId: stopId.includes(":") ? stopId.slice(stopId.indexOf(":") + 1) : stopId,
      name,
      lat,
      lon,
      parentStation: null,
      platformCode,
    });
    regStopIdToIdx.set(stopId, idx);
    return idx;
  };

  // Group regional trips into patterns
  const patMap = new Map<
    string,
    {
      routeId: string;
      shortName: string;
      mode: TransitMode;
      agencyName: string;
      badgeBg: string;
      badgeFg: string;
      stopIndices: number[];
      trips: Array<RegionalPatternCompiled["trips"][number]>;
    }
  >();

  for (const rt of regionalTrips) {
    if (rt.stops.length < 2) continue;
    const stopIndices = rt.stops.map((s) =>
      getOrCreateStop(s.stopId, s.name, s.lat, s.lon, s.platformCode),
    );
    const sig = `${rt.routeId}|${stopIndices.join(",")}`;
    let entry = patMap.get(sig);
    if (!entry) {
      entry = {
        routeId: rt.routeId,
        shortName: rt.displayLine,
        mode: rt.mode,
        agencyName: rt.agencyName,
        badgeBg: rt.badgeBg,
        badgeFg: rt.badgeFg,
        stopIndices,
        trips: [],
      };
      patMap.set(sig, entry);
    }
    const S = rt.stops.length;
    const schedArr = new Int32Array(S);
    const rtArr = new Int32Array(S);
    const schedDep = new Int32Array(S);
    const rtDep = new Int32Array(S);
    const platforms: Array<string | null> = new Array(S);
    let anyRt = false;
    for (let i = 0; i < S; i++) {
      const s = rt.stops[i];
      schedArr[i] = s.schedArrEpochSec;
      rtArr[i] = s.rtArrEpochSec;
      schedDep[i] = s.schedDepEpochSec;
      rtDep[i] = s.rtDepEpochSec;
      platforms[i] = s.platformCode;
      if (s.realTime) anyRt = true;
    }
    entry.trips.push({
      tripId: rt.tripId,
      trainNumber: rt.trainNumber,
      headsign: rt.headsign,
      geometry: rt.geometry,
      platforms,
      schedArr,
      rtArr,
      schedDep,
      rtDep,
      realTime: anyRt,
    });
  }

  const regionalPatterns: RegionalPatternCompiled[] = [];
  const extraStopPatterns = new Map<number, Array<{ patIdx: number; pos: number }>>();

  for (const p of patMap.values()) {
    p.trips.sort((a, b) => a.rtDep[0] - b.rtDep[0]);
    const patIdx = basePatternCount + regionalPatterns.length;
    const stopIndices = Int32Array.from(p.stopIndices);
    regionalPatterns.push({
      patternIdx: patIdx,
      routeId: p.routeId,
      shortName: p.shortName,
      mode: p.mode,
      agencyName: p.agencyName,
      badgeBg: p.badgeBg,
      badgeFg: p.badgeFg,
      stopIndices,
      trips: p.trips,
    });
    for (let pos = 0; pos < stopIndices.length; pos++) {
      const sIdx = stopIndices[pos];
      let list = extraStopPatterns.get(sIdx);
      if (!list) {
        list = [];
        extraStopPatterns.set(sIdx, list);
      }
      list.push({ patIdx, pos });
    }
  }

  // Build bridge footpaths: regional <-> BKK (<= 450m) and regional <-> regional (<= 450m)
  const extraFootpaths = new Map<number, ExtraFootpath[]>();
  const addFp = (from: number, to: number, distM: number, baseSec: number) => {
    if (from === to) return;
    let list = extraFootpaths.get(from);
    if (!list) {
      list = [];
      extraFootpaths.set(from, list);
    }
    if (list.length < 28) {
      list.push({ to, distM, baseSec });
    }
  };

  if (regionalStops.length > 0) {
    // 1. Regional <-> BKK bridges via BKK's O(1) spatial grid
    if (base) {
      for (let i = 0; i < regionalStops.length; i++) {
        const rs = regionalStops[i];
        const nearBkk = findStopsInRadius(base, rs.lat, rs.lon, 480);
        for (let j = 0; j < Math.min(nearBkk.length, 16); j++) {
          const hit = nearBkk[j];
          const distM = Math.max(30, Math.round(hit.distMeters * 1.24));
          const sec = Math.max(60, Math.round(distM / 1.25) + 30);
          addFp(rs.idx, hit.stopIdx, distM, sec);
          addFp(hit.stopIdx, rs.idx, distM, sec);
        }
      }
    }

    // 2. Regional <-> Regional bridges (simple spatial bucketing for O(R) speed)
    const rCellLat = 0.0045;
    const rCellLon = 0.0065;
    const rCells = new Map<number, number[]>();
    for (let i = 0; i < regionalStops.length; i++) {
      const cx = Math.floor(regionalStops[i].lat / rCellLat);
      const cy = Math.floor(regionalStops[i].lon / rCellLon);
      const key = cx * 100_000 + cy;
      let b = rCells.get(key);
      if (!b) {
        b = [];
        rCells.set(key, b);
      }
      b.push(i);
    }
    for (let i = 0; i < regionalStops.length; i++) {
      const a = regionalStops[i];
      const cx0 = Math.floor(a.lat / rCellLat);
      const cy0 = Math.floor(a.lon / rCellLon);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = rCells.get((cx0 + dx) * 100_000 + (cy0 + dy));
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const b = regionalStops[j];
            const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
            if (d <= 480) {
              const distM = Math.max(25, Math.round(d * 1.24));
              const sec = Math.max(55, Math.round(distM / 1.25) + 25);
              addFp(a.idx, b.idx, distM, sec);
              addFp(b.idx, a.idx, distM, sec);
            }
          }
        }
      }
    }
  }

  return {
    base,
    baseStopCount,
    basePatternCount,
    totalStopCount: baseStopCount + regionalStops.length,
    regionalStops,
    regionalPatterns,
    extraStopPatterns,
    extraFootpaths,
    getStop: (idx: number) => (idx < baseStopCount ? base!.stops[idx] : regionalStops[idx - baseStopCount]),
  };
}

function findUnifiedStopsNear(
  graph: UnifiedGraph,
  lat: number,
  lon: number,
  maxMeters: number,
): Array<{ stopIdx: number; distMeters: number }> {
  const hits: Array<{ stopIdx: number; distMeters: number }> = [];
  if (graph.base) {
    for (const h of findStopsInRadius(graph.base, lat, lon, maxMeters)) {
      hits.push(h);
    }
  }
  for (let i = 0; i < graph.regionalStops.length; i++) {
    const s = graph.regionalStops[i];
    const d = haversineMeters(lat, lon, s.lat, s.lon);
    if (d <= maxMeters) {
      hits.push({ stopIdx: s.idx, distMeters: d });
    }
  }
  hits.sort((a, b) => a.distMeters - b.distMeters);
  return hits;
}

// ============================================================================
// Multi-Criteria Label Types & Backpointers
// ============================================================================

type AccessPaceTier = 0 | 1 | 2; // 0 = walk, 1 = jog, 2 = sprint

interface AccessLabel {
  readonly kind: "access_walk" | "access_bubi";
  readonly stopIdx: number;
  readonly startSec: number;
  readonly arrSec: number;
  readonly walkMeters: number;
  readonly paceTier: AccessPaceTier;
  readonly speedKmh: number;
  readonly usedBubi: boolean;
  // Bubi metadata when kind === "access_bubi"
  readonly bubiOriginDock?: BubiDockMini;
  readonly bubiDestDock?: BubiDockMini;
  readonly bikeDistMeters?: number;
  readonly bikeStartSec?: number;
  readonly bikeEndSec?: number;
  readonly walkToDockM?: number;
  readonly walkFromDockM?: number;
}

interface BubiDockMini {
  readonly stationId: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly bikesAvailable: number;
  readonly docksAvailable: number;
}

interface BubiSpatialIndex {
  readonly cellLat: number;
  readonly cellLon: number;
  readonly cells: Map<number, BubiStationRecord[]>;
}

function buildBubiSpatialIndex(stations: ReadonlyArray<BubiStationRecord>): BubiSpatialIndex {
  const cellLat = 0.0045;
  const cellLon = 0.0065;
  const cells = new Map<number, BubiStationRecord[]>();
  for (let i = 0; i < stations.length; i++) {
    const s = stations[i];
    const key = Math.floor(s.lat / cellLat) * 100_000 + Math.floor(s.lon / cellLon);
    let b = cells.get(key);
    if (!b) {
      b = [];
      cells.set(key, b);
    }
    b.push(s);
  }
  return { cellLat, cellLon, cells };
}

function findNearestBubiFast(
  index: BubiSpatialIndex,
  lat: number,
  lon: number,
  maxMeters: number,
  requireBikes: boolean,
): { dock: BubiDockMini; walkMeters: number } | null {
  const cx0 = Math.floor(lat / index.cellLat);
  const cy0 = Math.floor(lon / index.cellLon);
  let best: BubiStationRecord | null = null;
  let bestDist = maxMeters + 1;

  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = index.cells.get((cx0 + dx) * 100_000 + (cy0 + dy));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const s = bucket[i];
        if (requireBikes && s.bikesAvailable <= 0) continue;
        const d = haversineMeters(lat, lon, s.lat, s.lon);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
    }
  }
  if (!best) return null;
  return {
    dock: {
      stationId: best.stationId,
      name: best.name,
      lat: best.lat,
      lon: best.lon,
      bikesAvailable: best.bikesAvailable,
      docksAvailable: best.docksAvailable,
    },
    walkMeters: Math.max(20, Math.round(bestDist * 1.24)),
  };
}

interface TransitLabel {
  readonly kind: "transit";
  readonly round: number;
  readonly stopIdx: number;
  readonly arrSec: number;
  readonly paceTier: AccessPaceTier;
  readonly usedBubi: boolean;
  readonly totalWalkM: number;
  readonly prev: Label;
  readonly patIdx: number;
  readonly tripIdx: number;
  readonly boardPos: number;
  readonly alightPos: number;
  readonly boardStopIdx: number;
  readonly boardTimeSec: number;
  readonly routeId: string;
}

interface TransferLabel {
  readonly kind: "transfer";
  readonly round: number;
  readonly stopIdx: number;
  readonly arrSec: number;
  readonly paceTier: AccessPaceTier;
  readonly usedBubi: boolean;
  readonly totalWalkM: number;
  readonly prev: TransitLabel;
  readonly distM: number;
  readonly startSec: number;
}

type Label = AccessLabel | TransitLabel | TransferLabel;

interface DestinationCandidate {
  readonly finalArrSec: number;
  readonly startSec: number;
  readonly rounds: number;
  readonly paceTier: AccessPaceTier;
  readonly usedBubi: boolean;
  readonly egressKind: "walk" | "bubi";
  readonly fromLabel: Label;
  readonly egressDistM: number;
  readonly egressStartSec: number;
  readonly bubiOriginDock?: BubiDockMini;
  readonly bubiDestDock?: BubiDockMini;
  readonly bikeDistMeters?: number;
  readonly bikeStartSec?: number;
  readonly bikeEndSec?: number;
  readonly walkToDockM?: number;
  readonly walkFromDockM?: number;
}

/**
 * Multi-criteria dominance check at a stop:
 * Label A dominates B iff A is at least as good on ALL criteria:
 * - earlier or equal arrival
 * - lower or equal pace tier (walk <= jog <= sprint)
 * - same or lower Bubi usage (non-bubi doesn't prune bubi, bubi doesn't prune non-bubi!)
 */
function insertParetoLabel(bag: Label[], cand: Label, maxBagSize = 4): boolean {
  for (let i = 0; i < bag.length; i++) {
    const ex = bag[i];
    if (
      ex.usedBubi === cand.usedBubi &&
      ex.paceTier <= cand.paceTier &&
      ex.arrSec <= cand.arrSec
    ) {
      return false;
    }
  }
  // Remove any labels dominated by cand
  for (let i = bag.length - 1; i >= 0; i--) {
    const ex = bag[i];
    if (
      ex.usedBubi === cand.usedBubi &&
      cand.paceTier <= ex.paceTier &&
      cand.arrSec <= ex.arrSec
    ) {
      bag.splice(i, 1);
    }
  }
  bag.push(cand);
  if (bag.length > maxBagSize) {
    bag.sort((a, b) => a.arrSec - b.arrSec);
    bag.length = maxBagSize;
  }
  return true;
}

function hasRouteInHistory(label: Label, routeId: string): boolean {
  let cur: Label | null = label;
  while (cur) {
    if (cur.kind === "transit") {
      if (cur.routeId === routeId) return true;
      cur = cur.prev;
    } else if (cur.kind === "transfer") {
      cur = cur.prev;
    } else {
      break;
    }
  }
  return false;
}

function getLabelStartSec(label: Label): number {
  let cur: Label = label;
  while (cur.kind === "transit" || cur.kind === "transfer") {
    cur = cur.prev;
  }
  return cur.startSec;
}

// ============================================================================
// Single McRAPTOR Wave Execution
// ============================================================================

function runMcRaptorWave(params: {
  readonly graph: UnifiedGraph;
  readonly startLat: number;
  readonly startLon: number;
  readonly destLat: number;
  readonly destLon: number;
  readonly originShort: string;
  readonly destShort: string;
  readonly departSec: number;
  readonly maxHorizonSec: number;
  readonly maxRounds: number;
  readonly profile: UserProfile;
  readonly isLive: boolean;
  readonly allowRunTiers: boolean;
  readonly bubiStations: ReadonlyArray<BubiStationRecord>;
  readonly bubiIndex: BubiSpatialIndex | null;
  readonly stopBubiMemo: Map<number, { dock: BubiDockMini; walkMeters: number } | null>;
  readonly destStopsMap: ReadonlyMap<number, number>; // stopIdx -> walkDistM to dest
  readonly destBubiDock: BubiDockMini | null;
  readonly destBubiWalkM: number;
  readonly origBubiDock: BubiDockMini | null;
  readonly origBubiWalkM: number;
}): DestinationCandidate[] {
  const {
    graph,
    startLat,
    startLon,
    destLat,
    destLon,
    departSec,
    maxHorizonSec,
    maxRounds,
    profile,
    isLive,
    allowRunTiers,
    bubiStations,
    bubiIndex,
    stopBubiMemo,
    destStopsMap,
    destBubiDock,
    destBubiWalkM,
    origBubiDock,
    origBubiWalkM,
  } = params;

  const walkMps = Math.max(0.85, profile.walkSpeedKmh / 3.6);
  const jogMps = Math.max(walkMps + 0.7, profile.jogSpeedKmh / 3.6);
  const sprintMps = Math.max(jogMps + 0.8, profile.maxSprintKmh / 3.6);
  const bikeMps = Math.max(3.0, profile.bikeSpeedKmh / 3.6);

  const bagsByRound: Array<Map<number, Label[]>> = [];
  const bestArrAtStop = new Int32Array(graph.totalStopCount);
  bestArrAtStop.fill(0x7fffffff);

  // Also track best arrival per (stopIdx, paceTier, usedBubi) lightly via round bags
  const round0 = new Map<number, Label[]>();
  bagsByRound.push(round0);
  let markedStops = new Set<number>();

  const seedStop = (label: AccessLabel) => {
    let bag = round0.get(label.stopIdx);
    if (!bag) {
      bag = [];
      round0.set(label.stopIdx, bag);
    }
    if (insertParetoLabel(bag, label, 4)) {
      markedStops.add(label.stopIdx);
      if (label.arrSec < bestArrAtStop[label.stopIdx]) {
        bestArrAtStop[label.stopIdx] = label.arrSec;
      }
    }
  };

  // 1. Round 0 Access: Walk (+ optional Jog/Sprint tiers for Run-Unlocks!) to nearby stops
  const origInBp = isInBudapest(startLat, startLon);
  const accessRadius = origInBp ? 1050 : 2400;
  const nearOrigin = findUnifiedStopsNear(graph, startLat, startLon, accessRadius).slice(0, 48);

  const BOARD_PAD = 20;
  for (const hit of nearOrigin) {
    const walkM = Math.max(20, Math.round(hit.distMeters * 1.24));
    const walkSec = Math.round(walkM / walkMps) + BOARD_PAD;
    seedStop({
      kind: "access_walk",
      stopIdx: hit.stopIdx,
      startSec: departSec,
      arrSec: departSec + walkSec,
      walkMeters: walkM,
      paceTier: 0,
      speedKmh: profile.walkSpeedKmh,
      usedBubi: false,
    });

    if (allowRunTiers && walkM >= 80 && walkM <= 950) {
      const jogSec = Math.round(walkM / jogMps) + BOARD_PAD;
      if (jogSec < walkSec - 25) {
        seedStop({
          kind: "access_walk",
          stopIdx: hit.stopIdx,
          startSec: departSec,
          arrSec: departSec + jogSec,
          walkMeters: walkM,
          paceTier: 1,
          speedKmh: profile.jogSpeedKmh,
          usedBubi: false,
        });
      }
      if (walkM <= 600) {
        const sprintSec = Math.round(walkM / sprintMps) + BOARD_PAD;
        if (sprintSec < jogSec - 20) {
          seedStop({
            kind: "access_walk",
            stopIdx: hit.stopIdx,
            startSec: departSec,
            arrSec: departSec + sprintSec,
            walkMeters: walkM,
            paceTier: 2,
            speedKmh: profile.maxSprintKmh,
            usedBubi: false,
          });
        }
      }
    }
  }

  // 2. Round 0 First-Class MOL Bubi Access into Major Hubs (e.g. Origin -> Bubi -> Kelenföld/Déli/Keleti!)
  if (profile.allowBubi && origBubiDock && bubiStations.length > 0) {
    for (const hub of BUDAPEST_RAIL_HUBS) {
      if (!hub.bubiArea) continue;
      const straight = haversineMeters(origBubiDock.lat, origBubiDock.lon, hub.lat, hub.lon);
      if (straight < 450 || straight > 6800) continue;
      const hubDock = findNearestBubiDocks(bubiStations, hub.lat, hub.lon, hub.name, {
        maxMeters: 420,
        limit: 1,
        requireDocks: isLive,
      })[0];
      if (!hubDock || hubDock.stationId === origBubiDock.stationId) continue;

      const bikeDist = Math.round(
        haversineMeters(origBubiDock.lat, origBubiDock.lon, hubDock.lat, hubDock.lon) * 1.24,
      );
      const walkToSec = Math.round(origBubiWalkM / walkMps);
      const bikeSec = Math.round(bikeDist / bikeMps) + 50;
      const bikeStartSec = departSec + walkToSec;
      const bikeEndSec = bikeStartSec + bikeSec;

      const hubStops = findUnifiedStopsNear(graph, hubDock.lat, hubDock.lon, 450).slice(0, 14);
      for (const hs of hubStops) {
        const walkFromM = Math.max(40, Math.round(hs.distMeters * 1.24));
        const walkFromSec = Math.round(walkFromM / walkMps) + 25;
        seedStop({
          kind: "access_bubi",
          stopIdx: hs.stopIdx,
          startSec: departSec,
          arrSec: bikeEndSec + walkFromSec,
          walkMeters: origBubiWalkM + walkFromM,
          paceTier: 0,
          speedKmh: profile.bikeSpeedKmh,
          usedBubi: true,
          bubiOriginDock: origBubiDock,
          bubiDestDock: {
            stationId: hubDock.stationId,
            name: hubDock.name,
            lat: hubDock.lat,
            lon: hubDock.lon,
            bikesAvailable: hubDock.bikesAvailable,
            docksAvailable: hubDock.docksAvailable,
          },
          bikeDistMeters: bikeDist,
          bikeStartSec,
          bikeEndSec,
          walkToDockM: origBubiWalkM,
          walkFromDockM: walkFromM,
        });
      }
    }
  }

  const destCandidates: DestinationCandidate[] = [];
  let bestDestWalkArr = maxHorizonSec;

  // Helper to evaluate destination reachability from a reached stop label
  const checkDestFromLabel = (label: Label, round: number) => {
    // A. Direct walk egress to destination
    const walkDist = destStopsMap.get(label.stopIdx);
    if (walkDist !== undefined) {
      const egressSec = Math.round(walkDist / walkMps);
      const finalArr = label.arrSec + egressSec;
      if (finalArr <= maxHorizonSec && finalArr <= bestDestWalkArr + 1800) {
        if (label.paceTier === 0 && !label.usedBubi && finalArr < bestDestWalkArr) {
          bestDestWalkArr = finalArr;
        }
        destCandidates.push({
          finalArrSec: finalArr,
          startSec: getLabelStartSec(label),
          rounds: round,
          paceTier: label.paceTier,
          usedBubi: label.usedBubi,
          egressKind: "walk",
          fromLabel: label,
          egressDistM: walkDist,
          egressStartSec: label.arrSec,
        });
      }
    }

    // B. First-Class MOL Bubi Egress from Transit (O(1) spatial index + per-stop memo!)
    if (
      profile.allowBubi &&
      !label.usedBubi &&
      round >= 1 &&
      destBubiDock &&
      bubiIndex &&
      label.kind === "transit"
    ) {
      const st = graph.getStop(label.stopIdx);
      if (isInBudapest(st.lat, st.lon)) {
        const distToDest = haversineMeters(st.lat, st.lon, destLat, destLon);
        if (distToDest >= 900 && distToDest <= 7000) {
          let nearHit = stopBubiMemo.get(label.stopIdx);
          if (nearHit === undefined) {
            nearHit = findNearestBubiFast(bubiIndex, st.lat, st.lon, 320, isLive);
            stopBubiMemo.set(label.stopIdx, nearHit);
          }
          if (nearHit && nearHit.dock.stationId !== destBubiDock.stationId) {
            const nearDock = nearHit.dock;
            const walkToM = nearHit.walkMeters;
            const bikeDist = Math.round(
              haversineMeters(nearDock.lat, nearDock.lon, destBubiDock.lat, destBubiDock.lon) * 1.24,
            );
            const walkToSec = Math.round(walkToM / walkMps);
            const bikeSec = Math.round(bikeDist / bikeMps) + 50;
            const walkFromSec = Math.round(destBubiWalkM / walkMps);
            const bikeStartSec = label.arrSec + walkToSec;
            const bikeEndSec = bikeStartSec + bikeSec;
            const finalArr = bikeEndSec + walkFromSec;
            if (finalArr <= maxHorizonSec) {
              destCandidates.push({
                finalArrSec: finalArr,
                startSec: getLabelStartSec(label),
                rounds: round,
                paceTier: label.paceTier,
                usedBubi: true,
                egressKind: "bubi",
                fromLabel: label,
                egressDistM: walkToM + destBubiWalkM,
                egressStartSec: label.arrSec,
                bubiOriginDock: nearDock,
                bubiDestDock: destBubiDock,
                bikeDistMeters: bikeDist,
                bikeStartSec,
                bikeEndSec,
                walkToDockM: walkToM,
                walkFromDockM: destBubiWalkM,
              });
            }
          }
        }
      }
    }
  };

  // ==========================================================================
  // Main RAPTOR Rounds (k = 1 .. maxRounds)
  // ==========================================================================
  for (let round = 1; round <= maxRounds; round++) {
    if (markedStops.size === 0) break;

    const prevBags = bagsByRound[round - 1];
    const curBags = new Map<number, Label[]>();
    bagsByRound.push(curBags);
    const nextMarked = new Set<number>();

    // Collect Q: patterns serving marked stops, tracking earliest marked stop index in each pattern
    const patternQueue = new Map<number, number>();
    const enqueuePat = (patIdx: number, pos: number) => {
      const prevPos = patternQueue.get(patIdx);
      if (prevPos === undefined || pos < prevPos) {
        patternQueue.set(patIdx, pos);
      }
    };

    for (const stopIdx of markedStops) {
      if (graph.base && stopIdx < graph.baseStopCount) {
        const startOff = graph.base.stopPatternOffset[stopIdx];
        const endOff = graph.base.stopPatternOffset[stopIdx + 1];
        for (let k = startOff; k < endOff; k++) {
          enqueuePat(graph.base.stopPatternId[k], graph.base.stopPatternPos[k]);
        }
      }
      const extra = graph.extraStopPatterns.get(stopIdx);
      if (extra) {
        for (let k = 0; k < extra.length; k++) {
          enqueuePat(extra[k].patIdx, extra[k].pos);
        }
      }
    }

    // Helper to scan a single pattern (works identically for BKK TypedArray patterns & Regional patterns!)
    const scanBasePattern = (pat: RaptorPattern, startPos: number) => {
      const S = pat.stopCount;
      const T = pat.tripCount;
      if (T === 0 || startPos >= S - 1) return;

      // Track active onboard trip per (paceTier * 2 + usedBubi) slot (max 6 slots!)
      const activeTrip = new Int32Array(6).fill(-1);
      const activeBoardPos = new Int32Array(6).fill(-1);
      const activeBoardTime = new Int32Array(6).fill(0);
      const activePrevLabel: Array<Label | null> = [null, null, null, null, null, null];

      for (let pos = startPos; pos < S; pos++) {
        const stopIdx = pat.stopIndices[pos];

        // 1. Alight any active onboard trip at this stop
        for (let slot = 0; slot < 6; slot++) {
          const tIdx = activeTrip[slot];
          if (tIdx === -1) continue;
          const arrSec = pat.rtArr[tIdx * S + pos];
          if (arrSec <= 0 || arrSec > maxHorizonSec) continue;
          const prev = activePrevLabel[slot]!;
          if (arrSec > bestDestWalkArr + 1800) continue;

          // Prune strictly worse than existing best walk arrival by huge margin
          const paceTier = (slot >> 1) as AccessPaceTier;
          const usedBubi = (slot & 1) === 1;
          if (paceTier === 0 && !usedBubi && arrSec >= bestArrAtStop[stopIdx] + 420) continue;

          const transitLabel: TransitLabel = {
            kind: "transit",
            round,
            stopIdx,
            arrSec,
            paceTier,
            usedBubi,
            totalWalkM: prev.kind === "transit" || prev.kind === "transfer" ? prev.totalWalkM : prev.walkMeters,
            prev,
            patIdx: pat.patternIdx,
            tripIdx: tIdx,
            boardPos: activeBoardPos[slot],
            alightPos: pos,
            boardStopIdx: pat.stopIndices[activeBoardPos[slot]],
            boardTimeSec: activeBoardTime[slot],
            routeId: pat.routeId,
          };

          let bag = curBags.get(stopIdx);
          if (!bag) {
            bag = [];
            curBags.set(stopIdx, bag);
          }
          if (insertParetoLabel(bag, transitLabel, 4)) {
            nextMarked.add(stopIdx);
            if (paceTier === 0 && !usedBubi && arrSec < bestArrAtStop[stopIdx]) {
              bestArrAtStop[stopIdx] = arrSec;
            }
            checkDestFromLabel(transitLabel, round);
          }
        }

        // 2. Try boarding an earlier trip at this stop from previous round's bag
        if (pos >= S - 1) continue;
        const prevBag = prevBags.get(stopIdx);
        if (!prevBag) continue;

        for (let b = 0; b < prevBag.length; b++) {
          const prevLbl = prevBag[b];
          if (hasRouteInHistory(prevLbl, pat.routeId)) continue;
          const minBoardSec = prevLbl.arrSec;
          const slot = (prevLbl.paceTier << 1) | (prevLbl.usedBubi ? 1 : 0);
          const curTrip = activeTrip[slot];

          // Binary search earliest candidate trip on schedDep (with 15m slack for delayed RT trips!)
          let lo = 0;
          let hi = curTrip !== -1 ? curTrip : T;
          const searchTarget = minBoardSec - 900;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (pat.schedDep[mid * S + pos] < searchTarget) {
              lo = mid + 1;
            } else {
              hi = mid;
            }
          }

          const limit = curTrip !== -1 ? curTrip : T;
          for (let t = lo; t < limit; t++) {
            if (pat.tripRtMask[t] === 2) continue; // canceled
            const depSec = pat.rtDep[t * S + pos];
            if (depSec < minBoardSec) continue;
            if (depSec > maxHorizonSec) break;
            // Found strictly earlier catchable trip!
            activeTrip[slot] = t;
            activeBoardPos[slot] = pos;
            activeBoardTime[slot] = depSec;
            activePrevLabel[slot] = prevLbl;
            break;
          }
        }
      }
    };

    const scanRegionalPattern = (pat: RegionalPatternCompiled, startPos: number) => {
      const S = pat.stopIndices.length;
      const T = pat.trips.length;
      if (T === 0 || startPos >= S - 1) return;

      const activeTrip = new Int32Array(6).fill(-1);
      const activeBoardPos = new Int32Array(6).fill(-1);
      const activeBoardTime = new Int32Array(6).fill(0);
      const activePrevLabel: Array<Label | null> = [null, null, null, null, null, null];

      for (let pos = startPos; pos < S; pos++) {
        const stopIdx = pat.stopIndices[pos];

        for (let slot = 0; slot < 6; slot++) {
          const tIdx = activeTrip[slot];
          if (tIdx === -1) continue;
          const arrSec = pat.trips[tIdx].rtArr[pos];
          if (arrSec <= 0 || arrSec > maxHorizonSec) continue;
          const prev = activePrevLabel[slot]!;
          const paceTier = (slot >> 1) as AccessPaceTier;
          const usedBubi = (slot & 1) === 1;

          const transitLabel: TransitLabel = {
            kind: "transit",
            round,
            stopIdx,
            arrSec,
            paceTier,
            usedBubi,
            totalWalkM: prev.kind === "transit" || prev.kind === "transfer" ? prev.totalWalkM : prev.walkMeters,
            prev,
            patIdx: pat.patternIdx,
            tripIdx: tIdx,
            boardPos: activeBoardPos[slot],
            alightPos: pos,
            boardStopIdx: pat.stopIndices[activeBoardPos[slot]],
            boardTimeSec: activeBoardTime[slot],
            routeId: pat.routeId,
          };

          let bag = curBags.get(stopIdx);
          if (!bag) {
            bag = [];
            curBags.set(stopIdx, bag);
          }
          if (insertParetoLabel(bag, transitLabel, 4)) {
            nextMarked.add(stopIdx);
            if (paceTier === 0 && !usedBubi && arrSec < bestArrAtStop[stopIdx]) {
              bestArrAtStop[stopIdx] = arrSec;
            }
            checkDestFromLabel(transitLabel, round);
          }
        }

        if (pos >= S - 1) continue;
        const prevBag = prevBags.get(stopIdx);
        if (!prevBag) continue;

        for (let b = 0; b < prevBag.length; b++) {
          const prevLbl = prevBag[b];
          if (hasRouteInHistory(prevLbl, pat.routeId)) continue;
          const minBoardSec = prevLbl.arrSec;
          const slot = (prevLbl.paceTier << 1) | (prevLbl.usedBubi ? 1 : 0);
          const curTrip = activeTrip[slot];
          const limit = curTrip !== -1 ? curTrip : T;

          for (let t = 0; t < limit; t++) {
            const depSec = pat.trips[t].rtDep[pos];
            if (depSec < minBoardSec) continue;
            if (depSec > maxHorizonSec) break;
            activeTrip[slot] = t;
            activeBoardPos[slot] = pos;
            activeBoardTime[slot] = depSec;
            activePrevLabel[slot] = prevLbl;
            break;
          }
        }
      }
    };

    for (const [patIdx, startPos] of patternQueue.entries()) {
      if (patIdx < graph.basePatternCount) {
        scanBasePattern(graph.base!.patterns[patIdx], startPos);
      } else {
        scanRegionalPattern(graph.regionalPatterns[patIdx - graph.basePatternCount], startPos);
      }
    }

    // 3. Relax footpaths from stops improved in this round (unless this was the last round)
    if (round < maxRounds) {
      const newlyReached = [...nextMarked];
      for (let i = 0; i < newlyReached.length; i++) {
        const fromStop = newlyReached[i];
        const bag = curBags.get(fromStop);
        if (!bag) continue;
        const transitOnly = bag.filter((l): l is TransitLabel => l.kind === "transit");
        if (transitOnly.length === 0) continue;

        const relaxEdge = (toStop: number, distM: number, baseSec: number) => {
          const transferSec = Math.max(40, Math.round(baseSec * profile.transferPaceFactor));
          for (let j = 0; j < transitOnly.length; j++) {
            const tl = transitOnly[j];
            const arrSec = tl.arrSec + transferSec;
            if (arrSec > maxHorizonSec) continue;
            if (tl.paceTier === 0 && !tl.usedBubi && arrSec >= bestArrAtStop[toStop] + 360) continue;

            const fpLabel: TransferLabel = {
              kind: "transfer",
              round,
              stopIdx: toStop,
              arrSec,
              paceTier: tl.paceTier,
              usedBubi: tl.usedBubi,
              totalWalkM: tl.totalWalkM + distM,
              prev: tl,
              distM,
              startSec: tl.arrSec,
            };
            let toBag = curBags.get(toStop);
            if (!toBag) {
              toBag = [];
              curBags.set(toStop, toBag);
            }
            if (insertParetoLabel(toBag, fpLabel, 4)) {
              nextMarked.add(toStop);
              if (tl.paceTier === 0 && !tl.usedBubi && arrSec < bestArrAtStop[toStop]) {
                bestArrAtStop[toStop] = arrSec;
              }
            }
          }
        };

        if (graph.base && fromStop < graph.baseStopCount) {
          const sOff = graph.base.footpathOffset[fromStop];
          const eOff = graph.base.footpathOffset[fromStop + 1];
          for (let f = sOff; f < eOff; f++) {
            relaxEdge(
              graph.base.footpathTo[f],
              graph.base.footpathDistM[f],
              graph.base.footpathBaseSec[f],
            );
          }
        }
        const extraFp = graph.extraFootpaths.get(fromStop);
        if (extraFp) {
          for (let f = 0; f < extraFp.length; f++) {
            relaxEdge(extraFp[f].to, extraFp[f].distM, extraFp[f].baseSec);
          }
        }
      }
    }

    markedStops = nextMarked;
  }

  return destCandidates;
}

// ============================================================================
// Reconstruction: McRAPTOR Backpointers -> Rich CorridorLeg[] with Polylines
// ============================================================================

function makeWalkLeg(params: {
  fromName: string;
  fromLat: number;
  fromLon: number;
  toName: string;
  toLat: number;
  toLon: number;
  distMeters: number;
  startSec: number;
  endSec: number;
  walkSpeedKmh: number;
}): CorridorLeg {
  const dur = Math.max(15, params.endSec - params.startSec);
  const speed = (params.distMeters / dur) * 3.6;
  const isRun = speed > params.walkSpeedKmh + 2.0;
  return {
    mode: isRun ? "RUN" : "WALK",
    startTimeMs: params.startSec * 1000,
    endTimeMs: params.endSec * 1000,
    durationSec: dur,
    distanceMeters: Math.round(params.distMeters),
    realTime: false,
    dataSource: "computed",
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    fromName: params.fromName,
    fromStopId: null,
    fromLat: params.fromLat,
    fromLon: params.fromLon,
    fromPlatform: null,
    toName: params.toName,
    toStopId: null,
    toLat: params.toLat,
    toLon: params.toLon,
    toPlatform: null,
    displayLine: isRun ? "Run" : "Walk",
    headsign: null,
    trainNumber: null,
    tripId: null,
    agencyName: null,
    badgeBg: isRun ? "#EF4444" : "#334155",
    badgeFg: "#FFFFFF",
    requiredSpeedKmh: Math.round(speed * 10) / 10,
    bubi: null,
    liveVehicle: null,
    geometry: encodePolyline([
      [params.fromLon, params.fromLat],
      [params.toLon, params.toLat],
    ]),
  };
}

function makeBubiCorridorLeg(params: {
  oDock: BubiDockMini;
  dDock: BubiDockMini;
  bikeDistM: number;
  startSec: number;
  endSec: number;
  walkToM: number;
  walkFromM: number;
}): CorridorLeg {
  const dur = Math.max(60, params.endSec - params.startSec);
  const speed = Math.round(((params.bikeDistM / dur) * 3.6) * 10) / 10;
  return {
    mode: "BIKE_SHARE",
    startTimeMs: params.startSec * 1000,
    endTimeMs: params.endSec * 1000,
    durationSec: dur,
    distanceMeters: Math.round(params.bikeDistM),
    realTime: true,
    dataSource: "bubi",
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    fromName: params.oDock.name,
    fromStopId: null,
    fromLat: params.oDock.lat,
    fromLon: params.oDock.lon,
    fromPlatform: null,
    toName: params.dDock.name,
    toStopId: null,
    toLat: params.dDock.lat,
    toLon: params.dDock.lon,
    toPlatform: null,
    displayLine: "MOL Bubi",
    headsign: `${params.oDock.bikesAvailable} bikes · ${params.dDock.docksAvailable} free docks`,
    trainNumber: null,
    tripId: null,
    agencyName: "MOL Bubi",
    badgeBg: "#84CC16",
    badgeFg: "#0F172A",
    requiredSpeedKmh: speed,
    bubi: {
      originDockId: params.oDock.stationId,
      originDockName: params.oDock.name,
      originBikesAvailable: params.oDock.bikesAvailable,
      destDockId: params.dDock.stationId,
      destDockName: params.dDock.name,
      destDocksAvailable: params.dDock.docksAvailable,
      walkToDockMeters: Math.round(params.walkToM),
      walkFromDockMeters: Math.round(params.walkFromM),
    },
    liveVehicle: null,
    geometry: null, // enriched with cached OSRM bike street polyline downstream!
  };
}

function sliceEncodedPolyline(
  encoded: string | null,
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): string | null {
  if (!encoded) return null;
  const pts = decodePolyline(encoded);
  if (pts.length < 2) return null;
  let bestStart = 0;
  let minS = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length; i++) {
    const dl = pts[i][1] - fromLat;
    const dn = pts[i][0] - fromLon;
    const d2 = dl * dl + dn * dn;
    if (d2 < minS) {
      minS = d2;
      bestStart = i;
    }
  }
  let bestEnd = bestStart;
  let minE = Number.POSITIVE_INFINITY;
  for (let i = bestStart; i < pts.length; i++) {
    const dl = pts[i][1] - toLat;
    const dn = pts[i][0] - toLon;
    const d2 = dl * dl + dn * dn;
    if (d2 < minE) {
      minE = d2;
      bestEnd = i;
    }
  }
  if (bestEnd <= bestStart) return null;
  return encodePolyline(pts.slice(bestStart, bestEnd + 1));
}

function reconstructLegs(
  cand: DestinationCandidate,
  graph: UnifiedGraph,
  origin: Place,
  destination: Place,
  startLat: number,
  startLon: number,
  profile: UserProfile,
): CorridorLeg[] {
  const chain: Label[] = [];
  let cur: Label | null = cand.fromLabel;
  while (cur) {
    chain.push(cur);
    cur = cur.kind === "transit" || cur.kind === "transfer" ? cur.prev : null;
  }
  chain.reverse();

  const legs: CorridorLeg[] = [];
  const walkMps = Math.max(0.85, profile.walkSpeedKmh / 3.6);

  for (let i = 0; i < chain.length; i++) {
    const lbl = chain[i];
    if (lbl.kind === "access_walk") {
      const toStop = graph.getStop(lbl.stopIdx);
      const nextTransit = chain[i + 1];
      // Shift initial departure forward right before the boarded vehicle (classic commute behavior!)
      const targetBoardSec =
        nextTransit && nextTransit.kind === "transit" ? nextTransit.boardTimeSec : lbl.arrSec;
      const walkDur = Math.max(15, Math.round(lbl.walkMeters / Math.max(0.85, lbl.speedKmh / 3.6)));
      const idealStart = Math.max(lbl.startSec, targetBoardSec - walkDur - 20);
      const endSec = Math.min(targetBoardSec, idealStart + walkDur);

      legs.push(
        makeWalkLeg({
          fromName: origin.shortName,
          fromLat: startLat,
          fromLon: startLon,
          toName: toStop.name,
          toLat: toStop.lat,
          toLon: toStop.lon,
          distMeters: lbl.walkMeters,
          startSec: idealStart,
          endSec,
          walkSpeedKmh: profile.walkSpeedKmh,
        }),
      );
    } else if (lbl.kind === "access_bubi" && lbl.bubiOriginDock && lbl.bubiDestDock) {
      const toStop = graph.getStop(lbl.stopIdx);
      const nextTransit = chain[i + 1];
      const oDock = lbl.bubiOriginDock;
      const dDock = lbl.bubiDestDock;
      const wTo = lbl.walkToDockM ?? 80;
      const wFrom = lbl.walkFromDockM ?? 140;
      const bikeDur = Math.max(60, (lbl.bikeEndSec ?? lbl.arrSec) - (lbl.bikeStartSec ?? lbl.startSec));
      const wToSec = Math.round(wTo / walkMps);
      const wFromSec = Math.round(wFrom / walkMps);

      // Anchor right before the boarded train/metro so we don't leave unnecessarily early!
      const targetBoardSec =
        nextTransit && nextTransit.kind === "transit" ? nextTransit.boardTimeSec : lbl.arrSec;
      const totalNeeded = wToSec + bikeDur + wFromSec + 45;
      const startSec = Math.max(lbl.startSec, targetBoardSec - totalNeeded);
      const bikeStartSec = startSec + wToSec;
      const bikeEndSec = bikeStartSec + bikeDur;

      legs.push(
        makeWalkLeg({
          fromName: origin.shortName,
          fromLat: startLat,
          fromLon: startLon,
          toName: oDock.name,
          toLat: oDock.lat,
          toLon: oDock.lon,
          distMeters: wTo,
          startSec,
          endSec: bikeStartSec,
          walkSpeedKmh: profile.walkSpeedKmh,
        }),
        makeBubiCorridorLeg({
          oDock,
          dDock,
          bikeDistM: lbl.bikeDistMeters ?? 1500,
          startSec: bikeStartSec,
          endSec: bikeEndSec,
          walkToM: wTo,
          walkFromM: wFrom,
        }),
        makeWalkLeg({
          fromName: dDock.name,
          fromLat: dDock.lat,
          fromLon: dDock.lon,
          toName: toStop.name,
          toLat: toStop.lat,
          toLon: toStop.lon,
          distMeters: wFrom,
          startSec: bikeEndSec,
          endSec: Math.min(targetBoardSec, bikeEndSec + wFromSec),
          walkSpeedKmh: profile.walkSpeedKmh,
        }),
      );
    } else if (lbl.kind === "transfer") {
      const fromStop = graph.getStop(lbl.prev.stopIdx);
      const toStop = graph.getStop(lbl.stopIdx);
      const dur = Math.max(20, Math.round(lbl.distM / walkMps));
      legs.push(
        makeWalkLeg({
          fromName: fromStop.name,
          fromLat: fromStop.lat,
          fromLon: fromStop.lon,
          toName: toStop.name,
          toLat: toStop.lat,
          toLon: toStop.lon,
          distMeters: lbl.distM,
          startSec: lbl.startSec,
          endSec: lbl.startSec + dur,
          walkSpeedKmh: profile.walkSpeedKmh,
        }),
      );
    } else if (lbl.kind === "transit") {
      const boardStop = graph.getStop(lbl.boardStopIdx);
      const alightStop = graph.getStop(lbl.stopIdx);

      if (lbl.patIdx < graph.basePatternCount && graph.base) {
        const pat = graph.base.patterns[lbl.patIdx];
        const S = pat.stopCount;
        const off = lbl.tripIdx * S;
        const depSec = pat.rtDep[off + lbl.boardPos];
        const arrSec = pat.rtArr[off + lbl.alightPos];
        const schedDep = pat.schedDep[off + lbl.boardPos];
        const schedArr = pat.schedArr[off + lbl.alightPos];
        const isRt = pat.tripRtMask[lbl.tripIdx] === 1;

        const shapeId = pat.tripShapeIds[lbl.tripIdx];
        let geom = sliceShapeToPolyline(
          graph.base.shapes.get(shapeId),
          boardStop.lat,
          boardStop.lon,
          alightStop.lat,
          alightStop.lon,
        );
        if (!geom) {
          const pts: Array<[number, number]> = [];
          for (let p = lbl.boardPos; p <= lbl.alightPos; p++) {
            const st = graph.getStop(pat.stopIndices[p]);
            pts.push([st.lon, st.lat]);
          }
          geom = encodePolyline(pts);
        }

        let distM = 0;
        for (let p = lbl.boardPos; p < lbl.alightPos; p++) {
          const s1 = graph.getStop(pat.stopIndices[p]);
          const s2 = graph.getStop(pat.stopIndices[p + 1]);
          distM += haversineMeters(s1.lat, s1.lon, s2.lat, s2.lon);
        }

        legs.push({
          mode: pat.mode,
          startTimeMs: depSec * 1000,
          endTimeMs: arrSec * 1000,
          durationSec: Math.max(30, arrSec - depSec),
          distanceMeters: Math.round(distM * 1.1),
          realTime: isRt,
          dataSource: "bkk",
          departureDelaySec: depSec - schedDep,
          arrivalDelaySec: arrSec - schedArr,
          fromName: boardStop.name,
          fromStopId: boardStop.id,
          fromLat: boardStop.lat,
          fromLon: boardStop.lon,
          fromPlatform: boardStop.platformCode,
          toName: alightStop.name,
          toStopId: alightStop.id,
          toLat: alightStop.lat,
          toLon: alightStop.lon,
          toPlatform: alightStop.platformCode,
          displayLine: pat.shortName,
          headsign: pat.tripHeadsigns[lbl.tripIdx] || null,
          trainNumber: null,
          tripId: pat.tripIds[lbl.tripIdx],
          agencyName: pat.agencyName,
          badgeBg: pat.badgeBg,
          badgeFg: pat.badgeFg,
          requiredSpeedKmh: null,
          bubi: null,
          liveVehicle: null,
          geometry: geom,
        });
      } else {
        const pat = graph.regionalPatterns[lbl.patIdx - graph.basePatternCount];
        const tr = pat.trips[lbl.tripIdx];
        const depSec = tr.rtDep[lbl.boardPos];
        const arrSec = tr.rtArr[lbl.alightPos];
        const schedDep = tr.schedDep[lbl.boardPos];
        const schedArr = tr.schedArr[lbl.alightPos];

        let geom = sliceEncodedPolyline(
          tr.geometry,
          boardStop.lat,
          boardStop.lon,
          alightStop.lat,
          alightStop.lon,
        );
        if (!geom) {
          const pts: Array<[number, number]> = [];
          for (let p = lbl.boardPos; p <= lbl.alightPos; p++) {
            const st = graph.getStop(pat.stopIndices[p]);
            pts.push([st.lon, st.lat]);
          }
          geom = encodePolyline(pts);
        }

        let distM = 0;
        for (let p = lbl.boardPos; p < lbl.alightPos; p++) {
          const s1 = graph.getStop(pat.stopIndices[p]);
          const s2 = graph.getStop(pat.stopIndices[p + 1]);
          distM += haversineMeters(s1.lat, s1.lon, s2.lat, s2.lon);
        }

        legs.push({
          mode: pat.mode,
          startTimeMs: depSec * 1000,
          endTimeMs: arrSec * 1000,
          durationSec: Math.max(30, arrSec - depSec),
          distanceMeters: Math.round(distM * 1.12),
          realTime: tr.realTime,
          dataSource: "emma",
          departureDelaySec: depSec - schedDep,
          arrivalDelaySec: arrSec - schedArr,
          fromName: boardStop.name,
          fromStopId: boardStop.id,
          fromLat: boardStop.lat,
          fromLon: boardStop.lon,
          fromPlatform: tr.platforms[lbl.boardPos] ?? boardStop.platformCode,
          toName: alightStop.name,
          toStopId: alightStop.id,
          toLat: alightStop.lat,
          toLon: alightStop.lon,
          toPlatform: tr.platforms[lbl.alightPos] ?? alightStop.platformCode,
          displayLine: pat.shortName,
          headsign: tr.headsign,
          trainNumber: tr.trainNumber,
          tripId: tr.tripId,
          agencyName: pat.agencyName,
          badgeBg: pat.badgeBg,
          badgeFg: pat.badgeFg,
          requiredSpeedKmh: null,
          bubi: null,
          liveVehicle: null,
          geometry: geom,
        });
      }
    }
  }

  // Final Egress to Destination
  const lastStop = graph.getStop(cand.fromLabel.stopIdx);
  if (cand.egressKind === "bubi" && cand.bubiOriginDock && cand.bubiDestDock) {
    const oDock = cand.bubiOriginDock;
    const dDock = cand.bubiDestDock;
    legs.push(
      makeWalkLeg({
        fromName: lastStop.name,
        fromLat: lastStop.lat,
        fromLon: lastStop.lon,
        toName: oDock.name,
        toLat: oDock.lat,
        toLon: oDock.lon,
        distMeters: cand.walkToDockM ?? 120,
        startSec: cand.egressStartSec,
        endSec: cand.bikeStartSec ?? cand.egressStartSec + 90,
        walkSpeedKmh: profile.walkSpeedKmh,
      }),
      makeBubiCorridorLeg({
        oDock,
        dDock,
        bikeDistM: cand.bikeDistMeters ?? 1500,
        startSec: cand.bikeStartSec ?? cand.egressStartSec + 90,
        endSec: cand.bikeEndSec ?? cand.finalArrSec - 60,
        walkToM: cand.walkToDockM ?? 120,
        walkFromM: cand.walkFromDockM ?? 90,
      }),
      makeWalkLeg({
        fromName: dDock.name,
        fromLat: dDock.lat,
        fromLon: dDock.lon,
        toName: destination.shortName,
        toLat: destination.lat,
        toLon: destination.lon,
        distMeters: cand.walkFromDockM ?? 90,
        startSec: cand.bikeEndSec ?? cand.finalArrSec - 60,
        endSec: cand.finalArrSec,
        walkSpeedKmh: profile.walkSpeedKmh,
      }),
    );
  } else {
    legs.push(
      makeWalkLeg({
        fromName: lastStop.name,
        fromLat: lastStop.lat,
        fromLon: lastStop.lon,
        toName: destination.shortName,
        toLat: destination.lat,
        toLon: destination.lon,
        distMeters: cand.egressDistM,
        startSec: cand.egressStartSec,
        endSec: cand.finalArrSec,
        walkSpeedKmh: profile.walkSpeedKmh,
      }),
    );
  }

  return legs;
}

// ============================================================================
// Public Entrypoint: Multi-Wave Pace- & Bubi-Aware Local McRAPTOR
// ============================================================================

export function runLocalMcRaptor(query: McRaptorQuery): McRaptorResult {
  const t0 = performance.now();
  const {
    timetable,
    regionalTrips,
    bubiStations,
    origin,
    destination,
    startLat,
    startLon,
    mode,
    referenceEpochSec,
    profile,
  } = query;

  const isLive = mode === "live";
  const graph = buildUnifiedGraph(timetable, regionalTrips);

  if (graph.totalStopCount === 0) {
    return {
      itineraries: [],
      stats: {
        raptorMs: Math.round((performance.now() - t0) * 10) / 10,
        wavesRun: 0,
        stopsInGraph: 0,
        patternsInGraph: 0,
        regionalTripsMerged: regionalTrips.length,
        rawPathsFound: 0,
      },
    };
  }

  // Precompute destination stop reachability map
  const destInBp = isInBudapest(destination.lat, destination.lon);
  const destRadius = destInBp ? 1150 : 2500;
  const nearDest = findUnifiedStopsNear(graph, destination.lat, destination.lon, destRadius).slice(
    0,
    56,
  );
  const destStopsMap = new Map<number, number>();
  for (const h of nearDest) {
    destStopsMap.set(h.stopIdx, Math.max(20, Math.round(h.distMeters * 1.24)));
  }

  // Nearest Bubi docks at origin & destination
  let origBubiDock: BubiDockMini | null = null;
  let origBubiWalkM = 0;
  let destBubiDock: BubiDockMini | null = null;
  let destBubiWalkM = 0;

  if (profile.allowBubi && bubiStations.length > 0) {
    if (isInBudapest(startLat, startLon)) {
      const d = findNearestBubiDocks(bubiStations, startLat, startLon, origin.shortName, {
        maxMeters: 500,
        limit: 1,
        requireBikes: isLive,
      })[0];
      if (d) {
        origBubiDock = {
          stationId: d.stationId,
          name: d.name,
          lat: d.lat,
          lon: d.lon,
          bikesAvailable: d.bikesAvailable,
          docksAvailable: d.docksAvailable,
        };
        origBubiWalkM = d.walkMeters;
      }
    }
    if (destInBp) {
      const d = findNearestBubiDocks(
        bubiStations,
        destination.lat,
        destination.lon,
        destination.shortName,
        {
          maxMeters: 500,
          limit: 1,
          requireDocks: isLive,
        },
      )[0];
      if (d) {
        destBubiDock = {
          stationId: d.stationId,
          name: d.name,
          lat: d.lat,
          lon: d.lon,
          bikesAvailable: d.bikesAvailable,
          docksAvailable: d.docksAvailable,
        };
        destBubiWalkM = d.walkMeters;
      }
    }
  }

  const straightKm = haversineMeters(startLat, startLon, destination.lat, destination.lon) / 1000;
  const maxTravelSec = Math.min(14_400, Math.max(4200, Math.round((straightKm / 18) * 3600) + 3600));

  // Build departure waves (Range-RAPTOR style) so the Decision Graph discovers
  // immediate departures, run-unlocks, AND slightly later direct/faster branches!
  let waveOffsets: Array<{ departSec: number; allowRun: boolean; horizonSec: number }>;
  if (mode === "arrive") {
    const earliestDep = referenceEpochSec - maxTravelSec;
    const span = Math.max(2400, Math.min(7200, maxTravelSec * 0.75));
    waveOffsets = [
      { departSec: earliestDep, allowRun: false, horizonSec: referenceEpochSec + 90 },
      { departSec: Math.round(earliestDep + span * 0.3), allowRun: false, horizonSec: referenceEpochSec + 90 },
      { departSec: Math.round(earliestDep + span * 0.58), allowRun: false, horizonSec: referenceEpochSec + 90 },
      { departSec: Math.round(earliestDep + span * 0.8), allowRun: false, horizonSec: referenceEpochSec + 90 },
    ];
  } else {
    waveOffsets = [
      {
        departSec: referenceEpochSec,
        allowRun: isLive && profile.allowRunUnlocks,
        horizonSec: referenceEpochSec + maxTravelSec,
      },
      {
        departSec: referenceEpochSec + 480, // +8 min
        allowRun: false,
        horizonSec: referenceEpochSec + maxTravelSec + 1200,
      },
      {
        departSec: referenceEpochSec + 1080, // +18 min
        allowRun: false,
        horizonSec: referenceEpochSec + maxTravelSec + 2400,
      },
    ];
  }

  const bubiIndex =
    profile.allowBubi && bubiStations.length > 0 ? buildBubiSpatialIndex(bubiStations) : null;
  const stopBubiMemo = new Map<number, { dock: BubiDockMini; walkMeters: number } | null>();

  const allCandidates: DestinationCandidate[] = [];
  for (const w of waveOffsets) {
    const hits = runMcRaptorWave({
      graph,
      startLat,
      startLon,
      destLat: destination.lat,
      destLon: destination.lon,
      originShort: origin.shortName,
      destShort: destination.shortName,
      departSec: w.departSec,
      maxHorizonSec: w.horizonSec,
      maxRounds: 3,
      profile,
      isLive,
      allowRunTiers: w.allowRun,
      bubiStations,
      bubiIndex,
      stopBubiMemo,
      destStopsMap,
      destBubiDock,
      destBubiWalkM,
      origBubiDock,
      origBubiWalkM,
    });
    for (const h of hits) allCandidates.push(h);
  }

  // Reconstruct legs & deduplicate cleanly:
  // Collapse redundant consecutive feeder departures that board the exact same trunk RAIL/COACH trip
  // (keeping the shortest total duration / latest comfortable departure!), so distinct lines & hubs shine!
  const deduped = new Map<string, CorridorLeg[]>();
  const itineraries: CorridorLeg[][] = [];

  // Optional pure-walk candidate when within 3.8 km
  if (straightKm * 1.24 <= 3.8) {
    const walkM = Math.max(50, estimateUrbanWalkMeters(startLat, startLon, destination.lat, destination.lon));
    const dur = Math.round(walkM / Math.max(0.85, profile.walkSpeedKmh / 3.6));
    const startSec = mode === "arrive" ? referenceEpochSec - dur : referenceEpochSec;
    const walkLegs = [
      makeWalkLeg({
        fromName: origin.shortName,
        fromLat: startLat,
        fromLon: startLon,
        toName: destination.shortName,
        toLat: destination.lat,
        toLon: destination.lon,
        distMeters: walkM,
        startSec,
        endSec: startSec + dur,
        walkSpeedKmh: profile.walkSpeedKmh,
      }),
    ];
    deduped.set("PURE_WALK", walkLegs);
  }

  // Sort candidates by arrival (or latest start for arrive-by) + shorter duration first
  allCandidates.sort((a, b) =>
    mode === "arrive"
      ? b.startSec - a.startSec || a.finalArrSec - b.finalArrSec
      : a.finalArrSec - b.finalArrSec ||
        (a.finalArrSec - a.startSec) - (b.finalArrSec - b.startSec) ||
        a.rounds - b.rounds ||
        a.paceTier - b.paceTier,
  );

  for (const cand of allCandidates) {
    const legs = reconstructLegs(cand, graph, origin, destination, startLat, startLon, profile);
    const mech = legs.filter((l) => l.mode !== "WALK" && l.mode !== "RUN");
    if (mech.length === 0) continue;

    const hasTrunk = mech.some((l) => l.mode === "RAIL" || l.mode === "COACH");
    const sig = hasTrunk
      ? mech
          .map((l) =>
            l.mode === "RAIL" || l.mode === "COACH"
              ? `${l.mode}:${l.tripId ?? l.displayLine}:${l.fromStopId ?? l.fromName}->${l.toStopId ?? l.toName}`
              : `${l.mode}:${l.displayLine}:${l.fromName}->${l.toName}`,
          )
          .join("|")
      : mech
          .map(
            (l) =>
              `${l.mode}:${l.displayLine}:${Math.round(l.startTimeMs / 180_000)}:${l.toName}`,
          )
          .join("|");

    const durMs = legs[legs.length - 1].endTimeMs - legs[0].startTimeMs;
    const prev = deduped.get(sig);
    if (!prev) {
      deduped.set(sig, legs);
    } else {
      const prevEnd = prev[prev.length - 1].endTimeMs;
      const curEnd = legs[legs.length - 1].endTimeMs;
      const prevDur = prevEnd - prev[0].startTimeMs;
      // Prefer earlier arrival, or same arrival with shorter wait / later comfortable departure!
      if (curEnd < prevEnd || (curEnd === prevEnd && durMs < prevDur)) {
        deduped.set(sig, legs);
      }
    }
    if (deduped.size >= 40) break;
  }

  for (const legs of deduped.values()) {
    itineraries.push(legs);
  }

  return {
    itineraries,
    stats: {
      raptorMs: Math.round((performance.now() - t0) * 10) / 10,
      wavesRun: waveOffsets.length,
      stopsInGraph: graph.totalStopCount,
      patternsInGraph: graph.basePatternCount + graph.regionalPatterns.length,
      regionalTripsMerged: regionalTrips.length,
      rawPathsFound: allCandidates.length,
    },
  };
}
