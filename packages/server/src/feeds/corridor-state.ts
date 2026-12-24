import {
  BUDAPEST_RAIL_HUBS,
  type BubiDockStatus,
  type CorridorAlert,
  type CorridorStatusResponse,
  type CorridorStreamEvent,
  type FeedHealth,
  type Place,
  type VehicleAnomaly,
  type VehicleMarker,
  type WeatherSnapshot,
  formatBudapestYmd,
  getBudapestHour,
  haversineMeters,
  isInBudapest,
} from "@commute/shared";
import { Context, Duration, Effect, Layer, PubSub, Ref, Result, Schedule, Stream } from "effect";
import { AppConfig } from "../config.js";
import { type DelaySampleInput, TelemetryDb } from "../db/telemetry.js";
import { RustRaptor } from "../raptor/rust-bridge.js";
import { LocalTimetable } from "../raptor/timetable.js";
import { BkkFeed } from "./bkk.js";
import { BubiFeed, type BubiStationRecord, findNearestBubiDocks } from "./bubi.js";
import { EmmaFeed, type GeoBbox } from "./emma.js";
import type { BkkPrecisionEntry } from "./types.js";
import { WeatherFeed } from "./weather.js";

export interface LiveCorridorSnapshot {
  readonly activeOrigin: Place;
  readonly activeDestination: Place;
  readonly discoveredBkkStopIds: ReadonlyArray<string>;
  readonly bkkOverlay: ReadonlyArray<BkkPrecisionEntry>;
  readonly vehicles: ReadonlyArray<VehicleMarker>;
  readonly anomalies: ReadonlyArray<VehicleAnomaly>;
  readonly bubiStations: ReadonlyArray<BubiStationRecord>;
  readonly weather: WeatherSnapshot | null;
  readonly emmaAlerts: ReadonlyArray<CorridorAlert>;
  readonly bkkAlerts: ReadonlyArray<CorridorAlert>;
  readonly feeds: Readonly<Record<string, FeedHealth>>;
  readonly updatedAtMs: number;
}

export interface CorridorStateShape {
  readonly getSnapshot: () => Effect.Effect<LiveCorridorSnapshot>;
  readonly setActiveCorridor: (origin: Place, destination: Place) => Effect.Effect<void>;
  readonly getCorridorBubiDocks: (
    origin: Place,
    destination: Place,
  ) => Effect.Effect<ReadonlyArray<BubiDockStatus>>;
  readonly getStatus: () => Effect.Effect<CorridorStatusResponse>;
  readonly subscribeEvents: () => Stream.Stream<CorridorStreamEvent>;
}

export class CorridorState extends Context.Service<CorridorState, CorridorStateShape>()(
  "@transit/server/CorridorState",
) {}

interface TrackedVehicle {
  lat: number;
  lon: number;
  stationarySinceMs: number;
  lastSeenMs: number;
  anomalyRecorded: boolean;
}

function makeInitialFeed(name: string, enabled = true): FeedHealth {
  return {
    name,
    status: enabled ? "booting" : "disabled",
    lastSuccessMs: null,
    latencyMs: null,
    itemCount: 0,
    error: null,
  };
}

function computeCorridorBbox(a: Place, b: Place): GeoBbox {
  const padLat = 0.035;
  const padLon = 0.05;
  return {
    swLat: Math.min(a.lat, b.lat) - padLat,
    swLon: Math.min(a.lon, b.lon) - padLon,
    neLat: Math.max(a.lat, b.lat) + padLat,
    neLon: Math.max(a.lon, b.lon) + padLon,
  };
}

function isNearMajorRailTerminus(lat: number, lon: number): boolean {
  return BUDAPEST_RAIL_HUBS.some((h) => haversineMeters(lat, lon, h.lat, h.lon) < 280);
}

export function selectRelevantBubiDocks(
  allStations: ReadonlyArray<BubiStationRecord>,
  origin: Place,
  destination: Place,
): BubiDockStatus[] {
  if (allStations.length === 0) return [];
  const out: BubiDockStatus[] = [];
  const seen = new Set<string>();
  const addDocks = (list: ReadonlyArray<BubiDockStatus>) => {
    for (const d of list) {
      if (seen.has(d.stationId)) continue;
      seen.add(d.stationId);
      out.push(d);
    }
  };

  if (isInBudapest(origin.lat, origin.lon)) {
    addDocks(findNearestBubiDocks(allStations, origin.lat, origin.lon, origin.shortName, { maxMeters: 500, limit: 3 }));
  }
  if (isInBudapest(destination.lat, destination.lon)) {
    addDocks(findNearestBubiDocks(allStations, destination.lat, destination.lon, destination.shortName, { maxMeters: 500, limit: 3 }));
  }

  // Also include nearest Bubi docks at the closest Budapest rail hub if one end is outside Budapest
  if (isInBudapest(origin.lat, origin.lon) !== isInBudapest(destination.lat, destination.lon)) {
    const bpPlace = isInBudapest(origin.lat, origin.lon) ? origin : destination;
    const nearestHub = [...BUDAPEST_RAIL_HUBS]
      .filter((h) => h.bubiArea)
      .sort(
        (a, b) =>
          haversineMeters(bpPlace.lat, bpPlace.lon, a.lat, a.lon) -
          haversineMeters(bpPlace.lat, bpPlace.lon, b.lat, b.lon),
      )[0];
    if (nearestHub) {
      addDocks(
        findNearestBubiDocks(allStations, nearestHub.lat, nearestHub.lon, nearestHub.name, {
          maxMeters: 450,
          limit: 2,
        }),
      );
    }
  }
  return out;
}

function buildStreamEvent(
  type: CorridorStreamEvent["type"],
  snap: LiveCorridorSnapshot,
): CorridorStreamEvent {
  const docks = selectRelevantBubiDocks(
    snap.bubiStations,
    snap.activeOrigin,
    snap.activeDestination,
  );
  const originDock = docks[0];
  const hubDock = docks.find((d) => d.areaLabel !== originDock?.areaLabel);
  return {
    type,
    updatedAtMs: snap.updatedAtMs,
    activeTripCount: snap.bkkOverlay.length,
    vehicleCount: snap.vehicles.length,
    anomalyCount: snap.anomalies.length,
    bubiOriginBikes: originDock?.bikesAvailable ?? null,
    bubiHubDocks: hubDock?.docksAvailable ?? null,
  };
}

export const CorridorStateLive: Layer.Layer<
  CorridorState,
  never,
  AppConfig | EmmaFeed | BkkFeed | BubiFeed | WeatherFeed | TelemetryDb | LocalTimetable | RustRaptor
> = Layer.effect(
  CorridorState,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const emma = yield* EmmaFeed;
    const bkk = yield* BkkFeed;
    const bubi = yield* BubiFeed;
    const weather = yield* WeatherFeed;
    const telemetry = yield* TelemetryDb;
    const localTimetable = yield* LocalTimetable;
    const rustRaptor = yield* RustRaptor;

    const initialSnapshot: LiveCorridorSnapshot = {
      activeOrigin: config.defaultOrigin,
      activeDestination: config.defaultDestination,
      discoveredBkkStopIds: [],
      bkkOverlay: [],
      vehicles: [],
      anomalies: [],
      bubiStations: [],
      weather: null,
      emmaAlerts: [],
      bkkAlerts: [],
      feeds: {
        emma_planner: makeInitialFeed("EMMA / MÁVPlusz OTP2"),
        bkk_futar: makeInitialFeed("BKK FUTÁR Live Precision", bkk.isEnabled),
        vehicle_radar: makeInitialFeed("Corridor Vehicle Radar"),
        mol_bubi: makeInitialFeed("MOL Bubi GBFS (All Stations)"),
        open_meteo: makeInitialFeed("Open-Meteo Weather"),
      },
      updatedAtMs: Date.now(),
    };

    const stateRef = yield* Ref.make<LiveCorridorSnapshot>(initialSnapshot);
    const pubsub = yield* PubSub.sliding<CorridorStreamEvent>(64);
    const vehicleTracker = new Map<string, TrackedVehicle>();

    const updateFeed = (
      key: string,
      patch: Partial<FeedHealth>,
      mutator?: (prev: LiveCorridorSnapshot) => Partial<LiveCorridorSnapshot>,
    ) =>
      Ref.updateAndGet(stateRef, (prev) => {
        const prevFeed = prev.feeds[key] ?? makeInitialFeed(key);
        const extra = mutator ? mutator(prev) : {};
        return {
          ...prev,
          ...extra,
          feeds: { ...prev.feeds, [key]: { ...prevFeed, ...patch } },
          updatedAtMs: Date.now(),
        };
      });

    // Discover BKK stops around active corridor endpoints
    const refreshDiscoveredStops = Effect.gen(function* () {
      const snap = yield* Ref.get(stateRef);
      const started = Date.now();
      const [origRes, destRes] = yield* Effect.all(
        [
          emma.discoverStops(snap.activeOrigin.lat, snap.activeOrigin.lon, 650).pipe(Effect.result),
          emma
            .discoverStops(snap.activeDestination.lat, snap.activeDestination.lon, 650)
            .pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      const latencyMs = Date.now() - started;

      if (Result.isFailure(origRes) && Result.isFailure(destRes)) {
        yield* updateFeed("emma_planner", {
          status: "error",
          latencyMs,
          error: origRes.failure.message,
        });
        return;
      }

      const all = [
        ...(Result.isSuccess(origRes) ? origRes.success : []),
        ...(Result.isSuccess(destRes) ? destRes.success : []),
      ];
      const bkkIds = [
        ...new Set(all.filter((s) => s.gtfsId.startsWith("BKK:")).map((s) => s.gtfsId)),
      ].slice(0, 14);

      yield* updateFeed(
        "emma_planner",
        {
          status: "ok",
          lastSuccessMs: Date.now(),
          latencyMs,
          itemCount: all.length,
          error: null,
        },
        () => ({ discoveredBkkStopIds: bkkIds }),
      );
    });

    // BKK FUTÁR Live Precision poller (every 18s when API key is configured)
    const pollBkk = Effect.gen(function* () {
      if (!bkk.isEnabled) return;
      const snap = yield* Ref.get(stateRef);
      if (snap.discoveredBkkStopIds.length === 0) return;

      const started = Date.now();
      const res = yield* bkk.fetchPrecisionForStops(snap.discoveredBkkStopIds).pipe(Effect.result);
      const latencyMs = Date.now() - started;
      if (Result.isFailure(res)) {
        yield* updateFeed("bkk_futar", { status: "error", latencyMs, error: res.failure.message });
        return;
      }

      const bundle = res.success;
      const nowMs = Date.now();
      const samples: DelaySampleInput[] = bundle.entries
        .filter((e) => e.realTime && e.predictedDepMs !== null)
        .map((e) => ({
          tripId: e.tripId,
          stopId: e.stopId,
          serviceDay: formatBudapestYmd(e.scheduledDepMs),
          line: e.line || "BKK",
          agency: "BKK",
          mode: "BUS",
          hourBucket: getBudapestHour(e.scheduledDepMs),
          scheduledDepMs: e.scheduledDepMs,
          realtimeDepMs: e.predictedDepMs!,
          delaySec: e.delaySec,
          observedAtMs: nowMs,
        }));

      if (samples.length > 0) {
        yield* telemetry.recordDelaySamples(samples).pipe(Effect.ignore);
      }

      const nextSnap = yield* updateFeed(
        "bkk_futar",
        {
          status: "ok",
          lastSuccessMs: nowMs,
          latencyMs,
          itemCount: bundle.entries.length,
          error: null,
        },
        () => ({
          bkkOverlay: bundle.entries,
          bkkAlerts: bundle.alerts,
        }),
      );
      yield* PubSub.publish(pubsub, buildStreamEvent("snapshot", nextSnap));
    });

    // Live Vehicle Radar & Stalled Vehicle Detector (every 15s)
    const pollVehicles = Effect.gen(function* () {
      const snap = yield* Ref.get(stateRef);
      const bbox = computeCorridorBbox(snap.activeOrigin, snap.activeDestination);
      const started = Date.now();

      const bpAnchor = isInBudapest(snap.activeOrigin.lat, snap.activeOrigin.lon)
        ? snap.activeOrigin
        : isInBudapest(snap.activeDestination.lat, snap.activeDestination.lon)
          ? snap.activeDestination
          : null;

      const [emmaRes, bkkRes, gtfsRtVehicles] = yield* Effect.all(
        [
          emma.fetchVehicles(bbox).pipe(Effect.result),
          bkk.isEnabled && bpAnchor
            ? bkk.fetchVehiclesNear(bpAnchor.lat, bpAnchor.lon).pipe(Effect.result)
            : Effect.succeed(Result.succeed([] as ReadonlyArray<VehicleMarker>)),
          localTimetable.getGtfsRtVehicles(),
        ],
        { concurrency: 3 },
      );
      const latencyMs = Date.now() - started;

      if (Result.isFailure(emmaRes) && Result.isFailure(bkkRes) && gtfsRtVehicles.length === 0) {
        yield* updateFeed("vehicle_radar", {
          status: "error",
          latencyMs,
          error: emmaRes.failure.message,
        });
        return;
      }

      const mergedMap = new Map<string, VehicleMarker>();
      if (Result.isSuccess(emmaRes)) {
        for (const v of emmaRes.success) mergedMap.set(v.vehicleId, v);
      }
      for (const v of gtfsRtVehicles) {
        if (
          v.lat >= bbox.swLat &&
          v.lat <= bbox.neLat &&
          v.lon >= bbox.swLon &&
          v.lon <= bbox.neLon
        ) {
          const prev = mergedMap.get(v.vehicleId);
          mergedMap.set(v.vehicleId, {
            ...v,
            speedKmh: v.speedKmh ?? prev?.speedKmh ?? null,
          });
        }
      }
      if (Result.isSuccess(bkkRes)) {
        for (const v of bkkRes.success) {
          const prev = mergedMap.get(v.vehicleId);
          mergedMap.set(v.vehicleId, {
            ...v,
            speedKmh: v.speedKmh ?? prev?.speedKmh ?? null,
          });
        }
      }

      const nowMs = Date.now();
      const anomalies: VehicleAnomaly[] = [];
      const newlyRecorded: VehicleAnomaly[] = [];
      const enriched: VehicleMarker[] = [];

      for (const v of mergedMap.values()) {
        const tracked = vehicleTracker.get(v.vehicleId);
        let stalledSeconds = 0;

        if (!tracked) {
          vehicleTracker.set(v.vehicleId, {
            lat: v.lat,
            lon: v.lon,
            stationarySinceMs: nowMs,
            lastSeenMs: nowMs,
            anomalyRecorded: false,
          });
        } else {
          const moved = haversineMeters(tracked.lat, tracked.lon, v.lat, v.lon);
          const lowSpeed = v.speedKmh === null || v.speedKmh < 1.8;
          if (moved < 22 && lowSpeed && !isNearMajorRailTerminus(v.lat, v.lon)) {
            stalledSeconds = Math.floor((nowMs - tracked.stationarySinceMs) / 1000);
            tracked.lastSeenMs = nowMs;
          } else {
            tracked.lat = v.lat;
            tracked.lon = v.lon;
            tracked.stationarySinceMs = nowMs;
            tracked.lastSeenMs = nowMs;
            tracked.anomalyRecorded = false;
          }
        }

        const threshold = v.mode === "RAIL" || v.mode === "COACH" ? 150 : 210;
        const isStalled = stalledSeconds >= threshold;
        enriched.push({ ...v, isStalled, stalledSeconds });

        if (isStalled) {
          const anomaly: VehicleAnomaly = {
            vehicleId: v.vehicleId,
            line: v.line,
            agency: v.agency,
            mode: v.mode,
            headsign: v.headsign,
            lat: v.lat,
            lon: v.lon,
            stalledSeconds,
            detectedAtMs: nowMs,
          };
          anomalies.push(anomaly);
          const tr = vehicleTracker.get(v.vehicleId);
          if (tr && !tr.anomalyRecorded) {
            tr.anomalyRecorded = true;
            newlyRecorded.push(anomaly);
          }
        }
      }

      for (const [id, tr] of vehicleTracker.entries()) {
        if (nowMs - tr.lastSeenMs > 300_000) vehicleTracker.delete(id);
      }
      for (const a of newlyRecorded) {
        yield* telemetry.recordAnomaly(a).pipe(Effect.ignore);
      }

      anomalies.sort((a, b) => {
        const pa = a.mode === "RAIL" || a.mode === "COACH" ? 0 : 1;
        const pb = b.mode === "RAIL" || b.mode === "COACH" ? 0 : 1;
        return pa - pb || b.stalledSeconds - a.stalledSeconds;
      });

      const nextSnap = yield* updateFeed(
        "vehicle_radar",
        {
          status: Result.isFailure(emmaRes) ? "degraded" : "ok",
          lastSuccessMs: nowMs,
          latencyMs,
          itemCount: enriched.length,
          error: Result.isFailure(emmaRes) ? emmaRes.failure.message : null,
        },
        () => ({
          vehicles: enriched,
          anomalies: anomalies.slice(0, 12),
        }),
      );

      if (newlyRecorded.length > 0) {
        yield* PubSub.publish(pubsub, buildStreamEvent("anomaly", nextSnap));
      }
    });

    // MOL Bubi GBFS poller (all 852 Budapest stations every 20s)
    const pollBubi = Effect.gen(function* () {
      const started = Date.now();
      const res = yield* bubi.fetchAllStations().pipe(Effect.result);
      const latencyMs = Date.now() - started;
      if (Result.isFailure(res)) {
        yield* updateFeed("mol_bubi", { status: "error", latencyMs, error: res.failure.message });
        return;
      }
      yield* rustRaptor.syncBubiDocks(res.success);
      yield* updateFeed(
        "mol_bubi",
        {
          status: "ok",
          lastSuccessMs: Date.now(),
          latencyMs,
          itemCount: res.success.length,
          error: null,
        },
        () => ({ bubiStations: res.success }),
      );
    });

    // Weather poller (every 10m)
    const pollWeather = Effect.gen(function* () {
      const snap = yield* Ref.get(stateRef);
      const started = Date.now();
      const res = yield* weather
        .fetchWeatherForPair(snap.activeOrigin, snap.activeDestination)
        .pipe(Effect.result);
      const latencyMs = Date.now() - started;
      if (Result.isFailure(res)) {
        yield* updateFeed("open_meteo", { status: "error", latencyMs, error: res.failure.message });
        return;
      }
      yield* updateFeed(
        "open_meteo",
        {
          status: "ok",
          lastSuccessMs: Date.now(),
          latencyMs,
          itemCount: 2,
          error: null,
        },
        () => ({ weather: res.success }),
      );
    });

    // Alerts poller (every 2m)
    const pollAlerts = Effect.gen(function* () {
      const res = yield* emma.fetchAlerts().pipe(Effect.result);
      if (Result.isSuccess(res)) {
        yield* Ref.update(stateRef, (prev) => ({ ...prev, emmaAlerts: res.success }));
      }
    });

    const startPoller = (name: string, task: Effect.Effect<void>, interval: Duration.Input) =>
      task.pipe(
        Effect.catchCause((cause) => Effect.logWarning(`Poller ${name} failed: ${String(cause)}`)),
        Effect.repeat(Schedule.spaced(interval)),
        Effect.forkScoped,
      );

    // Boot discovery first, then spawn concurrent pollers
    yield* refreshDiscoveredStops.pipe(Effect.forkScoped);
    yield* startPoller("bkk_precision", pollBkk, "18 seconds");
    yield* startPoller("vehicle_radar", pollVehicles, "15 seconds");
    yield* startPoller("mol_bubi", pollBubi, "20 seconds");
    yield* startPoller("weather", pollWeather, "10 minutes");
    yield* startPoller("alerts", pollAlerts, "2 minutes");

    // SSE heartbeat every 15s
    yield* Effect.gen(function* () {
      const snap = yield* Ref.get(stateRef);
      yield* PubSub.publish(pubsub, buildStreamEvent("heartbeat", snap));
    }).pipe(Effect.repeat(Schedule.spaced("15 seconds")), Effect.forkScoped);

    return {
      getSnapshot: () => Ref.get(stateRef),

      setActiveCorridor: (origin, destination) =>
        Effect.gen(function* () {
          const prev = yield* Ref.get(stateRef);
          const changed =
            haversineMeters(prev.activeOrigin.lat, prev.activeOrigin.lon, origin.lat, origin.lon) >
              150 ||
            haversineMeters(
              prev.activeDestination.lat,
              prev.activeDestination.lon,
              destination.lat,
              destination.lon,
            ) > 150;
          if (!changed) return;

          yield* Ref.update(stateRef, (s) => ({
            ...s,
            activeOrigin: origin,
            activeDestination: destination,
            updatedAtMs: Date.now(),
          }));
          // Refresh discovered stops & weather in background when user switches corridor
          yield* refreshDiscoveredStops.pipe(Effect.forkDetach);
          yield* pollWeather.pipe(Effect.forkDetach);
        }),

      getCorridorBubiDocks: (origin, destination) =>
        Ref.get(stateRef).pipe(
          Effect.map((s) => selectRelevantBubiDocks(s.bubiStations, origin, destination)),
        ),

      getStatus: () =>
        Effect.gen(function* () {
          const snap = yield* Ref.get(stateRef);
          const telemetrySamples = yield* telemetry.getTotalSampleCount();
          const lt = yield* localTimetable.getStatus();
          const rustActive = yield* rustRaptor.isAvailable();
          const localFeed: FeedHealth = {
            name: rustActive
              ? `Rust #![forbid(unsafe)] McRAPTOR (${lt.stopsCount} stops)`
              : `Local McRAPTOR GTFS (${lt.stopsCount} stops)`,
            status: lt.ready ? "ok" : lt.booting ? "booting" : "error",
            lastSuccessMs: lt.rtLastUpdatedMs ?? lt.compiledAtMs,
            latencyMs: lt.ready ? 0 : null,
            itemCount: lt.tripsCount,
            error: lt.error,
          };
          const rtFeed: FeedHealth = {
            name: "BKK GTFS-RT Protobuf Overlay",
            status: lt.rtLastUpdatedMs ? "ok" : config.bkkApiKey ? "booting" : "disabled",
            lastSuccessMs: lt.rtLastUpdatedMs,
            latencyMs: null,
            itemCount: lt.rtPatchedTrips,
            error: null,
          };
          return {
            updatedAtMs: snap.updatedAtMs,
            activeOrigin: snap.activeOrigin,
            activeDestination: snap.activeDestination,
            feeds: [localFeed, rtFeed, ...Object.values(snap.feeds)],
            weather: snap.weather,
            bubiDocks: selectRelevantBubiDocks(
              snap.bubiStations,
              snap.activeOrigin,
              snap.activeDestination,
            ),
            vehicleCount: snap.vehicles.length,
            activeTripCount: lt.ready ? lt.rtPatchedTrips || lt.tripsCount : snap.bkkOverlay.length,
            telemetrySamples,
            alerts: [...snap.bkkAlerts, ...snap.emmaAlerts],
            anomalies: snap.anomalies,
          };
        }),

      subscribeEvents: () => Stream.fromPubSub(pubsub),
    };
  }),
);
