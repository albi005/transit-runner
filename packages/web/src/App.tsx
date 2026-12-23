import type { Place } from "@commute/shared";
import { useAtom, useAtomMount, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  Activity,
  ArrowLeftRight,
  Bike,
  CalendarClock,
  Check,
  CloudRain,
  Compass,
  Flame,
  GraduationCap,
  Link2,
  MapPin,
  Navigation,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Sun,
  Ticket,
  WifiOff,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { HeroPaceCard } from "./components/HeroPaceCard.js";
import { PlacePickerModal } from "./components/PlacePickerModal.js";
import { ProfilePanel } from "./components/ProfilePanel.js";
import { RadarTelemetryView } from "./components/RadarTelemetryView.js";
import { RouteCard } from "./components/RouteCard.js";
import {
  type RouteFilter,
  activeFilterAtom,
  activeTabAtom,
  currentPlanAtom,
  destinationAtom,
  expandedRouteIdAtom,
  filteredRoutesAtom,
  gpsEnabledAtom,
  gpsErrorAtom,
  gpsPointAtom,
  gpsWatcherAtom,
  heroRouteAtom,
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
  selectedRouteIdAtom,
  serverConfigBootstrapAtom,
  sseStateAtom,
  sseSubscriptionAtom,
  statusResultAtom,
  telemetryResultAtom,
} from "./effect/atoms.js";

const FILTERS: ReadonlyArray<{ id: RouteFilter; label: string }> = [
  { id: "best", label: "Best" },
  { id: "fastest", label: "Fastest" },
  { id: "bubi", label: "MOL Bubi" },
  { id: "no-res", label: "No Seat Res" },
  { id: "least-walk", label: "Least Walk" },
  { id: "coach", label: "Direct Coach" },
];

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
  const [activeFilter, setActiveFilter] = useAtom(activeFilterAtom);
  const [activeTab, setActiveTab] = useAtom(activeTabAtom);
  const [selectedRouteId, setSelectedRouteId] = useAtom(selectedRouteIdAtom);
  const [expandedRouteId, setExpandedRouteId] = useAtom(expandedRouteIdAtom);
  const [profileOpen, setProfileOpen] = useAtom(profileOpenAtom);
  const [profile, setProfile] = useAtom(profileAtom);
  const [gpsEnabled, setGpsEnabled] = useAtom(gpsEnabledAtom);
  const [refreshNonce, setRefreshNonce] = useAtom(refreshNonceAtom);

  const [copiedLink, setCopiedLink] = useState(false);

  const gpsPoint = useAtomValue(gpsPointAtom);
  const gpsError = useAtomValue(gpsErrorAtom);
  const sseState = useAtomValue(sseStateAtom);
  const { plan, isLoading, fromCache, error } = useAtomValue(currentPlanAtom);
  const routes = useAtomValue(filteredRoutesAtom);
  const heroRoute = useAtomValue(heroRouteAtom);
  const statusRes = useAtomValue(statusResultAtom);
  const telemetryRes = useAtomValue(telemetryResultAtom);

  const statusData = AsyncResult.isSuccess(statusRes) ? statusRes.value.data : null;
  const telemetryData = AsyncResult.isSuccess(telemetryRes) ? telemetryRes.value : null;

  const isLive = queryMode === "live";
  const weather = plan?.weather ?? statusData?.weather ?? null;
  const runUnlockRoute = routes.find(
    (r) => r.itinerary.tags.includes("RUN_UNLOCK") && r.pace.urgency !== "missed",
  );
  const bubiRoute = routes.find(
    (r) => r.itinerary.tags.includes("BUBI_EXPRESS") && r.pace.urgency !== "missed",
  );
  const originBubi = (plan?.bubiDocks ?? statusData?.bubiDocks ?? [])[0];

  const swapPlaces = () => {
    setSelectedRouteId(null);
    setExpandedRouteId(null);
    const prevOrigin = origin;
    setOrigin(destination);
    setDestination(prevOrigin);
  };

  const handleSelectPlace = (place: Place) => {
    setSelectedRouteId(null);
    setExpandedRouteId(null);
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

  return (
    <div className="min-h-screen bg-[#070B14] text-slate-100 pb-14">
      <div className="mx-auto max-w-3xl px-3 sm:px-5 pt-3 sm:pt-5 space-y-3.5">
        {/* Top Command Header */}
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-500 text-slate-950 shadow-lg shadow-emerald-500/20">
              <Zap className="w-5 h-5 fill-slate-950" />
            </div>
            <div>
              <h1 className="text-base font-black tracking-tight text-white leading-none">
                Transit Runner
              </h1>
              <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-400">
                <span className="inline-flex items-center gap-1">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      sseState === "live"
                        ? "bg-emerald-400 animate-pulse"
                        : sseState === "offline"
                          ? "bg-rose-400"
                          : "bg-amber-400"
                    }`}
                  />
                  {sseState === "live"
                    ? `SSE Live${plan ? ` · ${plan.engineStats.computeMs}ms` : ""}`
                    : sseState === "offline"
                      ? "Offline Cache"
                      : "Syncing…"}
                </span>
                {weather && (
                  <span className="hidden sm:inline-flex items-center gap-1 text-slate-300">
                    ·{" "}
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

          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded-xl border border-slate-800 bg-slate-900/90 p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab("routes")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-bold transition ${
                  activeTab === "routes"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Compass className="w-3.5 h-3.5" />
                Routes
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("radar")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-bold transition ${
                  activeTab === "radar"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Activity className="w-3.5 h-3.5" />
                Radar
              </button>
            </div>

            <button
              type="button"
              onClick={copyShareUrl}
              title="Copy bookmarkable URL for these places"
              className="rounded-xl border border-slate-800 bg-slate-900/90 p-2 text-slate-300 hover:border-slate-700 hover:text-white transition"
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
              title="Runner Profile & Preferences"
              className={`rounded-xl border p-2 transition ${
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
              title="Force Refresh"
              className="rounded-xl border border-slate-800 bg-slate-900/90 p-2 text-slate-300 hover:border-slate-700 hover:text-white transition"
            >
              <RefreshCw
                className={`w-4 h-4 ${isLoading ? "animate-spin text-emerald-400" : ""}`}
              />
            </button>
          </div>
        </header>

        {/* Offline / Stale Cache Banner */}
        {(fromCache || sseState === "offline") && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>
                Showing cached routes — local countdowns &amp; GPS pace keep running offline.
              </span>
            </div>
            {error && (
              <span className="text-[11px] opacity-75 truncate max-w-[160px]">{error}</span>
            )}
          </div>
        )}

        {/* Runner Profile Drawer */}
        {profileOpen && <ProfilePanel profile={profile} onChange={setProfile} />}

        {activeTab === "radar" ? (
          <RadarTelemetryView status={statusData} telemetry={telemetryData} />
        ) : (
          <>
            {/* Configurable Places + Swap + GPS + Mode Control Card */}
            <section className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-3 space-y-2.5">
              <div className="flex items-stretch gap-1.5">
                {/* Origin & Destination Editable Place Buttons */}
                <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => setPickerSlot("origin")}
                    className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 hover:border-emerald-500/50 px-3 py-2 text-left transition min-w-0"
                  >
                    <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        From
                      </div>
                      <div className="text-xs sm:text-sm font-extrabold text-white truncate">
                        {origin.shortName}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPickerSlot("destination")}
                    className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 hover:border-cyan-500/50 px-3 py-2 text-left transition min-w-0"
                  >
                    <MapPin className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        To
                      </div>
                      <div className="text-xs sm:text-sm font-extrabold text-white truncate">
                        {destination.shortName}
                      </div>
                    </div>
                  </button>
                </div>

                {/* Swap Direction */}
                <button
                  type="button"
                  onClick={swapPlaces}
                  title="Swap Origin and Destination"
                  className="flex items-center justify-center rounded-xl border border-slate-800 bg-slate-950/70 hover:border-emerald-500/50 hover:text-emerald-300 px-2.5 text-slate-300 transition shrink-0"
                >
                  <ArrowLeftRight className="w-4 h-4" />
                </button>

                {/* Live GPS Lock */}
                <button
                  type="button"
                  onClick={() => setGpsEnabled(!gpsEnabled)}
                  className={`flex flex-col items-center justify-center rounded-xl border px-3 py-1.5 text-xs font-bold transition shrink-0 ${
                    gpsEnabled
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                      : "border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <Navigation className={`w-4 h-4 ${gpsEnabled ? "fill-emerald-400/30" : ""}`} />
                  <span className="mt-0.5 text-[10px]">
                    {gpsEnabled
                      ? gpsPoint
                        ? `±${gpsPoint.accuracyMeters ?? 10}m`
                        : "Locking"
                      : "GPS"}
                  </span>
                </button>
              </div>

              {gpsError && <div className="text-[11px] text-rose-300 px-1">GPS: {gpsError}</div>}

              {/* LIVE vs Plan Time + Quick Pass/Card Toggles */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-xl border border-slate-800 bg-slate-950/80 p-0.5">
                    <button
                      type="button"
                      onClick={() => setQueryMode("live")}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                        isLive
                          ? "bg-emerald-500 text-slate-950"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <Radio className="w-3.5 h-3.5" />
                      LIVE
                    </button>
                    <button
                      type="button"
                      onClick={() => setQueryMode(queryMode === "live" ? "depart" : queryMode)}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                        !isLive
                          ? "bg-indigo-500 text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <CalendarClock className="w-3.5 h-3.5" />
                      Plan Time
                    </button>
                  </div>

                  {!isLive && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setQueryMode(queryMode === "depart" ? "arrive" : "depart")}
                        className="rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1.5 text-xs font-bold text-indigo-200 hover:bg-indigo-500/25 transition"
                      >
                        {queryMode === "depart" ? "Depart at" : "Arrive by"}
                      </button>
                      <input
                        type="date"
                        value={planDate}
                        onChange={(e) => e.target.value && setPlanDate(e.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-white"
                      />
                      <input
                        type="time"
                        value={planTime}
                        onChange={(e) => e.target.value && setPlanTime(e.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-white"
                      />
                    </div>
                  )}
                </div>

                {/* One-tap Hungary Pass & Student Card toggles */}
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({ ...profile, hasHungaryPass: !profile.hasHungaryPass })
                    }
                    title="Toggle Hungary Pass (Országbérlet)"
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
                      profile.hasHungaryPass
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200"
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
                    title="Toggle Student Card (Diák / 14–25 50% discount)"
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
                      profile.hasStudentCard
                        ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                        : "border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                    }`}
                  >
                    <GraduationCap className="w-3.5 h-3.5" />
                    Student
                  </button>
                </div>
              </div>
            </section>

            {/* Run-O-Meter Hero Card */}
            {heroRoute ? (
              <HeroPaceCard
                route={heroRoute}
                isLive={isLive}
                isLocked={selectedRouteId === heroRoute.itinerary.id}
                onUnlock={() => setSelectedRouteId(null)}
                onInspect={() =>
                  setExpandedRouteId(
                    expandedRouteId === heroRoute.itinerary.id ? null : heroRoute.itinerary.id,
                  )
                }
              />
            ) : (
              <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-8 text-center">
                <div className="text-sm font-semibold text-slate-300">
                  {isLoading
                    ? "Computing live multimodal routes…"
                    : "No catchable routes found for this window."}
                </div>
              </div>
            )}

            {/* Opportunity Spotlight Pills */}
            {(runUnlockRoute || bubiRoute) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {runUnlockRoute && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRouteId(runUnlockRoute.itinerary.id);
                      setExpandedRouteId(runUnlockRoute.itinerary.id);
                    }}
                    className="flex items-center justify-between gap-2 rounded-xl border border-orange-500/35 bg-orange-500/10 hover:bg-orange-500/15 px-3 py-2 text-left transition"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Flame className="w-4 h-4 text-orange-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold text-orange-200 truncate">
                          Run Unlock: Save {runUnlockRoute.itinerary.runUnlockSavingsMin}m
                        </div>
                        <div className="text-[11px] text-orange-200/75 truncate">
                          Jog {runUnlockRoute.pace.requiredKmh.toFixed(1)} km/h → earlier departure
                        </div>
                      </div>
                    </div>
                    <span className="text-[10px] font-bold text-orange-300 shrink-0">Pin →</span>
                  </button>
                )}

                {bubiRoute && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRouteId(bubiRoute.itinerary.id);
                      setExpandedRouteId(bubiRoute.itinerary.id);
                    }}
                    className="flex items-center justify-between gap-2 rounded-xl border border-lime-500/35 bg-lime-500/10 hover:bg-lime-500/15 px-3 py-2 text-left transition"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Bike className="w-4 h-4 text-lime-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold text-lime-200 truncate">
                          MOL Bubi Option Ready
                        </div>
                        <div className="text-[11px] text-lime-200/75 truncate">
                          {originBubi
                            ? `${originBubi.bikesAvailable} ${originBubi.bikesAvailable === 1 ? "bike" : "bikes"} · ${originBubi.walkMeters}m to ${originBubi.name}`
                            : "Live bike-share connection"}
                        </div>
                      </div>
                    </div>
                    <span className="text-[10px] font-bold text-lime-300 shrink-0">Pin →</span>
                  </button>
                )}
              </div>
            )}

            {/* Filter Chips + Engine Stats */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {FILTERS.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setActiveFilter(f.id)}
                    className={`rounded-full px-3 py-1 text-xs font-bold transition ${
                      activeFilter === f.id
                        ? "bg-white text-slate-950"
                        : "bg-slate-900 border border-slate-800 text-slate-300 hover:border-slate-700"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {plan && (
                <div className="text-[11px] font-mono text-slate-500 tabular-nums">
                  {plan.engineStats.tripsEvaluated} trips · {plan.engineStats.bkkOverlayTrips} BKK
                  RT · {plan.engineStats.computeMs}ms
                </div>
              )}
            </div>

            {/* Route Cards List */}
            <section className="space-y-2.5">
              {routes.length === 0 && !isLoading ? (
                <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-6 text-center text-xs text-slate-400">
                  No routes match the current filter. Try switching to{" "}
                  <button
                    type="button"
                    onClick={() => setActiveFilter("best")}
                    className="text-emerald-400 underline font-semibold"
                  >
                    Best
                  </button>
                  .
                </div>
              ) : (
                routes.map((route) => (
                  <RouteCard
                    key={route.itinerary.id}
                    route={route}
                    isLive={isLive}
                    isPinned={selectedRouteId === route.itinerary.id}
                    isExpanded={expandedRouteId === route.itinerary.id}
                    onToggleExpand={() =>
                      setExpandedRouteId(
                        expandedRouteId === route.itinerary.id ? null : route.itinerary.id,
                      )
                    }
                    onPinHero={() => setSelectedRouteId(route.itinerary.id)}
                  />
                ))
              )}
            </section>
          </>
        )}
      </div>

      {/* Place Search & Config Modal */}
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
