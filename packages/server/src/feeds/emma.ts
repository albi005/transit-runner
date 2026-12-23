import type {
  CorridorAlert,
  CorridorLeg,
  Place,
  VehicleMarker,
} from "@commute/shared";
import { Context, Data, Effect, Layer } from "effect";
import {
  type DiscoveredStop,
  type NormalizedStopTime,
  type NormalizedTrip,
  cleanStopName,
  formatLineLabel,
  normalizeMode,
  resolveBadgeColors,
} from "./types.js";

const EMMA_GRAPHQL_URL = "https://mavplusz.hu/otp2-backend/otp/routers/default/index/graphql";

export class EmmaFeedError extends Data.TaggedError("EmmaFeedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface EmmaPlanParams {
  readonly fromLat: number;
  readonly fromLon: number;
  readonly toLat: number;
  readonly toLon: number;
  readonly date?: string;
  readonly time?: string;
  readonly arriveBy?: boolean;
  readonly numItineraries?: number;
  readonly walkSpeedMps?: number;
  readonly walkReluctance?: number;
  readonly minTransferTimeSec?: number;
}

export interface RawEmmaItinerary {
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly durationSec: number;
  readonly walkDistanceMeters: number;
  readonly legs: ReadonlyArray<CorridorLeg>;
}

export interface GeoBbox {
  readonly swLat: number;
  readonly swLon: number;
  readonly neLat: number;
  readonly neLon: number;
}

export interface EmmaFeedShape {
  readonly discoverStops: (
    lat: number,
    lon: number,
    radiusMeters?: number,
  ) => Effect.Effect<ReadonlyArray<DiscoveredStop>, EmmaFeedError>;
  readonly fetchStationDepartures: (
    stationOrStopIds: ReadonlyArray<{ readonly id: string; readonly isStation: boolean }>,
    options?: { readonly startTimeEpochSec?: number; readonly timeRangeSec?: number; readonly count?: number },
  ) => Effect.Effect<ReadonlyArray<NormalizedTrip>, EmmaFeedError>;
  readonly planMultimodal: (
    params: EmmaPlanParams,
  ) => Effect.Effect<ReadonlyArray<RawEmmaItinerary>, EmmaFeedError>;
  readonly fetchVehicles: (
    bbox: GeoBbox,
  ) => Effect.Effect<ReadonlyArray<VehicleMarker>, EmmaFeedError>;
  readonly fetchAlerts: (
    relevantLines?: ReadonlySet<string>,
  ) => Effect.Effect<ReadonlyArray<CorridorAlert>, EmmaFeedError>;
  readonly searchStops: (query: string) => Effect.Effect<ReadonlyArray<Place>, EmmaFeedError>;
}

export class EmmaFeed extends Context.Service<EmmaFeed, EmmaFeedShape>()(
  "@transit/server/EmmaFeed",
) {}

function postGraphql<T>(query: string): Effect.Effect<T, EmmaFeedError> {
  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 16_000);
      try {
        const res = await fetch(EMMA_GRAPHQL_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://mavplusz.hu",
            Referer: "https://mavplusz.hu/otp-ui/",
            "User-Agent": "transit-runner/2.0",
          },
          body: JSON.stringify({ query }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`EMMA GraphQL HTTP ${res.status}`);
        const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
        if (!json.data) {
          throw new Error(json.errors?.[0]?.message ?? "EMMA returned empty data");
        }
        return json.data;
      } finally {
        clearTimeout(timer);
      }
    },
    catch: (cause) =>
      new EmmaFeedError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });
}

function escapeGql(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

interface RawDeparture {
  serviceDay: number;
  realtime: boolean;
  stop?: { platformCode?: string | null };
  trip: {
    gtfsId: string;
    tripShortName: string | null;
    tripHeadsign: string | null;
    route: {
      shortName: string | null;
      longName: string | null;
      mode: string;
      color: string | null;
      textColor: string | null;
      agency?: { name: string } | null;
    };
    stoptimesForDate: Array<{
      serviceDay: number;
      scheduledArrival: number;
      realtimeArrival: number;
      arrivalDelay: number;
      scheduledDeparture: number;
      realtimeDeparture: number;
      departureDelay: number;
      realtime: boolean;
      stop: {
        gtfsId: string;
        name: string;
        lat: number;
        lon: number;
        platformCode: string | null;
        parentStation?: { gtfsId: string } | null;
      };
    }>;
  };
}

const DEPARTURE_FRAGMENT = `
  serviceDay
  realtime
  stop { platformCode }
  trip {
    gtfsId
    tripShortName
    tripHeadsign
    route {
      shortName
      longName
      mode
      color
      textColor
      agency { name }
    }
    stoptimesForDate {
      serviceDay
      scheduledArrival
      realtimeArrival
      arrivalDelay
      scheduledDeparture
      realtimeDeparture
      departureDelay
      realtime
      stop {
        gtfsId
        name
        lat
        lon
        platformCode
        parentStation { gtfsId }
      }
    }
  }
`;

function parseNormalizedTrip(dep: RawDeparture): NormalizedTrip | null {
  const trip = dep.trip;
  if (!trip?.stoptimesForDate || trip.stoptimesForDate.length < 2) return null;

  const mode = normalizeMode(trip.route.mode);
  const { displayLine, trainNumber, isInterCity } = formatLineLabel(
    mode,
    trip.route.shortName,
    trip.route.longName,
    trip.tripShortName,
  );
  const { bg, fg } = resolveBadgeColors(mode, trip.route.color, trip.route.textColor, displayLine);
  const agencyName = trip.route.agency?.name ?? "Transit";

  const stops: NormalizedStopTime[] = trip.stoptimesForDate.map((st) => {
    const baseMs = st.serviceDay * 1000;
    return {
      stopId: st.stop.gtfsId,
      parentStationId: st.stop.parentStation?.gtfsId ?? null,
      stopName: cleanStopName(st.stop.name),
      lat: st.stop.lat,
      lon: st.stop.lon,
      platform: st.stop.platformCode || null,
      scheduledArrivalMs: baseMs + st.scheduledArrival * 1000,
      realtimeArrivalMs: baseMs + st.realtimeArrival * 1000,
      arrivalDelaySec: st.arrivalDelay ?? 0,
      scheduledDepartureMs: baseMs + st.scheduledDeparture * 1000,
      realtimeDepartureMs: baseMs + st.realtimeDeparture * 1000,
      departureDelaySec: st.departureDelay ?? 0,
      realTime: Boolean(st.realtime),
      dataSource: "emma",
    };
  });

  return {
    tripId: trip.gtfsId,
    mode,
    displayLine,
    trainNumber,
    headsign: trip.tripHeadsign,
    agencyName,
    badgeBg: bg,
    badgeFg: fg,
    isInterCity,
    stops,
  };
}

function deduplicateTrips(trips: ReadonlyArray<NormalizedTrip>): NormalizedTrip[] {
  const byId = new Map<string, NormalizedTrip>();
  for (const t of trips) {
    if (!byId.has(t.tripId)) byId.set(t.tripId, t);
  }
  const byRailKey = new Map<string, NormalizedTrip>();
  const others: NormalizedTrip[] = [];

  for (const t of byId.values()) {
    if (t.mode !== "RAIL" || !t.trainNumber) {
      others.push(t);
      continue;
    }
    // Deduplicate coupled InterCity / gyorsvonat pairs sharing trainNumber + overlapping departure window
    const firstDepMin = Math.round((t.stops[0]?.scheduledDepartureMs ?? 0) / 300_000);
    const key = `${t.trainNumber}:${firstDepMin}`;
    const existing = byRailKey.get(key);
    if (!existing) {
      byRailKey.set(key, t);
    } else if (t.isInterCity && !existing.isInterCity) {
      byRailKey.set(key, t);
    } else if (t.isInterCity === existing.isInterCity && t.displayLine.length < existing.displayLine.length) {
      byRailKey.set(key, t);
    }
  }
  return [...byRailKey.values(), ...others];
}

export const EmmaFeedLive: Layer.Layer<EmmaFeed> = Layer.succeed(EmmaFeed, {
  discoverStops: (lat, lon, radiusMeters = 750) =>
    Effect.gen(function* () {
      const query = `{
        stopsByRadius(lat: ${lat}, lon: ${lon}, radius: ${Math.round(radiusMeters)}) {
          edges {
            node {
              distance
              stop {
                gtfsId
                name
                lat
                lon
                vehicleMode
                parentStation { gtfsId }
              }
            }
          }
        }
      }`;

      interface Resp {
        stopsByRadius?: {
          edges?: Array<{
            node?: {
              distance: number;
              stop: {
                gtfsId: string;
                name: string;
                lat: number;
                lon: number;
                vehicleMode?: string | null;
                parentStation?: { gtfsId: string } | null;
              };
            };
          }>;
        };
      }

      const data = yield* postGraphql<Resp>(query);
      const out: DiscoveredStop[] = [];
      for (const edge of data.stopsByRadius?.edges ?? []) {
        const node = edge.node;
        if (!node?.stop) continue;
        out.push({
          gtfsId: node.stop.gtfsId,
          parentStationId: node.stop.parentStation?.gtfsId ?? null,
          name: cleanStopName(node.stop.name),
          lat: node.stop.lat,
          lon: node.stop.lon,
          mode: node.stop.vehicleMode ?? null,
          distanceMeters: Math.round(node.distance),
        });
      }
      return out.sort((a, b) => a.distanceMeters - b.distanceMeters);
    }),

  fetchStationDepartures: (targets, options) =>
    Effect.gen(function* () {
      if (targets.length === 0) return [];
      const startTimeArg = options?.startTimeEpochSec
        ? `startTime: ${Math.floor(options.startTimeEpochSec)}, `
        : "";
      const timeRange = options?.timeRangeSec ?? 9000;
      const count = options?.count ?? 40;

      // Deduplicate & cap batch size to keep GraphQL payload lean and fast
      const unique: Array<{ id: string; isStation: boolean }> = [];
      const seen = new Set<string>();
      for (const t of targets) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        unique.push(t);
        if (unique.length >= 20) break;
      }

      const query = `{\n${unique
        .map(
          (t, i) =>
            `  q${i}: ${t.isStation ? "station" : "stop"}(id: "${escapeGql(t.id)}") { stoptimesWithoutPatterns(${startTimeArg}numberOfDepartures: ${count}, timeRange: ${timeRange}) { ${DEPARTURE_FRAGMENT} } }`,
        )
        .join("\n")}\n}`;

      const data = yield* postGraphql<Record<string, { stoptimesWithoutPatterns?: RawDeparture[] } | null>>(
        query,
      );

      const trips: NormalizedTrip[] = [];
      for (const node of Object.values(data)) {
        for (const dep of node?.stoptimesWithoutPatterns ?? []) {
          const parsed = parseNormalizedTrip(dep);
          if (parsed) trips.push(parsed);
        }
      }
      return deduplicateTrips(trips);
    }),

  planMultimodal: (params) =>
    Effect.gen(function* () {
      const args: string[] = [
        `from: { lat: ${params.fromLat}, lon: ${params.fromLon} }`,
        `to: { lat: ${params.toLat}, lon: ${params.toLon} }`,
        `numItineraries: ${params.numItineraries ?? 9}`,
        `arriveBy: ${params.arriveBy ? "true" : "false"}`,
        `walkReluctance: ${params.walkReluctance ?? 2.2}`,
        `transportModes: [{ mode: WALK }, { mode: TRANSIT }]`,
      ];
      if (params.date) args.push(`date: "${escapeGql(params.date)}"`);
      if (params.time) args.push(`time: "${escapeGql(params.time)}"`);
      if (params.walkSpeedMps) args.push(`walkSpeed: ${params.walkSpeedMps.toFixed(2)}`);
      if (params.minTransferTimeSec !== undefined) {
        args.push(`minTransferTime: ${Math.round(params.minTransferTimeSec)}`);
      }

      const query = `{
        plan(${args.join(", ")}) {
          itineraries {
            startTime
            endTime
            duration
            walkDistance
            legs {
              mode
              startTime
              endTime
              duration
              distance
              realTime
              departureDelay
              arrivalDelay
              from {
                name
                lat
                lon
                stop { gtfsId platformCode parentStation { gtfsId } }
              }
              to {
                name
                lat
                lon
                stop { gtfsId platformCode parentStation { gtfsId } }
              }
              route {
                shortName
                longName
                color
                textColor
                agency { name }
              }
              trip {
                gtfsId
                tripShortName
                tripHeadsign
              }
              legGeometry {
                points
              }
            }
          }
        }
      }`;

      interface RawLeg {
        mode: string;
        startTime: number;
        endTime: number;
        duration: number;
        distance: number;
        realTime?: boolean;
        departureDelay?: number;
        arrivalDelay?: number;
        from: {
          name: string;
          lat: number;
          lon: number;
          stop?: {
            gtfsId?: string | null;
            platformCode?: string | null;
            parentStation?: { gtfsId?: string | null } | null;
          } | null;
        };
        to: {
          name: string;
          lat: number;
          lon: number;
          stop?: {
            gtfsId?: string | null;
            platformCode?: string | null;
            parentStation?: { gtfsId?: string | null } | null;
          } | null;
        };
        route?: {
          shortName?: string | null;
          longName?: string | null;
          color?: string | null;
          textColor?: string | null;
          agency?: { name?: string | null } | null;
        } | null;
        trip?: {
          gtfsId?: string | null;
          tripShortName?: string | null;
          tripHeadsign?: string | null;
        } | null;
        legGeometry?: {
          points?: string | null;
        } | null;
      }

      interface Resp {
        plan?: {
          itineraries?: Array<{
            startTime: number;
            endTime: number;
            duration: number;
            walkDistance: number;
            legs: RawLeg[];
          }>;
        };
      }

      const data = yield* postGraphql<Resp>(query);
      const out: RawEmmaItinerary[] = [];

      for (const it of data.plan?.itineraries ?? []) {
        if (!it.legs || it.legs.length === 0) continue;
        const legs: CorridorLeg[] = it.legs.map((l) => {
          const mode = normalizeMode(l.mode);
          const { displayLine, trainNumber } =
            mode === "WALK"
              ? { displayLine: "Walk", trainNumber: null }
              : formatLineLabel(
                  mode,
                  l.route?.shortName,
                  l.route?.longName,
                  l.trip?.tripShortName,
                );
          const { bg, fg } = resolveBadgeColors(
            mode,
            l.route?.color,
            l.route?.textColor,
            displayLine,
          );
          return {
            mode,
            startTimeMs: l.startTime,
            endTimeMs: l.endTime,
            durationSec: Math.round(l.duration),
            distanceMeters: Math.round(l.distance),
            realTime: Boolean(l.realTime),
            dataSource: "emma",
            departureDelaySec: l.departureDelay ?? 0,
            arrivalDelaySec: l.arrivalDelay ?? 0,
            fromName: cleanStopName(l.from.name),
            fromStopId: l.from.stop?.gtfsId ?? null,
            fromLat: l.from.lat,
            fromLon: l.from.lon,
            fromPlatform: l.from.stop?.platformCode || null,
            toName: cleanStopName(l.to.name),
            toStopId: l.to.stop?.gtfsId ?? null,
            toLat: l.to.lat,
            toLon: l.to.lon,
            toPlatform: l.to.stop?.platformCode || null,
            displayLine,
            headsign: l.trip?.tripHeadsign ?? null,
            trainNumber,
            tripId: l.trip?.gtfsId ?? null,
            agencyName: l.route?.agency?.name ?? null,
            badgeBg: bg,
            badgeFg: fg,
            requiredSpeedKmh: null,
            bubi: null,
            liveVehicle: null,
            geometry: l.legGeometry?.points ?? null,
          };
        });

        out.push({
          startTimeMs: it.startTime,
          endTimeMs: it.endTime,
          durationSec: Math.round(it.duration),
          walkDistanceMeters: Math.round(it.walkDistance),
          legs,
        });
      }

      return out;
    }),

  fetchVehicles: (bbox) =>
    Effect.gen(function* () {
      const query = `{
        vehiclePositions(
          swLat: ${bbox.swLat},
          swLon: ${bbox.swLon},
          neLat: ${bbox.neLat},
          neLon: ${bbox.neLon}
        ) {
          vehicleId
          lat
          lon
          speed
          heading
          lastUpdated
          label
          stopRelationship { status }
          trip {
            gtfsId
            tripShortName
            tripHeadsign
            route {
              shortName
              longName
              mode
              agency { name }
            }
          }
        }
      }`;

      interface RawVehicle {
        vehicleId: string;
        lat: number;
        lon: number;
        speed: number | null;
        heading: number | null;
        lastUpdated: number | null;
        stopRelationship?: { status?: string | null } | null;
        trip?: {
          gtfsId?: string | null;
          tripShortName?: string | null;
          tripHeadsign?: string | null;
          route?: {
            shortName?: string | null;
            longName?: string | null;
            mode?: string | null;
            agency?: { name?: string | null } | null;
          } | null;
        } | null;
      }

      const data = yield* postGraphql<{ vehiclePositions?: RawVehicle[] }>(query);
      return (data.vehiclePositions ?? []).map((v): VehicleMarker => {
        const mode = normalizeMode(v.trip?.route?.mode);
        const { displayLine } = formatLineLabel(
          mode,
          v.trip?.route?.shortName,
          v.trip?.route?.longName,
          v.trip?.tripShortName,
        );
        return {
          vehicleId: v.vehicleId,
          source: "emma",
          agency: v.trip?.route?.agency?.name ?? "Transit",
          mode,
          line: displayLine,
          headsign: v.trip?.tripHeadsign ?? null,
          tripId: v.trip?.gtfsId ?? null,
          lat: v.lat,
          lon: v.lon,
          speedKmh:
            v.speed !== null && Number.isFinite(v.speed)
              ? Math.round(v.speed * 3.6 * 10) / 10
              : null,
          heading: v.heading ?? null,
          status: v.stopRelationship?.status ?? null,
          lastUpdatedMs: v.lastUpdated ? v.lastUpdated * 1000 : Date.now(),
          isStalled: false,
          stalledSeconds: 0,
        };
      });
    }),

  fetchAlerts: (relevantLines) =>
    Effect.gen(function* () {
      const query = `{
        alerts {
          alertHeaderText
          alertDescriptionText
          entities {
            ... on Route { shortName }
          }
        }
      }`;

      interface RawAlert {
        alertHeaderText: string | null;
        alertDescriptionText: string | null;
        entities?: Array<{ shortName?: string | null }>;
      }

      const data = yield* postGraphql<{ alerts?: RawAlert[] }>(query);
      const alerts: CorridorAlert[] = [];
      const seen = new Set<string>();

      for (const a of data.alerts ?? []) {
        const header = (a.alertHeaderText ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        if (!header || seen.has(header)) continue;
        const desc = (a.alertDescriptionText ?? "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();

        const lines = new Set<string>();
        let relevant = !relevantLines || relevantLines.size === 0;
        for (const e of a.entities ?? []) {
          const clean = (e.shortName ?? "").replace(/<[^>]+>/g, "").trim();
          if (!clean) continue;
          lines.add(clean);
          if (relevantLines?.has(clean)) relevant = true;
        }
        if (!relevant) continue;
        seen.add(header);
        alerts.push({
          id: `emma-${alerts.length}-${header.slice(0, 24)}`,
          source: "emma",
          header,
          description: desc.slice(0, 320),
          affectedLines: [...lines].slice(0, 8),
        });
        if (alerts.length >= 12) break;
      }
      return alerts;
    }),

  searchStops: (queryText) =>
    Effect.gen(function* () {
      const clean = queryText.trim();
      if (clean.length < 2) return [];
      const query = `{
        stops(name: "${escapeGql(clean)}") {
          gtfsId
          name
          lat
          lon
          vehicleMode
        }
      }`;

      interface Resp {
        stops?: Array<{
          gtfsId: string;
          name: string;
          lat: number;
          lon: number;
          vehicleMode?: string | null;
        }>;
      }

      const data = yield* postGraphql<Resp>(query);
      const seenNames = new Set<string>();
      const out: Place[] = [];

      for (const s of data.stops ?? []) {
        const key = `${s.name.toLowerCase()}:${s.lat.toFixed(3)}:${s.lon.toFixed(3)}`;
        if (seenNames.has(key)) continue;
        seenNames.add(key);
        const shortName = s.name.replace(/^Budapest,\s*/i, "");
        out.push({
          id: `stop-${s.gtfsId}`,
          name: s.name,
          shortName: shortName.length > 26 ? `${shortName.slice(0, 25)}…` : shortName,
          address: s.vehicleMode ? `${s.vehicleMode} stop` : "Transit stop",
          lat: s.lat,
          lon: s.lon,
        });
        if (out.length >= 6) break;
      }
      return out;
    }),
});
