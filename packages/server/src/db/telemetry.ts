import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DelayStat, VehicleAnomaly } from "@commute/shared";
import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../config.js";

export interface DelaySampleInput {
  readonly tripId: string;
  readonly stopId: string;
  readonly serviceDay: string;
  readonly line: string;
  readonly agency: string;
  readonly mode: string;
  readonly hourBucket: number;
  readonly scheduledDepMs: number;
  readonly realtimeDepMs: number;
  readonly delaySec: number;
  readonly observedAtMs: number;
}

export interface LineReliability {
  readonly sampleCount: number;
  readonly avgDelaySec: number;
  readonly p90DelaySec: number;
  readonly onTimeRate: number;
}

export interface TelemetryDbShape {
  readonly recordDelaySamples: (samples: ReadonlyArray<DelaySampleInput>) => Effect.Effect<void>;
  readonly getLineReliability: (
    line: string,
    stopId: string | null,
  ) => Effect.Effect<LineReliability | null>;
  readonly getTopDelayStats: (limit?: number) => Effect.Effect<ReadonlyArray<DelayStat>>;
  readonly getTotalSampleCount: () => Effect.Effect<number>;
  readonly recordAnomaly: (anomaly: VehicleAnomaly) => Effect.Effect<void>;
}

export class TelemetryDb extends Context.Service<TelemetryDb, TelemetryDbShape>()(
  "@transit/server/TelemetryDb",
) {}

export const TelemetryDbLive: Layer.Layer<TelemetryDb, never, AppConfig> = Layer.effect(
  TelemetryDb,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    mkdirSync(config.dataDir, { recursive: true });
    const dbPath = resolve(config.dataDir, "telemetry.db");
    const db = new DatabaseSync(dbPath);

    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS delay_observations (
        trip_id TEXT NOT NULL,
        stop_id TEXT NOT NULL,
        service_day TEXT NOT NULL,
        line TEXT NOT NULL,
        agency TEXT NOT NULL,
        mode TEXT NOT NULL,
        hour_bucket INTEGER NOT NULL,
        scheduled_dep_ms INTEGER NOT NULL,
        realtime_dep_ms INTEGER NOT NULL,
        delay_sec INTEGER NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (trip_id, stop_id, service_day)
      );

      CREATE INDEX IF NOT EXISTS idx_obs_line_stop
        ON delay_observations (line, stop_id);

      CREATE INDEX IF NOT EXISTS idx_obs_time
        ON delay_observations (observed_at_ms);

      CREATE TABLE IF NOT EXISTS vehicle_anomalies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vehicle_id TEXT NOT NULL,
        line TEXT NOT NULL,
        agency TEXT NOT NULL,
        mode TEXT NOT NULL,
        headsign TEXT,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        stalled_seconds INTEGER NOT NULL,
        detected_at_ms INTEGER NOT NULL
      );
    `);

    const upsertDelay = db.prepare(`
      INSERT INTO delay_observations (
        trip_id, stop_id, service_day, line, agency, mode,
        hour_bucket, scheduled_dep_ms, realtime_dep_ms, delay_sec, observed_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(trip_id, stop_id, service_day) DO UPDATE SET
        realtime_dep_ms = excluded.realtime_dep_ms,
        delay_sec = excluded.delay_sec,
        observed_at_ms = excluded.observed_at_ms
    `);

    const selectLineStopDelays = db.prepare(`
      SELECT delay_sec FROM delay_observations
      WHERE line = ? AND stop_id = ?
      ORDER BY observed_at_ms DESC
      LIMIT 250
    `);

    const selectLineAllDelays = db.prepare(`
      SELECT delay_sec FROM delay_observations
      WHERE line = ?
      ORDER BY observed_at_ms DESC
      LIMIT 250
    `);

    const selectTopStats = db.prepare(`
      SELECT line, agency, stop_id, COUNT(*) as cnt, AVG(delay_sec) as avg_delay
      FROM delay_observations
      GROUP BY line, agency, stop_id
      HAVING cnt >= 1
      ORDER BY cnt DESC, avg_delay DESC
      LIMIT ?
    `);

    const selectCount = db.prepare(`SELECT COUNT(*) as cnt FROM delay_observations`);

    const insertAnomaly = db.prepare(`
      INSERT INTO vehicle_anomalies (
        vehicle_id, line, agency, mode, headsign, lat, lon, stalled_seconds, detected_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const computeStatsFromDelays = (delays: number[]): LineReliability | null => {
      if (delays.length === 0) return null;
      const sorted = [...delays].sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      const avgDelaySec = Math.round(sum / sorted.length);
      const p90Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9));
      const p90DelaySec = sorted[p90Idx] ?? avgDelaySec;
      const onTimeCount = sorted.filter((d) => d <= 120).length;
      return {
        sampleCount: sorted.length,
        avgDelaySec,
        p90DelaySec,
        onTimeRate: onTimeCount / sorted.length,
      };
    };

    return {
      recordDelaySamples: (samples) =>
        Effect.sync(() => {
          if (samples.length === 0) return;
          db.exec("BEGIN");
          try {
            for (const s of samples) {
              upsertDelay.run(
                s.tripId,
                s.stopId,
                s.serviceDay,
                s.line,
                s.agency,
                s.mode,
                s.hourBucket,
                s.scheduledDepMs,
                s.realtimeDepMs,
                s.delaySec,
                s.observedAtMs,
              );
            }
            db.exec("COMMIT");
          } catch (err) {
            db.exec("ROLLBACK");
            throw err;
          }
        }),

      getLineReliability: (line, stopId) =>
        Effect.sync(() => {
          if (stopId) {
            const rows = selectLineStopDelays.all(line, stopId) as Array<{ delay_sec: number }>;
            if (rows.length >= 5) {
              return computeStatsFromDelays(rows.map((r) => Number(r.delay_sec)));
            }
          }
          const fallback = selectLineAllDelays.all(line) as Array<{ delay_sec: number }>;
          if (fallback.length >= 3) {
            return computeStatsFromDelays(fallback.map((r) => Number(r.delay_sec)));
          }
          return null;
        }),

      getTopDelayStats: (limit = 25) =>
        Effect.sync(() => {
          const groups = selectTopStats.all(limit) as Array<{
            line: string;
            agency: string;
            stop_id: string;
            cnt: number;
            avg_delay: number;
          }>;
          const result: DelayStat[] = [];
          for (const g of groups) {
            const rows = selectLineStopDelays.all(g.line, g.stop_id) as Array<{
              delay_sec: number;
            }>;
            const stats = computeStatsFromDelays(rows.map((r) => Number(r.delay_sec)));
            if (!stats) continue;
            result.push({
              line: g.line,
              agency: g.agency,
              stopId: g.stop_id,
              sampleCount: stats.sampleCount,
              avgDelaySec: stats.avgDelaySec,
              p90DelaySec: stats.p90DelaySec,
              onTimeRate: stats.onTimeRate,
            });
          }
          return result;
        }),

      getTotalSampleCount: () =>
        Effect.sync(() => {
          const row = selectCount.get() as { cnt?: number } | undefined;
          return Number(row?.cnt ?? 0);
        }),

      recordAnomaly: (anomaly) =>
        Effect.sync(() => {
          insertAnomaly.run(
            anomaly.vehicleId,
            anomaly.line,
            anomaly.agency,
            anomaly.mode,
            anomaly.headsign,
            anomaly.lat,
            anomaly.lon,
            anomaly.stalledSeconds,
            anomaly.detectedAtMs,
          );
        }),
    };
  }),
);
