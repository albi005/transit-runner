import type { VehicleMarker } from "@commute/shared";

export interface GtfsRtStopTimeUpdate {
  readonly stopSequence: number | null;
  readonly stopId: string | null;
  readonly arrivalEpochSec: number | null;
  readonly arrivalDelaySec: number | null;
  readonly departureEpochSec: number | null;
  readonly departureDelaySec: number | null;
  readonly skipped: boolean;
}

export interface GtfsRtTripUpdate {
  readonly tripId: string;
  readonly startDate: string | null; // YYYYMMDD
  readonly routeId: string | null;
  readonly canceled: boolean;
  readonly stopTimeUpdates: ReadonlyArray<GtfsRtStopTimeUpdate>;
}

export interface GtfsRtVehiclePosition {
  readonly vehicleId: string;
  readonly label: string | null;
  readonly licensePlate: string | null;
  readonly tripId: string | null;
  readonly routeId: string | null;
  readonly startDate: string | null;
  readonly lat: number;
  readonly lon: number;
  readonly bearing: number | null;
  readonly speedMps: number | null;
  readonly timestampSec: number;
  readonly stopId: string | null;
  readonly currentStatus: number | null;
}

const textDecoder = new TextDecoder();

interface WireField {
  readonly fn: number;
  readonly wt: number;
  readonly num: number;
  readonly bytes: Uint8Array | null;
}

function readVarint(buf: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    // Handle up to 53-bit signed/unsigned ints safely using arithmetic instead of 32-bit bitwise ops
    if (shift < 28) {
      result += (b & 0x7f) * (1 << shift);
    } else {
      result += (b & 0x7f) * 2 ** shift;
    }
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 63) break;
  }
  return [result, pos];
}

function toSignedInt32(u: number): number {
  return u > 0x7fffffff ? u - 0x100000000 : u;
}

function decodeFields(buf: Uint8Array, start = 0, end = buf.length): WireField[] {
  const out: WireField[] = [];
  let pos = start;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  while (pos < end) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Math.floor(tag / 8);
    const wt = tag & 7;
    if (wt === 0) {
      const [val, p2] = readVarint(buf, pos);
      pos = p2;
      out.push({ fn, wt, num: val, bytes: null });
    } else if (wt === 1) {
      const val = pos + 8 <= end ? view.getFloat64(pos, true) : 0;
      pos += 8;
      out.push({ fn, wt, num: val, bytes: null });
    } else if (wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      const sliceEnd = Math.min(end, pos + len);
      out.push({ fn, wt, num: len, bytes: buf.subarray(pos, sliceEnd) });
      pos = sliceEnd;
    } else if (wt === 5) {
      const val = pos + 4 <= end ? view.getFloat32(pos, true) : 0;
      pos += 4;
      out.push({ fn, wt, num: val, bytes: null });
    } else {
      break;
    }
  }
  return out;
}

function parseTripDescriptor(buf: Uint8Array): {
  tripId: string | null;
  startDate: string | null;
  routeId: string | null;
  scheduleRelationship: number;
} {
  let tripId: string | null = null;
  let startDate: string | null = null;
  let routeId: string | null = null;
  let scheduleRelationship = 0;

  for (const f of decodeFields(buf)) {
    if (f.fn === 1 && f.bytes) tripId = textDecoder.decode(f.bytes);
    else if (f.fn === 3 && f.bytes) startDate = textDecoder.decode(f.bytes);
    else if (f.fn === 4 && f.wt === 0) scheduleRelationship = f.num;
    else if (f.fn === 5 && f.bytes) routeId = textDecoder.decode(f.bytes);
  }
  return { tripId, startDate, routeId, scheduleRelationship };
}

function parseStopTimeEvent(buf: Uint8Array): { delaySec: number | null; timeSec: number | null } {
  let delaySec: number | null = null;
  let timeSec: number | null = null;
  for (const f of decodeFields(buf)) {
    if (f.fn === 1 && f.wt === 0) delaySec = toSignedInt32(f.num);
    else if (f.fn === 2 && f.wt === 0) timeSec = f.num;
  }
  return { delaySec, timeSec };
}

/**
 * Zero-dependency GTFS-RT TripUpdates.pb decoder.
 */
export function decodeGtfsRtTripUpdates(bytes: Uint8Array): GtfsRtTripUpdate[] {
  const updates: GtfsRtTripUpdate[] = [];
  const top = decodeFields(bytes);

  for (const entField of top) {
    if (entField.fn !== 2 || !entField.bytes) continue;
    const entFields = decodeFields(entField.bytes);
    for (const ef of entFields) {
      if (ef.fn !== 3 || !ef.bytes) continue;
      // TripUpdate message
      let tripId: string | null = null;
      let startDate: string | null = null;
      let routeId: string | null = null;
      let canceled = false;
      const stopTimeUpdates: GtfsRtStopTimeUpdate[] = [];

      for (const tuf of decodeFields(ef.bytes)) {
        if (tuf.fn === 1 && tuf.bytes) {
          const td = parseTripDescriptor(tuf.bytes);
          tripId = td.tripId;
          startDate = td.startDate;
          routeId = td.routeId;
          canceled = td.scheduleRelationship === 3;
        } else if (tuf.fn === 2 && tuf.bytes) {
          let stopSequence: number | null = null;
          let stopId: string | null = null;
          let arrivalEpochSec: number | null = null;
          let arrivalDelaySec: number | null = null;
          let departureEpochSec: number | null = null;
          let departureDelaySec: number | null = null;
          let schedRel = 0;

          for (const sf of decodeFields(tuf.bytes)) {
            if (sf.fn === 1 && sf.wt === 0) stopSequence = sf.num;
            else if (sf.fn === 2 && sf.bytes) {
              const ev = parseStopTimeEvent(sf.bytes);
              arrivalEpochSec = ev.timeSec;
              arrivalDelaySec = ev.delaySec;
            } else if (sf.fn === 3 && sf.bytes) {
              const ev = parseStopTimeEvent(sf.bytes);
              departureEpochSec = ev.timeSec;
              departureDelaySec = ev.delaySec;
            } else if (sf.fn === 4 && sf.bytes) {
              stopId = textDecoder.decode(sf.bytes);
            } else if (sf.fn === 5 && sf.wt === 0) {
              schedRel = sf.num;
            }
          }

          stopTimeUpdates.push({
            stopSequence,
            stopId,
            arrivalEpochSec,
            arrivalDelaySec,
            departureEpochSec,
            departureDelaySec,
            skipped: schedRel === 1,
          });
        }
      }

      if (tripId) {
        updates.push({
          tripId,
          startDate,
          routeId,
          canceled,
          stopTimeUpdates,
        });
      }
    }
  }

  return updates;
}

/**
 * Zero-dependency GTFS-RT VehiclePositions.pb decoder.
 */
export function decodeGtfsRtVehiclePositions(bytes: Uint8Array): GtfsRtVehiclePosition[] {
  const positions: GtfsRtVehiclePosition[] = [];
  const top = decodeFields(bytes);

  for (const entField of top) {
    if (entField.fn !== 2 || !entField.bytes) continue;
    for (const ef of decodeFields(entField.bytes)) {
      if (ef.fn !== 4 || !ef.bytes) continue;

      let tripId: string | null = null;
      let routeId: string | null = null;
      let startDate: string | null = null;
      let lat = Number.NaN;
      let lon = Number.NaN;
      let bearing: number | null = null;
      let speedMps: number | null = null;
      let timestampSec = 0;
      let stopId: string | null = null;
      let currentStatus: number | null = null;
      let vehicleId: string | null = null;
      let label: string | null = null;
      let licensePlate: string | null = null;

      for (const vf of decodeFields(ef.bytes)) {
        if (vf.fn === 1 && vf.bytes) {
          const td = parseTripDescriptor(vf.bytes);
          tripId = td.tripId;
          routeId = td.routeId;
          startDate = td.startDate;
        } else if (vf.fn === 2 && vf.bytes) {
          for (const pf of decodeFields(vf.bytes)) {
            if (pf.fn === 1 && pf.wt === 5) lat = pf.num;
            else if (pf.fn === 2 && pf.wt === 5) lon = pf.num;
            else if (pf.fn === 3 && pf.wt === 5) bearing = Math.round(pf.num);
            else if (pf.fn === 5 && pf.wt === 5) speedMps = pf.num;
          }
        } else if (vf.fn === 4 && vf.wt === 0) {
          currentStatus = vf.num;
        } else if (vf.fn === 5 && vf.wt === 0) {
          timestampSec = vf.num;
        } else if (vf.fn === 7 && vf.bytes) {
          stopId = textDecoder.decode(vf.bytes);
        } else if (vf.fn === 8 && vf.bytes) {
          for (const df of decodeFields(vf.bytes)) {
            if (df.fn === 1 && df.bytes) vehicleId = textDecoder.decode(df.bytes);
            else if (df.fn === 2 && df.bytes) label = textDecoder.decode(df.bytes);
            else if (df.fn === 3 && df.bytes) licensePlate = textDecoder.decode(df.bytes);
          }
        }
      }

      if (Number.isFinite(lat) && Number.isFinite(lon) && (vehicleId || tripId)) {
        positions.push({
          vehicleId: vehicleId ?? tripId ?? "bkk",
          label,
          licensePlate,
          tripId,
          routeId,
          startDate,
          lat,
          lon,
          bearing,
          speedMps,
          timestampSec,
          stopId,
          currentStatus,
        });
      }
    }
  }
  return positions;
}

export function gtfsRtVehiclesToMarkers(
  positions: ReadonlyArray<GtfsRtVehiclePosition>,
  routeLookup: ReadonlyMap<string, { shortName: string; mode: string }>,
): VehicleMarker[] {
  const statusLabels: Record<number, string> = {
    0: "INCOMING_AT",
    1: "STOPPED_AT",
    2: "IN_TRANSIT_TO",
  };
  return positions.map((p): VehicleMarker => {
    const r = p.routeId ? routeLookup.get(p.routeId) : undefined;
    return {
      vehicleId: `BKK:${p.vehicleId}`,
      source: "bkk",
      agency: "BKK",
      mode: r?.mode ?? "BUS",
      line: r?.shortName ?? p.routeId ?? "BKK",
      headsign: p.label,
      tripId: p.tripId ? `BKK:${p.tripId}` : null,
      lat: p.lat,
      lon: p.lon,
      speedKmh: p.speedMps !== null && p.speedMps >= 0 ? Math.round(p.speedMps * 3.6 * 10) / 10 : null,
      heading: p.bearing,
      status: p.currentStatus !== null ? statusLabels[p.currentStatus] ?? null : null,
      lastUpdatedMs: p.timestampSec > 0 ? p.timestampSec * 1000 : Date.now(),
      isStalled: false,
      stalledSeconds: 0,
    };
  });
}
