import {
  DEFAULT_USER_PROFILE,
  type ForkRequest,
  type RoutePlanRequest,
  type RoutePlanResponse,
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
import { buildHybridCorridorRoutes } from "./engine.js";
import { compileJourneyGraph } from "./graph.js";

export interface CorridorRouterShape {
  readonly plan: (req: RoutePlanRequest) => Effect.Effect<RoutePlanResponse>;
  readonly fork: (req: ForkRequest) => Effect.Effect<RoutePlanResponse>;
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

interface CachedPlanBundle {
  readonly rawItineraries: ReadonlyArray<RawEmmaItinerary>;
  readonly bailoutTrips: ReadonlyArray<NormalizedTrip>;
  readonly fares: ReadonlyMap<string, MavFareInfo>;
  readonly bkkExtra: ReadonlyArray<BkkPrecisionEntry>;
  readonly cachedAtMs: number;
}

export const CorridorRouterLive: Layer.Layer<
  CorridorRouter,
  never,
  CorridorState | EmmaFeed | BkkFeed | MavFeed | WeatherFeed | TelemetryDb
> = Layer.effect(
  CorridorRouter,
  Effect.gen(function* () {
    const state = yield* CorridorState;
    const emma = yield* EmmaFeed;
    const bkk = yield* BkkFeed;
    const mav = yield* MavFeed;
    const weather = yield* WeatherFeed;
    const telemetry = yield* TelemetryDb;

    // Short 25s cache for live mode / 90s cache for planned mode so profile slider tweaks re-score in <5ms!
    const queryCache = new Map<string, CachedPlanBundle>();

    const plan: CorridorRouterShape["plan"] = (req) =>
      Effect.gen(function* () {
        const startedMs = performance.now();
        const nowMs = Date.now();
        const profile = req.profile ?? DEFAULT_USER_PROFILE;

        // Track active corridor for background radar/telemetry
        if (req.mode === "live") {
          yield* state.setActiveCorridor(req.origin, req.destination);
        }

        const snap = yield* state.getSnapshot();
        const isLive = req.mode === "live";
        const parsedTime =
          !isLive && req.targetTimeIso ? parseBudapestLocalToEpochMs(req.targetTimeIso) : null;
        const referenceTimeMs = parsedTime?.epochMs ?? nowMs;

        // Use GPS coords for planning when live & within 5km of origin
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

        const cacheKey = `${fromLat.toFixed(3)},${fromLon.toFixed(3)}->${req.destination.lat.toFixed(3)},${req.destination.lon.toFixed(3)}:${req.mode}:${parsedTime ? `${parsedTime.date}T${parsedTime.time.slice(0, 5)}` : "live"}:${profile.allowRunUnlocks ? 1 : 0}:hp=${profile.hasHungaryPass ? 1 : 0}:st=${profile.hasStudentCard ? 1 : 0}`;
        const cacheTtlMs = isLive ? 22_000 : 90_000;
        const cached = queryCache.get(cacheKey);

        let rawItineraries: ReadonlyArray<RawEmmaItinerary>;
        let bailoutTrips: ReadonlyArray<NormalizedTrip>;
        let fares: ReadonlyMap<string, MavFareInfo>;
        let bkkExtra: ReadonlyArray<BkkPrecisionEntry>;

        if (cached && nowMs - cached.cachedAtMs < cacheTtlMs) {
          rawItineraries = cached.rawItineraries;
          bailoutTrips = cached.bailoutTrips;
          fares = cached.fares;
          bkkExtra = cached.bkkExtra;
        } else {
          // Run multi-speed EMMA planning (normal walk + jog/sprint Run-Unlock pass!)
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
          rawItineraries = planResults.flatMap((r) => (Result.isSuccess(r) ? r.success : []));

          // Collect touched rail station pairs (for MÁV ELVIRA fares), interchange stations (for bailouts), and BKK stops (for BKK FUTÁR precision!)
          const railPairs = new Set<string>();
          const bailoutTargets: Array<{ id: string; isStation: boolean }> = [];
          const bkkStopIds = new Set<string>();
          const observedSamples: DelaySampleInput[] = [];

          for (const it of rawItineraries) {
            let transitIdx = 0;
            for (const leg of it.legs) {
              if (leg.mode === "WALK" || leg.mode === "RUN") continue;

              if (leg.fromStopId?.startsWith("BKK:")) bkkStopIds.add(leg.fromStopId);

              if (leg.mode === "RAIL") {
                const fromCode = extractMavStationCode(leg.fromStopId);
                const toCode = extractMavStationCode(leg.toStopId);
                if (fromCode && toCode && fromCode !== toCode) {
                  railPairs.add(`${fromCode}|${toCode}`);
                }
              }

              if (transitIdx > 0 && leg.fromStopId) {
                const isRail = leg.fromStopId.startsWith("1:");
                const targetId = isRail ? leg.fromStopId.replace(/_\d+$/, "") : leg.fromStopId;
                bailoutTargets.push({ id: targetId, isStation: isRail });
              }

              if (isLive && leg.realTime && leg.tripId && leg.fromStopId) {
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

              transitIdx += 1;
            }
          }

          if (observedSamples.length > 0) {
            yield* telemetry.recordDelaySamples(observedSamples).pipe(Effect.ignore);
          }

          // Fetch MÁV fares, bailout station departures, and missing BKK stop predictions concurrently!
          const firstRailPair = [...railPairs][0]?.split("|");
          const [fareRes, bailoutRes, bkkRes] = yield* Effect.all(
            [
              firstRailPair
                ? mav
                    .fetchFaresForPair(firstRailPair[0], firstRailPair[1], {
                      when: new Date(referenceTimeMs),
                      hasHungaryPass: profile.hasHungaryPass,
                      hasStudentCard: profile.hasStudentCard,
                    })
                    .pipe(Effect.result)
                : Effect.succeed(Result.succeed(new Map<string, MavFareInfo>() as ReadonlyMap<string, MavFareInfo>)),
              bailoutTargets.length > 0
                ? emma
                    .fetchStationDepartures(bailoutTargets.slice(0, 6), {
                      startTimeEpochSec: Math.floor(referenceTimeMs / 1000),
                      timeRangeSec: 9000,
                      count: 30,
                    })
                    .pipe(Effect.result)
                : Effect.succeed(Result.succeed([] as ReadonlyArray<NormalizedTrip>)),
              isLive && bkk.isEnabled && bkkStopIds.size > 0
                ? bkk.fetchPrecisionForStops([...bkkStopIds]).pipe(Effect.result)
                : Effect.succeed(Result.succeed({ entries: [] as ReadonlyArray<BkkPrecisionEntry>, alerts: [] })),
            ],
            { concurrency: 3 },
          );

          fares = Result.isSuccess(fareRes) ? fareRes.success : new Map();
          bailoutTrips = Result.isSuccess(bailoutRes) ? bailoutRes.success : [];
          bkkExtra = Result.isSuccess(bkkRes) ? bkkRes.success.entries : [];

          queryCache.set(cacheKey, {
            rawItineraries,
            bailoutTrips,
            fares,
            bkkExtra,
            cachedAtMs: nowMs,
          });
          if (queryCache.size > 24) {
            const oldest = queryCache.keys().next().value;
            if (oldest) queryCache.delete(oldest);
          }
        }

        // Fetch weather for the exact requested origin/destination (10m cached)
        const weatherRes = yield* weather
          .fetchWeatherForPair(req.origin, req.destination)
          .pipe(Effect.result);
        const currentWeather = Result.isSuccess(weatherRes) ? weatherRes.success : snap.weather;

        // Preload empirical SQLite reliability for lines in this query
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
        });

        // Enrich any synthesized MOL Bubi legs with real OSRM street cycling polylines (cached in memory!)
        const bubiPairs = new Map<string, { fromLat: number; fromLon: number; toLat: number; toLon: number }>();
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
            bkkOverlayTrips: out.bkkOverlayMatches,
            bubiConsidered: out.bubiConsidered,
            graphAgeSec: Math.round((nowMs - snap.updatedAtMs) / 1000),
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

    return { plan, fork };
  }),
);
