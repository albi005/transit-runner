import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  BUDAPEST_RAIL_HUBS,
  type CorridorLeg,
  type Place,
  type UserProfile,
  decodePolyline,
  encodePolyline,
  estimateUrbanWalkMeters,
  haversineMeters,
} from "@commute/shared";
import { Context, Effect, Layer, Semaphore } from "effect";
import type { BubiStationRecord } from "../feeds/bubi.js";
import type { RegionalTrip } from "./regional-hydrator.js";
import { type RaptorTimetable, sliceShapeToPolyline } from "./timetable.js";

const OP_LOAD_BASE = 1;
const OP_PATCH_RT = 2;
const OP_UPDATE_BUBI = 3;
const OP_QUERY = 4;
const OP_SOLVE_CSP = 6;

export interface RustCspSolution {
  readonly leaveTimeMs: number;
  readonly arrivalTimeMs: number;
  readonly durationSec: number;
  readonly peakWalkSpeedKmh: number;
  readonly usesBubi: boolean;
  readonly transfers: number;
  readonly savingsVsNormalSec: number;
  readonly legs: CorridorLeg[];
}

export interface RustCspResult {
  readonly solveMs: number;
  readonly departureEventsScanned: number;
  readonly rawCandidates: number;
  readonly prunedDominated: number;
  readonly rtVersion: number;
  readonly invariantOk: boolean;
  readonly touchedRoutes: ReadonlyArray<number>;
  readonly solutions: ReadonlyArray<RustCspSolution>;
}

export interface RustQueryResult {
  readonly itineraries: ReadonlyArray<CorridorLeg[]>;
  readonly raptorMs: number;
  readonly ipcTotalMs: number;
  readonly wavesRun: number;
  readonly rawPathsFound: number;
  readonly rtVersion: number;
  readonly touchedRoutes: ReadonlyArray<number>;
}

export interface RustRtPatchResult {
  readonly patchedCount: number;
  readonly rtVersion: number;
  readonly patchMs: number;
  readonly changedRoutes: ReadonlyArray<number>;
}

export interface RustRaptorShape {
  readonly isAvailable: () => Effect.Effect<boolean>;
  readonly getRtVersion: () => Effect.Effect<number>;
  readonly getBubiVersion: () => Effect.Effect<number>;
  readonly getRouteVersion: (routeIdx: number) => number;
  readonly syncBaseTimetable: (tt: RaptorTimetable) => Effect.Effect<boolean>;
  readonly syncRtDelta: (tt: RaptorTimetable) => Effect.Effect<RustRtPatchResult | null>;
  readonly syncBubiDocks: (docks: ReadonlyArray<BubiStationRecord>) => Effect.Effect<number | null>;
  readonly query: (params: {
    readonly timetable: RaptorTimetable;
    readonly regionalTrips: ReadonlyArray<RegionalTrip>;
    readonly origin: Place;
    readonly destination: Place;
    readonly startLat: number;
    readonly startLon: number;
    readonly mode: "live" | "depart" | "arrive";
    readonly referenceEpochSec: number;
    readonly profile: UserProfile;
  }) => Effect.Effect<RustQueryResult | null>;
  readonly solveCsp: (params: {
    readonly timetable: RaptorTimetable;
    readonly regionalTrips: ReadonlyArray<RegionalTrip>;
    readonly origin: Place;
    readonly destination: Place;
    readonly startLat: number;
    readonly startLon: number;
    readonly nowEpochSec: number;
    readonly horizonSec: number;
    readonly walkSpeedKmh: number;
    readonly maxSpeedKmh: number;
    readonly bikeSpeedKmh: number;
    readonly transferPaceFactor: number;
    readonly allowBubi: boolean;
  }) => Effect.Effect<RustCspResult | null>;
}

export class RustRaptor extends Context.Service<RustRaptor, RustRaptorShape>()(
  "@transit/server/RustRaptor",
) {}

function resolveRaptorBinary(): string | null {
  const candidates = [
    process.env.RAPTOR_BIN,
    resolve(process.cwd(), "packages/raptor-rs/target/release/transit-raptor"),
    resolve(process.cwd(), "../raptor-rs/target/release/transit-raptor"),
    resolve(process.cwd(), "raptor-rs/target/release/transit-raptor"),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

// ============================================================================
// Growable Little-Endian Binary Writer / Reader
// ============================================================================

class BinOut {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCap = 4096) {
    this.buf = new Uint8Array(initialCap);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number) {
    if (this.pos + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.pos + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }
  u16(v: number) {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }
  u32(v: number) {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }
  i32(v: number) {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }
  f32(v: number) {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }
  f64(v: number) {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }
  i32Array(arr: Int32Array, start = 0, len = arr.length - start) {
    const byteLen = len * 4;
    this.ensure(byteLen);
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset + start * 4, byteLen);
    this.buf.set(bytes, this.pos);
    this.pos += byteLen;
  }
  i16Array(arr: Int16Array, start = 0, len = arr.length - start) {
    const byteLen = len * 2;
    this.ensure(byteLen);
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset + start * 2, byteLen);
    this.buf.set(bytes, this.pos);
    this.pos += byteLen;
  }
  finishFrame(opcode: number): Uint8Array {
    const total = 1 + this.pos;
    const framed = new Uint8Array(4 + total);
    const fv = new DataView(framed.buffer);
    fv.setUint32(0, total, true);
    framed[4] = opcode;
    framed.set(this.buf.subarray(0, this.pos), 5);
    return framed;
  }
}

class BinIn {
  private view: DataView;
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  u8(): number {
    return this.buf[this.pos++];
  }
  u16(): number {
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }
  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  i32(): number {
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }
  f32(): number {
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }
}

// ============================================================================
// Persistent Buffered Frame Reader over Child Process Stdout
// ============================================================================

interface MinimalReader {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
  releaseLock(): void;
}

class FramePipeReader {
  private reader: MinimalReader;
  private pending = new Uint8Array(0);

  constructor(stream: { getReader(): MinimalReader }) {
    this.reader = stream.getReader();
  }

  private async readExact(n: number): Promise<Uint8Array> {
    while (this.pending.length < n) {
      const { value, done } = await this.reader.read();
      if (done || !value) {
        throw new Error("Rust McRAPTOR worker closed stdout unexpectedly");
      }
      const combined = new Uint8Array(this.pending.length + value.length);
      combined.set(this.pending);
      combined.set(value, this.pending.length);
      this.pending = combined;
    }
    const out = this.pending.subarray(0, n);
    this.pending = this.pending.subarray(n);
    return out;
  }

  async readFrame(): Promise<{ status: number; payload: Uint8Array }> {
    const hdr = await this.readExact(4);
    const totalLen = new DataView(hdr.buffer, hdr.byteOffset, 4).getUint32(0, true);
    const body = await this.readExact(totalLen);
    return { status: body[0], payload: body.subarray(1) };
  }

  close() {
    this.reader.releaseLock();
  }
}

function sliceEncodedPolyline(
  encoded: string | null,
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): string | null {
  if (!encoded) return null;
  const pts = decodePolyline(encoded);
  if (pts.length < 2) return null;
  let bestStart = 0;
  let minS = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length; i++) {
    const dl = pts[i][1] - fromLat;
    const dn = pts[i][0] - fromLon;
    const d2 = dl * dl + dn * dn;
    if (d2 < minS) {
      minS = d2;
      bestStart = i;
    }
  }
  let bestEnd = bestStart;
  let minE = Number.POSITIVE_INFINITY;
  for (let i = bestStart; i < pts.length; i++) {
    const dl = pts[i][1] - toLat;
    const dn = pts[i][0] - toLon;
    const d2 = dl * dl + dn * dn;
    if (d2 < minE) {
      minE = d2;
      bestEnd = i;
    }
  }
  if (bestEnd <= bestStart) return null;
  return encodePolyline(pts.slice(bestStart, bestEnd + 1));
}

function makeWalkLeg(params: {
  fromName: string;
  fromLat: number;
  fromLon: number;
  toName: string;
  toLat: number;
  toLon: number;
  distM: number;
  startSec: number;
  endSec: number;
  walkSpeedKmh: number;
}): CorridorLeg {
  const dur = Math.max(15, params.endSec - params.startSec);
  const speed = (params.distM / dur) * 3.6;
  const isRun = speed > params.walkSpeedKmh + 2.0;
  return {
    mode: isRun ? "RUN" : "WALK",
    startTimeMs: params.startSec * 1000,
    endTimeMs: params.endSec * 1000,
    durationSec: dur,
    distanceMeters: Math.round(params.distM),
    realTime: false,
    dataSource: "computed",
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    fromName: params.fromName,
    fromStopId: null,
    fromLat: params.fromLat,
    fromLon: params.fromLon,
    fromPlatform: null,
    toName: params.toName,
    toStopId: null,
    toLat: params.toLat,
    toLon: params.toLon,
    toPlatform: null,
    displayLine: isRun ? "Run" : "Walk",
    headsign: null,
    trainNumber: null,
    tripId: null,
    agencyName: null,
    badgeBg: isRun ? "#EF4444" : "#334155",
    badgeFg: "#FFFFFF",
    requiredSpeedKmh: Math.round(speed * 10) / 10,
    bubi: null,
    liveVehicle: null,
    geometry: encodePolyline([
      [params.fromLon, params.fromLat],
      [params.toLon, params.toLat],
    ]),
  };
}

function makeBubiLeg(
  oDock: BubiStationRecord,
  dDock: BubiStationRecord,
  bikeDistM: number,
  startSec: number,
  endSec: number,
  walkToM: number,
  walkFromM: number,
): CorridorLeg {
  const dur = Math.max(60, endSec - startSec);
  return {
    mode: "BIKE_SHARE",
    startTimeMs: startSec * 1000,
    endTimeMs: endSec * 1000,
    durationSec: dur,
    distanceMeters: Math.round(bikeDistM),
    realTime: true,
    dataSource: "bubi",
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    fromName: oDock.name,
    fromStopId: null,
    fromLat: oDock.lat,
    fromLon: oDock.lon,
    fromPlatform: null,
    toName: dDock.name,
    toStopId: null,
    toLat: dDock.lat,
    toLon: dDock.lon,
    toPlatform: null,
    displayLine: "MOL Bubi",
    headsign: `${oDock.bikesAvailable} bikes · ${dDock.docksAvailable} free docks`,
    trainNumber: null,
    tripId: null,
    agencyName: "MOL Bubi",
    badgeBg: "#84CC16",
    badgeFg: "#0F172A",
    requiredSpeedKmh: Math.round(((bikeDistM / dur) * 3.6) * 10) / 10,
    bubi: {
      originDockId: oDock.stationId,
      originDockName: oDock.name,
      originBikesAvailable: oDock.bikesAvailable,
      destDockId: dDock.stationId,
      destDockName: dDock.name,
      destDocksAvailable: dDock.docksAvailable,
      walkToDockMeters: Math.round(walkToM),
      walkFromDockMeters: Math.round(walkFromM),
    },
    liveVehicle: null,
    geometry: null,
  };
}

// ============================================================================
// Effect 4 Scoped Layer managing the persistent #![forbid(unsafe_code)] Rust worker
// ============================================================================

export const RustRaptorLive: Layer.Layer<RustRaptor> = Layer.effect(
  RustRaptor,
  Effect.gen(function* () {
    const binPath = resolveRaptorBinary();
    const sem = Semaphore.makeUnsafe(1);

    let proc: ReturnType<typeof Bun.spawn> | null = null;
    let pipeReader: FramePipeReader | null = null;
    let loadedTimetableRef: RaptorTimetable | null = null;
    let currentBubiDocks: ReadonlyArray<BubiStationRecord> = [];
    let currentRtVersion = 0;
    let currentBubiVersion = 0;
    const routeLastChangedVer = new Map<number, number>();

    const spawnWorker = (): boolean => {
      if (!binPath) return false;
      try {
        proc = Bun.spawn([binPath], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "inherit",
        });
        pipeReader = new FramePipeReader(proc.stdout as ReadableStream<Uint8Array>);
        loadedTimetableRef = null;
        return true;
      } catch {
        proc = null;
        pipeReader = null;
        return false;
      }
    };

    const killWorker = () => {
      try {
        pipeReader?.close();
      } catch {
        // ignore
      }
      try {
        proc?.kill();
      } catch {
        // ignore
      }
      proc = null;
      pipeReader = null;
      loadedTimetableRef = null;
    };

    if (binPath && spawnWorker()) {
      yield* Effect.logInfo(`Rust #![forbid(unsafe_code)] McRAPTOR worker online: ${binPath}`);
    } else {
      yield* Effect.logWarning(
        "Rust McRAPTOR binary not found — falling back seamlessly to TypeScript McRAPTOR.",
      );
    }

    yield* Effect.addFinalizer(() => Effect.sync(killWorker));

    const sendFrameRaw = async (opcode: number, frame: Uint8Array): Promise<Uint8Array> => {
      if (!proc || !pipeReader) {
        if (!spawnWorker() || !proc || !pipeReader) {
          throw new Error("Rust worker unavailable");
        }
      }
      const stdin = proc.stdin as { write: (d: Uint8Array) => number; flush: () => void };
      stdin.write(frame);
      stdin.flush();
      const resp = await pipeReader.readFrame();
      if (resp.status !== 0) {
        const msg = new TextDecoder().decode(resp.payload);
        throw new Error(`Rust worker error (op=${opcode}): ${msg}`);
      }
      return resp.payload;
    };

    const callRpc = (opcode: number, frame: Uint8Array) =>
      sem.withPermit(
        Effect.tryPromise({
          try: () => sendFrameRaw(opcode, frame),
          catch: (e) => {
            killWorker();
            return e instanceof Error ? e.message : String(e);
          },
        }).pipe(Effect.result),
      );

    const loadBaseUnlocked = async (tt: RaptorTimetable): Promise<boolean> => {
      const routeIdToIdx = new Map<string, number>();
      let nextRouteIdx = 1;

      // Estimate buffer size tightly for fast single allocation
      const estBytes =
        64 +
        tt.stops.length * 16 +
        tt.patterns.length * 16 +
        tt.totalStopTimes * 8 +
        tt.footpathTo.length * 8 +
        tt.stops.length * 4 +
        256;
      const out = new BinOut(Math.max(65536, estBytes));

      out.u32(tt.stops.length);
      for (let i = 0; i < tt.stops.length; i++) {
        out.f64(tt.stops[i].lat);
        out.f64(tt.stops[i].lon);
      }

      out.u32(tt.patterns.length);
      for (let p = 0; p < tt.patterns.length; p++) {
        const pat = tt.patterns[p];
        let rIdx = routeIdToIdx.get(pat.routeId);
        if (rIdx === undefined) {
          rIdx = nextRouteIdx++;
          routeIdToIdx.set(pat.routeId, rIdx);
        }
        out.u32(rIdx);
        out.u16(pat.stopCount);
        out.u32(pat.tripCount);
        out.i32Array(pat.stopIndices);
        out.i32Array(pat.schedArr);
        out.i32Array(pat.schedDep);
      }

      out.u32(tt.footpathTo.length);
      out.i32Array(tt.footpathOffset);
      out.i32Array(tt.footpathTo);
      out.i16Array(tt.footpathDistM);
      out.i16Array(tt.footpathBaseSec);

      const bpHubs = BUDAPEST_RAIL_HUBS.filter((h) => h.bubiArea);
      out.u32(bpHubs.length);
      for (const h of bpHubs) {
        out.f64(h.lat);
        out.f64(h.lon);
      }

      await sendFrameRaw(OP_LOAD_BASE, out.finishFrame(OP_LOAD_BASE));
      loadedTimetableRef = tt;

      // Immediately push any already-patched RT trips and cached Bubi docks
      await pushRtUnlocked(tt);
      if (currentBubiDocks.length > 0) {
        await pushBubiUnlocked(currentBubiDocks);
      }
      return true;
    };

    const pushRtUnlocked = async (tt: RaptorTimetable): Promise<RustRtPatchResult> => {
      const dirty: Array<{ p: number; t: number; mask: number }> = [];
      for (let p = 0; p < tt.patterns.length; p++) {
        const pat = tt.patterns[p];
        for (let t = 0; t < pat.tripCount; t++) {
          const m = pat.tripRtMask[t];
          if (m !== 0) dirty.push({ p, t, mask: m });
        }
      }
      const out = new BinOut(1024 + dirty.length * 160);
      out.u32(dirty.length);
      for (const d of dirty) {
        const pat = tt.patterns[d.p];
        out.u32(d.p);
        out.u32(d.t);
        out.u8(d.mask);
        if (d.mask === 1) {
          out.u16(pat.stopCount);
          const off = d.t * pat.stopCount;
          out.i32Array(pat.rtArr, off, pat.stopCount);
          out.i32Array(pat.rtDep, off, pat.stopCount);
        }
      }
      const payload = await sendFrameRaw(OP_PATCH_RT, out.finishFrame(OP_PATCH_RT));
      const r = new BinIn(payload);
      const patchedCount = r.u32();
      const rtVersion = r.u32();
      const patchUs = r.u32();
      const changedCount = r.u32();
      const changedRoutes: number[] = [];
      for (let i = 0; i < changedCount; i++) {
        const rIdx = r.u32();
        changedRoutes.push(rIdx);
        routeLastChangedVer.set(rIdx, rtVersion);
      }
      currentRtVersion = rtVersion;
      return {
        patchedCount,
        rtVersion,
        patchMs: Math.round((patchUs / 1000) * 100) / 100,
        changedRoutes,
      };
    };

    const pushBubiUnlocked = async (docks: ReadonlyArray<BubiStationRecord>): Promise<number> => {
      const out = new BinOut(64 + docks.length * 20);
      out.u32(docks.length);
      for (let i = 0; i < docks.length; i++) {
        const d = docks[i];
        out.f64(d.lat);
        out.f64(d.lon);
        out.u16(Math.min(65535, Math.max(0, d.bikesAvailable)));
        out.u16(Math.min(65535, Math.max(0, d.docksAvailable)));
      }
      const payload = await sendFrameRaw(OP_UPDATE_BUBI, out.finishFrame(OP_UPDATE_BUBI));
      const r = new BinIn(payload);
      r.u32(); // dockCount
      const ver = r.u32();
      currentBubiDocks = docks;
      currentBubiVersion = ver;
      return ver;
    };

    const syncBaseTimetable: RustRaptorShape["syncBaseTimetable"] = (tt) => {
      if (!binPath) return Effect.succeed(false);
      return sem.withPermit(
        Effect.tryPromise({
          try: () => loadBaseUnlocked(tt),
          catch: () => {
            killWorker();
            return false;
          },
        }).pipe(Effect.catch(() => Effect.succeed(false))),
      );
    };

    const syncRtDelta: RustRaptorShape["syncRtDelta"] = (tt) => {
      if (!binPath) return Effect.succeed(null);
      return sem.withPermit(
        Effect.tryPromise({
          try: async () => {
            if (loadedTimetableRef !== tt) {
              await loadBaseUnlocked(tt);
            }
            return await pushRtUnlocked(tt);
          },
          catch: () => {
            killWorker();
            return null;
          },
        }).pipe(Effect.catch(() => Effect.succeed(null))),
      );
    };

    const syncBubiDocks: RustRaptorShape["syncBubiDocks"] = (docks) => {
      currentBubiDocks = docks;
      if (!binPath) return Effect.succeed(null);
      return sem.withPermit(
        Effect.tryPromise({
          try: () => pushBubiUnlocked(docks),
          catch: () => {
            killWorker();
            return null;
          },
        }).pipe(Effect.catch(() => Effect.succeed(null))),
      );
    };

    const query: RustRaptorShape["query"] = (params) => {
      if (!binPath) return Effect.succeed(null);

      return sem.withPermit(
        Effect.tryPromise({
          try: async (): Promise<RustQueryResult | null> => {
            const tIpc0 = performance.now();
            const {
              timetable: tt,
              regionalTrips,
              origin,
              destination,
              startLat,
              startLon,
              mode,
              referenceEpochSec,
              profile,
            } = params;

            if (loadedTimetableRef !== tt) {
              await loadBaseUnlocked(tt);
            }

            // Build unified regional stop table (reusing BKK stop indices when IDs match)
            const baseStopCount = tt.stops.length;
            const regStops: Array<{
              id: string;
              name: string;
              lat: number;
              lon: number;
              platformCode: string | null;
            }> = [];
            const regStopMap = new Map<string, number>();

            const resolveStopIdx = (
              stopId: string,
              name: string,
              lat: number,
              lon: number,
              platformCode: string | null,
            ): number => {
              const bIdx = tt.stopIdToIdx.get(stopId);
              if (bIdx !== undefined) return bIdx;
              const ex = regStopMap.get(stopId);
              if (ex !== undefined) return ex;
              const idx = baseStopCount + regStops.length;
              regStops.push({ id: stopId, name, lat, lon, platformCode });
              regStopMap.set(stopId, idx);
              return idx;
            };

            const regRouteMap = new Map<string, number>();
            let nextRegRoute = 1_000_000;
            const preparedReg = regionalTrips
              .filter((t) => t.stops.length >= 2)
              .map((t) => {
                let rIdx = regRouteMap.get(t.routeId);
                if (rIdx === undefined) {
                  rIdx = nextRegRoute++;
                  regRouteMap.set(t.routeId, rIdx);
                }
                const stopIndices = t.stops.map((s) =>
                  resolveStopIdx(s.stopId, s.name, s.lat, s.lon, s.platformCode),
                );
                return { trip: t, routeIdx: rIdx, stopIndices };
              });

            const out = new BinOut(1024 + regStops.length * 16 + preparedReg.length * 200);
            out.f64(startLat);
            out.f64(startLon);
            out.f64(destination.lat);
            out.f64(destination.lon);
            out.u8(mode === "live" ? 0 : mode === "depart" ? 1 : 2);
            out.i32(referenceEpochSec);
            out.f32(profile.walkSpeedKmh);
            out.f32(profile.jogSpeedKmh);
            out.f32(profile.maxSprintKmh);
            out.f32(profile.bikeSpeedKmh);
            out.f32(profile.transferPaceFactor);
            out.u8((profile.allowBubi ? 1 : 0) | (profile.allowRunUnlocks ? 2 : 0));

            out.u32(regStops.length);
            for (const rs of regStops) {
              out.f64(rs.lat);
              out.f64(rs.lon);
            }

            out.u32(preparedReg.length);
            for (const pr of preparedReg) {
              out.u32(pr.routeIdx);
              out.u8(pr.trip.mode === "RAIL" || pr.trip.mode === "COACH" ? 1 : 0);
              out.u16(pr.trip.stops.length);
              for (let i = 0; i < pr.trip.stops.length; i++) {
                const s = pr.trip.stops[i];
                out.i32(pr.stopIndices[i]);
                out.i32(s.rtArrEpochSec);
                out.i32(s.rtDepEpochSec);
              }
            }

            const payload = await sendFrameRaw(OP_QUERY, out.finishFrame(OP_QUERY));
            const r = new BinIn(payload);
            const raptorUs = r.u32();
            const wavesRun = r.u32();
            const rawPathsFound = r.u32();
            const rtVersion = r.u32();
            const touchedCount = r.u32();
            const touchedRoutes: number[] = [];
            for (let i = 0; i < touchedCount; i++) touchedRoutes.push(r.u32());

            const getStopInfo = (idx: number) =>
              idx < baseStopCount
                ? {
                    id: tt.stops[idx].id,
                    name: tt.stops[idx].name,
                    lat: tt.stops[idx].lat,
                    lon: tt.stops[idx].lon,
                    platformCode: tt.stops[idx].platformCode,
                  }
                : regStops[idx - baseStopCount];

            const candCount = r.u32();
            const itineraries: CorridorLeg[][] = [];

            // Include optional pure walk when <= 3.8km
            const straightKm = haversineMeters(startLat, startLon, destination.lat, destination.lon) / 1000;
            if (straightKm * 1.24 <= 3.8) {
              const walkM = Math.max(
                50,
                estimateUrbanWalkMeters(startLat, startLon, destination.lat, destination.lon),
              );
              const dur = Math.round(walkM / Math.max(0.85, profile.walkSpeedKmh / 3.6));
              const sSec = mode === "arrive" ? referenceEpochSec - dur : referenceEpochSec;
              itineraries.push([
                makeWalkLeg({
                  fromName: origin.shortName,
                  fromLat: startLat,
                  fromLon: startLon,
                  toName: destination.shortName,
                  toLat: destination.lat,
                  toLon: destination.lon,
                  distM: walkM,
                  startSec: sSec,
                  endSec: sSec + dur,
                  walkSpeedKmh: profile.walkSpeedKmh,
                }),
              ]);
            }

            for (let c = 0; c < candCount; c++) {
              r.i32(); // startSec
              r.i32(); // finalArrSec
              r.u8(); // paceTier
              r.u8(); // usedBubi
              const stepCount = r.u16();
              const legs: CorridorLeg[] = [];

              for (let s = 0; s < stepCount; s++) {
                const kind = r.u8();
                if (kind === 0) {
                  // ACCESS_WALK
                  const stopIdx = r.i32();
                  const startSec = r.i32();
                  const endSec = r.i32();
                  const distM = r.i32();
                  r.f32(); // speedKmh
                  const st = getStopInfo(stopIdx);
                  legs.push(
                    makeWalkLeg({
                      fromName: origin.shortName,
                      fromLat: startLat,
                      fromLon: startLon,
                      toName: st.name,
                      toLat: st.lat,
                      toLon: st.lon,
                      distM,
                      startSec,
                      endSec,
                      walkSpeedKmh: profile.walkSpeedKmh,
                    }),
                  );
                } else if (kind === 1) {
                  // ACCESS_BUBI
                  const stopIdx = r.i32();
                  const origDockIdx = r.u32();
                  const destDockIdx = r.u32();
                  const startSec = r.i32();
                  const bikeStartSec = r.i32();
                  const bikeEndSec = r.i32();
                  const endSec = r.i32();
                  const bikeDistM = r.i32();
                  const walkToM = r.i32();
                  const walkFromM = r.i32();
                  const oDock = currentBubiDocks[origDockIdx];
                  const dDock = currentBubiDocks[destDockIdx];
                  const st = getStopInfo(stopIdx);
                  if (oDock && dDock) {
                    legs.push(
                      makeWalkLeg({
                        fromName: origin.shortName,
                        fromLat: startLat,
                        fromLon: startLon,
                        toName: oDock.name,
                        toLat: oDock.lat,
                        toLon: oDock.lon,
                        distM: walkToM,
                        startSec,
                        endSec: bikeStartSec,
                        walkSpeedKmh: profile.walkSpeedKmh,
                      }),
                      makeBubiLeg(oDock, dDock, bikeDistM, bikeStartSec, bikeEndSec, walkToM, walkFromM),
                      makeWalkLeg({
                        fromName: dDock.name,
                        fromLat: dDock.lat,
                        fromLon: dDock.lon,
                        toName: st.name,
                        toLat: st.lat,
                        toLon: st.lon,
                        distM: walkFromM,
                        startSec: bikeEndSec,
                        endSec,
                        walkSpeedKmh: profile.walkSpeedKmh,
                      }),
                    );
                  }
                } else if (kind === 2) {
                  // BASE_TRANSIT
                  const patIdx = r.u32();
                  const tripIdx = r.u32();
                  const boardPos = r.u16();
                  const alightPos = r.u16();
                  const pat = tt.patterns[patIdx];
                  const S = pat.stopCount;
                  const off = tripIdx * S;
                  const bStop = tt.stops[pat.stopIndices[boardPos]];
                  const aStop = tt.stops[pat.stopIndices[alightPos]];
                  const depSec = pat.rtDep[off + boardPos];
                  const arrSec = pat.rtArr[off + alightPos];
                  const schedDep = pat.schedDep[off + boardPos];
                  const schedArr = pat.schedArr[off + alightPos];
                  const isRt = pat.tripRtMask[tripIdx] === 1;

                  let geom = sliceShapeToPolyline(
                    tt.shapes.get(pat.tripShapeIds[tripIdx]),
                    bStop.lat,
                    bStop.lon,
                    aStop.lat,
                    aStop.lon,
                  );
                  if (!geom) {
                    const pts: Array<[number, number]> = [];
                    for (let k = boardPos; k <= alightPos; k++) {
                      const st = tt.stops[pat.stopIndices[k]];
                      pts.push([st.lon, st.lat]);
                    }
                    geom = encodePolyline(pts);
                  }
                  let distM = 0;
                  for (let k = boardPos; k < alightPos; k++) {
                    const s1 = tt.stops[pat.stopIndices[k]];
                    const s2 = tt.stops[pat.stopIndices[k + 1]];
                    distM += haversineMeters(s1.lat, s1.lon, s2.lat, s2.lon);
                  }

                  legs.push({
                    mode: pat.mode,
                    startTimeMs: depSec * 1000,
                    endTimeMs: arrSec * 1000,
                    durationSec: Math.max(30, arrSec - depSec),
                    distanceMeters: Math.round(distM * 1.1),
                    realTime: isRt,
                    dataSource: "bkk",
                    departureDelaySec: depSec - schedDep,
                    arrivalDelaySec: arrSec - schedArr,
                    fromName: bStop.name,
                    fromStopId: bStop.id,
                    fromLat: bStop.lat,
                    fromLon: bStop.lon,
                    fromPlatform: bStop.platformCode,
                    toName: aStop.name,
                    toStopId: aStop.id,
                    toLat: aStop.lat,
                    toLon: aStop.lon,
                    toPlatform: aStop.platformCode,
                    displayLine: pat.shortName,
                    headsign: pat.tripHeadsigns[tripIdx] || null,
                    trainNumber: null,
                    tripId: pat.tripIds[tripIdx],
                    agencyName: pat.agencyName,
                    badgeBg: pat.badgeBg,
                    badgeFg: pat.badgeFg,
                    requiredSpeedKmh: null,
                    bubi: null,
                    liveVehicle: null,
                    geometry: geom,
                  });
                } else if (kind === 3) {
                  // REGIONAL_TRANSIT
                  const regTripIdx = r.u32();
                  const boardPos = r.u16();
                  const alightPos = r.u16();
                  const tr = preparedReg[regTripIdx].trip;
                  const bSp = tr.stops[boardPos];
                  const aSp = tr.stops[alightPos];
                  let geom = sliceEncodedPolyline(
                    tr.geometry,
                    bSp.lat,
                    bSp.lon,
                    aSp.lat,
                    aSp.lon,
                  );
                  if (!geom) {
                    const pts: Array<[number, number]> = [];
                    for (let k = boardPos; k <= alightPos; k++) {
                      pts.push([tr.stops[k].lon, tr.stops[k].lat]);
                    }
                    geom = encodePolyline(pts);
                  }
                  let distM = 0;
                  for (let k = boardPos; k < alightPos; k++) {
                    distM += haversineMeters(
                      tr.stops[k].lat,
                      tr.stops[k].lon,
                      tr.stops[k + 1].lat,
                      tr.stops[k + 1].lon,
                    );
                  }
                  legs.push({
                    mode: tr.mode,
                    startTimeMs: bSp.rtDepEpochSec * 1000,
                    endTimeMs: aSp.rtArrEpochSec * 1000,
                    durationSec: Math.max(30, aSp.rtArrEpochSec - bSp.rtDepEpochSec),
                    distanceMeters: Math.round(distM * 1.12),
                    realTime: bSp.realTime || aSp.realTime,
                    dataSource: "emma",
                    departureDelaySec: bSp.rtDepEpochSec - bSp.schedDepEpochSec,
                    arrivalDelaySec: aSp.rtArrEpochSec - aSp.schedArrEpochSec,
                    fromName: bSp.name,
                    fromStopId: bSp.stopId,
                    fromLat: bSp.lat,
                    fromLon: bSp.lon,
                    fromPlatform: bSp.platformCode,
                    toName: aSp.name,
                    toStopId: aSp.stopId,
                    toLat: aSp.lat,
                    toLon: aSp.lon,
                    toPlatform: aSp.platformCode,
                    displayLine: tr.displayLine,
                    headsign: tr.headsign,
                    trainNumber: tr.trainNumber,
                    tripId: tr.tripId,
                    agencyName: tr.agencyName,
                    badgeBg: tr.badgeBg,
                    badgeFg: tr.badgeFg,
                    requiredSpeedKmh: null,
                    bubi: null,
                    liveVehicle: null,
                    geometry: geom,
                  });
                } else if (kind === 4) {
                  // TRANSFER
                  const fromIdx = r.i32();
                  const toIdx = r.i32();
                  const startSec = r.i32();
                  const endSec = r.i32();
                  const distM = r.i32();
                  const fSt = getStopInfo(fromIdx);
                  const tSt = getStopInfo(toIdx);
                  legs.push(
                    makeWalkLeg({
                      fromName: fSt.name,
                      fromLat: fSt.lat,
                      fromLon: fSt.lon,
                      toName: tSt.name,
                      toLat: tSt.lat,
                      toLon: tSt.lon,
                      distM,
                      startSec,
                      endSec,
                      walkSpeedKmh: profile.walkSpeedKmh,
                    }),
                  );
                } else if (kind === 5) {
                  // EGRESS_WALK
                  const fromIdx = r.i32();
                  const startSec = r.i32();
                  const endSec = r.i32();
                  const distM = r.i32();
                  const fSt = getStopInfo(fromIdx);
                  legs.push(
                    makeWalkLeg({
                      fromName: fSt.name,
                      fromLat: fSt.lat,
                      fromLon: fSt.lon,
                      toName: destination.shortName,
                      toLat: destination.lat,
                      toLon: destination.lon,
                      distM,
                      startSec,
                      endSec,
                      walkSpeedKmh: profile.walkSpeedKmh,
                    }),
                  );
                } else if (kind === 6) {
                  // EGRESS_BUBI
                  const fromIdx = r.i32();
                  const origDockIdx = r.u32();
                  const destDockIdx = r.u32();
                  const startSec = r.i32();
                  const bikeStartSec = r.i32();
                  const bikeEndSec = r.i32();
                  const endSec = r.i32();
                  const bikeDistM = r.i32();
                  const walkToM = r.i32();
                  const walkFromM = r.i32();
                  const fSt = getStopInfo(fromIdx);
                  const oDock = currentBubiDocks[origDockIdx];
                  const dDock = currentBubiDocks[destDockIdx];
                  if (oDock && dDock) {
                    legs.push(
                      makeWalkLeg({
                        fromName: fSt.name,
                        fromLat: fSt.lat,
                        fromLon: fSt.lon,
                        toName: oDock.name,
                        toLat: oDock.lat,
                        toLon: oDock.lon,
                        distM: walkToM,
                        startSec,
                        endSec: bikeStartSec,
                        walkSpeedKmh: profile.walkSpeedKmh,
                      }),
                      makeBubiLeg(oDock, dDock, bikeDistM, bikeStartSec, bikeEndSec, walkToM, walkFromM),
                      makeWalkLeg({
                        fromName: dDock.name,
                        fromLat: dDock.lat,
                        fromLon: dDock.lon,
                        toName: destination.shortName,
                        toLat: destination.lat,
                        toLon: destination.lon,
                        distM: walkFromM,
                        startSec: bikeEndSec,
                        endSec,
                        walkSpeedKmh: profile.walkSpeedKmh,
                      }),
                    );
                  }
                }
              }

              if (legs.length > 0) itineraries.push(legs);
            }

            return {
              itineraries,
              raptorMs: Math.round((raptorUs / 1000) * 100) / 100,
              ipcTotalMs: Math.round((performance.now() - tIpc0) * 10) / 10,
              wavesRun,
              rawPathsFound,
              rtVersion,
              touchedRoutes,
            };
          },
          catch: (e) => {
            killWorker();
            return e instanceof Error ? e.message : String(e);
          },
        }).pipe(Effect.catch(() => Effect.succeed(null))),
      );
    };

    const solveCsp: RustRaptorShape["solveCsp"] = (params) => {
      if (!binPath) return Effect.succeed(null);

      return sem.withPermit(
        Effect.tryPromise({
          try: async (): Promise<RustCspResult | null> => {
            const {
              timetable: tt,
              regionalTrips,
              origin,
              destination,
              startLat,
              startLon,
              nowEpochSec,
              horizonSec,
              walkSpeedKmh,
              maxSpeedKmh,
              bikeSpeedKmh,
              transferPaceFactor,
              allowBubi,
            } = params;

            if (loadedTimetableRef !== tt) {
              await loadBaseUnlocked(tt);
            }

            const baseStopCount = tt.stops.length;
            const regStops: Array<{
              id: string;
              name: string;
              lat: number;
              lon: number;
              platformCode: string | null;
            }> = [];
            const regStopMap = new Map<string, number>();

            const resolveStopIdx = (
              stopId: string,
              name: string,
              lat: number,
              lon: number,
              platformCode: string | null,
            ): number => {
              const bIdx = tt.stopIdToIdx.get(stopId);
              if (bIdx !== undefined) return bIdx;
              const ex = regStopMap.get(stopId);
              if (ex !== undefined) return ex;
              const idx = baseStopCount + regStops.length;
              regStops.push({ id: stopId, name, lat, lon, platformCode });
              regStopMap.set(stopId, idx);
              return idx;
            };

            const regRouteMap = new Map<string, number>();
            let nextRegRoute = 1_000_000;
            const preparedReg = regionalTrips
              .filter((t) => t.stops.length >= 2)
              .map((t) => {
                let rIdx = regRouteMap.get(t.routeId);
                if (rIdx === undefined) {
                  rIdx = nextRegRoute++;
                  regRouteMap.set(t.routeId, rIdx);
                }
                const stopIndices = t.stops.map((s) =>
                  resolveStopIdx(s.stopId, s.name, s.lat, s.lon, s.platformCode),
                );
                return { trip: t, routeIdx: rIdx, stopIndices };
              });

            const out = new BinOut(1024 + regStops.length * 16 + preparedReg.length * 200);
            out.f64(startLat);
            out.f64(startLon);
            out.f64(destination.lat);
            out.f64(destination.lon);
            out.i32(nowEpochSec);
            out.i32(horizonSec);
            out.f32(walkSpeedKmh);
            out.f32(maxSpeedKmh);
            out.f32(bikeSpeedKmh);
            out.f32(transferPaceFactor);
            out.u8(allowBubi ? 1 : 0);

            out.u32(regStops.length);
            for (const rs of regStops) {
              out.f64(rs.lat);
              out.f64(rs.lon);
            }

            out.u32(preparedReg.length);
            for (const pr of preparedReg) {
              out.u32(pr.routeIdx);
              out.u8(pr.trip.mode === "RAIL" || pr.trip.mode === "COACH" ? 1 : 0);
              out.u16(pr.trip.stops.length);
              for (let i = 0; i < pr.trip.stops.length; i++) {
                const s = pr.trip.stops[i];
                out.i32(pr.stopIndices[i]);
                out.i32(s.rtArrEpochSec);
                out.i32(s.rtDepEpochSec);
              }
            }

            const payload = await sendFrameRaw(OP_SOLVE_CSP, out.finishFrame(OP_SOLVE_CSP));
            const r = new BinIn(payload);
            const solveUs = r.u32();
            const departureEventsScanned = r.u32();
            const rawCandidates = r.u32();
            const prunedDominated = r.u32();
            const rtVersion = r.u32();
            const invariantOk = r.u8() !== 0;
            const touchedCount = r.u32();
            const touchedRoutes: number[] = [];
            for (let i = 0; i < touchedCount; i++) touchedRoutes.push(r.u32());

            const getStopInfo = (idx: number) =>
              idx < baseStopCount
                ? {
                    id: tt.stops[idx].id,
                    name: tt.stops[idx].name,
                    lat: tt.stops[idx].lat,
                    lon: tt.stops[idx].lon,
                    platformCode: tt.stops[idx].platformCode,
                  }
                : regStops[idx - baseStopCount];

            const solCount = r.u32();
            const solutions: RustCspSolution[] = [];

            for (let c = 0; c < solCount; c++) {
              const leaveSec = r.i32();
              const arrSec = r.i32();
              const durationSec = r.i32();
              const peakWalkSpeedKmh = Math.round(r.f32() * 10) / 10;
              const usesBubi = r.u8() !== 0;
              const transfers = r.u8();
              const savingsVsNormalSec = r.i32();
              const stepCount = r.u16();
              const legs: CorridorLeg[] = [];

              for (let s = 0; s < stepCount; s++) {
                const kind = r.u8();
                if (kind === 0) {
                  const stopIdx = r.i32();
                  const startSec = r.i32();
                  const endSec = r.i32();
                  const distM = r.i32();
                  r.f32(); // speedKmh
                  if (stopIdx === -1) {
                    // Direct Origin -> Destination Walk
                    legs.push(
                      makeWalkLeg({
                        fromName: origin.shortName,
                        fromLat: startLat,
                        fromLon: startLon,
                        toName: destination.shortName,
                        toLat: destination.lat,
                        toLon: destination.lon,
                        distM,
                        startSec,
                        endSec,
                        walkSpeedKmh,
                      }),
                    );
                  } else {
                    const st = getStopInfo(stopIdx);
                    legs.push(
                      makeWalkLeg({
                        fromName: origin.shortName,
                        fromLat: startLat,
                        fromLon: startLon,
                        toName: st.name,
                        toLat: st.lat,
                        toLon: st.lon,
                        distM,
                        startSec,
                        endSec,
                        walkSpeedKmh,
                      }),
                    );
                  }
                } else if (kind === 1) {
                  const stopIdx = r.i32();
                  const origDockIdx = r.u32();
                  const destDockIdx = r.u32();
                  const startSec = r.i32();
                  const bikeStartSec = r.i32();
                  const bikeEndSec = r.i32();
                  const endSec = r.i32();
                  const bikeDistM = r.i32();
                  const walkToM = r.i32();
                  const walkFromM = r.i32();
                  const oDock = currentBubiDocks[origDockIdx];
                  const dDock = currentBubiDocks[destDockIdx];
                  const st = getStopInfo(stopIdx);
                  if (oDock && dDock) {
                    legs.push(
                      makeWalkLeg({
                        fromName: origin.shortName,
                        fromLat: startLat,
                        fromLon: startLon,
                        toName: oDock.name,
                        toLat: oDock.lat,
                        toLon: oDock.lon,
                        distM: walkToM,
                        startSec,
                        endSec: bikeStartSec,
                        walkSpeedKmh,
                      }),
                      makeBubiLeg(oDock, dDock, bikeDistM, bikeStartSec, bikeEndSec, walkToM, walkFromM),
                      makeWalkLeg({
                        fromName: dDock.name,
                        fromLat: dDock.lat,
                        fromLon: dDock.lon,
                        toName: st.name,
                        toLat: st.lat,
                        toLon: st.lon,
                        distM: walkFromM,
                        startSec: bikeEndSec,
                        endSec,
                        walkSpeedKmh,
                      }),
                    );
                  }
                } else if (kind === 2) {
                  const patIdx = r.u32();
                  const tripIdx = r.u32();
                  const boardPos = r.u16();
                  const alightPos = r.u16();
                  const pat = tt.patterns[patIdx];
                  const S = pat.stopCount;
                  const off = tripIdx * S;
                  const bStop = tt.stops[pat.stopIndices[boardPos]];
                  const aStop = tt.stops[pat.stopIndices[alightPos]];
                  const depSec = pat.rtDep[off + boardPos];
                  const arrSecLeg = pat.rtArr[off + alightPos];
                  const schedDep = pat.schedDep[off + boardPos];
                  const schedArr = pat.schedArr[off + alightPos];
                  const isRt = pat.tripRtMask[tripIdx] === 1;

                  let geom = sliceShapeToPolyline(
                    tt.shapes.get(pat.tripShapeIds[tripIdx]),
                    bStop.lat,
                    bStop.lon,
                    aStop.lat,
                    aStop.lon,
                  );
                  if (!geom) {
                    const pts: Array<[number, number]> = [];
                    for (let k = boardPos; k <= alightPos; k++) {
                      const st = tt.stops[pat.stopIndices[k]];
                      pts.push([st.lon, st.lat]);
                    }
                    geom = encodePolyline(pts);
                  }
                  let distM = 0;
                  for (let k = boardPos; k < alightPos; k++) {
                    const s1 = tt.stops[pat.stopIndices[k]];
                    const s2 = tt.stops[pat.stopIndices[k + 1]];
                    distM += haversineMeters(s1.lat, s1.lon, s2.lat, s2.lon);
                  }

                  legs.push({
                    mode: pat.mode,
                    startTimeMs: depSec * 1000,
                    endTimeMs: arrSecLeg * 1000,
                    durationSec: Math.max(30, arrSecLeg - depSec),
                    distanceMeters: Math.round(distM * 1.1),
                    realTime: isRt,
                    dataSource: "bkk",
                    departureDelaySec: depSec - schedDep,
                    arrivalDelaySec: arrSecLeg - schedArr,
                    fromName: bStop.name,
                    fromStopId: bStop.id,
                    fromLat: bStop.lat,
                    fromLon: bStop.lon,
                    fromPlatform: bStop.platformCode,
                    toName: aStop.name,
                    toStopId: aStop.id,
                    toLat: aStop.lat,
                    toLon: aStop.lon,
                    toPlatform: aStop.platformCode,
                    displayLine: pat.shortName,
                    headsign: pat.tripHeadsigns[tripIdx] || null,
                    trainNumber: null,
                    tripId: pat.tripIds[tripIdx],
                    agencyName: pat.agencyName,
                    badgeBg: pat.badgeBg,
                    badgeFg: pat.badgeFg,
                    requiredSpeedKmh: null,
                    bubi: null,
                    liveVehicle: null,
                    geometry: geom,
                  });
                } else if (kind === 3) {
                  const regTripIdx = r.u32();
                  const boardPos = r.u16();
                  const alightPos = r.u16();
                  const tr = preparedReg[regTripIdx].trip;
                  const bSp = tr.stops[boardPos];
                  const aSp = tr.stops[alightPos];
                  let geom = sliceEncodedPolyline(
                    tr.geometry,
                    bSp.lat,
                    bSp.lon,
                    aSp.lat,
                    aSp.lon,
                  );
                  if (!geom) {
                    const pts: Array<[number, number]> = [];
                    for (let k = boardPos; k <= alightPos; k++) {
                      pts.push([tr.stops[k].lon, tr.stops[k].lat]);
                    }
                    geom = encodePolyline(pts);
                  }
                  let distM = 0;
                  for (let k = boardPos; k < alightPos; k++) {
                    distM += haversineMeters(
                      tr.stops[k].lat,
                      tr.stops[k].lon,
                      tr.stops[k + 1].lat,
                      tr.stops[k + 1].lon,
                    );
                  }
                  legs.push({
                    mode: tr.mode,
                    startTimeMs: bSp.rtDepEpochSec * 1000,
                    endTimeMs: aSp.rtArrEpochSec * 1000,
                    durationSec: Math.max(30, aSp.rtArrEpochSec - bSp.rtDepEpochSec),
                    distanceMeters: Math.round(distM * 1.12),
                    realTime: bSp.realTime || aSp.realTime,
                    dataSource: "emma",
                    departureDelaySec: bSp.rtDepEpochSec - bSp.schedDepEpochSec,
                    arrivalDelaySec: aSp.rtArrEpochSec - aSp.schedArrEpochSec,
                    fromName: bSp.name,
                    fromStopId: bSp.stopId,
                    fromLat: bSp.lat,
                    fromLon: bSp.lon,
                    fromPlatform: bSp.platformCode,
                    toName: aSp.name,
                    toStopId: aSp.stopId,
                    toLat: aSp.lat,
                    toLon: aSp.lon,
                    toPlatform: aSp.platformCode,
                    displayLine: tr.displayLine,
                    headsign: tr.headsign,
                    trainNumber: tr.trainNumber,
                    tripId: tr.tripId,
                    agencyName: tr.agencyName,
                    badgeBg: tr.badgeBg,
                    badgeFg: tr.badgeFg,
                    requiredSpeedKmh: null,
                    bubi: null,
                    liveVehicle: null,
                    geometry: geom,
                  });
                } else if (kind === 4) {
                  const fromIdx = r.i32();
                  const toIdx = r.i32();
                  const startSec = r.i32();
                  const endSec = r.i32();
                  const distM = r.i32();
                  const fSt = getStopInfo(fromIdx);
                  const tSt = getStopInfo(toIdx);
                  legs.push(
                    makeWalkLeg({
                      fromName: fSt.name,
                      fromLat: fSt.lat,
                      fromLon: fSt.lon,
                      toName: tSt.name,
                      toLat: tSt.lat,
                      toLon: tSt.lon,
                      distM,
                      startSec,
                      endSec,
                      walkSpeedKmh,
                    }),
                  );
                } else if (kind === 5) {
                  const fromIdx = r.i32();
                  const startSec = r.i32();
                  const endSec = r.i32();
                  const distM = r.i32();
                  const fSt = getStopInfo(fromIdx);
                  legs.push(
                    makeWalkLeg({
                      fromName: fSt.name,
                      fromLat: fSt.lat,
                      fromLon: fSt.lon,
                      toName: destination.shortName,
                      toLat: destination.lat,
                      toLon: destination.lon,
                      distM,
                      startSec,
                      endSec,
                      walkSpeedKmh,
                    }),
                  );
                } else if (kind === 6) {
                  const fromIdx = r.i32();
                  const origDockIdx = r.u32();
                  const destDockIdx = r.u32();
                  const startSec = r.i32();
                  const bikeStartSec = r.i32();
                  const bikeEndSec = r.i32();
                  const endSec = r.i32();
                  const bikeDistM = r.i32();
                  const walkToM = r.i32();
                  const walkFromM = r.i32();
                  const oDock = currentBubiDocks[origDockIdx];
                  const dDock = currentBubiDocks[destDockIdx];
                  const fromName = fromIdx === -1 ? origin.shortName : getStopInfo(fromIdx).name;
                  const fromLat = fromIdx === -1 ? startLat : getStopInfo(fromIdx).lat;
                  const fromLon = fromIdx === -1 ? startLon : getStopInfo(fromIdx).lon;
                  if (oDock && dDock) {
                    legs.push(
                      makeWalkLeg({
                        fromName,
                        fromLat,
                        fromLon,
                        toName: oDock.name,
                        toLat: oDock.lat,
                        toLon: oDock.lon,
                        distM: walkToM,
                        startSec,
                        endSec: bikeStartSec,
                        walkSpeedKmh,
                      }),
                      makeBubiLeg(oDock, dDock, bikeDistM, bikeStartSec, bikeEndSec, walkToM, walkFromM),
                      makeWalkLeg({
                        fromName: dDock.name,
                        fromLat: dDock.lat,
                        fromLon: dDock.lon,
                        toName: destination.shortName,
                        toLat: destination.lat,
                        toLon: destination.lon,
                        distM: walkFromM,
                        startSec: bikeEndSec,
                        endSec,
                        walkSpeedKmh,
                      }),
                    );
                  }
                }
              }

              if (legs.length > 0) {
                solutions.push({
                  leaveTimeMs: leaveSec * 1000,
                  arrivalTimeMs: arrSec * 1000,
                  durationSec,
                  peakWalkSpeedKmh,
                  usesBubi,
                  transfers,
                  savingsVsNormalSec,
                  legs,
                });
              }
            }

            return {
              solveMs: Math.round((solveUs / 1000) * 100) / 100,
              departureEventsScanned,
              rawCandidates,
              prunedDominated,
              rtVersion,
              invariantOk,
              touchedRoutes,
              solutions,
            };
          },
          catch: (e) => {
            killWorker();
            return e instanceof Error ? e.message : String(e);
          },
        }).pipe(Effect.catch(() => Effect.succeed(null))),
      );
    };

    // Keep unused helper reference clean
    void callRpc;

    return {
      isAvailable: () => Effect.sync(() => Boolean(binPath && proc)),
      getRtVersion: () => Effect.sync(() => currentRtVersion),
      getBubiVersion: () => Effect.sync(() => currentBubiVersion),
      getRouteVersion: (routeIdx) => routeLastChangedVer.get(routeIdx) ?? 0,
      syncBaseTimetable,
      syncRtDelta,
      syncBubiDocks,
      query,
      solveCsp,
    };
  }),
);
