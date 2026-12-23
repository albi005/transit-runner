import type { GeoPoint, Place } from "@commute/shared";
import { Bookmark, MapPin, Navigation, Search, Star, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";

interface PlacePickerModalProps {
  readonly slot: "origin" | "destination";
  readonly currentPlace: Place;
  readonly savedPlaces: ReadonlyArray<Place>;
  readonly publicPresets: ReadonlyArray<Place>;
  readonly liveGps: GeoPoint | null;
  readonly onSelect: (place: Place) => void;
  readonly onSavePlace: (place: Place) => void;
  readonly onRemoveSaved: (id: string) => void;
  readonly onClose: () => void;
}

export function PlacePickerModal({
  slot,
  currentPlace,
  savedPlaces,
  publicPresets,
  liveGps,
  onSelect,
  onSavePlace,
  onRemoveSaved,
  onClose,
}: PlacePickerModalProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ReadonlyArray<Place>>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(trimmed)}`);
        if (!res.ok) return;
        const json = (await res.json()) as { results?: Place[] };
        if (!cancelled) setResults(json.results ?? []);
      } catch {
        // ignore network hiccup while typing
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 260);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  const savedIds = new Set(savedPlaces.map((p) => p.id));

  const useGpsPlace = () => {
    if (liveGps) {
      onSelect({
        id: `gps-${liveGps.lat.toFixed(4)}-${liveGps.lon.toFixed(4)}`,
        name: "Current GPS Location",
        shortName: "Current GPS",
        address: `${liveGps.lat.toFixed(5)}, ${liveGps.lon.toFixed(5)}`,
        lat: liveGps.lat,
        lon: liveGps.lon,
      });
      return;
    }
    if ("geolocation" in navigator) {
      navigator.geolocation.getCurrentPosition((pos) => {
        onSelect({
          id: `gps-${pos.coords.latitude.toFixed(4)}-${pos.coords.longitude.toFixed(4)}`,
          name: "Current GPS Location",
          shortName: "Current GPS",
          address: `${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)}`,
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
        });
      });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-950 shadow-2xl overflow-hidden max-h-[88vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div>
            <h2 className="text-sm font-extrabold text-white">
              Set {slot === "origin" ? "Origin" : "Destination"}
            </h2>
            <p className="text-[11px] text-slate-400">
              Search any Hungarian address, station, stop, or enter lat, lon
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search Input */}
        <div className="p-3 border-b border-slate-800/80 space-y-2">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="e.g. Budapest-Keleti, Deák tér, or street address…"
              className="w-full rounded-xl border border-slate-700 bg-slate-900 pl-9 pr-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>

          <button
            type="button"
            onClick={useGpsPlace}
            className="w-full flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/15 px-3 py-2 text-xs font-bold text-emerald-300 transition"
          >
            <Navigation className="w-3.5 h-3.5" />
            Use current GPS location
          </button>
        </div>

        {/* Scrollable Results & Presets */}
        <div className="overflow-y-auto p-3 space-y-4 flex-1">
          {/* Live Search Results */}
          {query.trim().length >= 2 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 px-1">
                {searching ? "Searching…" : `Search Results (${results.length})`}
              </div>
              {results.map((p) => {
                const isSaved = savedIds.has(p.id);
                return (
                  <div
                    key={p.id}
                    className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/70 hover:border-slate-700 px-3 py-2 transition"
                  >
                    <button
                      type="button"
                      onClick={() => onSelect(p)}
                      className="flex-1 min-w-0 text-left flex items-start gap-2.5"
                    >
                      <MapPin className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white truncate">{p.name}</div>
                        <div className="text-[11px] text-slate-400 truncate">
                          {p.address ?? `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      title={isSaved ? "Saved locally" : "Save to browser"}
                      onClick={() => (isSaved ? onRemoveSaved(p.id) : onSavePlace(p))}
                      className={`rounded-lg p-1.5 transition ${
                        isSaved
                          ? "text-amber-400 bg-amber-500/15"
                          : "text-slate-500 hover:text-amber-300 hover:bg-slate-800"
                      }`}
                    >
                      <Star className={`w-3.5 h-3.5 ${isSaved ? "fill-amber-400" : ""}`} />
                    </button>
                  </div>
                );
              })}
              {!searching && results.length === 0 && (
                <div className="text-xs text-slate-500 px-1 py-2">
                  No matches found. Try a street name, station name, or <code>lat, lon</code>.
                </div>
              )}
            </div>
          )}

          {/* Browser-Saved Personal Places (100% local on device) */}
          {savedPlaces.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-amber-300 px-1">
                <Bookmark className="w-3 h-3" />
                Saved on This Device ({savedPlaces.length})
              </div>
              {savedPlaces.map((p) => (
                <div
                  key={p.id}
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 transition ${
                    currentPlace.id === p.id
                      ? "border-emerald-500/50 bg-emerald-500/10"
                      : "border-slate-800 bg-slate-900/60 hover:border-slate-700"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelect(p)}
                    className="flex-1 min-w-0 text-left"
                  >
                    <div className="text-xs font-bold text-white truncate">{p.name}</div>
                    {p.address && (
                      <div className="text-[11px] text-slate-400 truncate">{p.address}</div>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveSaved(p.id)}
                    title="Remove saved place"
                    className="rounded-lg p-1.5 text-slate-500 hover:text-rose-400 hover:bg-slate-800 transition"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Public Transit Presets */}
          <div className="space-y-1.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 px-1">
              Public Transit Hubs
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {publicPresets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelect(p)}
                  className={`rounded-xl border px-3 py-2 text-left transition ${
                    currentPlace.id === p.id
                      ? "border-emerald-500/50 bg-emerald-500/12 text-white"
                      : "border-slate-800 bg-slate-900/50 text-slate-200 hover:border-slate-700"
                  }`}
                >
                  <div className="text-xs font-bold truncate">{p.shortName}</div>
                  <div className="text-[10px] text-slate-400 truncate">{p.name}</div>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
