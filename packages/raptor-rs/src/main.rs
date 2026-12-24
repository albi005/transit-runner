#![forbid(unsafe_code)]

mod csp;
mod raptor;
mod wire;

use std::io::{self, BufReader, BufWriter};

use csp::CspRequest;
use raptor::{
    BasePattern, BubiDock, QueryRequest, RaptorEngine, ReconstructedStep, RegionalTripInput,
    RtUpdateItem,
};
use wire::{read_frame, write_frame, BinReader, BinWriter};

const OP_LOAD_BASE: u8 = 1;
const OP_PATCH_RT: u8 = 2;
const OP_UPDATE_BUBI: u8 = 3;
const OP_QUERY: u8 = 4;
const OP_PING: u8 = 5;
const OP_SOLVE_CSP: u8 = 6;

fn handle_load_base(engine: &mut RaptorEngine, payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut r = BinReader::new(payload);
    let stop_count = r.read_u32()? as usize;
    let mut stop_lats = Vec::with_capacity(stop_count);
    let mut stop_lons = Vec::with_capacity(stop_count);
    for _ in 0..stop_count {
        stop_lats.push(r.read_f64()?);
        stop_lons.push(r.read_f64()?);
    }

    let pattern_count = r.read_u32()? as usize;
    let mut patterns = Vec::with_capacity(pattern_count);
    for _ in 0..pattern_count {
        let route_idx = r.read_u32()?;
        let sc = r.read_u16()? as usize;
        let tc = r.read_u32()? as usize;
        let stop_indices = r.read_i32_vec(sc)?;
        let sched_arr = r.read_i32_vec(tc * sc)?;
        let sched_dep = r.read_i32_vec(tc * sc)?;
        let rt_arr = sched_arr.clone();
        let rt_dep = sched_dep.clone();
        patterns.push(BasePattern {
            route_idx,
            stop_count: sc,
            trip_count: tc,
            stop_indices,
            sched_arr,
            sched_dep,
            rt_arr,
            rt_dep,
            trip_rt_mask: vec![0u8; tc],
        });
    }

    let fp_count = r.read_u32()? as usize;
    let fp_offset = r.read_i32_vec(stop_count + 1)?;
    let fp_to = r.read_i32_vec(fp_count)?;
    let fp_dist_m = r.read_i16_vec(fp_count)?;
    let fp_base_sec = r.read_i16_vec(fp_count)?;

    let hub_count = r.read_u32()? as usize;
    let mut bp_hubs = Vec::with_capacity(hub_count);
    for _ in 0..hub_count {
        bp_hubs.push((r.read_f64()?, r.read_f64()?));
    }

    let load_us = engine.load_base(
        stop_lats,
        stop_lons,
        patterns,
        fp_offset,
        fp_to,
        fp_dist_m,
        fp_base_sec,
        bp_hubs,
    );

    let mut w = BinWriter::with_capacity(16);
    w.write_u32(engine.stop_lats.len() as u32);
    w.write_u32(engine.patterns.len() as u32);
    w.write_u32(engine.total_trips);
    w.write_u32(load_us);
    Ok(w.into_bytes())
}

fn handle_patch_rt(engine: &mut RaptorEngine, payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut r = BinReader::new(payload);
    let count = r.read_u32()? as usize;
    let mut updates = Vec::with_capacity(count);
    for _ in 0..count {
        let pat_idx = r.read_u32()?;
        let trip_idx = r.read_u32()?;
        let mask = r.read_u8()?;
        let (rt_arr, rt_dep) = if mask == 1 {
            let sc = r.read_u16()? as usize;
            (r.read_i32_vec(sc)?, r.read_i32_vec(sc)?)
        } else {
            (Vec::new(), Vec::new())
        };
        updates.push(RtUpdateItem {
            pat_idx,
            trip_idx,
            mask,
            rt_arr,
            rt_dep,
        });
    }

    let out = engine.patch_rt(updates);
    let mut w = BinWriter::with_capacity(16 + out.changed_routes.len() * 4);
    w.write_u32(out.patched_count);
    w.write_u32(out.rt_version);
    w.write_u32(out.patch_us);
    w.write_u32(out.changed_routes.len() as u32);
    for r_idx in out.changed_routes {
        w.write_u32(r_idx);
    }
    Ok(w.into_bytes())
}

fn handle_update_bubi(engine: &mut RaptorEngine, payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut r = BinReader::new(payload);
    let count = r.read_u32()? as usize;
    let mut docks = Vec::with_capacity(count);
    for _ in 0..count {
        let lat = r.read_f64()?;
        let lon = r.read_f64()?;
        let bikes = r.read_u16()?;
        let free_docks = r.read_u16()?;
        docks.push(BubiDock {
            lat,
            lon,
            bikes,
            docks: free_docks,
        });
    }
    let ver = engine.update_bubi(docks);
    let mut w = BinWriter::with_capacity(8);
    w.write_u32(engine.bubi_docks.len() as u32);
    w.write_u32(ver);
    Ok(w.into_bytes())
}

fn handle_query(engine: &RaptorEngine, payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut r = BinReader::new(payload);
    let start_lat = r.read_f64()?;
    let start_lon = r.read_f64()?;
    let dest_lat = r.read_f64()?;
    let dest_lon = r.read_f64()?;
    let mode = r.read_u8()?;
    let reference_epoch_sec = r.read_i32()?;
    let walk_speed_kmh = r.read_f32()?;
    let jog_speed_kmh = r.read_f32()?;
    let max_sprint_kmh = r.read_f32()?;
    let bike_speed_kmh = r.read_f32()?;
    let transfer_pace_factor = r.read_f32()?;
    let flags = r.read_u8()?;

    let reg_stop_count = r.read_u32()? as usize;
    let mut reg_lats = Vec::with_capacity(reg_stop_count);
    let mut reg_lons = Vec::with_capacity(reg_stop_count);
    for _ in 0..reg_stop_count {
        reg_lats.push(r.read_f64()?);
        reg_lons.push(r.read_f64()?);
    }

    let reg_trip_count = r.read_u32()? as usize;
    let mut reg_trips = Vec::with_capacity(reg_trip_count);
    for _ in 0..reg_trip_count {
        let route_idx = r.read_u32()?;
        let is_trunk = r.read_u8()? != 0;
        let sc = r.read_u16()? as usize;
        let mut stop_indices = Vec::with_capacity(sc);
        let mut rt_arr = Vec::with_capacity(sc);
        let mut rt_dep = Vec::with_capacity(sc);
        for _ in 0..sc {
            stop_indices.push(r.read_i32()?);
            rt_arr.push(r.read_i32()?);
            rt_dep.push(r.read_i32()?);
        }
        reg_trips.push(RegionalTripInput {
            route_idx,
            is_trunk,
            stop_indices,
            rt_arr,
            rt_dep,
        });
    }

    let req = QueryRequest {
        start_lat,
        start_lon,
        dest_lat,
        dest_lon,
        mode,
        reference_epoch_sec,
        walk_speed_kmh,
        jog_speed_kmh,
        max_sprint_kmh,
        bike_speed_kmh,
        transfer_pace_factor,
        allow_bubi: (flags & 1) != 0,
        allow_run_unlocks: (flags & 2) != 0,
        regional_stop_lats: reg_lats,
        regional_stop_lons: reg_lons,
        regional_trips: reg_trips,
    };

    let out = engine.query(&req);
    let mut w = BinWriter::with_capacity(4096);
    w.write_u32(out.raptor_us);
    w.write_u32(out.waves_run);
    w.write_u32(out.raw_paths_found);
    w.write_u32(out.rt_version);
    w.write_u32(out.touched_routes.len() as u32);
    for r_idx in out.touched_routes {
        w.write_u32(r_idx);
    }
    w.write_u32(out.candidates.len() as u32);

    for cand in out.candidates {
        w.write_i32(cand.start_sec);
        w.write_i32(cand.final_arr_sec);
        w.write_u8(cand.pace_tier);
        w.write_u8(u8::from(cand.used_bubi));
        w.write_u16(cand.steps.len() as u16);

        for step in cand.steps {
            match step {
                ReconstructedStep::AccessWalk {
                    stop_idx,
                    start_sec,
                    end_sec,
                    dist_m,
                    speed_kmh,
                } => {
                    w.write_u8(0);
                    w.write_i32(stop_idx);
                    w.write_i32(start_sec);
                    w.write_i32(end_sec);
                    w.write_i32(dist_m);
                    w.write_f32(speed_kmh);
                }
                ReconstructedStep::AccessBubi {
                    stop_idx,
                    orig_dock_idx,
                    dest_dock_idx,
                    start_sec,
                    bike_start_sec,
                    bike_end_sec,
                    end_sec,
                    bike_dist_m,
                    walk_to_m,
                    walk_from_m,
                } => {
                    w.write_u8(1);
                    w.write_i32(stop_idx);
                    w.write_u32(orig_dock_idx);
                    w.write_u32(dest_dock_idx);
                    w.write_i32(start_sec);
                    w.write_i32(bike_start_sec);
                    w.write_i32(bike_end_sec);
                    w.write_i32(end_sec);
                    w.write_i32(bike_dist_m);
                    w.write_i32(walk_to_m);
                    w.write_i32(walk_from_m);
                }
                ReconstructedStep::BaseTransit {
                    pat_idx,
                    trip_idx,
                    board_pos,
                    alight_pos,
                } => {
                    w.write_u8(2);
                    w.write_u32(pat_idx);
                    w.write_u32(trip_idx);
                    w.write_u16(board_pos);
                    w.write_u16(alight_pos);
                }
                ReconstructedStep::RegionalTransit {
                    reg_trip_idx,
                    board_pos,
                    alight_pos,
                } => {
                    w.write_u8(3);
                    w.write_u32(reg_trip_idx);
                    w.write_u16(board_pos);
                    w.write_u16(alight_pos);
                }
                ReconstructedStep::Transfer {
                    from_stop_idx,
                    to_stop_idx,
                    start_sec,
                    end_sec,
                    dist_m,
                } => {
                    w.write_u8(4);
                    w.write_i32(from_stop_idx);
                    w.write_i32(to_stop_idx);
                    w.write_i32(start_sec);
                    w.write_i32(end_sec);
                    w.write_i32(dist_m);
                }
                ReconstructedStep::EgressWalk {
                    from_stop_idx,
                    start_sec,
                    end_sec,
                    dist_m,
                } => {
                    w.write_u8(5);
                    w.write_i32(from_stop_idx);
                    w.write_i32(start_sec);
                    w.write_i32(end_sec);
                    w.write_i32(dist_m);
                }
                ReconstructedStep::EgressBubi {
                    from_stop_idx,
                    orig_dock_idx,
                    dest_dock_idx,
                    start_sec,
                    bike_start_sec,
                    bike_end_sec,
                    end_sec,
                    bike_dist_m,
                    walk_to_m,
                    walk_from_m,
                } => {
                    w.write_u8(6);
                    w.write_i32(from_stop_idx);
                    w.write_u32(orig_dock_idx);
                    w.write_u32(dest_dock_idx);
                    w.write_i32(start_sec);
                    w.write_i32(bike_start_sec);
                    w.write_i32(bike_end_sec);
                    w.write_i32(end_sec);
                    w.write_i32(bike_dist_m);
                    w.write_i32(walk_to_m);
                    w.write_i32(walk_from_m);
                }
            }
        }
    }

    Ok(w.into_bytes())
}

fn write_step(w: &mut BinWriter, step: ReconstructedStep) {
    match step {
        ReconstructedStep::AccessWalk {
            stop_idx,
            start_sec,
            end_sec,
            dist_m,
            speed_kmh,
        } => {
            w.write_u8(0);
            w.write_i32(stop_idx);
            w.write_i32(start_sec);
            w.write_i32(end_sec);
            w.write_i32(dist_m);
            w.write_f32(speed_kmh);
        }
        ReconstructedStep::AccessBubi {
            stop_idx,
            orig_dock_idx,
            dest_dock_idx,
            start_sec,
            bike_start_sec,
            bike_end_sec,
            end_sec,
            bike_dist_m,
            walk_to_m,
            walk_from_m,
        } => {
            w.write_u8(1);
            w.write_i32(stop_idx);
            w.write_u32(orig_dock_idx);
            w.write_u32(dest_dock_idx);
            w.write_i32(start_sec);
            w.write_i32(bike_start_sec);
            w.write_i32(bike_end_sec);
            w.write_i32(end_sec);
            w.write_i32(bike_dist_m);
            w.write_i32(walk_to_m);
            w.write_i32(walk_from_m);
        }
        ReconstructedStep::BaseTransit {
            pat_idx,
            trip_idx,
            board_pos,
            alight_pos,
        } => {
            w.write_u8(2);
            w.write_u32(pat_idx);
            w.write_u32(trip_idx);
            w.write_u16(board_pos);
            w.write_u16(alight_pos);
        }
        ReconstructedStep::RegionalTransit {
            reg_trip_idx,
            board_pos,
            alight_pos,
        } => {
            w.write_u8(3);
            w.write_u32(reg_trip_idx);
            w.write_u16(board_pos);
            w.write_u16(alight_pos);
        }
        ReconstructedStep::Transfer {
            from_stop_idx,
            to_stop_idx,
            start_sec,
            end_sec,
            dist_m,
        } => {
            w.write_u8(4);
            w.write_i32(from_stop_idx);
            w.write_i32(to_stop_idx);
            w.write_i32(start_sec);
            w.write_i32(end_sec);
            w.write_i32(dist_m);
        }
        ReconstructedStep::EgressWalk {
            from_stop_idx,
            start_sec,
            end_sec,
            dist_m,
        } => {
            w.write_u8(5);
            w.write_i32(from_stop_idx);
            w.write_i32(start_sec);
            w.write_i32(end_sec);
            w.write_i32(dist_m);
        }
        ReconstructedStep::EgressBubi {
            from_stop_idx,
            orig_dock_idx,
            dest_dock_idx,
            start_sec,
            bike_start_sec,
            bike_end_sec,
            end_sec,
            bike_dist_m,
            walk_to_m,
            walk_from_m,
        } => {
            w.write_u8(6);
            w.write_i32(from_stop_idx);
            w.write_u32(orig_dock_idx);
            w.write_u32(dest_dock_idx);
            w.write_i32(start_sec);
            w.write_i32(bike_start_sec);
            w.write_i32(bike_end_sec);
            w.write_i32(end_sec);
            w.write_i32(bike_dist_m);
            w.write_i32(walk_to_m);
            w.write_i32(walk_from_m);
        }
    }
}

fn handle_solve_csp(engine: &RaptorEngine, payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut r = BinReader::new(payload);
    let start_lat = r.read_f64()?;
    let start_lon = r.read_f64()?;
    let dest_lat = r.read_f64()?;
    let dest_lon = r.read_f64()?;
    let now_epoch_sec = r.read_i32()?;
    let horizon_sec = r.read_i32()?;
    let walk_speed_kmh = r.read_f32()?;
    let max_speed_kmh = r.read_f32()?;
    let bike_speed_kmh = r.read_f32()?;
    let transfer_pace_factor = r.read_f32()?;
    let flags = r.read_u8()?;

    let reg_stop_count = r.read_u32()? as usize;
    let mut reg_lats = Vec::with_capacity(reg_stop_count);
    let mut reg_lons = Vec::with_capacity(reg_stop_count);
    for _ in 0..reg_stop_count {
        reg_lats.push(r.read_f64()?);
        reg_lons.push(r.read_f64()?);
    }

    let reg_trip_count = r.read_u32()? as usize;
    let mut reg_trips = Vec::with_capacity(reg_trip_count);
    for _ in 0..reg_trip_count {
        let route_idx = r.read_u32()?;
        let is_trunk = r.read_u8()? != 0;
        let sc = r.read_u16()? as usize;
        let mut stop_indices = Vec::with_capacity(sc);
        let mut rt_arr = Vec::with_capacity(sc);
        let mut rt_dep = Vec::with_capacity(sc);
        for _ in 0..sc {
            stop_indices.push(r.read_i32()?);
            rt_arr.push(r.read_i32()?);
            rt_dep.push(r.read_i32()?);
        }
        reg_trips.push(RegionalTripInput {
            route_idx,
            is_trunk,
            stop_indices,
            rt_arr,
            rt_dep,
        });
    }

    let out = engine.solve_csp(&CspRequest {
        start_lat,
        start_lon,
        dest_lat,
        dest_lon,
        now_epoch_sec,
        horizon_sec,
        walk_speed_kmh,
        max_speed_kmh,
        bike_speed_kmh,
        transfer_pace_factor,
        allow_bubi: (flags & 1) != 0,
        regional_stop_lats: reg_lats,
        regional_stop_lons: reg_lons,
        regional_trips: reg_trips,
    });

    let mut w = BinWriter::with_capacity(4096);
    w.write_u32(out.solve_us);
    w.write_u32(out.departure_events_scanned);
    w.write_u32(out.raw_candidates);
    w.write_u32(out.pruned_dominated);
    w.write_u32(out.rt_version);
    w.write_u8(u8::from(out.invariant_ok));
    w.write_u32(out.touched_routes.len() as u32);
    for r_idx in out.touched_routes {
        w.write_u32(r_idx);
    }
    w.write_u32(out.solutions.len() as u32);
    for sol in out.solutions {
        w.write_i32(sol.leave_sec);
        w.write_i32(sol.arrival_sec);
        w.write_i32(sol.duration_sec);
        w.write_f32(sol.peak_walk_speed_kmh);
        w.write_u8(u8::from(sol.uses_bubi));
        w.write_u8(sol.transfers);
        w.write_i32(sol.savings_vs_normal_sec);
        w.write_u16(sol.steps.len() as u16);
        for step in sol.steps {
            write_step(&mut w, step);
        }
    }
    Ok(w.into_bytes())
}

fn handle_ping(engine: &RaptorEngine) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(20);
    w.write_u32(engine.stop_lats.len() as u32);
    w.write_u32(engine.patterns.len() as u32);
    w.write_u32(engine.total_trips);
    w.write_u32(engine.rt_version);
    w.write_u32(engine.bubi_docks.len() as u32);
    w.into_bytes()
}

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::with_capacity(256 * 1024, stdin.lock());
    let mut writer = BufWriter::with_capacity(256 * 1024, stdout.lock());
    let mut engine = RaptorEngine::new();

    while let Some((op, payload)) = read_frame(&mut reader)? {
        let result = match op {
            OP_LOAD_BASE => handle_load_base(&mut engine, &payload),
            OP_PATCH_RT => handle_patch_rt(&mut engine, &payload),
            OP_UPDATE_BUBI => handle_update_bubi(&mut engine, &payload),
            OP_QUERY => handle_query(&engine, &payload),
            OP_PING => Ok(handle_ping(&engine)),
            OP_SOLVE_CSP => handle_solve_csp(&engine, &payload),
            _ => Err("unknown opcode"),
        };

        match result {
            Ok(bytes) => write_frame(&mut writer, 0, &bytes)?,
            Err(msg) => {
                let mut w = BinWriter::with_capacity(msg.len());
                w.write_bytes(msg.as_bytes());
                write_frame(&mut writer, 1, &w.into_bytes())?;
            }
        }
    }

    Ok(())
}
