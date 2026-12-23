import {
  BUDAPEST_RAIL_HUBS,
  type BubiDockStatus,
  type CorridorItinerary,
  type CorridorLeg,
  type JourneyEdge,
  type JourneyGraph,
  type JourneyNode,
  type Place,
  type RouteTag,
  haversineMeters,
} from "@commute/shared";
import { type BubiStationRecord, findNearestBubiDocks } from "../feeds/bubi.js";

function isWalkOrRun(mode: CorridorLeg["mode"]): boolean {
  return mode === "WALK" || mode === "RUN";
}

interface MutableHub {
  id: string;
  kind: "origin" | "hub" | "destination";
  name: string;
  lat: number;
  lon: number;
  stopIds: Set<string>;
}

interface RawMove {
  fromNodeId: string;
  toNodeId: string;
  primaryLeg: CorridorLeg;
  legs: CorridorLeg[];
  fareHuf: number | null;
  fareLabel: string | null;
  coveredByPass: boolean;
  reservationRequired: boolean;
  requiredSpeedKmh: number;
  catchProbability: number | null;
  tags: RouteTag[];
}

/**
 * Compiles all Pareto-enriched itineraries into a unified, forkable Journey DAG:
 * - Clusters co-located platforms/docks at interchanges (e.g. M4 + Bus + Bubi + Rail at Kelenföld)
 *   into single logical Decision Hub nodes.
 * - Deduplicates shared transport moves across itineraries.
 * - Runs backwards reachability DP to compute each branch's earliest reachable destination arrival.
 */
export function compileJourneyGraph(params: {
  readonly origin: Place;
  readonly destination: Place;
  readonly itineraries: ReadonlyArray<CorridorItinerary>;
  readonly bubiStations: ReadonlyArray<BubiStationRecord>;
  readonly generatedAtMs: number;
}): JourneyGraph {
  const { origin, destination, itineraries, bubiStations, generatedAtMs } = params;

  const hubs = new Map<string, MutableHub>();
  const originNode: MutableHub = {
    id: "origin",
    kind: "origin",
    name: origin.shortName,
    lat: origin.lat,
    lon: origin.lon,
    stopIds: new Set(),
  };
  const destNode: MutableHub = {
    id: "dest",
    kind: "destination",
    name: destination.shortName,
    lat: destination.lat,
    lon: destination.lon,
    stopIds: new Set(),
  };
  hubs.set("origin", originNode);
  hubs.set("dest", destNode);

  const resolveOrCreateHub = (
    name: string,
    lat: number,
    lon: number,
    stopId: string | null,
    preferName: boolean,
  ): string => {
    // 1. Snap to origin/dest if right next to them (<220m)
    if (haversineMeters(lat, lon, origin.lat, origin.lon) < 220) {
      if (stopId) originNode.stopIds.add(stopId);
      return "origin";
    }
    if (haversineMeters(lat, lon, destination.lat, destination.lon) < 220) {
      if (stopId) destNode.stopIds.add(stopId);
      return "dest";
    }

    // 2. Snap to well-known major Budapest rail hubs (550m radius) so M4/Bus/Bubi/Rail unify cleanly!
    const major = BUDAPEST_RAIL_HUBS.find(
      (h) => haversineMeters(lat, lon, h.lat, h.lon) < 550,
    );
    if (major) {
      const id = `hub:${major.id}`;
      let existing = hubs.get(id);
      if (!existing) {
        existing = {
          id,
          kind: "hub",
          name: major.name,
          lat: major.lat,
          lon: major.lon,
          stopIds: new Set([major.emmaStationId]),
        };
        hubs.set(id, existing);
      }
      if (stopId) existing.stopIds.add(stopId);
      return id;
    }

    // 3. Geographic cluster within 450m of an existing intermediate hub
    for (const h of hubs.values()) {
      if (h.kind !== "hub") continue;
      if (haversineMeters(lat, lon, h.lat, h.lon) < 450) {
        if (stopId) h.stopIds.add(stopId);
        if (preferName && name.length > 0 && name.length < h.name.length + 6) {
          h.name = name;
        }
        return h.id;
      }
    }

    // 4. Create new hub node
    const cleanSlug = name
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 24);
    const id = `hub:${cleanSlug || "stop"}-${Math.round(lat * 1000)}-${Math.round(lon * 1000)}`;
    const node: MutableHub = {
      id,
      kind: "hub",
      name,
      lat,
      lon,
      stopIds: new Set(stopId ? [stopId] : []),
    };
    hubs.set(id, node);
    return id;
  };

  // Extract actionable moves per itinerary
  const edgeMap = new Map<string, JourneyEdge>();
  const itineraryEdgePaths: string[][] = [];

  for (const it of itineraries) {
    const mechIndices: number[] = [];
    for (let i = 0; i < it.legs.length; i++) {
      if (!isWalkOrRun(it.legs[i].mode)) mechIndices.push(i);
    }

    const moves: RawMove[] = [];

    if (mechIndices.length === 0) {
      // Pure walk itinerary
      const first = it.legs[0];
      if (!first) continue;
      moves.push({
        fromNodeId: "origin",
        toNodeId: "dest",
        primaryLeg: first,
        legs: [...it.legs],
        fareHuf: it.fareHuf,
        fareLabel: it.fareLabel,
        coveredByPass: it.coveredByPass,
        reservationRequired: false,
        requiredSpeedKmh: it.requiredAccessSpeedKmh,
        catchProbability: null,
        tags: [...it.tags],
      });
    } else {
      // Build hub sequence: origin -> hub_1 -> ... -> hub_{k-1} -> dest
      const nodeSeq: string[] = ["origin"];
      for (let m = 0; m < mechIndices.length - 1; m++) {
        const curLeg = it.legs[mechIndices[m]];
        const nextLeg = it.legs[mechIndices[m + 1]];
        // Prefer rail/coach/subway stop coordinate & name as hub anchor
        const nextIsTrunk =
          nextLeg.mode === "RAIL" || nextLeg.mode === "COACH" || nextLeg.mode === "SUBWAY";
        const anchorLat = nextIsTrunk ? nextLeg.fromLat : curLeg.toLat;
        const anchorLon = nextIsTrunk ? nextLeg.fromLon : curLeg.toLon;
        const anchorName = nextIsTrunk ? nextLeg.fromName : curLeg.toName;
        const anchorStop = nextIsTrunk ? nextLeg.fromStopId : curLeg.toStopId;
        const hubId = resolveOrCreateHub(anchorName, anchorLat, anchorLon, anchorStop, nextIsTrunk);
        nodeSeq.push(hubId);
      }
      nodeSeq.push("dest");

      // Slice itinerary legs into moves between consecutive nodes
      let cursor = 0;
      for (let m = 0; m < mechIndices.length; m++) {
        const mechIdx = mechIndices[m];
        const isLast = m === mechIndices.length - 1;
        const endSlice = isLast ? it.legs.length : mechIdx + 1;
        const subLegs = it.legs.slice(cursor, endSlice);
        cursor = endSlice;

        const fromNodeId = nodeSeq[m];
        const toNodeId = nodeSeq[m + 1];
        if (fromNodeId === toNodeId) continue;

        const primaryLeg = it.legs[mechIdx];
        const transfer = m > 0 ? it.transferAnalyses[m - 1] ?? null : null;
        const carriesRailFare = primaryLeg.mode === "RAIL" || (m === 0 && !it.legs.some((l) => l.mode === "RAIL"));

        // Special case: if last move has a long final walk (>1000m) after a rail/coach hub,
        // split it into (hub -> station_hub via rail/coach) + (station_hub -> dest via Walk)
        // so that a bus egress from the same station hub cleanly forks side-by-side with Walking!
        const trailingWalk =
          isLast && subLegs.length >= 2 && isWalkOrRun(subLegs[subLegs.length - 1].mode)
            ? subLegs[subLegs.length - 1]
            : null;
        if (
          trailingWalk &&
          trailingWalk.distanceMeters >= 950 &&
          (primaryLeg.mode === "RAIL" || primaryLeg.mode === "COACH")
        ) {
          const stationHubId = resolveOrCreateHub(
            primaryLeg.toName,
            primaryLeg.toLat,
            primaryLeg.toLon,
            primaryLeg.toStopId,
            true,
          );
          if (stationHubId !== fromNodeId && stationHubId !== "dest") {
            const rideSubLegs = subLegs.slice(0, subLegs.length - 1);
            moves.push({
              fromNodeId,
              toNodeId: stationHubId,
              primaryLeg,
              legs: rideSubLegs,
              fareHuf: carriesRailFare ? it.fareHuf : null,
              fareLabel: carriesRailFare ? it.fareLabel : null,
              coveredByPass: carriesRailFare ? it.coveredByPass : false,
              reservationRequired: primaryLeg.mode === "RAIL" ? it.reservationRequired : false,
              requiredSpeedKmh: m === 0 ? it.requiredAccessSpeedKmh : 5.0,
              catchProbability: transfer?.catchProbability ?? null,
              tags: m === 0 ? [...it.tags] : primaryLeg.mode === "RAIL" && it.reservationRequired ? ["RESERVATION_REQUIRED"] : [],
            });
            moves.push({
              fromNodeId: stationHubId,
              toNodeId: "dest",
              primaryLeg: {
                ...trailingWalk,
                displayLine: `Walk ${(trailingWalk.distanceMeters / 1000).toFixed(1)} km`,
              },
              legs: [trailingWalk],
              fareHuf: 0,
              fareLabel: "Free walk",
              coveredByPass: true,
              reservationRequired: false,
              requiredSpeedKmh: 5.0,
              catchProbability: 0.99,
              tags: [],
            });
            continue;
          }
        }

        moves.push({
          fromNodeId,
          toNodeId,
          primaryLeg,
          legs: subLegs,
          fareHuf: carriesRailFare ? it.fareHuf : null,
          fareLabel: carriesRailFare ? it.fareLabel : null,
          coveredByPass: carriesRailFare ? it.coveredByPass : false,
          reservationRequired: primaryLeg.mode === "RAIL" ? it.reservationRequired : false,
          requiredSpeedKmh: m === 0 ? it.requiredAccessSpeedKmh : 5.0,
          catchProbability: transfer?.catchProbability ?? null,
          tags:
            m === 0
              ? [...it.tags]
              : primaryLeg.mode === "BIKE_SHARE"
                ? ["BUBI_EXPRESS"]
                : primaryLeg.mode === "RAIL" && it.reservationRequired
                  ? ["RESERVATION_REQUIRED"]
                  : [],
        });
      }
    }

    const pathEdgeIds: string[] = [];
    for (const mv of moves) {
      const p = mv.primaryLeg;
      const isOnDemand =
        p.mode === "BIKE_SHARE" || p.mode === "WALK" || p.mode === "RUN";
      // Deduplicate identical moves across routes
      const edgeSig = isOnDemand
        ? `${mv.fromNodeId}->${mv.toNodeId}:${p.mode}:${p.displayLine}`
        : `${mv.fromNodeId}->${mv.toNodeId}:${p.mode}:${p.tripId ?? p.displayLine}:${Math.round(p.startTimeMs / 60_000)}`;

      const startTimeMs = mv.legs[0].startTimeMs;
      const endTimeMs = mv.legs[mv.legs.length - 1].endTimeMs;
      const walkMeters = mv.legs
        .filter((l) => isWalkOrRun(l.mode))
        .reduce((acc, l) => acc + l.distanceMeters, 0);
      const bikeMeters = mv.legs
        .filter((l) => l.mode === "BIKE_SHARE")
        .reduce((acc, l) => acc + l.distanceMeters, 0);

      const existing = edgeMap.get(edgeSig);
      if (!existing) {
        edgeMap.set(edgeSig, {
          id: edgeSig,
          fromNodeId: mv.fromNodeId,
          toNodeId: mv.toNodeId,
          mode: p.mode,
          displayLine: p.displayLine,
          headsign: p.headsign,
          platform: p.fromPlatform,
          badgeBg: p.badgeBg,
          badgeFg: p.badgeFg,
          startTimeMs,
          boardTimeMs: p.startTimeMs,
          endTimeMs,
          durationSec: Math.max(30, Math.round((endTimeMs - startTimeMs) / 1000)),
          walkMeters,
          bikeMeters,
          realTime: p.realTime,
          dataSource: p.dataSource,
          departureDelaySec: p.departureDelaySec,
          fareHuf: mv.fareHuf,
          fareLabel: mv.fareLabel,
          coveredByPass: mv.coveredByPass,
          reservationRequired: mv.reservationRequired,
          requiredSpeedKmh: mv.requiredSpeedKmh,
          catchProbability: mv.catchProbability,
          bestDestArrivalMs: endTimeMs,
          deltaFromBestMin: 0,
          tags: [...new Set(mv.tags)],
          isOnDemand,
          legs: mv.legs,
          liveVehicle: p.liveVehicle,
        });
      } else {
        // Merge helpful tags / fare / higher-precision vehicle info if missing on first hit
        const mergedTags = [...new Set([...existing.tags, ...mv.tags])];
        edgeMap.set(edgeSig, {
          ...existing,
          tags: mergedTags,
          fareHuf: existing.fareHuf ?? mv.fareHuf,
          fareLabel: existing.fareLabel ?? mv.fareLabel,
          coveredByPass: existing.coveredByPass || mv.coveredByPass,
          liveVehicle: existing.liveVehicle ?? p.liveVehicle,
        });
      }
      pathEdgeIds.push(edgeSig);
    }

    if (pathEdgeIds.length > 0) {
      itineraryEdgePaths.push(pathEdgeIds);
    }
  }

  // Build adjacency & compute topological stage depths from origin
  const edges = [...edgeMap.values()];
  const outByNode = new Map<string, JourneyEdge[]>();
  const inByNode = new Map<string, JourneyEdge[]>();
  for (const id of hubs.keys()) {
    outByNode.set(id, []);
    inByNode.set(id, []);
  }
  for (const e of edges) {
    outByNode.get(e.fromNodeId)?.push(e);
    inByNode.get(e.toNodeId)?.push(e);
  }

  // BFS stage calculation (longest acyclic depth capped at 4, dest always at maxStage)
  const stageMap = new Map<string, number>();
  stageMap.set("origin", 0);
  for (let pass = 0; pass < 4; pass++) {
    for (const e of edges) {
      if (e.toNodeId === "dest") continue;
      const fromStage = stageMap.get(e.fromNodeId);
      if (fromStage === undefined) continue;
      const prev = stageMap.get(e.toNodeId) ?? 0;
      if (fromStage + 1 > prev && fromStage + 1 <= 3) {
        stageMap.set(e.toNodeId, fromStage + 1);
      }
    }
  }
  let maxHubStage = 0;
  for (const [id, st] of stageMap.entries()) {
    if (id !== "dest" && st > maxHubStage) maxHubStage = st;
  }
  stageMap.set("dest", maxHubStage + 1);

  // Backwards DP to compute earliest achievable destination arrival from every edge!
  const edgeBestDest = new Map<string, number>();
  for (const e of edges) {
    edgeBestDest.set(e.id, e.toNodeId === "dest" ? e.endTimeMs : Number.POSITIVE_INFINITY);
  }

  for (let iter = 0; iter < 5; iter++) {
    let changed = false;
    for (const e of edges) {
      if (e.toNodeId === "dest") continue;
      const onward = outByNode.get(e.toNodeId) ?? [];
      let best = Number.POSITIVE_INFINITY;
      for (const nxt of onward) {
        const nxtDest = edgeBestDest.get(nxt.id) ?? Number.POSITIVE_INFINITY;
        if (!Number.isFinite(nxtDest)) continue;
        if (nxt.isOnDemand) {
          // On-demand leg (Bubi or Walk) leaves right after e arrives!
          const candidateDest =
            nxt.toNodeId === "dest" ? e.endTimeMs + nxt.durationSec * 1000 : nxtDest;
          if (candidateDest < best) best = candidateDest;
        } else if (nxt.boardTimeMs >= e.endTimeMs + 60_000) {
          if (nxtDest < best) best = nxtDest;
        }
      }
      if (best < (edgeBestDest.get(e.id) ?? Number.POSITIVE_INFINITY)) {
        edgeBestDest.set(e.id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Fallback for any edge whose strict +60s transfer had no match (use itinerary's own arrival)
  const overallBestDestMs = Math.min(
    ...itineraries.map((i) => i.endTimeMs),
    ...[...edgeBestDest.values()].filter(Number.isFinite),
  );

  const finalizedEdges: JourneyEdge[] = edges
    .map((e) => {
      const dpDest = edgeBestDest.get(e.id);
      const bestDestArrivalMs =
        dpDest !== undefined && Number.isFinite(dpDest) ? dpDest : e.endTimeMs;
      const deltaFromBestMin = Number.isFinite(overallBestDestMs)
        ? Math.max(0, Math.round((bestDestArrivalMs - overallBestDestMs) / 60_000))
        : 0;
      return {
        ...e,
        bestDestArrivalMs,
        deltaFromBestMin,
      };
    })
    .sort((a, b) => a.bestDestArrivalMs - b.bestDestArrivalMs || a.startTimeMs - b.startTimeMs);

  // Re-index sorted edge IDs per node
  const finalOut = new Map<string, string[]>();
  const finalIn = new Map<string, string[]>();
  const earliestAtNode = new Map<string, number>();
  const bestDestFromNode = new Map<string, number>();
  for (const id of hubs.keys()) {
    finalOut.set(id, []);
    finalIn.set(id, []);
  }
  for (const e of finalizedEdges) {
    finalOut.get(e.fromNodeId)?.push(e.id);
    finalIn.get(e.toNodeId)?.push(e.id);

    const prevArr = earliestAtNode.get(e.toNodeId);
    if (prevArr === undefined || e.endTimeMs < prevArr) {
      earliestAtNode.set(e.toNodeId, e.endTimeMs);
    }
    const prevBest = bestDestFromNode.get(e.fromNodeId);
    if (prevBest === undefined || e.bestDestArrivalMs < prevBest) {
      bestDestFromNode.set(e.fromNodeId, e.bestDestArrivalMs);
    }
  }

  // Only keep nodes that are origin, dest, or connected to at least one edge
  const finalizedNodes: JourneyNode[] = [...hubs.values()]
    .filter(
      (h) =>
        h.id === "origin" ||
        h.id === "dest" ||
        (finalOut.get(h.id)?.length ?? 0) > 0 ||
        (finalIn.get(h.id)?.length ?? 0) > 0,
    )
    .map((h): JourneyNode => {
      const docks: BubiDockStatus[] =
        bubiStations.length > 0
          ? findNearestBubiDocks(bubiStations, h.lat, h.lon, h.name, { maxMeters: 450, limit: 2 })
          : [];
      return {
        id: h.id,
        kind: h.kind,
        name: h.name,
        lat: h.lat,
        lon: h.lon,
        stage: stageMap.get(h.id) ?? 1,
        stopIds: [...h.stopIds],
        earliestArrivalMs: earliestAtNode.get(h.id) ?? generatedAtMs,
        bestDestArrivalMs:
          h.id === "dest"
            ? earliestAtNode.get("dest") ?? generatedAtMs
            : bestDestFromNode.get(h.id) ?? generatedAtMs,
        outgoingEdgeIds: finalOut.get(h.id) ?? [],
        incomingEdgeIds: finalIn.get(h.id) ?? [],
        bubiDocks: docks,
      };
    })
    .sort((a, b) => a.stage - b.stage || a.earliestArrivalMs - b.earliestArrivalMs);

  const recommendedPathEdgeIds = itineraryEdgePaths[0] ?? [];
  const recEdgeSet = new Set(recommendedPathEdgeIds);

  // Prune excess repeated departures of the exact same (fromNode -> toNode, line) at a node
  // so every Decision Node stays scannable (max 2 departures per identical line/target, always keeping recommended!)
  const keptEdgeIds = new Set<string>();
  const linePairCounts = new Map<string, number>();
  for (const e of finalizedEdges) {
    const key = `${e.fromNodeId}->${e.toNodeId}:${e.mode}:${e.displayLine}`;
    const count = linePairCounts.get(key) ?? 0;
    if (recEdgeSet.has(e.id) || count < 2) {
      keptEdgeIds.add(e.id);
      linePairCounts.set(key, count + 1);
    }
  }

  const prunedEdges = finalizedEdges.filter((e) => keptEdgeIds.has(e.id));
  const prunedNodes = finalizedNodes.map((n) => ({
    ...n,
    outgoingEdgeIds: n.outgoingEdgeIds.filter((id) => keptEdgeIds.has(id)),
    incomingEdgeIds: n.incomingEdgeIds.filter((id) => keptEdgeIds.has(id)),
  }));

  return {
    originNodeId: "origin",
    destinationNodeId: "dest",
    nodes: prunedNodes,
    edges: prunedEdges,
    recommendedPathEdgeIds,
    generatedAtMs,
  };
}
