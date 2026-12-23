import {
  CorridorStreamEventSchema,
  DEFAULT_DEST_PLACE,
  DEFAULT_ORIGIN_PLACE,
  DEFAULT_USER_PROFILE,
  PUBLIC_LANDMARK_PRESETS,
  PlaceSchema,
  type CorridorItinerary,
  type CorridorStatusResponse,
  type CorridorStreamEvent,
  type GeoPoint,
  type PaceAssessment,
  type Place,
  type RoutePlanResponse,
  type UserProfile,
  evaluatePace,
  formatBudapestYmd,
} from "@commute/shared";
import { Effect, Layer, Result, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { AppLayer, CommuteApi, OfflineCache, type TelemetryResponse } from "./services.js";

export type RouteFilter = "best" | "fastest" | "bubi" | "no-res" | "least-walk" | "coach";
export type ActiveTab = "routes" | "radar";
export type QueryMode = "live" | "depart" | "arrive";
export type SseConnectionState = "connecting" | "live" | "reconnecting" | "offline";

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
// Core Place & Control Atoms (Effect 4 Reactivity)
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
export const activeFilterAtom = Atom.make<RouteFilter>("best").pipe(Atom.keepAlive);
export const activeTabAtom = Atom.make<ActiveTab>("routes").pipe(Atom.keepAlive);
export const selectedRouteIdAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const expandedRouteIdAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const profileOpenAtom = Atom.make<boolean>(false).pipe(Atom.keepAlive);
export const placePickerSlotAtom = Atom.make<"origin" | "destination" | null>(null).pipe(
  Atom.keepAlive,
);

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

// Local 1-second clock atom (purely offline-capable, drives live Run-O-Meter!)
export const nowMsAtom = Atom.readable<number>((get) => {
  const interval = setInterval(() => {
    get.setSelf(Date.now());
  }, 1000);
  get.addFinalizer(() => clearInterval(interval));
  return Date.now();
}).pipe(Atom.keepAlive);

// Hydrate server-configured default places on first visit (when user has no local override)
export const serverConfigBootstrapAtom = appRuntime
  .atom((get) =>
    Effect.gen(function* () {
      const api = yield* CommuteApi;
      const res = yield* api.getConfig().pipe(Effect.result);
      if (Result.isFailure(res)) return null;
      const cfg = res.success;
      get.set(publicPresetsAtom, cfg.savedPresets);
      if (!hasLocalPlaceOverride) {
        get.set(_originState, cfg.defaultOrigin);
        get.set(_destState, cfg.defaultDestination);
      }
      return cfg;
    }),
  )
  .pipe(Atom.keepAlive);

// ============================================================================
// Effect-Backed Server Data Atoms (with Offline Stale-While-Revalidate Cache!)
// ============================================================================
export const lastGoodPlanAtom = Atom.make<RoutePlanResponse | null>(null).pipe(Atom.keepAlive);

function makePairKey(origin: Place, destination: Place): string {
  return `${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}->${destination.lat.toFixed(3)},${destination.lon.toFixed(3)}`;
}

export const planResultAtom = appRuntime
  .atom((get) => {
    const origin = get(originAtom);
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
    const pairKey = makePairKey(origin, destination);

    return Effect.gen(function* () {
      const api = yield* CommuteApi;
      const cache = yield* OfflineCache;
      const res = yield* api
        .plan({
          origin,
          destination,
          mode,
          targetTimeIso,
          gps,
          profile,
        })
        .pipe(Effect.result);

      if (Result.isSuccess(res)) {
        if (mode === "live") {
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

// ============================================================================
// Derived Pure Client-Side Pace & Ranking Atoms (runs at 1Hz offline!)
// ============================================================================
export interface EvaluatedRoute {
  readonly itinerary: CorridorItinerary;
  readonly pace: PaceAssessment;
}

export const currentPlanAtom = Atom.readable<{
  readonly plan: RoutePlanResponse | null;
  readonly isLoading: boolean;
  readonly fromCache: boolean;
  readonly error: string | null;
}>((get) => {
  const res = get(planResultAtom);
  const prevGood = get(lastGoodPlanAtom);
  const origin = get(originAtom);
  const destination = get(destinationAtom);
  const pairKey = makePairKey(origin, destination);

  if (AsyncResult.isSuccess(res)) {
    return {
      plan: res.value.data,
      isLoading: res.waiting,
      fromCache: res.value.fromCache,
      error: res.value.error,
    };
  }
  if (AsyncResult.isInitial(res)) {
    const fallback =
      prevGood && makePairKey(prevGood.origin, prevGood.destination) === pairKey ? prevGood : null;
    return { plan: fallback, isLoading: true, fromCache: Boolean(fallback), error: null };
  }
  return {
    plan:
      prevGood && makePairKey(prevGood.origin, prevGood.destination) === pairKey ? prevGood : null,
    isLoading: res.waiting,
    fromCache: true,
    error: "Connection error",
  };
});

export const evaluatedRoutesAtom = Atom.readable<ReadonlyArray<EvaluatedRoute>>((get) => {
  const { plan } = get(currentPlanAtom);
  if (!plan) return [];
  const mode = get(queryModeAtom);
  const isLive = mode === "live";
  const nowMs = isLive ? get(nowMsAtom) : plan.generatedAtMs;
  const gps = get(gpsEnabledAtom) ? get(gpsPointAtom) : null;
  const profile = get(profileAtom);

  return plan.itineraries.map((itinerary) => ({
    itinerary,
    pace: evaluatePace(itinerary, nowMs, isLive, gps, profile),
  }));
});

export const filteredRoutesAtom = Atom.readable<ReadonlyArray<EvaluatedRoute>>((get) => {
  const routes = get(evaluatedRoutesAtom);
  const filter = get(activeFilterAtom);
  const isLive = get(queryModeAtom) === "live";

  let list = [...routes];
  switch (filter) {
    case "fastest":
      list.sort((a, b) => a.itinerary.endTimeMs - b.itinerary.endTimeMs);
      break;
    case "bubi":
      list = list.filter((r) => r.itinerary.tags.includes("BUBI_EXPRESS"));
      break;
    case "no-res":
      list = list.filter((r) => !r.itinerary.reservationRequired);
      break;
    case "least-walk":
      list.sort((a, b) => a.itinerary.totalWalkMeters - b.itinerary.totalWalkMeters);
      break;
    case "coach":
      list = list.filter((r) => r.itinerary.tags.includes("DIRECT_COACH"));
      break;
    case "best":
    default:
      if (isLive) {
        list.sort((a, b) => {
          const aMiss = a.pace.urgency === "missed" ? 1 : 0;
          const bMiss = b.pace.urgency === "missed" ? 1 : 0;
          return aMiss - bMiss || a.itinerary.score - b.itinerary.score;
        });
      }
      break;
  }
  return list;
});

export const heroRouteAtom = Atom.readable<EvaluatedRoute | null>((get) => {
  const routes = get(evaluatedRoutesAtom);
  if (routes.length === 0) return null;
  const selectedId = get(selectedRouteIdAtom);
  if (selectedId) {
    const found = routes.find((r) => r.itinerary.id === selectedId);
    if (found) return found;
  }
  const catchable = routes.find((r) => r.pace.urgency !== "missed");
  return catchable ?? routes[0] ?? null;
});

// ============================================================================
// Scoped Side-Effect Mountable Atoms (SSE live stream + GPS watcher)
// ============================================================================
export const sseSubscriptionAtom = Atom.readable<void>((get) => {
  if (typeof window === "undefined" || typeof EventSource === "undefined") return;
  let es: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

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
