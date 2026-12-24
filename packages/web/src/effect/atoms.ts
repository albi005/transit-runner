import {
  CorridorStreamEventSchema,
  DEFAULT_DEST_PLACE,
  DEFAULT_ORIGIN_PLACE,
  DEFAULT_USER_PROFILE,
  PUBLIC_LANDMARK_PRESETS,
  PlaceSchema,
  type CorridorStatusResponse,
  type CorridorStreamEvent,
  type GeoPoint,
  type JourneyEdge,
  type JourneyNode,
  type Place,
  type RoutePlanResponse,
  type ScheduleSolveResponse,
  type UserProfile,
  type VehicleMarker,
  estimateUrbanWalkMeters,
  formatBudapestYmd,
  getModeTransferBaseSec,
  haversineMeters,
} from "@commute/shared";
import { Effect, Layer, Result, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  AppLayer,
  CommuteApi,
  OfflineCache,
  type TelemetryResponse,
  type VehiclesResponse,
} from "./services.js";

export type ActiveTab = "schedule" | "radar";
export type MaxPaceMode = "walk" | "jog" | "sprint";
export type QueryMode = "live" | "depart" | "arrive";
export type SseConnectionState = "connecting" | "live" | "reconnecting" | "offline";

export interface ActiveForkOrigin {
  readonly place: Place;
  readonly label: string;
  readonly departAfterMs: number | null;
}

export const appRuntime = Atom.runtime(AppLayer);

const ORIGIN_KEY = "transit-runner:v2:origin";
const DEST_KEY = "transit-runner:v2:destination";
const SAVED_PLACES_KEY = "transit-runner:v2:saved-places";
const PROFILE_KEY = "transit-runner:v2:profile";

function defaultBudapestTime(): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Budapest",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(Date.now() + 15 * 60_000));
}

function readUrlPlace(prefix: "from" | "to"): Place | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const lat = Number.parseFloat(params.get(`${prefix}Lat`) ?? "");
  const lon = Number.parseFloat(params.get(`${prefix}Lon`) ?? "");
  const name = params.get(`${prefix}Name`)?.trim();
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    id: `url-${prefix}-${lat.toFixed(4)}-${lon.toFixed(4)}`,
    name,
    shortName: name.length > 26 ? `${name.slice(0, 25)}…` : name,
    lat,
    lon,
  };
}

function loadStoredPlace(key: string): Place | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return Schema.decodeUnknownSync(PlaceSchema)(JSON.parse(raw));
  } catch {
    return null;
  }
}

function loadInitialSavedPlaces(): ReadonlyArray<Place> {
  try {
    const raw = localStorage.getItem(SAVED_PLACES_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item) => {
        try {
          return Schema.decodeUnknownSync(PlaceSchema)(item);
        } catch {
          return null;
        }
      })
      .filter((x): x is Place => x !== null);
  } catch {
    return [];
  }
}

function loadInitialProfile(): UserProfile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return DEFAULT_USER_PROFILE;
    return { ...DEFAULT_USER_PROFILE, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_USER_PROFILE;
  }
}

const initialUrlOrigin = readUrlPlace("from");
const initialUrlDest = readUrlPlace("to");
const initialStoredOrigin = loadStoredPlace(ORIGIN_KEY);
const initialStoredDest = loadStoredPlace(DEST_KEY);
const hasLocalPlaceOverride = Boolean(
  initialUrlOrigin || initialUrlDest || initialStoredOrigin || initialStoredDest,
);

// ============================================================================
// Core Place, Control & Forking Atoms (Effect 4 Reactivity)
// ============================================================================
const _originState = Atom.make<Place>(
  initialUrlOrigin ?? initialStoredOrigin ?? DEFAULT_ORIGIN_PLACE,
).pipe(Atom.keepAlive);

export const originAtom = Atom.writable<Place, Place>(
  (get) => get(_originState),
  (ctx, next) => {
    ctx.set(_originState, next);
    try {
      localStorage.setItem(ORIGIN_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },
).pipe(Atom.keepAlive);

const _destState = Atom.make<Place>(
  initialUrlDest ?? initialStoredDest ?? DEFAULT_DEST_PLACE,
).pipe(Atom.keepAlive);

export const destinationAtom = Atom.writable<Place, Place>(
  (get) => get(_destState),
  (ctx, next) => {
    ctx.set(_destState, next);
    try {
      localStorage.setItem(DEST_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },
).pipe(Atom.keepAlive);

const _savedPlacesState = Atom.make<ReadonlyArray<Place>>(loadInitialSavedPlaces()).pipe(
  Atom.keepAlive,
);

export const savedPlacesAtom = Atom.writable<ReadonlyArray<Place>, ReadonlyArray<Place>>(
  (get) => get(_savedPlacesState),
  (ctx, next) => {
    ctx.set(_savedPlacesState, next);
    try {
      localStorage.setItem(SAVED_PLACES_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },
).pipe(Atom.keepAlive);

export const publicPresetsAtom = Atom.make<ReadonlyArray<Place>>(PUBLIC_LANDMARK_PRESETS).pipe(
  Atom.keepAlive,
);

export const queryModeAtom = Atom.make<QueryMode>("live").pipe(Atom.keepAlive);
export const planDateAtom = Atom.make<string>(formatBudapestYmd(Date.now())).pipe(Atom.keepAlive);
export const planTimeAtom = Atom.make<string>(defaultBudapestTime()).pipe(Atom.keepAlive);
export const activeTabAtom = Atom.make<ActiveTab>("schedule").pipe(Atom.keepAlive);
export const cspMaxPaceModeAtom = Atom.make<MaxPaceMode>("sprint").pipe(Atom.keepAlive);
export const cspAllowBubiAtom = Atom.make<boolean>(true).pipe(Atom.keepAlive);
export const cspHorizonSecAtom = Atom.make<number>(7200).pipe(Atom.keepAlive);
export const selectedSolutionIdAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const lastGoodScheduleAtom = Atom.make<ScheduleSolveResponse | null>(null).pipe(
  Atom.keepAlive,
);
export const profileOpenAtom = Atom.make<boolean>(false).pipe(Atom.keepAlive);
export const placePickerSlotAtom = Atom.make<"origin" | "destination" | null>(null).pipe(
  Atom.keepAlive,
);

// Spatial Map & Forking Cockpit Atoms
export const chosenEdgeByNodeAtom = Atom.make<Readonly<Record<string, string>>>({}).pipe(
  Atom.keepAlive,
);
export const committedEdgeIdsAtom = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
export const hoveredEdgeIdAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const focusedNodeIdAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const activeForkOriginAtom = Atom.make<ActiveForkOrigin | null>(null).pipe(Atom.keepAlive);
export const mapDropForkModeAtom = Atom.make<boolean>(false).pipe(Atom.keepAlive);
export const showAllVehiclesAtom = Atom.make<boolean>(false).pipe(Atom.keepAlive);
export const showBubiOnMapAtom = Atom.make<boolean>(true).pipe(Atom.keepAlive);

const _profileState = Atom.make<UserProfile>(loadInitialProfile()).pipe(Atom.keepAlive);
export const profileAtom = Atom.writable<UserProfile, UserProfile>(
  (get) => get(_profileState),
  (ctx, next) => {
    ctx.set(_profileState, next);
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },
).pipe(Atom.keepAlive);

// Live GPS Atoms
export const gpsEnabledAtom = Atom.make<boolean>(false).pipe(Atom.keepAlive);
export const gpsPointAtom = Atom.make<GeoPoint | null>(null).pipe(Atom.keepAlive);
export const gpsErrorAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);

// Live SSE Connection Atoms
export const sseStateAtom = Atom.make<SseConnectionState>("connecting").pipe(Atom.keepAlive);
export const lastStreamEventAtom = Atom.make<CorridorStreamEvent | null>(null).pipe(Atom.keepAlive);
export const refreshNonceAtom = Atom.make<number>(0).pipe(Atom.keepAlive);
export const vehicleNonceAtom = Atom.make<number>(0).pipe(Atom.keepAlive);

// Local 1-second clock atom (purely offline-capable!)
export const nowMsAtom = Atom.readable<number>((get) => {
  const interval = setInterval(() => {
    get.setSelf(Date.now());
  }, 1000);
  get.addFinalizer(() => clearInterval(interval));
  return Date.now();
}).pipe(Atom.keepAlive);

export const serverConfigBootstrapAtom = appRuntime
  .atom((get) =>
    Effect.gen(function* () {
      const api = yield* CommuteApi;
      const res = yield* api.getConfig().pipe(Effect.result);
      if (Result.isFailure(res)) return null;
      const cfg = res.success;
      get.set(publicPresetsAtom, cfg.savedPresets);
      if (!hasLocalPlaceOverride) {
        const curOrig = get.once(_originState);
        const curDest = get.once(_destState);
        if (
          curOrig.id !== cfg.defaultOrigin.id ||
          curOrig.lat !== cfg.defaultOrigin.lat ||
          curOrig.lon !== cfg.defaultOrigin.lon
        ) {
          get.set(_originState, cfg.defaultOrigin);
        }
        if (
          curDest.id !== cfg.defaultDestination.id ||
          curDest.lat !== cfg.defaultDestination.lat ||
          curDest.lon !== cfg.defaultDestination.lon
        ) {
          get.set(_destState, cfg.defaultDestination);
        }
      }
      return cfg;
    }),
  )
  .pipe(Atom.keepAlive);

// ============================================================================
// Server Plan / Fork / Vehicles / Status Effect Atoms
// ============================================================================
export const scheduleResultAtom = appRuntime
  .atom((get) => {
    const origin = get(originAtom);
    const destination = get(destinationAtom);
    const allowBubi = get(cspAllowBubiAtom);
    const paceMode = get(cspMaxPaceModeAtom);
    const horizonSec = get(cspHorizonSecAtom);
    const profile = get(profileAtom);
    const gps = get(gpsEnabledAtom) ? get(gpsPointAtom) : null;
    get(refreshNonceAtom);

    const maxSpeedKmh =
      paceMode === "walk"
        ? profile.walkSpeedKmh
        : paceMode === "jog"
          ? Math.max(profile.walkSpeedKmh + 1, profile.jogSpeedKmh)
          : Math.max(profile.jogSpeedKmh + 1, profile.maxSprintKmh);

    return Effect.gen(function* () {
      const api = yield* CommuteApi;
      const res = yield* api
        .solveSchedule({
          origin,
          destination,
          horizonSec,
          walkSpeedKmh: profile.walkSpeedKmh,
          maxSpeedKmh,
          allowBubi,
          bikeSpeedKmh: profile.bikeSpeedKmh,
          transferPaceFactor: profile.transferPaceFactor,
          hasHungaryPass: profile.hasHungaryPass,
          hasStudentCard: profile.hasStudentCard,
          gps,
        })
        .pipe(Effect.result);

      if (Result.isSuccess(res)) {
        get.set(lastGoodScheduleAtom, res.success);
        return { data: res.success, error: null as string | null };
      }
      return {
        data: get.once(lastGoodScheduleAtom),
        error: res.failure.message,
      };
    });
  })
  .pipe(Atom.keepAlive);

export const currentScheduleAtom = Atom.readable<{
  readonly schedule: ScheduleSolveResponse | null;
  readonly isLoading: boolean;
  readonly error: string | null;
}>((get) => {
  const res = get(scheduleResultAtom);
  const prev = get(lastGoodScheduleAtom);
  if (AsyncResult.isSuccess(res)) {
    return {
      schedule: res.value.data,
      isLoading: res.waiting,
      error: res.value.error,
    };
  }
  if (AsyncResult.isInitial(res)) {
    return { schedule: prev, isLoading: true, error: null };
  }
  return { schedule: prev, isLoading: res.waiting, error: "Connection error" };
});

export const lastGoodPlanAtom = Atom.make<RoutePlanResponse | null>(null).pipe(Atom.keepAlive);

function makePairKey(origin: Place, destination: Place): string {
  return `${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}->${destination.lat.toFixed(3)},${destination.lon.toFixed(3)}`;
}

export const planResultAtom = appRuntime
  .atom((get) => {
    const baseOrigin = get(originAtom);
    const activeFork = get(activeForkOriginAtom);
    const effectiveOrigin = activeFork ? activeFork.place : baseOrigin;
    const destination = get(destinationAtom);
    const mode = get(queryModeAtom);
    const planDate = get(planDateAtom);
    const planTime = get(planTimeAtom);
    const profile = get(profileAtom);
    const gps = get(gpsEnabledAtom) ? get(gpsPointAtom) : null;
    if (mode === "live") {
      get(refreshNonceAtom);
    }

    const targetTimeIso = mode === "live" ? null : `${planDate}T${planTime}:00`;
    const pairKey = makePairKey(effectiveOrigin, destination);

    return Effect.gen(function* () {
      const api = yield* CommuteApi;
      const cache = yield* OfflineCache;
      const res = activeFork
        ? yield* api
            .fork({
              fromPlace: activeFork.place,
              destination,
              departAfterMs: activeFork.departAfterMs,
              gps,
              profile,
            })
            .pipe(Effect.result)
        : yield* api
            .plan({
              origin: effectiveOrigin,
              destination,
              mode,
              targetTimeIso,
              gps,
              profile,
            })
            .pipe(Effect.result);

      if (Result.isSuccess(res)) {
        if (mode === "live" && !activeFork) {
          cache.saveLastPlan(pairKey, res.success);
        }
        get.set(lastGoodPlanAtom, res.success);
        return { data: res.success, fromCache: false as const, error: null as string | null };
      }

      const cached = mode === "live" ? cache.loadLastPlan(pairKey) : null;
      if (cached) {
        return { data: cached, fromCache: true as const, error: res.failure.message };
      }
      const fallback = get.once(lastGoodPlanAtom);
      if (fallback && makePairKey(fallback.origin, fallback.destination) === pairKey) {
        return { data: fallback, fromCache: true as const, error: res.failure.message };
      }
      return {
        data: null as RoutePlanResponse | null,
        fromCache: false as const,
        error: res.failure.message,
      };
    });
  })
  .pipe(Atom.keepAlive);

export const vehiclesResultAtom = appRuntime
  .atom((get) => {
    get(vehicleNonceAtom);
    return Effect.gen(function* () {
      const api = yield* CommuteApi;
      const res = yield* api.getVehicles().pipe(Effect.result);
      if (Result.isSuccess(res)) return res.success;
      return { updatedAtMs: 0, count: 0, vehicles: [] as ReadonlyArray<VehicleMarker> } satisfies VehiclesResponse;
    });
  })
  .pipe(Atom.keepAlive);

export const statusResultAtom = appRuntime
  .atom((get) => {
    get(refreshNonceAtom);
    return Effect.gen(function* () {
      const api = yield* CommuteApi;
      const cache = yield* OfflineCache;
      const res = yield* api.getStatus().pipe(Effect.result);
      if (Result.isSuccess(res)) {
        cache.saveLastStatus(res.success);
        return { data: res.success, fromCache: false as const };
      }
      return {
        data: cache.loadLastStatus() as CorridorStatusResponse | null,
        fromCache: true as const,
      };
    });
  })
  .pipe(Atom.keepAlive);

export const telemetryResultAtom = appRuntime
  .atom((get) => {
    get(refreshNonceAtom);
    return Effect.gen(function* () {
      const api = yield* CommuteApi;
      const res = yield* api.getTelemetry().pipe(Effect.result);
      if (Result.isSuccess(res)) return res.success;
      return { totalSamples: 0, stats: [] } satisfies TelemetryResponse;
    });
  })
  .pipe(Atom.keepAlive);

export const currentPlanAtom = Atom.readable<{
  readonly plan: RoutePlanResponse | null;
  readonly isLoading: boolean;
  readonly fromCache: boolean;
  readonly error: string | null;
}>((get) => {
  const res = get(planResultAtom);
  const prevGood = get(lastGoodPlanAtom);

  if (AsyncResult.isSuccess(res)) {
    return {
      plan: res.value.data,
      isLoading: res.waiting,
      fromCache: res.value.fromCache,
      error: res.value.error,
    };
  }
  if (AsyncResult.isInitial(res)) {
    return { plan: prevGood, isLoading: true, fromCache: Boolean(prevGood), error: null };
  }
  return {
    plan: prevGood,
    isLoading: res.waiting,
    fromCache: true,
    error: "Connection error",
  };
});

// ============================================================================
// Live Interactive Decision Graph Evaluation (Recalculates at 1Hz Offline!)
// ============================================================================
export type BranchLiveStatus =
  | "on_demand"
  | "chill"
  | "walk"
  | "brisk"
  | "run"
  | "sprint"
  | "missed"
  | "planned";

export interface EvaluatedBranch {
  readonly edge: JourneyEdge;
  readonly toNode: JourneyNode;
  readonly isSelected: boolean;
  readonly isCommitted: boolean;
  readonly status: BranchLiveStatus;
  readonly requiredKmh: number | null;
  readonly countdownSec: number;
  readonly accessDistanceMeters: number;
  readonly liveSlackSec: number | null;
  readonly liveCatchProbability: number | null;
  readonly effectiveStartMs: number;
  readonly effectiveEndMs: number;
  readonly effectiveDestArrivalMs: number;
  readonly savingsVsWalkMin: number | null;
}

export interface DecisionStage {
  readonly index: number;
  readonly node: JourneyNode;
  readonly arrivalAtNodeMs: number;
  readonly incomingEdge: JourneyEdge | null;
  readonly chosenBranch: EvaluatedBranch | null;
  readonly isCommitted: boolean;
  readonly branches: ReadonlyArray<EvaluatedBranch>;
}

export interface ActiveJourneyModel {
  readonly stages: ReadonlyArray<DecisionStage>;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly activeNodeIds: ReadonlySet<string>;
  readonly pathEdges: ReadonlyArray<JourneyEdge>;
  readonly totalDurationSec: number;
  readonly finalArrivalMs: number;
  readonly currentDecisionStage: DecisionStage | null;
  readonly committedCount: number;
}

const BOARDING_BUFFER_SEC = 20;

function evaluateBranchAtNode(params: {
  edge: JourneyEdge;
  toNode: JourneyNode;
  isOriginStage: boolean;
  arrivalAtNodeMs: number;
  incomingEdge: JourneyEdge | null;
  nowMs: number;
  isLive: boolean;
  gps: GeoPoint | null;
  originPlace: Place;
  profile: UserProfile;
  isSelected: boolean;
  isCommitted: boolean;
}): EvaluatedBranch {
  const {
    edge,
    toNode,
    isOriginStage,
    arrivalAtNodeMs,
    incomingEdge,
    nowMs,
    isLive,
    gps,
    originPlace,
    profile,
    isSelected,
    isCommitted,
  } = params;

  const firstLeg = edge.legs[0];
  const primaryLeg = edge.legs.find((l) => l.mode === edge.mode) ?? firstLeg;

  // On-demand branch (MOL Bubi or Direct Walk): leaves whenever you reach this node!
  if (edge.isOnDemand) {
    const startMs = isOriginStage && isLive ? nowMs : arrivalAtNodeMs;
    const endMs = startMs + edge.durationSec * 1000;
    const destArrMs = toNode.kind === "destination" ? endMs : edge.bestDestArrivalMs;
    const bikes = primaryLeg?.bubi?.originBikesAvailable ?? null;
    const liveCatchProbability =
      edge.mode === "BIKE_SHARE"
        ? bikes !== null
          ? bikes >= 5
            ? 0.98
            : bikes >= 2
              ? 0.92
              : bikes === 1
                ? 0.78
                : 0.4
          : 0.92
        : 0.99;

    const accessDist =
      isOriginStage && isLive && gps && firstLeg && haversineMeters(gps.lat, gps.lon, originPlace.lat, originPlace.lon) < 5000
        ? Math.max(15, estimateUrbanWalkMeters(gps.lat, gps.lon, primaryLeg.fromLat, primaryLeg.fromLon))
        : Math.max(15, edge.walkMeters);

    return {
      edge,
      toNode,
      isSelected,
      isCommitted,
      status: isLive ? "on_demand" : "planned",
      requiredKmh: null,
      countdownSec: 0,
      accessDistanceMeters: accessDist,
      liveSlackSec: null,
      liveCatchProbability,
      effectiveStartMs: startMs,
      effectiveEndMs: endMs,
      effectiveDestArrivalMs: destArrMs,
      savingsVsWalkMin: null,
    };
  }

  // Scheduled transit branch at ORIGIN stage -> evaluate live running pace!
  if (isOriginStage) {
    const accessWalkLeg = edge.legs[0]?.mode === "WALK" || edge.legs[0]?.mode === "RUN" ? edge.legs[0] : null;
    const dist =
      isLive && gps && primaryLeg && haversineMeters(gps.lat, gps.lon, originPlace.lat, originPlace.lon) < 5000
        ? Math.max(15, estimateUrbanWalkMeters(gps.lat, gps.lon, primaryLeg.fromLat, primaryLeg.fromLon))
        : Math.max(15, accessWalkLeg?.distanceMeters ?? 50);

    const countdownSec = (edge.boardTimeMs - nowMs) / 1000;
    if (!isLive) {
      return {
        edge,
        toNode,
        isSelected,
        isCommitted,
        status: "planned",
        requiredKmh: profile.walkSpeedKmh,
        countdownSec,
        accessDistanceMeters: dist,
        liveSlackSec: null,
        liveCatchProbability: null,
        effectiveStartMs: edge.startTimeMs,
        effectiveEndMs: edge.endTimeMs,
        effectiveDestArrivalMs: edge.bestDestArrivalMs,
        savingsVsWalkMin: null,
      };
    }

    if (countdownSec <= 10) {
      return {
        edge,
        toNode,
        isSelected,
        isCommitted,
        status: "missed",
        requiredKmh: 99,
        countdownSec,
        accessDistanceMeters: dist,
        liveSlackSec: null,
        liveCatchProbability: 0,
        effectiveStartMs: edge.startTimeMs,
        effectiveEndMs: edge.endTimeMs,
        effectiveDestArrivalMs: edge.bestDestArrivalMs,
        savingsVsWalkMin: null,
      };
    }

    const effSec = Math.max(5, countdownSec - BOARDING_BUFFER_SEC);
    const reqKmh = Math.round(((dist / effSec) * 3.6) * 10) / 10;

    let status: BranchLiveStatus = "chill";
    if (reqKmh > Math.max(15, profile.maxSprintKmh + 1.5)) status = "missed";
    else if (reqKmh > Math.max(10.5, profile.jogSpeedKmh + 1.5)) status = "sprint";
    else if (reqKmh > Math.max(7.2, profile.walkSpeedKmh + 2.2)) status = "run";
    else if (reqKmh > profile.walkSpeedKmh + 0.6) status = "brisk";
    else if (reqKmh > Math.max(3.6, profile.walkSpeedKmh - 1.2)) status = "walk";

    return {
      edge,
      toNode,
      isSelected,
      isCommitted,
      status,
      requiredKmh: reqKmh,
      countdownSec,
      accessDistanceMeters: dist,
      liveSlackSec: null,
      liveCatchProbability: null,
      effectiveStartMs: edge.startTimeMs,
      effectiveEndMs: edge.endTimeMs,
      effectiveDestArrivalMs: edge.bestDestArrivalMs,
      savingsVsWalkMin: null,
    };
  }

  // Scheduled transit branch at a DOWNSTREAM HUB -> dynamically evaluate transfer catchability
  // against the ACTUAL arrival time of the chosen incoming branch!
  // Only count leading transfer walk BEFORE boarding (not final egress walk after alighting).
  const leadingWalkMeters =
    edge.legs[0]?.mode === "WALK" || edge.legs[0]?.mode === "RUN"
      ? edge.legs[0].distanceMeters
      : 0;
  const transferWalkMeters = Math.max(35, leadingWalkMeters || 80);
  const baseSec = getModeTransferBaseSec(incomingEdge?.mode ?? "BUS", edge.mode, transferWalkMeters);
  const reqTransferSec = Math.round(baseSec * profile.transferPaceFactor);
  const effectiveArrivalMs = isLive ? Math.max(arrivalAtNodeMs, nowMs) : arrivalAtNodeMs;
  const availableGapSec = Math.round((edge.boardTimeMs - effectiveArrivalMs) / 1000);
  const slackSec = availableGapSec - reqTransferSec;
  const countdownSec = (edge.boardTimeMs - nowMs) / 1000;

  // Dynamic catch probability when switching incoming Stage 1 branches!
  const delayScale =
    incomingEdge?.mode === "SUBWAY"
      ? 45
      : incomingEdge?.mode === "BIKE_SHARE"
        ? 55
        : incomingEdge?.mode === "TRAM"
          ? 100
          : incomingEdge?.mode === "RAIL"
            ? 210
            : 140;
  const z = (slackSec - 15) / Math.max(50, delayScale * 0.65);
  const prob = availableGapSec < 30 ? 0 : Math.round(Math.min(0.99, Math.max(0.05, 1 / (1 + Math.exp(-z)))) * 100) / 100;

  let status: BranchLiveStatus;
  if (!isLive && availableGapSec >= reqTransferSec * 0.55) {
    status = "planned";
  } else if (availableGapSec < Math.max(35, reqTransferSec * 0.45) || (isLive && countdownSec <= 10)) {
    status = "missed";
  } else if (slackSec < 45) {
    status = "run";
  } else if (slackSec < 120) {
    status = "brisk";
  } else if (slackSec < 240) {
    status = "walk";
  } else {
    status = "chill";
  }

  return {
    edge,
    toNode,
    isSelected,
    isCommitted,
    status,
    requiredKmh:
      availableGapSec > 10 && transferWalkMeters > 20
        ? Math.round(((transferWalkMeters / Math.max(10, availableGapSec - 15)) * 3.6) * 10) / 10
        : null,
    countdownSec,
    accessDistanceMeters: transferWalkMeters,
    liveSlackSec: slackSec,
    liveCatchProbability: prob,
    effectiveStartMs: edge.startTimeMs,
    effectiveEndMs: edge.endTimeMs,
    effectiveDestArrivalMs: edge.bestDestArrivalMs,
    savingsVsWalkMin: null,
  };
}

export const activeJourneyAtom = Atom.readable<ActiveJourneyModel | null>((get) => {
  const { plan } = get(currentPlanAtom);
  if (!plan || plan.graph.nodes.length === 0) return null;

  const graph = plan.graph;
  const isLive = get(queryModeAtom) === "live";
  const nowMs = isLive ? get(nowMsAtom) : plan.generatedAtMs;
  const gps = get(gpsEnabledAtom) ? get(gpsPointAtom) : null;
  const profile = get(profileAtom);
  const chosenByNode = get(chosenEdgeByNodeAtom);
  const committedIds = new Set(get(committedEdgeIdsAtom));

  const nodeById = new Map<string, JourneyNode>(graph.nodes.map((n) => [n.id, n]));
  const edgeById = new Map<string, JourneyEdge>(graph.edges.map((e) => [e.id, e]));
  const recommendedSet = new Set(graph.recommendedPathEdgeIds);

  const stages: DecisionStage[] = [];
  const activeEdgeIds = new Set<string>();
  const activeNodeIds = new Set<string>();
  const pathEdges: JourneyEdge[] = [];

  let currentNodeId = graph.originNodeId;
  let arrivalAtNodeMs = isLive ? nowMs : plan.generatedAtMs;
  let incomingEdge: JourneyEdge | null = null;
  const visited = new Set<string>();

  for (let step = 0; step < 5; step++) {
    if (visited.has(currentNodeId)) break;
    visited.add(currentNodeId);
    const node = nodeById.get(currentNodeId);
    if (!node) break;
    activeNodeIds.add(node.id);
    if (node.kind === "destination") break;

    const outgoingEdges = node.outgoingEdgeIds
      .map((id) => edgeById.get(id))
      .filter((e): e is JourneyEdge => Boolean(e));
    if (outgoingEdges.length === 0) break;

    // Evaluate every parallel branch leaving this node
    const rawBranches = outgoingEdges
      .map((edge) => {
        const toNode = nodeById.get(edge.toNodeId);
        if (!toNode) return null;
        return evaluateBranchAtNode({
          edge,
          toNode,
          isOriginStage: step === 0,
          arrivalAtNodeMs,
          incomingEdge,
          nowMs,
          isLive,
          gps,
          originPlace: plan.origin,
          profile,
          isSelected: false,
          isCommitted: committedIds.has(edge.id),
        });
      })
      .filter((b): b is EvaluatedBranch => Boolean(b));

    // Annotate Run-Unlock savings vs comfortable walk-only branches at origin
    const walkBranches = rawBranches.filter(
      (b) =>
        b.status === "chill" ||
        b.status === "walk" ||
        b.status === "brisk" ||
        b.status === "planned",
    );
    const bestWalkDest =
      walkBranches.length > 0
        ? Math.min(...walkBranches.map((b) => b.effectiveDestArrivalMs))
        : null;

    const annotatedBranches = rawBranches
      .map((b) => {
        let savings: number | null = null;
        if (
          step === 0 &&
          isLive &&
          bestWalkDest !== null &&
          (b.status === "run" || b.status === "sprint") &&
          b.effectiveDestArrivalMs < bestWalkDest - 6 * 60_000
        ) {
          savings = Math.round((bestWalkDest - b.effectiveDestArrivalMs) / 60_000);
        }
        return { ...b, savingsVsWalkMin: savings };
      })
      .sort((a, b) => {
        // Missed branches sink to bottom; catchable branches sort by earliest destination arrival
        const am = a.status === "missed" ? 1 : 0;
        const bm = b.status === "missed" ? 1 : 0;
        if (am !== bm) return am - bm;
        return (
          a.effectiveDestArrivalMs - b.effectiveDestArrivalMs ||
          a.effectiveStartMs - b.effectiveStartMs
        );
      });

    // Pick chosen branch: explicit user choice > recommended path (if catchable!) > best catchable branch
    const explicitId = chosenByNode[node.id];
    let picked =
      (explicitId ? annotatedBranches.find((b) => b.edge.id === explicitId) : null) ??
      annotatedBranches.find((b) => recommendedSet.has(b.edge.id) && b.status !== "missed") ??
      annotatedBranches.find((b) => b.status !== "missed") ??
      annotatedBranches[0] ??
      null;

    const branches = annotatedBranches.map((b) => ({
      ...b,
      isSelected: picked !== null && b.edge.id === picked.edge.id,
    }));
    if (picked) {
      picked = branches.find((b) => b.isSelected) ?? picked;
    }

    const isCommitted = picked !== null && committedIds.has(picked.edge.id);
    stages.push({
      index: step,
      node,
      arrivalAtNodeMs,
      incomingEdge,
      chosenBranch: picked,
      isCommitted,
      branches,
    });

    if (!picked) break;
    activeEdgeIds.add(picked.edge.id);
    pathEdges.push(picked.edge);
    incomingEdge = picked.edge;
    arrivalAtNodeMs = picked.effectiveEndMs;
    currentNodeId = picked.edge.toNodeId;
  }

  activeNodeIds.add(graph.destinationNodeId);

  const firstStart = stages[0]?.chosenBranch?.effectiveStartMs ?? nowMs;
  const finalArrivalMs =
    stages[stages.length - 1]?.chosenBranch?.effectiveEndMs ?? arrivalAtNodeMs;
  const totalDurationSec = Math.max(60, Math.round((finalArrivalMs - firstStart) / 1000));
  const currentDecisionStage = stages.find((s) => !s.isCommitted) ?? stages[stages.length - 1] ?? null;

  return {
    stages,
    activeEdgeIds,
    activeNodeIds,
    pathEdges,
    totalDurationSec,
    finalArrivalMs,
    currentDecisionStage,
    committedCount: stages.filter((s) => s.isCommitted).length,
  };
});

// ============================================================================
// Scoped Side-Effect Mountable Atoms (SSE live stream + GPS watcher)
// ============================================================================
export const sseSubscriptionAtom = Atom.readable<void>((get) => {
  if (typeof window === "undefined" || typeof EventSource === "undefined") return;
  let es: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let sawInitialEvent = false;

  const connect = () => {
    if (disposed) return;
    get.set(sseStateAtom, es ? "reconnecting" : "connecting");
    es = new EventSource("/api/stream");

    es.onopen = () => {
      if (!disposed) get.set(sseStateAtom, "live");
    };

    es.addEventListener("corridor", (event) => {
      if (disposed) return;
      try {
        const parsed = Schema.decodeUnknownSync(CorridorStreamEventSchema)(
          JSON.parse((event as MessageEvent).data),
        );
        get.set(lastStreamEventAtom, parsed);
        get.set(sseStateAtom, "live");
        if (!sawInitialEvent) {
          sawInitialEvent = true;
          return;
        }
        // Refresh live vehicle positions on every SSE heartbeat/snapshot (every 15s)
        get.set(vehicleNonceAtom, get.once(vehicleNonceAtom) + 1);
        if (parsed.type === "snapshot" || parsed.type === "anomaly") {
          get.set(refreshNonceAtom, get.once(refreshNonceAtom) + 1);
        }
      } catch {
        // ignore malformed event
      }
    });

    es.onerror = () => {
      if (disposed) return;
      get.set(sseStateAtom, navigator.onLine ? "reconnecting" : "offline");
      es?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 4000);
    };
  };

  connect();

  const onOnline = () => {
    if (!disposed) {
      get.set(refreshNonceAtom, get.once(refreshNonceAtom) + 1);
      get.set(vehicleNonceAtom, get.once(vehicleNonceAtom) + 1);
      if (!es || es.readyState === EventSource.CLOSED) connect();
    }
  };
  const onOffline = () => {
    if (!disposed) get.set(sseStateAtom, "offline");
  };

  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);

  get.addFinalizer(() => {
    disposed = true;
    es?.close();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
  });
}).pipe(Atom.keepAlive);

export const gpsWatcherAtom = Atom.readable<void>((get) => {
  const enabled = get(gpsEnabledAtom);
  if (!enabled) {
    get.set(gpsPointAtom, null);
    get.set(gpsErrorAtom, null);
    return;
  }
  if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
    get.set(gpsErrorAtom, "Geolocation unavailable");
    return;
  }
  const watchId = navigator.geolocation.watchPosition(
    (pos) => {
      get.set(gpsErrorAtom, null);
      get.set(gpsPointAtom, {
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracyMeters: Math.round(pos.coords.accuracy),
        speedMps: pos.coords.speed,
      });
    },
    (err) => {
      get.set(gpsErrorAtom, err.message || "GPS permission denied");
    },
    {
      enableHighAccuracy: true,
      maximumAge: 4000,
      timeout: 12_000,
    },
  );
  get.addFinalizer(() => navigator.geolocation.clearWatch(watchId));
}).pipe(Atom.keepAlive);

export type _AppLayerType = typeof AppLayer | Layer.Layer<never>;
