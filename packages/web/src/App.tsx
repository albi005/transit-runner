import type { Place } from "@commute/shared";
import { useAtom, useAtomMount, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  Activity,
  ArrowLeftRight,
  Bike,
  Briefcase,
  Check,
  Clock,
  CloudRain,
  Footprints,
  GraduationCap,
  Link2,
  MapPin,
  Maximize2,
  Minimize2,
  Navigation,
  RefreshCw,
  SlidersHorizontal,
  Sun,
  Ticket,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { PlacePickerModal } from "./components/PlacePickerModal.js";
import { ProfilePanel } from "./components/ProfilePanel.js";
import { RadarTelemetryView } from "./components/RadarTelemetryView.js";
import { ScheduleLiveMap } from "./components/ScheduleLiveMap.js";
import { ScheduleSolutionsList } from "./components/ScheduleSolutionsList.js";
import {
  type MaxPaceMode,
  activeTabAtom,
  cspAllowBubiAtom,
  cspHorizonSecAtom,
  cspMaxPaceModeAtom,
  currentScheduleAtom,
  destinationAtom,
  gpsEnabledAtom,
  gpsErrorAtom,
  gpsPointAtom,
  gpsWatcherAtom,
  originAtom,
  placePickerSlotAtom,
  profileAtom,
  profileOpenAtom,
  publicPresetsAtom,
  refreshNonceAtom,
  savedPlacesAtom,
  selectedSolutionIdAtom,
  serverConfigBootstrapAtom,
  sseStateAtom,
  sseSubscriptionAtom,
  statusResultAtom,
  telemetryResultAtom,
} from "./effect/atoms.js";

export function App() {
  useAtomMount(serverConfigBootstrapAtom);
  useAtomMount(sseSubscriptionAtom);
  useAtomMount(gpsWatcherAtom);

  const [origin, setOrigin] = useAtom(originAtom);
  const [destination, setDestination] = useAtom(destinationAtom);
  const [savedPlaces, setSavedPlaces] = useAtom(savedPlacesAtom);
  const publicPresets = useAtomValue(publicPresetsAtom);
  const [pickerSlot, setPickerSlot] = useAtom(placePickerSlotAtom);

  const [activeTab, setActiveTab] = useAtom(activeTabAtom);
  const [profileOpen, setProfileOpen] = useAtom(profileOpenAtom);
  const [profile, setProfile] = useAtom(profileAtom);
  const [gpsEnabled, setGpsEnabled] = useAtom(gpsEnabledAtom);
  const [refreshNonce, setRefreshNonce] = useAtom(refreshNonceAtom);

  // CSP Solver Variable Constraints
  const [allowBubi, setAllowBubi] = useAtom(cspAllowBubiAtom);
  const [maxPaceMode, setMaxPaceMode] = useAtom(cspMaxPaceModeAtom);
  const [horizonSec, setHorizonSec] = useAtom(cspHorizonSecAtom);
  const [selectedSolutionId, setSelectedSolutionId] = useAtom(selectedSolutionIdAtom);

  const [copiedLink, setCopiedLink] = useState(false);
  const [mobileMapExpanded, setMobileMapExpanded] = useState(false);

  const gpsPoint = useAtomValue(gpsPointAtom);
  const gpsError = useAtomValue(gpsErrorAtom);
  const sseState = useAtomValue(sseStateAtom);
  const { schedule, isLoading, error } = useAtomValue(currentScheduleAtom);
  const statusRes = useAtomValue(statusResultAtom);
  const telemetryRes = useAtomValue(telemetryResultAtom);

  const statusData = AsyncResult.isSuccess(statusRes) ? statusRes.value.data : null;
  const telemetryData = AsyncResult.isSuccess(telemetryRes) ? telemetryRes.value : null;
  const weather = schedule?.weather ?? statusData?.weather ?? null;

  const solutions = schedule?.solutions ?? [];
  const selectedSolution =
    solutions.find((s) => s.id === selectedSolutionId) ?? solutions[0] ?? null;

  const swapPlaces = () => {
    setSelectedSolutionId(null);
    const prev = origin;
    setOrigin(destination);
    setDestination(prev);
  };

  const handleSelectPlace = (place: Place) => {
    setSelectedSolutionId(null);
    if (pickerSlot === "origin") setOrigin(place);
    if (pickerSlot === "destination") setDestination(place);
    setPickerSlot(null);
  };

  const handleSavePlace = (place: Place) => {
    if (savedPlaces.some((p) => p.id === place.id)) return;
    setSavedPlaces([place, ...savedPlaces].slice(0, 12));
  };

  const handleRemoveSaved = (id: string) => {
    setSavedPlaces(savedPlaces.filter((p) => p.id !== id));
  };

  const copyShareUrl = () => {
    const params = new URLSearchParams({
      fromLat: origin.lat.toFixed(6),
      fromLon: origin.lon.toFixed(6),
      fromName: origin.shortName,
      toLat: destination.lat.toFixed(6),
      toLon: destination.lon.toFixed(6),
      toName: destination.shortName,
    });
    const url = `${window.location.origin}${window.location.pathname}?${params.toString()}`;
    navigator.clipboard?.writeText(url).catch(() => {});
    window.history.replaceState(null, "", `?${params.toString()}`);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const paceOptions: ReadonlyArray<{ id: MaxPaceMode; label: string }> = [
    { id: "walk", label: `Walk ${profile.walkSpeedKmh}` },
    { id: "jog", label: `Jog ${profile.jogSpeedKmh}` },
    { id: "sprint", label: `Sprint ${profile.maxSprintKmh}` },
  ];

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col bg-[#070B14] text-slate-100">
      {/* Compact Header */}
      <header className="shrink-0 border-b border-slate-800/80 bg-[#070B14]/95 backdrop-blur-md px-3 sm:px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-500 text-slate-950 shadow-lg shadow-emerald-500/20">
              <Zap className="w-4 h-4 fill-slate-950" />
            </div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-black tracking-tight text-white leading-none">
                Transit Runner
              </h1>
              <span
                title={
                  schedule
                    ? `${schedule.solverStats.localStopsCount.toLocaleString()} stops · ${schedule.solverStats.rtPatchedTrips} live GTFS-RT patched · ${schedule.solverStats.departureEventsScanned} events scanned`
                    : undefined
                }
                className="hidden sm:inline-flex items-center gap-1 rounded-full bg-slate-900 border border-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-300 tabular-nums"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    sseState === "offline"
                      ? "bg-rose-400"
                      : schedule?.solverStats.engineMode === "emma-fallback"
                        ? "bg-amber-400"
                        : "bg-emerald-400 animate-pulse"
                  }`}
                />
                {schedule
                  ? schedule.solverStats.engineMode === "rust-raptor-cached"
                    ? `CSP CACHE · ${schedule.solverStats.computeMs}ms`
                    : `RUST CSP · ${schedule.solverStats.solveMs}ms`
                  : "SYNC"}
              </span>
              {weather && (
                <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-slate-400">
                  {weather.origin.isRaining || weather.destination.isRaining ? (
                    <CloudRain className="w-3 h-3 text-sky-400" />
                  ) : (
                    <Sun className="w-3 h-3 text-amber-300" />
                  )}
                  {weather.origin.tempC}° / {weather.destination.tempC}°
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded-xl border border-slate-800 bg-slate-900/90 p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab("schedule")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                  activeTab === "schedule"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Clock className="w-3.5 h-3.5" />
                Leave Now
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("radar")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                  activeTab === "radar"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Activity className="w-3.5 h-3.5" />
                Telemetry
              </button>
            </div>

            <button
              type="button"
              onClick={copyShareUrl}
              title="Copy bookmarkable route URL"
              className="rounded-xl border border-slate-800 bg-slate-900/90 p-1.5 text-slate-300 hover:border-slate-700 hover:text-white transition"
            >
              {copiedLink ? (
                <Check className="w-4 h-4 text-emerald-400" />
              ) : (
                <Link2 className="w-4 h-4" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setProfileOpen(!profileOpen)}
              title="Speed & Ticket Profile"
              className={`rounded-xl border p-1.5 transition ${
                profileOpen
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                  : "border-slate-800 bg-slate-900/90 text-slate-300 hover:border-slate-700"
              }`}
            >
              <SlidersHorizontal className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setRefreshNonce(refreshNonce + 1)}
              title="Re-solve now"
              className="rounded-xl border border-slate-800 bg-slate-900/90 p-1.5 text-slate-300 hover:border-slate-700 hover:text-white transition"
            >
              <RefreshCw
                className={`w-4 h-4 ${isLoading ? "animate-spin text-emerald-400" : ""}`}
              />
            </button>
          </div>
        </div>
      </header>

      {/* Collapsible Speed & Pass Settings Drawer */}
      {profileOpen && (
        <div className="shrink-0 border-b border-slate-800/80 bg-[#070B14] px-3 sm:px-4 py-3">
          <div className="mx-auto max-w-4xl">
            <ProfilePanel profile={profile} onChange={setProfile} />
          </div>
        </div>
      )}

      {/* Main View */}
      {activeTab === "radar" ? (
        <main className="flex-1 overflow-y-auto px-3 sm:px-5 py-4">
          <div className="mx-auto max-w-3xl">
            <RadarTelemetryView status={statusData} telemetry={telemetryData} />
          </div>
        </main>
      ) : (
        <main className="flex-1 min-h-0 flex flex-col lg:grid lg:grid-cols-[minmax(410px,46%)_1fr] gap-3 p-3">
          {/* Map */}
          <div
            className={`relative order-1 lg:order-2 transition-all ${
              mobileMapExpanded ? "h-[64vh]" : "h-[34vh]"
            } lg:h-full min-h-[240px]`}
          >
            <ScheduleLiveMap
              origin={origin}
              destination={destination}
              solutions={solutions}
              selectedSolution={selectedSolution}
              bubiDocks={schedule?.bubiDocks ?? statusData?.bubiDocks ?? []}
              showBubi={allowBubi}
              gps={gpsEnabled ? gpsPoint : null}
            />

            <button
              type="button"
              onClick={() => setMobileMapExpanded(!mobileMapExpanded)}
              className="lg:hidden absolute bottom-2.5 left-2.5 inline-flex items-center gap-1 rounded-xl border border-slate-700/80 bg-slate-950/85 px-2.5 py-1.5 text-[11px] font-bold text-slate-200 backdrop-blur-md shadow"
            >
              {mobileMapExpanded ? (
                <>
                  <Minimize2 className="w-3.5 h-3.5" />
                  Compact Map
                </>
              ) : (
                <>
                  <Maximize2 className="w-3.5 h-3.5" />
                  Expand Map
                </>
              )}
            </button>
          </div>

          {/* Left Column: Place + CSP Variables + Ordered Solutions */}
          <div className="order-2 lg:order-1 flex flex-col min-h-0 lg:overflow-y-auto space-y-3 pr-0.5">
            {error && (
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                {error}
              </div>
            )}

            {/* Origin / Dest + CSP Variable Controls */}
            <section className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-2.5 space-y-2.5">
              {/* Places row */}
              <div className="flex items-stretch gap-1.5">
                <div className="flex-1 grid grid-cols-2 gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => setPickerSlot("origin")}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950/75 hover:border-emerald-500/50 px-2.5 py-1.5 text-left transition min-w-0"
                  >
                    <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[9px] font-bold uppercase tracking-wider text-slate-500">
                        From
                      </div>
                      <div className="text-xs font-extrabold text-white truncate">
                        {origin.shortName}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPickerSlot("destination")}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950/75 hover:border-cyan-500/50 px-2.5 py-1.5 text-left transition min-w-0"
                  >
                    <MapPin className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[9px] font-bold uppercase tracking-wider text-slate-500">
                        To
                      </div>
                      <div className="text-xs font-extrabold text-white truncate">
                        {destination.shortName}
                      </div>
                    </div>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={swapPlaces}
                  title="Swap Origin & Destination"
                  className="flex items-center justify-center rounded-xl border border-slate-800 bg-slate-950/75 hover:border-emerald-500/50 hover:text-emerald-300 px-2 text-slate-300 transition shrink-0"
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => setGpsEnabled(!gpsEnabled)}
                  title="Use live GPS location"
                  className={`flex flex-col items-center justify-center rounded-xl border px-2.5 py-1 text-[10px] font-bold transition shrink-0 ${
                    gpsEnabled
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                      : "border-slate-800 bg-slate-950/75 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <Navigation
                    className={`w-3.5 h-3.5 ${gpsEnabled ? "fill-emerald-400/30" : ""}`}
                  />
                  <span>{gpsEnabled ? (gpsPoint ? `±${gpsPoint.accuracyMeters ?? 10}m` : "Lock") : "GPS"}</span>
                </button>
              </div>

              {gpsError && <div className="text-[11px] text-rose-300 px-1">GPS: {gpsError}</div>}

              {/* CSP Variable Controls: Walking Speed + MOL Bubi + Horizon + Passes */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {/* Max Pace Variable */}
                <div className="inline-flex items-center rounded-xl border border-slate-800 bg-slate-950/80 p-0.5">
                  <Footprints className="w-3.5 h-3.5 text-slate-500 ml-1.5 mr-1 shrink-0" />
                  {paceOptions.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setSelectedSolutionId(null);
                        setMaxPaceMode(opt.id);
                      }}
                      className={`rounded-lg px-2 py-1 text-[11px] font-bold transition ${
                        maxPaceMode === opt.id
                          ? opt.id === "sprint"
                            ? "bg-rose-500 text-white"
                            : opt.id === "jog"
                              ? "bg-amber-500 text-slate-950"
                              : "bg-emerald-500 text-slate-950"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {/* Bubi Variable (No Bag vs Bag) */}
                <button
                  type="button"
                  onClick={() => {
                    setSelectedSolutionId(null);
                    setAllowBubi(!allowBubi);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-bold transition ${
                    allowBubi
                      ? "border-lime-500/50 bg-lime-500/15 text-lime-200"
                      : "border-slate-700 bg-slate-950/80 text-slate-300"
                  }`}
                >
                  {allowBubi ? (
                    <>
                      <Bike className="w-3.5 h-3.5 text-lime-300" />
                      Bubi OK
                    </>
                  ) : (
                    <>
                      <Briefcase className="w-3.5 h-3.5 text-slate-400" />
                      No Bubi (Bag)
                    </>
                  )}
                </button>
              </div>

              {/* Secondary Strip: Horizon + Passes */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 border-t border-slate-800/60">
                <div className="inline-flex items-center gap-1">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mr-1">
                    Window
                  </span>
                  {[3600, 7200].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => {
                        setSelectedSolutionId(null);
                        setHorizonSec(sec);
                      }}
                      className={`rounded-lg border px-2 py-0.5 text-[11px] font-bold transition ${
                        horizonSec === sec
                          ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                          : "border-slate-800 bg-slate-950/70 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {sec / 3600}h
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({ ...profile, hasHungaryPass: !profile.hasHungaryPass })
                    }
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-bold transition ${
                      profile.hasHungaryPass
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-800 bg-slate-950/70 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <Ticket className="w-3 h-3" />
                    HU Pass
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({ ...profile, hasStudentCard: !profile.hasStudentCard })
                    }
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-bold transition ${
                      profile.hasStudentCard
                        ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                        : "border-slate-800 bg-slate-950/70 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <GraduationCap className="w-3.5 h-3.5" />
                    Student
                  </button>
                </div>
              </div>
            </section>

            {/* Ordered CSP Solution List */}
            <ScheduleSolutionsList
              schedule={schedule}
              isLoading={isLoading}
              selectedId={selectedSolution?.id ?? null}
              onSelect={setSelectedSolutionId}
            />
          </div>
        </main>
      )}

      {pickerSlot && (
        <PlacePickerModal
          slot={pickerSlot}
          currentPlace={pickerSlot === "origin" ? origin : destination}
          savedPlaces={savedPlaces}
          publicPresets={publicPresets}
          liveGps={gpsPoint}
          onSelect={handleSelectPlace}
          onSavePlace={handleSavePlace}
          onRemoveSaved={handleRemoveSaved}
          onClose={() => setPickerSlot(null)}
        />
      )}
    </div>
  );
}
