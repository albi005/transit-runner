import type { TransitMode } from "@commute/shared";

export interface NormalizedStopTime {
  readonly stopId: string;
  readonly parentStationId: string | null;
  readonly stopName: string;
  readonly lat: number;
  readonly lon: number;
  readonly platform: string | null;
  readonly scheduledArrivalMs: number;
  readonly realtimeArrivalMs: number;
  readonly arrivalDelaySec: number;
  readonly scheduledDepartureMs: number;
  readonly realtimeDepartureMs: number;
  readonly departureDelaySec: number;
  readonly realTime: boolean;
  readonly dataSource: "emma" | "bkk";
}

export interface NormalizedTrip {
  readonly tripId: string;
  readonly mode: TransitMode;
  readonly displayLine: string;
  readonly trainNumber: string | null;
  readonly headsign: string | null;
  readonly agencyName: string;
  readonly badgeBg: string;
  readonly badgeFg: string;
  readonly isInterCity: boolean;
  readonly stops: ReadonlyArray<NormalizedStopTime>;
}

export interface MavFareInfo {
  readonly trainNumber: string;
  readonly fareHuf: number | null;
  readonly reservationRequired: boolean;
  readonly fullness: string | null;
  readonly trainKind: string | null;
}

export interface BkkPrecisionEntry {
  readonly tripId: string;
  readonly stopId: string;
  readonly line: string;
  readonly scheduledDepMs: number;
  readonly predictedDepMs: number | null;
  readonly delaySec: number;
  readonly realTime: boolean;
}

export interface DiscoveredStop {
  readonly gtfsId: string;
  readonly parentStationId: string | null;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly mode: string | null;
  readonly distanceMeters: number;
}

export function stripHtml(input: string | null | undefined): string {
  if (!input) return "";
  if (!input.includes("<")) return input.trim();
  return input
    .replace(/<[^>]+>/g, "")
    .replace(/&#?[a-zA-Z0-9]+;/g, "")
    .trim();
}

export function extractTrainNumber(tripShort: string | null | undefined): string | null {
  if (!tripShort) return null;
  const match = tripShort.match(/\b(\d{3,5})\b/);
  return match?.[1] ?? null;
}

export function formatLineLabel(
  mode: string,
  shortName: string | null | undefined,
  longName: string | null | undefined,
  tripShort: string | null | undefined,
): { displayLine: string; trainNumber: string | null; isInterCity: boolean } {
  const trainNumber = extractTrainNumber(tripShort);
  const cleanShort = stripHtml(shortName);
  const isInterCity =
    Boolean(tripShort?.toLowerCase().includes("intercity")) ||
    Boolean(longName?.toUpperCase().startsWith("IC "));

  if (cleanShort) {
    return { displayLine: cleanShort, trainNumber, isInterCity };
  }

  if (longName) {
    const trimmed = longName.trim();
    if (trimmed.length <= 14 && !trimmed.includes("/")) {
      return { displayLine: trimmed, trainNumber, isInterCity };
    }
    if (trainNumber) {
      if (isInterCity) return { displayLine: `IC ${trainNumber}`, trainNumber, isInterCity: true };
      if (tripShort?.toLowerCase().includes("gyors") || tripShort?.toLowerCase().includes("fast")) {
        return { displayLine: `Fast ${trainNumber}`, trainNumber, isInterCity: false };
      }
      if (tripShort?.toLowerCase().includes("interrégió")) {
        return { displayLine: `IR ${trainNumber}`, trainNumber, isInterCity: false };
      }
      return { displayLine: `Train ${trainNumber}`, trainNumber, isInterCity: false };
    }
    const slashIdx = trimmed.lastIndexOf("/");
    if (slashIdx >= 0 && slashIdx < trimmed.length - 1) {
      return { displayLine: trimmed.slice(slashIdx + 1).trim(), trainNumber, isInterCity };
    }
    return { displayLine: trimmed.slice(0, 16), trainNumber, isInterCity };
  }

  if (trainNumber) {
    if (isInterCity) return { displayLine: `IC ${trainNumber}`, trainNumber, isInterCity: true };
    if (tripShort?.toLowerCase().includes("személy")) {
      return { displayLine: `S ${trainNumber}`, trainNumber, isInterCity: false };
    }
    return { displayLine: `Train ${trainNumber}`, trainNumber, isInterCity: false };
  }

  return { displayLine: mode, trainNumber: null, isInterCity };
}

function normalizeHex(hex: string | null | undefined): string | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, "");
  return clean.length === 6 ? `#${clean.toUpperCase()}` : null;
}

export function resolveBadgeColors(
  mode: string,
  rawBg: string | null | undefined,
  rawFg: string | null | undefined,
  displayLine: string,
): { bg: string; fg: string } {
  const bg = normalizeHex(rawBg);
  const fg = normalizeHex(rawFg);

  if (!bg || bg === "#FFFFFF" || bg === "#FEFEFE" || bg === "#C0C0C0") {
    const upper = mode.toUpperCase();
    if (upper === "RAIL") {
      if (displayLine.toUpperCase().startsWith("IC")) return { bg: "#2563EB", fg: "#FFFFFF" };
      if (displayLine.toUpperCase().startsWith("Z") || displayLine.toUpperCase().startsWith("G")) {
        return { bg: "#FACC15", fg: "#0F172A" };
      }
      return { bg: fg && fg !== "#000000" ? fg : "#16A34A", fg: "#FFFFFF" };
    }
    if (upper === "COACH") return { bg: "#EA580C", fg: "#FFFFFF" };
    if (upper === "BUS") return { bg: "#0284C7", fg: "#FFFFFF" };
    if (upper === "TRAM") return { bg: "#FACC15", fg: "#0F172A" };
    if (upper === "SUBWAY") return { bg: "#4CA22F", fg: "#FFFFFF" };
    if (upper === "BIKE_SHARE") return { bg: "#84CC16", fg: "#0F172A" };
    return { bg: "#334155", fg: "#F8FAFC" };
  }

  return { bg, fg: fg ?? "#FFFFFF" };
}

export function normalizeMode(mode: string | null | undefined): TransitMode {
  switch ((mode ?? "").toUpperCase()) {
    case "RAIL":
      return "RAIL";
    case "COACH":
      return "COACH";
    case "SUBWAY":
      return "SUBWAY";
    case "TRAM":
      return "TRAM";
    case "SUBURBAN_RAILWAY":
      return "SUBURBAN_RAILWAY";
    case "BIKE_SHARE":
    case "BICYCLE":
      return "BIKE_SHARE";
    case "WALK":
      return "WALK";
    default:
      return "BUS";
  }
}

export function cleanStopName(name: string): string {
  if (name === "Origin") return "Origin";
  if (name === "Destination") return "Destination";
  return name.replace(/^Budapest,\s*/i, "");
}
