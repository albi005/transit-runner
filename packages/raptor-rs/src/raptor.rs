#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::time::Instant;

const EARTH_RADIUS_M: f64 = 6_371_000.0;
const TO_RAD: f64 = std::f64::consts::PI / 180.0;
const CELL_LAT: f64 = 0.0045;
const CELL_LON: f64 = 0.0065;
const BOARD_PAD_SEC: i32 = 20;

#[inline]
pub fn haversine_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let d_lat = (lat2 - lat1) * TO_RAD;
    let d_lon = (lon2 - lon1) * TO_RAD;
    let s1 = (d_lat * 0.5).sin();
    let s2 = (d_lon * 0.5).sin();
    let a = s1 * s1 + (lat1 * TO_RAD).cos() * (lat2 * TO_RAD).cos() * s2 * s2;
    EARTH_RADIUS_M * 2.0 * a.sqrt().atan2((1.0 - a).max(0.0).sqrt())
}

#[inline]
pub fn is_in_budapest(lat: f64, lon: f64) -> bool {
    (47.34..=47.62).contains(&lat) && (18.92..=19.34).contains(&lon)
}

#[inline]
fn cell_key(lat: f64, lon: f64) -> i64 {
    let cx = (lat / CELL_LAT).floor() as i64;
    let cy = (lon / CELL_LON).floor() as i64;
    cx * 100_000 + cy
}

pub struct SpatialGrid {
    pub(crate) cells: HashMap<i64, Vec<u32>>,
}

impl SpatialGrid {
    pub fn empty() -> Self {
        Self {
            cells: HashMap::new(),
        }
    }

    pub fn build(lats: &[f64], lons: &[f64]) -> Self {
        let mut cells: HashMap<i64, Vec<u32>> = HashMap::with_capacity(lats.len() / 4 + 16);
        for i in 0..lats.len() {
            let key = cell_key(lats[i], lons[i]);
            cells.entry(key).or_default().push(i as u32);
        }
        Self { cells }
    }

    pub fn find_within(
        &self,
        lats: &[f64],
        lons: &[f64],
        lat: f64,
        lon: f64,
        max_m: f64,
        out: &mut Vec<(usize, f64)>,
    ) {
        let r_lat = (max_m / 480.0).ceil() as i64 + 1;
        let r_lon = (max_m / 470.0).ceil() as i64 + 1;
        let cx0 = (lat / CELL_LAT).floor() as i64;
        let cy0 = (lon / CELL_LON).floor() as i64;

        for dx in -r_lat..=r_lat {
            for dy in -r_lon..=r_lon {
                if let Some(bucket) = self.cells.get(&((cx0 + dx) * 100_000 + (cy0 + dy))) {
                    for &idx_u32 in bucket {
                        let idx = idx_u32 as usize;
                        let d = haversine_m(lat, lon, lats[idx], lons[idx]);
                        if d <= max_m {
                            out.push((idx, d));
                        }
                    }
                }
            }
        }
    }
}

pub struct BasePattern {
    pub route_idx: u32,
    pub stop_count: usize,
    pub trip_count: usize,
    pub stop_indices: Vec<i32>,
    pub sched_arr: Vec<i32>,
    pub sched_dep: Vec<i32>,
    pub rt_arr: Vec<i32>,
    pub rt_dep: Vec<i32>,
    pub trip_rt_mask: Vec<u8>,
}

pub struct BubiDock {
    pub lat: f64,
    pub lon: f64,
    pub bikes: u16,
    pub docks: u16,
}

pub struct RegionalTripInput {
    pub route_idx: u32,
    pub is_trunk: bool,
    pub stop_indices: Vec<i32>,
    pub rt_arr: Vec<i32>,
    pub rt_dep: Vec<i32>,
}

pub struct QueryRequest {
    pub start_lat: f64,
    pub start_lon: f64,
    pub dest_lat: f64,
    pub dest_lon: f64,
    pub mode: u8, // 0=live, 1=depart, 2=arrive
    pub reference_epoch_sec: i32,
    pub walk_speed_kmh: f32,
    pub jog_speed_kmh: f32,
    pub max_sprint_kmh: f32,
    pub bike_speed_kmh: f32,
    pub transfer_pace_factor: f32,
    pub allow_bubi: bool,
    pub allow_run_unlocks: bool,
    pub regional_stop_lats: Vec<f64>,
    pub regional_stop_lons: Vec<f64>,
    pub regional_trips: Vec<RegionalTripInput>,
}

#[derive(Clone)]
pub enum ReconstructedStep {
    AccessWalk {
        stop_idx: i32,
        start_sec: i32,
        end_sec: i32,
        dist_m: i32,
        speed_kmh: f32,
    },
    AccessBubi {
        stop_idx: i32,
        orig_dock_idx: u32,
        dest_dock_idx: u32,
        start_sec: i32,
        bike_start_sec: i32,
        bike_end_sec: i32,
        end_sec: i32,
        bike_dist_m: i32,
        walk_to_m: i32,
        walk_from_m: i32,
    },
    BaseTransit {
        pat_idx: u32,
        trip_idx: u32,
        board_pos: u16,
        alight_pos: u16,
    },
    RegionalTransit {
        reg_trip_idx: u32,
        board_pos: u16,
        alight_pos: u16,
    },
    Transfer {
        from_stop_idx: i32,
        to_stop_idx: i32,
        start_sec: i32,
        end_sec: i32,
        dist_m: i32,
    },
    EgressWalk {
        from_stop_idx: i32,
        start_sec: i32,
        end_sec: i32,
        dist_m: i32,
    },
    EgressBubi {
        from_stop_idx: i32,
        orig_dock_idx: u32,
        dest_dock_idx: u32,
        start_sec: i32,
        bike_start_sec: i32,
        bike_end_sec: i32,
        end_sec: i32,
        bike_dist_m: i32,
        walk_to_m: i32,
        walk_from_m: i32,
    },
}

pub struct CandidateOutput {
    pub start_sec: i32,
    pub final_arr_sec: i32,
    pub pace_tier: u8,
    pub used_bubi: bool,
    pub steps: Vec<ReconstructedStep>,
}

pub struct QueryOutput {
    pub raptor_us: u32,
    pub waves_run: u32,
    pub raw_paths_found: u32,
    pub rt_version: u32,
    pub touched_routes: Vec<u32>,
    pub candidates: Vec<CandidateOutput>,
}

pub struct RtUpdateItem {
    pub pat_idx: u32,
    pub trip_idx: u32,
    pub mask: u8,
    pub rt_arr: Vec<i32>,
    pub rt_dep: Vec<i32>,
}

pub struct RtPatchOutput {
    pub patched_count: u32,
    pub rt_version: u32,
    pub patch_us: u32,
    pub changed_routes: Vec<u32>,
}

pub struct RaptorEngine {
    pub stop_lats: Vec<f64>,
    pub stop_lons: Vec<f64>,
    pub patterns: Vec<BasePattern>,
    pub stop_pattern_offset: Vec<i32>,
    pub stop_pattern_id: Vec<u32>,
    pub stop_pattern_pos: Vec<u16>,
    pub footpath_offset: Vec<i32>,
    pub footpath_to: Vec<i32>,
    pub footpath_dist_m: Vec<i16>,
    pub footpath_base_sec: Vec<i16>,
    pub bp_hubs: Vec<(f64, f64)>,
    pub grid: SpatialGrid,

    pub bubi_docks: Vec<BubiDock>,
    pub bubi_lats: Vec<f64>,
    pub bubi_lons: Vec<f64>,
    pub bubi_grid: SpatialGrid,
    pub bubi_version: u32,

    dirty_rt_trips: Vec<(u32, u32)>,
    pub rt_version: u32,
    pub total_trips: u32,
}

impl RaptorEngine {
    pub fn new() -> Self {
        Self {
            stop_lats: Vec::new(),
            stop_lons: Vec::new(),
            patterns: Vec::new(),
            stop_pattern_offset: vec![0],
            stop_pattern_id: Vec::new(),
            stop_pattern_pos: Vec::new(),
            footpath_offset: vec![0],
            footpath_to: Vec::new(),
            footpath_dist_m: Vec::new(),
            footpath_base_sec: Vec::new(),
            bp_hubs: Vec::new(),
            grid: SpatialGrid::empty(),
            bubi_docks: Vec::new(),
            bubi_lats: Vec::new(),
            bubi_lons: Vec::new(),
            bubi_grid: SpatialGrid::empty(),
            bubi_version: 0,
            dirty_rt_trips: Vec::new(),
            rt_version: 0,
            total_trips: 0,
        }
    }

    pub fn load_base(
        &mut self,
        stop_lats: Vec<f64>,
        stop_lons: Vec<f64>,
        patterns: Vec<BasePattern>,
        footpath_offset: Vec<i32>,
        footpath_to: Vec<i32>,
        footpath_dist_m: Vec<i16>,
        footpath_base_sec: Vec<i16>,
        bp_hubs: Vec<(f64, f64)>,
    ) -> u32 {
        let t0 = Instant::now();
        let stop_count = stop_lats.len();
        let mut buckets: Vec<Vec<(u32, u16)>> = vec![Vec::new(); stop_count];
        let mut total_trips: u32 = 0;

        for (p_idx, pat) in patterns.iter().enumerate() {
            total_trips = total_trips.saturating_add(pat.trip_count as u32);
            for (pos, &s_idx) in pat.stop_indices.iter().enumerate() {
                if s_idx >= 0 && (s_idx as usize) < stop_count {
                    buckets[s_idx as usize].push((p_idx as u32, pos as u16));
                }
            }
        }

        let mut sp_off = Vec::with_capacity(stop_count + 1);
        let mut total_sp: usize = 0;
        for b in &buckets {
            sp_off.push(total_sp as i32);
            total_sp += b.len();
        }
        sp_off.push(total_sp as i32);

        let mut sp_id = Vec::with_capacity(total_sp);
        let mut sp_pos = Vec::with_capacity(total_sp);
        for b in buckets {
            for (pid, pos) in b {
                sp_id.push(pid);
                sp_pos.push(pos);
            }
        }

        self.grid = SpatialGrid::build(&stop_lats, &stop_lons);
        self.stop_lats = stop_lats;
        self.stop_lons = stop_lons;
        self.patterns = patterns;
        self.stop_pattern_offset = sp_off;
        self.stop_pattern_id = sp_id;
        self.stop_pattern_pos = sp_pos;
        self.footpath_offset = footpath_offset;
        self.footpath_to = footpath_to;
        self.footpath_dist_m = footpath_dist_m;
        self.footpath_base_sec = footpath_base_sec;
        self.bp_hubs = bp_hubs;
        self.dirty_rt_trips.clear();
        self.rt_version = self.rt_version.wrapping_add(1);
        self.total_trips = total_trips;

        t0.elapsed().as_micros() as u32
    }

    pub fn update_bubi(&mut self, docks: Vec<BubiDock>) -> u32 {
        self.bubi_lats = docks.iter().map(|d| d.lat).collect();
        self.bubi_lons = docks.iter().map(|d| d.lon).collect();
        self.bubi_grid = SpatialGrid::build(&self.bubi_lats, &self.bubi_lons);
        self.bubi_docks = docks;
        self.bubi_version = self.bubi_version.wrapping_add(1);
        self.bubi_version
    }

    /// Applies delta GTFS-RT updates in-place and returns the exact set of `route_idx`
    /// whose live timetable shifted by >= 15 seconds (or changed cancellation status),
    /// enabling selective cache invalidation on the server!
    pub fn patch_rt(&mut self, updates: Vec<RtUpdateItem>) -> RtPatchOutput {
        let t0 = Instant::now();
        let mut changed_routes: HashSet<u32> = HashSet::new();

        // Snapshot previous RT departure at stop 0 / mid-stop for previously dirty trips to detect deltas
        let mut prev_state: HashMap<(u32, u32), (u8, i32, i32)> =
            HashMap::with_capacity(self.dirty_rt_trips.len());
        for &(p_idx, t_idx) in &self.dirty_rt_trips {
            if let Some(pat) = self.patterns.get_mut(p_idx as usize) {
                let t = t_idx as usize;
                if t < pat.trip_count {
                    let s = pat.stop_count;
                    let off = t * s;
                    let mid = s / 2;
                    prev_state.insert(
                        (p_idx, t_idx),
                        (pat.trip_rt_mask[t], pat.rt_dep[off], pat.rt_dep[off + mid]),
                    );
                    pat.trip_rt_mask[t] = 0;
                    pat.rt_arr[off..off + s].copy_from_slice(&pat.sched_arr[off..off + s]);
                    pat.rt_dep[off..off + s].copy_from_slice(&pat.sched_dep[off..off + s]);
                }
            }
        }
        self.dirty_rt_trips.clear();

        let mut patched_count: u32 = 0;
        let mut visited_new: HashSet<(u32, u32)> = HashSet::with_capacity(updates.len());

        for upd in updates {
            let p_idx = upd.pat_idx as usize;
            let t = upd.trip_idx as usize;
            let Some(pat) = self.patterns.get_mut(p_idx) else {
                continue;
            };
            if t >= pat.trip_count {
                continue;
            }
            let s = pat.stop_count;
            let off = t * s;
            let mid = s / 2;
            let prev = prev_state
                .get(&(upd.pat_idx, upd.trip_idx))
                .copied()
                .unwrap_or((0, pat.sched_dep[off], pat.sched_dep[off + mid]));

            if upd.mask == 2 {
                pat.trip_rt_mask[t] = 2;
                if prev.0 != 2 {
                    changed_routes.insert(pat.route_idx);
                }
            } else if upd.mask == 1 && upd.rt_arr.len() == s && upd.rt_dep.len() == s {
                pat.trip_rt_mask[t] = 1;
                pat.rt_arr[off..off + s].copy_from_slice(&upd.rt_arr);
                pat.rt_dep[off..off + s].copy_from_slice(&upd.rt_dep);
                let d0 = (upd.rt_dep[0] - prev.1).abs();
                let dm = (upd.rt_dep[mid] - prev.2).abs();
                if prev.0 != 1 || d0 >= 15 || dm >= 15 {
                    changed_routes.insert(pat.route_idx);
                }
            } else {
                continue;
            }

            self.dirty_rt_trips.push((upd.pat_idx, upd.trip_idx));
            visited_new.insert((upd.pat_idx, upd.trip_idx));
            patched_count += 1;
        }

        // Any trip that was previously delayed/canceled and dropped out of RT feed also counts as changed
        for ((p_idx, t_idx), prev) in prev_state {
            if !visited_new.contains(&(p_idx, t_idx)) {
                if let Some(pat) = self.patterns.get(p_idx as usize) {
                    let s = pat.stop_count;
                    let off = (t_idx as usize) * s;
                    let mid = s / 2;
                    if prev.0 == 2
                        || (pat.sched_dep[off] - prev.1).abs() >= 15
                        || (pat.sched_dep[off + mid] - prev.2).abs() >= 15
                    {
                        changed_routes.insert(pat.route_idx);
                    }
                }
            }
        }

        if !changed_routes.is_empty() {
            self.rt_version = self.rt_version.wrapping_add(1);
        }

        RtPatchOutput {
            patched_count,
            rt_version: self.rt_version,
            patch_us: t0.elapsed().as_micros() as u32,
            changed_routes: changed_routes.into_iter().collect(),
        }
    }

    pub(crate) fn find_nearest_bubi(
        &self,
        lat: f64,
        lon: f64,
        max_m: f64,
        require_bikes: bool,
        require_docks: bool,
    ) -> Option<(u32, i32)> {
        if self.bubi_docks.is_empty() {
            return None;
        }
        let cx0 = (lat / CELL_LAT).floor() as i64;
        let cy0 = (lon / CELL_LON).floor() as i64;
        let mut best_idx: Option<u32> = None;
        let mut best_dist = max_m + 1.0;

        for dx in -1..=1 {
            for dy in -1..=1 {
                if let Some(bucket) = self.bubi_grid.cells.get(&((cx0 + dx) * 100_000 + (cy0 + dy)))
                {
                    for &idx_u32 in bucket {
                        let d = &self.bubi_docks[idx_u32 as usize];
                        if require_bikes && d.bikes == 0 {
                            continue;
                        }
                        if require_docks && d.docks == 0 {
                            continue;
                        }
                        let dist = haversine_m(lat, lon, d.lat, d.lon);
                        if dist < best_dist {
                            best_dist = dist;
                            best_idx = Some(idx_u32);
                        }
                    }
                }
            }
        }
        best_idx.map(|i| (i, ((best_dist * 1.24).round() as i32).max(20)))
    }

    pub fn query(&self, req: &QueryRequest) -> QueryOutput {
        let t0 = Instant::now();
        let base_stop_count = self.stop_lats.len();
        let reg_stop_count = req.regional_stop_lats.len();
        let total_stops = base_stop_count + reg_stop_count;
        if total_stops == 0 {
            return QueryOutput {
                raptor_us: t0.elapsed().as_micros() as u32,
                waves_run: 0,
                raw_paths_found: 0,
                rt_version: self.rt_version,
                touched_routes: Vec::new(),
                candidates: Vec::new(),
            };
        }

        let is_live = req.mode == 0;
        let is_arrive = req.mode == 2;
        let walk_mps = (req.walk_speed_kmh as f64 / 3.6).max(0.85);
        let jog_mps = (req.jog_speed_kmh as f64 / 3.6).max(walk_mps + 0.7);
        let sprint_mps = (req.max_sprint_kmh as f64 / 3.6).max(jog_mps + 0.8);
        let bike_mps = (req.bike_speed_kmh as f64 / 3.6).max(3.0);

        let get_stop_lat_lon = |idx: usize| -> (f64, f64) {
            if idx < base_stop_count {
                (self.stop_lats[idx], self.stop_lons[idx])
            } else {
                let r = idx - base_stop_count;
                (req.regional_stop_lats[r], req.regional_stop_lons[r])
            }
        };

        // Compile lightweight regional overlay patterns & bridge footpaths
        let base_pat_count = self.patterns.len();
        let mut reg_stop_patterns: HashMap<usize, Vec<(usize, u16)>> = HashMap::new();
        for (rt_idx, rt) in req.regional_trips.iter().enumerate() {
            let pat_id = base_pat_count + rt_idx;
            for (pos, &s_idx) in rt.stop_indices.iter().enumerate() {
                if s_idx >= 0 && (s_idx as usize) < total_stops {
                    reg_stop_patterns
                        .entry(s_idx as usize)
                        .or_default()
                        .push((pat_id, pos as u16));
                }
            }
        }

        let mut extra_fps: HashMap<usize, Vec<(usize, i32, i32)>> = HashMap::new();
        if reg_stop_count > 0 {
            let mut near_tmp: Vec<(usize, f64)> = Vec::new();
            // Regional <-> BKK bridges
            for r in 0..reg_stop_count {
                let r_idx = base_stop_count + r;
                let r_lat = req.regional_stop_lats[r];
                let r_lon = req.regional_stop_lons[r];
                near_tmp.clear();
                self.grid
                    .find_within(&self.stop_lats, &self.stop_lons, r_lat, r_lon, 480.0, &mut near_tmp);
                near_tmp.sort_by(|a, b| a.1.total_cmp(&b.1));
                for &(b_idx, d) in near_tmp.iter().take(16) {
                    let dist_m = ((d * 1.24).round() as i32).max(30);
                    let sec = ((dist_m as f64 / 1.25).round() as i32 + 30).max(60);
                    extra_fps.entry(r_idx).or_default().push((b_idx, dist_m, sec));
                    extra_fps.entry(b_idx).or_default().push((r_idx, dist_m, sec));
                }
            }
            // Regional <-> Regional bridges
            let reg_grid = SpatialGrid::build(&req.regional_stop_lats, &req.regional_stop_lons);
            for r in 0..reg_stop_count {
                let r_idx = base_stop_count + r;
                let r_lat = req.regional_stop_lats[r];
                let r_lon = req.regional_stop_lons[r];
                near_tmp.clear();
                reg_grid.find_within(
                    &req.regional_stop_lats,
                    &req.regional_stop_lons,
                    r_lat,
                    r_lon,
                    480.0,
                    &mut near_tmp,
                );
                for &(other_r, d) in &near_tmp {
                    if other_r <= r {
                        continue;
                    }
                    let o_idx = base_stop_count + other_r;
                    let dist_m = ((d * 1.24).round() as i32).max(25);
                    let sec = ((dist_m as f64 / 1.25).round() as i32 + 25).max(55);
                    extra_fps.entry(r_idx).or_default().push((o_idx, dist_m, sec));
                    extra_fps.entry(o_idx).or_default().push((r_idx, dist_m, sec));
                }
            }
        }

        let find_unified_near = |lat: f64, lon: f64, max_m: f64, limit: usize| -> Vec<(usize, f64)> {
            let mut hits = Vec::with_capacity(64);
            self.grid
                .find_within(&self.stop_lats, &self.stop_lons, lat, lon, max_m, &mut hits);
            for r in 0..reg_stop_count {
                let d = haversine_m(lat, lon, req.regional_stop_lats[r], req.regional_stop_lons[r]);
                if d <= max_m {
                    hits.push((base_stop_count + r, d));
                }
            }
            hits.sort_by(|a, b| a.1.total_cmp(&b.1));
            hits.truncate(limit);
            hits
        };

        let orig_in_bp = is_in_budapest(req.start_lat, req.start_lon);
        let dest_in_bp = is_in_budapest(req.dest_lat, req.dest_lon);
        let near_orig = find_unified_near(
            req.start_lat,
            req.start_lon,
            if orig_in_bp { 1050.0 } else { 2400.0 },
            48,
        );
        let near_dest = find_unified_near(
            req.dest_lat,
            req.dest_lon,
            if dest_in_bp { 1150.0 } else { 2500.0 },
            56,
        );
        let mut dest_walk_map: HashMap<usize, i32> = HashMap::with_capacity(near_dest.len());
        for (s_idx, d) in near_dest {
            dest_walk_map.insert(s_idx, ((d * 1.24).round() as i32).max(20));
        }

        // Precompute Bubi origin & dest docks and hub Bubi accesses once across all waves
        let orig_bubi = if req.allow_bubi && orig_in_bp {
            self.find_nearest_bubi(req.start_lat, req.start_lon, 500.0, is_live, false)
        } else {
            None
        };
        let dest_bubi = if req.allow_bubi && dest_in_bp {
            self.find_nearest_bubi(req.dest_lat, req.dest_lon, 500.0, false, is_live)
        } else {
            None
        };

        // Precompute Bubi hub accesses (orig_bubi -> Budapest rail/metro hubs -> stops near hub)
        struct HubBubiSeed {
            stop_idx: usize,
            orig_dock_idx: u32,
            dest_dock_idx: u32,
            walk_to_m: i32,
            bike_dist_m: i32,
            walk_from_m: i32,
            walk_to_sec: i32,
            bike_sec: i32,
            walk_from_sec: i32,
        }
        let mut hub_bubi_seeds: Vec<HubBubiSeed> = Vec::new();
        if let Some((o_dock_idx, w_to_m)) = orig_bubi {
            let o_dock = &self.bubi_docks[o_dock_idx as usize];
            let w_to_sec = (w_to_m as f64 / walk_mps).round() as i32;
            for &(h_lat, h_lon) in &self.bp_hubs {
                let straight = haversine_m(o_dock.lat, o_dock.lon, h_lat, h_lon);
                if !(450.0..=6800.0).contains(&straight) {
                    continue;
                }
                let Some((h_dock_idx, _)) = self.find_nearest_bubi(h_lat, h_lon, 420.0, false, is_live)
                else {
                    continue;
                };
                if h_dock_idx == o_dock_idx {
                    continue;
                }
                let h_dock = &self.bubi_docks[h_dock_idx as usize];
                let bike_dist_m = (haversine_m(o_dock.lat, o_dock.lon, h_dock.lat, h_dock.lon) * 1.24).round() as i32;
                let bike_sec = (bike_dist_m as f64 / bike_mps).round() as i32 + 50;
                let hub_stops = find_unified_near(h_dock.lat, h_dock.lon, 450.0, 14);
                for (hs_idx, hs_d) in hub_stops {
                    let w_from_m = ((hs_d * 1.24).round() as i32).max(40);
                    let w_from_sec = (w_from_m as f64 / walk_mps).round() as i32 + 25;
                    hub_bubi_seeds.push(HubBubiSeed {
                        stop_idx: hs_idx,
                        orig_dock_idx: o_dock_idx,
                        dest_dock_idx: h_dock_idx,
                        walk_to_m: w_to_m,
                        bike_dist_m,
                        walk_from_m: w_from_m,
                        walk_to_sec: w_to_sec,
                        bike_sec,
                        walk_from_sec: w_from_sec,
                    });
                }
            }
        }

        // Memoized nearest Bubi dock per stop for transit->Bubi egress
        let mut stop_bubi_memo: HashMap<usize, Option<(u32, i32)>> = HashMap::new();

        // Departure waves
        let straight_km = haversine_m(req.start_lat, req.start_lon, req.dest_lat, req.dest_lon) / 1000.0;
        let max_travel_sec = (((straight_km / 18.0) * 3600.0).round() as i32 + 3600).clamp(4200, 14_400);

        let waves: Vec<(i32, bool, i32)> = if is_arrive {
            let earliest_dep = req.reference_epoch_sec - max_travel_sec;
            let span = ((max_travel_sec as f64 * 0.75).round() as i32).clamp(2400, 7200);
            let h = req.reference_epoch_sec + 90;
            vec![
                (earliest_dep, false, h),
                (earliest_dep + (span * 3) / 10, false, h),
                (earliest_dep + (span * 58) / 100, false, h),
                (earliest_dep + (span * 8) / 10, false, h),
            ]
        } else {
            vec![
                (
                    req.reference_epoch_sec,
                    is_live && req.allow_run_unlocks,
                    req.reference_epoch_sec + max_travel_sec,
                ),
                (
                    req.reference_epoch_sec + 480,
                    false,
                    req.reference_epoch_sec + max_travel_sec + 1200,
                ),
                (
                    req.reference_epoch_sec + 1080,
                    false,
                    req.reference_epoch_sec + max_travel_sec + 2400,
                ),
            ]
        };

        // Compact Label Arena (indexed by u32 — zero Box/Rc allocations, 100% cache-local!)
        #[derive(Clone, Copy)]
        enum LabelKind {
            AccessWalk {
                start_sec: i32,
                walk_m: i32,
                speed_kmh: f32,
            },
            AccessBubi {
                start_sec: i32,
                orig_dock_idx: u32,
                dest_dock_idx: u32,
                bike_dist_m: i32,
                bike_start_sec: i32,
                bike_end_sec: i32,
                walk_to_m: i32,
                walk_from_m: i32,
            },
            BaseTransit {
                prev: u32,
                pat_idx: u32,
                trip_idx: u32,
                board_pos: u16,
                alight_pos: u16,
                board_time_sec: i32,
                route_idx: u32,
            },
            RegTransit {
                prev: u32,
                reg_trip_idx: u32,
                board_pos: u16,
                alight_pos: u16,
                board_time_sec: i32,
                route_idx: u32,
            },
            Transfer {
                prev: u32,
                from_stop_idx: usize,
                start_sec: i32,
                dist_m: i32,
            },
        }

        #[derive(Clone, Copy)]
        struct LabelNode {
            stop_idx: usize,
            arr_sec: i32,
            pace_tier: u8,
            used_bubi: bool,
            kind: LabelKind,
        }

        struct DestHit {
            final_arr_sec: i32,
            start_sec: i32,
            rounds: u8,
            pace_tier: u8,
            used_bubi: bool,
            label_id: u32,
            egress_walk_m: i32,
            egress_bubi: Option<(u32, u32, i32, i32, i32, i32, i32)>, // (oDock, dDock, bikeDist, bikeStart, bikeEnd, wTo, wFrom)
        }

        let has_route = |arena: &[LabelNode], mut lid: u32, route_idx: u32| -> bool {
            loop {
                let n = &arena[lid as usize];
                match n.kind {
                    LabelKind::BaseTransit { prev, route_idx: r, .. }
                    | LabelKind::RegTransit { prev, route_idx: r, .. } => {
                        if r == route_idx {
                            return true;
                        }
                        lid = prev;
                    }
                    LabelKind::Transfer { prev, .. } => lid = prev,
                    _ => return false,
                }
            }
        };

        let get_start_sec = |arena: &[LabelNode], mut lid: u32| -> i32 {
            loop {
                let n = &arena[lid as usize];
                match n.kind {
                    LabelKind::AccessWalk { start_sec, .. }
                    | LabelKind::AccessBubi { start_sec, .. } => return start_sec,
                    LabelKind::BaseTransit { prev, .. }
                    | LabelKind::RegTransit { prev, .. }
                    | LabelKind::Transfer { prev, .. } => lid = prev,
                }
            }
        };

        let insert_pareto = |arena: &mut Vec<LabelNode>, bag: &mut Vec<u32>, node: LabelNode| -> Option<u32> {
            for &id in bag.iter() {
                let ex = &arena[id as usize];
                if ex.used_bubi == node.used_bubi
                    && ex.pace_tier <= node.pace_tier
                    && ex.arr_sec <= node.arr_sec
                {
                    return None;
                }
            }
            bag.retain(|&id| {
                let ex = &arena[id as usize];
                !(ex.used_bubi == node.used_bubi
                    && node.pace_tier <= ex.pace_tier
                    && node.arr_sec <= ex.arr_sec)
            });
            let new_id = arena.len() as u32;
            arena.push(node);
            bag.push(new_id);
            if bag.len() > 4 {
                bag.sort_by_key(|&id| arena[id as usize].arr_sec);
                bag.truncate(4);
            }
            Some(new_id)
        };

        // Shared reusable scratch across waves
        let mut arena: Vec<LabelNode> = Vec::with_capacity(16_384);
        let mut best_arr_at_stop: Vec<i32> = vec![i32::MAX; total_stops];
        let mut all_hits: Vec<DestHit> = Vec::with_capacity(256);

        let mut pat_queue_stamp: Vec<u32> = vec![0; base_pat_count + req.regional_trips.len()];
        let mut pat_queue_pos: Vec<u16> = vec![0; base_pat_count + req.regional_trips.len()];
        let mut pat_queue_list: Vec<usize> = Vec::with_capacity(1024);
        let mut cur_stamp: u32 = 0;

        let mut marked_stamp: Vec<u32> = vec![0; total_stops];
        let mut marked_list: Vec<usize> = Vec::with_capacity(2048);
        let mut next_marked_list: Vec<usize> = Vec::with_capacity(2048);

        for &(depart_sec, allow_run, horizon_sec) in &waves {
            best_arr_at_stop.fill(i32::MAX);
            let mut prev_bags: HashMap<usize, Vec<u32>> = HashMap::with_capacity(256);
            marked_list.clear();
            cur_stamp = cur_stamp.wrapping_add(1);
            let mut best_dest_walk_arr = horizon_sec;

            // Seed Round 0: Walk + optional Jog/Sprint
            for &(s_idx, d) in &near_orig {
                let walk_m = ((d * 1.24).round() as i32).max(20);
                let walk_sec = (walk_m as f64 / walk_mps).round() as i32 + BOARD_PAD_SEC;
                let mut seed = |arr_sec: i32, pace_tier: u8, speed_kmh: f32| {
                    let bag = prev_bags.entry(s_idx).or_default();
                    let node = LabelNode {
                        stop_idx: s_idx,
                        arr_sec,
                        pace_tier,
                        used_bubi: false,
                        kind: LabelKind::AccessWalk {
                            start_sec: depart_sec,
                            walk_m,
                            speed_kmh,
                        },
                    };
                    if insert_pareto(&mut arena, bag, node).is_some() {
                        if marked_stamp[s_idx] != cur_stamp {
                            marked_stamp[s_idx] = cur_stamp;
                            marked_list.push(s_idx);
                        }
                        if arr_sec < best_arr_at_stop[s_idx] {
                            best_arr_at_stop[s_idx] = arr_sec;
                        }
                    }
                };

                seed(depart_sec + walk_sec, 0, req.walk_speed_kmh);
                if allow_run && (80..=950).contains(&walk_m) {
                    let jog_sec = (walk_m as f64 / jog_mps).round() as i32 + BOARD_PAD_SEC;
                    if jog_sec < walk_sec - 25 {
                        seed(depart_sec + jog_sec, 1, req.jog_speed_kmh);
                    }
                    if walk_m <= 600 {
                        let sprint_sec = (walk_m as f64 / sprint_mps).round() as i32 + BOARD_PAD_SEC;
                        if sprint_sec < jog_sec - 20 {
                            seed(depart_sec + sprint_sec, 2, req.max_sprint_kmh);
                        }
                    }
                }
            }

            // Seed Round 0: First-class MOL Bubi into Budapest rail/metro hubs
            for hb in &hub_bubi_seeds {
                let bike_start = depart_sec + hb.walk_to_sec;
                let bike_end = bike_start + hb.bike_sec;
                let arr_sec = bike_end + hb.walk_from_sec;
                let bag = prev_bags.entry(hb.stop_idx).or_default();
                let node = LabelNode {
                    stop_idx: hb.stop_idx,
                    arr_sec,
                    pace_tier: 0,
                    used_bubi: true,
                    kind: LabelKind::AccessBubi {
                        start_sec: depart_sec,
                        orig_dock_idx: hb.orig_dock_idx,
                        dest_dock_idx: hb.dest_dock_idx,
                        bike_dist_m: hb.bike_dist_m,
                        bike_start_sec: bike_start,
                        bike_end_sec: bike_end,
                        walk_to_m: hb.walk_to_m,
                        walk_from_m: hb.walk_from_m,
                    },
                };
                if insert_pareto(&mut arena, bag, node).is_some() {
                    if marked_stamp[hb.stop_idx] != cur_stamp {
                        marked_stamp[hb.stop_idx] = cur_stamp;
                        marked_list.push(hb.stop_idx);
                    }
                }
            }

            // Main RAPTOR Rounds 1..=3
            for round in 1u8..=3 {
                if marked_list.is_empty() {
                    break;
                }
                let mut cur_bags: HashMap<usize, Vec<u32>> = HashMap::with_capacity(marked_list.len() * 2);
                cur_stamp = cur_stamp.wrapping_add(1);
                let pat_stamp = cur_stamp;
                pat_queue_list.clear();

                for &s_idx in &marked_list {
                    if s_idx < base_stop_count {
                        let s0 = self.stop_pattern_offset[s_idx] as usize;
                        let s1 = self.stop_pattern_offset[s_idx + 1] as usize;
                        for k in s0..s1 {
                            let pid = self.stop_pattern_id[k] as usize;
                            let pos = self.stop_pattern_pos[k];
                            if pat_queue_stamp[pid] != pat_stamp {
                                pat_queue_stamp[pid] = pat_stamp;
                                pat_queue_pos[pid] = pos;
                                pat_queue_list.push(pid);
                            } else if pos < pat_queue_pos[pid] {
                                pat_queue_pos[pid] = pos;
                            }
                        }
                    }
                    if let Some(extra) = reg_stop_patterns.get(&s_idx) {
                        for &(pid, pos) in extra {
                            if pat_queue_stamp[pid] != pat_stamp {
                                pat_queue_stamp[pid] = pat_stamp;
                                pat_queue_pos[pid] = pos;
                                pat_queue_list.push(pid);
                            } else if pos < pat_queue_pos[pid] {
                                pat_queue_pos[pid] = pos;
                            }
                        }
                    }
                }

                cur_stamp = cur_stamp.wrapping_add(1);
                let next_mark_stamp = cur_stamp;
                next_marked_list.clear();

                // Check destination reachability helper
                let mut check_dest = |arena_ref: &[LabelNode], label_id: u32, best_walk: &mut i32| {
                    let lbl = &arena_ref[label_id as usize];
                    // A. Walk egress
                    if let Some(&w_dist) = dest_walk_map.get(&lbl.stop_idx) {
                        let e_sec = (w_dist as f64 / walk_mps).round() as i32;
                        let final_arr = lbl.arr_sec + e_sec;
                        if final_arr <= horizon_sec && final_arr <= *best_walk + 1800 {
                            if lbl.pace_tier == 0 && !lbl.used_bubi && final_arr < *best_walk {
                                *best_walk = final_arr;
                            }
                            all_hits.push(DestHit {
                                final_arr_sec: final_arr,
                                start_sec: get_start_sec(arena_ref, label_id),
                                rounds: round,
                                pace_tier: lbl.pace_tier,
                                used_bubi: lbl.used_bubi,
                                label_id,
                                egress_walk_m: w_dist,
                                egress_bubi: None,
                            });
                        }
                    }
                    // B. First-class MOL Bubi egress
                    if req.allow_bubi && !lbl.used_bubi {
                        if let Some((d_dock_idx, d_walk_m)) = dest_bubi {
                            let (s_lat, s_lon) = get_stop_lat_lon(lbl.stop_idx);
                            if is_in_budapest(s_lat, s_lon) {
                                let d_dest = haversine_m(s_lat, s_lon, req.dest_lat, req.dest_lon);
                                if (900.0..=7000.0).contains(&d_dest) {
                                    let near_hit = *stop_bubi_memo
                                        .entry(lbl.stop_idx)
                                        .or_insert_with(|| {
                                            self.find_nearest_bubi(s_lat, s_lon, 320.0, is_live, false)
                                        });
                                    if let Some((o_dock_idx, w_to_m)) = near_hit {
                                        if o_dock_idx != d_dock_idx {
                                            let o_d = &self.bubi_docks[o_dock_idx as usize];
                                            let d_d = &self.bubi_docks[d_dock_idx as usize];
                                            let bike_dist =
                                                (haversine_m(o_d.lat, o_d.lon, d_d.lat, d_d.lon) * 1.24)
                                                    .round() as i32;
                                            let w_to_sec = (w_to_m as f64 / walk_mps).round() as i32;
                                            let bike_sec = (bike_dist as f64 / bike_mps).round() as i32 + 50;
                                            let w_from_sec = (d_walk_m as f64 / walk_mps).round() as i32;
                                            let bike_start = lbl.arr_sec + w_to_sec;
                                            let bike_end = bike_start + bike_sec;
                                            let final_arr = bike_end + w_from_sec;
                                            if final_arr <= horizon_sec {
                                                all_hits.push(DestHit {
                                                    final_arr_sec: final_arr,
                                                    start_sec: get_start_sec(arena_ref, label_id),
                                                    rounds: round,
                                                    pace_tier: lbl.pace_tier,
                                                    used_bubi: true,
                                                    label_id,
                                                    egress_walk_m: w_to_m + d_walk_m,
                                                    egress_bubi: Some((
                                                        o_dock_idx,
                                                        d_dock_idx,
                                                        bike_dist,
                                                        bike_start,
                                                        bike_end,
                                                        w_to_m,
                                                        d_walk_m,
                                                    )),
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                };

                // Scan queued patterns
                for &pid in &pat_queue_list {
                    let start_pos = pat_queue_pos[pid] as usize;
                    if pid < base_pat_count {
                        let pat = &self.patterns[pid];
                        let s_len = pat.stop_count;
                        let t_len = pat.trip_count;
                        if t_len == 0 || start_pos + 1 >= s_len {
                            continue;
                        }
                        let mut active_trip: [i32; 6] = [-1; 6];
                        let mut active_bpos: [u16; 6] = [0; 6];
                        let mut active_btime: [i32; 6] = [0; 6];
                        let mut active_prev: [u32; 6] = [0; 6];

                        for pos in start_pos..s_len {
                            let stop_idx = pat.stop_indices[pos] as usize;
                            // Alight active trips
                            for slot in 0..6 {
                                let t_i = active_trip[slot];
                                if t_i < 0 {
                                    continue;
                                }
                                let arr_sec = pat.rt_arr[(t_i as usize) * s_len + pos];
                                if arr_sec <= 0 || arr_sec > horizon_sec || arr_sec > best_dest_walk_arr + 1800 {
                                    continue;
                                }
                                let pace_tier = (slot >> 1) as u8;
                                let used_bubi = (slot & 1) == 1;
                                if pace_tier == 0
                                    && !used_bubi
                                    && arr_sec >= best_arr_at_stop[stop_idx].saturating_add(420)
                                {
                                    continue;
                                }
                                let node = LabelNode {
                                    stop_idx,
                                    arr_sec,
                                    pace_tier,
                                    used_bubi,
                                    kind: LabelKind::BaseTransit {
                                        prev: active_prev[slot],
                                        pat_idx: pid as u32,
                                        trip_idx: t_i as u32,
                                        board_pos: active_bpos[slot],
                                        alight_pos: pos as u16,
                                        board_time_sec: active_btime[slot],
                                        route_idx: pat.route_idx,
                                    },
                                };
                                let bag = cur_bags.entry(stop_idx).or_default();
                                if let Some(lid) = insert_pareto(&mut arena, bag, node) {
                                    if marked_stamp[stop_idx] != next_mark_stamp {
                                        marked_stamp[stop_idx] = next_mark_stamp;
                                        next_marked_list.push(stop_idx);
                                    }
                                    if pace_tier == 0 && !used_bubi && arr_sec < best_arr_at_stop[stop_idx] {
                                        best_arr_at_stop[stop_idx] = arr_sec;
                                    }
                                    check_dest(&arena, lid, &mut best_dest_walk_arr);
                                }
                            }
                            // Board earlier trips from previous round
                            if pos + 1 >= s_len {
                                continue;
                            }
                            if let Some(pbag) = prev_bags.get(&stop_idx) {
                                for &prev_id in pbag {
                                    if has_route(&arena, prev_id, pat.route_idx) {
                                        continue;
                                    }
                                    let prev_node = arena[prev_id as usize];
                                    let min_board = prev_node.arr_sec;
                                    let slot = ((prev_node.pace_tier as usize) << 1)
                                        | usize::from(prev_node.used_bubi);
                                    let cur_t = active_trip[slot];
                                    let limit = if cur_t >= 0 { cur_t as usize } else { t_len };

                                    // Binary search sched_dep with 15m RT slack
                                    let mut lo = 0usize;
                                    let mut hi = limit;
                                    let target = min_board - 900;
                                    while lo < hi {
                                        let mid = (lo + hi) >> 1;
                                        if pat.sched_dep[mid * s_len + pos] < target {
                                            lo = mid + 1;
                                        } else {
                                            hi = mid;
                                        }
                                    }
                                    for t in lo..limit {
                                        if pat.trip_rt_mask[t] == 2 {
                                            continue;
                                        }
                                        let dep = pat.rt_dep[t * s_len + pos];
                                        if dep < min_board {
                                            continue;
                                        }
                                        if dep > horizon_sec {
                                            break;
                                        }
                                        active_trip[slot] = t as i32;
                                        active_bpos[slot] = pos as u16;
                                        active_btime[slot] = dep;
                                        active_prev[slot] = prev_id;
                                        break;
                                    }
                                }
                            }
                        }
                    } else {
                        // Regional single-trip pattern
                        let rt_idx = pid - base_pat_count;
                        let rt = &req.regional_trips[rt_idx];
                        let s_len = rt.stop_indices.len();
                        if start_pos + 1 >= s_len {
                            continue;
                        }
                        let mut active_boarded: [bool; 6] = [false; 6];
                        let mut active_bpos: [u16; 6] = [0; 6];
                        let mut active_btime: [i32; 6] = [0; 6];
                        let mut active_prev: [u32; 6] = [0; 6];

                        for pos in start_pos..s_len {
                            let stop_idx = rt.stop_indices[pos] as usize;
                            for slot in 0..6 {
                                if !active_boarded[slot] {
                                    continue;
                                }
                                let arr_sec = rt.rt_arr[pos];
                                if arr_sec <= 0 || arr_sec > horizon_sec {
                                    continue;
                                }
                                let pace_tier = (slot >> 1) as u8;
                                let used_bubi = (slot & 1) == 1;
                                let node = LabelNode {
                                    stop_idx,
                                    arr_sec,
                                    pace_tier,
                                    used_bubi,
                                    kind: LabelKind::RegTransit {
                                        prev: active_prev[slot],
                                        reg_trip_idx: rt_idx as u32,
                                        board_pos: active_bpos[slot],
                                        alight_pos: pos as u16,
                                        board_time_sec: active_btime[slot],
                                        route_idx: rt.route_idx,
                                    },
                                };
                                let bag = cur_bags.entry(stop_idx).or_default();
                                if let Some(lid) = insert_pareto(&mut arena, bag, node) {
                                    if marked_stamp[stop_idx] != next_mark_stamp {
                                        marked_stamp[stop_idx] = next_mark_stamp;
                                        next_marked_list.push(stop_idx);
                                    }
                                    if pace_tier == 0 && !used_bubi && arr_sec < best_arr_at_stop[stop_idx] {
                                        best_arr_at_stop[stop_idx] = arr_sec;
                                    }
                                    check_dest(&arena, lid, &mut best_dest_walk_arr);
                                }
                            }
                            if pos + 1 >= s_len {
                                continue;
                            }
                            let dep = rt.rt_dep[pos];
                            if dep <= 0 || dep > horizon_sec {
                                continue;
                            }
                            if let Some(pbag) = prev_bags.get(&stop_idx) {
                                for &prev_id in pbag {
                                    let prev_node = arena[prev_id as usize];
                                    let slot = ((prev_node.pace_tier as usize) << 1)
                                        | usize::from(prev_node.used_bubi);
                                    if active_boarded[slot] || dep < prev_node.arr_sec {
                                        continue;
                                    }
                                    if has_route(&arena, prev_id, rt.route_idx) {
                                        continue;
                                    }
                                    active_boarded[slot] = true;
                                    active_bpos[slot] = pos as u16;
                                    active_btime[slot] = dep;
                                    active_prev[slot] = prev_id;
                                }
                            }
                        }
                    }
                }

                // Relax footpaths for next round
                if round < 3 {
                    let newly_reached = next_marked_list.clone();
                    for from_stop in newly_reached {
                        let transit_ids: Vec<u32> = match cur_bags.get(&from_stop) {
                            Some(b) => b
                                .iter()
                                .copied()
                                .filter(|&id| {
                                    matches!(
                                        arena[id as usize].kind,
                                        LabelKind::BaseTransit { .. } | LabelKind::RegTransit { .. }
                                    )
                                })
                                .collect(),
                            None => continue,
                        };
                        if transit_ids.is_empty() {
                            continue;
                        }

                        let mut relax = |to_stop: usize, dist_m: i32, base_sec: i32| {
                            let t_sec = ((base_sec as f32 * req.transfer_pace_factor).round() as i32).max(40);
                            for &tid in &transit_ids {
                                let tl = arena[tid as usize];
                                let arr_sec = tl.arr_sec + t_sec;
                                if arr_sec > horizon_sec {
                                    continue;
                                }
                                if tl.pace_tier == 0
                                    && !tl.used_bubi
                                    && arr_sec >= best_arr_at_stop[to_stop].saturating_add(360)
                                {
                                    continue;
                                }
                                let fp_node = LabelNode {
                                    stop_idx: to_stop,
                                    arr_sec,
                                    pace_tier: tl.pace_tier,
                                    used_bubi: tl.used_bubi,
                                    kind: LabelKind::Transfer {
                                        prev: tid,
                                        from_stop_idx: from_stop,
                                        start_sec: tl.arr_sec,
                                        dist_m,
                                    },
                                };
                                let to_bag = cur_bags.entry(to_stop).or_default();
                                if insert_pareto(&mut arena, to_bag, fp_node).is_some() {
                                    if marked_stamp[to_stop] != next_mark_stamp {
                                        marked_stamp[to_stop] = next_mark_stamp;
                                        next_marked_list.push(to_stop);
                                    }
                                    if tl.pace_tier == 0 && !tl.used_bubi && arr_sec < best_arr_at_stop[to_stop] {
                                        best_arr_at_stop[to_stop] = arr_sec;
                                    }
                                }
                            }
                        };

                        if from_stop < base_stop_count {
                            let f0 = self.footpath_offset[from_stop] as usize;
                            let f1 = self.footpath_offset[from_stop + 1] as usize;
                            for f in f0..f1 {
                                relax(
                                    self.footpath_to[f] as usize,
                                    self.footpath_dist_m[f] as i32,
                                    self.footpath_base_sec[f] as i32,
                                );
                            }
                        }
                        if let Some(efp) = extra_fps.get(&from_stop) {
                            for &(to_stop, dist_m, base_sec) in efp {
                                relax(to_stop, dist_m, base_sec);
                            }
                        }
                    }
                }

                prev_bags = cur_bags;
                std::mem::swap(&mut marked_list, &mut next_marked_list);
            }
        }

        let raw_paths_found = all_hits.len() as u32;

        // Sort candidates & deduplicate cleanly (trunk-aware!)
        all_hits.sort_by(|a, b| {
            if is_arrive {
                b.start_sec
                    .cmp(&a.start_sec)
                    .then_with(|| a.final_arr_sec.cmp(&b.final_arr_sec))
            } else {
                a.final_arr_sec
                    .cmp(&b.final_arr_sec)
                    .then_with(|| (a.final_arr_sec - a.start_sec).cmp(&(b.final_arr_sec - b.start_sec)))
                    .then_with(|| a.rounds.cmp(&b.rounds))
                    .then_with(|| a.pace_tier.cmp(&b.pace_tier))
            }
        });

        let mut dedup_map: HashMap<String, (i32, i32, CandidateOutput)> = HashMap::new();
        let mut dedup_order: Vec<String> = Vec::new();
        let mut touched_routes: HashSet<u32> = HashSet::new();

        for hit in &all_hits {
            // Unwind chain
            let mut chain: Vec<LabelNode> = Vec::with_capacity(8);
            let mut cur_id = Some(hit.label_id);
            while let Some(id) = cur_id {
                let n = arena[id as usize];
                chain.push(n);
                cur_id = match n.kind {
                    LabelKind::BaseTransit { prev, .. }
                    | LabelKind::RegTransit { prev, .. }
                    | LabelKind::Transfer { prev, .. } => Some(prev),
                    _ => None,
                };
            }
            chain.reverse();

            // Build trunk-aware dedup signature
            let has_trunk = chain.iter().any(|n| match n.kind {
                LabelKind::RegTransit { reg_trip_idx, .. } => {
                    req.regional_trips[reg_trip_idx as usize].is_trunk
                }
                _ => false,
            });
            let mut sig = String::with_capacity(96);
            for n in &chain {
                match n.kind {
                    LabelKind::AccessBubi { orig_dock_idx, dest_dock_idx, .. } => {
                        sig.push_str(&format!("AB:{orig_dock_idx}->{dest_dock_idx}|"));
                    }
                    LabelKind::BaseTransit { pat_idx, board_time_sec, .. } => {
                        let r_idx = self.patterns[pat_idx as usize].route_idx;
                        if has_trunk {
                            sig.push_str(&format!("B:{r_idx}:{}|", n.stop_idx));
                        } else {
                            sig.push_str(&format!("B:{r_idx}:{}:{}|", board_time_sec / 180, n.stop_idx));
                        }
                    }
                    LabelKind::RegTransit { reg_trip_idx, board_pos, alight_pos, .. } => {
                        let rt = &req.regional_trips[reg_trip_idx as usize];
                        if rt.is_trunk {
                            sig.push_str(&format!("RT:{reg_trip_idx}:{board_pos}->{alight_pos}|"));
                        } else {
                            sig.push_str(&format!("R:{}:{}|", rt.route_idx, n.stop_idx));
                        }
                    }
                    _ => {}
                }
            }
            if let Some((o_d, d_d, ..)) = hit.egress_bubi {
                sig.push_str(&format!("EB:{o_d}->{d_d}|"));
            }
            if sig.is_empty() {
                continue;
            }

            // Reconstruct exact steps (shifting access start forward right before first boarded trip!)
            let mut steps: Vec<ReconstructedStep> = Vec::with_capacity(chain.len() + 2);
            for i in 0..chain.len() {
                let n = chain[i];
                let next_board = chain.get(i + 1).and_then(|nx| match nx.kind {
                    LabelKind::BaseTransit { board_time_sec, .. }
                    | LabelKind::RegTransit { board_time_sec, .. } => Some(board_time_sec),
                    _ => None,
                });
                match n.kind {
                    LabelKind::AccessWalk { start_sec, walk_m, speed_kmh } => {
                        let target_b = next_board.unwrap_or(n.arr_sec);
                        let dur = ((walk_m as f64) / ((speed_kmh as f64 / 3.6).max(0.85))).round() as i32;
                        let dur = dur.max(15);
                        let ideal_s = start_sec.max(target_b - dur - BOARD_PAD_SEC);
                        let end_s = target_b.min(ideal_s + dur);
                        steps.push(ReconstructedStep::AccessWalk {
                            stop_idx: n.stop_idx as i32,
                            start_sec: ideal_s,
                            end_sec: end_s,
                            dist_m: walk_m,
                            speed_kmh,
                        });
                    }
                    LabelKind::AccessBubi {
                        start_sec,
                        orig_dock_idx,
                        dest_dock_idx,
                        bike_dist_m,
                        bike_start_sec,
                        bike_end_sec,
                        walk_to_m,
                        walk_from_m,
                    } => {
                        let bike_dur = (bike_end_sec - bike_start_sec).max(60);
                        let w_to_s = (walk_to_m as f64 / walk_mps).round() as i32;
                        let w_from_s = (walk_from_m as f64 / walk_mps).round() as i32;
                        let target_b = next_board.unwrap_or(n.arr_sec);
                        let ideal_s = start_sec.max(target_b - (w_to_s + bike_dur + w_from_s + 45));
                        let bs = ideal_s + w_to_s;
                        let be = bs + bike_dur;
                        let es = target_b.min(be + w_from_s);
                        steps.push(ReconstructedStep::AccessBubi {
                            stop_idx: n.stop_idx as i32,
                            orig_dock_idx,
                            dest_dock_idx,
                            start_sec: ideal_s,
                            bike_start_sec: bs,
                            bike_end_sec: be,
                            end_sec: es,
                            bike_dist_m,
                            walk_to_m,
                            walk_from_m,
                        });
                    }
                    LabelKind::BaseTransit { pat_idx, trip_idx, board_pos, alight_pos, route_idx, .. } => {
                        touched_routes.insert(route_idx);
                        steps.push(ReconstructedStep::BaseTransit {
                            pat_idx,
                            trip_idx,
                            board_pos,
                            alight_pos,
                        });
                    }
                    LabelKind::RegTransit { reg_trip_idx, board_pos, alight_pos, route_idx, .. } => {
                        touched_routes.insert(route_idx);
                        steps.push(ReconstructedStep::RegionalTransit {
                            reg_trip_idx,
                            board_pos,
                            alight_pos,
                        });
                    }
                    LabelKind::Transfer { from_stop_idx, start_sec, dist_m, .. } => {
                        let dur = ((dist_m as f64 / walk_mps).round() as i32).max(20);
                        steps.push(ReconstructedStep::Transfer {
                            from_stop_idx: from_stop_idx as i32,
                            to_stop_idx: n.stop_idx as i32,
                            start_sec,
                            end_sec: start_sec + dur,
                            dist_m,
                        });
                    }
                }
            }

            let last_node = chain[chain.len() - 1];
            if let Some((o_d, d_d, bike_dist, bs, be, w_to, w_from)) = hit.egress_bubi {
                steps.push(ReconstructedStep::EgressBubi {
                    from_stop_idx: last_node.stop_idx as i32,
                    orig_dock_idx: o_d,
                    dest_dock_idx: d_d,
                    start_sec: last_node.arr_sec,
                    bike_start_sec: bs,
                    bike_end_sec: be,
                    end_sec: hit.final_arr_sec,
                    bike_dist_m: bike_dist,
                    walk_to_m: w_to,
                    walk_from_m: w_from,
                });
            } else {
                steps.push(ReconstructedStep::EgressWalk {
                    from_stop_idx: last_node.stop_idx as i32,
                    start_sec: last_node.arr_sec,
                    end_sec: hit.final_arr_sec,
                    dist_m: hit.egress_walk_m,
                });
            }

            let actual_start = match steps.first() {
                Some(ReconstructedStep::AccessWalk { start_sec, .. })
                | Some(ReconstructedStep::AccessBubi { start_sec, .. }) => *start_sec,
                _ => hit.start_sec,
            };
            let dur = hit.final_arr_sec - actual_start;

            let cand = CandidateOutput {
                start_sec: actual_start,
                final_arr_sec: hit.final_arr_sec,
                pace_tier: hit.pace_tier,
                used_bubi: hit.used_bubi,
                steps,
            };

            if let Some(prev) = dedup_map.get_mut(&sig) {
                if hit.final_arr_sec < prev.0 || (hit.final_arr_sec == prev.0 && dur < prev.1) {
                    *prev = (hit.final_arr_sec, dur, cand);
                }
            } else if dedup_map.len() < 40 {
                dedup_order.push(sig.clone());
                dedup_map.insert(sig, (hit.final_arr_sec, dur, cand));
            }
        }

        let mut candidates = Vec::with_capacity(dedup_order.len());
        for key in dedup_order {
            if let Some((_, _, c)) = dedup_map.remove(&key) {
                candidates.push(c);
            }
        }

        QueryOutput {
            raptor_us: t0.elapsed().as_micros() as u32,
            waves_run: waves.len() as u32,
            raw_paths_found,
            rt_version: self.rt_version,
            touched_routes: touched_routes.into_iter().collect(),
            candidates,
        }
    }
}
