import {
  type ScheduleSolution,
  type ScheduleSolveResponse,
  formatBudapestTime,
  formatDuration,
  formatMeters,
} from "@commute/shared";
import {
  ArrowRight,
  Bike,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Footprints,
  Zap,
} from "lucide-react";

interface ScheduleSolutionsListProps {
  readonly schedule: ScheduleSolveResponse | null;
  readonly isLoading: boolean;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}

function formatLeaveDelta(leaveMs: number, nowMs: number): string {
  const diffSec = Math.round((leaveMs - nowMs) / 1000);
  if (diffSec <= 45) return "Leave now";
  const min = Math.round(diffSec / 60);
  if (min < 60) return `in ${min}m`;
  const h = Math.floor(min / 60);
  const rem = min % 60;
  return rem === 0 ? `in ${h}h` : `in ${h}h ${rem}m`;
}

function paceBadgeClasses(pace: ScheduleSolution["paceLabel"]): string {
  switch (pace) {
    case "sprint":
      return "border-rose-500/50 bg-rose-500/15 text-rose-200";
    case "jog":
      return "border-amber-500/50 bg-amber-500/15 text-amber-200";
    case "brisk":
      return "border-sky-500/40 bg-sky-500/15 text-sky-200";
    default:
      return "border-slate-700 bg-slate-800/70 text-slate-300";
  }
}

export function ScheduleSolutionsList({
  schedule,
  isLoading,
  selectedId,
  onSelect,
}: ScheduleSolutionsListProps) {
  if (!schedule && isLoading) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        Solving optimal departure schedule…
      </div>
    );
  }

  if (!schedule || schedule.solutions.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        No departures found in this window. Try extending the window or enabling Bubi.
      </div>
    );
  }

  const { solutions, nowMs, solverStats, invariantVerified } = schedule;
  const activeId = selectedId ?? solutions[0]?.id ?? null;

  return (
    <section className="rounded-2xl border border-slate-800/90 bg-slate-900/55 overflow-hidden">
      {/* Compact Solver Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-950/50 px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-extrabold uppercase tracking-wider text-slate-200">
            Optimal Departures
          </span>
          <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-300 tabular-nums">
            {solutions.length}
          </span>
          {invariantVerified && (
            <span
              title="Verified: strictly increasing leave times & strictly increasing arrival times (0 dominated routes)"
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-300"
            >
              <CheckCircle2 className="w-3 h-3" />
              Pareto optimal
            </span>
          )}
        </div>
        <div className="text-[10px] font-mono text-slate-400 tabular-nums">
          {solverStats.departureEventsScanned > 0
            ? `${solverStats.departureEventsScanned} events · ${solverStats.prunedDominated} pruned · `
            : ""}
          {solverStats.engineMode === "rust-raptor-cached"
            ? `cached ${solverStats.computeMs}ms`
            : `${solverStats.solveMs}ms`}
        </div>
      </div>

      {/* Column Labels */}
      <div className="grid grid-cols-[84px_1fr_76px] items-center gap-2 border-b border-slate-800/60 bg-slate-950/30 px-3.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">
        <div>Leave</div>
        <div>Duration &amp; Route</div>
        <div className="text-right">Arrive</div>
      </div>

      {/* Solutions Rows Ordered Strictly by Leave Time */}
      <div className="divide-y divide-slate-800/60">
        {solutions.map((sol) => {
          const isSelected = sol.id === activeId;
          const isImmediate = sol.leaveTimeMs - nowMs <= 45_000;
          const transitLegs = sol.legs.filter((l) => l.mode !== "WALK" && l.mode !== "RUN");
          const needsEffort = sol.paceLabel !== "walk";
          const savedMin = Math.round(sol.savingsVsNormalSec / 60);

          return (
            <div
              key={sol.id}
              className={`transition ${
                isSelected ? "bg-emerald-500/[0.07]" : "hover:bg-slate-800/35"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(sol.id)}
                className="w-full text-left px-3.5 py-3 grid grid-cols-[84px_1fr_76px] items-center gap-2"
              >
                {/* LEAVE TIME */}
                <div>
                  <div
                    className={`text-base font-black tabular-nums leading-tight ${
                      isImmediate ? "text-emerald-300" : "text-white"
                    }`}
                  >
                    {isImmediate ? "NOW" : formatBudapestTime(sol.leaveTimeMs)}
                  </div>
                  <div className="text-[11px] font-medium text-slate-400 tabular-nums mt-0.5">
                    {isImmediate
                      ? formatBudapestTime(sol.leaveTimeMs)
                      : formatLeaveDelta(sol.leaveTimeMs, nowMs)}
                  </div>
                </div>

                {/* DURATION + COMPACT ROUTE PILLS + VARIABLE CONSTRAINTS (SPEED / BUBI) */}
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-extrabold text-slate-100 tabular-nums">
                      {formatDuration(sol.durationSec)}
                    </span>

                    {/* Line chain */}
                    <div className="flex flex-wrap items-center gap-1 min-w-0">
                      {transitLegs.length === 0 ? (
                        <span className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-slate-200">
                          <Footprints className="w-3 h-3" />
                          Walk {formatMeters(sol.totalWalkMeters)}
                        </span>
                      ) : (
                        transitLegs.map((leg, i) => (
                          <span key={`${sol.id}-p-${i}`} className="inline-flex items-center gap-1">
                            {i > 0 && <ArrowRight className="w-2.5 h-2.5 text-slate-600" />}
                            <span
                              style={{ backgroundColor: leg.badgeBg, color: leg.badgeFg }}
                              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-extrabold leading-none shadow-sm"
                            >
                              {leg.mode === "BIKE_SHARE" && <Bike className="w-2.5 h-2.5" />}
                              {leg.displayLine}
                            </span>
                          </span>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Constraint chips (only shown when Bubi / Jog / Sprint / Savings / Fare applies) */}
                  {(needsEffort || sol.usesBubi || sol.fareLabel) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-bold">
                      {needsEffort && (
                        <span
                          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 ${paceBadgeClasses(sol.paceLabel)}`}
                        >
                          <Zap className="w-2.5 h-2.5" />
                          {sol.paceLabel === "sprint"
                            ? "Sprint"
                            : sol.paceLabel === "jog"
                              ? "Jog"
                              : "Brisk"}{" "}
                          {sol.peakWalkSpeedKmh.toFixed(1)} km/h
                        </span>
                      )}
                      {sol.usesBubi && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-lime-500/45 bg-lime-500/15 px-1.5 py-0.5 text-lime-200">
                          <Bike className="w-2.5 h-2.5" />
                          MOL Bubi
                        </span>
                      )}
                      {savedMin >= 1 && (
                        <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300 tabular-nums">
                          saves {savedMin}m
                        </span>
                      )}
                      {sol.fareLabel && (
                        <span className="rounded-md bg-slate-800/90 px-1.5 py-0.5 text-slate-300">
                          {sol.fareLabel}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* ARRIVE TIME */}
                <div className="text-right flex items-center justify-end gap-1.5">
                  <div>
                    <div className="text-base font-black text-cyan-200 tabular-nums leading-tight">
                      {formatBudapestTime(sol.arrivalTimeMs)}
                    </div>
                    <div className="text-[10px] text-slate-500 tabular-nums mt-0.5">
                      {sol.transfers === 0
                        ? "Direct"
                        : `${sol.transfers} xfer`}
                    </div>
                  </div>
                  {isSelected ? (
                    <ChevronUp className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                  )}
                </div>
              </button>

              {/* Expanded Leg-by-Leg Timeline */}
              {isSelected && (
                <div className="border-t border-slate-800/70 bg-slate-950/60 px-3.5 py-2.5 space-y-1.5">
                  {sol.legs.map((leg, idx) => {
                    const isWalk = leg.mode === "WALK" || leg.mode === "RUN";
                    const delayMin = Math.round(leg.departureDelaySec / 60);
                    return (
                      <div
                        key={`${sol.id}-leg-${idx}`}
                        className="flex items-start justify-between gap-2 text-xs"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0 w-10">
                            {formatBudapestTime(leg.startTimeMs)}
                          </span>
                          <span
                            style={{ backgroundColor: leg.badgeBg, color: leg.badgeFg }}
                            className="rounded px-1.5 py-0.5 text-[10px] font-extrabold shrink-0 leading-tight"
                          >
                            {leg.displayLine}
                          </span>
                          <div className="min-w-0 text-slate-200 leading-snug">
                            <span className="font-semibold">{leg.fromName}</span>
                            <span className="text-slate-500 mx-1">→</span>
                            <span className="font-semibold">{leg.toName}</span>
                            {leg.fromPlatform && (
                              <span className="ml-1.5 rounded bg-amber-500/20 px-1 py-0.5 text-[10px] font-bold text-amber-300">
                                Track {leg.fromPlatform}
                              </span>
                            )}
                            {leg.realTime && (
                              <span
                                className={`ml-1.5 text-[10px] font-bold ${
                                  delayMin >= 2 ? "text-amber-300" : "text-emerald-400"
                                }`}
                              >
                                {delayMin >= 1 ? `+${delayMin}m RT` : "Live RT"}
                              </span>
                            )}
                            {leg.mode === "BIKE_SHARE" && leg.bubi && (
                              <div className="text-[10px] text-lime-300/90 mt-0.5">
                                {leg.bubi.originBikesAvailable} bikes · {leg.bubi.destDocksAvailable}{" "}
                                free docks
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="text-right font-mono text-[10px] text-slate-400 tabular-nums shrink-0">
                          <div>{formatDuration(leg.durationSec)}</div>
                          {isWalk && <div>{formatMeters(leg.distanceMeters)}</div>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
