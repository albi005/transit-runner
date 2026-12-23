import {
  type JourneyNode,
  formatBudapestTime,
  formatCountdown,
  formatDuration,
  formatMeters,
} from "@commute/shared";
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Flag,
  Footprints,
  GitFork,
  MapPin,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Train,
} from "lucide-react";
import { useState } from "react";
import type { ActiveJourneyModel, EvaluatedBranch } from "../effect/atoms.js";

interface DecisionGraphPanelProps {
  readonly journey: ActiveJourneyModel;
  readonly isLive: boolean;
  readonly hoveredEdgeId: string | null;
  readonly focusedNodeId: string | null;
  readonly destinationName: string;
  readonly onSelectBranch: (nodeId: string, edgeId: string) => void;
  readonly onHoverEdge: (edgeId: string | null) => void;
  readonly onFocusNode: (nodeId: string) => void;
  readonly onForkFromNode: (node: JourneyNode, atTimeMs: number | null) => void;
  readonly onCommitEdge: (edgeId: string) => void;
}

function statusPillMeta(branch: EvaluatedBranch, isLive: boolean): { text: string; cls: string } {
  if (!isLive) {
    return {
      text: branch.edge.isOnDemand
        ? "On demand"
        : `Dep ${formatBudapestTime(branch.edge.boardTimeMs)}`,
      cls: "bg-indigo-500/15 text-indigo-200 border-indigo-500/30",
    };
  }
  switch (branch.status) {
    case "on_demand":
      return {
        text: "On demand",
        cls: "bg-lime-500/15 text-lime-300 border-lime-500/35",
      };
    case "missed":
      return {
        text: "Missed",
        cls: "bg-slate-800/90 text-slate-500 border-slate-700/70",
      };
    case "sprint":
      return {
        text: branch.requiredKmh
          ? `Sprint ${branch.requiredKmh.toFixed(1)} · ${formatCountdown(branch.countdownSec)}`
          : `Sprint`,
        cls: "bg-rose-500/20 text-rose-200 border-rose-500/45",
      };
    case "run":
      return {
        text: branch.requiredKmh
          ? `Jog ${branch.requiredKmh.toFixed(1)} · ${formatCountdown(branch.countdownSec)}`
          : `Tight · ${formatCountdown(branch.countdownSec)}`,
        cls: "bg-orange-500/20 text-orange-200 border-orange-500/45",
      };
    case "brisk":
      return {
        text: `Brisk · ${formatCountdown(branch.countdownSec)}`,
        cls: "bg-amber-500/20 text-amber-200 border-amber-500/40",
      };
    case "walk":
      return {
        text: `Walk · ${formatCountdown(branch.countdownSec)}`,
        cls: "bg-sky-500/15 text-sky-200 border-sky-500/35",
      };
    default:
      return {
        text: `in ${formatCountdown(branch.countdownSec)}`,
        cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/35",
      };
  }
}

export function DecisionGraphPanel({
  journey,
  isLive,
  hoveredEdgeId,
  focusedNodeId,
  destinationName,
  onSelectBranch,
  onHoverEdge,
  onFocusNode,
  onForkFromNode,
  onCommitEdge,
}: DecisionGraphPanelProps) {
  const [expandedEdgeId, setExpandedEdgeId] = useState<string | null>(null);

  return (
    <div className="space-y-1">
      {journey.stages.map((stage) => {
        const isCurrent = journey.currentDecisionStage?.node.id === stage.node.id;
        const isFocused = focusedNodeId === stage.node.id;
        const bestDestInStage = Math.min(
          ...stage.branches
            .filter((b) => b.status !== "missed")
            .map((b) => b.effectiveDestArrivalMs),
          Number.POSITIVE_INFINITY,
        );

        return (
          <div key={stage.node.id} className="relative pl-6 pb-3">
            {/* Illuminated Vertical Decision Spine */}
            <div
              className={`absolute left-[9px] top-6 bottom-0 w-0.5 ${
                stage.isCommitted ? "bg-emerald-500/70" : "bg-slate-800"
              }`}
            />

            {/* Decision Node Ring */}
            <button
              type="button"
              onClick={() => onFocusNode(stage.node.id)}
              title={`Center map on ${stage.node.name}`}
              className={`absolute left-0 top-1.5 flex h-5 w-5 items-center justify-center rounded-full border-2 transition ${
                stage.isCommitted
                  ? "border-emerald-400 bg-emerald-500 text-slate-950"
                  : isCurrent
                    ? "border-emerald-400 bg-[#070B14] shadow-[0_0_12px_rgba(16,185,129,0.7)]"
                    : isFocused
                      ? "border-amber-400 bg-[#070B14]"
                      : "border-cyan-400/70 bg-[#070B14]"
              }`}
            >
              {stage.isCommitted ? (
                <CheckCircle2 className="w-3 h-3" />
              ) : (
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    isCurrent ? "bg-emerald-400 animate-pulse" : "bg-cyan-400"
                  }`}
                />
              )}
            </button>

            {/* Decision Node Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <button
                type="button"
                onClick={() => onFocusNode(stage.node.id)}
                className="flex items-center gap-1.5 text-left min-w-0 group"
              >
                <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                  {stage.index === 0 ? "Start" : `Hub ${stage.index}`}
                </span>
                <span className="text-sm font-extrabold text-white group-hover:text-emerald-300 truncate transition">
                  {stage.node.name}
                </span>
                {stage.index > 0 && (
                  <span className="rounded bg-slate-800/90 px-1.5 py-0.5 text-[10px] font-mono text-slate-300 tabular-nums">
                    arr {formatBudapestTime(stage.arrivalAtNodeMs)}
                  </span>
                )}
                <span className="rounded-full bg-slate-900 border border-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-slate-400">
                  {stage.branches.length} {stage.branches.length === 1 ? "option" : "forks"}
                </span>
              </button>

              {stage.index > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    onForkFromNode(stage.node, isLive ? null : stage.arrivalAtNodeMs)
                  }
                  title={`Start a fresh live fork tree from ${stage.node.name}`}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-800 hover:border-amber-400/50 bg-slate-900/90 hover:bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-slate-300 hover:text-amber-200 transition"
                >
                  <GitFork className="w-3 h-3 text-amber-400" />
                  Fork live from here
                </button>
              )}
            </div>

            {/* Parallel Fork Options at This Node */}
            <div className="space-y-1.5">
              {stage.branches.map((branch) => {
                const { edge } = branch;
                const pill = statusPillMeta(branch, isLive);
                const isHovered = hoveredEdgeId === edge.id;
                const isExpanded = expandedEdgeId === edge.id;
                const relDelta = Number.isFinite(bestDestInStage)
                  ? Math.max(0, Math.round((branch.effectiveDestArrivalMs - bestDestInStage) / 60_000))
                  : 0;
                const probPct =
                  branch.liveCatchProbability !== null
                    ? Math.round(branch.liveCatchProbability * 100)
                    : null;

                return (
                  <div
                    key={edge.id}
                    onMouseEnter={() => onHoverEdge(edge.id)}
                    onMouseLeave={() => onHoverEdge(null)}
                    className={`rounded-xl border transition-all ${
                      branch.isCommitted
                        ? "border-emerald-500/60 bg-emerald-950/25"
                        : branch.isSelected
                          ? "border-emerald-400/60 bg-slate-900/95 shadow-md shadow-emerald-950/30"
                          : isHovered
                            ? "border-cyan-400/50 bg-slate-900/90"
                            : branch.status === "missed"
                              ? "border-slate-800/60 bg-slate-950/40 opacity-55"
                              : "border-slate-800/90 bg-slate-900/55 hover:border-slate-700"
                    }`}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => onSelectBranch(stage.node.id, edge.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectBranch(stage.node.id, edge.id);
                        }
                      }}
                      className="p-2.5 cursor-pointer select-none"
                    >
                      <div className="flex items-start justify-between gap-2">
                        {/* Left: Mode badge + Target hub + live metadata */}
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-black shadow-sm"
                              style={{ backgroundColor: edge.badgeBg, color: edge.badgeFg }}
                            >
                              {edge.mode === "BIKE_SHARE" && <Bike className="w-3 h-3" />}
                              {edge.mode === "RAIL" && <Train className="w-3 h-3" />}
                              {edge.mode === "WALK" && <Footprints className="w-3 h-3" />}
                              {edge.displayLine}
                            </span>

                            {edge.platform && (
                              <span className="rounded bg-amber-500/15 border border-amber-500/30 px-1.5 py-0.5 text-[10px] font-bold text-amber-300 font-mono">
                                P{edge.platform}
                              </span>
                            )}

                            <span className="text-xs font-semibold text-slate-200 truncate">
                              → {branch.toNode.name}
                            </span>

                            {branch.toNode.kind === "destination" && stage.index === 0 && (
                              <span className="rounded bg-cyan-500/15 border border-cyan-500/30 px-1.5 py-0.5 text-[9px] font-extrabold uppercase text-cyan-200">
                                Direct
                              </span>
                            )}

                            {edge.realTime && edge.departureDelaySec >= 60 && (
                              <span className="text-[10px] font-bold text-amber-400 tabular-nums">
                                +{Math.round(edge.departureDelaySec / 60)}m
                              </span>
                            )}

                            {edge.dataSource === "bkk" && (
                              <span className="rounded bg-purple-500/20 border border-purple-500/30 px-1 text-[9px] font-bold text-purple-300">
                                BKK RT
                              </span>
                            )}

                            {branch.savingsVsWalkMin !== null && (
                              <span className="rounded bg-orange-500/20 border border-orange-500/40 px-1.5 py-0.5 text-[9px] font-extrabold text-orange-200">
                                RUN -{branch.savingsVsWalkMin}m
                              </span>
                            )}
                          </div>

                          {/* Sub-row: Times, duration, transfer probability, fare, vehicle radar */}
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400 tabular-nums">
                            <span className="font-mono text-slate-300">
                              {formatBudapestTime(branch.effectiveStartMs)}→
                              {formatBudapestTime(branch.effectiveEndMs)}
                            </span>
                            <span>({formatDuration(edge.durationSec)})</span>

                            {probPct !== null && stage.index > 0 && (
                              <span
                                className={`inline-flex items-center gap-0.5 font-semibold ${
                                  probPct >= 86
                                    ? "text-emerald-400"
                                    : probPct >= 68
                                      ? "text-amber-300"
                                      : "text-rose-400"
                                }`}
                              >
                                {probPct >= 86 ? (
                                  <ShieldCheck className="w-3 h-3" />
                                ) : (
                                  <ShieldAlert className="w-3 h-3" />
                                )}
                                {probPct}%
                              </span>
                            )}

                            {edge.fareLabel && (
                              <span
                                className={
                                  edge.coveredByPass
                                    ? "text-emerald-300 font-semibold"
                                    : edge.reservationRequired
                                      ? "text-amber-300 font-semibold"
                                      : "text-slate-300"
                                }
                              >
                                {edge.fareLabel}
                              </span>
                            )}

                            {edge.liveVehicle && (
                              <span
                                className={`inline-flex items-center gap-0.5 ${
                                  edge.liveVehicle.isStalled
                                    ? "text-rose-300 font-bold"
                                    : "text-cyan-300"
                                }`}
                              >
                                {edge.liveVehicle.isStalled ? (
                                  <AlertTriangle className="w-3 h-3" />
                                ) : (
                                  <Radio className="w-2.5 h-2.5" />
                                )}
                                {edge.liveVehicle.isStalled
                                  ? `Stalled ${Math.round(edge.liveVehicle.stalledSeconds / 60)}m`
                                  : edge.liveVehicle.speedKmh !== null && edge.liveVehicle.speedKmh > 1
                                    ? `${Math.round(edge.liveVehicle.speedKmh)} km/h`
                                    : "Live"}
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Right: Live Pace / Countdown Pill + Final Destination Arrival */}
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span
                            className={`rounded-lg border px-2 py-0.5 text-[11px] font-bold tabular-nums ${pill.cls}`}
                          >
                            {pill.text}
                          </span>
                          <div className="flex items-center gap-1 text-[10px] tabular-nums">
                            <span className="text-slate-500">Dest</span>
                            <span className="font-bold text-slate-200">
                              {formatBudapestTime(branch.effectiveDestArrivalMs)}
                            </span>
                            {relDelta === 0 && branch.status !== "missed" ? (
                              <span className="text-emerald-400 font-extrabold">Fastest</span>
                            ) : relDelta > 0 && branch.status !== "missed" ? (
                              <span className="text-slate-400">+{relDelta}m</span>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      {/* Expandable detail toggle on the selected branch */}
                      {branch.isSelected && (
                        <div className="mt-2 pt-1.5 border-t border-white/5 flex items-center justify-between gap-2 text-[11px]">
                          <button
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              setExpandedEdgeId(isExpanded ? null : edge.id);
                            }}
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-white transition"
                          >
                            {isExpanded ? (
                              <ChevronUp className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                            {edge.legs.length} sub-step{edge.legs.length === 1 ? "" : "s"} ·{" "}
                            {formatMeters(edge.walkMeters)} walk
                          </button>

                          {!branch.isCommitted && branch.status !== "missed" && (
                            <button
                              type="button"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                onCommitEdge(edge.id);
                              }}
                              className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-bold text-emerald-300 transition"
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              Board leg
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Sub-steps breakdown */}
                    {branch.isSelected && isExpanded && (
                      <div className="border-t border-slate-800/80 bg-slate-950/60 px-3 py-2 rounded-b-xl space-y-1.5">
                        {edge.legs.map((leg, idx) => (
                          <div
                            key={`${leg.mode}-${leg.startTimeMs}-${idx}`}
                            className="flex items-start gap-2 text-[11px]"
                          >
                            <span className="font-mono text-slate-500 tabular-nums w-10 shrink-0">
                              {formatBudapestTime(leg.startTimeMs)}
                            </span>
                            <div className="min-w-0 flex-1">
                              <span
                                className="rounded px-1.5 py-0.5 text-[10px] font-bold mr-1.5"
                                style={{ backgroundColor: leg.badgeBg, color: leg.badgeFg }}
                              >
                                {leg.displayLine}
                              </span>
                              <span className="text-slate-200">
                                {leg.fromName} → {leg.toName}
                              </span>
                              <span className="text-slate-500 ml-1 tabular-nums">
                                ({formatDuration(leg.durationSec)} · {formatMeters(leg.distanceMeters)})
                              </span>
                              {leg.bubi && (
                                <div className="text-[10px] text-lime-300 mt-0.5">
                                  {leg.bubi.originBikesAvailable}{" "}
                                  {leg.bubi.originBikesAvailable === 1 ? "bike" : "bikes"} at{" "}
                                  {leg.bubi.originDockName} · {leg.bubi.destDocksAvailable} free
                                  docks at {leg.bubi.destDockName}
                                </div>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {/* Destination Arrival Cap */}
      <div className="relative pl-6 pt-1">
        <div className="absolute left-0 top-1 flex h-5 w-5 items-center justify-center rounded-full border-2 border-cyan-400 bg-cyan-500/20 text-cyan-300">
          <Flag className="w-2.5 h-2.5" />
        </div>
        <div className="flex items-center justify-between gap-2 rounded-xl border border-cyan-500/30 bg-cyan-950/20 px-3 py-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <MapPin className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span className="text-xs font-extrabold text-white truncate">{destinationName}</span>
          </div>
          <div className="text-right tabular-nums shrink-0">
            <span className="text-sm font-black text-cyan-300">
              {formatBudapestTime(journey.finalArrivalMs)}
            </span>
            <span className="text-[11px] text-slate-400 ml-1.5">
              ({formatDuration(journey.totalDurationSec)})
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
