import {
  formatBudapestDate,
  formatBudapestTime,
  formatBudapestYmd,
  formatCountdown,
  formatDuration,
  formatMeters,
  type RouteTag,
} from "@commute/shared";
import {
  AlertTriangle,
  Bike,
  ChevronDown,
  ChevronUp,
  Footprints,
  Pin,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Train,
} from "lucide-react";
import type { EvaluatedRoute } from "../effect/atoms.js";

interface RouteCardProps {
  readonly route: EvaluatedRoute;
  readonly isLive: boolean;
  readonly isPinned: boolean;
  readonly isExpanded: boolean;
  readonly onToggleExpand: () => void;
  readonly onPinHero: () => void;
}

const TAG_META: Partial<Record<RouteTag, { label: string; cls: string }>> = {
  RUN_UNLOCK: {
    label: "RUN UNLOCK",
    cls: "bg-orange-500/20 text-orange-200 border-orange-500/40",
  },
  BUBI_EXPRESS: {
    label: "MOL BUBI",
    cls: "bg-lime-500/20 text-lime-200 border-lime-500/40",
  },
  DELAY_RESCUE: {
    label: "DELAY RESCUE",
    cls: "bg-emerald-500/20 text-emerald-200 border-emerald-500/40",
  },
  DIRECT_COACH: {
    label: "DIRECT COACH",
    cls: "bg-amber-500/20 text-amber-200 border-amber-500/40",
  },
  FASTEST: {
    label: "FASTEST",
    cls: "bg-cyan-500/20 text-cyan-200 border-cyan-500/40",
  },
  RAIN_SHIELD: {
    label: "RAIN SHIELD",
    cls: "bg-sky-500/20 text-sky-200 border-sky-500/40",
  },
  LEAST_WALK: {
    label: "LEAST WALK",
    cls: "bg-violet-500/20 text-violet-200 border-violet-500/40",
  },
};

export function RouteCard({
  route,
  isLive,
  isPinned,
  isExpanded,
  onToggleExpand,
  onPinHero,
}: RouteCardProps) {
  const { itinerary, pace } = route;
  const relPct = Math.round(itinerary.overallReliability * 100);
  const todayYmd = formatBudapestYmd(Date.now());
  const routeYmd = formatBudapestYmd(itinerary.startTimeMs);
  const showDateBadge = !isLive && routeYmd !== todayYmd;

  const urgencyChip =
    pace.urgency === "missed"
      ? "bg-slate-800 text-slate-400"
      : pace.urgency === "sprint"
        ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
        : pace.urgency === "run"
          ? "bg-orange-500/20 text-orange-300 border border-orange-500/40"
          : pace.urgency === "brisk"
            ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
            : pace.urgency === "walk"
              ? "bg-sky-500/20 text-sky-300 border border-sky-500/30"
              : "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";

  const visibleTags = itinerary.tags.filter((t) => t in TAG_META).slice(0, 3);

  return (
    <article
      className={`rounded-2xl border transition-all ${
        isPinned
          ? "border-emerald-500/60 bg-slate-900/95 shadow-lg shadow-emerald-950/30"
          : pace.urgency === "missed"
            ? "border-slate-800/70 bg-slate-950/60 opacity-65"
            : "border-slate-800/90 bg-slate-900/75 hover:border-slate-700"
      }`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggleExpand}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggleExpand();
          }
        }}
        className="p-3.5 sm:p-4 cursor-pointer select-none"
      >
        {/* Row 1: Times, Duration, Urgency Pace Pill */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-2 tabular-nums">
              <span className="text-lg sm:text-xl font-extrabold text-white">
                {formatBudapestTime(itinerary.startTimeMs)}
              </span>
              <span className="text-slate-500">→</span>
              <span className="text-lg sm:text-xl font-extrabold text-white">
                {formatBudapestTime(itinerary.endTimeMs)}
              </span>
              <span className="text-xs font-semibold text-slate-400">
                {formatDuration(itinerary.durationSec)}
              </span>
              {showDateBadge && (
                <span className="rounded bg-indigo-500/20 border border-indigo-500/30 px-1.5 py-0.5 text-[10px] font-bold text-indigo-200">
                  {formatBudapestDate(itinerary.startTimeMs)}
                </span>
              )}
            </div>

            {/* Semantic Tags */}
            {visibleTags.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {visibleTags.map((tag) => {
                  const meta = TAG_META[tag]!;
                  const label =
                    tag === "RUN_UNLOCK" && itinerary.runUnlockSavingsMin
                      ? `RUN UNLOCK -${itinerary.runUnlockSavingsMin}m`
                      : meta.label;
                  return (
                    <span
                      key={tag}
                      className={`rounded-md border px-1.5 py-0.5 text-[10px] font-extrabold tracking-wide ${meta.cls}`}
                    >
                      {label}
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-col items-end gap-1 shrink-0">
            <span className={`rounded-lg px-2 py-0.5 text-xs font-bold tabular-nums ${urgencyChip}`}>
              {isLive
                ? pace.timeUntilDepartureSec <= 0 && pace.urgency !== "missed"
                  ? "On demand"
                  : pace.urgency === "chill"
                    ? `in ${formatCountdown(pace.timeUntilDepartureSec)}`
                    : pace.urgency === "missed"
                      ? "Missed"
                      : pace.isBubiFirst
                        ? `Bubi ${pace.requiredKmh.toFixed(0)} km/h`
                        : `${pace.requiredKmh.toFixed(1)} km/h`
                : `Leave ${formatBudapestTime(itinerary.startTimeMs)}`}
            </span>

            <div className="flex items-center gap-1.5 text-[11px] text-slate-400 tabular-nums">
              <span
                className={
                  relPct >= 86
                    ? "text-emerald-400 font-semibold"
                    : relPct >= 68
                      ? "text-amber-400 font-semibold"
                      : "text-rose-400 font-semibold"
                }
              >
                {relPct}%
              </span>
              {(itinerary.fareLabel || itinerary.fareHuf !== null) && (
                <>
                  <span>·</span>
                  <span
                    className={
                      itinerary.coveredByPass
                        ? "text-emerald-300 font-semibold"
                        : itinerary.reservationRequired
                          ? "text-amber-300 font-semibold"
                          : "text-slate-300"
                    }
                  >
                    {itinerary.fareLabel ??
                      `${itinerary.fareHuf} Ft${itinerary.reservationRequired ? " · IC Res" : ""}`}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Row 2: Leg Badges & Summary Metrics */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {itinerary.legs
              .filter((l) => l.mode !== "WALK" && l.mode !== "RUN")
              .map((leg, i) => (
                <div key={`${leg.displayLine}-${i}`} className="flex items-center gap-1">
                  {i > 0 && <span className="text-slate-600 text-xs">›</span>}
                  <span
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-bold"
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
                  {leg.dataSource === "bkk" && (
                    <span className="rounded bg-purple-500/20 border border-purple-500/30 px-1 text-[9px] font-bold text-purple-300">
                      BKK RT
                    </span>
                  )}
                  {leg.liveVehicle?.isStalled && (
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                  )}
                </div>
              ))}
          </div>

          <div className="flex items-center gap-2 text-xs text-slate-400 tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Footprints className="w-3.5 h-3.5 text-slate-500" />
              {formatMeters(itinerary.totalWalkMeters)}
            </span>
            {isExpanded ? (
              <ChevronUp className="w-4 h-4 text-slate-500" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-500" />
            )}
          </div>
        </div>
      </div>

      {/* Expanded Full Leg Timeline + Transfers + Bailout Plan */}
      {isExpanded && (
        <div className="border-t border-slate-800/80 bg-slate-950/50 px-3.5 sm:px-4 py-3.5 rounded-b-2xl space-y-3">
          {/* Action bar */}
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Door-to-Door Breakdown
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onPinHero();
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                isPinned
                  ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                  : "bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
              }`}
            >
              <Pin className="w-3 h-3" />
              {isPinned ? "Pinned to Run-O-Meter" : "Track in Run-O-Meter"}
            </button>
          </div>

          {/* Leg-by-leg list */}
          <div className="space-y-2.5">
            {itinerary.legs.map((leg, idx) => (
              <div
                key={`${leg.mode}-${leg.startTimeMs}-${idx}`}
                className="flex items-start gap-3 text-xs"
              >
                <div className="w-12 shrink-0 text-right font-mono text-slate-400 tabular-nums pt-0.5">
                  <div>{formatBudapestTime(leg.startTimeMs)}</div>
                  <div className="text-[10px] text-slate-500">
                    {formatBudapestTime(leg.endTimeMs)}
                  </div>
                </div>

                <div className="flex flex-col items-center self-stretch pt-1">
                  <span
                    className="h-2.5 w-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: leg.badgeBg }}
                  />
                  {idx < itinerary.legs.length - 1 && (
                    <span className="w-0.5 flex-1 bg-slate-800 my-1" />
                  )}
                </div>

                <div className="flex-1 min-w-0 pb-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="rounded px-1.5 py-0.5 text-[11px] font-bold"
                      style={{ backgroundColor: leg.badgeBg, color: leg.badgeFg }}
                    >
                      {leg.displayLine}
                    </span>
                    <span className="font-semibold text-slate-200 truncate">
                      {leg.fromName} → {leg.toName}
                    </span>
                    {leg.fromPlatform && (
                      <span className="rounded bg-amber-500/15 border border-amber-500/30 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                        Track {leg.fromPlatform}
                      </span>
                    )}
                    <span className="text-slate-500 tabular-nums">
                      ({formatDuration(leg.durationSec)} · {formatMeters(leg.distanceMeters)})
                    </span>
                  </div>

                  {/* Leg metadata: delays, Bubi counts, live vehicle radar */}
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    {leg.headsign && <span>→ {leg.headsign}</span>}
                    {leg.realTime && leg.departureDelaySec >= 30 && (
                      <span className="text-amber-300 font-semibold">
                        Live +{Math.round(leg.departureDelaySec / 60)}m delay ({leg.dataSource.toUpperCase()})
                      </span>
                    )}
                    {leg.bubi && (
                      <span className="text-lime-300 font-medium">
                        {leg.bubi.originBikesAvailable}{" "}
                        {leg.bubi.originBikesAvailable === 1 ? "bike" : "bikes"} at{" "}
                        {leg.bubi.originDockName} · {leg.bubi.destDocksAvailable}{" "}
                        {leg.bubi.destDocksAvailable === 1 ? "free dock" : "free docks"} at{" "}
                        {leg.bubi.destDockName}
                      </span>
                    )}
                    {leg.liveVehicle && (
                      <span
                        className={`inline-flex items-center gap-1 ${
                          leg.liveVehicle.isStalled ? "text-rose-300 font-bold" : "text-cyan-300"
                        }`}
                      >
                        <Radio className="w-3 h-3" />
                        {leg.liveVehicle.isStalled
                          ? `Stalled ${Math.round(leg.liveVehicle.stalledSeconds / 60)}m`
                          : `${leg.liveVehicle.distanceToBoardMeters !== null ? formatMeters(leg.liveVehicle.distanceToBoardMeters) + " away" : "Active"}${leg.liveVehicle.speedKmh !== null ? ` · ${Math.round(leg.liveVehicle.speedKmh)} km/h` : ""}`}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Transfer Risk Analysis */}
          {itinerary.transferAnalyses.length > 0 && (
            <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-2.5 space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Transfer Reliability Analysis
              </div>
              {itinerary.transferAnalyses.map((t, i) => {
                const pct = Math.round(t.catchProbability * 100);
                return (
                  <div key={`${t.atHubName}-${i}`} className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {t.riskLevel === "safe" ? (
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      )}
                      <span className="text-slate-300 truncate">{t.note}</span>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-slate-400">
                      {pct}% ({t.reliabilitySource === "empirical" ? `${t.sampleCount} obs` : "model"})
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Bailout / Contingency Plans */}
          {itinerary.bailouts.length > 0 && (
            <div className="rounded-xl bg-amber-500/8 border border-amber-500/25 p-2.5 space-y-1">
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                Automatic Bailout Plans
              </div>
              {itinerary.bailouts.map((b, i) => (
                <p key={`${b.ifMissedAtHub}-${i}`} className="text-xs text-amber-100/90">
                  • {b.summary}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
