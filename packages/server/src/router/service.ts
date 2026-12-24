import {
  DEFAULT_USER_PROFILE,
  type CorridorLeg,
  type EngineMode,
  type ForkRequest,
  type PaceTierLabel,
  type RoutePlanRequest,
  type RoutePlanResponse,
  type ScheduleSolution,
  type ScheduleSolveRequest,
  type ScheduleSolveResponse,
  extractMavStationCode,
  formatBudapestYmd,
  getBudapestHour,
  haversineMeters,
} from "@commute/shared";
import { Context, Effect, Layer, Result } from "effect";
import { type DelaySampleInput, type LineReliability, TelemetryDb } from "../db/telemetry.js";
import { fetchBikePolyline } from "../feeds/bike-route.js";
import { BkkFeed } from "../feeds/bkk.js";
import { CorridorState, selectRelevantBubiDocks } from "../feeds/corridor-state.js";
import { EmmaFeed, type RawEmmaItinerary } from "../feeds/emma.js";
import { MavFeed } from "../feeds/mav.js";
import type { BkkPrecisionEntry, MavFareInfo, NormalizedTrip } from "../feeds/types.js";
import { WeatherFeed } from "../feeds/weather.js";
import { runLocalMcRaptor } from "../raptor/mcraptor.js";
import { RegionalHydrator, type RegionalTrip } from "../raptor/regional-hydrator.js";
import { RustRaptor } from "../raptor/rust-bridge.js";
import { LocalTimetable } from "../raptor/timetable.js";
import { buildHybridCorridorRoutes } from "./engine.js";
import { compileJourneyGraph } from "./graph.js";

export interface CorridorRouterShape {
  readonly plan: (req: RoutePlanRequest) => Effect.Effect<RoutePlanResponse>;
  readonly fork: (req: ForkRequest) => Effect.Effect<RoutePlanResponse>;
  readonly solveSchedule: (req: ScheduleSolveRequest) => Effect.Effect<ScheduleSolveResponse>;
}

export class CorridorRouter extends Context.Service<CorridorRouter, CorridorRouterShape>()(
  "@transit/server/CorridorRouter",
) {}

function parseBudapestLocalToEpochMs(isoLocal: string): {
  epochMs: number;
  date: string;
  time: string;
} {
  const m = isoLocal.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?/);
  if (!m) {
    const now = Date.now();
    return {
      epochMs: now,
      date: formatBudapestYmd(now),
      time: new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Budapest",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(new Date(now)),
    };
  }
  const date = m[1];
  const time = `${m[2]}:${m[3] ?? "00"}`;
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi, s] = time.split(":").map(Number);
  const approxUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  const tzPart = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Budapest",
    timeZoneName: "shortOffset",
  })
    .formatToParts(new Date(approxUtc))
    .find((p) => p.type === "timeZoneName")?.value;
  const offsetMatch = tzPart?.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  let offsetMin = 60;
  if (offsetMatch) {
    const sign = offsetMatch[1] === "-" ? -1 : 1;
    offsetMin = sign * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3] ?? "0"));
  }
  return { epochMs: approxUtc - offsetMin * 60_000, date, time };
}

function regionalTripsToNormalized(trips: ReadonlyArray<RegionalTrip>): NormalizedTrip[] {
  return trips.map((t): NormalizedTrip => ({
    tripId: t.tripId,
    displayLine: t.displayLine,
    trainNumber: t.trainNumber,
    mode: t.mode,
    agencyName: t.agencyName,
    headsign: t.headsign,
    badgeBg: t.badgeBg,
    badgeFg: t.badgeFg,
    isInterCity: /^(IC|EC|RJ)\b/i.test(t.displayLine.trim()),
    stops: t.stops.map((s) => ({
      stopId: s.stopId,
      parentStationId: s.stopId.startsWith("1:") ? s.stopId.replace(/_\d+$/, "") : null,
      stopName: s.name,
      lat: s.lat,
      lon: s.lon,
      platform: s.platformCode,
      scheduledArrivalMs: s.schedArrEpochSec * 1000,
      realtimeArrivalMs: s.rtArrEpochSec * 1000,
      scheduledDepartureMs: s.schedDepEpochSec * 1000,
      realtimeDepartureMs: s.rtDepEpochSec * 1000,
      departureDelaySec: s.rtDepEpochSec - s.schedDepEpochSec,
      arrivalDelaySec: s.rtArrEpochSec - s.schedArrEpochSec,
      realTime: s.realTime,
      dataSource: "emma" as const,
    })),
  }));
}

interface CachedFareBundle {
  readonly fares: ReadonlyMap<string, MavFareInfo>;
  readonly cachedAtMs: number;
}

/**
 * Delta-invalidated raw McRAPTOR cache entry:
 * Stays valid across live 15s GTFS-RT ticks unless one of `touchedRoutes`
 * actually shifted by >= 15s (or Bubi docks changed when Bubi is used)!
 */
interface CachedRaptorPaths {
  readonly rawItineraries: ReadonlyArray<RawEmmaItinerary>;
  readonly bailoutTrips: ReadonlyArray<NormalizedTrip>;
  readonly regionalTripsCount: number;
  readonly touchedRoutes: ReadonlyArray<number>;
  readonly rtVersion: number;
  readonly bubiVersion: number;
  readonly usesBubi: boolean;
  readonly baseEngineMode: EngineMode;
  readonly cachedAtMs: number;
}

interface CachedCspEntry {
  readonly rawSolutions: ReadonlyArray<{
    readonly leaveTimeMs: number;
    readonly arrivalTimeMs: number;
    readonly durationSec: number;
    readonly peakWalkSpeedKmh: number;
    readonly usesBubi: boolean;
    readonly transfers: number;
    readonly savingsVsNormalSec: number;
    readonly legs: CorridorLeg[];
  }>;
  readonly departureEventsScanned: number;
  readonly rawCandidates: number;
  readonly prunedDominated: number;
  readonly regionalTripsHydrated: number;
  readonly touchedRoutes: ReadonlyArray<number>;
  readonly rtVersion: number;
  readonly bubiVersion: number;
  readonly baseEngineMode: EngineMode;
  readonly cachedAtMs: number;
}

function classifyPaceLabel(peakKmh: number, walkKmh: number): PaceTierLabel {
  if (peakKmh <= walkKmh + 0.6) return "walk";
  if (peakKmh <= Math.max(7.2, walkKmh + 2.2)) return "brisk";
  if (peakKmh <= Math.max(10.5, walkKmh + 5.0)) return "jog";
  return "sprint";
}

function verifyStrictMonotonicSolutions(solutions: ReadonlyArray<{ leaveTimeMs: number; arrivalTimeMs: number }>): boolean {
  for (let i = 0; i < solutions.length; i++) {
    for (let j = i + 1; j < solutions.length; j++) {
      if (solutions[j].leaveTimeMs <= solutions[i].leaveTimeMs) return false;
      if (solutions[j].arrivalTimeMs <= solutions[i].arrivalTimeMs) return false;
    }
  }
  return true;
}

export const CorridorRouterLive: Layer.Layer<
  CorridorRouter,
  never,
  | CorridorState
  | EmmaFeed
  | BkkFeed
  | MavFeed
  | WeatherFeed
  | TelemetryDb
  | LocalTimetable
  | RegionalHydrator
  | RustRaptor
> = Layer.effect(
  CorridorRouter,
  Effect.gen(function* () {
    const state = yield* CorridorState;
    const emma = yield* EmmaFeed;
    const bkk = yield* BkkFeed;
    const mav = yield* MavFeed;
    const weather = yield* WeatherFeed;
    const telemetry = yield* TelemetryDb;
    const localTimetable = yield* LocalTimetable;
    const regionalHydrator = yield* RegionalHydrator;
    const rustRaptor = yield* RustRaptor;

    const fareCache = new Map<string, CachedFareBundle>();
    const raptorCache = new Map<string, CachedRaptorPaths>();
    const cspCache = new Map<string, CachedCspEntry>();

    const plan: CorridorRouterShape["plan"] = (req) =>
      Effect.gen(function* () {
        const startedMs = performance.now();
        const nowMs = Date.now();
        const profile = req.profile ?? DEFAULT_USER_PROFILE;

        if (req.mode === "live") {
          yield* state.setActiveCorridor(req.origin, req.destination);
        }

        const [snap, ltStatus, curRtVer, curBubiVer] = yield* Effect.all([
          state.getSnapshot(),
          localTimetable.getStatus(),
          rustRaptor.getRtVersion(),
          rustRaptor.getBubiVersion(),
        ]);

        const isLive = req.mode === "live";
        const parsedTime =
          !isLive && req.targetTimeIso ? parseBudapestLocalToEpochMs(req.targetTimeIso) : null;
        const referenceTimeMs = parsedTime?.epochMs ?? nowMs;
        const referenceEpochSec = Math.floor(referenceTimeMs / 1000);
        const serviceDateCompact = formatBudapestYmd(referenceTimeMs).replaceAll("-", "");

        const fromLat =
          isLive &&
          req.gps &&
          haversineMeters(req.gps.lat, req.gps.lon, req.origin.lat, req.origin.lon) < 5000
            ? req.gps.lat
            : req.origin.lat;
        const fromLon =
          isLive &&
          req.gps &&
          haversineMeters(req.gps.lat, req.gps.lon, req.origin.lat, req.origin.lon) < 5000
            ? req.gps.lon
            : req.origin.lon;

        // Cache key excludes fare/pass/rain preferences so toggling HU Pass / Student / Rain Shield
        // re-scores cached paths in < 1 ms without re-running McRAPTOR!
        const timeBucket = isLive
          ? Math.floor(referenceEpochSec / 30)
          : Math.floor(referenceEpochSec / 60);
        const raptorCacheKey = `${fromLat.toFixed(3)},${fromLon.toFixed(3)}->${req.destination.lat.toFixed(3)},${req.destination.lon.toFixed(3)}:${req.mode}:${timeBucket}:w=${profile.walkSpeedKmh}:j=${profile.jogSpeedKmh}:s=${profile.maxSprintKmh}:b=${profile.bikeSpeedKmh}:tp=${profile.transferPaceFactor}:ab=${profile.allowBubi ? 1 : 0}:ar=${profile.allowRunUnlocks ? 1 : 0}`;

        const cachedPaths = raptorCache.get(raptorCacheKey);
        const maxAgeMs = isLive ? 45_000 : 300_000;
        const isCacheValid =
          cachedPaths !== undefined &&
          nowMs - cachedPaths.cachedAtMs < maxAgeMs &&
          (!cachedPaths.usesBubi || cachedPaths.bubiVersion === curBubiVer) &&
          cachedPaths.touchedRoutes.every(
            (rIdx) => rustRaptor.getRouteVersion(rIdx) <= cachedPaths.rtVersion,
          );

        let rawItineraries: ReadonlyArray<RawEmmaItinerary> = [];
        let bailoutTrips: ReadonlyArray<NormalizedTrip> = [];
        let bkkExtra: ReadonlyArray<BkkPrecisionEntry> = [];
        let engineMode: EngineMode = "local-raptor";
        let raptorMs = 0;
        let regionalTripsCount = 0;

        if (isCacheValid && cachedPaths) {
          rawItineraries = cachedPaths.rawItineraries;
          bailoutTrips = cachedPaths.bailoutTrips;
          regionalTripsCount = cachedPaths.regionalTripsCount;
          engineMode =
            cachedPaths.baseEngineMode === "rust-raptor" ||
            cachedPaths.baseEngineMode === "rust-raptor+regional"
              ? "rust-raptor-cached"
              : cachedPaths.baseEngineMode;
          raptorMs = 0;
        } else {
          const [tt, regionalBundle] = yield* Effect.all(
            [
              localTimetable.getTimetableForDate(serviceDateCompact),
              regionalHydrator.hydrateCorridor({
                origin: { ...req.origin, lat: fromLat, lon: fromLon },
                destination: req.destination,
                referenceEpochSec,
                serviceDateCompact,
                arriveBy: req.mode === "arrive",
              }),
            ],
            { concurrency: 2 },
          );

          regionalTripsCount = regionalBundle.trips.length;
          let touchedRoutes: ReadonlyArray<number> = [];
          let resultRtVer = curRtVer;

          // 1. PRIMARY: Zero-unsafe Native Rust McRAPTOR Engine
          if (tt) {
            const rustOut = yield* rustRaptor.query({
              timetable: tt,
              regionalTrips: regionalBundle.trips,
              origin: req.origin,
              destination: req.destination,
              startLat: fromLat,
              startLon: fromLon,
              mode: req.mode,
              referenceEpochSec,
              profile,
            });

            if (rustOut && rustOut.itineraries.length > 0) {
              engineMode =
                regionalTripsCount > 0 ? "rust-raptor+regional" : "rust-raptor";
              raptorMs = rustOut.raptorMs;
              touchedRoutes = rustOut.touchedRoutes;
              resultRtVer = rustOut.rtVersion;
              rawItineraries = rustOut.itineraries.map((legs) => {
                const sMs = legs[0]?.startTimeMs ?? referenceTimeMs;
                const eMs = legs[legs.length - 1]?.endTimeMs ?? referenceTimeMs;
                const walkDist = legs
                  .filter((l) => l.mode === "WALK" || l.mode === "RUN")
                  .reduce((acc, l) => acc + l.distanceMeters, 0);
                return {
                  startTimeMs: sMs,
                  endTimeMs: eMs,
                  durationSec: Math.max(60, Math.round((eMs - sMs) / 1000)),
                  walkDistanceMeters: walkDist,
                  legs,
                };
              });
            }
          }

          // 2. SECONDARY: TypeScript Local McRAPTOR (if Rust binary absent or tt null)
          if (rawItineraries.length === 0 && (tt || regionalTripsCount > 0)) {
            engineMode =
              regionalTripsCount > 0 ? "local-raptor+regional" : "local-raptor";
            const raptorOut = runLocalMcRaptor({
              timetable: tt,
              regionalTrips: regionalBundle.trips,
              bubiStations: snap.bubiStations,
              origin: req.origin,
              destination: req.destination,
              startLat: fromLat,
              startLon: fromLon,
              mode: req.mode,
              referenceEpochSec,
              profile,
              gps: req.gps ?? null,
            });
            raptorMs = raptorOut.stats.raptorMs;
            rawItineraries = raptorOut.itineraries.map((legs) => {
              const sMs = legs[0]?.startTimeMs ?? referenceTimeMs;
              const eMs = legs[legs.length - 1]?.endTimeMs ?? referenceTimeMs;
              const walkDist = legs
                .filter((l) => l.mode === "WALK" || l.mode === "RUN")
                .reduce((acc, l) => acc + l.distanceMeters, 0);
              return {
                startTimeMs: sMs,
                endTimeMs: eMs,
                durationSec: Math.max(60, Math.round((eMs - sMs) / 1000)),
                walkDistanceMeters: walkDist,
                legs,
              };
            });
          }

          if (regionalTripsCount > 0) {
            bailoutTrips = regionalTripsToNormalized(regionalBundle.trips);
          }

          // 3. SAFETY-NET FALLBACK: EMMA plan() only if local engines returned 0 mechanized paths
          const hasMechanizedLocal = rawItineraries.some((it) =>
            it.legs.some((l) => l.mode !== "WALK" && l.mode !== "RUN"),
          );

          if (!hasMechanizedLocal) {
            engineMode = "emma-fallback";
            const baseWalkMps = Math.max(1.0, profile.walkSpeedKmh / 3.6);
            const runWalkMps = Math.max(baseWalkMps + 0.8, profile.jogSpeedKmh / 3.6);
            const planCalls = [
              emma
                .planMultimodal({
                  fromLat,
                  fromLon,
                  toLat: req.destination.lat,
                  toLon: req.destination.lon,
                  date: parsedTime?.date,
                  time: parsedTime?.time,
                  arriveBy: req.mode === "arrive",
                  numItineraries: 9,
                  walkSpeedMps: baseWalkMps,
                  minTransferTimeSec: Math.round(120 * profile.transferPaceFactor),
                })
                .pipe(Effect.result),
            ];
            if (isLive && profile.allowRunUnlocks) {
              planCalls.push(
                emma
                  .planMultimodal({
                    fromLat,
                    fromLon,
                    toLat: req.destination.lat,
                    toLon: req.destination.lon,
                    arriveBy: false,
                    numItineraries: 6,
                    walkSpeedMps: runWalkMps,
                    minTransferTimeSec: Math.round(75 * profile.transferPaceFactor),
                  })
                  .pipe(Effect.result),
              );
            }
            const planResults = yield* Effect.all(planCalls, { concurrency: 2 });
            const fallbackItins = planResults.flatMap((r) => (Result.isSuccess(r) ? r.success : []));
            if (fallbackItins.length > 0) {
              rawItineraries = fallbackItins;
            }
          } else {
            // Save into delta-invalidated cache!
            const usesBubi = rawItineraries.some((it) =>
              it.legs.some((l) => l.mode === "BIKE_SHARE"),
            );
            raptorCache.set(raptorCacheKey, {
              rawItineraries,
              bailoutTrips,
              regionalTripsCount,
              touchedRoutes,
              rtVersion: resultRtVer,
              bubiVersion: curBubiVer,
              usesBubi,
              baseEngineMode: engineMode,
              cachedAtMs: nowMs,
            });
            if (raptorCache.size > 64) {
              const oldest = raptorCache.keys().next().value;
              if (oldest) raptorCache.delete(oldest);
            }
          }
        }

        // Collect rail pairs (for MÁV ELVIRA fares) + live delay samples for SQLite empirical telemetry
        const railPairs = new Set<string>();
        const bkkStopIds = new Set<string>();
        const observedSamples: DelaySampleInput[] = [];

        for (const it of rawItineraries) {
          for (const leg of it.legs) {
            if (leg.mode === "WALK" || leg.mode === "RUN") continue;
            if (engineMode === "emma-fallback" && leg.fromStopId?.startsWith("BKK:")) {
              bkkStopIds.add(leg.fromStopId);
            }
            if (leg.mode === "RAIL") {
              const fromCode = extractMavStationCode(leg.fromStopId);
              const toCode = extractMavStationCode(leg.toStopId);
              if (fromCode && toCode && fromCode !== toCode) {
                railPairs.add(`${fromCode}|${toCode}`);
              }
            }
            if (isLive && !isCacheValid && leg.realTime && leg.tripId && leg.fromStopId) {
              observedSamples.push({
                tripId: leg.tripId,
                stopId: leg.fromStopId,
                serviceDay: formatBudapestYmd(leg.startTimeMs),
                line: leg.displayLine,
                agency: leg.agencyName ?? "Transit",
                mode: leg.mode,
                hourBucket: getBudapestHour(leg.startTimeMs),
                scheduledDepMs: leg.startTimeMs - leg.departureDelaySec * 1000,
                realtimeDepMs: leg.startTimeMs,
                delaySec: leg.departureDelaySec,
                observedAtMs: nowMs,
              });
            }
          }
        }

        if (observedSamples.length > 0) {
          yield* telemetry.recordDelaySamples(observedSamples).pipe(Effect.ignore);
        }

        // Fetch MÁV ELVIRA fares (only when route includes RAIL, cached 2m)
        const firstRailPair = [...railPairs][0]?.split("|");
        let fares: ReadonlyMap<string, MavFareInfo> = new Map();
        if (firstRailPair) {
          const fareKey = `${firstRailPair[0]}|${firstRailPair[1]}:${serviceDateCompact}:hp=${profile.hasHungaryPass ? 1 : 0}:st=${profile.hasStudentCard ? 1 : 0}`;
          const fCached = fareCache.get(fareKey);
          if (fCached && nowMs - fCached.cachedAtMs < 120_000) {
            fares = fCached.fares;
          } else {
            const fareRes = yield* mav
              .fetchFaresForPair(firstRailPair[0], firstRailPair[1], {
                when: new Date(referenceTimeMs),
                hasHungaryPass: profile.hasHungaryPass,
                hasStudentCard: profile.hasStudentCard,
              })
              .pipe(Effect.result);
            if (Result.isSuccess(fareRes)) {
              fares = fareRes.success;
              fareCache.set(fareKey, { fares, cachedAtMs: nowMs });
            }
          }
        }

        if (engineMode === "emma-fallback" && isLive && bkk.isEnabled && bkkStopIds.size > 0) {
          const bkkRes = yield* bkk.fetchPrecisionForStops([...bkkStopIds]).pipe(Effect.result);
          if (Result.isSuccess(bkkRes)) {
            bkkExtra = bkkRes.success.entries;
          }
        }

        const weatherRes = yield* weather
          .fetchWeatherForPair(req.origin, req.destination)
          .pipe(Effect.result);
        const currentWeather = Result.isSuccess(weatherRes) ? weatherRes.success : snap.weather;

        const relCache = new Map<string, LineReliability | null>();
        const relKeys = new Set<string>();
        for (const it of rawItineraries) {
          for (const leg of it.legs) {
            if (leg.mode === "WALK" || leg.mode === "RUN") continue;
            relKeys.add(`${leg.displayLine}|${leg.toStopId ?? leg.fromStopId ?? ""}`);
          }
        }
        for (const k of relKeys) {
          const [line, stopId] = k.split("|");
          const stat = yield* telemetry.getLineReliability(line, stopId || null);
          relCache.set(k, stat);
        }

        const combinedBkk = [...snap.bkkOverlay, ...bkkExtra];
        const out = buildHybridCorridorRoutes({
          origin: req.origin,
          destination: req.destination,
          mode: req.mode,
          referenceTimeMs,
          gps: req.gps ?? null,
          profile,
          rawItineraries,
          bkkOverlay: combinedBkk,
          vehicles: isLive ? snap.vehicles : [],
          bubiStations: snap.bubiStations,
          fares,
          bailoutTrips,
          weather: currentWeather,
          getReliability: (line, stopId) => relCache.get(`${line}|${stopId ?? ""}`) ?? null,
          baseSource: engineMode === "emma-fallback" ? "hybrid-engine" : "custom-engine",
        });

        const bubiPairs = new Map<
          string,
          { fromLat: number; fromLon: number; toLat: number; toLon: number }
        >();
        for (const it of out.itineraries) {
          for (const leg of it.legs) {
            if (leg.mode === "BIKE_SHARE" && !leg.geometry) {
              const k = `${leg.fromLat.toFixed(4)},${leg.fromLon.toFixed(4)}->${leg.toLat.toFixed(4)},${leg.toLon.toFixed(4)}`;
              bubiPairs.set(k, {
                fromLat: leg.fromLat,
                fromLon: leg.fromLon,
                toLat: leg.toLat,
                toLon: leg.toLon,
              });
            }
          }
        }
        const bikePolys = new Map<string, string | null>();
        if (bubiPairs.size > 0) {
          const entries = [...bubiPairs.entries()];
          const polys = yield* Effect.all(
            entries.map(([, p]) => fetchBikePolyline(p.fromLat, p.fromLon, p.toLat, p.toLon)),
            { concurrency: 4 },
          );
          entries.forEach(([k], idx) => bikePolys.set(k, polys[idx] ?? null));
        }

        const itinerariesWithPolys = out.itineraries.map((it) => ({
          ...it,
          legs: it.legs.map((leg) => {
            if (leg.mode !== "BIKE_SHARE" || leg.geometry) return leg;
            const k = `${leg.fromLat.toFixed(4)},${leg.fromLon.toFixed(4)}->${leg.toLat.toFixed(4)},${leg.toLon.toFixed(4)}`;
            return { ...leg, geometry: bikePolys.get(k) ?? null };
          }),
        }));

        const graph = compileJourneyGraph({
          origin: req.origin,
          destination: req.destination,
          itineraries: itinerariesWithPolys,
          bubiStations: snap.bubiStations,
          generatedAtMs: nowMs,
        });

        const computeMs = Math.round((performance.now() - startedMs) * 10) / 10;
        const bubiDocks = selectRelevantBubiDocks(snap.bubiStations, req.origin, req.destination);

        return {
          origin: req.origin,
          destination: req.destination,
          mode: req.mode,
          generatedAtMs: nowMs,
          itineraries: itinerariesWithPolys,
          graph,
          weather: currentWeather,
          bubiDocks,
          alerts: [...snap.bkkAlerts, ...snap.emmaAlerts],
          anomalies: snap.anomalies,
          engineStats: {
            computeMs,
            tripsEvaluated: rawItineraries.length + bailoutTrips.length,
            candidatesGenerated: out.candidatesGenerated,
            bkkOverlayTrips: Math.max(out.bkkOverlayMatches, ltStatus.rtPatchedTrips),
            bubiConsidered: out.bubiConsidered,
            graphAgeSec: Math.round((nowMs - snap.updatedAtMs) / 1000),
            engineMode,
            raptorMs,
            localStopsCount: ltStatus.stopsCount,
            localTripsCount: ltStatus.tripsCount,
            rtPatchedTrips: ltStatus.rtPatchedTrips,
            regionalTripsHydrated: regionalTripsCount,
          },
        };
      });

    const fork: CorridorRouterShape["fork"] = (req) => {
      const nowMs = Date.now();
      const targetMs = req.departAfterMs ?? nowMs;
      const isLiveFork = Math.abs(targetMs - nowMs) < 90_000;
      const localIso = isLiveFork
        ? null
        : `${formatBudapestYmd(targetMs)}T${new Intl.DateTimeFormat("en-GB", {
            timeZone: "Europe/Budapest",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false,
          }).format(new Date(targetMs))}`;

      return plan({
        origin: req.fromPlace,
        destination: req.destination,
        mode: isLiveFork ? "live" : "depart",
        targetTimeIso: localIso,
        gps: req.gps ?? null,
        profile: req.profile,
      });
    };

    const solveSchedule: CorridorRouterShape["solveSchedule"] = (req) =>
      Effect.gen(function* () {
        const startedMs = performance.now();
        const nowMs = req.startEpochMs ?? Date.now();
        const nowEpochSec = Math.floor(nowMs / 1000);
        const horizonSec = Math.max(900, Math.min(14_400, req.horizonSec ?? 7200));
        const walkSpeedKmh = req.walkSpeedKmh ?? DEFAULT_USER_PROFILE.walkSpeedKmh;
        const maxSpeedKmh = Math.max(
          walkSpeedKmh,
          req.maxSpeedKmh ?? DEFAULT_USER_PROFILE.maxSprintKmh,
        );
        const bikeSpeedKmh = req.bikeSpeedKmh ?? DEFAULT_USER_PROFILE.bikeSpeedKmh;
        const allowBubi = req.allowBubi ?? true;
        const transferPaceFactor =
          req.transferPaceFactor ?? DEFAULT_USER_PROFILE.transferPaceFactor;
        const hasHungaryPass = req.hasHungaryPass ?? false;
        const hasStudentCard = req.hasStudentCard ?? false;
        const serviceDateCompact = formatBudapestYmd(nowMs).replaceAll("-", "");

        yield* state.setActiveCorridor(req.origin, req.destination);

        const [snap, ltStatus, curRtVer, curBubiVer] = yield* Effect.all([
          state.getSnapshot(),
          localTimetable.getStatus(),
          rustRaptor.getRtVersion(),
          rustRaptor.getBubiVersion(),
        ]);

        const fromLat =
          req.gps &&
          haversineMeters(req.gps.lat, req.gps.lon, req.origin.lat, req.origin.lon) < 5000
            ? req.gps.lat
            : req.origin.lat;
        const fromLon =
          req.gps &&
          haversineMeters(req.gps.lat, req.gps.lon, req.origin.lat, req.origin.lon) < 5000
            ? req.gps.lon
            : req.origin.lon;

        const timeBucket = Math.floor(nowEpochSec / 30);
        const cacheKey = `csp:${fromLat.toFixed(3)},${fromLon.toFixed(3)}->${req.destination.lat.toFixed(3)},${req.destination.lon.toFixed(3)}:${timeBucket}:h=${horizonSec}:w=${walkSpeedKmh}:m=${maxSpeedKmh}:b=${allowBubi ? 1 : 0}:bk=${bikeSpeedKmh}:tp=${transferPaceFactor}`;
        const cached = cspCache.get(cacheKey);
        const cacheHit =
          cached !== undefined &&
          Date.now() - cached.cachedAtMs < 45_000 &&
          (!allowBubi || cached.bubiVersion === curBubiVer) &&
          cached.touchedRoutes.every(
            (rIdx) => rustRaptor.getRouteVersion(rIdx) <= cached.rtVersion,
          );

        let rawSolutions: CachedCspEntry["rawSolutions"] = [];
        let solveMs = 0;
        let departureEventsScanned = 0;
        let rawCandidates = 0;
        let prunedDominated = 0;
        let regionalTripsHydrated = 0;
        let engineMode: EngineMode = "rust-raptor";

        if (cacheHit && cached) {
          rawSolutions = cached.rawSolutions;
          departureEventsScanned = cached.departureEventsScanned;
          rawCandidates = cached.rawCandidates;
          prunedDominated = cached.prunedDominated;
          regionalTripsHydrated = cached.regionalTripsHydrated;
          engineMode = "rust-raptor-cached";
        } else {
          const [tt, regionalBundle] = yield* Effect.all(
            [
              localTimetable.getTimetableForDate(serviceDateCompact),
              regionalHydrator.hydrateCorridor({
                origin: { ...req.origin, lat: fromLat, lon: fromLon },
                destination: req.destination,
                referenceEpochSec: nowEpochSec,
                serviceDateCompact,
                arriveBy: false,
              }),
            ],
            { concurrency: 2 },
          );
          regionalTripsHydrated = regionalBundle.trips.length;

          if (tt) {
            const rustRes = yield* rustRaptor.solveCsp({
              timetable: tt,
              regionalTrips: regionalBundle.trips,
              origin: req.origin,
              destination: req.destination,
              startLat: fromLat,
              startLon: fromLon,
              nowEpochSec,
              horizonSec,
              walkSpeedKmh,
              maxSpeedKmh,
              bikeSpeedKmh,
              transferPaceFactor,
              allowBubi,
            });

            if (rustRes && rustRes.solutions.length > 0) {
              rawSolutions = rustRes.solutions;
              solveMs = rustRes.solveMs;
              departureEventsScanned = rustRes.departureEventsScanned;
              rawCandidates = rustRes.rawCandidates;
              prunedDominated = rustRes.prunedDominated;
              engineMode =
                regionalTripsHydrated > 0 ? "rust-raptor+regional" : "rust-raptor";

              cspCache.set(cacheKey, {
                rawSolutions,
                departureEventsScanned,
                rawCandidates,
                prunedDominated,
                regionalTripsHydrated,
                touchedRoutes: rustRes.touchedRoutes,
                rtVersion: rustRes.rtVersion,
                bubiVersion: curBubiVer,
                baseEngineMode: engineMode,
                cachedAtMs: Date.now(),
              });
              if (cspCache.size > 64) {
                const oldest = cspCache.keys().next().value;
                if (oldest) cspCache.delete(oldest);
              }
            }
          }

          // Fallback ONLY if Rust binary / GTFS is cold-booting or returned 0 routes (e.g. exotic rural multi-hop)
          if (rawSolutions.length === 0) {
            const fallbackPlan = yield* plan({
              origin: req.origin,
              destination: req.destination,
              mode: "live",
              gps: req.gps ?? null,
              profile: {
                ...DEFAULT_USER_PROFILE,
                walkSpeedKmh,
                jogSpeedKmh: Math.min(maxSpeedKmh, Math.max(walkSpeedKmh + 1, 9.0)),
                maxSprintKmh: maxSpeedKmh,
                bikeSpeedKmh,
                allowBubi,
                allowRunUnlocks: maxSpeedKmh > walkSpeedKmh + 0.5,
                transferPaceFactor,
                hasHungaryPass,
                hasStudentCard,
              },
            });
            engineMode = fallbackPlan.engineStats.engineMode ?? "emma-fallback";
            solveMs = fallbackPlan.engineStats.raptorMs ?? fallbackPlan.engineStats.computeMs;
            const cands = fallbackPlan.itineraries
              .filter(
                (it) =>
                  (allowBubi || !it.legs.some((l) => l.mode === "BIKE_SHARE")) &&
                  it.requiredAccessSpeedKmh <= maxSpeedKmh + 0.4,
              )
              .map((it) => ({
                leaveTimeMs: Math.max(nowMs, it.startTimeMs),
                arrivalTimeMs: it.endTimeMs,
                durationSec: it.durationSec,
                peakWalkSpeedKmh: Math.max(walkSpeedKmh, it.requiredAccessSpeedKmh),
                usesBubi: it.legs.some((l) => l.mode === "BIKE_SHARE"),
                transfers: it.transfers,
                savingsVsNormalSec: (it.runUnlockSavingsMin ?? 0) * 60,
                legs: [...it.legs],
              }))
              .sort(
                (a, b) =>
                  b.leaveTimeMs - a.leaveTimeMs ||
                  a.arrivalTimeMs - b.arrivalTimeMs ||
                  a.peakWalkSpeedKmh - b.peakWalkSpeedKmh ||
                  Number(a.usesBubi) - Number(b.usesBubi),
              );
            rawCandidates = cands.length;
            const filtered: typeof cands = [];
            let minArr = Number.POSITIVE_INFINITY;
            for (const c of cands) {
              if (c.arrivalTimeMs < minArr) {
                minArr = c.arrivalTimeMs;
                filtered.push(c);
              }
            }
            filtered.reverse();
            prunedDominated = Math.max(0, cands.length - filtered.length);
            rawSolutions = filtered;
          }
        }

        // Enrich with cached OSRM bike curves, live vehicle markers, and MÁV rail fares
        const vehiclesByTrip = new Map(
          snap.vehicles.filter((v) => v.tripId).map((v) => [v.tripId!, v] as const),
        );
        const bubiPairs = new Map<
          string,
          { fromLat: number; fromLon: number; toLat: number; toLon: number }
        >();
        const railPairs = new Set<string>();

        for (const sol of rawSolutions) {
          for (const leg of sol.legs) {
            if (leg.mode === "BIKE_SHARE" && !leg.geometry) {
              const k = `${leg.fromLat.toFixed(4)},${leg.fromLon.toFixed(4)}->${leg.toLat.toFixed(4)},${leg.toLon.toFixed(4)}`;
              bubiPairs.set(k, {
                fromLat: leg.fromLat,
                fromLon: leg.fromLon,
                toLat: leg.toLat,
                toLon: leg.toLon,
              });
            }
            if (leg.mode === "RAIL") {
              const fc = extractMavStationCode(leg.fromStopId);
              const tc = extractMavStationCode(leg.toStopId);
              if (fc && tc && fc !== tc) railPairs.add(`${fc}|${tc}`);
            }
          }
        }

        const bikePolys = new Map<string, string | null>();
        if (bubiPairs.size > 0) {
          const entries = [...bubiPairs.entries()];
          const polys = yield* Effect.all(
            entries.map(([, p]) => fetchBikePolyline(p.fromLat, p.fromLon, p.toLat, p.toLon)),
            { concurrency: 4 },
          );
          entries.forEach(([k], idx) => bikePolys.set(k, polys[idx] ?? null));
        }

        const firstRailPair = [...railPairs][0]?.split("|");
        let fares: ReadonlyMap<string, MavFareInfo> = new Map();
        if (firstRailPair) {
          const fareKey = `${firstRailPair[0]}|${firstRailPair[1]}:${serviceDateCompact}:hp=${hasHungaryPass ? 1 : 0}:st=${hasStudentCard ? 1 : 0}`;
          const fCached = fareCache.get(fareKey);
          if (fCached && Date.now() - fCached.cachedAtMs < 120_000) {
            fares = fCached.fares;
          } else {
            const fareRes = yield* mav
              .fetchFaresForPair(firstRailPair[0], firstRailPair[1], {
                when: new Date(nowMs),
                hasHungaryPass,
                hasStudentCard,
              })
              .pipe(Effect.result);
            if (Result.isSuccess(fareRes)) {
              fares = fareRes.success;
              fareCache.set(fareKey, { fares, cachedAtMs: Date.now() });
            }
          }
        }

        const weatherRes = yield* weather
          .fetchWeatherForPair(req.origin, req.destination)
          .pipe(Effect.result);
        const currentWeather = Result.isSuccess(weatherRes) ? weatherRes.success : snap.weather;

        const solutions: ScheduleSolution[] = rawSolutions.map((sol, idx) => {
          const enrichedLegs = sol.legs.map((leg): CorridorLeg => {
            let geom = leg.geometry ?? null;
            if (leg.mode === "BIKE_SHARE" && !geom) {
              const k = `${leg.fromLat.toFixed(4)},${leg.fromLon.toFixed(4)}->${leg.toLat.toFixed(4)},${leg.toLon.toFixed(4)}`;
              geom = bikePolys.get(k) ?? null;
            }
            const v = leg.tripId ? vehiclesByTrip.get(leg.tripId) : undefined;
            const liveVehicle = v
              ? {
                  vehicleId: v.vehicleId,
                  lat: v.lat,
                  lon: v.lon,
                  speedKmh: v.speedKmh,
                  heading: v.heading,
                  status: v.status,
                  distanceToBoardMeters: Math.round(
                    haversineMeters(v.lat, v.lon, leg.fromLat, leg.fromLon),
                  ),
                  isStalled: v.isStalled,
                  stalledSeconds: v.stalledSeconds,
                  lastUpdatedMs: v.lastUpdatedMs,
                }
              : leg.liveVehicle;
            return { ...leg, geometry: geom, liveVehicle };
          });

          const totalWalkMeters = enrichedLegs
            .filter((l) => l.mode === "WALK" || l.mode === "RUN")
            .reduce((acc, l) => acc + l.distanceMeters, 0);
          const totalBikeMeters = enrichedLegs
            .filter((l) => l.mode === "BIKE_SHARE")
            .reduce((acc, l) => acc + l.distanceMeters, 0);

          const railLeg = enrichedLegs.find((l) => l.mode === "RAIL");
          const isIc = Boolean(railLeg && /^(IC|EC|RJ)\b/i.test(railLeg.displayLine.trim()));
          const fareInfo = railLeg?.trainNumber
            ? fares.get(`${railLeg.trainNumber}:${isIc ? "ic" : "std"}`) ??
              fares.get(railLeg.trainNumber)
            : undefined;
          const reservationRequired = fareInfo?.reservationRequired ?? isIc;
          let fareHuf: number | null = fareInfo?.fareHuf ?? null;
          let coveredByPass = false;
          let fareLabel: string | null = null;
          if (hasHungaryPass && railLeg) {
            if (fareHuf === 0 || (!reservationRequired && fareHuf === null)) {
              fareHuf = 0;
              coveredByPass = true;
              fareLabel = "0 Ft · HU Pass";
            } else if (fareHuf !== null && fareHuf > 0) {
              fareLabel = `${fareHuf} Ft · Seat res`;
            } else {
              fareLabel = "Seat res";
            }
          } else if (fareHuf !== null && fareHuf > 0) {
            fareLabel = hasStudentCard ? `${fareHuf} Ft · Student` : `${fareHuf} Ft`;
          }

          return {
            id: `csp-${idx}-${Math.round(sol.leaveTimeMs / 1000)}-${Math.round(sol.arrivalTimeMs / 1000)}`,
            leaveTimeMs: sol.leaveTimeMs,
            arrivalTimeMs: sol.arrivalTimeMs,
            durationSec: sol.durationSec,
            peakWalkSpeedKmh: sol.peakWalkSpeedKmh,
            paceLabel: classifyPaceLabel(sol.peakWalkSpeedKmh, walkSpeedKmh),
            usesBubi: sol.usesBubi,
            transfers: sol.transfers,
            totalWalkMeters,
            totalBikeMeters,
            savingsVsNormalSec: sol.savingsVsNormalSec,
            fareHuf,
            fareLabel,
            coveredByPass,
            reservationRequired,
            legs: enrichedLegs,
          };
        });

        const invariantVerified = verifyStrictMonotonicSolutions(solutions);
        const computeMs = Math.round((performance.now() - startedMs) * 10) / 10;
        const bubiDocks = selectRelevantBubiDocks(snap.bubiStations, req.origin, req.destination);

        return {
          origin: req.origin,
          destination: req.destination,
          nowMs,
          horizonSec,
          allowBubi,
          walkSpeedKmh,
          maxSpeedKmh,
          invariantVerified,
          solutions,
          weather: currentWeather,
          bubiDocks,
          solverStats: {
            solveMs,
            computeMs,
            departureEventsScanned,
            rawCandidates,
            prunedDominated,
            engineMode,
            localStopsCount: ltStatus.stopsCount,
            rtPatchedTrips: ltStatus.rtPatchedTrips,
            regionalTripsHydrated,
          },
        };
      });

    return { plan, fork, solveSchedule };
  }),
);
