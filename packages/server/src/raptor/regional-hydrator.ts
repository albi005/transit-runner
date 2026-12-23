import {
  BUDAPEST_RAIL_HUBS,
  type Place,
  type TransitMode,
  haversineMeters,
  isInBudapest,
} from "@commute/shared";
import { Context, Effect, Layer } from "effect";

const EMMA_GRAPHQL_URL = "https://mavplusz.hu/otp2-backend/otp/routers/default/index/graphql";

// Major Budapest intercity bus/coach terminals alongside Budapest rail hubs
const BUDAPEST_INTERCITY_HUBS: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly radius: number;
}> = [
  ...BUDAPEST_RAIL_HUBS.map((h) => ({
    id: h.id,
    name: h.name,
    lat: h.lat,
    lon: h.lon,
    radius: 500,
  })),
  {
    id: "nepliget",
    name: "Budapest, Népliget autóbusz-pályaudvar",
    lat: 47.4754,
    lon: 19.0992,
    radius: 400,
  },
  {
    id: "ujbuda-kozpont",
    name: "Budapest, Újbuda-központ",
    lat: 47.4743,
    lon: 19.0468,
    radius: 350,
  },
];

export interface RegionalStopPoint {
  readonly stopId: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly platformCode: string | null;
  readonly schedArrEpochSec: number;
  readonly rtArrEpochSec: number;
  readonly schedDepEpochSec: number;
  readonly rtDepEpochSec: number;
  readonly realTime: boolean;
}

export interface RegionalTrip {
  readonly tripId: string;
  readonly routeId: string;
  readonly mode: TransitMode;
  readonly displayLine: string;
  readonly trainNumber: string | null;
  readonly headsign: string | null;
  readonly agencyName: string;
  readonly badgeBg: string;
  readonly badgeFg: string;
  readonly geometry: string | null;
  readonly stops: ReadonlyArray<RegionalStopPoint>;
}

export interface RegionalOverlayBundle {
  readonly trips: ReadonlyArray<RegionalTrip>;
  readonly harvestedAtMs: number;
  readonly queryMs: number;
}

export interface RegionalHydratorShape {
  readonly hydrateCorridor: (params: {
    readonly origin: Place;
    readonly destination: Place;
    readonly referenceEpochSec: number;
    readonly serviceDateCompact: string; // YYYYMMDD
    readonly arriveBy: boolean;
  }) => Effect.Effect<RegionalOverlayBundle>;
}

export class RegionalHydrator extends Context.Service<RegionalHydrator, RegionalHydratorShape>()(
  "@transit/server/RegionalHydrator",
) {}

// Clean MÁV MNR2007 HTML route span labels (matching feeds/emma.ts)
const MNR2007_MAP: Record<number, string> = {
  335: "S10",
  336: "S12",
  337: "S20",
  338: "S21",
  339: "S25",
  340: "S30",
  341: "S34",
  342: "S35",
  343: "S36",
  344: "S40",
  345: "S42",
  346: "S50",
  347: "S60",
  348: "S70",
  349: "S71",
  350: "S12",
  351: "S72",
  352: "S75",
  353: "S76",
  354: "S80",
  387: "G10",
  388: "G30",
  389: "G40",
  390: "G43",
  391: "G50",
  392: "G60",
  393: "G70",
  394: "Z30",
  395: "Z40",
  396: "Z42",
  397: "Z50",
  398: "Z60",
  399: "Z70",
  400: "Z72",
  401: "Z80",
};

function cleanRouteLabel(
  shortName: string | null | undefined,
  longName: string | null | undefined,
  mode: TransitMode,
  tripShortName: string | null | undefined,
): { displayLine: string; trainNumber: string | null } {
  const trainNum = tripShortName?.match(/\d{2,5}/)?.[0] ?? null;
  const rawShort = (shortName ?? "").trim();
  const rawLong = (longName ?? "").trim();

  if (rawShort && !rawShort.includes("<")) {
    return { displayLine: rawShort, trainNumber: trainNum };
  }
  const entMatch = rawShort.match(/&#(\d+);/);
  if (entMatch) {
    const code = Number.parseInt(entMatch[1], 10);
    if (MNR2007_MAP[code]) {
      return { displayLine: MNR2007_MAP[code], trainNumber: trainNum };
    }
  }
  if (rawLong && !rawLong.includes("<")) {
    return { displayLine: rawLong, trainNumber: trainNum };
  }
  const stripped = rawShort.replace(/<[^>]+>/g, "").trim();
  if (stripped) return { displayLine: stripped, trainNumber: trainNum };
  if (mode === "RAIL" && trainNum) return { displayLine: `Train ${trainNum}`, trainNumber: trainNum };
  return { displayLine: mode, trainNumber: trainNum };
}

function mapEmmaMode(mode: string | null | undefined): TransitMode {
  switch ((mode ?? "").toUpperCase()) {
    case "RAIL":
      return "RAIL";
    case "COACH":
      return "COACH";
    case "TRAM":
      return "TRAM";
    case "SUBWAY":
      return "SUBWAY";
    case "SUBURBAN_RAILWAY":
      return "SUBURBAN_RAILWAY";
    default:
      return "BUS";
  }
}

function badgeColors(
  mode: TransitMode,
  rawBg: string | null | undefined,
  rawFg: string | null | undefined,
): { bg: string; fg: string } {
  const cleanBg = (rawBg ?? "").replace(/^#/, "").trim();
  const cleanFg = (rawFg ?? "").replace(/^#/, "").trim();
  if (cleanBg.length === 6) {
    return { bg: `#${cleanBg}`, fg: cleanFg.length === 6 ? `#${cleanFg}` : "#FFFFFF" };
  }
  switch (mode) {
    case "RAIL":
      return { bg: "#2563EB", fg: "#FFFFFF" };
    case "COACH":
      return { bg: "#F59E0B", fg: "#111827" };
    case "SUBURBAN_RAILWAY":
      return { bg: "#821066", fg: "#FFFFFF" };
    case "TRAM":
      return { bg: "#FFD800", fg: "#111827" };
    case "SUBWAY":
      return { bg: "#10B981", fg: "#FFFFFF" };
    default:
      return { bg: "#0EA5E9", fg: "#FFFFFF" };
  }
}

interface AnchorQuery {
  readonly alias: string;
  readonly lat: number;
  readonly lon: number;
  readonly radius: number;
  readonly firstStops: number;
  readonly startTimeSec: number;
  readonly timeRangeSec: number;
  readonly numDeps: number;
}

interface RawGqlStopTime {
  readonly serviceDay: number;
  readonly trip?: {
    readonly gtfsId: string;
    readonly tripShortName?: string | null;
    readonly tripHeadsign?: string | null;
    readonly route?: {
      readonly gtfsId: string;
      readonly shortName?: string | null;
      readonly longName?: string | null;
      readonly mode?: string | null;
      readonly color?: string | null;
      readonly textColor?: string | null;
      readonly agency?: { readonly name?: string | null } | null;
    } | null;
    readonly tripGeometry?: { readonly points?: string | null } | null;
    readonly stoptimesForDate?: ReadonlyArray<{
      readonly serviceDay?: number;
      readonly scheduledArrival: number;
      readonly realtimeArrival: number;
      readonly scheduledDeparture: number;
      readonly realtimeDeparture: number;
      readonly realtime: boolean;
      readonly stop?: {
        readonly gtfsId: string;
        readonly name: string;
        readonly lat: number;
        readonly lon: number;
        readonly platformCode?: string | null;
      } | null;
    }> | null;
  } | null;
}

async function queryEmmaRawTimetable(
  anchors: ReadonlyArray<AnchorQuery>,
  serviceDateCompact: string,
): Promise<RegionalTrip[]> {
  if (anchors.length === 0) return [];

  const parts = anchors.map(
    (a) => `
    ${a.alias}: stopsByRadius(lat: ${a.lat.toFixed(5)}, lon: ${a.lon.toFixed(5)}, radius: ${a.radius}, first: ${a.firstStops}) {
      edges {
        node {
          stop {
            gtfsId
            stoptimesWithoutPatterns(startTime: ${a.startTimeSec}, timeRange: ${a.timeRangeSec}, numberOfDepartures: ${a.numDeps}) {
              serviceDay
              trip {
                gtfsId
                tripShortName
                tripHeadsign
                route {
                  gtfsId
                  shortName
                  longName
                  mode
                  color
                  textColor
                  agency { name }
                }
                tripGeometry { points }
                stoptimesForDate(serviceDate: "${serviceDateCompact}") {
                  serviceDay
                  scheduledArrival
                  realtimeArrival
                  scheduledDeparture
                  realtimeDeparture
                  realtime
                  stop {
                    gtfsId
                    name
                    lat
                    lon
                    platformCode
                  }
                }
              }
            }
          }
        }
      }
    }`,
  );

  const query = `{ ${parts.join("\n")} }`;
  const resp = await fetch(EMMA_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://mavplusz.hu",
      "User-Agent": "TransitRunner/2.0",
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(14_000),
  });
  if (!resp.ok) throw new Error(`EMMA raw timetable HTTP ${resp.status}`);
  const json = (await resp.json()) as {
    data?: Record<
      string,
      { edges?: Array<{ node?: { stop?: { gtfsId?: string; stoptimesWithoutPatterns?: RawGqlStopTime[] } } }> }
    >;
  };

  const tripMap = new Map<string, RegionalTrip>();
  const data = json.data ?? {};

  for (const aliasData of Object.values(data)) {
    for (const edge of aliasData?.edges ?? []) {
      const stop = edge?.node?.stop;
      if (!stop?.gtfsId) continue;
      // Skip pure BKK stops — we already have the entire 6,277-stop BKK GTFS + GTFS-RT locally!
      if (stop.gtfsId.startsWith("BKK:")) continue;

      for (const stt of stop.stoptimesWithoutPatterns ?? []) {
        const t = stt.trip;
        if (!t?.gtfsId || t.gtfsId.startsWith("BKK:") || tripMap.has(t.gtfsId)) continue;
        const stopList = t.stoptimesForDate;
        if (!stopList || stopList.length < 2) continue;

        const mode = mapEmmaMode(t.route?.mode);
        const { displayLine, trainNumber } = cleanRouteLabel(
          t.route?.shortName,
          t.route?.longName,
          mode,
          t.tripShortName,
        );
        const colors = badgeColors(mode, t.route?.color, t.route?.textColor);

        const stops: RegionalStopPoint[] = [];
        for (const sp of stopList) {
          if (!sp.stop) continue;
          const sd = sp.serviceDay ?? stt.serviceDay;
          stops.push({
            stopId: sp.stop.gtfsId,
            name: sp.stop.name,
            lat: sp.stop.lat,
            lon: sp.stop.lon,
            platformCode: sp.stop.platformCode ?? null,
            schedArrEpochSec: sd + sp.scheduledArrival,
            rtArrEpochSec: sd + sp.realtimeArrival,
            schedDepEpochSec: sd + sp.scheduledDeparture,
            rtDepEpochSec: sd + sp.realtimeDeparture,
            realTime: Boolean(sp.realtime),
          });
        }
        if (stops.length < 2) continue;

        tripMap.set(t.gtfsId, {
          tripId: t.gtfsId,
          routeId: t.route?.gtfsId ?? t.gtfsId,
          mode,
          displayLine,
          trainNumber,
          headsign: t.tripHeadsign ?? null,
          agencyName: t.route?.agency?.name ?? (mode === "RAIL" ? "MÁV" : "Volán"),
          badgeBg: colors.bg,
          badgeFg: colors.fg,
          geometry: t.tripGeometry?.points ?? null,
          stops,
        });
      }
    }
  }

  return [...tripMap.values()];
}

/**
 * Pick the most relevant Budapest intercity rail/coach hubs based on the external
 * endpoint's bearing & proximity, so e.g. Western Hungary hits Kelenföld + Déli + Újbuda,
 * Eastern Hungary hits Keleti + Nyugati + Népliget.
 */
function selectRelevantBudapestHubs(bpPlace: Place, outsidePlace: Place) {
  const scored = BUDAPEST_INTERCITY_HUBS.map((h) => {
    const distFromOutside = haversineMeters(outsidePlace.lat, outsidePlace.lon, h.lat, h.lon);
    const distFromBp = haversineMeters(bpPlace.lat, bpPlace.lon, h.lat, h.lon);
    return { hub: h, score: distFromOutside + distFromBp * 1.4 };
  }).sort((a, b) => a.score - b.score);
  return scored.slice(0, 3).map((s) => s.hub);
}

export const RegionalHydratorLive: Layer.Layer<RegionalHydrator> = Layer.sync(
  RegionalHydrator,
  () => {
    const cache = new Map<string, RegionalOverlayBundle>();

    const hydrateCorridor: RegionalHydratorShape["hydrateCorridor"] = (params) =>
      Effect.gen(function* () {
        const origInBp = isInBudapest(params.origin.lat, params.origin.lon);
        const destInBp = isInBudapest(params.destination.lat, params.destination.lon);

        // Pure Budapest trips need ZERO regional hydration — 100% local BKK GTFS + GTFS-RT!
        if (origInBp && destInBp) {
          return { trips: [], harvestedAtMs: Date.now(), queryMs: 0 };
        }

        const timeBucket = Math.floor(params.referenceEpochSec / 300); // 5-min bucket
        const cacheKey = `${params.origin.lat.toFixed(2)},${params.origin.lon.toFixed(2)}->${params.destination.lat.toFixed(2)},${params.destination.lon.toFixed(2)}:${params.serviceDateCompact}:${timeBucket}:${params.arriveBy ? 1 : 0}`;
        const cached = cache.get(cacheKey);
        const ttlMs = Math.abs(params.referenceEpochSec * 1000 - Date.now()) < 300_000 ? 40_000 : 300_000;
        if (cached && Date.now() - cached.harvestedAtMs < ttlMs) {
          return cached;
        }

        const t0 = performance.now();
        const distKm =
          haversineMeters(
            params.origin.lat,
            params.origin.lon,
            params.destination.lat,
            params.destination.lon,
          ) / 1000;
        const estTravelSec = Math.min(10_800, Math.max(1200, Math.round((distKm / 45) * 3600)));

        const baseStartSec = params.arriveBy
          ? params.referenceEpochSec - estTravelSec - 3600
          : params.referenceEpochSec - 300;
        const windowSec = Math.max(7200, estTravelSec + 5400);

        const anchors: AnchorQuery[] = [];

        if (!origInBp) {
          anchors.push({
            alias: "orig",
            lat: params.origin.lat,
            lon: params.origin.lon,
            radius: 2500,
            firstStops: 22,
            startTimeSec: baseStartSec,
            timeRangeSec: windowSec,
            numDeps: 18,
          });
        }
        if (!destInBp) {
          anchors.push({
            alias: "dest",
            lat: params.destination.lat,
            lon: params.destination.lon,
            radius: 2500,
            firstStops: 22,
            startTimeSec: baseStartSec,
            timeRangeSec: windowSec,
            numDeps: 18,
          });
        }

        // Cross-Budapest boundary: also harvest raw rail & Volán departures from top 3 Budapest intercity hubs!
        if (origInBp !== destInBp) {
          const bpSide = origInBp ? params.origin : params.destination;
          const extSide = origInBp ? params.destination : params.origin;
          const hubs = selectRelevantBudapestHubs(bpSide, extSide);
          hubs.forEach((h, i) => {
            anchors.push({
              alias: `bphub_${i}`,
              lat: h.lat,
              lon: h.lon,
              radius: h.radius,
              firstStops: 24,
              startTimeSec: baseStartSec,
              timeRangeSec: windowSec,
              numDeps: 24,
            });
          });
        }

        const firstRes = yield* Effect.tryPromise({
          try: () => queryEmmaRawTimetable(anchors, params.serviceDateCompact),
          catch: (e) => (e instanceof Error ? e.message : String(e)),
        }).pipe(Effect.result);

        let allTrips = firstRes._tag === "Success" ? firstRes.success : [];

        // Check if destination area is connected to origin/BP hubs; if not (e.g. local bus -> rail station -> intercity train),
        // do one quick 2nd-hop expansion on the top rail/coach station stops reached by the 1st-hop trips!
        const destRadiusM = 2800;
        const origRadiusM = 2800;
        const touchesOrig = (t: RegionalTrip) =>
          t.stops.some(
            (s) =>
              haversineMeters(s.lat, s.lon, params.origin.lat, params.origin.lon) < origRadiusM ||
              (origInBp && isInBudapest(s.lat, s.lon)),
          );
        const touchesDest = (t: RegionalTrip) =>
          t.stops.some(
            (s) =>
              haversineMeters(s.lat, s.lon, params.destination.lat, params.destination.lon) <
                destRadiusM ||
              (destInBp && isInBudapest(s.lat, s.lon)),
          );

        const origTrips = allTrips.filter(touchesOrig);
        const destTrips = allTrips.filter(touchesDest);
        const hasDirectOrSharedBridge =
          origTrips.some((t) => destTrips.includes(t)) ||
          origTrips.some((ot) =>
            ot.stops.some((os) =>
              destTrips.some((dt) =>
                dt.stops.some((ds) => haversineMeters(os.lat, os.lon, ds.lat, ds.lon) < 550),
              ),
            ),
          );

        if (!hasDirectOrSharedBridge && allTrips.length > 0) {
          // Pick top regional station candidates (stops named vasútállomás / autóbusz-állomás or rail stops)
          const hubCandidates = new Map<string, { lat: number; lon: number; score: number }>();
          for (const t of allTrips) {
            for (const s of t.stops) {
              if (isInBudapest(s.lat, s.lon)) continue;
              const isStation =
                t.mode === "RAIL" ||
                /vasútállomás|autóbusz-állomás|pályaudvar/i.test(s.name);
              if (!isStation) continue;
              const k = `${s.lat.toFixed(3)},${s.lon.toFixed(3)}`;
              const prev = hubCandidates.get(k);
              const bonus = t.mode === "RAIL" ? 3 : 2;
              hubCandidates.set(k, {
                lat: s.lat,
                lon: s.lon,
                score: (prev?.score ?? 0) + bonus,
              });
            }
          }
          const topHubs = [...hubCandidates.values()]
            .sort((a, b) => b.score - a.score)
            .slice(0, 3);

          if (topHubs.length > 0) {
            const hop2Anchors: AnchorQuery[] = topHubs.map((h, i) => ({
              alias: `hop2_${i}`,
              lat: h.lat,
              lon: h.lon,
              radius: 500,
              firstStops: 20,
              startTimeSec: baseStartSec,
              timeRangeSec: windowSec,
              numDeps: 20,
            }));
            const hop2Res = yield* Effect.tryPromise({
              try: () => queryEmmaRawTimetable(hop2Anchors, params.serviceDateCompact),
              catch: () => [] as RegionalTrip[],
            }).pipe(Effect.result);

            if (hop2Res._tag === "Success") {
              const seen = new Set(allTrips.map((t) => t.tripId));
              const merged = [...allTrips];
              for (const t of hop2Res.success) {
                if (!seen.has(t.tripId)) {
                  seen.add(t.tripId);
                  merged.push(t);
                }
              }
              allTrips = merged;
            }
          }
        }

        const bundle: RegionalOverlayBundle = {
          trips: allTrips,
          harvestedAtMs: Date.now(),
          queryMs: Math.round(performance.now() - t0),
        };
        cache.set(cacheKey, bundle);
        if (cache.size > 24) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        return bundle;
      });

    return { hydrateCorridor };
  },
);
