#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use crate::raptor::{
    haversine_m, is_in_budapest, RaptorEngine, ReconstructedStep, RegionalTripInput, SpatialGrid,
};

const BOARD_PAD_SEC: i32 = 20;
const TRANSFER_PAD_SEC: i32 = 25;

pub struct CspRequest {
    pub start_lat: f64,
    pub start_lon: f64,
    pub dest_lat: f64,
    pub dest_lon: f64,
    pub now_epoch_sec: i32,
    pub horizon_sec: i32,
    pub walk_speed_kmh: f32,
    pub max_speed_kmh: f32,
    pub bike_speed_kmh: f32,
    pub transfer_pace_factor: f32,
    pub allow_bubi: bool,
    pub regional_stop_lats: Vec<f64>,
    pub regional_stop_lons: Vec<f64>,
    pub regional_trips: Vec<RegionalTripInput>,
}

pub struct CspSolution {
    pub leave_sec: i32,
    pub arrival_sec: i32,
    pub duration_sec: i32,
    pub peak_walk_speed_kmh: f32,
    pub uses_bubi: bool,
    pub transfers: u8,
    pub savings_vs_normal_sec: i32,
    pub steps: Vec<ReconstructedStep>,
}

pub struct CspOutput {
    pub solve_us: u32,
    pub departure_events_scanned: u32,
    pub raw_candidates: u32,
    pub pruned_dominated: u32,
    pub rt_version: u32,
    pub invariant_ok: bool,
    pub touched_routes: Vec<u32>,
    pub solutions: Vec<CspSolution>,
}

/// Exact verification of the user's strict monotonicity invariant:
/// 1) Strictly ordered ascending by `leave_sec`
/// 2) No solution starts later (or at the same time) and arrives earlier or at the same time.
pub fn verify_strict_monotonic_invariant(solutions: &[CspSolution]) -> bool {
    for i in 0..solutions.len() {
        for j in (i + 1)..solutions.len() {
            let a = &solutions[i];
            let b = &solutions[j];
            // Must be strictly increasing in leave time
            if b.leave_sec <= a.leave_sec {
                return false;
            }
            // No route starting later may arrive earlier or at the same time
            if b.arrival_sec <= a.arrival_sec {
                return false;
            }
        }
    }
    true
}

#[derive(Clone, Copy)]
enum SeedKind {
    Walk {
        stop_idx: usize,
        walk_m: i32,
        speed_kmh: f32,
        arr_sec: i32,
    },
    BubiHub {
        stop_idx: usize,
        orig_dock_idx: u32,
        dest_dock_idx: u32,
        walk_to_m: i32,
        bike_dist_m: i32,
        walk_from_m: i32,
        bike_start_sec: i32,
        bike_end_sec: i32,
        arr_sec: i32,
    },
}

struct DepSeed {
    leave_sec: i32,
    uses_bubi: bool,
    kind: SeedKind,
}

#[derive(Clone, Copy)]
enum CspLabelKind {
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
struct CspLabel {
    stop_idx: usize,
    arr_sec: i32,
    used_bubi: bool,
    kind: CspLabelKind,
}

struct RawCandidate {
    leave_sec: i32,
    arrival_sec: i32,
    peak_walk_speed_kmh: f32,
    uses_bubi: bool,
    transfers: u8,
    steps: Vec<ReconstructedStep>,
    routes: Vec<u32>,
}

struct HubBubiInfo {
    stop_idx: usize,
    orig_dock_idx: u32,
    dest_dock_idx: u32,
    walk_to_m: i32,
    bike_dist_m: i32,
    walk_from_m: i32,
    walk_to_sec: i32,
    bike_sec: i32,
    total_access_sec: i32,
}

struct OverlayContext {
    base_stop_count: usize,
    total_stops: usize,
    reg_stop_patterns: HashMap<usize, Vec<(usize, u16)>>,
    extra_fps: HashMap<usize, Vec<(usize, i32, i32)>>,
    near_orig: Vec<(usize, f64)>,
    dest_walk_map: HashMap<usize, i32>,
    orig_bubi: Option<(u32, i32)>,
    dest_bubi: Option<(u32, i32)>,
    hub_bubi_infos: Vec<HubBubiInfo>,
}

impl RaptorEngine {
    /// Exact Range-McRAPTOR CSP Solver:
    /// - Variables: leave_time in [now, now + horizon], walking_speed in [walk_speed, max_speed], uses_bubi in {false, allow_bubi}
    /// - Objective: minimize arrival_time while maximizing leave_time, preferring normal pace & no Bubi on ties.
    /// - Guarantees: strictly increasing leave_time AND strictly increasing arrival_time (0% violation rate).
    pub fn solve_csp(&self, req: &CspRequest) -> CspOutput {
        let t0 = Instant::now();
        let base_stop_count = self.stop_lats.len();
        let reg_stop_count = req.regional_stop_lats.len();
        let total_stops = base_stop_count + reg_stop_count;

        if total_stops == 0 {
            return CspOutput {
                solve_us: t0.elapsed().as_micros() as u32,
                departure_events_scanned: 0,
                raw_candidates: 0,
                pruned_dominated: 0,
                rt_version: self.rt_version,
                invariant_ok: true,
                touched_routes: Vec::new(),
                solutions: Vec::new(),
            };
        }

        let walk_kmh = req.walk_speed_kmh.max(3.0);
        let max_kmh = req.max_speed_kmh.max(walk_kmh);
        let walk_mps = (walk_kmh as f64) / 3.6;
        let bike_mps = (req.bike_speed_kmh as f64 / 3.6).max(3.0);
        let horizon_sec = req.horizon_sec.clamp(900, 14_400);
        let horizon_end = req.now_epoch_sec + horizon_sec;

        let ctx = self.build_csp_overlay(req, walk_mps, bike_mps);

        let mut total_events_scanned: u32 = 0;

        // ====================================================================
        // PASS 1A: Exact Reverse-Chronological Range-RAPTOR at Preferred Normal Pace (NO Bubi)
        // Guarantees every non-dominated pure-transit departure and exact no-Bubi baseline.
        // ====================================================================
        let mut normal_no_bubi_seeds = self.collect_normal_departure_seeds(
            req,
            &ctx,
            req.now_epoch_sec,
            horizon_end,
            walk_kmh,
            walk_mps,
            false,
        );
        total_events_scanned += normal_no_bubi_seeds.len() as u32;

        // Precompute continuous on-demand duration bounds (Direct Walk & Direct MOL Bubi can leave at ANY time!)
        let direct_walk_dur_opt: Option<i32> = {
            let wm = ((haversine_m(req.start_lat, req.start_lon, req.dest_lat, req.dest_lon) * 1.24).round() as i32).max(30);
            if wm <= 4000 {
                Some(((wm as f64 / walk_mps).round() as i32).max(30))
            } else {
                None
            }
        };
        let direct_bubi_dur_opt: Option<i32> = if req.allow_bubi {
            if let (Some((o_idx, w_to_m)), Some((d_idx, w_from_m))) = (ctx.orig_bubi, ctx.dest_bubi) {
                if o_idx != d_idx {
                    let o_d = &self.bubi_docks[o_idx as usize];
                    let d_d = &self.bubi_docks[d_idx as usize];
                    let bd = (haversine_m(o_d.lat, o_d.lon, d_d.lat, d_d.lon) * 1.24).round() as i32;
                    if (500..=8500).contains(&bd) {
                        Some(
                            (w_to_m as f64 / walk_mps).round() as i32
                                + (bd as f64 / bike_mps).round() as i32
                                + 45
                                + (w_from_m as f64 / walk_mps).round() as i32,
                        )
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        let is_beaten_by_on_demand = |c: &RawCandidate| -> bool {
            let dur = c.arrival_sec - c.leave_sec;
            // Don't prune the direct on-demand options themselves (routes.is_empty())
            if c.routes.is_empty() {
                return false;
            }
            if let Some(wd) = direct_walk_dur_opt {
                if dur >= wd {
                    return true;
                }
            }
            if c.uses_bubi {
                if let Some(bd) = direct_bubi_dur_opt {
                    // A Transit+Bubi combo must be meaningfully faster than just riding Direct Bubi at the same leave time!
                    if dur >= bd - 90 {
                        return true;
                    }
                }
            }
            false
        };

        let mut normal_no_bubi_cands: Vec<RawCandidate> = self
            .run_reverse_range_raptor(
                req,
                &ctx,
                &mut normal_no_bubi_seeds,
                walk_kmh,
                walk_kmh,
                false,
                direct_walk_dur_opt,
                None,
            )
            .into_iter()
            .filter(|c| !is_beaten_by_on_demand(c))
            .collect();

        // Direct on-demand Walk baseline (no Bubi)
        self.push_on_demand_candidates(req, &ctx, walk_kmh, walk_mps, bike_mps, false, &mut normal_no_bubi_cands);

        let normal_no_bubi_frontier = filter_strict_monotonic(normal_no_bubi_cands);
        let normal_no_bubi_pairs: Vec<(i32, i32)> = normal_no_bubi_frontier
            .iter()
            .map(|s| (s.leave_sec, s.arrival_sec))
            .collect();
        let normal_no_bubi_arr_if_leave_at = |leave_sec: i32| -> i32 {
            for &(l, a) in &normal_no_bubi_pairs {
                if l >= leave_sec {
                    return a;
                }
            }
            i32::MAX
        };

        // ====================================================================
        // PASS 1B: Exact Reverse-Chronological Range-RAPTOR WITH MOL Bubi (when allowed)
        // Runs separately so dominated Transit+Bubi combos can NEVER prune pure-transit departures!
        // ====================================================================
        let mut normal_candidates: Vec<RawCandidate> = normal_no_bubi_frontier;
        if req.allow_bubi {
            let mut normal_bubi_seeds = self.collect_normal_departure_seeds(
                req,
                &ctx,
                req.now_epoch_sec,
                horizon_end,
                walk_kmh,
                walk_mps,
                true,
            );
            total_events_scanned += normal_bubi_seeds.len() as u32;
            let bubi_cands = self.run_reverse_range_raptor(
                req,
                &ctx,
                &mut normal_bubi_seeds,
                walk_kmh,
                walk_kmh,
                true,
                direct_walk_dur_opt,
                direct_bubi_dur_opt,
            );
            for c in bubi_cands {
                if !is_beaten_by_on_demand(&c) {
                    normal_candidates.push(c);
                }
            }
            // Add Direct MOL Bubi at t_now
            self.push_on_demand_candidates(req, &ctx, walk_kmh, walk_mps, bike_mps, true, &mut normal_candidates);
        }

        // Compute exact normal-pace baseline monotonic frontier (used to verify whether
        // jogging/sprinting genuinely saves arrival time!)
        let normal_frontier = filter_strict_monotonic(normal_candidates);

        // Earliest normal-pace arrival achievable when leaving at `leave_sec`
        let normal_pairs: Vec<(i32, i32)> = normal_frontier
            .iter()
            .map(|s| (s.leave_sec, s.arrival_sec))
            .collect();
        let normal_arr_if_leave_at = |leave_sec: i32| -> i32 {
            for &(l, a) in &normal_pairs {
                if l >= leave_sec {
                    return a;
                }
            }
            i32::MAX
        };

        let mut combined_pool: Vec<RawCandidate> = normal_frontier;

        // ====================================================================
        // PASS 2: Speed-Boost / Sprint-Unlock Passes (ONLY when max_speed > walk_speed)
        // Admits faster-than-normal journeys ONLY when they genuinely save arrival time!
        // ====================================================================
        if max_kmh > walk_kmh + 0.5 {
            // Build discrete pace tiers from gentle -> max_kmh so minimal effort always wins
            let mut speed_tiers: Vec<f32> = Vec::new();
            for &preset in &[6.8_f32, 9.0_f32, 11.2_f32] {
                if preset > walk_kmh + 0.6 && preset < max_kmh - 0.5 {
                    speed_tiers.push(preset);
                }
            }
            speed_tiers.push(max_kmh);

            // 2A. Imminent "Leave Right Now" Run-Unlocks (catches trips normal walk just missed!)
            for &tier_kmh in &speed_tiers {
                let mut sprint_now_seeds = self.collect_imminent_run_seeds(
                    req,
                    &ctx,
                    walk_kmh,
                    tier_kmh,
                    req.allow_bubi,
                );
                total_events_scanned += sprint_now_seeds.len() as u32;
                if sprint_now_seeds.is_empty() {
                    continue;
                }
                let tier_cands = self.run_reverse_range_raptor(
                    req,
                    &ctx,
                    &mut sprint_now_seeds,
                    walk_kmh,
                    tier_kmh,
                    req.allow_bubi,
                    direct_walk_dur_opt,
                    direct_bubi_dur_opt,
                );
                for c in tier_cands {
                    if is_beaten_by_on_demand(&c) {
                        continue;
                    }
                    // Only keep if running actually saves >= 30s of arrival time vs normal walking!
                    let baseline_arr = normal_arr_if_leave_at(c.leave_sec);
                    if c.arrival_sec + 30 < baseline_arr && c.peak_walk_speed_kmh <= max_kmh + 0.3 {
                        combined_pool.push(c);
                    }
                }
            }

            // 2B. Fast-Transfer Unlocks over the whole horizon (leave at normal walk pace,
            // jog/sprint a short inter-stop transfer <= 450m if it catches an earlier train!)
            let xfer_speed = max_kmh.min(10.5);
            let mut xfer_seeds = self.collect_normal_departure_seeds(
                req,
                &ctx,
                req.now_epoch_sec,
                horizon_end,
                walk_kmh,
                walk_mps,
                req.allow_bubi,
            );
            let xfer_cands = self.run_reverse_range_raptor(
                req,
                &ctx,
                &mut xfer_seeds,
                walk_kmh,
                xfer_speed,
                req.allow_bubi,
                direct_walk_dur_opt,
                direct_bubi_dur_opt,
            );
            for c in xfer_cands {
                if is_beaten_by_on_demand(&c) {
                    continue;
                }
                let baseline_arr = normal_arr_if_leave_at(c.leave_sec);
                if c.arrival_sec + 45 < baseline_arr && c.peak_walk_speed_kmh <= max_kmh + 0.3 {
                    combined_pool.push(c);
                }
            }
        }

        let raw_candidates_count = combined_pool.len() as u32;

        // ====================================================================
        // PASS 3: Final Exact Global Strict Monotonicity Filter
        // Mathematically guarantees:
        //   forall i < j: leave[i] < leave[j]  AND  arrival[i] < arrival[j]
        // ====================================================================
        let final_raw = filter_strict_monotonic(combined_pool);
        let pruned_dominated = raw_candidates_count.saturating_sub(final_raw.len() as u32);

        // Compute honest arrival-time savings vs normal pace (and vs no-Bubi for Bubi routes)
        let mut touched: HashSet<u32> = HashSet::new();
        let mut solutions: Vec<CspSolution> = Vec::with_capacity(final_raw.len());

        for i in 0..final_raw.len() {
            let c = &final_raw[i];
            for &r in &c.routes {
                touched.insert(r);
            }
            let savings = if c.uses_bubi {
                let baseline = normal_no_bubi_arr_if_leave_at(c.leave_sec);
                if baseline < i32::MAX && baseline > c.arrival_sec {
                    baseline - c.arrival_sec
                } else {
                    final_raw
                        .iter()
                        .skip(i + 1)
                        .find(|n| !n.uses_bubi)
                        .map(|n| (n.arrival_sec - c.arrival_sec).max(0))
                        .unwrap_or(0)
                }
            } else if c.peak_walk_speed_kmh > walk_kmh + 0.6 {
                let baseline = normal_arr_if_leave_at(c.leave_sec);
                if baseline < i32::MAX && baseline > c.arrival_sec {
                    baseline - c.arrival_sec
                } else {
                    final_raw
                        .iter()
                        .skip(i + 1)
                        .find(|n| n.peak_walk_speed_kmh <= walk_kmh + 0.6 && !n.uses_bubi)
                        .or_else(|| final_raw.get(i + 1))
                        .map(|n| (n.arrival_sec - c.arrival_sec).max(0))
                        .unwrap_or(0)
                }
            } else {
                0
            };

            solutions.push(CspSolution {
                leave_sec: c.leave_sec,
                arrival_sec: c.arrival_sec,
                duration_sec: (c.arrival_sec - c.leave_sec).max(30),
                peak_walk_speed_kmh: (c.peak_walk_speed_kmh * 10.0).round() / 10.0,
                uses_bubi: c.uses_bubi,
                transfers: c.transfers,
                savings_vs_normal_sec: savings,
                steps: c.steps.clone(),
            });
        }

        let invariant_ok = verify_strict_monotonic_invariant(&solutions);
        debug_assert!(invariant_ok, "CSP monotonicity invariant violated!");

        CspOutput {
            solve_us: t0.elapsed().as_micros() as u32,
            departure_events_scanned: total_events_scanned,
            raw_candidates: raw_candidates_count,
            pruned_dominated,
            rt_version: self.rt_version,
            invariant_ok,
            touched_routes: touched.into_iter().collect(),
            solutions,
        }
    }

    fn build_csp_overlay(
        &self,
        req: &CspRequest,
        walk_mps: f64,
        bike_mps: f64,
    ) -> OverlayContext {
        let base_stop_count = self.stop_lats.len();
        let reg_stop_count = req.regional_stop_lats.len();
        let total_stops = base_stop_count + reg_stop_count;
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
            for r in 0..reg_stop_count {
                let r_idx = base_stop_count + r;
                let r_lat = req.regional_stop_lats[r];
                let r_lon = req.regional_stop_lons[r];
                near_tmp.clear();
                self.grid.find_within(
                    &self.stop_lats,
                    &self.stop_lons,
                    r_lat,
                    r_lon,
                    480.0,
                    &mut near_tmp,
                );
                near_tmp.sort_by(|a, b| a.1.total_cmp(&b.1));
                for &(b_idx, d) in near_tmp.iter().take(16) {
                    let dist_m = ((d * 1.24).round() as i32).max(30);
                    let sec = ((dist_m as f64 / 1.25).round() as i32 + 30).max(60);
                    extra_fps.entry(r_idx).or_default().push((b_idx, dist_m, sec));
                    extra_fps.entry(b_idx).or_default().push((r_idx, dist_m, sec));
                }
            }
            let reg_grid = SpatialGrid::build(&req.regional_stop_lats, &req.regional_stop_lons);
            for r in 0..reg_stop_count {
                let r_idx = base_stop_count + r;
                near_tmp.clear();
                reg_grid.find_within(
                    &req.regional_stop_lats,
                    &req.regional_stop_lons,
                    req.regional_stop_lats[r],
                    req.regional_stop_lons[r],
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

        let find_near = |lat: f64, lon: f64, max_m: f64, limit: usize| -> Vec<(usize, f64)> {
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
        let near_orig = find_near(
            req.start_lat,
            req.start_lon,
            if orig_in_bp { 1050.0 } else { 2400.0 },
            44,
        );
        let near_dest = find_near(
            req.dest_lat,
            req.dest_lon,
            if dest_in_bp { 1150.0 } else { 2500.0 },
            56,
        );
        let mut dest_walk_map = HashMap::with_capacity(near_dest.len());
        for (s_idx, d) in near_dest {
            dest_walk_map.insert(s_idx, ((d * 1.24).round() as i32).max(20));
        }

        let orig_bubi = if req.allow_bubi && orig_in_bp {
            self.find_nearest_bubi(req.start_lat, req.start_lon, 500.0, true, false)
        } else {
            None
        };
        let dest_bubi = if req.allow_bubi && dest_in_bp {
            self.find_nearest_bubi(req.dest_lat, req.dest_lon, 500.0, false, true)
        } else {
            None
        };

        let mut hub_bubi_infos = Vec::new();
        if let Some((o_dock_idx, w_to_m)) = orig_bubi {
            let o_dock = &self.bubi_docks[o_dock_idx as usize];
            let w_to_sec = (w_to_m as f64 / walk_mps).round() as i32;
            for &(h_lat, h_lon) in &self.bp_hubs {
                let straight = haversine_m(o_dock.lat, o_dock.lon, h_lat, h_lon);
                if !(450.0..=6800.0).contains(&straight) {
                    continue;
                }
                let Some((h_dock_idx, _)) = self.find_nearest_bubi(h_lat, h_lon, 420.0, false, true)
                else {
                    continue;
                };
                if h_dock_idx == o_dock_idx {
                    continue;
                }
                let h_dock = &self.bubi_docks[h_dock_idx as usize];
                let bike_dist_m =
                    (haversine_m(o_dock.lat, o_dock.lon, h_dock.lat, h_dock.lon) * 1.24).round()
                        as i32;
                let bike_sec = (bike_dist_m as f64 / bike_mps).round() as i32 + 50;
                let hub_stops = find_near(h_dock.lat, h_dock.lon, 450.0, 12);
                for (hs_idx, hs_d) in hub_stops {
                    let w_from_m = ((hs_d * 1.24).round() as i32).max(40);
                    let w_from_sec = (w_from_m as f64 / walk_mps).round() as i32 + 25;
                    hub_bubi_infos.push(HubBubiInfo {
                        stop_idx: hs_idx,
                        orig_dock_idx: o_dock_idx,
                        dest_dock_idx: h_dock_idx,
                        walk_to_m: w_to_m,
                        bike_dist_m,
                        walk_from_m: w_from_m,
                        walk_to_sec: w_to_sec,
                        bike_sec,
                        total_access_sec: w_to_sec + bike_sec + w_from_sec,
                    });
                }
            }
        }

        OverlayContext {
            base_stop_count,
            total_stops,
            reg_stop_patterns,
            extra_fps,
            near_orig,
            dest_walk_map,
            orig_bubi,
            dest_bubi,
            hub_bubi_infos,
        }
    }

    fn collect_stop_departures_in_window(
        &self,
        req: &CspRequest,
        ctx: &OverlayContext,
        stop_idx: usize,
        min_dep_sec: i32,
        max_dep_sec: i32,
        out_deps: &mut Vec<i32>,
    ) {
        out_deps.clear();
        if stop_idx < ctx.base_stop_count {
            let s0 = self.stop_pattern_offset[stop_idx] as usize;
            let s1 = self.stop_pattern_offset[stop_idx + 1] as usize;
            for k in s0..s1 {
                let pid = self.stop_pattern_id[k] as usize;
                let pos = self.stop_pattern_pos[k] as usize;
                let pat = &self.patterns[pid];
                if pos + 1 >= pat.stop_count || pat.trip_count == 0 {
                    continue;
                }
                let s_len = pat.stop_count;
                let mut lo = 0usize;
                let mut hi = pat.trip_count;
                let search = min_dep_sec - 900;
                while lo < hi {
                    let mid = (lo + hi) >> 1;
                    if pat.sched_dep[mid * s_len + pos] < search {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                for t in lo..pat.trip_count {
                    if pat.trip_rt_mask[t] == 2 {
                        continue;
                    }
                    let dep = pat.rt_dep[t * s_len + pos];
                    if dep < min_dep_sec {
                        continue;
                    }
                    if dep > max_dep_sec {
                        if pat.sched_dep[t * s_len + pos] > max_dep_sec + 900 {
                            break;
                        }
                        continue;
                    }
                    out_deps.push(dep);
                }
            }
        }
        if let Some(extra) = ctx.reg_stop_patterns.get(&stop_idx) {
            let base_pat_count = self.patterns.len();
            for &(pid, pos_u16) in extra {
                let rt = &req.regional_trips[pid - base_pat_count];
                let pos = pos_u16 as usize;
                if pos + 1 >= rt.stop_indices.len() {
                    continue;
                }
                let dep = rt.rt_dep[pos];
                if dep >= min_dep_sec && dep <= max_dep_sec {
                    out_deps.push(dep);
                }
            }
        }
        out_deps.sort_unstable();
        out_deps.dedup();
    }

    fn collect_normal_departure_seeds(
        &self,
        req: &CspRequest,
        ctx: &OverlayContext,
        now_sec: i32,
        horizon_end: i32,
        walk_kmh: f32,
        walk_mps: f64,
        allow_bubi: bool,
    ) -> Vec<DepSeed> {
        let mut seeds = Vec::with_capacity(512);
        let mut dep_buf = Vec::with_capacity(64);

        for &(s_idx, d) in &ctx.near_orig {
            let walk_m = ((d * 1.24).round() as i32).max(20);
            let walk_sec = (walk_m as f64 / walk_mps).round() as i32 + BOARD_PAD_SEC;
            self.collect_stop_departures_in_window(
                req,
                ctx,
                s_idx,
                now_sec + walk_sec,
                horizon_end + walk_sec,
                &mut dep_buf,
            );
            for &dep in &dep_buf {
                let leave_sec = dep - walk_sec;
                if leave_sec >= now_sec && leave_sec <= horizon_end {
                    seeds.push(DepSeed {
                        leave_sec,
                        uses_bubi: false,
                        kind: SeedKind::Walk {
                            stop_idx: s_idx,
                            walk_m,
                            speed_kmh: walk_kmh,
                            arr_sec: dep,
                        },
                    });
                }
            }
        }

        if allow_bubi {
            for hb in &ctx.hub_bubi_infos {
                self.collect_stop_departures_in_window(
                    req,
                    ctx,
                    hb.stop_idx,
                    now_sec + hb.total_access_sec,
                    horizon_end + hb.total_access_sec,
                    &mut dep_buf,
                );
                for &dep in &dep_buf {
                    let leave_sec = dep - hb.total_access_sec;
                    if leave_sec >= now_sec && leave_sec <= horizon_end {
                        let bike_start = leave_sec + hb.walk_to_sec;
                        let bike_end = bike_start + hb.bike_sec;
                        seeds.push(DepSeed {
                            leave_sec,
                            uses_bubi: true,
                            kind: SeedKind::BubiHub {
                                stop_idx: hb.stop_idx,
                                orig_dock_idx: hb.orig_dock_idx,
                                dest_dock_idx: hb.dest_dock_idx,
                                walk_to_m: hb.walk_to_m,
                                bike_dist_m: hb.bike_dist_m,
                                walk_from_m: hb.walk_from_m,
                                bike_start_sec: bike_start,
                                bike_end_sec: bike_end,
                                arr_sec: dep,
                            },
                        });
                    }
                }
            }
        }

        seeds
    }

    /// Collects imminent departures catchable ONLY by jogging/sprinting right now (`leave_sec = now_sec`).
    fn collect_imminent_run_seeds(
        &self,
        req: &CspRequest,
        ctx: &OverlayContext,
        walk_kmh: f32,
        run_kmh: f32,
        _allow_bubi: bool,
    ) -> Vec<DepSeed> {
        let mut seeds = Vec::new();
        let mut dep_buf = Vec::new();
        let walk_mps = (walk_kmh as f64) / 3.6;
        let run_mps = (run_kmh as f64) / 3.6;
        let now_sec = req.now_epoch_sec;

        for &(s_idx, d) in &ctx.near_orig {
            let walk_m = ((d * 1.24).round() as i32).max(20);
            if walk_m < 60 || walk_m > 1000 {
                continue;
            }
            let normal_sec = (walk_m as f64 / walk_mps).round() as i32 + BOARD_PAD_SEC;
            let fast_sec = (walk_m as f64 / run_mps).round() as i32 + BOARD_PAD_SEC;
            if fast_sec >= normal_sec - 15 {
                continue;
            }
            self.collect_stop_departures_in_window(
                req,
                ctx,
                s_idx,
                now_sec + fast_sec,
                now_sec + normal_sec - 1,
                &mut dep_buf,
            );
            for &dep in &dep_buf {
                let avail_walk_sec = (dep - now_sec - BOARD_PAD_SEC).max(10) as f64;
                let exact_kmh = ((walk_m as f64 / avail_walk_sec) * 3.6) as f32;
                if exact_kmh <= run_kmh + 0.15 {
                    seeds.push(DepSeed {
                        leave_sec: now_sec,
                        uses_bubi: false,
                        kind: SeedKind::Walk {
                            stop_idx: s_idx,
                            walk_m,
                            speed_kmh: exact_kmh.max(walk_kmh),
                            arr_sec: dep,
                        },
                    });
                }
            }
        }
        seeds
    }

    fn push_on_demand_candidates(
        &self,
        req: &CspRequest,
        ctx: &OverlayContext,
        walk_kmh: f32,
        walk_mps: f64,
        bike_mps: f64,
        only_bubi: bool,
        out: &mut Vec<RawCandidate>,
    ) {
        if !only_bubi {
            let straight_m = haversine_m(req.start_lat, req.start_lon, req.dest_lat, req.dest_lon);
            let walk_m = ((straight_m * 1.24).round() as i32).max(30);
            if walk_m <= 4000 {
                let dur = ((walk_m as f64 / walk_mps).round() as i32).max(30);
                out.push(RawCandidate {
                    leave_sec: req.now_epoch_sec,
                    arrival_sec: req.now_epoch_sec + dur,
                    peak_walk_speed_kmh: walk_kmh,
                    uses_bubi: false,
                    transfers: 0,
                    steps: vec![ReconstructedStep::AccessWalk {
                        stop_idx: -1, // sentinel for direct origin -> destination walk
                        start_sec: req.now_epoch_sec,
                        end_sec: req.now_epoch_sec + dur,
                        dist_m: walk_m,
                        speed_kmh: walk_kmh,
                    }],
                    routes: Vec::new(),
                });
            }
        }

        if only_bubi && req.allow_bubi {
            if let (Some((o_idx, w_to_m)), Some((d_idx, w_from_m))) = (ctx.orig_bubi, ctx.dest_bubi)
            {
                if o_idx != d_idx {
                    let o_d = &self.bubi_docks[o_idx as usize];
                    let d_d = &self.bubi_docks[d_idx as usize];
                    let bike_dist_m =
                        (haversine_m(o_d.lat, o_d.lon, d_d.lat, d_d.lon) * 1.24).round() as i32;
                    if (500..=8500).contains(&bike_dist_m) {
                        let w_to_sec = (w_to_m as f64 / walk_mps).round() as i32;
                        let bike_sec = (bike_dist_m as f64 / bike_mps).round() as i32 + 45;
                        let w_from_sec = (w_from_m as f64 / walk_mps).round() as i32;
                        let bs = req.now_epoch_sec + w_to_sec;
                        let be = bs + bike_sec;
                        let arr = be + w_from_sec;
                        out.push(RawCandidate {
                            leave_sec: req.now_epoch_sec,
                            arrival_sec: arr,
                            peak_walk_speed_kmh: walk_kmh,
                            uses_bubi: true,
                            transfers: 0,
                            steps: vec![ReconstructedStep::EgressBubi {
                                from_stop_idx: -1, // sentinel for direct origin -> destination Bubi
                                orig_dock_idx: o_idx,
                                dest_dock_idx: d_idx,
                                start_sec: req.now_epoch_sec,
                                bike_start_sec: bs,
                                bike_end_sec: be,
                                end_sec: arr,
                                bike_dist_m,
                                walk_to_m: w_to_m,
                                walk_from_m: w_from_m,
                            }],
                            routes: Vec::new(),
                        });
                    }
                }
            }
        }
    }

    /// Core Reverse-Chronological Range-RAPTOR Sweep:
    /// Processes grouped departure timestamps strictly from LATEST to EARLIEST,
    /// retaining `best_arr[round][stop]` persistently so dominated earlier departures
    /// are pruned immediately in O(1)!
    fn run_reverse_range_raptor(
        &self,
        req: &CspRequest,
        ctx: &OverlayContext,
        seeds: &mut [DepSeed],
        walk_kmh: f32,
        transfer_speed_kmh: f32,
        allow_bubi: bool,
        direct_walk_dur_opt: Option<i32>,
        direct_bubi_dur_opt: Option<i32>,
    ) -> Vec<RawCandidate> {
        if seeds.is_empty() {
            return Vec::new();
        }

        // Sort seeds by leave_sec DESCENDING, non-Bubi before Bubi at identical leave_sec
        seeds.sort_by(|a, b| {
            b.leave_sec
                .cmp(&a.leave_sec)
                .then_with(|| a.uses_bubi.cmp(&b.uses_bubi))
        });

        let total_stops = ctx.total_stops;
        let base_stop_count = ctx.base_stop_count;
        let base_pat_count = self.patterns.len();
        let total_pats = base_pat_count + req.regional_trips.len();

        let walk_mps = (walk_kmh as f64) / 3.6;
        let xfer_mps = (transfer_speed_kmh as f64) / 3.6;
        let bike_mps = (req.bike_speed_kmh as f64 / 3.6).max(3.0);

        let get_stop_lat_lon = |idx: usize| -> (f64, f64) {
            if idx < base_stop_count {
                (self.stop_lats[idx], self.stop_lons[idx])
            } else {
                let r = idx - base_stop_count;
                (req.regional_stop_lats[r], req.regional_stop_lons[r])
            }
        };

        // Persistent upper bounds across decreasing leave_sec (classic Range-RAPTOR!)
        let mut best_arr: [Vec<i32>; 4] = [
            vec![i32::MAX; total_stops],
            vec![i32::MAX; total_stops],
            vec![i32::MAX; total_stops],
            vec![i32::MAX; total_stops],
        ];
        let mut best_dest_arr = i32::MAX;

        // Reusable scratch buffers
        let mut arena: Vec<CspLabel> = Vec::with_capacity(8192);
        let mut round_label: [Vec<u32>; 4] = [
            vec![u32::MAX; total_stops],
            vec![u32::MAX; total_stops],
            vec![u32::MAX; total_stops],
            vec![u32::MAX; total_stops],
        ];
        let mut round_label_stamp: [Vec<u32>; 4] = [
            vec![0; total_stops],
            vec![0; total_stops],
            vec![0; total_stops],
            vec![0; total_stops],
        ];

        let mut marked_stamp = vec![0u32; total_stops];
        let mut marked_list: Vec<usize> = Vec::with_capacity(1024);
        let mut next_marked_list: Vec<usize> = Vec::with_capacity(1024);

        let mut pat_stamp = vec![0u32; total_pats];
        let mut pat_pos = vec![0u16; total_pats];
        let mut pat_queue: Vec<usize> = Vec::with_capacity(512);

        let mut stop_bubi_memo: HashMap<usize, Option<(u32, i32)>> = HashMap::new();
        let mut cur_stamp: u32 = 0;

        let mut results: Vec<RawCandidate> = Vec::with_capacity(64);
        let straight_km =
            haversine_m(req.start_lat, req.start_lon, req.dest_lat, req.dest_lon) / 1000.0;
        let max_dur_sec =
            (((straight_km / 14.0) * 3600.0).round() as i32 + 4500).clamp(4800, 16_200);

        // Iterate distinct leave_sec buckets from LATEST to EARLIEST
        let mut cursor = 0usize;
        while cursor < seeds.len() {
            let leave_sec = seeds[cursor].leave_sec;
            let mut group_end = cursor + 1;
            while group_end < seeds.len() && seeds[group_end].leave_sec == leave_sec {
                group_end += 1;
            }
            let group = &seeds[cursor..group_end];
            cursor = group_end;

            let iter_horizon = (leave_sec + max_dur_sec).min(best_dest_arr);
            arena.clear();
            cur_stamp = cur_stamp.wrapping_add(1);
            let iter_stamp = cur_stamp;
            marked_list.clear();

            // Seed Round 0 for this exact `leave_sec`
            for s in group {
                let (stop_idx, arr_sec, lbl_kind) = match s.kind {
                    SeedKind::Walk {
                        stop_idx,
                        walk_m,
                        speed_kmh,
                        arr_sec,
                    } => (
                        stop_idx,
                        arr_sec,
                        CspLabelKind::AccessWalk {
                            start_sec: leave_sec,
                            walk_m,
                            speed_kmh,
                        },
                    ),
                    SeedKind::BubiHub {
                        stop_idx,
                        orig_dock_idx,
                        dest_dock_idx,
                        walk_to_m,
                        bike_dist_m,
                        walk_from_m,
                        bike_start_sec,
                        bike_end_sec,
                        arr_sec,
                    } => (
                        stop_idx,
                        arr_sec,
                        CspLabelKind::AccessBubi {
                            start_sec: leave_sec,
                            orig_dock_idx,
                            dest_dock_idx,
                            bike_dist_m,
                            bike_start_sec,
                            bike_end_sec,
                            walk_to_m,
                            walk_from_m,
                        },
                    ),
                };

                if arr_sec >= iter_horizon {
                    continue;
                }
                // Strict Range-RAPTOR pruning: only seed if strictly earlier than any later departure!
                if arr_sec < best_arr[0][stop_idx] {
                    best_arr[0][stop_idx] = arr_sec;
                    let lid = arena.len() as u32;
                    arena.push(CspLabel {
                        stop_idx,
                        arr_sec,
                        used_bubi: s.uses_bubi,
                        kind: lbl_kind,
                    });
                    round_label[0][stop_idx] = lid;
                    round_label_stamp[0][stop_idx] = iter_stamp;
                    if marked_stamp[stop_idx] != iter_stamp {
                        marked_stamp[stop_idx] = iter_stamp;
                        marked_list.push(stop_idx);
                    }
                }
            }

            if marked_list.is_empty() {
                continue;
            }

            // Track best destination hit found at THIS `leave_sec`
            let mut best_hit_this_iter: Option<(
                i32,  // final_arr
                u8,   // transfers
                bool, // uses_bubi
                u32,  // label_id
                i32,  // egress_walk_m
                Option<(u32, u32, i32, i32, i32, i32, i32)>,
            )> = None;

            // Rounds 1..=3
            for round in 1usize..=3 {
                if marked_list.is_empty() {
                    break;
                }
                cur_stamp = cur_stamp.wrapping_add(1);
                let q_stamp = cur_stamp;
                pat_queue.clear();

                for &s_idx in &marked_list {
                    if s_idx < base_stop_count {
                        let s0 = self.stop_pattern_offset[s_idx] as usize;
                        let s1 = self.stop_pattern_offset[s_idx + 1] as usize;
                        for k in s0..s1 {
                            let pid = self.stop_pattern_id[k] as usize;
                            let pos = self.stop_pattern_pos[k];
                            if pat_stamp[pid] != q_stamp {
                                pat_stamp[pid] = q_stamp;
                                pat_pos[pid] = pos;
                                pat_queue.push(pid);
                            } else if pos < pat_pos[pid] {
                                pat_pos[pid] = pos;
                            }
                        }
                    }
                    if let Some(extra) = ctx.reg_stop_patterns.get(&s_idx) {
                        for &(pid, pos) in extra {
                            if pat_stamp[pid] != q_stamp {
                                pat_stamp[pid] = q_stamp;
                                pat_pos[pid] = pos;
                                pat_queue.push(pid);
                            } else if pos < pat_pos[pid] {
                                pat_pos[pid] = pos;
                            }
                        }
                    }
                }

                cur_stamp = cur_stamp.wrapping_add(1);
                let nm_stamp = cur_stamp;
                next_marked_list.clear();

                let mut consider_dest = |arena_ref: &[CspLabel], lid: u32, best_dest: &mut i32| {
                    let lbl = arena_ref[lid as usize];
                    let transfers = (round - 1) as u8;
                    if let Some(&w_dist) = ctx.dest_walk_map.get(&lbl.stop_idx) {
                        let e_sec = (w_dist as f64 / walk_mps).round() as i32;
                        let arr = lbl.arr_sec + e_sec;
                        let dur = arr - leave_sec;
                        let beaten_walk = direct_walk_dur_opt.is_some_and(|wd| dur >= wd);
                        let beaten_bubi = lbl.used_bubi
                            && direct_bubi_dur_opt.is_some_and(|bd| dur >= bd - 90);
                        if !beaten_walk && !beaten_bubi && arr < *best_dest {
                            *best_dest = arr;
                            best_hit_this_iter =
                                Some((arr, transfers, lbl.used_bubi, lid, w_dist, None));
                        }
                    }
                    if allow_bubi && !lbl.used_bubi {
                        if let Some((d_dock_idx, d_walk_m)) = ctx.dest_bubi {
                            let (s_lat, s_lon) = get_stop_lat_lon(lbl.stop_idx);
                            if is_in_budapest(s_lat, s_lon) {
                                let d_dest = haversine_m(s_lat, s_lon, req.dest_lat, req.dest_lon);
                                if (1200.0..=7000.0).contains(&d_dest) {
                                    let near_hit = *stop_bubi_memo
                                        .entry(lbl.stop_idx)
                                        .or_insert_with(|| {
                                            self.find_nearest_bubi(s_lat, s_lon, 320.0, true, false)
                                        });
                                    if let Some((o_dock_idx, w_to_m)) = near_hit {
                                        if o_dock_idx != d_dock_idx {
                                            let o_d = &self.bubi_docks[o_dock_idx as usize];
                                            let d_d = &self.bubi_docks[d_dock_idx as usize];
                                            let bike_dist =
                                                (haversine_m(o_d.lat, o_d.lon, d_d.lat, d_d.lon)
                                                    * 1.24)
                                                    .round()
                                                    as i32;
                                            let w_to_s = (w_to_m as f64 / walk_mps).round() as i32;
                                            let bike_s =
                                                (bike_dist as f64 / bike_mps).round() as i32 + 50;
                                            let w_from_s =
                                                (d_walk_m as f64 / walk_mps).round() as i32;
                                            let bs = lbl.arr_sec + w_to_s;
                                            let be = bs + bike_s;
                                            let arr = be + w_from_s;
                                            let dur = arr - leave_sec;
                                            let beaten_walk =
                                                direct_walk_dur_opt.is_some_and(|wd| dur >= wd);
                                            let beaten_bubi = direct_bubi_dur_opt
                                                .is_some_and(|bd| dur >= bd - 90);
                                            if !beaten_walk && !beaten_bubi && arr < *best_dest {
                                                *best_dest = arr;
                                                best_hit_this_iter = Some((
                                                    arr,
                                                    transfers,
                                                    true,
                                                    lid,
                                                    w_to_m + d_walk_m,
                                                    Some((
                                                        o_dock_idx,
                                                        d_dock_idx,
                                                        bike_dist,
                                                        bs,
                                                        be,
                                                        w_to_m,
                                                        d_walk_m,
                                                    )),
                                                ));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                };

                // Scan patterns
                for &pid in &pat_queue {
                    let start_pos = pat_pos[pid] as usize;
                    let cur_bound = iter_horizon.min(best_dest_arr);

                    if pid < base_pat_count {
                        let pat = &self.patterns[pid];
                        let s_len = pat.stop_count;
                        let t_len = pat.trip_count;
                        if t_len == 0 || start_pos + 1 >= s_len {
                            continue;
                        }
                        let mut cur_trip: i32 = -1;
                        let mut cur_bpos: u16 = 0;
                        let mut cur_btime: i32 = 0;
                        let mut cur_prev: u32 = u32::MAX;
                        let mut cur_bubi: bool = false;

                        for pos in start_pos..s_len {
                            let stop_idx = pat.stop_indices[pos] as usize;
                            // 1. Alight
                            if cur_trip >= 0 {
                                let arr_sec = pat.rt_arr[(cur_trip as usize) * s_len + pos];
                                if arr_sec > 0
                                    && arr_sec < cur_bound
                                    && arr_sec < best_arr[round][stop_idx]
                                {
                                    // Propagate upper bound to higher rounds too!
                                    for r in round..=3 {
                                        if arr_sec < best_arr[r][stop_idx] {
                                            best_arr[r][stop_idx] = arr_sec;
                                        }
                                    }
                                    let lid = arena.len() as u32;
                                    arena.push(CspLabel {
                                        stop_idx,
                                        arr_sec,
                                        used_bubi: cur_bubi,
                                        kind: CspLabelKind::BaseTransit {
                                            prev: cur_prev,
                                            pat_idx: pid as u32,
                                            trip_idx: cur_trip as u32,
                                            board_pos: cur_bpos,
                                            alight_pos: pos as u16,
                                            board_time_sec: cur_btime,
                                            route_idx: pat.route_idx,
                                        },
                                    });
                                    round_label[round][stop_idx] = lid;
                                    round_label_stamp[round][stop_idx] = iter_stamp;
                                    if marked_stamp[stop_idx] != nm_stamp {
                                        marked_stamp[stop_idx] = nm_stamp;
                                        next_marked_list.push(stop_idx);
                                    }
                                    consider_dest(&arena, lid, &mut best_dest_arr);
                                }
                            }
                            // 2. Board from previous round ONLY if improved in THIS iteration!
                            if pos + 1 >= s_len
                                || round_label_stamp[round - 1][stop_idx] != iter_stamp
                            {
                                continue;
                            }
                            let prev_id = round_label[round - 1][stop_idx];
                            let prev_lbl = arena[prev_id as usize];
                            let min_board = prev_lbl.arr_sec;
                            let limit = if cur_trip >= 0 { cur_trip as usize } else { t_len };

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
                                if dep >= cur_bound {
                                    break;
                                }
                                cur_trip = t as i32;
                                cur_bpos = pos as u16;
                                cur_btime = dep;
                                cur_prev = prev_id;
                                cur_bubi = prev_lbl.used_bubi;
                                break;
                            }
                        }
                    } else {
                        // Regional trip
                        let rt_idx = pid - base_pat_count;
                        let rt = &req.regional_trips[rt_idx];
                        let s_len = rt.stop_indices.len();
                        if start_pos + 1 >= s_len {
                            continue;
                        }
                        let mut boarded = false;
                        let mut cur_bpos: u16 = 0;
                        let mut cur_btime: i32 = 0;
                        let mut cur_prev: u32 = u32::MAX;
                        let mut cur_bubi: bool = false;

                        for pos in start_pos..s_len {
                            let stop_idx = rt.stop_indices[pos] as usize;
                            if boarded {
                                let arr_sec = rt.rt_arr[pos];
                                if arr_sec > 0
                                    && arr_sec < cur_bound
                                    && arr_sec < best_arr[round][stop_idx]
                                {
                                    for r in round..=3 {
                                        if arr_sec < best_arr[r][stop_idx] {
                                            best_arr[r][stop_idx] = arr_sec;
                                        }
                                    }
                                    let lid = arena.len() as u32;
                                    arena.push(CspLabel {
                                        stop_idx,
                                        arr_sec,
                                        used_bubi: cur_bubi,
                                        kind: CspLabelKind::RegTransit {
                                            prev: cur_prev,
                                            reg_trip_idx: rt_idx as u32,
                                            board_pos: cur_bpos,
                                            alight_pos: pos as u16,
                                            board_time_sec: cur_btime,
                                            route_idx: rt.route_idx,
                                        },
                                    });
                                    round_label[round][stop_idx] = lid;
                                    round_label_stamp[round][stop_idx] = iter_stamp;
                                    if marked_stamp[stop_idx] != nm_stamp {
                                        marked_stamp[stop_idx] = nm_stamp;
                                        next_marked_list.push(stop_idx);
                                    }
                                    consider_dest(&arena, lid, &mut best_dest_arr);
                                }
                            }
                            if !boarded
                                && pos + 1 < s_len
                                && round_label_stamp[round - 1][stop_idx] == iter_stamp
                            {
                                let dep = rt.rt_dep[pos];
                                if dep > 0 && dep < cur_bound {
                                    let prev_id = round_label[round - 1][stop_idx];
                                    let prev_lbl = arena[prev_id as usize];
                                    if dep >= prev_lbl.arr_sec {
                                        boarded = true;
                                        cur_bpos = pos as u16;
                                        cur_btime = dep;
                                        cur_prev = prev_id;
                                        cur_bubi = prev_lbl.used_bubi;
                                    }
                                }
                            }
                        }
                    }
                }

                // Relax footpaths (using transfer_speed_kmh for short transfers <= 450m!)
                if round < 3 {
                    let newly = next_marked_list.clone();
                    let cur_bound = iter_horizon.min(best_dest_arr);
                    for from_stop in newly {
                        if round_label_stamp[round][from_stop] != iter_stamp {
                            continue;
                        }
                        let tid = round_label[round][from_stop];
                        let tl = arena[tid as usize];
                        if !matches!(
                            tl.kind,
                            CspLabelKind::BaseTransit { .. } | CspLabelKind::RegTransit { .. }
                        ) {
                            continue;
                        }

                        let mut relax = |to_stop: usize, dist_m: i32, base_sec: i32| {
                            let speed_sec = if transfer_speed_kmh > walk_kmh + 0.5 && dist_m <= 450
                            {
                                ((dist_m as f64 / xfer_mps).round() as i32 + TRANSFER_PAD_SEC)
                                    .min(base_sec)
                            } else {
                                ((dist_m as f64 / walk_mps).round() as i32 + TRANSFER_PAD_SEC)
                                    .max(base_sec)
                            };
                            let t_sec =
                                ((speed_sec as f32 * req.transfer_pace_factor).round() as i32)
                                    .max(35);
                            let arr_sec = tl.arr_sec + t_sec;
                            if arr_sec >= cur_bound || arr_sec >= best_arr[round][to_stop] {
                                return;
                            }
                            for r in round..=3 {
                                if arr_sec < best_arr[r][to_stop] {
                                    best_arr[r][to_stop] = arr_sec;
                                }
                            }
                            let lid = arena.len() as u32;
                            arena.push(CspLabel {
                                stop_idx: to_stop,
                                arr_sec,
                                used_bubi: tl.used_bubi,
                                kind: CspLabelKind::Transfer {
                                    prev: tid,
                                    from_stop_idx: from_stop,
                                    start_sec: tl.arr_sec,
                                    dist_m,
                                },
                            });
                            round_label[round][to_stop] = lid;
                            round_label_stamp[round][to_stop] = iter_stamp;
                            if marked_stamp[to_stop] != nm_stamp {
                                marked_stamp[to_stop] = nm_stamp;
                                next_marked_list.push(to_stop);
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
                        if let Some(efp) = ctx.extra_fps.get(&from_stop) {
                            for &(to_stop, dist_m, base_sec) in efp {
                                relax(to_stop, dist_m, base_sec);
                            }
                        }
                    }
                }

                std::mem::swap(&mut marked_list, &mut next_marked_list);
            }

            // Reconstruct winning journey for this `leave_sec` (if it strictly improved `best_dest_arr`!)
            if let Some((final_arr, transfers, uses_bubi, lid, egress_walk_m, egress_bubi)) =
                best_hit_this_iter
            {
                let mut chain: Vec<CspLabel> = Vec::with_capacity(8);
                let mut cur = Some(lid);
                while let Some(id) = cur {
                    let n = arena[id as usize];
                    chain.push(n);
                    cur = match n.kind {
                        CspLabelKind::BaseTransit { prev, .. }
                        | CspLabelKind::RegTransit { prev, .. }
                        | CspLabelKind::Transfer { prev, .. } => Some(prev),
                        _ => None,
                    };
                }
                chain.reverse();

                let mut steps: Vec<ReconstructedStep> = Vec::with_capacity(chain.len() + 2);
                let mut routes: Vec<u32> = Vec::new();
                let mut peak_speed_kmh = walk_kmh;
                let mut actual_leave_sec = leave_sec;

                for i in 0..chain.len() {
                    let n = chain[i];
                    let next_board = chain.get(i + 1).and_then(|nx| match nx.kind {
                        CspLabelKind::BaseTransit { board_time_sec, .. }
                        | CspLabelKind::RegTransit { board_time_sec, .. } => Some(board_time_sec),
                        _ => None,
                    });

                    match n.kind {
                        CspLabelKind::AccessWalk {
                            start_sec,
                            walk_m,
                            speed_kmh,
                        } => {
                            let target_b = next_board.unwrap_or(n.arr_sec);
                            // Compute latest leave at preferred walk speed; only use faster speed if clamped at now!
                            let normal_dur = ((walk_m as f64 / walk_mps).round() as i32).max(15);
                            let normal_leave = target_b - normal_dur - BOARD_PAD_SEC;
                            let (chosen_leave, chosen_speed) = if normal_leave >= req.now_epoch_sec
                            {
                                (normal_leave.max(start_sec), walk_kmh)
                            } else {
                                let avail = (target_b - req.now_epoch_sec - BOARD_PAD_SEC).max(10);
                                let req_spd = (((walk_m as f64) / (avail as f64)) * 3.6) as f32;
                                (req.now_epoch_sec, req_spd.max(walk_kmh).max(speed_kmh))
                            };
                            actual_leave_sec = chosen_leave;
                            if chosen_speed > peak_speed_kmh {
                                peak_speed_kmh = chosen_speed;
                            }
                            let eff_dur = ((walk_m as f64 / ((chosen_speed as f64) / 3.6)).round()
                                as i32)
                                .max(15);
                            steps.push(ReconstructedStep::AccessWalk {
                                stop_idx: n.stop_idx as i32,
                                start_sec: chosen_leave,
                                end_sec: target_b.min(chosen_leave + eff_dur),
                                dist_m: walk_m,
                                speed_kmh: chosen_speed,
                            });
                        }
                        CspLabelKind::AccessBubi {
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
                            let ideal_s = start_sec
                                .max(req.now_epoch_sec)
                                .max(target_b - (w_to_s + bike_dur + w_from_s + 25));
                            actual_leave_sec = ideal_s;
                            let bs = ideal_s + w_to_s;
                            let be = bs + bike_dur;
                            steps.push(ReconstructedStep::AccessBubi {
                                stop_idx: n.stop_idx as i32,
                                orig_dock_idx,
                                dest_dock_idx,
                                start_sec: ideal_s,
                                bike_start_sec: bs,
                                bike_end_sec: be,
                                end_sec: target_b.min(be + w_from_s),
                                bike_dist_m,
                                walk_to_m,
                                walk_from_m,
                            });
                        }
                        CspLabelKind::BaseTransit {
                            pat_idx,
                            trip_idx,
                            board_pos,
                            alight_pos,
                            route_idx,
                            ..
                        } => {
                            routes.push(route_idx);
                            steps.push(ReconstructedStep::BaseTransit {
                                pat_idx,
                                trip_idx,
                                board_pos,
                                alight_pos,
                            });
                        }
                        CspLabelKind::RegTransit {
                            reg_trip_idx,
                            board_pos,
                            alight_pos,
                            route_idx,
                            ..
                        } => {
                            routes.push(route_idx);
                            steps.push(ReconstructedStep::RegionalTransit {
                                reg_trip_idx,
                                board_pos,
                                alight_pos,
                            });
                        }
                        CspLabelKind::Transfer {
                            from_stop_idx,
                            start_sec,
                            dist_m,
                            ..
                        } => {
                            let target_b = next_board.unwrap_or(n.arr_sec);
                            let avail = (target_b - start_sec - TRANSFER_PAD_SEC).max(15);
                            let raw_xfer_kmh = (((dist_m as f64) / (avail as f64)) * 3.6) as f32;
                            let req_xfer_kmh = if transfer_speed_kmh <= walk_kmh + 0.5 {
                                raw_xfer_kmh.min(walk_kmh)
                            } else {
                                raw_xfer_kmh
                            };
                            if req_xfer_kmh > peak_speed_kmh {
                                peak_speed_kmh = req_xfer_kmh;
                            }
                            let eff_spd_mps = (req_xfer_kmh.max(walk_kmh) as f64) / 3.6;
                            let dur = ((dist_m as f64 / eff_spd_mps).round() as i32).max(20);
                            steps.push(ReconstructedStep::Transfer {
                                from_stop_idx: from_stop_idx as i32,
                                to_stop_idx: n.stop_idx as i32,
                                start_sec,
                                end_sec: target_b.min(start_sec + dur),
                                dist_m,
                            });
                        }
                    }
                }

                let last = chain[chain.len() - 1];
                if let Some((o_d, d_d, bike_dist, bs, be, w_to, w_from)) = egress_bubi {
                    steps.push(ReconstructedStep::EgressBubi {
                        from_stop_idx: last.stop_idx as i32,
                        orig_dock_idx: o_d,
                        dest_dock_idx: d_d,
                        start_sec: last.arr_sec,
                        bike_start_sec: bs,
                        bike_end_sec: be,
                        end_sec: final_arr,
                        bike_dist_m: bike_dist,
                        walk_to_m: w_to,
                        walk_from_m: w_from,
                    });
                } else {
                    steps.push(ReconstructedStep::EgressWalk {
                        from_stop_idx: last.stop_idx as i32,
                        start_sec: last.arr_sec,
                        end_sec: final_arr,
                        dist_m: egress_walk_m,
                    });
                }

                results.push(RawCandidate {
                    leave_sec: actual_leave_sec.max(req.now_epoch_sec),
                    arrival_sec: final_arr,
                    peak_walk_speed_kmh: peak_speed_kmh,
                    uses_bubi,
                    transfers,
                    steps,
                    routes,
                });
            }
        }

        results
    }
}

/// Exact strict monotonic dominance filter:
/// Sorts by leave_sec DESC, then arrival_sec ASC, peak_walk_speed ASC, uses_bubi ASC, transfers ASC.
/// Keeps a candidate ONLY if its arrival_sec is STRICTLY earlier than every later departure!
/// Returns solutions strictly ordered ascending by leave_sec (and strictly ascending by arrival_sec).
fn filter_strict_monotonic(mut cands: Vec<RawCandidate>) -> Vec<RawCandidate> {
    cands.sort_by(|a, b| {
        b.leave_sec
            .cmp(&a.leave_sec)
            .then_with(|| a.arrival_sec.cmp(&b.arrival_sec))
            .then_with(|| a.peak_walk_speed_kmh.total_cmp(&b.peak_walk_speed_kmh))
            .then_with(|| a.uses_bubi.cmp(&b.uses_bubi))
            .then_with(|| a.transfers.cmp(&b.transfers))
    });

    let mut kept = Vec::with_capacity(cands.len());
    let mut min_arr_seen = i32::MAX;

    for c in cands {
        if c.arrival_sec < min_arr_seen {
            min_arr_seen = c.arrival_sec;
            kept.push(c);
        }
    }

    kept.reverse();
    kept
}

// ============================================================================
// Automated Unit + Randomized Stress Tests for the Strict Monotonicity Invariant
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::raptor::{BasePattern, BubiDock};

    fn make_synthetic_engine() -> RaptorEngine {
        // Build a synthetic Budapest-like corridor with express overtaking locals,
        // tight sprint-unlock transfers, and Bubi shortcuts!
        let mut engine = RaptorEngine::new();
        // Stops along a corridor:
        // 0: Origin Stop A (47.4979, 19.0540)
        // 1: Origin Stop B (47.4955, 19.0540) ~270m south
        // 2: Mid Hub       (47.4820, 19.0400)
        // 3: Mid Hub Track (47.4808, 19.0410) ~150m transfer from 2
        // 4: Dest Stop     (47.4644, 19.0207)
        let lats = vec![47.4979, 47.4955, 47.4820, 47.4808, 47.4644];
        let lons = vec![19.0540, 19.0540, 19.0400, 19.0410, 19.0207];

        let base_t = 1_700_000_000_i32;

        // Pattern 0: Slow local bus 0 -> 2 -> 4 (takes 30m, every 10m)
        let mut p0_arr = Vec::new();
        let mut p0_dep = Vec::new();
        for k in 0..12 {
            let d0 = base_t + k * 600 + 120;
            p0_arr.extend_from_slice(&[d0, d0 + 900, d0 + 1800]);
            p0_dep.extend_from_slice(&[d0, d0 + 900, d0 + 1800]);
        }
        let pat0 = BasePattern {
            route_idx: 1,
            stop_count: 3,
            trip_count: 12,
            stop_indices: vec![0, 2, 4],
            sched_arr: p0_arr.clone(),
            sched_dep: p0_dep.clone(),
            rt_arr: p0_arr,
            rt_dep: p0_dep,
            trip_rt_mask: vec![0; 12],
        };

        // Pattern 1: Fast express bus 1 -> 4 (leaves 3m LATER than local, arrives 10m EARLIER — overtakes local!)
        let mut p1_arr = Vec::new();
        let mut p1_dep = Vec::new();
        for k in 0..8 {
            let d0 = base_t + k * 900 + 300;
            p1_arr.extend_from_slice(&[d0, d0 + 720]);
            p1_dep.extend_from_slice(&[d0, d0 + 720]);
        }
        let pat1 = BasePattern {
            route_idx: 2,
            stop_count: 2,
            trip_count: 8,
            stop_indices: vec![1, 4],
            sched_arr: p1_arr.clone(),
            sched_dep: p1_dep.clone(),
            rt_arr: p1_arr,
            rt_dep: p1_dep,
            trip_rt_mask: vec![0; 8],
        };

        // Pattern 2: Express train 3 -> 4 (only 5m ride — reachable via tight transfer from stop 2!)
        let mut p2_arr = Vec::new();
        let mut p2_dep = Vec::new();
        for k in 0..10 {
            let d0 = base_t + k * 600 + 1110; // tight 90s gap after local arrives at stop 2!
            p2_arr.extend_from_slice(&[d0, d0 + 300]);
            p2_dep.extend_from_slice(&[d0, d0 + 300]);
        }
        let pat2 = BasePattern {
            route_idx: 3,
            stop_count: 2,
            trip_count: 10,
            stop_indices: vec![3, 4],
            sched_arr: p2_arr.clone(),
            sched_dep: p2_dep.clone(),
            rt_arr: p2_arr,
            rt_dep: p2_dep,
            trip_rt_mask: vec![0; 10],
        };

        // Footpaths: 2 <-> 3 (190m, base_sec=165s at normal walk -> tight jog catches Pattern 2!)
        let fp_off = vec![0, 0, 0, 1, 2, 2];
        let fp_to = vec![3, 2];
        let fp_dist = vec![190i16, 190i16];
        let fp_sec = vec![165i16, 165i16];

        engine.load_base(
            lats,
            lons,
            vec![pat0, pat1, pat2],
            fp_off,
            fp_to,
            fp_dist,
            fp_sec,
            vec![(47.4808, 19.0410)],
        );
        engine.update_bubi(vec![
            BubiDock {
                lat: 47.4976,
                lon: 19.0542,
                bikes: 8,
                docks: 10,
            },
            BubiDock {
                lat: 47.4810,
                lon: 19.0411,
                bikes: 5,
                docks: 12,
            },
            BubiDock {
                lat: 47.4646,
                lon: 19.0209,
                bikes: 4,
                docks: 15,
            },
        ]);
        engine
    }

    #[test]
    fn overtaking_express_prunes_slower_local_and_passes_invariant() {
        let engine = make_synthetic_engine();
        let base_t = 1_700_000_000_i32;

        for &allow_bubi in &[false, true] {
            for &max_speed in &[5.0_f32, 9.0_f32, 13.5_f32] {
                let out = engine.solve_csp(&CspRequest {
                    start_lat: 47.4979,
                    start_lon: 19.0540,
                    dest_lat: 47.4644,
                    dest_lon: 19.0207,
                    now_epoch_sec: base_t,
                    horizon_sec: 5400,
                    walk_speed_kmh: 5.0,
                    max_speed_kmh: max_speed,
                    bike_speed_kmh: 17.5,
                    transfer_pace_factor: 1.0,
                    allow_bubi,
                    regional_stop_lats: Vec::new(),
                    regional_stop_lons: Vec::new(),
                    regional_trips: Vec::new(),
                });

                assert!(
                    out.invariant_ok && verify_strict_monotonic_invariant(&out.solutions),
                    "Invariant failed for allow_bubi={allow_bubi}, max_speed={max_speed}"
                );
                assert!(!out.solutions.is_empty());
                for s in &out.solutions {
                    if !allow_bubi {
                        assert!(!s.uses_bubi, "Bubi route returned when allow_bubi=false");
                    }
                    assert!(
                        s.peak_walk_speed_kmh <= max_speed + 0.35,
                        "Route speed {} exceeded max_speed {}",
                        s.peak_walk_speed_kmh,
                        max_speed
                    );
                    assert!(s.leave_sec >= base_t);
                    assert!(s.arrival_sec > s.leave_sec);
                }
            }
        }
    }

    #[test]
    fn randomized_100_schedules_strictly_pass_no_dominated_route_test() {
        let engine = make_synthetic_engine();
        let base_t = 1_700_000_000_i32;

        // Deterministic LCG sweep across 100 varied start timestamps, speeds, and Bubi settings
        let mut seed: u64 = 0x5EED_CAFE_1234;
        for iter in 0..100 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let offset = ((seed >> 16) % 2400) as i32;
            let allow_bubi = (seed & 1) == 1;
            let max_speed = match (seed >> 2) % 3 {
                0 => 5.0,
                1 => 9.0,
                _ => 13.5,
            };

            let out = engine.solve_csp(&CspRequest {
                start_lat: 47.4979,
                start_lon: 19.0540,
                dest_lat: 47.4644,
                dest_lon: 19.0207,
                now_epoch_sec: base_t + offset,
                horizon_sec: 3600,
                walk_speed_kmh: 5.0,
                max_speed_kmh: max_speed,
                bike_speed_kmh: 17.5,
                transfer_pace_factor: 1.0,
                allow_bubi,
                regional_stop_lats: Vec::new(),
                regional_stop_lons: Vec::new(),
                regional_trips: Vec::new(),
            });

            assert!(
                verify_strict_monotonic_invariant(&out.solutions),
                "Failed invariant on iter={iter} offset={offset} bubi={allow_bubi} max_speed={max_speed}"
            );
        }
    }

    #[test]
    fn enabling_bubi_never_loses_undominated_transit_departures() {
        let engine = make_synthetic_engine();
        let base_t = 1_700_000_000_i32;

        let no_bubi = engine.solve_csp(&CspRequest {
            start_lat: 47.4979,
            start_lon: 19.0540,
            dest_lat: 47.4644,
            dest_lon: 19.0207,
            now_epoch_sec: base_t,
            horizon_sec: 5400,
            walk_speed_kmh: 5.0,
            max_speed_kmh: 5.0,
            bike_speed_kmh: 17.5,
            transfer_pace_factor: 1.0,
            allow_bubi: false,
            regional_stop_lats: Vec::new(),
            regional_stop_lons: Vec::new(),
            regional_trips: Vec::new(),
        });

        let with_bubi = engine.solve_csp(&CspRequest {
            start_lat: 47.4979,
            start_lon: 19.0540,
            dest_lat: 47.4644,
            dest_lon: 19.0207,
            now_epoch_sec: base_t,
            horizon_sec: 5400,
            walk_speed_kmh: 5.0,
            max_speed_kmh: 5.0,
            bike_speed_kmh: 17.5,
            transfer_pace_factor: 1.0,
            allow_bubi: true,
            regional_stop_lats: Vec::new(),
            regional_stop_lons: Vec::new(),
            regional_trips: Vec::new(),
        });

        assert!(verify_strict_monotonic_invariant(&no_bubi.solutions));
        assert!(verify_strict_monotonic_invariant(&with_bubi.solutions));

        // Walk-only must never emit speed above walk_speed_kmh
        for s in &no_bubi.solutions {
            assert!(
                s.peak_walk_speed_kmh <= 5.05,
                "Normal walk exceeded 5.0 km/h: {}",
                s.peak_walk_speed_kmh
            );
        }

        // Every no-Bubi solution must either survive in with_bubi or be weakly dominated by one in with_bubi
        for nb in &no_bubi.solutions {
            let covered = with_bubi
                .solutions
                .iter()
                .any(|wb| wb.leave_sec >= nb.leave_sec && wb.arrival_sec <= nb.arrival_sec);
            assert!(
                covered,
                "Enabling Bubi dropped undominated transit departure leave={} arr={}",
                nb.leave_sec,
                nb.arrival_sec
            );
        }
    }
}
