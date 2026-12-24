import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { AppConfig, AppConfigLive } from "./config.js";
import { TelemetryDbLive } from "./db/telemetry.js";
import { BkkFeedLive } from "./feeds/bkk.js";
import { BubiFeedLive } from "./feeds/bubi.js";
import { CorridorStateLive } from "./feeds/corridor-state.js";
import { EmmaFeedLive } from "./feeds/emma.js";
import { GeocodeServiceLive } from "./feeds/geocode.js";
import { MavFeedLive } from "./feeds/mav.js";
import { WeatherFeedLive } from "./feeds/weather.js";
import { ApiRoutes } from "./http.js";
import { RegionalHydratorLive } from "./raptor/regional-hydrator.js";
import { RustRaptorLive } from "./raptor/rust-bridge.js";
import { LocalTimetableLive } from "./raptor/timetable.js";
import { CorridorRouterLive } from "./router/service.js";

const FeedsLayer = Layer.mergeAll(
  EmmaFeedLive,
  BkkFeedLive,
  BubiFeedLive,
  MavFeedLive,
  WeatherFeedLive,
  RegionalHydratorLive,
);

const GeocodeLayer = GeocodeServiceLive.pipe(Layer.provide(EmmaFeedLive));

const TimetableLayer = LocalTimetableLive.pipe(Layer.provideMerge(RustRaptorLive));

const BaseStateLayer = CorridorStateLive.pipe(
  Layer.provideMerge(TimetableLayer),
  Layer.provideMerge(TelemetryDbLive),
  Layer.provideMerge(GeocodeLayer),
  Layer.provideMerge(FeedsLayer),
);

const CoreServicesLayer = CorridorRouterLive.pipe(Layer.provideMerge(BaseStateLayer));

const HttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* AppConfig;
    yield* Effect.logInfo(
      `Starting Transit Runner (Bun + Rust McRAPTOR) on http://${config.host}:${config.port} (BKK key: ${config.bkkApiKey ? "enabled" : "disabled"}, default: ${config.defaultOrigin.shortName} -> ${config.defaultDestination.shortName})`,
    );
    return BunHttpServer.layer({
      hostname: config.host,
      port: config.port,
    });
  }),
);

const ServerLive = HttpRouter.serve(ApiRoutes).pipe(
  Layer.provide(CoreServicesLayer),
  Layer.provide(HttpServerLive),
  Layer.provide(AppConfigLive),
);

BunRuntime.runMain(Layer.launch(ServerLive));
