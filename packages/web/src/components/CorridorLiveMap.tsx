import {
  type BubiDockStatus,
  type GeoPoint,
  type JourneyEdge,
  type JourneyGraph,
  type JourneyNode,
  type VehicleMarker,
  decodePolyline,
} from "@commute/shared";
import { Bike, Crosshair, GitFork, LocateFixed, Radio } from "lucide-react";
import * as maplibregl from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useMemo, useRef, useState } from "react";

// MapLibre GL v6 ESM resolves its Web Worker relative to import.meta.url, which breaks
// when Vite bundles maplibre-gl into /assets/maplibre-*.js without emitting the worker.
// Explicitly bundling the self-contained worker via Vite ?url fixes blank canvases everywhere.
maplibregl.setWorkerUrl(maplibreWorkerUrl);

const CARTO_DARK_STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

interface CorridorLiveMapProps {
  readonly graph: JourneyGraph | null;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly activeNodeIds: ReadonlySet<string>;
  readonly hoveredEdgeId: string | null;
  readonly focusedNodeId: string | null;
  readonly vehicles: ReadonlyArray<VehicleMarker>;
  readonly bubiDocks: ReadonlyArray<BubiDockStatus>;
  readonly gps: GeoPoint | null;
  readonly dropForkMode: boolean;
  readonly showAllVehicles: boolean;
  readonly showBubi: boolean;
  readonly onToggleDropFork: () => void;
  readonly onToggleAllVehicles: () => void;
  readonly onToggleBubi: () => void;
  readonly onSelectEdge: (fromNodeId: string, edgeId: string) => void;
  readonly onHoverEdge: (edgeId: string | null) => void;
  readonly onSelectNode: (node: JourneyNode) => void;
  readonly onForkFromCoords: (lat: number, lon: number, label?: string) => void;
}

function buildEdgeCoords(edge: JourneyEdge): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (const leg of edge.legs) {
    if (leg.geometry) {
      const decoded = decodePolyline(leg.geometry);
      for (const c of decoded) pts.push([c[0], c[1]]);
    } else {
      pts.push([leg.fromLon, leg.fromLat], [leg.toLon, leg.toLat]);
    }
  }
  return pts;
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

export function CorridorLiveMap({
  graph,
  activeEdgeIds,
  activeNodeIds,
  hoveredEdgeId,
  focusedNodeId,
  vehicles,
  bubiDocks,
  gps,
  dropForkMode,
  showAllVehicles,
  showBubi,
  onToggleDropFork,
  onToggleAllVehicles,
  onToggleBubi,
  onSelectEdge,
  onHoverEdge,
  onSelectNode,
  onForkFromCoords,
}: CorridorLiveMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);

  // Refs for latest callbacks inside MapLibre event handlers
  const callbacksRef = useRef({
    onSelectEdge,
    onHoverEdge,
    onSelectNode,
    onForkFromCoords,
    dropForkMode,
  });
  callbacksRef.current = {
    onSelectEdge,
    onHoverEdge,
    onSelectNode,
    onForkFromCoords,
    dropForkMode,
  };

  // Keep references to HTML markers so we clean them up cleanly on data updates
  const nodeMarkersRef = useRef<maplibregl.Marker[]>([]);
  const bubiMarkersRef = useRef<maplibregl.Marker[]>([]);
  const gpsMarkerRef = useRef<maplibregl.Marker | null>(null);
  const lastFitSignatureRef = useRef<string>("");

  // Build GeoJSON FeatureCollections for routes (active vs alternative forks) & live vehicles
  const routesGeoJson = useMemo((): maplibregl.GeoJSONSourceSpecification["data"] & {
    type: "FeatureCollection";
    features: Array<{
      type: "Feature";
      properties: Record<string, string | number>;
      geometry: { type: "LineString"; coordinates: Array<[number, number]> };
    }>;
  } => {
    const features: Array<{
      type: "Feature";
      properties: Record<string, string | number>;
      geometry: { type: "LineString"; coordinates: Array<[number, number]> };
    }> = [];
    if (!graph) return { type: "FeatureCollection", features };

    // Emit non-active edges first, then hovered, then active edges on top!
    const ordered = [...graph.edges].sort((a, b) => {
      const rank = (id: string) =>
        activeEdgeIds.has(id) ? 2 : hoveredEdgeId === id ? 1 : 0;
      return rank(a.id) - rank(b.id);
    });

    for (const edge of ordered) {
      const coords = buildEdgeCoords(edge);
      if (coords.length < 2) continue;
      const isActive = activeEdgeIds.has(edge.id);
      const isHovered = hoveredEdgeId === edge.id;
      const isWalk = edge.mode === "WALK" || edge.mode === "RUN";
      features.push({
        type: "Feature",
        properties: {
          edgeId: edge.id,
          fromNodeId: edge.fromNodeId,
          displayLine: edge.displayLine,
          mode: edge.mode,
          color: edge.mode === "WALK" ? "#94A3B8" : edge.badgeBg || "#10B981",
          isActive: isActive ? 1 : 0,
          isHovered: isHovered ? 1 : 0,
          isWalk: isWalk ? 1 : 0,
        },
        geometry: {
          type: "LineString",
          coordinates: coords,
        },
      });
    }
    return { type: "FeatureCollection" as const, features };
  }, [graph, activeEdgeIds, hoveredEdgeId]);

  // Filter live vehicles to active/graph lines unless showAllVehicles is enabled
  const vehiclesGeoJson = useMemo(() => {
    const graphLines = new Set<string>();
    const graphTrips = new Set<string>();
    if (graph) {
      for (const e of graph.edges) {
        graphLines.add(e.displayLine.toUpperCase());
        for (const l of e.legs) {
          if (l.tripId) graphTrips.add(l.tripId);
          if (l.displayLine) graphLines.add(l.displayLine.toUpperCase());
        }
      }
    }

    const filtered = showAllVehicles
      ? vehicles
      : vehicles.filter(
          (v) =>
            v.isStalled ||
            (v.tripId && graphTrips.has(v.tripId)) ||
            graphLines.has(v.line.toUpperCase()),
        );

    const features: Array<{
      type: "Feature";
      properties: Record<string, string | number>;
      geometry: { type: "Point"; coordinates: [number, number] };
    }> = filtered.slice(0, 450).map((v) => ({
      type: "Feature",
      properties: {
        vehicleId: v.vehicleId,
        line: v.line,
        mode: v.mode,
        agency: v.agency,
        headsign: v.headsign ?? "",
        speedKmh: v.speedKmh ?? -1,
        isStalled: v.isStalled ? 1 : 0,
        stalledMin: Math.round(v.stalledSeconds / 60),
        isGraphTrip: v.tripId && graphTrips.has(v.tripId) ? 1 : 0,
        color: v.isStalled
          ? "#F43F5E"
          : v.mode === "RAIL"
            ? "#3B82F6"
            : v.mode === "TRAM"
              ? "#FACC15"
              : v.mode === "COACH"
                ? "#F97316"
                : "#06B6D4",
      },
      geometry: {
        type: "Point",
        coordinates: [v.lon, v.lat],
      },
    }));

    return { type: "FeatureCollection" as const, features };
  }, [vehicles, graph, showAllVehicles]);

  // 1. Initialize MapLibre GL map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: CARTO_DARK_STYLE,
      center: [19.04, 47.48],
      zoom: 12.2,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");

    map.on("error", (ev) => {
      const msg = ev?.error?.message;
      if (msg && !msg.includes("AbortError")) {
        console.error("[CorridorLiveMap] MapLibre error:", ev.error);
        setMapError(msg);
      }
    });

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            map.resize();
          })
        : null;
    if (resizeObserver && containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    map.on("load", () => {
      setMapError(null);
      // Routes source
      map.addSource("journey-routes", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });

      // Invisible fat hit-target layer so clicking/hovering ANY branch on the map is effortless on mobile & desktop!
      map.addLayer({
        id: "routes-hit-target",
        type: "line",
        source: "journey-routes",
        paint: {
          "line-color": "#000000",
          "line-opacity": 0.001,
          "line-width": 18,
        },
      });

      // Non-active alternative fork branches
      map.addLayer({
        id: "routes-alt",
        type: "line",
        source: "journey-routes",
        filter: ["==", ["get", "isActive"], 0],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": ["case", ["==", ["get", "isHovered"], 1], 5, 2.75],
          "line-opacity": ["case", ["==", ["get", "isHovered"], 1], 0.92, 0.36],
          "line-dasharray": [2.2, 1.8],
        },
      });

      // Active path outer glow casing
      map.addLayer({
        id: "routes-active-glow",
        type: "line",
        source: "journey-routes",
        filter: ["==", ["get", "isActive"], 1],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 12,
          "line-opacity": 0.22,
          "line-blur": 4,
        },
      });

      // Active path crisp core line (solid for transit/bubi)
      map.addLayer({
        id: "routes-active-core",
        type: "line",
        source: "journey-routes",
        filter: ["all", ["==", ["get", "isActive"], 1], ["==", ["get", "isWalk"], 0]],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 5,
          "line-opacity": 0.96,
        },
      });

      // Active path dashed line (walk / run)
      map.addLayer({
        id: "routes-active-walk",
        type: "line",
        source: "journey-routes",
        filter: ["all", ["==", ["get", "isActive"], 1], ["==", ["get", "isWalk"], 1]],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#E2E8F0",
          "line-width": 3.5,
          "line-opacity": 0.9,
          "line-dasharray": [1.5, 1.8],
        },
      });

      // Live vehicles GeoJSON source + layers
      map.addSource("live-vehicles", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });

      map.addLayer({
        id: "vehicles-halo",
        type: "circle",
        source: "live-vehicles",
        paint: {
          "circle-radius": [
            "case",
            ["==", ["get", "isStalled"], 1],
            12,
            ["==", ["get", "isGraphTrip"], 1],
            10,
            6.5,
          ],
          "circle-color": ["get", "color"],
          "circle-opacity": [
            "case",
            ["==", ["get", "isStalled"], 1],
            0.35,
            ["==", ["get", "isGraphTrip"], 1],
            0.28,
            0.16,
          ],
        },
      });

      map.addLayer({
        id: "vehicles-dot",
        type: "circle",
        source: "live-vehicles",
        paint: {
          "circle-radius": [
            "case",
            ["==", ["get", "isGraphTrip"], 1],
            5.5,
            ["==", ["get", "isStalled"], 1],
            5.5,
            3.8,
          ],
          "circle-color": ["get", "color"],
          "circle-stroke-color": "#070B14",
          "circle-stroke-width": 1.5,
        },
      });

      map.addLayer({
        id: "vehicles-label",
        type: "symbol",
        source: "live-vehicles",
        minzoom: 11.5,
        layout: {
          "text-field": ["get", "line"],
          "text-size": 10,
          "text-offset": [0, -1.25],
          "text-font": ["Open Sans Bold", "Arial Unicode MS Bold"],
          "text-allow-overlap": false,
        },
        paint: {
          "text-color": "#F8FAFC",
          "text-halo-color": "#070B14",
          "text-halo-width": 1.5,
        },
      });

      // Hover & click interactions on branches
      map.on("mouseenter", "routes-hit-target", (e) => {
        if (callbacksRef.current.dropForkMode) return;
        map.getCanvas().style.cursor = "pointer";
        const edgeId = e.features?.[0]?.properties?.edgeId as string | undefined;
        if (edgeId) callbacksRef.current.onHoverEdge(edgeId);
      });

      map.on("mouseleave", "routes-hit-target", () => {
        map.getCanvas().style.cursor = callbacksRef.current.dropForkMode ? "crosshair" : "";
        callbacksRef.current.onHoverEdge(null);
      });

      map.on("click", "routes-hit-target", (e) => {
        if (callbacksRef.current.dropForkMode) return;
        const props = e.features?.[0]?.properties;
        if (props?.edgeId && props?.fromNodeId) {
          callbacksRef.current.onSelectEdge(String(props.fromNodeId), String(props.edgeId));
        }
      });

      // Hover popup on live vehicles
      const vehPopup = new maplibregl.Popup({
        closeButton: false,
        closeOnClick: false,
        offset: 10,
      });

      map.on("mouseenter", "vehicles-dot", (e) => {
        const f = e.features?.[0];
        if (!f || f.geometry.type !== "Point") return;
        const p = f.properties as Record<string, unknown>;
        const spd = Number(p.speedKmh) >= 0 ? `${Math.round(Number(p.speedKmh))} km/h` : "Live";
        const stall =
          Number(p.isStalled) === 1
            ? `<div style="color:#fda4af;font-weight:700;margin-top:2px">⚠ Stalled ${p.stalledMin}m</div>`
            : "";
        vehPopup
          .setLngLat(f.geometry.coordinates as [number, number])
          .setHTML(
            `<div style="font-size:11px;line-height:1.35">
              <div style="font-weight:800;color:#fff">${escapeHtml(String(p.line))} <span style="color:#94a3b8;font-weight:600">· ${escapeHtml(String(p.mode))}</span></div>
              ${p.headsign ? `<div style="color:#cbd5e1">→ ${escapeHtml(String(p.headsign))}</div>` : ""}
              <div style="color:#38bdf8;font-family:monospace;margin-top:2px">${escapeHtml(spd)} · ${escapeHtml(String(p.agency))}</div>
              ${stall}
            </div>`,
          )
          .addTo(map);
      });

      map.on("mouseleave", "vehicles-dot", () => {
        vehPopup.remove();
      });

      // Click anywhere on map when "Fork from Map" mode is active!
      map.on("click", (e) => {
        if (!callbacksRef.current.dropForkMode) return;
        callbacksRef.current.onForkFromCoords(e.lngLat.lat, e.lngLat.lng);
      });

      setMapReady(true);
    });

    mapRef.current = map;
    return () => {
      resizeObserver?.disconnect();
      map.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, []);

  // Update crosshair cursor when Drop Fork Pin mode toggles
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.getCanvas().style.cursor = dropForkMode ? "crosshair" : "";
  }, [dropForkMode]);

  // 2. Sync routes GeoJSON
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const src = map.getSource("journey-routes") as maplibregl.GeoJSONSource | undefined;
    src?.setData(routesGeoJson);
  }, [routesGeoJson, mapReady]);

  // 3. Sync live vehicles GeoJSON
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const src = map.getSource("live-vehicles") as maplibregl.GeoJSONSource | undefined;
    src?.setData(vehiclesGeoJson);
  }, [vehiclesGeoJson, mapReady]);

  // 4. Sync interactive Decision Hub / Origin / Destination markers
  useEffect(() => {
    const map = mapRef.current;
    for (const m of nodeMarkersRef.current) m.remove();
    nodeMarkersRef.current = [];
    if (!map || !mapReady || !graph) return;

    for (const node of graph.nodes) {
      const isActive = activeNodeIds.has(node.id);
      const isFocused = focusedNodeId === node.id;
      const forkCount = node.outgoingEdgeIds.length;

      const el = document.createElement("button");
      el.type = "button";
      el.style.cssText = "border:0;background:transparent;padding:0;cursor:pointer;z-index:20;";

      if (node.kind === "origin" || node.kind === "destination") {
        const color = node.kind === "origin" ? "#10B981" : "#06B6D4";
        const tag = node.kind === "origin" ? "START" : "DEST";
        el.innerHTML = `
          <div style="display:flex;flex-direction:column;align-items:center;transform:translateY(-8px)">
            <div style="background:#070B14;border:2px solid ${color};color:#fff;font-size:10px;font-weight:800;padding:2px 7px;border-radius:999px;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,0.65)">
              <span style="color:${color};margin-right:4px">${tag}</span>${escapeHtml(node.name)}
            </div>
            <div style="width:11px;height:11px;border-radius:999px;background:${color};border:2.5px solid #070B14;margin-top:2px;box-shadow:0 0 12px ${color}"></div>
          </div>`;
      } else {
        const ringColor = isFocused ? "#F59E0B" : isActive ? "#38BDF8" : "#64748B";
        const opacity = isActive || isFocused ? "1" : "0.72";
        el.innerHTML = `
          <div style="display:flex;flex-direction:column;align-items:center;opacity:${opacity};transition:transform .15s">
            <div style="background:rgba(15,23,42,0.94);border:1.5px solid ${ringColor};color:#f8fafc;font-size:10px;font-weight:700;padding:2px 6px;border-radius:8px;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.55)">
              ${escapeHtml(node.name)}
              ${forkCount > 1 ? `<span style="margin-left:4px;color:#fbbf24;font-weight:800">${forkCount}⑂</span>` : ""}
            </div>
            <div style="width:10px;height:10px;border-radius:999px;background:#070B14;border:3px solid ${ringColor};margin-top:2px"></div>
          </div>`;
      }

      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (callbacksRef.current.dropForkMode) {
          callbacksRef.current.onForkFromCoords(node.lat, node.lon, node.name);
        } else {
          callbacksRef.current.onSelectNode(node);
        }
      });

      const marker = new maplibregl.Marker({ element: el, anchor: "bottom" })
        .setLngLat([node.lon, node.lat])
        .addTo(map);
      nodeMarkersRef.current.push(marker);
    }
  }, [graph, activeNodeIds, focusedNodeId, mapReady]);

  // 5. Sync MOL Bubi Dock markers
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
      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([dock.lon, dock.lat])
        .addTo(map);
      bubiMarkersRef.current.push(marker);
    }
  }, [bubiDocks, showBubi, mapReady]);

  // 6. Sync Live GPS Beacon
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
        <div style="width:12px;height:12px;border-radius:999px;background:#38BDF8;border:2.5px solid #fff;box-shadow:0 0 10px #38BDF8"></div>
      </div>`;
    gpsMarkerRef.current = new maplibregl.Marker({ element: el })
      .setLngLat([gps.lon, gps.lat])
      .addTo(map);
  }, [gps, mapReady]);

  // 7. Auto-fit corridor bounds when origin/dest/fork changes
  const fitCorridor = () => {
    const map = mapRef.current;
    if (!map || !graph || graph.nodes.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const n of graph.nodes) bounds.extend([n.lon, n.lat]);
    for (const e of graph.edges) {
      if (!activeEdgeIds.has(e.id)) continue;
      for (const c of buildEdgeCoords(e)) bounds.extend(c);
    }
    if (!bounds.isEmpty()) {
      map.fitBounds(bounds, {
        padding: { top: 82, bottom: 64, left: 60, right: 60 },
        maxZoom: 14.2,
        duration: 550,
      });
    }
  };

  useEffect(() => {
    if (!mapReady || !graph || graph.nodes.length === 0) return;
    const orig = graph.nodes.find((n) => n.kind === "origin");
    const dest = graph.nodes.find((n) => n.kind === "destination");
    const sig = `${orig?.lat.toFixed(4)},${orig?.lon.toFixed(4)}->${dest?.lat.toFixed(4)},${dest?.lon.toFixed(4)}`;
    if (sig !== lastFitSignatureRef.current) {
      lastFitSignatureRef.current = sig;
      fitCorridor();
    }
  }, [graph, mapReady]);

  // Fly softly to focused hub node if clicked in Decision Tree
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !focusedNodeId || !graph) return;
    const node = graph.nodes.find((n) => n.id === focusedNodeId);
    if (!node) return;
    map.easeTo({ center: [node.lon, node.lat], zoom: Math.max(map.getZoom(), 13.4), duration: 450 });
  }, [focusedNodeId, graph, mapReady]);

  return (
    <div className="relative h-full w-full overflow-hidden rounded-2xl border border-slate-800 bg-[#070B14]">
      <div ref={containerRef} className="h-full w-full" />

      {/* Top-Left Floating Map Control Strip */}
      <div className="pointer-events-none absolute top-2.5 left-2.5 right-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleDropFork}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-bold shadow-lg backdrop-blur-md transition ${
              dropForkMode
                ? "border-amber-400 bg-amber-500 text-slate-950"
                : "border-slate-700/80 bg-slate-950/85 text-slate-100 hover:border-amber-400/60"
            }`}
          >
            {dropForkMode ? <Crosshair className="w-3.5 h-3.5" /> : <GitFork className="w-3.5 h-3.5 text-amber-400" />}
            {dropForkMode ? "Click anywhere on map to fork…" : "Fork from map"}
          </button>

          <button
            type="button"
            onClick={onToggleAllVehicles}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-bold shadow-lg backdrop-blur-md transition ${
              showAllVehicles
                ? "border-cyan-400/70 bg-cyan-500/20 text-cyan-200"
                : "border-slate-700/80 bg-slate-950/85 text-slate-300 hover:border-slate-600"
            }`}
          >
            <Radio className={`w-3.5 h-3.5 ${showAllVehicles ? "animate-pulse text-cyan-300" : "text-slate-400"}`} />
            {showAllVehicles ? `All Radar (${vehicles.length})` : "Route Radar"}
          </button>

          <button
            type="button"
            onClick={onToggleBubi}
            className={`inline-flex items-center gap-1 rounded-xl border px-2 py-1.5 text-xs font-bold shadow-lg backdrop-blur-md transition ${
              showBubi
                ? "border-lime-500/50 bg-lime-500/15 text-lime-200"
                : "border-slate-700/80 bg-slate-950/85 text-slate-400 hover:border-slate-600"
            }`}
          >
            <Bike className="w-3.5 h-3.5" />
            Bubi
          </button>
        </div>

        <button
          type="button"
          onClick={fitCorridor}
          title="Fit full journey corridor"
          className="pointer-events-auto inline-flex items-center gap-1 rounded-xl border border-slate-700/80 bg-slate-950/85 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:border-slate-500 shadow-lg backdrop-blur-md transition"
        >
          <LocateFixed className="w-3.5 h-3.5" />
          Fit
        </button>
      </div>

      {/* Subtle Bottom-Left Map Legend Hint */}
      <div className="pointer-events-none absolute bottom-2.5 left-2.5 hidden sm:flex items-center gap-2 rounded-xl border border-slate-800/90 bg-slate-950/80 px-2.5 py-1 text-[10px] text-slate-400 backdrop-blur-md">
        <span>Click any dashed branch to fork onto it · Click a hub to inspect</span>
      </div>

      {mapError && (
        <div className="pointer-events-none absolute inset-x-3 bottom-12 flex justify-center">
          <div className="rounded-xl border border-rose-500/40 bg-rose-950/90 px-3 py-1.5 text-xs text-rose-200 shadow-lg backdrop-blur-md">
            Map warning: {mapError}
          </div>
        </div>
      )}
    </div>
  );
}
