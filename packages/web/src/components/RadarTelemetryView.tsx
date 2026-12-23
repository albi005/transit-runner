import type { CorridorStatusResponse } from "@commute/shared";
import {
  Activity,
  AlertTriangle,
  Bike,
  CheckCircle2,
  Database,
  Radio,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import type { TelemetryResponse } from "../effect/services.js";

interface RadarTelemetryViewProps {
  readonly status: CorridorStatusResponse | null;
  readonly telemetry: TelemetryResponse | null;
}

export function RadarTelemetryView({ status, telemetry }: RadarTelemetryViewProps) {
  if (!status) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        Loading corridor telemetry…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Active Trips</div>
          <div className="mt-1 text-2xl font-black text-white tabular-nums">
            {status.activeTripCount}
          </div>
          <div className="text-[11px] text-emerald-400">In-memory corridor graph</div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Live Vehicles</div>
          <div className="mt-1 text-2xl font-black text-cyan-300 tabular-nums">
            {status.vehicleCount}
          </div>
          <div className="text-[11px] text-slate-400">BKK + EMMA radar</div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">SQLite Samples</div>
          <div className="mt-1 text-2xl font-black text-indigo-300 tabular-nums">
            {status.telemetrySamples}
          </div>
          <div className="text-[11px] text-slate-400">Empirical delay history</div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Anomalies</div>
          <div
            className={`mt-1 text-2xl font-black tabular-nums ${
              status.anomalies.length > 0 ? "text-rose-400" : "text-emerald-300"
            }`}
          >
            {status.anomalies.length}
          </div>
          <div className="text-[11px] text-slate-400">Stalled vehicle alerts</div>
        </div>
      </div>

      {/* MOL Bubi Live Corridor Docks */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/75 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bike className="w-4 h-4 text-lime-400" />
            <h3 className="text-sm font-bold text-white">MOL Bubi Live Corridor Docks</h3>
          </div>
          <span className="text-[11px] text-slate-400">GBFS v2.3 · 20s refresh</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {status.bubiDocks.map((dock) => {
            const total = Math.max(1, dock.bikesAvailable + dock.docksAvailable);
            const bikePct = Math.round((dock.bikesAvailable / total) * 100);
            return (
              <div
                key={dock.stationId}
                className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-100 truncate">{dock.name}</div>
                    <div className="text-[11px] text-slate-400">
                      {dock.areaLabel} · {dock.walkMeters}m walk
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 text-xs font-mono font-bold tabular-nums">
                    <span
                      className={`rounded px-1.5 py-0.5 ${
                        dock.bikesAvailable > 0
                          ? "bg-lime-500/20 text-lime-300"
                          : "bg-rose-500/20 text-rose-300"
                      }`}
                    >
                      {dock.bikesAvailable} bikes
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 ${
                        dock.docksAvailable > 0
                          ? "bg-sky-500/20 text-sky-300"
                          : "bg-amber-500/20 text-amber-300"
                      }`}
                    >
                      {dock.docksAvailable} docks
                    </span>
                  </div>
                </div>
                <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-lime-400 transition-all"
                    style={{ width: `${bikePct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Stalled Vehicle Anomalies */}
      {status.anomalies.length > 0 && (
        <section className="rounded-2xl border border-rose-500/35 bg-rose-950/20 p-4 space-y-2.5">
          <div className="flex items-center gap-2 text-rose-300">
            <Radio className="w-4 h-4 animate-pulse" />
            <h3 className="text-sm font-bold">Live Stalled Vehicle Anomalies</h3>
          </div>
          <div className="space-y-2">
            {status.anomalies.map((a) => (
              <div
                key={a.vehicleId}
                className="flex items-center justify-between gap-2 rounded-xl bg-slate-950/70 border border-rose-500/20 px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-bold text-white">{a.line}</span>
                  <span className="text-slate-400 ml-2">
                    ({a.mode} · {a.agency})
                  </span>
                  {a.headsign && <span className="text-slate-400 ml-1">→ {a.headsign}</span>}
                </div>
                <span className="font-mono font-bold text-rose-300 shrink-0">
                  Stalled {Math.round(a.stalledSeconds / 60)}m
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Feed Health Matrix */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/75 p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-emerald-400" />
          <h3 className="text-sm font-bold text-white">Live Ingestion Feeds (Effect 4 Fibers)</h3>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {status.feeds.map((feed) => (
            <div
              key={feed.name}
              className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs"
            >
              <div className="flex items-center gap-2 min-w-0">
                {feed.status === "ok" ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : feed.status === "error" ? (
                  <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                )}
                <div className="min-w-0">
                  <div className="font-semibold text-slate-100 truncate">{feed.name}</div>
                  {feed.error && (
                    <div className="text-[10px] text-rose-300 truncate">{feed.error}</div>
                  )}
                </div>
              </div>
              <div className="text-right font-mono text-[11px] text-slate-400 shrink-0 tabular-nums">
                <div className="text-slate-200 font-semibold">{feed.itemCount} items</div>
                <div>{feed.latencyMs !== null ? `${feed.latencyMs}ms` : feed.status}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Empirical Delay Table from SQLite */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/75 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Database className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-bold text-white">Empirical Corridor Delay Telemetry</h3>
          </div>
          <span className="text-[11px] text-slate-400">SQLite WAL · live observations</span>
        </div>

        {telemetry && telemetry.stats.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-3">Line</th>
                  <th className="py-2 pr-3">Stop ID</th>
                  <th className="py-2 pr-3 text-right">Avg Delay</th>
                  <th className="py-2 pr-3 text-right">P90 Delay</th>
                  <th className="py-2 pr-3 text-right">On-Time</th>
                  <th className="py-2 text-right">Samples</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 tabular-nums">
                {telemetry.stats.slice(0, 15).map((s, i) => (
                  <tr key={`${s.line}-${s.stopId}-${i}`} className="text-slate-200">
                    <td className="py-2 pr-3 font-bold text-white">{s.line}</td>
                    <td className="py-2 pr-3 text-slate-400 font-mono text-[11px]">{s.stopId}</td>
                    <td
                      className={`py-2 pr-3 text-right font-mono font-semibold ${
                        s.avgDelaySec >= 180
                          ? "text-rose-400"
                          : s.avgDelaySec >= 60
                            ? "text-amber-300"
                            : "text-emerald-300"
                      }`}
                    >
                      {s.avgDelaySec >= 0 ? "+" : ""}
                      {s.avgDelaySec}s
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-slate-300">
                      {s.p90DelaySec >= 0 ? "+" : ""}
                      {s.p90DelaySec}s
                    </td>
                    <td className="py-2 pr-3 text-right font-mono">
                      {Math.round(s.onTimeRate * 100)}%
                    </td>
                    <td className="py-2 text-right font-mono text-slate-400">{s.sampleCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-slate-400">
            Collecting live real-time departures into SQLite… samples populate automatically every
            15–25s.
          </p>
        )}
      </section>

      {/* Active Corridor Alerts */}
      {status.alerts.length > 0 && (
        <section className="rounded-2xl border border-amber-500/30 bg-amber-950/15 p-4 space-y-2.5">
          <div className="flex items-center gap-2 text-amber-300">
            <ShieldAlert className="w-4 h-4" />
            <h3 className="text-sm font-bold">Active Corridor Alerts ({status.alerts.length})</h3>
          </div>
          <div className="space-y-2">
            {status.alerts.slice(0, 8).map((a) => (
              <div
                key={a.id}
                className="rounded-xl bg-slate-950/70 border border-slate-800 p-3 text-xs space-y-1"
              >
                <div className="flex items-center gap-2">
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold uppercase text-amber-300">
                    {a.source}
                  </span>
                  <span className="font-bold text-slate-100">{a.header}</span>
                </div>
                {a.description && <p className="text-slate-400 leading-relaxed">{a.description}</p>}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
