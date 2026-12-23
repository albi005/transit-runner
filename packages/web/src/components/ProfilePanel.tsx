import { DEFAULT_USER_PROFILE, type UserProfile } from "@commute/shared";
import { RotateCcw, SlidersHorizontal } from "lucide-react";

interface ProfilePanelProps {
  readonly profile: UserProfile;
  readonly onChange: (next: UserProfile) => void;
}

export function ProfilePanel({ profile, onChange }: ProfilePanelProps) {
  const update = <K extends keyof UserProfile>(key: K, value: UserProfile[K]) => {
    onChange({ ...profile, [key]: value });
  };

  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/90 p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="w-4 h-4 text-emerald-400" />
          <h3 className="text-sm font-bold text-white">Runner & Routing Profile</h3>
          <span className="text-[11px] text-slate-400">Re-routes live in &lt;10ms</span>
        </div>
        <button
          type="button"
          onClick={() => onChange(DEFAULT_USER_PROFILE)}
          className="inline-flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 px-2 py-1 text-xs text-slate-300 transition"
        >
          <RotateCcw className="w-3 h-3" />
          Reset
        </button>
      </div>

      {/* Speed Sliders */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <label className="block space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="text-slate-300 font-medium">Walk speed</span>
            <span className="font-mono font-bold text-emerald-300 tabular-nums">
              {profile.walkSpeedKmh.toFixed(1)} km/h
            </span>
          </div>
          <input
            type="range"
            min={3.5}
            max={7.0}
            step={0.2}
            value={profile.walkSpeedKmh}
            onChange={(e) => update("walkSpeedKmh", Number(e.target.value))}
            className="w-full"
          />
        </label>

        <label className="block space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="text-slate-300 font-medium">Max sprint unlock</span>
            <span className="font-mono font-bold text-orange-300 tabular-nums">
              {profile.maxSprintKmh.toFixed(1)} km/h
            </span>
          </div>
          <input
            type="range"
            min={7.0}
            max={16.5}
            step={0.5}
            value={profile.maxSprintKmh}
            onChange={(e) => update("maxSprintKmh", Number(e.target.value))}
            className="w-full"
          />
        </label>

        <label className="block space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="text-slate-300 font-medium">Transfer agility</span>
            <span className="font-mono font-bold text-sky-300 tabular-nums">
              {profile.transferPaceFactor <= 0.85
                ? "Fast"
                : profile.transferPaceFactor >= 1.2
                  ? "Relaxed"
                  : "Standard"}{" "}
              ({Math.round(profile.transferPaceFactor * 100)}%)
            </span>
          </div>
          <input
            type="range"
            min={0.7}
            max={1.4}
            step={0.05}
            value={profile.transferPaceFactor}
            onChange={(e) => update("transferPaceFactor", Number(e.target.value))}
            className="w-full"
          />
        </label>
      </div>

      {/* Passes & Discounts (MÁV ELVIRA live pricing) */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
          Passes &amp; Fare Discounts
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => update("hasHungaryPass", !profile.hasHungaryPass)}
            className={`rounded-xl border p-2.5 text-left transition ${
              profile.hasHungaryPass
                ? "border-emerald-500/60 bg-emerald-500/15 text-white"
                : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold">Hungary Pass (Országbérlet)</span>
              <span
                className={`h-2 w-2 rounded-full ${
                  profile.hasHungaryPass ? "bg-emerald-400" : "bg-slate-700"
                }`}
              />
            </div>
            <div className="mt-0.5 text-[10px] text-slate-400">
              0 Ft on BKK, Volán &amp; non-IC rail · Seat reservation only on IC
            </div>
          </button>

          <button
            type="button"
            onClick={() => update("hasStudentCard", !profile.hasStudentCard)}
            className={`rounded-xl border p-2.5 text-left transition ${
              profile.hasStudentCard
                ? "border-sky-500/60 bg-sky-500/15 text-white"
                : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold">Student Card (Diák / 14–25)</span>
              <span
                className={`h-2 w-2 rounded-full ${
                  profile.hasStudentCard ? "bg-sky-400" : "bg-slate-700"
                }`}
              />
            </div>
            <div className="mt-0.5 text-[10px] text-slate-400">
              50% off single rail tickets (or Student Országbérlet with pass)
            </div>
          </button>
        </div>
      </div>

      {/* Mode & Preference Toggles */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {(
          [
            { key: "allowBubi", label: "MOL Bubi + Rail", desc: "Bike-share feeders" },
            { key: "allowRunUnlocks", label: "Run Unlocks", desc: "Catch earlier transit" },
            {
              key: "preferNoReservation",
              label: profile.hasHungaryPass ? "Free with Pass" : "Avoid IC Res",
              desc: profile.hasHungaryPass ? "Skip paid IC seat res" : "Prefer non-reserved",
            },
            { key: "rainShield", label: "Rain Shield", desc: "Penalize bike & walks" },
          ] as const
        ).map((item) => {
          const active = profile[item.key];
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => update(item.key, !active)}
              className={`rounded-xl border p-2.5 text-left transition ${
                active
                  ? "border-emerald-500/50 bg-emerald-500/12 text-white"
                  : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold">{item.label}</span>
                <span
                  className={`h-2 w-2 rounded-full ${active ? "bg-emerald-400" : "bg-slate-700"}`}
                />
              </div>
              <div className="mt-0.5 text-[10px] text-slate-400">{item.desc}</div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
