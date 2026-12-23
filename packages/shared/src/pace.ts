import {
  estimateUrbanWalkMeters,
  formatBudapestTime,
  formatCountdown,
  formatMeters,
  formatPace,
} from "./geo.js";
import type {
  CorridorItinerary,
  CorridorLeg,
  GeoPoint,
  UserProfile,
} from "./schemas.js";
import { DEFAULT_USER_PROFILE } from "./schemas.js";

export type PaceUrgency =
  | "planned"
  | "chill"
  | "walk"
  | "brisk"
  | "run"
  | "sprint"
  | "missed";

export interface PaceAssessment {
  readonly urgency: PaceUrgency;
  readonly headline: string;
  readonly subtext: string;
  readonly requiredKmh: number;
  readonly paceMinPerKm: number | null;
  readonly distanceMeters: number;
  readonly timeUntilDepartureSec: number;
  readonly bufferSec: number;
  readonly usedGps: boolean;
  readonly isBubiFirst: boolean;
  readonly targetStopName: string;
  readonly targetLineName: string;
  readonly targetPlatform: string | null;
  readonly delayBonusNote: string | null;
  readonly tightTransferNote: string | null;
}

const BOARDING_BUFFER_SEC = 20;

export function isAccessLeg(leg: CorridorLeg): boolean {
  return leg.mode === "WALK" || leg.mode === "RUN";
}

export function isTransitLeg(leg: CorridorLeg): boolean {
  return !isAccessLeg(leg) && leg.mode !== "BIKE_SHARE";
}

export function evaluatePace(
  itinerary: CorridorItinerary,
  nowMs: number,
  isLiveMode: boolean,
  liveGps: GeoPoint | null = null,
  profile: UserProfile = DEFAULT_USER_PROFILE,
): PaceAssessment {
  const firstNonWalk = itinerary.legs.find((l) => !isAccessLeg(l));
  const firstTransit = itinerary.legs.find(isTransitLeg);
  const initialWalk = itinerary.legs[0] && isAccessLeg(itinerary.legs[0]) ? itinerary.legs[0] : null;
  const isBubiFirst = firstNonWalk?.mode === "BIKE_SHARE";

  const delayBonusNote = findDelayBonus(itinerary);
  const tightTransferNote = findTightTransfer(itinerary);

  if (!firstNonWalk) {
    return {
      urgency: "walk",
      headline: "WALK ONLY",
      subtext: `${formatMeters(itinerary.totalWalkMeters)} total walk`,
      requiredKmh: profile.walkSpeedKmh,
      paceMinPerKm: 60 / profile.walkSpeedKmh,
      distanceMeters: itinerary.totalWalkMeters,
      timeUntilDepartureSec: 0,
      bufferSec: 0,
      usedGps: false,
      isBubiFirst: false,
      targetStopName: "Destination",
      targetLineName: "Walk",
      targetPlatform: null,
      delayBonusNote,
      tightTransferNote,
    };
  }

  // On-demand Direct MOL Bubi (no scheduled transit departure to catch!)
  if (isBubiFirst && !firstTransit) {
    const bubiLeg = firstNonWalk;
    const walkToDock =
      isLiveMode && liveGps
        ? Math.max(15, estimateUrbanWalkMeters(liveGps.lat, liveGps.lon, bubiLeg.fromLat, bubiLeg.fromLon))
        : bubiLeg.bubi?.walkToDockMeters ?? initialWalk?.distanceMeters ?? 50;
    const bikes = bubiLeg.bubi?.originBikesAvailable ?? 0;
    const docks = bubiLeg.bubi?.destDocksAvailable ?? 0;
    const bikeWord = bikes === 1 ? "bike" : "bikes";
    const dockWord = docks === 1 ? "free dock" : "free docks";

    return {
      urgency: isLiveMode ? "chill" : "planned",
      headline: isLiveMode
        ? `BUBI READY · Leave anytime`
        : `BUBI · Leave ${formatBudapestTime(itinerary.startTimeMs)}`,
      subtext: `${formatMeters(walkToDock)} to ${bubiLeg.fromName} (${bikes} ${bikeWord}) → ${Math.round(bubiLeg.durationSec / 60)}m ride · ${docks} ${dockWord} at dest`,
      requiredKmh: profile.walkSpeedKmh,
      paceMinPerKm: null,
      distanceMeters: walkToDock,
      timeUntilDepartureSec: 0,
      bufferSec: 0,
      usedGps: isLiveMode && liveGps !== null,
      isBubiFirst: true,
      targetStopName: bubiLeg.fromName,
      targetLineName: "MOL Bubi (On-Demand)",
      targetPlatform: null,
      delayBonusNote,
      tightTransferNote,
    };
  }

  // If first mechanized leg is Bubi -> Rail, compute pace to reach the train via Bubi!
  if (isBubiFirst && firstTransit) {
    const bubiLeg = firstNonWalk;
    const trainDepSec = (firstTransit.startTimeMs - nowMs) / 1000;
    const walkToDock = liveGps
      ? Math.max(15, estimateUrbanWalkMeters(liveGps.lat, liveGps.lon, bubiLeg.fromLat, bubiLeg.fromLon))
      : bubiLeg.bubi?.walkToDockMeters ?? 50;
    const walkFromDock = bubiLeg.bubi?.walkFromDockMeters ?? 250;
    const handlingSec = 50;
    const walkTimeSec = (walkToDock + walkFromDock) / (profile.walkSpeedKmh / 3.6);
    const bikeTimeNormalSec = bubiLeg.distanceMeters / (profile.bikeSpeedKmh / 3.6);
    const totalNeededNormalSec = walkTimeSec + bikeTimeNormalSec + handlingSec + BOARDING_BUFFER_SEC;
    const bufferSec = trainDepSec - totalNeededNormalSec;

    const remainingForBikeSec = Math.max(30, trainDepSec - walkTimeSec - handlingSec - BOARDING_BUFFER_SEC);
    const requiredBikeKmh = (bubiLeg.distanceMeters / remainingForBikeSec) * 3.6;
    const bikes = bubiLeg.bubi?.originBikesAvailable ?? 0;
    const docks = bubiLeg.bubi?.destDocksAvailable ?? 0;

    if (!isLiveMode) {
      return {
        urgency: "planned",
        headline: `BUBI · Leave ${formatBudapestTime(itinerary.startTimeMs)}`,
        subtext: `${formatMeters(walkToDock)} to ${bubiLeg.fromName} (${bikes} bikes) → ${firstTransit.displayLine} at ${formatBudapestTime(firstTransit.startTimeMs)}`,
        requiredKmh: profile.bikeSpeedKmh,
        paceMinPerKm: null,
        distanceMeters: walkToDock + bubiLeg.distanceMeters,
        timeUntilDepartureSec: trainDepSec,
        bufferSec,
        usedGps: false,
        isBubiFirst: true,
        targetStopName: bubiLeg.fromName,
        targetLineName: `MOL Bubi → ${firstTransit.displayLine}`,
        targetPlatform: firstTransit.fromPlatform,
        delayBonusNote,
        tightTransferNote,
      };
    }

    if (trainDepSec <= 60 || requiredBikeKmh > 28) {
      return {
        urgency: "missed",
        headline: "TOO LATE FOR BUBI",
        subtext: `${firstTransit.displayLine} leaves in ${formatCountdown(trainDepSec)} — needs ${requiredBikeKmh.toFixed(1)} km/h on Bubi`,
        requiredKmh: requiredBikeKmh,
        paceMinPerKm: null,
        distanceMeters: bubiLeg.distanceMeters,
        timeUntilDepartureSec: trainDepSec,
        bufferSec,
        usedGps: liveGps !== null,
        isBubiFirst: true,
        targetStopName: bubiLeg.fromName,
        targetLineName: `MOL Bubi → ${firstTransit.displayLine}`,
        targetPlatform: firstTransit.fromPlatform,
        delayBonusNote,
        tightTransferNote,
      };
    }

    const urgency: PaceUrgency =
      requiredBikeKmh > 22
        ? "sprint"
        : requiredBikeKmh > 18
          ? "run"
          : bufferSec < 90
            ? "brisk"
            : bufferSec < 240
              ? "walk"
              : "chill";

    const headline =
      urgency === "chill"
        ? `BUBI · Leave in ${Math.floor(bufferSec / 60)}m ${Math.floor(bufferSec % 60).toString().padStart(2, "0")}s`
        : urgency === "sprint" || urgency === "run"
          ? `PUSH BUBI · ${requiredBikeKmh.toFixed(1)} km/h`
          : `GRAB BUBI NOW · ${bikes} bikes`;

    return {
      urgency,
      headline,
      subtext: `${formatMeters(walkToDock)} to ${bubiLeg.fromName} (${bikes} bikes, ${docks} docks at dest) · ${firstTransit.displayLine} in ${formatCountdown(trainDepSec)}`,
      requiredKmh: requiredBikeKmh,
      paceMinPerKm: null,
      distanceMeters: walkToDock,
      timeUntilDepartureSec: trainDepSec,
      bufferSec,
      usedGps: liveGps !== null,
      isBubiFirst: true,
      targetStopName: bubiLeg.fromName,
      targetLineName: `MOL Bubi → ${firstTransit.displayLine}`,
      targetPlatform: firstTransit.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  // Standard Walk/Run -> Transit evaluation
  const targetLeg = firstTransit ?? firstNonWalk;
  let distanceMeters: number;
  let usedGps = false;

  if (isLiveMode && liveGps) {
    distanceMeters = Math.max(
      15,
      estimateUrbanWalkMeters(liveGps.lat, liveGps.lon, targetLeg.fromLat, targetLeg.fromLon),
    );
    usedGps = true;
  } else if (initialWalk) {
    distanceMeters = Math.max(15, initialWalk.distanceMeters);
  } else {
    distanceMeters = 50;
  }

  const timeUntilDepSec = (targetLeg.startTimeMs - nowMs) / 1000;
  const normalWalkMps = profile.walkSpeedKmh / 3.6;
  const normalWalkSec = distanceMeters / normalWalkMps + BOARDING_BUFFER_SEC;
  const bufferSec = timeUntilDepSec - normalWalkSec;

  if (!isLiveMode) {
    return {
      urgency: "planned",
      headline: `Leave ${formatBudapestTime(itinerary.startTimeMs)}`,
      subtext: `${formatMeters(distanceMeters)} walk to ${targetLeg.fromName} (${targetLeg.displayLine} at ${formatBudapestTime(targetLeg.startTimeMs)})`,
      requiredKmh: profile.walkSpeedKmh,
      paceMinPerKm: 60 / profile.walkSpeedKmh,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps: false,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  if (timeUntilDepSec <= 10) {
    return {
      urgency: "missed",
      headline: "DEPARTED",
      subtext: `${targetLeg.displayLine} already left ${targetLeg.fromName}`,
      requiredKmh: 99,
      paceMinPerKm: null,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  const effectiveSec = Math.max(5, timeUntilDepSec - BOARDING_BUFFER_SEC);
  const requiredKmh = (distanceMeters / effectiveSec) * 3.6;
  const paceMinPerKm = requiredKmh > 0.5 ? 60 / requiredKmh : null;
  const distText = formatMeters(distanceMeters);
  const paceText = formatPace(paceMinPerKm);
  const countdownText = formatCountdown(timeUntilDepSec);

  if (requiredKmh > Math.max(15, profile.maxSprintKmh + 1.5)) {
    return {
      urgency: "missed",
      headline: "TOO LATE",
      subtext: `Needs ${requiredKmh.toFixed(1)} km/h for ${distText} — take the next departure`,
      requiredKmh,
      paceMinPerKm,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  if (requiredKmh > Math.max(10.5, profile.jogSpeedKmh + 1.5)) {
    return {
      urgency: "sprint",
      headline: `SPRINT · ${requiredKmh.toFixed(1)} km/h`,
      subtext: `${paceText} · ${distText} to ${targetLeg.fromName} in ${countdownText}`,
      requiredKmh,
      paceMinPerKm,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  if (requiredKmh > Math.max(7.2, profile.walkSpeedKmh + 2.2)) {
    return {
      urgency: "run",
      headline: `JOG / RUN · ${requiredKmh.toFixed(1)} km/h`,
      subtext: `${paceText} · ${distText} to ${targetLeg.fromName} in ${countdownText}`,
      requiredKmh,
      paceMinPerKm,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  if (requiredKmh > profile.walkSpeedKmh + 0.6) {
    return {
      urgency: "brisk",
      headline: `FAST WALK · ${requiredKmh.toFixed(1)} km/h`,
      subtext: `${distText} to ${targetLeg.fromName} in ${countdownText}`,
      requiredKmh,
      paceMinPerKm,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  if (requiredKmh > Math.max(3.6, profile.walkSpeedKmh - 1.2)) {
    return {
      urgency: "walk",
      headline: `WALK NOW · ${requiredKmh.toFixed(1)} km/h`,
      subtext: `${distText} to ${targetLeg.fromName} · leaves in ${countdownText}`,
      requiredKmh,
      paceMinPerKm,
      distanceMeters,
      timeUntilDepartureSec: timeUntilDepSec,
      bufferSec,
      usedGps,
      isBubiFirst: false,
      targetStopName: targetLeg.fromName,
      targetLineName: targetLeg.displayLine,
      targetPlatform: targetLeg.fromPlatform,
      delayBonusNote,
      tightTransferNote,
    };
  }

  const leaveInText =
    bufferSec >= 60
      ? `Leave in ${Math.floor(bufferSec / 60)}m ${Math.floor(bufferSec % 60).toString().padStart(2, "0")}s`
      : "Leave soon";

  return {
    urgency: "chill",
    headline: `CHILL · ${leaveInText}`,
    subtext: `${distText} easy walk · ${targetLeg.displayLine} departs in ${countdownText}`,
    requiredKmh,
    paceMinPerKm,
    distanceMeters,
    timeUntilDepartureSec: timeUntilDepSec,
    bufferSec,
    usedGps,
    isBubiFirst: false,
    targetStopName: targetLeg.fromName,
    targetLineName: targetLeg.displayLine,
    targetPlatform: targetLeg.fromPlatform,
    delayBonusNote,
    tightTransferNote,
  };
}

function findDelayBonus(itinerary: CorridorItinerary): string | null {
  const delayed = itinerary.legs
    .filter((l) => isTransitLeg(l) && l.realTime && l.departureDelaySec >= 120)
    .sort((a, b) => b.departureDelaySec - a.departureDelaySec)[0];
  if (!delayed) return null;
  const mins = Math.round(delayed.departureDelaySec / 60);
  return `+${mins}m live delay on ${delayed.displayLine} (extra margin)`;
}

function findTightTransfer(itinerary: CorridorItinerary): string | null {
  const riskiest = [...itinerary.transferAnalyses]
    .filter((t) => t.riskLevel !== "safe")
    .sort((a, b) => a.catchProbability - b.catchProbability)[0];
  if (!riskiest) return null;
  const pct = Math.round(riskiest.catchProbability * 100);
  const gapMin = Math.max(0, Math.round(riskiest.availableGapSec / 60));
  return `${pct}% transfer at ${riskiest.atHubName} (${gapMin}m gap · ${riskiest.fromLine} → ${riskiest.toLine})`;
}
