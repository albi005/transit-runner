import {
  formatBudapestTime,
  formatCountdown,
  formatDuration,
  formatMeters,
  formatPace,
} from "@commute/shared";
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  Flame,
  GitFork,
  Navigation,
  Radio,
  RotateCcw,
  Train,
  Zap,
} from "lucide-react";
import type { ActiveJourneyModel, BranchLiveStatus } from "../effect/atoms.js";

interface NextMoveHudProps {
  readonly journey: ActiveJourneyModel;
  readonly isLive: boolean;
  readonly gpsActive: boolean;
  readonly onCommitEdge: (edgeId: string) => void;
  readonly onUndoCommit: () => void;
  readonly onForkNow: () => void;
}

const STATUS_STYLE: Record<
  BranchLiveStatus,
  { border: string; bg: string; text: string; label: string }
> = {
  on_demand: {
    border: "border-lime-500/50",
    bg: "from-lime-500/15 via-slate-900/95 to-slate-950",
    text: "text-lime-300",
    label: "LEAVE ANYTIME",
  },
  chill: {
    border: "border-emerald-500/45",
    bg: "from-emerald-500/15 via-slate-900/95 to-slate-950",
    text: "text-emerald-300",
    label: "CHILL",
  },
  walk: {
    border: "border-sky-500/45",
    bg: "from-sky-500/15 via-slate-900/95 to-slate-950",
    text: "text-sky-300",
    label: "WALK NOW",
  },
  brisk: {
    border: "border-amber-400/55",
    bg: "from-amber-500/18 via-slate-900/95 to-slate-950",
    text: "text-amber-300",
    label: "FAST WALK",
  },
  run: {
    border: "border-orange-500/60",
    bg: "from-orange-500/20 via-slate-900/95 to-slate-950",
    text: "text-orange-300",
    label: "JOG / RUN",
  },
  sprint: {
    border: "border-rose-500/70",
    bg: "from-rose-500/24 via-slate-900/95 to-slate-950",
    text: "text-rose-300",
    label: "SPRINT",
  },
  missed: {
    border: "border-rose-500/50",
    bg: "from-rose-950/50 via-slate-900/95 to-slate-950",
    text: "text-rose-300",
    label: "MISSED · FORK",
  },
  planned: {
    border: "border-indigo-500/45",
    bg: "from-indigo-500/15 via-slate-900/95 to-slate-950",
    text: "text-indigo-300",
    label: "PLANNED",
  },
};

export function NextMoveHud({
  journey,
  isLive,
  gpsActive,
  onCommitEdge,
  onUndoCommit,
  onForkNow,
}: NextMoveHudProps) {
  const stage = journey.currentDecisionStage;
  const branch = stage?.chosenBranch;
  if (!stage || !branch) return null;

  const { edge } = branch;
  const theme = STATUS_STYLE[branch.status];
  const isBoardedAll = stage.isCommitted;
  const paceMinPerKm =
    branch.requiredKmh && branch.requiredKmh > 1 ? 60 / branch.requiredKmh : null;

  const headline = isBoardedAll
    ? `Onboard ${edge.displayLine} → ${branch.toNode.name}`
    : branch.status === "on_demand"
      ? `${edge.displayLine} · Ready`
      : branch.status === "planned"
        ? `Leave ${formatBudapestTime(branch.effectiveStartMs)} · ${edge.displayLine}`
        : branch.status === "missed"
          ? `Missed ${edge.displayLine} — pick a fork`
          : branch.requiredKmh && branch.status !== "chill"
            ? `${theme.label} · ${branch.requiredKmh.toFixed(1)} km/h`
            : `${theme.label} · ${edge.displayLine}`;

  const primaryBubi = edge.legs.find((l) => l.bubi)?.bubi ?? null;

  return (
    <section
      className={`rounded-2xl border ${theme.border} bg-gradient-to-br ${theme.bg} p-3.5 shadow-xl shadow-black/40 space-y-2.5`}
    >
      {/* Top Meta Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-white">
            {isBoardedAll ? (
              <CheckCircle2 className="w-3 h-3 text-emerald-400" />
            ) : edge.mode === "BIKE_SHARE" ? (
              <Bike className="w-3 h-3 text-lime-300" />
            ) : branch.status === "run" || branch.status === "sprint" ? (
              <Flame className="w-3 h-3 text-orange-400" />
            ) : (
              <Zap className="w-3 h-3 text-emerald-400" />
            )}
            {isBoardedAll
              ? "In Transit"
              : stage.index === 0
                ? "Next Move"
                : `At ${stage.node.name}`}
          </span>

          {gpsActive && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
              <Navigation className="w-2.5 h-2.5" />
              GPS
            </span>
          )}

          {branch.savingsVsWalkMin !== null && (
            <span className="rounded-full bg-orange-500/20 border border-orange-500/40 px-2 py-0.5 text-[10px] font-extrabold text-orange-200">
              Saves {branch.savingsVsWalkMin}m
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-xs tabular-nums">
          <span className="text-slate-400">ETA</span>
          <span className="font-extrabold text-white">
            {formatBudapestTime(journey.finalArrivalMs)}
          </span>
          <span className="text-slate-500">·</span>
          <span className="text-slate-300">{formatDuration(journey.totalDurationSec)}</span>
        </div>
      </div>

      {/* Main Verdict + Countdown */}
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-black shadow"
              style={{ backgroundColor: edge.badgeBg, color: edge.badgeFg }}
            >
              {edge.mode === "BIKE_SHARE" && <Bike className="w-3 h-3" />}
              {edge.mode === "RAIL" && <Train className="w-3 h-3" />}
              {edge.displayLine}
            </span>
            {edge.platform && (
              <span className="rounded bg-amber-500/15 border border-amber-500/35 px-1.5 py-0.5 text-[11px] font-bold text-amber-300">
                Track {edge.platform}
              </span>
            )}
            {edge.realTime && edge.departureDelaySec >= 60 && (
              <span className="text-xs font-bold text-amber-400 tabular-nums">
                +{Math.round(edge.departureDelaySec / 60)}m live
              </span>
            )}
          </div>

          <h2 className={`mt-1 text-xl sm:text-2xl font-black tracking-tight ${theme.text}`}>
            {headline}
          </h2>

          <p className="mt-0.5 text-xs text-slate-300">
            {primaryBubi
              ? `${formatMeters(branch.accessDistanceMeters)} to ${primaryBubi.originDockName} (${primaryBubi.originBikesAvailable} ${primaryBubi.originBikesAvailable === 1 ? "bike" : "bikes"}) → ${primaryBubi.destDocksAvailable} free docks`
              : stage.index === 0
                ? `${formatMeters(branch.accessDistanceMeters)} to ${edge.legs.find((l) => l.mode === edge.mode)?.fromName ?? stage.node.name} → ${branch.toNode.name}`
                : branch.liveSlackSec !== null
                  ? `Transfer at ${stage.node.name}: ${Math.max(0, Math.round(branch.liveSlackSec / 60))}m slack · ${Math.round((branch.liveCatchProbability ?? 0.9) * 100)}% catch rate`
                  : `${stage.node.name} → ${branch.toNode.name}`}
          </p>
        </div>

        {/* Live Countdown (only for scheduled departures) */}
        {isLive && !edge.isOnDemand && branch.countdownSec > 0 && !isBoardedAll && (
          <div className="text-right shrink-0">
            <div className="text-3xl sm:text-4xl font-black text-white tabular-nums leading-none">
              {formatCountdown(branch.countdownSec)}
            </div>
            {paceMinPerKm && branch.requiredKmh && branch.requiredKmh >= 4.5 && (
              <div className="mt-0.5 font-mono text-[11px] text-slate-300">
                {formatPace(paceMinPerKm)}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live Vehicle Telemetry + Progressive Commitment Action Buttons */}
      <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {edge.liveVehicle && (
            <span
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold ${
                edge.liveVehicle.isStalled
                  ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                  : "bg-cyan-500/15 text-cyan-300"
              }`}
            >
              {edge.liveVehicle.isStalled ? (
                <>
                  <AlertTriangle className="w-3 h-3" />
                  Stalled {Math.round(edge.liveVehicle.stalledSeconds / 60)}m
                </>
              ) : (
                <>
                  <Radio className="w-3 h-3 animate-pulse" />
                  {edge.liveVehicle.distanceToBoardMeters !== null &&
                    `${formatMeters(edge.liveVehicle.distanceToBoardMeters)} away`}
                  {edge.liveVehicle.speedKmh !== null &&
                    edge.liveVehicle.speedKmh > 1 &&
                    ` · ${Math.round(edge.liveVehicle.speedKmh)} km/h`}
                </>
              )}
            </span>
          )}
          {edge.fareLabel && (
            <span
              className={`rounded-lg px-2 py-1 font-semibold ${
                edge.coveredByPass
                  ? "bg-emerald-500/15 text-emerald-300"
                  : "bg-amber-500/15 text-amber-200"
              }`}
            >
              {edge.fareLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {journey.committedCount > 0 && (
            <button
              type="button"
              onClick={onUndoCommit}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/90 hover:bg-slate-800 px-2 py-1 text-[11px] font-bold text-slate-300 transition"
            >
              <RotateCcw className="w-3 h-3" />
              Undo
            </button>
          )}

          {stage.index > 0 || branch.status === "missed" ? (
            <button
              type="button"
              onClick={onForkNow}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-400/50 bg-amber-500/15 hover:bg-amber-500/25 px-2.5 py-1 text-[11px] font-extrabold text-amber-200 transition"
            >
              <GitFork className="w-3 h-3" />
              Fork from {stage.node.name}
            </button>
          ) : null}

          {!isBoardedAll && branch.status !== "missed" && (
            <button
              type="button"
              onClick={() => onCommitEdge(edge.id)}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 px-2.5 py-1 text-[11px] font-black text-slate-950 shadow transition"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              I&apos;m on this
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
