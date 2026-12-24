import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import {
  ForkRequestSchema,
  RoutePlanRequestSchema,
  ScheduleSolveRequestSchema,
} from "@commute/shared";
import { Effect, Layer, Result, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppConfig } from "./config.js";
import { TelemetryDb } from "./db/telemetry.js";
import { BkkFeed } from "./feeds/bkk.js";
import { CorridorState, selectRelevantBubiDocks } from "./feeds/corridor-state.js";
import { GeocodeService } from "./feeds/geocode.js";
import { LocalTimetable } from "./raptor/timetable.js";
import { CorridorRouter } from "./router/service.js";

const textEncoder = new TextEncoder();

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

function serveStaticFile(staticDir: string, reqPath: string): HttpServerResponse.HttpServerResponse {
  const cleanRel = reqPath.replace(/^\/+/, "");
  const resolvedRoot = resolve(staticDir);
  let targetPath = cleanRel ? resolve(resolvedRoot, cleanRel) : resolve(resolvedRoot, "index.html");

  if (targetPath !== resolvedRoot && !targetPath.startsWith(resolvedRoot + sep)) {
    return HttpServerResponse.text("Forbidden", { status: 403 });
  }

  if (!existsSync(targetPath) || statSync(targetPath).isDirectory()) {
    if (cleanRel.startsWith("assets/")) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    targetPath = resolve(resolvedRoot, "index.html");
  }

  if (!existsSync(targetPath)) {
    return HttpServerResponse.text("Frontend bundle not built yet.", { status: 404 });
  }

  const ext = extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const cacheControl =
    cleanRel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
  const bytes = new Uint8Array(readFileSync(targetPath));

  return HttpServerResponse.uint8Array(bytes, {
    contentType,
    headers: { "cache-control": cacheControl },
  });
}

export const ApiRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/api/health",
    Effect.gen(function* () {
      const state = yield* CorridorState;
      const lt = yield* LocalTimetable;
      const [snap, ltStatus] = yield* Effect.all([state.getSnapshot(), lt.getStatus()]);
      return HttpServerResponse.jsonUnsafe({
        ok: true,
        updatedAtMs: snap.updatedAtMs,
        vehicles: snap.vehicles.length,
        bubiStations: snap.bubiStations.length,
        raptorReady: ltStatus.ready,
        raptorStops: ltStatus.stopsCount,
        raptorTrips: ltStatus.tripsCount,
        raptorRtPatched: ltStatus.rtPatchedTrips,
      });
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/raptor/status",
    Effect.gen(function* () {
      const lt = yield* LocalTimetable;
      const status = yield* lt.getStatus();
      return HttpServerResponse.jsonUnsafe(status, {
        headers: { "cache-control": "no-store" },
      });
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/config",
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const bkk = yield* BkkFeed;
      return HttpServerResponse.jsonUnsafe({
        defaultOrigin: config.defaultOrigin,
        defaultDestination: config.defaultDestination,
        savedPresets: config.savedPresets,
        bkkRealtimeEnabled: bkk.isEnabled,
      });
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/geocode",
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const geocoder = yield* GeocodeService;
      const url = new URL(req.url, "http://localhost");
      const q = (url.searchParams.get("q") ?? "").trim();
      const results = yield* geocoder.search(q);
      return HttpServerResponse.jsonUnsafe(
        { query: q, results },
        { headers: { "cache-control": "public, max-age=300" } },
      );
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/status",
    Effect.gen(function* () {
      const state = yield* CorridorState;
      const status = yield* state.getStatus();
      return HttpServerResponse.jsonUnsafe(status, {
        headers: { "cache-control": "no-store" },
      });
    }),
  ),

  HttpRouter.add(
    "POST",
    "/api/plan",
    Effect.gen(function* () {
      const router = yield* CorridorRouter;
      const parsed = yield* HttpServerRequest.schemaBodyJson(RoutePlanRequestSchema).pipe(
        Effect.result,
      );
      if (Result.isFailure(parsed)) {
        return HttpServerResponse.jsonUnsafe(
          { error: "Invalid route plan request", detail: String(parsed.failure) },
          { status: 400 },
        );
      }
      const plan = yield* router.plan(parsed.success);
      return HttpServerResponse.jsonUnsafe(plan, {
        headers: { "cache-control": "no-store" },
      });
    }),
  ),

  HttpRouter.add(
    "POST",
    "/api/fork",
    Effect.gen(function* () {
      const router = yield* CorridorRouter;
      const parsed = yield* HttpServerRequest.schemaBodyJson(ForkRequestSchema).pipe(
        Effect.result,
      );
      if (Result.isFailure(parsed)) {
        return HttpServerResponse.jsonUnsafe(
          { error: "Invalid fork request", detail: String(parsed.failure) },
          { status: 400 },
        );
      }
      const forked = yield* router.fork(parsed.success);
      return HttpServerResponse.jsonUnsafe(forked, {
        headers: { "cache-control": "no-store" },
      });
    }),
  ),

  HttpRouter.add(
    "POST",
    "/api/solve",
    Effect.gen(function* () {
      const router = yield* CorridorRouter;
      const parsed = yield* HttpServerRequest.schemaBodyJson(ScheduleSolveRequestSchema).pipe(
        Effect.result,
      );
      if (Result.isFailure(parsed)) {
        return HttpServerResponse.jsonUnsafe(
          { error: "Invalid schedule solve request", detail: String(parsed.failure) },
          { status: 400 },
        );
      }
      const solved = yield* router.solveSchedule(parsed.success);
      return HttpServerResponse.jsonUnsafe(solved, {
        headers: { "cache-control": "no-store" },
      });
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/vehicles",
    Effect.gen(function* () {
      const state = yield* CorridorState;
      const snap = yield* state.getSnapshot();
      return HttpServerResponse.jsonUnsafe(
        {
          updatedAtMs: snap.updatedAtMs,
          count: snap.vehicles.length,
          vehicles: snap.vehicles,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/telemetry/delays",
    Effect.gen(function* () {
      const telemetry = yield* TelemetryDb;
      const stats = yield* telemetry.getTopDelayStats(30);
      const totalSamples = yield* telemetry.getTotalSampleCount();
      return HttpServerResponse.jsonUnsafe(
        { totalSamples, stats },
        { headers: { "cache-control": "no-store" } },
      );
    }),
  ),

  HttpRouter.add(
    "GET",
    "/api/stream",
    Effect.gen(function* () {
      const state = yield* CorridorState;
      const snap = yield* state.getSnapshot();
      const docks = selectRelevantBubiDocks(
        snap.bubiStations,
        snap.activeOrigin,
        snap.activeDestination,
      );
      const initialEvent = {
        type: "snapshot" as const,
        updatedAtMs: snap.updatedAtMs,
        activeTripCount: snap.bkkOverlay.length,
        vehicleCount: snap.vehicles.length,
        anomalyCount: snap.anomalies.length,
        bubiOriginBikes: docks[0]?.bikesAvailable ?? null,
        bubiHubDocks: docks[1]?.docksAvailable ?? null,
      };

      const initialChunk = Stream.make(
        textEncoder.encode(`event: corridor\ndata: ${JSON.stringify(initialEvent)}\n\n`),
      );

      const liveChunks = state
        .subscribeEvents()
        .pipe(
          Stream.map((ev) =>
            textEncoder.encode(`event: corridor\ndata: ${JSON.stringify(ev)}\n\n`),
          ),
        );

      return HttpServerResponse.stream(Stream.concat(initialChunk, liveChunks), {
        contentType: "text/event-stream; charset=utf-8",
        headers: {
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    }),
  ),

  HttpRouter.add(
    "GET",
    "/",
    Effect.gen(function* () {
      const config = yield* AppConfig;
      if (!config.staticDir) {
        return HttpServerResponse.text(
          "Transit Runner API online. Start Vite dev server or build @commute/web.",
        );
      }
      return serveStaticFile(config.staticDir, "/index.html");
    }),
  ),

  HttpRouter.add(
    "GET",
    "/*",
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const req = yield* HttpServerRequest.HttpServerRequest;
      const pathname = req.url.split("?")[0] ?? "/";
      if (pathname.startsWith("/api/")) {
        return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
      }
      if (!config.staticDir) {
        return HttpServerResponse.text("Not found", { status: 404 });
      }
      return serveStaticFile(config.staticDir, pathname);
    }),
  ),
);
