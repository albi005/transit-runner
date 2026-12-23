import type { Place } from "./schemas.js";

/** Neutral public Hungarian transit landmarks used as fallback defaults when no private config is provided. */
export const DEFAULT_ORIGIN_PLACE: Place = {
  id: "preset-deak",
  name: "Deák Ferenc tér, Budapest",
  shortName: "Deák tér",
  address: "Deák Ferenc tér, Budapest, 1052",
  lat: 47.497912,
  lon: 19.054043,
};

export const DEFAULT_DEST_PLACE: Place = {
  id: "preset-kelenfold",
  name: "Budapest-Kelenföld",
  shortName: "Kelenföld",
  address: "Etele tér, Budapest, 1115",
  lat: 47.46444,
  lon: 19.02,
};

export const PUBLIC_LANDMARK_PRESETS: ReadonlyArray<Place> = [
  DEFAULT_ORIGIN_PLACE,
  DEFAULT_DEST_PLACE,
  {
    id: "preset-keleti",
    name: "Budapest-Keleti",
    shortName: "Keleti pu.",
    address: "Baross tér, Budapest, 1087",
    lat: 47.50034,
    lon: 19.08398,
  },
  {
    id: "preset-nyugati",
    name: "Budapest-Nyugati",
    shortName: "Nyugati pu.",
    address: "Teréz körút 55, Budapest, 1062",
    lat: 47.51053,
    lon: 19.05737,
  },
  {
    id: "preset-deli",
    name: "Budapest-Déli",
    shortName: "Déli pu.",
    address: "Krisztina körút 37/A, Budapest, 1013",
    lat: 47.49983,
    lon: 19.02521,
  },
  {
    id: "preset-fehervar",
    name: "Székesfehérvár vasútállomás",
    shortName: "Székesfehérvár",
    address: "Béke tér, Székesfehérvár, 8000",
    lat: 47.18361,
    lon: 18.42472,
  },
  {
    id: "preset-gyor",
    name: "Győr vasútállomás",
    shortName: "Győr",
    address: "Révai Miklós utca, Győr, 9021",
    lat: 47.68249,
    lon: 17.63457,
  },
];

export interface PublicRailHub {
  readonly id: string;
  readonly name: string;
  readonly emmaStationId: string;
  readonly mavCode: string;
  readonly lat: number;
  readonly lon: number;
  readonly bubiArea: boolean;
}

/** Public Budapest & national railway interchange hubs used for MOL Bubi + Rail synthesis and MÁV fare lookup. */
export const BUDAPEST_RAIL_HUBS: ReadonlyArray<PublicRailHub> = [
  {
    id: "bp-kelenfold",
    name: "Budapest-Kelenföld",
    emmaStationId: "1:005501024",
    mavCode: "005501024",
    lat: 47.46444,
    lon: 19.02,
    bubiArea: true,
  },
  {
    id: "bp-deli",
    name: "Budapest-Déli",
    emmaStationId: "1:005501016",
    mavCode: "005501016",
    lat: 47.49983,
    lon: 19.02521,
    bubiArea: true,
  },
  {
    id: "bp-keleti",
    name: "Budapest-Keleti",
    emmaStationId: "1:005501008",
    mavCode: "005501008",
    lat: 47.50034,
    lon: 19.08398,
    bubiArea: true,
  },
  {
    id: "bp-nyugati",
    name: "Budapest-Nyugati",
    emmaStationId: "1:005501032",
    mavCode: "005501032",
    lat: 47.51053,
    lon: 19.05737,
    bubiArea: true,
  },
  {
    id: "bp-kobanya-kispest",
    name: "Kőbánya-Kispest",
    emmaStationId: "1:005510033",
    mavCode: "005510033",
    lat: 47.46286,
    lon: 19.14825,
    bubiArea: false,
  },
];

/** Budapest approximate bounding box for MOL Bubi bike-share and BKK FUTÁR eligibility. */
export const BUDAPEST_BBOX = {
  swLat: 47.34,
  swLon: 18.92,
  neLat: 47.62,
  neLon: 19.34,
} as const;

export function isInBudapest(lat: number, lon: number): boolean {
  return (
    lat >= BUDAPEST_BBOX.swLat &&
    lat <= BUDAPEST_BBOX.neLat &&
    lon >= BUDAPEST_BBOX.swLon &&
    lon <= BUDAPEST_BBOX.neLon
  );
}

/** Extracts a 9-digit MÁV ELVIRA station code from an EMMA rail stop/station GTFS ID (e.g. "1:005501024_3" -> "005501024"). */
export function extractMavStationCode(gtfsId: string | null | undefined): string | null {
  if (!gtfsId) return null;
  const m = gtfsId.match(/^1:(\d{9})/);
  return m?.[1] ?? null;
}

export function getModeTransferBaseSec(
  fromMode: string,
  toMode: string,
  walkMeters: number,
): number {
  const walkSec = Math.round(walkMeters / (5.0 / 3.6));
  const needsUnderpass =
    fromMode === "RAIL" ||
    toMode === "RAIL" ||
    fromMode === "SUBWAY" ||
    toMode === "SUBWAY";
  const overhead = needsUnderpass ? 55 : 25;
  return Math.max(45, walkSec + overhead);
}
