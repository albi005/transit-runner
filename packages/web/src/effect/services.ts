import {
  type AppPublicConfig,
  AppPublicConfigSchema,
  type CorridorStatusResponse,
  CorridorStatusResponseSchema,
  DEFAULT_USER_PROFILE,
  type DelayStat,
  DelayStatSchema,
  type ForkRequest,
  type GeocodeResponse,
  GeocodeResponseSchema,
  type RoutePlanRequest,
  type RoutePlanResponse,
  RoutePlanResponseSchema,
  type ScheduleSolveRequest,
  type ScheduleSolveResponse,
  ScheduleSolveResponseSchema,
  type UserProfile,
  UserProfileSchema,
  type VehicleMarker,
  VehicleMarkerSchema,
} from "@commute/shared";
import { Context, Data, Effect, Layer, Schema } from "effect";

export class ApiError extends Data.TaggedError("ApiError")<{
  readonly message: string;
  readonly status?: number;
  readonly cause?: unknown;
}> {}

export interface TelemetryResponse {
  readonly totalSamples: number;
  readonly stats: ReadonlyArray<DelayStat>;
}

const TelemetryResponseSchema = Schema.Struct({
  totalSamples: Schema.Number,
  stats: Schema.Array(DelayStatSchema),
});

export interface VehiclesResponse {
  readonly updatedAtMs: number;
  readonly count: number;
  readonly vehicles: ReadonlyArray<VehicleMarker>;
}

const VehiclesResponseSchema = Schema.Struct({
  updatedAtMs: Schema.Number,
  count: Schema.Number,
  vehicles: Schema.Array(VehicleMarkerSchema),
});

export interface CommuteApiShape {
  readonly getConfig: () => Effect.Effect<AppPublicConfig, ApiError>;
  readonly geocode: (query: string) => Effect.Effect<GeocodeResponse, ApiError>;
  readonly plan: (req: RoutePlanRequest) => Effect.Effect<RoutePlanResponse, ApiError>;
  readonly fork: (req: ForkRequest) => Effect.Effect<RoutePlanResponse, ApiError>;
  readonly solveSchedule: (req: ScheduleSolveRequest) => Effect.Effect<ScheduleSolveResponse, ApiError>;
  readonly getStatus: () => Effect.Effect<CorridorStatusResponse, ApiError>;
  readonly getTelemetry: () => Effect.Effect<TelemetryResponse, ApiError>;
  readonly getVehicles: () => Effect.Effect<VehiclesResponse, ApiError>;
}

export class CommuteApi extends Context.Service<CommuteApi, CommuteApiShape>()(
  "@transit/web/CommuteApi",
) {}

export interface OfflineCacheShape {
  readonly loadProfile: () => UserProfile;
  readonly saveProfile: (profile: UserProfile) => void;
  readonly loadLastPlan: (pairKey: string) => RoutePlanResponse | null;
  readonly saveLastPlan: (pairKey: string, plan: RoutePlanResponse) => void;
  readonly loadLastStatus: () => CorridorStatusResponse | null;
  readonly saveLastStatus: (status: CorridorStatusResponse) => void;
}

export class OfflineCache extends Context.Service<OfflineCache, OfflineCacheShape>()(
  "@transit/web/OfflineCache",
) {}

function fetchAndDecode<A>(
  url: string,
  schema: Schema.Codec<A, any, never, never>,
  init?: RequestInit,
): Effect.Effect<A, ApiError> {
  return Effect.gen(function* () {
    const raw = yield* Effect.tryPromise({
      try: async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 16_000);
        try {
          const res = await fetch(url, { ...init, signal: controller.signal });
          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new ApiError({
              message: text || `HTTP ${res.status}`,
              status: res.status,
            });
          }
          return (await res.json()) as unknown;
        } finally {
          clearTimeout(timer);
        }
      },
      catch: (cause) =>
        cause instanceof ApiError
          ? cause
          : new ApiError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
    });

    return yield* Schema.decodeUnknownEffect(schema)(raw).pipe(
      Effect.mapError(
        (err) =>
          new ApiError({
            message: `Schema decode failed: ${String(err)}`,
            cause: err,
          }),
      ),
    );
  });
}

export const CommuteApiLive: Layer.Layer<CommuteApi> = Layer.succeed(CommuteApi, {
  getConfig: () => fetchAndDecode("/api/config", AppPublicConfigSchema),
  geocode: (query) =>
    fetchAndDecode(`/api/geocode?q=${encodeURIComponent(query)}`, GeocodeResponseSchema),
  plan: (req) =>
    fetchAndDecode("/api/plan", RoutePlanResponseSchema, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    }),
  fork: (req) =>
    fetchAndDecode("/api/fork", RoutePlanResponseSchema, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    }),
  solveSchedule: (req) =>
    fetchAndDecode("/api/solve", ScheduleSolveResponseSchema, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    }),
  getStatus: () => fetchAndDecode("/api/status", CorridorStatusResponseSchema),
  getTelemetry: () => fetchAndDecode("/api/telemetry/delays", TelemetryResponseSchema),
  getVehicles: () => fetchAndDecode("/api/vehicles", VehiclesResponseSchema),
});

const PROFILE_KEY = "transit-runner:v2:profile";
const PLAN_PREFIX = "transit-runner:v3:plan:";
const STATUS_KEY = "transit-runner:v2:status";

export const OfflineCacheLive: Layer.Layer<OfflineCache> = Layer.succeed(OfflineCache, {
  loadProfile: () => {
    try {
      const raw = localStorage.getItem(PROFILE_KEY);
      if (!raw) return DEFAULT_USER_PROFILE;
      return Schema.decodeUnknownSync(UserProfileSchema)({
        ...DEFAULT_USER_PROFILE,
        ...JSON.parse(raw),
      });
    } catch {
      return DEFAULT_USER_PROFILE;
    }
  },
  saveProfile: (profile) => {
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
    } catch {
      // ignore
    }
  },
  loadLastPlan: (pairKey) => {
    try {
      const raw = localStorage.getItem(PLAN_PREFIX + pairKey);
      if (!raw) return null;
      return Schema.decodeUnknownSync(RoutePlanResponseSchema)(JSON.parse(raw));
    } catch {
      return null;
    }
  },
  saveLastPlan: (pairKey, plan) => {
    try {
      localStorage.setItem(PLAN_PREFIX + pairKey, JSON.stringify(plan));
    } catch {
      // ignore
    }
  },
  loadLastStatus: () => {
    try {
      const raw = localStorage.getItem(STATUS_KEY);
      if (!raw) return null;
      return Schema.decodeUnknownSync(CorridorStatusResponseSchema)(JSON.parse(raw));
    } catch {
      return null;
    }
  },
  saveLastStatus: (status) => {
    try {
      localStorage.setItem(STATUS_KEY, JSON.stringify(status));
    } catch {
      // ignore
    }
  },
});

export const AppLayer = Layer.mergeAll(CommuteApiLive, OfflineCacheLive);
