import { Schema } from "effect";

export const PlaceSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  shortName: Schema.String,
  address: Schema.optional(Schema.String),
  lat: Schema.Number,
  lon: Schema.Number,
});
export type Place = typeof PlaceSchema.Type;

export const TransitModeSchema = Schema.Literals([
  "WALK",
  "RUN",
  "BIKE_SHARE",
  "BUS",
  "TRAM",
  "SUBWAY",
  "RAIL",
  "COACH",
  "SUBURBAN_RAILWAY",
]);
export type TransitMode = typeof TransitModeSchema.Type;

export const RouteTagSchema = Schema.Literals([
  "RUN_UNLOCK",
  "BUBI_EXPRESS",
  "DELAY_RESCUE",
  "DIRECT_COACH",
  "FASTEST",
  "MOST_RELIABLE",
  "RAIN_SHIELD",
  "RESERVATION_REQUIRED",
  "LEAST_WALK",
  "NO_RESERVATION",
]);
export type RouteTag = typeof RouteTagSchema.Type;

export const GeoPointSchema = Schema.Struct({
  lat: Schema.Number,
  lon: Schema.Number,
  accuracyMeters: Schema.optional(Schema.Number),
  speedMps: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type GeoPoint = typeof GeoPointSchema.Type;

export const UserProfileSchema = Schema.Struct({
  walkSpeedKmh: Schema.Number,
  jogSpeedKmh: Schema.Number,
  maxSprintKmh: Schema.Number,
  bikeSpeedKmh: Schema.Number,
  allowBubi: Schema.Boolean,
  allowRunUnlocks: Schema.Boolean,
  preferNoReservation: Schema.Boolean,
  rainShield: Schema.Boolean,
  /** Multiplier on physical transfer times (0.7 fast mover .. 1.4 relaxed). */
  transferPaceFactor: Schema.Number,
  /** Hungarian national pass (Országbérlet — covers BKK, Volán, non-IC MÁV rail; IC only pays seat reservation). */
  hasHungaryPass: Schema.Boolean,
  /** Student card / Youth 50% fare discount (Diák / 14–25). */
  hasStudentCard: Schema.Boolean,
});
export type UserProfile = typeof UserProfileSchema.Type;

export const DEFAULT_USER_PROFILE: UserProfile = {
  walkSpeedKmh: 5.0,
  jogSpeedKmh: 9.0,
  maxSprintKmh: 13.5,
  bikeSpeedKmh: 17.5,
  allowBubi: true,
  allowRunUnlocks: true,
  preferNoReservation: false,
  rainShield: false,
  transferPaceFactor: 1.0,
  hasHungaryPass: false,
  hasStudentCard: false,
};

export const BubiLegInfoSchema = Schema.Struct({
  originDockId: Schema.String,
  originDockName: Schema.String,
  originBikesAvailable: Schema.Number,
  destDockId: Schema.String,
  destDockName: Schema.String,
  destDocksAvailable: Schema.Number,
  walkToDockMeters: Schema.Number,
  walkFromDockMeters: Schema.Number,
});
export type BubiLegInfo = typeof BubiLegInfoSchema.Type;

export const LiveVehicleSummarySchema = Schema.Struct({
  vehicleId: Schema.String,
  lat: Schema.Number,
  lon: Schema.Number,
  speedKmh: Schema.NullOr(Schema.Number),
  heading: Schema.NullOr(Schema.Number),
  status: Schema.NullOr(Schema.String),
  distanceToBoardMeters: Schema.NullOr(Schema.Number),
  isStalled: Schema.Boolean,
  stalledSeconds: Schema.Number,
  lastUpdatedMs: Schema.Number,
});
export type LiveVehicleSummary = typeof LiveVehicleSummarySchema.Type;

export const CorridorLegSchema = Schema.Struct({
  mode: TransitModeSchema,
  startTimeMs: Schema.Number,
  endTimeMs: Schema.Number,
  durationSec: Schema.Number,
  distanceMeters: Schema.Number,
  realTime: Schema.Boolean,
  dataSource: Schema.Literals(["bkk", "emma", "bubi", "valhalla", "computed"]),
  departureDelaySec: Schema.Number,
  arrivalDelaySec: Schema.Number,
  fromName: Schema.String,
  fromStopId: Schema.NullOr(Schema.String),
  fromLat: Schema.Number,
  fromLon: Schema.Number,
  fromPlatform: Schema.NullOr(Schema.String),
  toName: Schema.String,
  toStopId: Schema.NullOr(Schema.String),
  toLat: Schema.Number,
  toLon: Schema.Number,
  toPlatform: Schema.NullOr(Schema.String),
  displayLine: Schema.String,
  headsign: Schema.NullOr(Schema.String),
  trainNumber: Schema.NullOr(Schema.String),
  tripId: Schema.NullOr(Schema.String),
  agencyName: Schema.NullOr(Schema.String),
  badgeBg: Schema.String,
  badgeFg: Schema.String,
  requiredSpeedKmh: Schema.NullOr(Schema.Number),
  bubi: Schema.NullOr(BubiLegInfoSchema),
  liveVehicle: Schema.NullOr(LiveVehicleSummarySchema),
  /** Google-encoded polyline (precision 5) for true street/rail geometry on the live map. */
  geometry: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CorridorLeg = typeof CorridorLegSchema.Type;

export const TransferAnalysisSchema = Schema.Struct({
  atHubName: Schema.String,
  fromLine: Schema.String,
  toLine: Schema.String,
  walkMeters: Schema.Number,
  requiredTransferSec: Schema.Number,
  availableGapSec: Schema.Number,
  slackSec: Schema.Number,
  catchProbability: Schema.Number,
  reliabilitySource: Schema.Literals(["empirical", "prior"]),
  sampleCount: Schema.Number,
  riskLevel: Schema.Literals(["safe", "tight", "risky", "critical"]),
  note: Schema.String,
});
export type TransferAnalysis = typeof TransferAnalysisSchema.Type;

export const BailoutOptionSchema = Schema.Struct({
  ifMissedAtHub: Schema.String,
  missedLine: Schema.String,
  fallbackLine: Schema.String,
  fallbackPlatform: Schema.NullOr(Schema.String),
  fallbackDepartureMs: Schema.Number,
  fallbackArrivalMs: Schema.Number,
  delayMinutesVsOriginal: Schema.Number,
  waitMinutes: Schema.Number,
  summary: Schema.String,
});
export type BailoutOption = typeof BailoutOptionSchema.Type;

export const CorridorItinerarySchema = Schema.Struct({
  id: Schema.String,
  legs: Schema.Array(CorridorLegSchema),
  startTimeMs: Schema.Number,
  endTimeMs: Schema.Number,
  durationSec: Schema.Number,
  totalWalkMeters: Schema.Number,
  totalBikeMeters: Schema.Number,
  transfers: Schema.Number,
  transferAnalyses: Schema.Array(TransferAnalysisSchema),
  overallReliability: Schema.Number,
  minCatchProbability: Schema.Number,
  bailouts: Schema.Array(BailoutOptionSchema),
  tags: Schema.Array(RouteTagSchema),
  fareHuf: Schema.NullOr(Schema.Number),
  fareLabel: Schema.NullOr(Schema.String),
  coveredByPass: Schema.Boolean,
  reservationRequired: Schema.Boolean,
  fullness: Schema.NullOr(Schema.String),
  weatherPenalty: Schema.Number,
  requiredAccessSpeedKmh: Schema.Number,
  runUnlockSavingsMin: Schema.NullOr(Schema.Number),
  paretoOptimal: Schema.Boolean,
  score: Schema.Number,
  source: Schema.Literals(["custom-engine", "hybrid-engine"]),
});
export type CorridorItinerary = typeof CorridorItinerarySchema.Type;

export const BubiDockStatusSchema = Schema.Struct({
  stationId: Schema.String,
  name: Schema.String,
  areaLabel: Schema.String,
  lat: Schema.Number,
  lon: Schema.Number,
  bikesAvailable: Schema.Number,
  docksAvailable: Schema.Number,
  walkMeters: Schema.Number,
  lastUpdatedMs: Schema.Number,
});
export type BubiDockStatus = typeof BubiDockStatusSchema.Type;

export const LocationWeatherSchema = Schema.Struct({
  locationName: Schema.String,
  tempC: Schema.Number,
  precipMm: Schema.Number,
  precipProbPct: Schema.Number,
  windKmh: Schema.Number,
  isRaining: Schema.Boolean,
  conditionLabel: Schema.String,
});
export type LocationWeather = typeof LocationWeatherSchema.Type;

export const WeatherSnapshotSchema = Schema.Struct({
  origin: LocationWeatherSchema,
  destination: LocationWeatherSchema,
  fetchedAtMs: Schema.Number,
});
export type WeatherSnapshot = typeof WeatherSnapshotSchema.Type;

export const CorridorAlertSchema = Schema.Struct({
  id: Schema.String,
  source: Schema.Literals(["bkk", "emma"]),
  header: Schema.String,
  description: Schema.String,
  affectedLines: Schema.Array(Schema.String),
});
export type CorridorAlert = typeof CorridorAlertSchema.Type;

export const VehicleAnomalySchema = Schema.Struct({
  vehicleId: Schema.String,
  line: Schema.String,
  agency: Schema.String,
  mode: Schema.String,
  headsign: Schema.NullOr(Schema.String),
  lat: Schema.Number,
  lon: Schema.Number,
  stalledSeconds: Schema.Number,
  detectedAtMs: Schema.Number,
});
export type VehicleAnomaly = typeof VehicleAnomalySchema.Type;

export const VehicleMarkerSchema = Schema.Struct({
  vehicleId: Schema.String,
  source: Schema.Literals(["bkk", "emma"]),
  agency: Schema.String,
  mode: Schema.String,
  line: Schema.String,
  headsign: Schema.NullOr(Schema.String),
  tripId: Schema.NullOr(Schema.String),
  lat: Schema.Number,
  lon: Schema.Number,
  speedKmh: Schema.NullOr(Schema.Number),
  heading: Schema.NullOr(Schema.Number),
  status: Schema.NullOr(Schema.String),
  lastUpdatedMs: Schema.Number,
  isStalled: Schema.Boolean,
  stalledSeconds: Schema.Number,
});
export type VehicleMarker = typeof VehicleMarkerSchema.Type;

export const FeedHealthSchema = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["ok", "degraded", "error", "disabled", "booting"]),
  lastSuccessMs: Schema.NullOr(Schema.Number),
  latencyMs: Schema.NullOr(Schema.Number),
  itemCount: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
export type FeedHealth = typeof FeedHealthSchema.Type;

export const DelayStatSchema = Schema.Struct({
  line: Schema.String,
  agency: Schema.String,
  stopId: Schema.String,
  sampleCount: Schema.Number,
  avgDelaySec: Schema.Number,
  p90DelaySec: Schema.Number,
  onTimeRate: Schema.Number,
});
export type DelayStat = typeof DelayStatSchema.Type;

export const AppPublicConfigSchema = Schema.Struct({
  defaultOrigin: PlaceSchema,
  defaultDestination: PlaceSchema,
  savedPresets: Schema.Array(PlaceSchema),
  bkkRealtimeEnabled: Schema.Boolean,
});
export type AppPublicConfig = typeof AppPublicConfigSchema.Type;

export const GeocodeResponseSchema = Schema.Struct({
  query: Schema.String,
  results: Schema.Array(PlaceSchema),
});
export type GeocodeResponse = typeof GeocodeResponseSchema.Type;

export const CorridorStatusResponseSchema = Schema.Struct({
  updatedAtMs: Schema.Number,
  activeOrigin: PlaceSchema,
  activeDestination: PlaceSchema,
  feeds: Schema.Array(FeedHealthSchema),
  weather: Schema.NullOr(WeatherSnapshotSchema),
  bubiDocks: Schema.Array(BubiDockStatusSchema),
  vehicleCount: Schema.Number,
  activeTripCount: Schema.Number,
  telemetrySamples: Schema.Number,
  alerts: Schema.Array(CorridorAlertSchema),
  anomalies: Schema.Array(VehicleAnomalySchema),
});
export type CorridorStatusResponse = typeof CorridorStatusResponseSchema.Type;

export const RoutePlanRequestSchema = Schema.Struct({
  origin: PlaceSchema,
  destination: PlaceSchema,
  mode: Schema.Literals(["live", "depart", "arrive"]),
  /** Local Europe/Budapest ISO timestamp (e.g. 2026-12-24T07:30:00) when mode != live. */
  targetTimeIso: Schema.optional(Schema.NullOr(Schema.String)),
  /** Optional live GPS coordinates. */
  gps: Schema.optional(Schema.NullOr(GeoPointSchema)),
  profile: Schema.optional(UserProfileSchema),
});
export type RoutePlanRequest = typeof RoutePlanRequestSchema.Type;

export const EngineModeSchema = Schema.Literals([
  "rust-raptor",
  "rust-raptor+regional",
  "rust-raptor-cached",
  "local-raptor",
  "local-raptor+regional",
  "emma-fallback",
]);
export type EngineMode = typeof EngineModeSchema.Type;

export const EngineStatsSchema = Schema.Struct({
  computeMs: Schema.Number,
  tripsEvaluated: Schema.Number,
  candidatesGenerated: Schema.Number,
  bkkOverlayTrips: Schema.Number,
  bubiConsidered: Schema.Boolean,
  graphAgeSec: Schema.Number,
  engineMode: Schema.optional(EngineModeSchema),
  raptorMs: Schema.optional(Schema.Number),
  localStopsCount: Schema.optional(Schema.Number),
  localTripsCount: Schema.optional(Schema.Number),
  rtPatchedTrips: Schema.optional(Schema.Number),
  regionalTripsHydrated: Schema.optional(Schema.Number),
});
export type EngineStats = typeof EngineStatsSchema.Type;

export const JourneyNodeSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["origin", "hub", "destination"]),
  name: Schema.String,
  lat: Schema.Number,
  lon: Schema.Number,
  stage: Schema.Number,
  stopIds: Schema.Array(Schema.String),
  earliestArrivalMs: Schema.Number,
  bestDestArrivalMs: Schema.Number,
  outgoingEdgeIds: Schema.Array(Schema.String),
  incomingEdgeIds: Schema.Array(Schema.String),
  bubiDocks: Schema.Array(BubiDockStatusSchema),
});
export type JourneyNode = typeof JourneyNodeSchema.Type;

export const JourneyEdgeSchema = Schema.Struct({
  id: Schema.String,
  fromNodeId: Schema.String,
  toNodeId: Schema.String,
  mode: TransitModeSchema,
  displayLine: Schema.String,
  headsign: Schema.NullOr(Schema.String),
  platform: Schema.NullOr(Schema.String),
  badgeBg: Schema.String,
  badgeFg: Schema.String,
  startTimeMs: Schema.Number,
  boardTimeMs: Schema.Number,
  endTimeMs: Schema.Number,
  durationSec: Schema.Number,
  walkMeters: Schema.Number,
  bikeMeters: Schema.Number,
  realTime: Schema.Boolean,
  dataSource: Schema.Literals(["bkk", "emma", "bubi", "valhalla", "computed"]),
  departureDelaySec: Schema.Number,
  fareHuf: Schema.NullOr(Schema.Number),
  fareLabel: Schema.NullOr(Schema.String),
  coveredByPass: Schema.Boolean,
  reservationRequired: Schema.Boolean,
  requiredSpeedKmh: Schema.Number,
  catchProbability: Schema.NullOr(Schema.Number),
  bestDestArrivalMs: Schema.Number,
  deltaFromBestMin: Schema.Number,
  tags: Schema.Array(RouteTagSchema),
  isOnDemand: Schema.Boolean,
  legs: Schema.Array(CorridorLegSchema),
  liveVehicle: Schema.NullOr(LiveVehicleSummarySchema),
});
export type JourneyEdge = typeof JourneyEdgeSchema.Type;

export const JourneyGraphSchema = Schema.Struct({
  originNodeId: Schema.String,
  destinationNodeId: Schema.String,
  nodes: Schema.Array(JourneyNodeSchema),
  edges: Schema.Array(JourneyEdgeSchema),
  recommendedPathEdgeIds: Schema.Array(Schema.String),
  generatedAtMs: Schema.Number,
});
export type JourneyGraph = typeof JourneyGraphSchema.Type;

export const ForkRequestSchema = Schema.Struct({
  fromPlace: PlaceSchema,
  destination: PlaceSchema,
  /** Epoch ms from which onward departures should be searched (defaults to now). */
  departAfterMs: Schema.optional(Schema.NullOr(Schema.Number)),
  gps: Schema.optional(Schema.NullOr(GeoPointSchema)),
  profile: Schema.optional(UserProfileSchema),
});
export type ForkRequest = typeof ForkRequestSchema.Type;

export const RoutePlanResponseSchema = Schema.Struct({
  origin: PlaceSchema,
  destination: PlaceSchema,
  mode: Schema.Literals(["live", "depart", "arrive"]),
  generatedAtMs: Schema.Number,
  itineraries: Schema.Array(CorridorItinerarySchema),
  graph: JourneyGraphSchema,
  weather: Schema.NullOr(WeatherSnapshotSchema),
  bubiDocks: Schema.Array(BubiDockStatusSchema),
  alerts: Schema.Array(CorridorAlertSchema),
  anomalies: Schema.Array(VehicleAnomalySchema),
  engineStats: EngineStatsSchema,
});
export type RoutePlanResponse = typeof RoutePlanResponseSchema.Type;

export const CorridorStreamEventSchema = Schema.Struct({
  type: Schema.Literals(["snapshot", "heartbeat", "anomaly"]),
  updatedAtMs: Schema.Number,
  activeTripCount: Schema.Number,
  vehicleCount: Schema.Number,
  anomalyCount: Schema.Number,
  bubiOriginBikes: Schema.NullOr(Schema.Number),
  bubiHubDocks: Schema.NullOr(Schema.Number),
});
export type CorridorStreamEvent = typeof CorridorStreamEventSchema.Type;

// ============================================================================
// Exact CSP Schedule Solver Schemas (Variables: leaveTime, walkSpeed, useBubi)
// ============================================================================

export const PaceTierLabelSchema = Schema.Literals(["walk", "brisk", "jog", "sprint"]);
export type PaceTierLabel = typeof PaceTierLabelSchema.Type;

export const ScheduleSolveRequestSchema = Schema.Struct({
  origin: PlaceSchema,
  destination: PlaceSchema,
  /** Start of departure window in epoch ms (defaults to current time). */
  startEpochMs: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Departure horizon in seconds (default 7200 = next 2 hours). */
  horizonSec: Schema.optional(Schema.Number),
  /** Preferred comfortable walking speed in km/h (default 5.0). */
  walkSpeedKmh: Schema.optional(Schema.Number),
  /** Maximum willing speed (km/h) if running/sprinting saves arrival time (e.g. 5.0 / 9.0 / 13.5). */
  maxSpeedKmh: Schema.optional(Schema.Number),
  /** Whether MOL Bubi bike-share is allowed (false when carrying a bag). */
  allowBubi: Schema.optional(Schema.Boolean),
  bikeSpeedKmh: Schema.optional(Schema.Number),
  transferPaceFactor: Schema.optional(Schema.Number),
  hasHungaryPass: Schema.optional(Schema.Boolean),
  hasStudentCard: Schema.optional(Schema.Boolean),
  gps: Schema.optional(Schema.NullOr(GeoPointSchema)),
});
export type ScheduleSolveRequest = typeof ScheduleSolveRequestSchema.Type;

export const ScheduleSolutionSchema = Schema.Struct({
  id: Schema.String,
  leaveTimeMs: Schema.Number,
  arrivalTimeMs: Schema.Number,
  durationSec: Schema.Number,
  peakWalkSpeedKmh: Schema.Number,
  paceLabel: PaceTierLabelSchema,
  usesBubi: Schema.Boolean,
  transfers: Schema.Number,
  totalWalkMeters: Schema.Number,
  totalBikeMeters: Schema.Number,
  savingsVsNormalSec: Schema.Number,
  fareHuf: Schema.NullOr(Schema.Number),
  fareLabel: Schema.NullOr(Schema.String),
  coveredByPass: Schema.Boolean,
  reservationRequired: Schema.Boolean,
  legs: Schema.Array(CorridorLegSchema),
});
export type ScheduleSolution = typeof ScheduleSolutionSchema.Type;

export const ScheduleSolverStatsSchema = Schema.Struct({
  solveMs: Schema.Number,
  computeMs: Schema.Number,
  departureEventsScanned: Schema.Number,
  rawCandidates: Schema.Number,
  prunedDominated: Schema.Number,
  engineMode: EngineModeSchema,
  localStopsCount: Schema.Number,
  rtPatchedTrips: Schema.Number,
  regionalTripsHydrated: Schema.Number,
});
export type ScheduleSolverStats = typeof ScheduleSolverStatsSchema.Type;

export const ScheduleSolveResponseSchema = Schema.Struct({
  origin: PlaceSchema,
  destination: PlaceSchema,
  nowMs: Schema.Number,
  horizonSec: Schema.Number,
  allowBubi: Schema.Boolean,
  walkSpeedKmh: Schema.Number,
  maxSpeedKmh: Schema.Number,
  invariantVerified: Schema.Boolean,
  solutions: Schema.Array(ScheduleSolutionSchema),
  weather: Schema.NullOr(WeatherSnapshotSchema),
  bubiDocks: Schema.Array(BubiDockStatusSchema),
  solverStats: ScheduleSolverStatsSchema,
});
export type ScheduleSolveResponse = typeof ScheduleSolveResponseSchema.Type;
