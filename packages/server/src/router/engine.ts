import {
  BUDAPEST_RAIL_HUBS,
  DEFAULT_USER_PROFILE,
  type BailoutOption,
  type CorridorItinerary,
  type CorridorLeg,
  type GeoPoint,
  type LiveVehicleSummary,
  type Place,
  type RouteTag,
  type TransferAnalysis,
  type UserProfile,
  type VehicleMarker,
  type WeatherSnapshot,
  estimateUrbanWalkMeters,
  formatBudapestTime,
  getModeTransferBaseSec,
  haversineMeters,
  isInBudapest,
} from "@commute/shared";
import type { LineReliability } from "../db/telemetry.js";
import { type BubiStationRecord, findNearestBubiDocks } from "../feeds/bubi.js";
import type { RawEmmaItinerary } from "../feeds/emma.js";
import type { BkkPrecisionEntry, MavFareInfo, NormalizedTrip } from "../feeds/types.js";

export interface HybridRouterContext {
  readonly origin: Place;
  readonly destination: Place;
  readonly mode: "live" | "depart" | "arrive";
  readonly referenceTimeMs: number;
  readonly gps: GeoPoint | null;
  readonly profile: UserProfile;
  readonly rawItineraries: ReadonlyArray<RawEmmaItinerary>;
  readonly bkkOverlay: ReadonlyArray<BkkPrecisionEntry>;
  readonly vehicles: ReadonlyArray<VehicleMarker>;
  readonly bubiStations: ReadonlyArray<BubiStationRecord>;
  readonly fares: ReadonlyMap<string, MavFareInfo>;
  readonly bailoutTrips: ReadonlyArray<NormalizedTrip>;
  readonly weather: WeatherSnapshot | null;
  readonly getReliability: (line: string, stopId: string | null) => LineReliability | null;
  readonly baseSource?: "custom-engine" | "hybrid-engine";
}

export interface HybridRouterOutput {
  readonly itineraries: ReadonlyArray<CorridorItinerary>;
  readonly candidatesGenerated: number;
  readonly bkkOverlayMatches: number;
  readonly bubiConsidered: boolean;
}

const BOARDING_BUFFER_SEC = 20;

function isWalkOrRun(mode: CorridorLeg["mode"]): boolean {
  return mode === "WALK" || mode === "RUN";
}

function isTransit(mode: CorridorLeg["mode"]): boolean {
  return !isWalkOrRun(mode) && mode !== "BIKE_SHARE";
}

function getPriorDelayStdSec(mode: CorridorLeg["mode"]): number {
  switch (mode) {
    case "SUBWAY":
      return 45;
    case "BIKE_SHARE":
      return 60;
    case "TRAM":
      return 105;
    case "BUS":
      return 160;
    case "RAIL":
      return 230;
    case "COACH":
      return 260;
    default:
      return 120;
  }
}

function applyBkkOverlayToLegs(
  legs: ReadonlyArray<CorridorLeg>,
  bkkByTripStop: ReadonlyMap<string, BkkPrecisionEntry>,
): { legs: CorridorLeg[]; matched: number } {
  let matched = 0;
  const updated = legs.map((leg): CorridorLeg => {
    if (!leg.tripId?.startsWith("BKK:") || !leg.fromStopId) return leg;
    const hit = bkkByTripStop.get(`${leg.tripId}|${leg.fromStopId}`);
    if (!hit || !hit.realTime || hit.predictedDepMs === null) return leg;
    matched += 1;
    const deltaMs = hit.predictedDepMs - leg.startTimeMs;
    return {
      ...leg,
      startTimeMs: hit.predictedDepMs,
      endTimeMs: leg.endTimeMs + deltaMs,
      departureDelaySec: hit.delaySec,
      arrivalDelaySec: hit.delaySec,
      realTime: true,
      dataSource: "bkk",
    };
  });
  return { legs: updated, matched };
}

function bindLiveVehicles(
  legs: ReadonlyArray<CorridorLeg>,
  vehiclesByTrip: ReadonlyMap<string, VehicleMarker>,
): CorridorLeg[] {
  return legs.map((leg): CorridorLeg => {
    if (!leg.tripId || !isTransit(leg.mode)) return leg;
    const v = vehiclesByTrip.get(leg.tripId);
    if (!v) return leg;
    const dist = Math.round(haversineMeters(v.lat, v.lon, leg.fromLat, leg.fromLon));
    const liveVehicle: LiveVehicleSummary = {
      vehicleId: v.vehicleId,
      lat: v.lat,
      lon: v.lon,
      speedKmh: v.speedKmh,
      heading: v.heading,
      status: v.status,
      distanceToBoardMeters: dist,
      isStalled: v.isStalled,
      stalledSeconds: v.stalledSeconds,
      lastUpdatedMs: v.lastUpdatedMs,
    };
    return { ...leg, liveVehicle };
  });
}

function synthesizeBubiVariants(
  baseItineraries: ReadonlyArray<CorridorLeg[]>,
  ctx: HybridRouterContext,
): { variants: CorridorLeg[][]; bubiConsidered: boolean } {
  const { origin, destination, profile, bubiStations, mode, referenceTimeMs } = ctx;
  if (!profile.allowBubi || bubiStations.length === 0) {
    return { variants: [], bubiConsidered: false };
  }

  const isLive = mode === "live";
  const walkMps = Math.max(0.8, profile.walkSpeedKmh / 3.6);
  const bikeMps = Math.max(3.0, profile.bikeSpeedKmh / 3.6);
  const variants: CorridorLeg[][] = [];
  let bubiConsidered = false;

  const origInBp = isInBudapest(origin.lat, origin.lon);
  const destInBp = isInBudapest(destination.lat, destination.lon);

  // 1. Direct MOL Bubi point-to-point inside Budapest (when <= 6.5km straight-line)
  const straightDist = haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon);
  if (origInBp && destInBp && straightDist >= 650 && straightDist <= 6500) {
    const oDock = findNearestBubiDocks(bubiStations, origin.lat, origin.lon, origin.shortName, {
      maxMeters: 500,
      limit: 1,
      requireBikes: isLive,
    })[0];
    const dDock = findNearestBubiDocks(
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

    if (oDock && dDock && oDock.stationId !== dDock.stationId) {
      bubiConsidered = true;
      const bikeDist = Math.round(haversineMeters(oDock.lat, oDock.lon, dDock.lat, dDock.lon) * 1.24);
      const walkToSec = Math.round(oDock.walkMeters / walkMps);
      const bikeSec = Math.round(bikeDist / bikeMps) + 45;
      const walkFromSec = Math.round(dDock.walkMeters / walkMps);
      const startMs =
        mode === "arrive"
          ? referenceTimeMs - (walkToSec + bikeSec + walkFromSec) * 1000
          : referenceTimeMs;
      const bikeStartMs = startMs + walkToSec * 1000;
      const bikeEndMs = bikeStartMs + bikeSec * 1000;
      const endMs = bikeEndMs + walkFromSec * 1000;

      variants.push([
        makeSimpleWalkLeg(
          origin.shortName,
          origin.lat,
          origin.lon,
          oDock.name,
          oDock.lat,
          oDock.lon,
          oDock.walkMeters,
          startMs,
          bikeStartMs,
          profile.walkSpeedKmh,
        ),
        makeBubiLeg(oDock, dDock, bikeDist, bikeStartMs, bikeEndMs, profile.bikeSpeedKmh),
        makeSimpleWalkLeg(
          dDock.name,
          dDock.lat,
          dDock.lon,
          destination.shortName,
          destination.lat,
          destination.lon,
          dDock.walkMeters,
          bikeEndMs,
          endMs,
          profile.walkSpeedKmh,
        ),
      ]);
    }
  }

  // 2. MOL Bubi + Rail (Origin in Budapest -> Rail Hub OR Rail Hub -> Destination in Budapest)
  const seenRailTrips = new Set<string>();
  for (const legs of baseItineraries) {
    const railIdx = legs.findIndex((l) => l.mode === "RAIL");
    if (railIdx === -1) continue;
    const railLeg = legs[railIdx];
    const railKey = railLeg.tripId ?? `${railLeg.displayLine}:${railLeg.startTimeMs}`;

    // Case A: Replace Budapest origin feeder with MOL Bubi -> Rail Hub
    if (origInBp && railIdx > 0 && !seenRailTrips.has(`pre:${railKey}`)) {
      const hub = BUDAPEST_RAIL_HUBS.find(
        (h) => h.bubiArea && haversineMeters(railLeg.fromLat, railLeg.fromLon, h.lat, h.lon) < 500,
      );
      if (hub) {
        const oDock = findNearestBubiDocks(bubiStations, origin.lat, origin.lon, origin.shortName, {
          maxMeters: 500,
          limit: 1,
          requireBikes: isLive,
        })[0];
        const hubDock = findNearestBubiDocks(bubiStations, hub.lat, hub.lon, hub.name, {
          maxMeters: 450,
          limit: 1,
          requireDocks: isLive,
        })[0];

        if (oDock && hubDock && oDock.stationId !== hubDock.stationId) {
          bubiConsidered = true;
          const bikeDist = Math.round(
            haversineMeters(oDock.lat, oDock.lon, hubDock.lat, hubDock.lon) * 1.26,
          );
          if (bikeDist >= 500 && bikeDist <= 8500) {
            const walkToDock =
              isLive &&
              ctx.gps &&
              haversineMeters(ctx.gps.lat, ctx.gps.lon, origin.lat, origin.lon) < 3000
                ? Math.max(20, estimateUrbanWalkMeters(ctx.gps.lat, ctx.gps.lon, oDock.lat, oDock.lon))
                : oDock.walkMeters;
            const walkFromDock = Math.max(120, hubDock.walkMeters);
            const walkToSec = Math.round(walkToDock / walkMps);
            const bikeSec = Math.round(bikeDist / bikeMps) + 50;
            const walkFromSec = Math.round(walkFromDock / walkMps);
            const totalNeededSec = walkToSec + bikeSec + walkFromSec + BOARDING_BUFFER_SEC;

            const availSec = (railLeg.startTimeMs - referenceTimeMs) / 1000;
            const feasible =
              !isLive || (availSec >= walkToSec + walkFromSec + 180 && (bikeDist / Math.max(120, availSec - walkToSec - walkFromSec - 70)) * 3.6 <= 25);

            if (feasible) {
              seenRailTrips.add(`pre:${railKey}`);
              const startMs = isLive
                ? Math.max(referenceTimeMs, railLeg.startTimeMs - (totalNeededSec + 90) * 1000)
                : railLeg.startTimeMs - (totalNeededSec + 90) * 1000;
              const bikeStartMs = startMs + walkToSec * 1000;
              const actualBikeSec = Math.min(
                bikeSec,
                Math.max(240, Math.round((railLeg.startTimeMs - bikeStartMs) / 1000 - walkFromSec - 30)),
              );
              const bikeEndMs = bikeStartMs + actualBikeSec * 1000;
              const reqBikeKmh = Math.round((bikeDist / actualBikeSec) * 3.6 * 10) / 10;

              variants.push([
                makeSimpleWalkLeg(
                  origin.shortName,
                  ctx.gps?.lat ?? origin.lat,
                  ctx.gps?.lon ?? origin.lon,
                  oDock.name,
                  oDock.lat,
                  oDock.lon,
                  walkToDock,
                  startMs,
                  bikeStartMs,
                  profile.walkSpeedKmh,
                ),
                makeBubiLeg(oDock, hubDock, bikeDist, bikeStartMs, bikeEndMs, reqBikeKmh, walkToDock, walkFromDock),
                makeSimpleWalkLeg(
                  hubDock.name,
                  hubDock.lat,
                  hubDock.lon,
                  railLeg.fromName,
                  railLeg.fromLat,
                  railLeg.fromLon,
                  walkFromDock,
                  bikeEndMs,
                  bikeEndMs + walkFromSec * 1000,
                  profile.walkSpeedKmh,
                ),
                ...legs.slice(railIdx),
              ]);
            }
          }
        }
      }
    }

    // Case B: Replace Budapest destination egress with Rail Hub -> MOL Bubi
    if (destInBp && railIdx < legs.length - 1 && !seenRailTrips.has(`post:${railKey}`)) {
      const hub = BUDAPEST_RAIL_HUBS.find(
        (h) => h.bubiArea && haversineMeters(railLeg.toLat, railLeg.toLon, h.lat, h.lon) < 500,
      );
      if (hub) {
        const hubDock = findNearestBubiDocks(bubiStations, hub.lat, hub.lon, hub.name, {
          maxMeters: 450,
          limit: 1,
          requireBikes: isLive,
        })[0];
        const dDock = findNearestBubiDocks(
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

        if (hubDock && dDock && hubDock.stationId !== dDock.stationId) {
          bubiConsidered = true;
          const bikeDist = Math.round(
            haversineMeters(hubDock.lat, hubDock.lon, dDock.lat, dDock.lon) * 1.26,
          );
          if (bikeDist >= 500 && bikeDist <= 8500) {
            seenRailTrips.add(`post:${railKey}`);
            const walkToDock = Math.max(120, hubDock.walkMeters);
            const walkFromDock = dDock.walkMeters;
            const walkToSec = Math.round(walkToDock / walkMps);
            const bikeSec = Math.round(bikeDist / bikeMps) + 50;
            const walkFromSec = Math.round(walkFromDock / walkMps);
            const bikeStartMs = railLeg.endTimeMs + walkToSec * 1000;
            const bikeEndMs = bikeStartMs + bikeSec * 1000;
            const finalEndMs = bikeEndMs + walkFromSec * 1000;

            variants.push([
              ...legs.slice(0, railIdx + 1),
              makeSimpleWalkLeg(
                railLeg.toName,
                railLeg.toLat,
                railLeg.toLon,
                hubDock.name,
                hubDock.lat,
                hubDock.lon,
                walkToDock,
                railLeg.endTimeMs,
                bikeStartMs,
                profile.walkSpeedKmh,
              ),
              makeBubiLeg(hubDock, dDock, bikeDist, bikeStartMs, bikeEndMs, profile.bikeSpeedKmh, walkToDock, walkFromDock),
              makeSimpleWalkLeg(
                dDock.name,
                dDock.lat,
                dDock.lon,
                destination.shortName,
                destination.lat,
                destination.lon,
                walkFromDock,
                bikeEndMs,
                finalEndMs,
                profile.walkSpeedKmh,
              ),
            ]);
          }
        }
      }
    }
  }

  return { variants, bubiConsidered };
}

function makeSimpleWalkLeg(
  fromName: string,
  fromLat: number,
  fromLon: number,
  toName: string,
  toLat: number,
  toLon: number,
  distanceMeters: number,
  startTimeMs: number,
  endTimeMs: number,
  walkSpeedKmh: number,
): CorridorLeg {
  const durationSec = Math.max(15, Math.round((endTimeMs - startTimeMs) / 1000));
  const speed = (distanceMeters / durationSec) * 3.6;
  const isRun = speed > walkSpeedKmh + 2.0;
  return {
    mode: isRun ? "RUN" : "WALK",
    startTimeMs,
    endTimeMs,
    durationSec,
    distanceMeters: Math.round(distanceMeters),
    realTime: false,
    dataSource: "computed",
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    fromName,
    fromStopId: null,
    fromLat,
    fromLon,
    fromPlatform: null,
    toName,
    toStopId: null,
    toLat,
    toLon,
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
  };
}

function makeBubiLeg(
  originDock: { stationId: string; name: string; lat: number; lon: number; bikesAvailable: number; walkMeters: number },
  destDock: { stationId: string; name: string; lat: number; lon: number; docksAvailable: number; walkMeters: number },
  distanceMeters: number,
  startTimeMs: number,
  endTimeMs: number,
  speedKmh: number,
  walkToDockMeters = originDock.walkMeters,
  walkFromDockMeters = destDock.walkMeters,
): CorridorLeg {
  return {
    mode: "BIKE_SHARE",
    startTimeMs,
    endTimeMs,
    durationSec: Math.max(60, Math.round((endTimeMs - startTimeMs) / 1000)),
    distanceMeters,
    realTime: true,
    dataSource: "bubi",
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    fromName: originDock.name,
    fromStopId: null,
    fromLat: originDock.lat,
    fromLon: originDock.lon,
    fromPlatform: null,
    toName: destDock.name,
    toStopId: null,
    toLat: destDock.lat,
    toLon: destDock.lon,
    toPlatform: null,
    displayLine: "MOL Bubi",
    headsign: `${originDock.bikesAvailable} bikes · ${destDock.docksAvailable} free docks`,
    trainNumber: null,
    tripId: null,
    agencyName: "MOL Bubi",
    badgeBg: "#84CC16",
    badgeFg: "#0F172A",
    requiredSpeedKmh: speedKmh,
    bubi: {
      originDockId: originDock.stationId,
      originDockName: originDock.name,
      originBikesAvailable: originDock.bikesAvailable,
      destDockId: destDock.stationId,
      destDockName: destDock.name,
      destDocksAvailable: destDock.docksAvailable,
      walkToDockMeters,
      walkFromDockMeters,
    },
    liveVehicle: null,
  };
}

function evaluateTransfers(
  legs: ReadonlyArray<CorridorLeg>,
  profile: UserProfile,
  getReliability: HybridRouterContext["getReliability"],
): TransferAnalysis[] {
  const analyses: TransferAnalysis[] = [];
  for (let i = 0; i < legs.length - 1; i++) {
    const fromLeg = legs[i];
    if (isWalkOrRun(fromLeg.mode)) continue;

    let walkMeters = 0;
    let nextLeg: CorridorLeg | null = null;
    for (let j = i + 1; j < legs.length; j++) {
      if (isWalkOrRun(legs[j].mode)) {
        walkMeters += legs[j].distanceMeters;
      } else {
        nextLeg = legs[j];
        break;
      }
    }
    if (!nextLeg) continue;

    if (walkMeters === 0) {
      walkMeters = Math.max(
        40,
        Math.round(haversineMeters(fromLeg.toLat, fromLeg.toLon, nextLeg.fromLat, nextLeg.fromLon) * 1.25),
      );
    }

    // Transfers INTO an on-demand MOL Bubi bike cannot be "missed" due to train delay —
    // reliability depends only on bike availability at the dock, not timetable slack!
    if (nextLeg.mode === "BIKE_SHARE") {
      const bikes = nextLeg.bubi?.originBikesAvailable ?? 0;
      const catchProbability = bikes >= 5 ? 0.98 : bikes >= 2 ? 0.92 : bikes === 1 ? 0.78 : 0.4;
      const riskLevel: TransferAnalysis["riskLevel"] =
        bikes >= 2 ? "safe" : bikes === 1 ? "tight" : "risky";
      const bikeWord = bikes === 1 ? "bike" : "bikes";
      analyses.push({
        atHubName: nextLeg.fromName,
        fromLine: fromLeg.displayLine,
        toLine: nextLeg.displayLine,
        walkMeters,
        requiredTransferSec: Math.round((walkMeters / (5.0 / 3.6)) * profile.transferPaceFactor),
        availableGapSec: Math.round((nextLeg.startTimeMs - fromLeg.endTimeMs) / 1000),
        slackSec: 999,
        catchProbability,
        reliabilitySource: "prior",
        sampleCount: 0,
        riskLevel,
        note: `On-demand pickup — ${bikes} ${bikeWord} ready at ${nextLeg.fromName} (${walkMeters}m walk, no departure cutoff)`,
      });
      continue;
    }

    const baseSec = getModeTransferBaseSec(fromLeg.mode, nextLeg.mode, walkMeters);
    const requiredTransferSec = Math.round(baseSec * profile.transferPaceFactor);
    const availableGapSec = Math.round((nextLeg.startTimeMs - fromLeg.endTimeMs) / 1000);
    const slackSec = availableGapSec - requiredTransferSec;

    const empirical = getReliability(fromLeg.displayLine, fromLeg.toStopId ?? fromLeg.fromStopId);
    let delayScaleSec: number;
    let reliabilitySource: "empirical" | "prior";
    let sampleCount: number;

    if (empirical && empirical.sampleCount >= 5) {
      reliabilitySource = "empirical";
      sampleCount = empirical.sampleCount;
      delayScaleSec = Math.max(
        60,
        empirical.p90DelaySec - Math.max(0, fromLeg.arrivalDelaySec) * 0.5,
      );
    } else {
      reliabilitySource = "prior";
      sampleCount = empirical?.sampleCount ?? 0;
      delayScaleSec = getPriorDelayStdSec(fromLeg.mode);
    }

    const stallPenalty = fromLeg.liveVehicle?.isStalled ? 180 : 0;
    const z = (slackSec - stallPenalty - 20) / Math.max(55, delayScaleSec * 0.65);
    const catchProbability = Math.round(Math.min(0.99, Math.max(0.05, 1 / (1 + Math.exp(-z)))) * 100) / 100;

    const riskLevel: TransferAnalysis["riskLevel"] =
      catchProbability >= 0.86
        ? "safe"
        : catchProbability >= 0.68
          ? "tight"
          : catchProbability >= 0.45
            ? "risky"
            : "critical";

    const gapMin = Math.max(0, Math.round(availableGapSec / 60));
    const reqMin = Math.max(1, Math.round(requiredTransferSec / 60));
    const note =
      fromLeg.liveVehicle?.isStalled
        ? `${fromLeg.displayLine} appears stalled — transfer at risk (${gapMin}m gap)`
        : riskLevel === "safe"
          ? `Comfortable ${gapMin}m transfer (${walkMeters}m, ~${reqMin}m needed)`
          : riskLevel === "tight"
            ? `Brisk ${gapMin}m transfer (${walkMeters}m · ${Math.round(catchProbability * 100)}% catch rate)`
            : `Tight ${gapMin}m transfer — may need a jog (${Math.round(catchProbability * 100)}% catch rate)`;

    analyses.push({
      atHubName: nextLeg.fromName,
      fromLine: fromLeg.displayLine,
      toLine: nextLeg.displayLine,
      walkMeters,
      requiredTransferSec,
      availableGapSec,
      slackSec,
      catchProbability,
      reliabilitySource,
      sampleCount,
      riskLevel,
      note,
    });
  }
  return analyses;
}

function buildBailouts(
  legs: ReadonlyArray<CorridorLeg>,
  bailoutTrips: ReadonlyArray<NormalizedTrip>,
  finalArrivalMs: number,
): BailoutOption[] {
  if (bailoutTrips.length === 0) return [];
  const bailouts: BailoutOption[] = [];

  // Look for transit legs boarded after an earlier transit/bubi leg
  let seenFirstMechanized = false;
  for (const leg of legs) {
    if (isWalkOrRun(leg.mode)) continue;
    if (!seenFirstMechanized) {
      seenFirstMechanized = true;
      continue;
    }
    if (!isTransit(leg.mode)) continue;

    // Find next trip in bailoutTrips serving the same boarding & alighting stop area after leg.startTimeMs
    let bestNext: {
      trip: NormalizedTrip;
      depMs: number;
      arrMs: number;
      platform: string | null;
    } | null = null;

    for (const trip of bailoutTrips) {
      if (trip.tripId === leg.tripId) continue;
      const fromIdx = trip.stops.findIndex(
        (s) =>
          (leg.fromStopId && (s.stopId === leg.fromStopId || s.parentStationId === leg.fromStopId.replace(/_\d+$/, ""))) ||
          haversineMeters(s.lat, s.lon, leg.fromLat, leg.fromLon) < 350,
      );
      if (fromIdx === -1) continue;
      const fromSt = trip.stops[fromIdx];
      if (fromSt.realtimeDepartureMs <= leg.startTimeMs + 60_000) continue;
      if (fromSt.realtimeDepartureMs - leg.startTimeMs > 90 * 60_000) continue;

      const toSt = trip.stops
        .slice(fromIdx + 1)
        .find(
          (s) =>
            (leg.toStopId && (s.stopId === leg.toStopId || s.parentStationId === leg.toStopId.replace(/_\d+$/, ""))) ||
            haversineMeters(s.lat, s.lon, leg.toLat, leg.toLon) < 450,
        );
      if (!toSt) continue;

      if (!bestNext || toSt.realtimeArrivalMs < bestNext.arrMs) {
        bestNext = {
          trip,
          depMs: fromSt.realtimeDepartureMs,
          arrMs: toSt.realtimeArrivalMs,
          platform: fromSt.platform,
        };
      }
    }

    if (bestNext) {
      const egressAfterMs = Math.max(0, finalArrivalMs - leg.endTimeMs);
      const fallbackArrivalMs = bestNext.arrMs + egressAfterMs;
      const delayMin = Math.max(1, Math.round((fallbackArrivalMs - finalArrivalMs) / 60_000));
      const waitMin = Math.max(1, Math.round((bestNext.depMs - leg.startTimeMs) / 60_000));
      const plat = bestNext.platform ? ` (plat ${bestNext.platform})` : "";
      bailouts.push({
        ifMissedAtHub: leg.fromName,
        missedLine: leg.displayLine,
        fallbackLine: bestNext.trip.displayLine,
        fallbackPlatform: bestNext.platform,
        fallbackDepartureMs: bestNext.depMs,
        fallbackArrivalMs,
        delayMinutesVsOriginal: delayMin,
        waitMinutes: waitMin,
        summary: `If you miss ${leg.displayLine} at ${leg.fromName} → take ${bestNext.trip.displayLine}${plat} at ${formatBudapestTime(bestNext.depMs)} (+${delayMin}m arrival)`,
      });
    }
  }
  return bailouts.slice(0, 2);
}

export function buildHybridCorridorRoutes(ctx: HybridRouterContext): HybridRouterOutput {
  const isLive = ctx.mode === "live";
  const isArriveBy = ctx.mode === "arrive";
  const profile = ctx.profile ?? DEFAULT_USER_PROFILE;

  const bkkByTripStop = new Map<string, BkkPrecisionEntry>();
  for (const e of ctx.bkkOverlay) {
    bkkByTripStop.set(`${e.tripId}|${e.stopId}`, e);
  }

  const vehiclesByTrip = new Map<string, VehicleMarker>();
  for (const v of ctx.vehicles) {
    if (v.tripId) vehiclesByTrip.set(v.tripId, v);
  }

  let bkkOverlayMatches = 0;
  const enrichedBase: CorridorLeg[][] = ctx.rawItineraries.map((raw) => {
    const renamed = raw.legs.map((l) => ({
      ...l,
      fromName: l.fromName === "Origin" ? ctx.origin.shortName : l.fromName,
      toName: l.toName === "Destination" ? ctx.destination.shortName : l.toName,
    }));
    const { legs: withBkk, matched } = applyBkkOverlayToLegs(renamed, bkkByTripStop);
    bkkOverlayMatches += matched;
    return bindLiveVehicles(withBkk, vehiclesByTrip);
  });

  const { variants: bubiVariants, bubiConsidered } = synthesizeBubiVariants(enrichedBase, ctx);

  const baseSource = ctx.baseSource ?? "hybrid-engine";
  const allLegLists: Array<{ legs: CorridorLeg[]; source: "custom-engine" | "hybrid-engine" }> = [
    ...enrichedBase.map((legs) => ({ legs, source: baseSource })),
    ...bubiVariants.map((legs) => ({ legs, source: "custom-engine" as const })),
  ];

  const isRainingOrigin = Boolean(ctx.weather?.origin.isRaining);
  const isRainingDest = Boolean(ctx.weather?.destination.isRaining);
  const rainPenaltyActive = isRainingOrigin || isRainingDest || profile.rainShield;

  const candidates: CorridorItinerary[] = [];

  for (const entry of allLegLists) {
    const legs = entry.legs;
    if (legs.length === 0) continue;

    // Recompute actual required access speed in live mode
    const firstNonWalk = legs.find((l) => !isWalkOrRun(l.mode));
    const initialWalk = isWalkOrRun(legs[0].mode) ? legs[0] : null;
    let requiredAccessSpeedKmh = profile.walkSpeedKmh;

    if (isLive && firstNonWalk && firstNonWalk.mode !== "BIKE_SHARE") {
      const dist =
        ctx.gps && haversineMeters(ctx.gps.lat, ctx.gps.lon, ctx.origin.lat, ctx.origin.lon) < 5000
          ? Math.max(15, estimateUrbanWalkMeters(ctx.gps.lat, ctx.gps.lon, firstNonWalk.fromLat, firstNonWalk.fromLon))
          : Math.max(15, initialWalk?.distanceMeters ?? 50);
      const availSec = (firstNonWalk.startTimeMs - ctx.referenceTimeMs) / 1000 - BOARDING_BUFFER_SEC;
      if (availSec <= 10) continue;
      requiredAccessSpeedKmh = (dist / availSec) * 3.6;
      const maxAllowed = profile.allowRunUnlocks
        ? profile.maxSprintKmh + 1.0
        : profile.walkSpeedKmh + 1.0;
      if (requiredAccessSpeedKmh > maxAllowed) continue;
    }

    const startTimeMs = legs[0].startTimeMs;
    const endTimeMs = legs[legs.length - 1].endTimeMs;
    if (isArriveBy && endTimeMs > ctx.referenceTimeMs + 120_000) continue;

    const durationSec = Math.max(60, Math.round((endTimeMs - startTimeMs) / 1000));
    const totalWalkMeters = legs
      .filter((l) => isWalkOrRun(l.mode))
      .reduce((acc, l) => acc + l.distanceMeters, 0);
    const totalBikeMeters = legs
      .filter((l) => l.mode === "BIKE_SHARE")
      .reduce((acc, l) => acc + l.distanceMeters, 0);
    const mechanized = legs.filter((l) => !isWalkOrRun(l.mode));
    const transfers = Math.max(0, mechanized.length - 1);

    const transferAnalyses = evaluateTransfers(legs, profile, ctx.getReliability);
    const overallReliability =
      transferAnalyses.length === 0
        ? 0.97
        : Math.round(transferAnalyses.reduce((acc, t) => acc * t.catchProbability, 1) * 100) / 100;
    const minCatchProbability =
      transferAnalyses.length === 0
        ? 0.97
        : Math.min(...transferAnalyses.map((t) => t.catchProbability));

    const bailouts = buildBailouts(legs, ctx.bailoutTrips, endTimeMs);

    // MÁV fare, Hungary Pass (Országbérlet) & Student Card enrichment
    const railLeg = legs.find((l) => l.mode === "RAIL");
    const isIcLeg = Boolean(
      railLeg && /^(IC|EC|RJ)\b/i.test(railLeg.displayLine.trim()),
    );
    const fareInfo = railLeg?.trainNumber
      ? ctx.fares.get(`${railLeg.trainNumber}:${isIcLeg ? "ic" : "std"}`) ??
        ctx.fares.get(railLeg.trainNumber)
      : undefined;

    const reservationRequired =
      fareInfo?.reservationRequired ?? isIcLeg;
    const fullness = fareInfo?.fullness ?? null;
    const hasBubi = legs.some((l) => l.mode === "BIKE_SHARE");
    const hasTransit = legs.some((l) => isTransit(l.mode));

    let fareHuf: number | null = fareInfo?.fareHuf ?? null;
    let coveredByPass = false;
    let fareLabel: string | null = null;

    if (profile.hasHungaryPass) {
      if (railLeg) {
        if (fareHuf === 0 || (!reservationRequired && fareHuf === null)) {
          fareHuf = 0;
          coveredByPass = true;
          fareLabel = "0 Ft · Hungary Pass";
        } else if (fareHuf !== null && fareHuf > 0) {
          coveredByPass = false;
          fareLabel = `${fareHuf} Ft · Seat res`;
        } else {
          coveredByPass = false;
          fareLabel = "Seat res needed";
        }
      } else if (hasTransit) {
        // Hungary Pass covers BKK, Volán regional coaches, and suburban rail (HÉV)
        fareHuf = 0;
        coveredByPass = true;
        fareLabel = "0 Ft · Hungary Pass";
      }
    } else if (railLeg && fareHuf !== null) {
      if (profile.hasStudentCard) {
        fareLabel = reservationRequired
          ? `${fareHuf} Ft · Student + Res`
          : `${fareHuf} Ft · Student 50%`;
      } else {
        fareLabel = reservationRequired ? `${fareHuf} Ft · IC Res` : `${fareHuf} Ft`;
      }
    }

    const isDirectCoach = legs.some((l) => l.mode === "COACH") && !railLeg;
    const hasDelayRescue = legs.some((l) => isTransit(l.mode) && l.realTime && l.departureDelaySec >= 120);

    let weatherPenalty = 0;
    if (rainPenaltyActive) {
      if (hasBubi) weatherPenalty += isRainingOrigin || isRainingDest ? 16 : 6;
      if (totalWalkMeters > 1200) weatherPenalty += isRainingOrigin || isRainingDest ? 14 : 6;
      else if (totalWalkMeters > 600) weatherPenalty += isRainingOrigin ? 5 : 2;
    }

    const tags: RouteTag[] = [];
    if (hasBubi) tags.push("BUBI_EXPRESS");
    if (isDirectCoach) tags.push("DIRECT_COACH");
    if (hasDelayRescue) tags.push("DELAY_RESCUE");
    if (reservationRequired) tags.push("RESERVATION_REQUIRED");
    else if (railLeg) tags.push("NO_RESERVATION");
    if (rainPenaltyActive && !hasBubi && totalWalkMeters <= 800) tags.push("RAIN_SHIELD");

    const minutesFromRef = (endTimeMs - ctx.referenceTimeMs) / 60_000;
    const runEffortPenalty = Math.max(0, requiredAccessSpeedKmh - profile.walkSpeedKmh) * 2.0;
    const riskPenalty = (1 - overallReliability) * 32;
    const walkPenalty = (totalWalkMeters / 1000) * 3.5;
    const resPenalty = profile.preferNoReservation && reservationRequired ? 14 : 0;
    const score =
      Math.round(
        (minutesFromRef + runEffortPenalty + riskPenalty + walkPenalty + weatherPenalty + resPenalty) *
          10,
      ) / 10;

    // Deduplication signature collapsing coupled trains & minor walk differences
    const sig = mechanized
      .map((l) => `${l.mode}:${l.trainNumber ?? l.displayLine}:${Math.round(l.startTimeMs / 60_000)}`)
      .join("|");

    candidates.push({
      id: `${sig}-${Math.round(endTimeMs / 60_000)}`,
      legs,
      startTimeMs,
      endTimeMs,
      durationSec,
      totalWalkMeters,
      totalBikeMeters,
      transfers,
      transferAnalyses,
      overallReliability,
      minCatchProbability,
      bailouts,
      tags,
      fareHuf,
      fareLabel,
      coveredByPass,
      reservationRequired,
      fullness,
      weatherPenalty,
      requiredAccessSpeedKmh: Math.round(requiredAccessSpeedKmh * 10) / 10,
      runUnlockSavingsMin: null,
      paretoOptimal: false,
      score,
      source: entry.source,
    });
  }

  // Deduplicate by signature, preferring cleaner / lower-score variant
  const deduped = new Map<string, CorridorItinerary>();
  for (const it of candidates) {
    const prev = deduped.get(it.id);
    if (!prev || it.score < prev.score) {
      deduped.set(it.id, it);
    }
  }

  let pool = [...deduped.values()];

  // Detect RUN_UNLOCK routes (jogging/running arrives >= 7 min earlier than best comfortable walk!)
  const walkOnlyRoutes = pool.filter(
    (it) => it.requiredAccessSpeedKmh <= profile.walkSpeedKmh + 0.8 && !it.tags.includes("BUBI_EXPRESS"),
  );
  const bestWalkArrivalMs =
    walkOnlyRoutes.length > 0 ? Math.min(...walkOnlyRoutes.map((it) => it.endTimeMs)) : null;

  pool = pool.map((it) => {
    const tags = [...it.tags];
    let runUnlockSavingsMin: number | null = null;
    if (
      isLive &&
      bestWalkArrivalMs !== null &&
      it.requiredAccessSpeedKmh > profile.walkSpeedKmh + 1.2 &&
      it.endTimeMs < bestWalkArrivalMs - 7 * 60_000
    ) {
      runUnlockSavingsMin = Math.round((bestWalkArrivalMs - it.endTimeMs) / 60_000);
      if (!tags.includes("RUN_UNLOCK")) tags.unshift("RUN_UNLOCK");
    }
    return { ...it, tags, runUnlockSavingsMin };
  });

  // Pareto frontier
  const paretoIds = new Set<string>();
  for (const a of pool) {
    const dominated = pool.some(
      (b) =>
        b.id !== a.id &&
        b.endTimeMs <= a.endTimeMs &&
        b.requiredAccessSpeedKmh <= a.requiredAccessSpeedKmh + 0.3 &&
        b.totalWalkMeters <= a.totalWalkMeters + 100 &&
        b.overallReliability >= a.overallReliability - 0.03 &&
        (b.endTimeMs < a.endTimeMs - 60_000 ||
          b.totalWalkMeters < a.totalWalkMeters - 200 ||
          b.overallReliability > a.overallReliability + 0.05),
    );
    if (!dominated) paretoIds.add(a.id);
  }

  const fastest = [...pool].sort((a, b) => a.endTimeMs - b.endTimeMs)[0];
  const mostReliable = [...pool].sort(
    (a, b) => b.overallReliability - a.overallReliability || a.endTimeMs - b.endTimeMs,
  )[0];
  const leastWalk = [...pool].sort(
    (a, b) => a.totalWalkMeters - b.totalWalkMeters || a.endTimeMs - b.endTimeMs,
  )[0];

  const finalList = pool
    .map((it): CorridorItinerary => {
      const tags = [...it.tags];
      if (fastest && it.id === fastest.id && !tags.includes("FASTEST")) tags.push("FASTEST");
      if (mostReliable && it.id === mostReliable.id && !tags.includes("MOST_RELIABLE")) {
        tags.push("MOST_RELIABLE");
      }
      if (leastWalk && it.id === leastWalk.id && !tags.includes("LEAST_WALK")) {
        tags.push("LEAST_WALK");
      }
      return { ...it, tags, paretoOptimal: paretoIds.has(it.id) };
    })
    .sort((a, b) => {
      if (isArriveBy) return b.startTimeMs - a.startTimeMs || a.score - b.score;
      return a.score - b.score || a.endTimeMs - b.endTimeMs;
    })
    .slice(0, 14);

  return {
    itineraries: finalList,
    candidatesGenerated: candidates.length,
    bkkOverlayMatches,
    bubiConsidered,
  };
}
