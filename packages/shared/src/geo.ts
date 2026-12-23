const EARTH_RADIUS_M = 6371000;
const TO_RAD = Math.PI / 180;

export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const dLat = (lat2 - lat1) * TO_RAD;
  const dLon = (lon2 - lon1) * TO_RAD;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * TO_RAD) *
      Math.cos(lat2 * TO_RAD) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateUrbanWalkMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  detourFactor = 1.24,
): number {
  return Math.round(haversineMeters(lat1, lon1, lat2, lon2) * detourFactor);
}

const budapestTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Budapest",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const budapestDateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Budapest",
  weekday: "short",
  month: "short",
  day: "numeric",
});

const budapestYmdFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Budapest",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function formatBudapestTime(epochMs: number): string {
  return budapestTimeFormatter.format(new Date(epochMs));
}

export function formatBudapestDate(epochMs: number): string {
  return budapestDateFormatter.format(new Date(epochMs));
}

export function formatBudapestYmd(epochMs: number): string {
  return budapestYmdFormatter.format(new Date(epochMs));
}

export function getBudapestHour(epochMs: number): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Budapest",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const h = parts.find((p) => p.type === "hour")?.value ?? "0";
  return Number.parseInt(h, 10) % 24;
}

export function formatMeters(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  return `${Math.round(meters)} m`;
}

export function formatDuration(seconds: number): string {
  const totalMin = Math.max(0, Math.round(seconds / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  return `${h}h ${m.toString().padStart(2, "0")}m`;
}

export function formatCountdown(seconds: number): string {
  if (seconds <= 0) return "0:00";
  const s = Math.floor(seconds);
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m.toString().padStart(2, "0")}m`;
  }
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

export function formatPace(minPerKm: number | null): string {
  if (minPerKm === null || !Number.isFinite(minPerKm) || minPerKm > 30 || minPerKm <= 0) {
    return "";
  }
  let mins = Math.floor(minPerKm);
  let secs = Math.round((minPerKm - mins) * 60);
  if (secs === 60) {
    mins += 1;
    secs = 0;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}/km`;
}

/**
 * Decodes a Google-encoded polyline (precision 5, used by OTP2 / EMMA / OSRM)
 * into GeoJSON-order [lon, lat] coordinate pairs.
 */
export function decodePolyline(encoded: string, precision = 5): ReadonlyArray<readonly [number, number]> {
  if (!encoded) return [];
  const factor = 10 ** precision;
  const coords: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLon = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lon += dLon;

    coords.push([lon / factor, lat / factor]);
  }
  return coords;
}

function encodeSignedNumber(num: number): string {
  let sgn = num << 1;
  if (num < 0) sgn = ~sgn;
  let out = "";
  while (sgn >= 0x20) {
    out += String.fromCharCode((0x20 | (sgn & 0x1f)) + 63);
    sgn >>= 5;
  }
  out += String.fromCharCode(sgn + 63);
  return out;
}

/**
 * Encodes GeoJSON-order [lon, lat] coordinates into a Google-encoded polyline (precision 5).
 */
export function encodePolyline(
  coords: ReadonlyArray<readonly [number, number]>,
  precision = 5,
): string {
  if (coords.length === 0) return "";
  const factor = 10 ** precision;
  let lastLat = 0;
  let lastLon = 0;
  let out = "";
  for (let i = 0; i < coords.length; i++) {
    const lon = Math.round(coords[i][0] * factor);
    const lat = Math.round(coords[i][1] * factor);
    out += encodeSignedNumber(lat - lastLat);
    out += encodeSignedNumber(lon - lastLon);
    lastLat = lat;
    lastLon = lon;
  }
  return out;
}
