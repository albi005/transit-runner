import type { JourneyNode, Place } from "@commute/shared";
import { useAtom, useAtomMount, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  Activity,
  ArrowLeftRight,
  CalendarClock,
  Check,
  CloudRain,
  GitFork,
  GraduationCap,
  Link2,
  Map as MapIcon,
  MapPin,
  Maximize2,
  Minimize2,
  Navigation,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Sun,
  Ticket,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { CorridorLiveMap } from "./components/CorridorLiveMap.js";
import { DecisionGraphPanel } from "./components/DecisionGraphPanel.js";
import { NextMoveHud } from "./components/NextMoveHud.js";
import { PlacePickerModal } from "./components/PlacePickerModal.js";
import { ProfilePanel } from "./components/ProfilePanel.js";
import { RadarTelemetryView } from "./components/RadarTelemetryView.js";
import {
  activeForkOriginAtom,
  activeJourneyAtom,
  activeTabAtom,
  chosenEdgeByNodeAtom,
  committedEdgeIdsAtom,
  currentPlanAtom,
  destinationAtom,
  focusedNodeIdAtom,
  gpsEnabledAtom,
  gpsErrorAtom,
  gpsPointAtom,
  gpsWatcherAtom,
  hoveredEdgeIdAtom,
  mapDropForkModeAtom,
  originAtom,
  placePickerSlotAtom,
  planDateAtom,
  planTimeAtom,
  profileAtom,
  profileOpenAtom,
  publicPresetsAtom,
  queryModeAtom,
  refreshNonceAtom,
  savedPlacesAtom,
  serverConfigBootstrapAtom,
  showAllVehiclesAtom,
  showBubiOnMapAtom,
  sseStateAtom,
  sseSubscriptionAtom,
  statusResultAtom,
  telemetryResultAtom,
  vehiclesResultAtom,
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

  const [queryMode, setQueryMode] = useAtom(queryModeAtom);
  const [planDate, setPlanDate] = useAtom(planDateAtom);
  const [planTime, setPlanTime] = useAtom(planTimeAtom);
  const [activeTab, setActiveTab] = useAtom(activeTabAtom);
  const [profileOpen, setProfileOpen] = useAtom(profileOpenAtom);
  const [profile, setProfile] = useAtom(profileAtom);
  const [gpsEnabled, setGpsEnabled] = useAtom(gpsEnabledAtom);
  const [refreshNonce, setRefreshNonce] = useAtom(refreshNonceAtom);

  // Interactive Forking & Spatial Map State
  const [chosenEdgeByNode, setChosenEdgeByNode] = useAtom(chosenEdgeByNodeAtom);
  const [committedEdgeIds, setCommittedEdgeIds] = useAtom(committedEdgeIdsAtom);
  const [hoveredEdgeId, setHoveredEdgeId] = useAtom(hoveredEdgeIdAtom);
  const [focusedNodeId, setFocusedNodeId] = useAtom(focusedNodeIdAtom);
  const [activeForkOrigin, setActiveForkOrigin] = useAtom(activeForkOriginAtom);
  const [dropForkMode, setDropForkMode] = useAtom(mapDropForkModeAtom);
  const [showAllVehicles, setShowAllVehicles] = useAtom(showAllVehiclesAtom);
  const [showBubiOnMap, setShowBubiOnMap] = useAtom(showBubiOnMapAtom);

  const [copiedLink, setCopiedLink] = useState(false);
  const [mobileMapExpanded, setMobileMapExpanded] = useState(false);

  const gpsPoint = useAtomValue(gpsPointAtom);
  const gpsError = useAtomValue(gpsErrorAtom);
  const sseState = useAtomValue(sseStateAtom);
  const { plan, isLoading, fromCache, error } = useAtomValue(currentPlanAtom);
  const journey = useAtomValue(activeJourneyAtom);
  const statusRes = useAtomValue(statusResultAtom);
  const telemetryRes = useAtomValue(telemetryResultAtom);
  const vehiclesRes = useAtomValue(vehiclesResultAtom);

  const statusData = AsyncResult.isSuccess(statusRes) ? statusRes.value.data : null;
  const telemetryData = AsyncResult.isSuccess(telemetryRes) ? telemetryRes.value : null;
  const vehicles = AsyncResult.isSuccess(vehiclesRes) ? vehiclesRes.value.vehicles : [];

  const isLive = queryMode === "live";
  const weather = plan?.weather ?? statusData?.weather ?? null;

  const resetJourneySelections = () => {
    setChosenEdgeByNode({});
    setCommittedEdgeIds([]);
    setFocusedNodeId(null);
    setHoveredEdgeId(null);
  };

  const swapPlaces = () => {
    setActiveForkOrigin(null);
    resetJourneySelections();
    const prevOrigin = origin;
    setOrigin(destination);
    setDestination(prevOrigin);
  };

  const handleSelectPlace = (place: Place) => {
    setActiveForkOrigin(null);
    resetJourneySelections();
    if (pickerSlot === "origin") setOrigin(place);
    if (pickerSlot === "destination") setDestination(place);
    setPickerSlot(null);
  };

  const handleSelectBranch = (nodeId: string, edgeId: string) => {
    setChosenEdgeByNode({
      ...chosenEdgeByNode,
      [nodeId]: edgeId,
    });
  };

  const handleCommitEdge = (edgeId: string) => {
    if (committedEdgeIds.includes(edgeId)) return;
    setCommittedEdgeIds([...committedEdgeIds, edgeId]);
  };

  const handleUndoCommit = () => {
    setCommittedEdgeIds(committedEdgeIds.slice(0, -1));
  };

  const handleForkFromNode = (node: JourneyNode, atTimeMs: number | null) => {
    setDropForkMode(false);
    resetJourneySelections();
    setActiveForkOrigin({
      place: {
        id: `fork-${node.id}`,
        name: node.name,
        shortName: node.name,
        lat: node.lat,
        lon: node.lon,
      },
      label: node.name,
      departAfterMs: atTimeMs,
    });
  };

  const handleForkFromCoords = (lat: number, lon: number, label?: string) => {
    setDropForkMode(false);
    resetJourneySelections();
    const short = label || `Map Fork (${lat.toFixed(3)}, ${lon.toFixed(3)})`;
    setActiveForkOrigin({
      place: {
        id: `fork-map-${lat.toFixed(4)}-${lon.toFixed(4)}`,
        name: short,
        shortName: short,
        lat,
        lon,
      },
      label: short,
      departAfterMs: null,
    });
  };

  const handleClearFork = () => {
    setActiveForkOrigin(null);
    resetJourneySelections();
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

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col bg-[#070B14] text-slate-100">
      {/* Compact Spatial Top Header */}
      <header className="shrink-0 border-b border-slate-800/80 bg-[#070B14]/95 backdrop-blur-md px-3 sm:px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Brand + Live Status */}
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-500 text-slate-950 shadow-lg shadow-emerald-500/20">
              <Zap className="w-4 h-4 fill-slate-950" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-black tracking-tight text-white leading-none">
                  Transit Runner
                </h1>
                <span
                  title={
                    plan?.engineStats.localStopsCount
                      ? `${plan.engineStats.localStopsCount.toLocaleString()} local GTFS stops · ${(plan.engineStats.localTripsCount ?? 0).toLocaleString()} trips · ${plan.engineStats.rtPatchedTrips ?? 0} live GTFS-RT patched${plan.engineStats.regionalTripsHydrated ? ` · ${plan.engineStats.regionalTripsHydrated} regional trips` : ""}`
                      : undefined
                  }
                  className="hidden sm:inline-flex items-center gap-1 rounded-full bg-slate-900 border border-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-300"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      sseState === "live"
                        ? plan?.engineStats.engineMode === "emma-fallback"
                          ? "bg-amber-400"
                          : "bg-emerald-400 animate-pulse"
                        : sseState === "offline"
                          ? "bg-rose-400"
                          : "bg-amber-400"
                    }`}
                  />
                  {sseState === "offline"
                    ? "OFFLINE"
                    : plan?.engineStats.engineMode === "rust-raptor-cached"
                      ? `RUST CACHE · ${plan.engineStats.computeMs}ms`
                      : plan?.engineStats.engineMode === "rust-raptor"
                        ? `RUST McRAPTOR · ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                        : plan?.engineStats.engineMode === "rust-raptor+regional"
                          ? `RUST+REG · ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                          : plan?.engineStats.engineMode === "local-raptor"
                            ? `LOCAL McRAPTOR · ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                            : plan?.engineStats.engineMode === "local-raptor+regional"
                              ? `McRAPTOR+REG · ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                              : plan?.engineStats.engineMode === "emma-fallback"
                                ? `FALLBACK · ${plan.engineStats.computeMs}ms`
                                : sseState === "live"
                                  ? "LIVE"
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
          </div>

          {/* Right Global Controls */}
          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded-xl border border-slate-800 bg-slate-900/90 p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab("canvas")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                  activeTab === "canvas"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <MapIcon className="w-3.5 h-3.5" />
                Live Graph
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
              title="Copy bookmarkable commute URL"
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
              title="Runner & Ticket Profile"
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
              title="Force live refresh"
              className="rounded-xl border border-slate-800 bg-slate-900/90 p-1.5 text-slate-300 hover:border-slate-700 hover:text-white transition"
            >
              <RefreshCw
                className={`w-4 h-4 ${isLoading ? "animate-spin text-emerald-400" : ""}`}
              />
            </button>
          </div>
        </div>
      </header>

      {/* Collapsible Runner & Ticket Profile Drawer */}
      {profileOpen && (
        <div className="shrink-0 border-b border-slate-800/80 bg-[#070B14] px-3 sm:px-4 py-3">
          <div className="mx-auto max-w-4xl">
            <ProfilePanel profile={profile} onChange={setProfile} />
          </div>
        </div>
      )}

      {/* Main Content */}
      {activeTab === "radar" ? (
        <main className="flex-1 overflow-y-auto px-3 sm:px-5 py-4">
          <div className="mx-auto max-w-3xl">
            <RadarTelemetryView status={statusData} telemetry={telemetryData} />
          </div>
        </main>
      ) : (
        <main className="flex-1 min-h-0 flex flex-col lg:grid lg:grid-cols-[minmax(400px,45%)_1fr] gap-3 p-3">
          {/* LIVE INTERACTIVE MAP (Top on Mobile, Right Full-Height on Desktop!) */}
          <div
            className={`relative order-1 lg:order-2 transition-all ${
              mobileMapExpanded ? "h-[66vh]" : "h-[38vh]"
            } lg:h-full min-h-[260px]`}
          >
            <CorridorLiveMap
              graph={plan?.graph ?? null}
              activeEdgeIds={journey?.activeEdgeIds ?? new Set()}
              activeNodeIds={journey?.activeNodeIds ?? new Set()}
              hoveredEdgeId={hoveredEdgeId}
              focusedNodeId={focusedNodeId}
              vehicles={vehicles}
              bubiDocks={plan?.bubiDocks ?? statusData?.bubiDocks ?? []}
              gps={gpsEnabled ? gpsPoint : null}
              dropForkMode={dropForkMode}
              showAllVehicles={showAllVehicles}
              showBubi={showBubiOnMap}
              onToggleDropFork={() => setDropForkMode(!dropForkMode)}
              onToggleAllVehicles={() => setShowAllVehicles(!showAllVehicles)}
              onToggleBubi={() => setShowBubiOnMap(!showBubiOnMap)}
              onSelectEdge={handleSelectBranch}
              onHoverEdge={setHoveredEdgeId}
              onSelectNode={(node) => {
                setFocusedNodeId(node.id);
              }}
              onForkFromCoords={handleForkFromCoords}
            />

            {/* Mobile map height toggle */}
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

          {/* LEFT COCKPIT: Place Controls + Next Move HUD + Interactive Forking Decision Tree */}
          <div className="order-2 lg:order-1 flex flex-col min-h-0 lg:overflow-y-auto space-y-3 pr-0.5">
            {/* Offline Banner */}
            {(fromCache || sseState === "offline") && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
                <div className="flex items-center gap-2">
                  <WifiOff className="w-3.5 h-3.5 shrink-0" />
                  <span>Offline cache active — local countdowns &amp; GPS keep ticking.</span>
                </div>
                {error && <span className="text-[10px] opacity-75 truncate max-w-[120px]">{error}</span>}
              </div>
            )}

            {/* Active Mid-Trip Fork Banner */}
            {activeForkOrigin && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-400/50 bg-amber-500/12 px-3 py-2 text-xs text-amber-100">
                <div className="flex items-center gap-2 min-w-0">
                  <GitFork className="w-4 h-4 text-amber-400 shrink-0" />
                  <span className="truncate">
                    Forked live from <strong className="text-white">{activeForkOrigin.label}</strong>
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleClearFork}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 px-2 py-0.5 text-[11px] font-bold text-amber-200 shrink-0 transition"
                >
                  <X className="w-3 h-3" />
                  Reset
                </button>
              </div>
            )}

            {/* Compact Place + Time + Pass Control Card */}
            <section className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-2.5 space-y-2">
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
                        {activeForkOrigin ? activeForkOrigin.label : origin.shortName}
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
                  title="Live GPS Pace Lock"
                  className={`flex flex-col items-center justify-center rounded-xl border px-2.5 py-1 text-[10px] font-bold transition shrink-0 ${
                    gpsEnabled
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                      : "border-slate-800 bg-slate-950/75 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <Navigation className={`w-3.5 h-3.5 ${gpsEnabled ? "fill-emerald-400/30" : ""}`} />
                  <span>
                    {gpsEnabled
                      ? gpsPoint
                        ? `±${gpsPoint.accuracyMeters ?? 10}m`
                        : "Lock"
                      : "GPS"}
                  </span>
                </button>
              </div>

              {gpsError && <div className="text-[11px] text-rose-300 px-1">GPS: {gpsError}</div>}

              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950/80 p-0.5">
                    <button
                      type="button"
                      onClick={() => setQueryMode("live")}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                        isLive
                          ? "bg-emerald-500 text-slate-950"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <Radio className="w-3 h-3" />
                      LIVE
                    </button>
                    <button
                      type="button"
                      onClick={() => setQueryMode(queryMode === "live" ? "depart" : queryMode)}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                        !isLive
                          ? "bg-indigo-500 text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <CalendarClock className="w-3 h-3" />
                      Plan
                    </button>
                  </div>

                  {!isLive && (
                    <>
                      <button
                        type="button"
                        onClick={() => setQueryMode(queryMode === "depart" ? "arrive" : "depart")}
                        className="rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] font-bold text-indigo-200"
                      >
                        {queryMode === "depart" ? "Dep" : "Arr"}
                      </button>
                      <input
                        type="date"
                        value={planDate}
                        onChange={(e) => e.target.value && setPlanDate(e.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] font-mono text-white"
                      />
                      <input
                        type="time"
                        value={planTime}
                        onChange={(e) => e.target.value && setPlanTime(e.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] font-mono text-white"
                      />
                    </>
                  )}
                </div>

                {/* One-tap Hungary Pass & Student Card pills */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({ ...profile, hasHungaryPass: !profile.hasHungaryPass })
                    }
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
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
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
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

            {/* Next Move Live Tactical HUD */}
            {journey ? (
              <>
                <NextMoveHud
                  journey={journey}
                  isLive={isLive}
                  gpsActive={gpsEnabled && gpsPoint !== null}
                  onCommitEdge={handleCommitEdge}
                  onUndoCommit={handleUndoCommit}
                  onForkNow={() => {
                    const st = journey.currentDecisionStage;
                    if (st) handleForkFromNode(st.node, null);
                  }}
                />

                {/* Interactive Forking Decision Tree */}
                <section className="rounded-2xl border border-slate-800/90 bg-slate-900/55 p-3">
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-1.5">
                      <GitFork className="w-3.5 h-3.5 text-emerald-400" />
                      <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-200">
                        Live Decision Graph
                      </h2>
                    </div>
                    {plan && (
                      <span className="text-[10px] font-mono text-slate-500 tabular-nums">
                        {plan.graph.nodes.length} nodes · {plan.graph.edges.length} branches ·{" "}
                        {plan.engineStats.engineMode === "rust-raptor-cached"
                          ? `cached ${plan.engineStats.computeMs}ms`
                          : plan.engineStats.engineMode === "rust-raptor"
                            ? `rust ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                            : plan.engineStats.engineMode === "rust-raptor+regional"
                              ? `rust+reg ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                              : plan.engineStats.engineMode === "local-raptor"
                                ? `local ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                                : plan.engineStats.engineMode === "local-raptor+regional"
                                  ? `local+reg ${plan.engineStats.raptorMs ?? plan.engineStats.computeMs}ms`
                                  : `${plan.engineStats.computeMs}ms`}
                      </span>
                    )}
                  </div>

                  <DecisionGraphPanel
                    journey={journey}
                    isLive={isLive}
                    hoveredEdgeId={hoveredEdgeId}
                    focusedNodeId={focusedNodeId}
                    destinationName={destination.shortName}
                    onSelectBranch={handleSelectBranch}
                    onHoverEdge={setHoveredEdgeId}
                    onFocusNode={setFocusedNodeId}
                    onForkFromNode={handleForkFromNode}
                    onCommitEdge={handleCommitEdge}
                  />
                </section>
              </>
            ) : (
              <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
                {isLoading
                  ? "Building live forking decision graph…"
                  : "No live branches found for this window."}
              </div>
            )}
          </div>
        </main>
      )}

      {/* Place Picker Modal */}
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
