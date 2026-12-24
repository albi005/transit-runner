import {
  type BubiDockStatus,
  type GeoPoint,
  type Place,
  type ScheduleSolution,
  decodePolyline,
} from "@commute/shared";
import { LocateFixed } from "lucide-react";
import * as maplibregl from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useMemo, useRef, useState } from "react";

maplibregl.setWorkerUrl(maplibreWorkerUrl);

const CARTO_DARK_STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

interface ScheduleLiveMapProps {
  readonly origin: Place;
  readonly destination: Place;
  readonly solutions: ReadonlyArray<ScheduleSolution>;
  readonly selectedSolution: ScheduleSolution | null;
  readonly bubiDocks: ReadonlyArray<BubiDockStatus>;
  readonly showBubi: boolean;
  readonly gps: GeoPoint | null;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&"
      ? "&amp;"
      : c === "<"
        ? "&lt;"
        : c === ">"
          ? "&gt;"
          : c === '"'
            ? "&quot;"
            : "&#39;",
  );
}

export function ScheduleLiveMap({
  origin,
  destination,
  solutions,
  selectedSolution,
  bubiDocks,
  showBubi,
  gps,
}: ScheduleLiveMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const bubiMarkersRef = useRef<maplibregl.Marker[]>([]);
  const gpsMarkerRef = useRef<maplibregl.Marker | null>(null);
  const lastPairSigRef = useRef<string>("");

  const routesGeoJson = useMemo(() => {
    const features: Array<{
      type: "Feature";
      properties: Record<string, string | number>;
      geometry: { type: "LineString"; coordinates: Array<[number, number]> };
    }> = [];

    const ordered = [...solutions].sort((a, b) => {
      const ra = a.id === selectedSolution?.id ? 1 : 0;
      const rb = b.id === selectedSolution?.id ? 1 : 0;
      return ra - rb;
    });

    for (const sol of ordered) {
      const isSelected = sol.id === selectedSolution?.id;
      for (const leg of sol.legs) {
        const coords: Array<[number, number]> = leg.geometry
          ? decodePolyline(leg.geometry).map((c) => [c[0], c[1]])
          : [
              [leg.fromLon, leg.fromLat],
              [leg.toLon, leg.toLat],
            ];
        if (coords.length < 2) continue;
        const isWalk = leg.mode === "WALK" || leg.mode === "RUN";
        features.push({
          type: "Feature",
          properties: {
            isSelected: isSelected ? 1 : 0,
            isWalk: isWalk ? 1 : 0,
            color:
              leg.mode === "RUN"
                ? "#F43F5E"
                : leg.mode === "WALK"
                  ? "#CBD5E1"
                  : leg.badgeBg || "#10B981",
          },
          geometry: { type: "LineString", coordinates: coords },
        });
      }
    }
    return { type: "FeatureCollection" as const, features };
  }, [solutions, selectedSolution]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: CARTO_DARK_STYLE,
      center: [origin.lon, origin.lat],
      zoom: 12.2,
      attributionControl: { compact: true },
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => map.resize()) : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);

    map.on("load", () => {
      map.addSource("csp-routes", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });

      map.addLayer({
        id: "csp-alt",
        type: "line",
        source: "csp-routes",
        filter: ["==", ["get", "isSelected"], 0],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 2.5,
          "line-opacity": 0.24,
          "line-dasharray": [2, 2],
        },
      });

      map.addLayer({
        id: "csp-active-glow",
        type: "line",
        source: "csp-routes",
        filter: ["==", ["get", "isSelected"], 1],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 12,
          "line-opacity": 0.22,
          "line-blur": 4,
        },
      });

      map.addLayer({
        id: "csp-active-core",
        type: "line",
        source: "csp-routes",
        filter: ["all", ["==", ["get", "isSelected"], 1], ["==", ["get", "isWalk"], 0]],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 5,
          "line-opacity": 0.96,
        },
      });

      map.addLayer({
        id: "csp-active-walk",
        type: "line",
        source: "csp-routes",
        filter: ["all", ["==", ["get", "isSelected"], 1], ["==", ["get", "isWalk"], 1]],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 3.5,
          "line-opacity": 0.92,
          "line-dasharray": [1.5, 1.8],
        },
      });

      setMapReady(true);
    });

    mapRef.current = map;
    return () => {
      ro?.disconnect();
      map.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const src = map.getSource("csp-routes") as maplibregl.GeoJSONSource | undefined;
    src?.setData(routesGeoJson);
  }, [routesGeoJson, mapReady]);

  // Origin, Destination & transfer markers
  useEffect(() => {
    const map = mapRef.current;
    for (const m of markersRef.current) m.remove();
    markersRef.current = [];
    if (!map || !mapReady) return;

    const addPin = (lat: number, lon: number, label: string, color: string, tag?: string) => {
      const el = document.createElement("div");
      el.style.zIndex = "20";
      el.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center">
          <div style="background:#070B14;border:2px solid ${color};color:#fff;font-size:10px;font-weight:800;padding:2px 7px;border-radius:999px;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.65)">
            ${tag ? `<span style="color:${color};margin-right:4px">${tag}</span>` : ""}${escapeHtml(label)}
          </div>
          <div style="width:10px;height:10px;border-radius:999px;background:${color};border:2px solid #070B14;margin-top:2px"></div>
        </div>`;
      markersRef.current.push(
        new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([lon, lat]).addTo(map),
      );
    };

    addPin(origin.lat, origin.lon, origin.shortName, "#10B981", "START");
    addPin(destination.lat, destination.lon, destination.shortName, "#06B6D4", "DEST");

    if (selectedSolution) {
      const mech = selectedSolution.legs.filter((l) => l.mode !== "WALK" && l.mode !== "RUN");
      for (let i = 0; i < mech.length - 1; i++) {
        const leg = mech[i];
        addPin(leg.toLat, leg.toLon, leg.toName, "#38BDF8");
      }
    }
  }, [origin, destination, selectedSolution, mapReady]);

  // Bubi markers
  useEffect(() => {
    const map = mapRef.current;
    for (const m of bubiMarkersRef.current) m.remove();
    bubiMarkersRef.current = [];
    if (!map || !mapReady || !showBubi) return;

    for (const dock of bubiDocks) {
      const el = document.createElement("div");
      el.style.zIndex = "8";
      const hasBikes = dock.bikesAvailable > 0;
      el.innerHTML = `
        <div title="${escapeHtml(dock.name)}: ${dock.bikesAvailable} bikes / ${dock.docksAvailable} docks"
             style="display:inline-flex;align-items:center;gap:3px;background:${hasBikes ? "#84CC16" : "#475569"};color:#070B14;font-size:10px;font-weight:900;padding:2px 6px;border-radius:999px;border:1.5px solid #070B14;box-shadow:0 2px 8px rgba(0,0,0,0.55);white-space:nowrap">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="18.5" cy="17.5" r="3.5"/><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="15" cy="5" r="1"/><path d="M12 17.5V14l-3-3 4-3 2 3h2"/></svg>
          <span>${dock.bikesAvailable}</span>
        </div>`;
      bubiMarkersRef.current.push(
        new maplibregl.Marker({ element: el }).setLngLat([dock.lon, dock.lat]).addTo(map),
      );
    }
  }, [bubiDocks, showBubi, mapReady]);

  // Live GPS marker
  useEffect(() => {
    const map = mapRef.current;
    if (gpsMarkerRef.current) {
      gpsMarkerRef.current.remove();
      gpsMarkerRef.current = null;
    }
    if (!map || !mapReady || !gps) return;
    const el = document.createElement("div");
    el.innerHTML = `
      <div style="position:relative;width:18px;height:18px;display:flex;align-items:center;justify-content:center">
        <div class="gps-pulse-ring" style="position:absolute;inset:-4px;border-radius:999px;background:rgba(56,189,248,0.45)"></div>
        <div style="width:12px;height:12px;border-radius:999px;background:#38BDF8;border:2.5px solid #fff"></div>
      </div>`;
    gpsMarkerRef.current = new maplibregl.Marker({ element: el })
      .setLngLat([gps.lon, gps.lat])
      .addTo(map);
  }, [gps, mapReady]);

  const fitBounds = () => {
    const map = mapRef.current;
    if (!map) return;
    const b = new maplibregl.LngLatBounds();
    b.extend([origin.lon, origin.lat]);
    b.extend([destination.lon, destination.lat]);
    if (selectedSolution) {
      for (const leg of selectedSolution.legs) {
        b.extend([leg.fromLon, leg.fromLat]);
        b.extend([leg.toLon, leg.toLat]);
        if (leg.geometry) {
          for (const c of decodePolyline(leg.geometry)) b.extend([c[0], c[1]]);
        }
      }
    }
    if (!b.isEmpty()) {
      map.fitBounds(b, { padding: { top: 72, bottom: 56, left: 52, right: 52 }, maxZoom: 14.5, duration: 450 });
    }
  };

  useEffect(() => {
    if (!mapReady) return;
    const sig = `${origin.lat.toFixed(4)},${origin.lon.toFixed(4)}->${destination.lat.toFixed(4)},${destination.lon.toFixed(4)}`;
    if (sig !== lastPairSigRef.current) {
      lastPairSigRef.current = sig;
      fitBounds();
    }
  }, [origin, destination, mapReady]);

  return (
    <div className="relative h-full w-full overflow-hidden rounded-2xl border border-slate-800 bg-[#070B14]">
      <div ref={containerRef} className="h-full w-full" />
      <button
        type="button"
        onClick={fitBounds}
        title="Fit route corridor"
        className="absolute top-2.5 right-2.5 inline-flex items-center gap-1 rounded-xl border border-slate-700/80 bg-slate-950/85 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:border-slate-500 shadow-lg backdrop-blur-md transition"
      >
        <LocateFixed className="w-3.5 h-3.5" />
        Fit
      </button>
    </div>
  );
}
