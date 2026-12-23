import {
  formatBudapestTime,
  formatCountdown,
  formatDuration,
  formatMeters,
  formatPace,
  isTransitLeg,
} from "@commute/shared";
import {
  AlertTriangle,
  Bike,
  CloudRain,
  Compass,
  Flame,
  Navigation,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Train,
  Zap,
} from "lucide-react";
import type { EvaluatedRoute } from "../effect/atoms.js";
import type { PaceUrgency } from "@commute/shared";

interface HeroPaceCardProps {
  readonly route: EvaluatedRoute;
  readonly isLive: boolean;
  readonly isLocked: boolean;
  readonly onUnlock: () => void;
  readonly onInspect: () => void;
}

const URGENCY_STYLES: Record<
  PaceUrgency,
  { border: string; glow: string; badge: string; bar: string; text: string }
> = {
  chill: {
    border: "border-emerald-500/40",
    glow: "from-emerald-500/15 via-slate-900/90 to-slate-950",
    badge: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
    bar: "bg-emerald-400",
    text: "text-emerald-300",
  },
  walk: {
    border: "border-sky-500/40",
    glow: "from-sky-500/15 via-slate-900/90 to-slate-950",
    badge: "bg-sky-500/20 text-sky-300 border-sky-500/40",
    bar: "bg-sky-400",
    text: "text-sky-300",
  },
  brisk: {
    border: "border-amber-400/50",
    glow: "from-amber-500/18 via-slate-900/90 to-slate-950",
    badge: "bg-amber-500/20 text-amber-300 border-amber-500/40",
    bar: "bg-amber-400",
    text: "text-amber-300",
  },
  run: {
    border: "border-orange-500/60",
    glow: "from-orange-500/22 via-slate-900/90 to-slate-950",
    badge: "bg-orange-500/20 text-orange-300 border-orange-500/50",
    bar: "bg-orange-400",
    text: "text-orange-300",
  },
  sprint: {
    border: "border-rose-500/70",
    glow: "from-rose-500/25 via-slate-900/90 to-slate-950",
    badge: "bg-rose-500/20 text-rose-300 border-rose-500/50",
    bar: "bg-rose-500",
    text: "text-rose-300",
  },
  missed: {
    border: "border-slate-700/80",
    glow: "from-slate-800/50 via-slate-900/90 to-slate-950",
    badge: "bg-slate-800 text-slate-400 border-slate-700",
    bar: "bg-slate-500",
    text: "text-slate-400",
  },
  planned: {
    border: "border-indigo-500/40",
    glow: "from-indigo-500/15 via-slate-900/90 to-slate-950",
    badge: "bg-indigo-500/20 text-indigo-300 border-indigo-500/40",
    bar: "bg-indigo-400",
    text: "text-indigo-300",
  },
};

export function HeroPaceCard({
  route,
  isLive,
  isLocked,
  onUnlock,
  onInspect,
}: HeroPaceCardProps) {
  const { itinerary, pace } = route;
  const theme = URGENCY_STYLES[pace.urgency];

  // Speed bar fill: map 3 km/h .. 14 km/h (or 10..26 km/h for Bubi)
  const gaugePct = pace.isBubiFirst
    ? Math.min(100, Math.max(8, ((pace.requiredKmh - 10) / 16) * 100))
    : Math.min(100, Math.max(6, ((pace.requiredKmh - 2.5) / 12) * 100));

  const firstTransit = itinerary.legs.find(isTransitLeg);
  const liveVeh = firstTransit?.liveVehicle ?? itinerary.legs.find((l) => l.liveVehicle)?.liveVehicle;
  const primaryBailout = itinerary.bailouts[0] ?? null;
  const relPct = Math.round(itinerary.overallReliability * 100);

  return (
    <section
      className={`relative overflow-hidden rounded-2xl border ${theme.border} bg-gradient-to-br ${theme.glow} p-4 sm:p-5 shadow-2xl shadow-black/50`}
    >
      {/* Top Status Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider ${theme.badge}`}
          >
            {pace.isBubiFirst ? (
              <Bike className="w-3.5 h-3.5" />
            ) : pace.urgency === "run" || pace.urgency === "sprint" ? (
              <Flame className="w-3.5 h-3.5" />
            ) : (
              <Zap className="w-3.5 h-3.5" />
            )}
            {isLive ? "Run-O-Meter Live" : "Planned Route"}
          </span>

          {itinerary.runUnlockSavingsMin !== null && (
            <span className="inline-flex items-center gap-1 rounded-full bg-orange-500/20 border border-orange-500/40 px-2.5 py-0.5 text-[11px] font-bold text-orange-200">
              <Sparkles className="w-3 h-3" />
              Run saves {itinerary.runUnlockSavingsMin}m
            </span>
          )}

          {pace.usedGps && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
              <Navigation className="w-3 h-3" />
              GPS
            </span>
          )}

          {isLocked && (
            <button
              type="button"
              onClick={onUnlock}
              className="rounded-full bg-slate-800/90 hover:bg-slate-700 border border-slate-600 px-2 py-0.5 text-[11px] font-medium text-slate-300 transition"
            >
              Pinned · Reset
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-300 tabular-nums">
          <span className="font-semibold text-white">
            {formatBudapestTime(itinerary.startTimeMs)} → {formatBudapestTime(itinerary.endTimeMs)}
          </span>
          <span className="text-slate-500">·</span>
          <span>{formatDuration(itinerary.durationSec)}</span>
        </div>
      </div>

      {/* Main Verdict + Giant Countdown */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className={`text-2xl sm:text-3xl font-black tracking-tight ${theme.text}`}>
            {pace.headline}
          </h2>
          <p className="mt-1 text-sm text-slate-300 leading-snug">{pace.subtext}</p>
        </div>

        {isLive && pace.timeUntilDepartureSec > 0 && (
          <div className="flex sm:flex-col items-baseline sm:items-end justify-between sm:justify-end gap-2 shrink-0">
            <div className="text-4xl sm:text-5xl font-black tracking-tight text-white tabular-nums leading-none">
              {formatCountdown(pace.timeUntilDepartureSec)}
            </div>
            <div className="flex items-center gap-1.5 text-xs text-slate-400">
              {pace.targetPlatform && (
                <span className="rounded bg-slate-800 border border-slate-700 px-1.5 py-0.5 font-bold text-amber-300">
                  Track {pace.targetPlatform}
                </span>
              )}
              {pace.paceMinPerKm && !pace.isBubiFirst && pace.requiredKmh >= 4.5 && (
                <span className="font-mono text-slate-300">{formatPace(pace.paceMinPerKm)}</span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Visual Speed Gauge (only for scheduled departures) */}
      {isLive && pace.urgency !== "missed" && pace.timeUntilDepartureSec > 0 && (
        <div className="mt-4">
          <div className="flex justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
            {pace.isBubiFirst ? (
              <>
                <span>Cruise 12</span>
                <span>Brisk 17</span>
                <span>Fast 21</span>
                <span>Max 25+ km/h</span>
              </>
            ) : (
              <>
                <span>Chill</span>
                <span>Walk 5</span>
                <span>Jog 8.5</span>
                <span>Sprint 13+ km/h</span>
              </>
            )}
          </div>
          <div className="h-2 w-full rounded-full bg-slate-800/90 overflow-hidden p-0.5">
            <div
              className={`h-full rounded-full ${theme.bar} transition-all duration-500`}
              style={{ width: `${gaugePct}%` }}
            />
          </div>
        </div>
      )}

      {/* Compact Leg Ribbon */}
      <div className="mt-4 flex flex-wrap items-center gap-1.5">
        {itinerary.legs
          .filter((l) => l.mode !== "WALK" && l.mode !== "RUN")
          .map((leg, idx) => (
            <div key={`${leg.displayLine}-${idx}`} className="flex items-center gap-1.5">
              {idx > 0 && <span className="text-slate-600 text-xs">→</span>}
              <span
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-extrabold shadow-sm"
                style={{ backgroundColor: leg.badgeBg, color: leg.badgeFg }}
              >
                {leg.mode === "BIKE_SHARE" && <Bike className="w-3 h-3" />}
                {leg.mode === "RAIL" && <Train className="w-3 h-3" />}
                {leg.displayLine}
                {leg.fromPlatform && (
                  <span className="opacity-80 font-mono text-[10px]">P{leg.fromPlatform}</span>
                )}
              </span>
              {leg.realTime && leg.departureDelaySec >= 60 && (
                <span className="text-[11px] font-bold text-amber-400 tabular-nums">
                  +{Math.round(leg.departureDelaySec / 60)}m
                </span>
              )}
            </div>
          ))}
        <span className="ml-auto text-xs text-slate-400 tabular-nums">
          {formatMeters(itinerary.totalWalkMeters)} walk
          {itinerary.totalBikeMeters > 0 ? ` · ${formatMeters(itinerary.totalBikeMeters)} bike` : ""}
        </span>
      </div>

      {/* Telemetry & Tactical Footer Pills */}
      <div className="mt-3 pt-3 border-t border-white/10 flex flex-wrap items-center gap-2 text-xs">
        <span
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold ${
            itinerary.transfers === 0 || relPct >= 86
              ? "bg-emerald-500/15 text-emerald-300"
              : relPct >= 68
                ? "bg-amber-500/15 text-amber-300"
                : "bg-rose-500/15 text-rose-300"
          }`}
        >
          {itinerary.transfers === 0 || relPct >= 86 ? (
            <ShieldCheck className="w-3.5 h-3.5" />
          ) : (
            <ShieldAlert className="w-3.5 h-3.5" />
          )}
          {itinerary.transfers === 0 ? "Direct · No transfers" : `${relPct}% transfer confidence`}
        </span>

        {(itinerary.fareLabel || itinerary.fareHuf !== null) && (
          <span
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold tabular-nums ${
              itinerary.coveredByPass
                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                : itinerary.reservationRequired
                  ? "bg-amber-500/15 text-amber-200 border border-amber-500/30"
                  : "bg-slate-800/80 text-slate-200"
            }`}
          >
            {itinerary.fareLabel ??
              `${itinerary.fareHuf} Ft${itinerary.reservationRequired ? " · Seat res" : ""}`}
          </span>
        )}

        {liveVeh && (
          <span
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-medium ${
              liveVeh.isStalled
                ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                : "bg-cyan-500/15 text-cyan-300"
            }`}
          >
            {liveVeh.isStalled ? (
              <>
                <AlertTriangle className="w-3.5 h-3.5" />
                Vehicle stalled {Math.round(liveVeh.stalledSeconds / 60)}m!
              </>
            ) : (
              <>
                <Radio className="w-3.5 h-3.5 animate-pulse" />
                Live radar
                {liveVeh.distanceToBoardMeters !== null &&
                  ` · ${formatMeters(liveVeh.distanceToBoardMeters)} away`}
                {liveVeh.speedKmh !== null && liveVeh.speedKmh > 1 && ` · ${Math.round(liveVeh.speedKmh)} km/h`}
              </>
            )}
          </span>
        )}

        {itinerary.tags.includes("RAIN_SHIELD") && (
          <span className="inline-flex items-center gap-1 rounded-lg bg-sky-500/15 px-2 py-1 text-sky-300 font-medium">
            <CloudRain className="w-3.5 h-3.5" />
            Rain shield
          </span>
        )}

        <button
          type="button"
          onClick={onInspect}
          className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-slate-300 hover:text-white transition"
        >
          <Compass className="w-3.5 h-3.5" />
          Details
        </button>
      </div>

      {/* Delay Bonus / Tight Transfer / Automatic Bailout Alert */}
      {(pace.delayBonusNote || primaryBailout) && (
        <div className="mt-2.5 space-y-1.5">
          {pace.delayBonusNote && (
            <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/25 px-3 py-1.5 text-xs text-emerald-200">
              ⚡ {pace.delayBonusNote}
            </div>
          )}
          {primaryBailout && (
            <div className="rounded-lg bg-slate-900/80 border border-slate-700/70 px-3 py-1.5 text-xs text-slate-300">
              <span className="font-bold text-amber-300">Bailout plan:</span> {primaryBailout.summary}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
