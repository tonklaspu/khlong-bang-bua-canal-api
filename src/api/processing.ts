import type { StationConfig, StationId } from '../config/stations.ts';

export type SamplingMode = 'NORMAL' | 'FAST_ALARM';

export type AlertStatus =
  | 'NORMAL'
  | 'WARNING'
  | 'CRITICAL'
  | 'OVERFLOW'
  | 'SENSOR_FAULT'
  | 'OFFLINE';

export type WaterTrend =
  | 'RISING_FAST'
  | 'RISING'
  | 'STEADY'
  | 'FALLING'
  | 'FALLING_FAST'
  | 'UNKNOWN';

export type FlowStatus =
  | 'FLOWING_DOWNSTREAM'
  | 'STAGNANT'
  | 'BACKWATER_REVERSE'
  | 'UNKNOWN';

export type QualityFlag =
  | 'OK'
  | 'DEBRIS_FILTERED'
  | 'LOW_SAMPLE_COUNT'
  | 'SENSOR_FAULT';

export interface BurstFilterResult {
  readonly valid: boolean;
  readonly medianMm: number | null;
  readonly validSamplesMm: number[];
  readonly rejectedSamplesMm: number[];
  readonly spikeSamplesMm: number[];
  readonly spreadMm: number | null;
  readonly qualityFlag: QualityFlag;
}

export interface TimedWaterLevel {
  readonly recordedAtMs: number;
  readonly waterLevelMsl: number | null;
}

export interface ReachSegmentHydraulics {
  readonly segment_id: string;
  readonly upstream_station_id: StationId;
  readonly downstream_station_id: StationId;
  readonly from_km: number;
  readonly to_km: number;
  readonly distance_km: number;
  readonly upstream_level_msl: number | null;
  readonly downstream_level_msl: number | null;
  readonly head_diff_m: number | null;
  readonly hydraulic_slope_m_per_km: number | null;
  readonly hydraulic_slope: number | null;
  readonly flow_status: FlowStatus;
}

export const ULTRASONIC_BLINDING_ZONE_MM = 200;
export const ULTRASONIC_MAX_RANGE_MM = 10_000;
export const DEBRIS_SPIKE_THRESHOLD_MM = 150;
export const STAGNANT_HEAD_THRESHOLD_M = 0.015;
export const NORMAL_SAMPLING_INTERVAL_SIM_S = 600;
export const FAST_ALARM_SAMPLING_INTERVAL_SIM_S = 60;

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const lower = sorted[mid - 1];
  const upper = sorted[mid];
  if (lower === undefined || upper === undefined) {
    return null;
  }
  return (lower + upper) / 2;
}

/**
 * Filters a raw ultrasonic burst by discarding blinding-zone (< 200 mm),
 * out-of-range (> 10,000 mm), and non-finite shots before computing the median.
 */
export function filterUltrasonicBurst(samplesMm: readonly number[]): BurstFilterResult {
  const validSamplesMm: number[] = [];
  const rejectedSamplesMm: number[] = [];

  for (const sample of samplesMm) {
    if (
      !Number.isFinite(sample) ||
      sample < ULTRASONIC_BLINDING_ZONE_MM ||
      sample > ULTRASONIC_MAX_RANGE_MM
    ) {
      rejectedSamplesMm.push(sample);
    } else {
      validSamplesMm.push(sample);
    }
  }

  const rawMedian = computeMedian(validSamplesMm);
  if (rawMedian === null) {
    return {
      valid: false,
      medianMm: null,
      validSamplesMm,
      rejectedSamplesMm,
      spikeSamplesMm: [],
      spreadMm: null,
      qualityFlag: 'SENSOR_FAULT',
    };
  }

  const medianMm = roundTo(rawMedian, 2);
  const spikeSamplesMm = validSamplesMm.filter(
    (sample) => Math.abs(sample - medianMm) > DEBRIS_SPIKE_THRESHOLD_MM,
  );
  const minValid = Math.min(...validSamplesMm);
  const maxValid = Math.max(...validSamplesMm);
  const spreadMm = roundTo(maxValid - minValid, 2);

  let qualityFlag: QualityFlag = 'OK';
  if (spikeSamplesMm.length > 0) {
    qualityFlag = 'DEBRIS_FILTERED';
  } else if (validSamplesMm.length < 3) {
    qualityFlag = 'LOW_SAMPLE_COUNT';
  }

  return {
    valid: true,
    medianMm,
    validSamplesMm,
    rejectedSamplesMm,
    spikeSamplesMm,
    spreadMm,
    qualityFlag,
  };
}

/**
 * Server-side station calibration:
 * water_level (m.MSL) = sensorElevationMsl - medianMm / 1000
 */
export function distanceMmToWaterLevelMsl(
  sensorElevationMsl: number,
  medianMm: number,
): number {
  return roundTo(sensorElevationMsl - medianMm / 1000, 4);
}

/**
 * Positive freeboard means water is safely below the canal bank.
 * Zero or negative freeboard indicates overbank flooding (OVERFLOW).
 */
export function computeFreeboardM(
  bankElevationMsl: number,
  waterLevelMsl: number,
): number {
  return roundTo(bankElevationMsl - waterLevelMsl, 4);
}

export function computeWaterDepthM(
  bedElevationMsl: number,
  waterLevelMsl: number,
): number {
  return roundTo(Math.max(0, waterLevelMsl - bedElevationMsl), 4);
}

/**
 * Computes water level rise rate in cm/hr from a chronologically sorted series
 * using simulated `recorded_at` timestamps.
 */
export function computeRiseRateCmPerHr(
  sortedSeries: readonly TimedWaterLevel[],
  lookbackSimMinutes = 30,
): number | null {
  let latestIndex = -1;
  for (let i = sortedSeries.length - 1; i >= 0; i -= 1) {
    const point = sortedSeries[i];
    if (point && point.waterLevelMsl !== null) {
      latestIndex = i;
      break;
    }
  }

  if (latestIndex <= 0) {
    return null;
  }

  const latest = sortedSeries[latestIndex];
  if (!latest || latest.waterLevelMsl === null) {
    return null;
  }

  const lookbackWindowMs = lookbackSimMinutes * 60 * 1000;
  const minDeltaMs = 30 * 1000;
  const fallbackMinDeltaMs = 10 * 1000;
  const maxFallbackDeltaMs = 3 * 60 * 60 * 1000;

  let reference: TimedWaterLevel | null = null;
  let nearestPrevious: TimedWaterLevel | null = null;

  for (let i = latestIndex - 1; i >= 0; i -= 1) {
    const candidate = sortedSeries[i];
    if (!candidate || candidate.waterLevelMsl === null) {
      continue;
    }

    const deltaMs = latest.recordedAtMs - candidate.recordedAtMs;
    if (deltaMs <= 0) {
      continue;
    }

    if (nearestPrevious === null && deltaMs >= fallbackMinDeltaMs) {
      nearestPrevious = candidate;
    }

    if (deltaMs >= minDeltaMs && deltaMs <= lookbackWindowMs) {
      reference = candidate;
    } else if (deltaMs > lookbackWindowMs) {
      if (reference === null && deltaMs <= maxFallbackDeltaMs) {
        reference = candidate;
      }
      break;
    }
  }

  const chosen = reference ?? nearestPrevious;
  if (!chosen || chosen.waterLevelMsl === null) {
    return null;
  }

  const deltaHours = (latest.recordedAtMs - chosen.recordedAtMs) / 3_600_000;
  if (deltaHours <= 0) {
    return null;
  }

  const deltaCm = (latest.waterLevelMsl - chosen.waterLevelMsl) * 100;
  return roundTo(deltaCm / deltaHours, 2);
}

export function classifyTrend(riseRateCmPerHr: number | null): WaterTrend {
  if (riseRateCmPerHr === null || !Number.isFinite(riseRateCmPerHr)) {
    return 'UNKNOWN';
  }
  if (riseRateCmPerHr >= 10) {
    return 'RISING_FAST';
  }
  if (riseRateCmPerHr >= 1.5) {
    return 'RISING';
  }
  if (riseRateCmPerHr <= -10) {
    return 'FALLING_FAST';
  }
  if (riseRateCmPerHr <= -1.5) {
    return 'FALLING';
  }
  return 'STEADY';
}

export interface AlertEvaluationInput {
  readonly isOffline: boolean;
  readonly waterLevelMsl: number | null;
  readonly bankElevationMsl: number;
  readonly warningFreeboardM?: number;
  readonly criticalFreeboardM?: number;
}

export function evaluateAlertStatus(input: AlertEvaluationInput): AlertStatus {
  if (input.isOffline) {
    return 'OFFLINE';
  }
  if (input.waterLevelMsl === null || !Number.isFinite(input.waterLevelMsl)) {
    return 'SENSOR_FAULT';
  }

  const warningMargin = input.warningFreeboardM ?? 0.55;
  const criticalMargin = input.criticalFreeboardM ?? 0.25;
  const freeboardM = computeFreeboardM(input.bankElevationMsl, input.waterLevelMsl);

  if (freeboardM <= 0) {
    return 'OVERFLOW';
  }
  if (freeboardM <= criticalMargin) {
    return 'CRITICAL';
  }
  if (freeboardM <= warningMargin) {
    return 'WARNING';
  }
  return 'NORMAL';
}

/**
 * Wall-clock silence threshold before a node is considered OFFLINE,
 * scaled to the active simulation TIME_SCALE (~3.5 missed NORMAL wake cycles).
 */
export function computeOfflineThresholdMs(timeScale: number): number {
  const safeScale = Math.max(1, timeScale);
  const expectedNormalWallIntervalMs = (NORMAL_SAMPLING_INTERVAL_SIM_S / safeScale) * 1000;
  return Math.max(15_000, Math.round(expectedNormalWallIntervalMs * 3.5));
}

export function computeReachSegment(
  upstream: StationConfig,
  upstreamLevelMsl: number | null,
  downstream: StationConfig,
  downstreamLevelMsl: number | null,
): ReachSegmentHydraulics {
  const distanceKm = roundTo(downstream.chainageKm - upstream.chainageKm, 3);
  const segmentId = `${upstream.stationId}_TO_${downstream.stationId}`;

  if (
    upstreamLevelMsl === null ||
    downstreamLevelMsl === null ||
    !Number.isFinite(upstreamLevelMsl) ||
    !Number.isFinite(downstreamLevelMsl) ||
    distanceKm <= 0
  ) {
    return {
      segment_id: segmentId,
      upstream_station_id: upstream.stationId,
      downstream_station_id: downstream.stationId,
      from_km: upstream.chainageKm,
      to_km: downstream.chainageKm,
      distance_km: distanceKm,
      upstream_level_msl: upstreamLevelMsl,
      downstream_level_msl: downstreamLevelMsl,
      head_diff_m: null,
      hydraulic_slope_m_per_km: null,
      hydraulic_slope: null,
      flow_status: 'UNKNOWN',
    };
  }

  const headDiffM = roundTo(upstreamLevelMsl - downstreamLevelMsl, 4);
  const hydraulicSlopeMPerKm = roundTo(headDiffM / distanceKm, 4);
  const hydraulicSlope = roundTo(headDiffM / (distanceKm * 1000), 6);

  let flowStatus: FlowStatus = 'STAGNANT';
  if (headDiffM > STAGNANT_HEAD_THRESHOLD_M) {
    flowStatus = 'FLOWING_DOWNSTREAM';
  } else if (headDiffM < -STAGNANT_HEAD_THRESHOLD_M) {
    flowStatus = 'BACKWATER_REVERSE';
  }

  return {
    segment_id: segmentId,
    upstream_station_id: upstream.stationId,
    downstream_station_id: downstream.stationId,
    from_km: upstream.chainageKm,
    to_km: downstream.chainageKm,
    distance_km: distanceKm,
    upstream_level_msl: upstreamLevelMsl,
    downstream_level_msl: downstreamLevelMsl,
    head_diff_m: headDiffM,
    hydraulic_slope_m_per_km: hydraulicSlopeMPerKm,
    hydraulic_slope: hydraulicSlope,
    flow_status: flowStatus,
  };
}
