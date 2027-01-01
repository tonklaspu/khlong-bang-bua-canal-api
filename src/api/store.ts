import {
  CANAL_LENGTH_KM,
  CANAL_NAME,
  STATIONS,
  getStationById,
  resolveStationId,
  type DeviceId,
  type StationConfig,
  type StationId,
} from '../config/stations.ts';
import {
  classifyTrend,
  computeFreeboardM,
  computeOfflineThresholdMs,
  computeReachSegment,
  computeRiseRateCmPerHr,
  computeWaterDepthM,
  distanceMmToWaterLevelMsl,
  evaluateAlertStatus,
  filterUltrasonicBurst,
  roundTo,
  type AlertStatus,
  type QualityFlag,
  type ReachSegmentHydraulics,
  type SamplingMode,
  type WaterTrend,
} from './processing.ts';

export type ScenarioName =
  | 'NORMAL_FLOW'
  | 'UPSTREAM_STORM'
  | 'LAT_PHRAO_BACKWATER'
  | 'PUMP_ACTIVE';

export interface ScenarioState {
  readonly scenario: ScenarioName;
  readonly time_scale: number;
  readonly offline_nodes: StationId[];
  readonly revision: number;
  readonly scenario_started_at: string;
  readonly updated_at: string;
}

export interface ScenarioPatch {
  readonly scenario?: ScenarioName;
  readonly time_scale?: number;
  readonly offline_nodes?: readonly string[];
  readonly force_offline_node?: string;
  readonly restore_node?: string;
  readonly reset_scenario_timer?: boolean;
}

export interface RawTelemetryInput {
  readonly seq: number;
  readonly recorded_at: string;
  readonly samples_mm: readonly number[];
  readonly tof_us?: readonly number[];
  readonly air_temp_c: number;
  readonly battery_v: number;
  readonly solar_ma: number;
  readonly rssi_dbm: number;
  readonly sampling_mode?: SamplingMode;
  readonly rtc_drift_ms?: number;
}

export interface StoredTelemetryRecord {
  readonly seq: number;
  readonly recordedAtMs: number;
  readonly recorded_at: string;
  readonly received_at: string;
  readonly water_level_msl: number | null;
  readonly freeboard_m: number | null;
  readonly water_depth_m: number | null;
  readonly median_distance_mm: number | null;
  rise_rate_cm_hr: number | null;
  readonly alert_status: AlertStatus;
  readonly quality_flag: QualityFlag;
  readonly air_temp_c: number;
  readonly battery_v: number;
  readonly solar_ma: number;
  readonly rssi_dbm: number;
  readonly sampling_mode: SamplingMode;
  readonly raw: {
    readonly samples_mm: number[];
    readonly tof_us: number[];
    readonly valid_sample_count: number;
    readonly rejected_sample_count: number;
    readonly spike_count: number;
    readonly spread_mm: number | null;
    readonly rtc_drift_ms: number;
  };
}

export interface IngestBatchResult {
  readonly device_id: DeviceId;
  readonly station_id: StationId;
  readonly received_count: number;
  readonly accepted_count: number;
  readonly duplicate_count: number;
  readonly fault_count: number;
  readonly latest_water_level_msl: number | null;
  readonly latest_alert_status: AlertStatus;
  readonly server_time: string;
}

export interface StationSnapshot {
  readonly station_id: StationId;
  readonly device_id: DeviceId;
  readonly name: string;
  readonly name_th: string;
  readonly location: string;
  readonly chainage_km: number;
  readonly coordinates: { readonly lat: number; readonly lng: number };
  readonly bed_elevation_msl: number;
  readonly bank_elevation_msl: number;
  readonly sensor_elevation_msl: number;
  readonly water_level_msl: number | null;
  readonly freeboard_m: number | null;
  readonly water_depth_m: number | null;
  readonly distance_mm: number | null;
  readonly rise_rate_cm_hr: number | null;
  readonly trend: WaterTrend;
  readonly alert_status: AlertStatus;
  readonly quality_flag: QualityFlag | null;
  readonly air_temp_c: number | null;
  readonly battery_v: number | null;
  readonly solar_ma: number | null;
  readonly rssi_dbm: number | null;
  readonly sampling_mode: SamplingMode | null;
  readonly is_online: boolean;
  readonly last_recorded_at: string | null;
  readonly last_received_at: string | null;
  readonly last_seq: number | null;
  readonly buffered_points: number;
}

export interface TimeSeriesPointResponse {
  readonly seq: number;
  readonly recorded_at: string;
  readonly received_at: string;
  readonly water_level_msl: number | null;
  readonly freeboard_m: number | null;
  readonly water_depth_m: number | null;
  readonly median_distance_mm: number | null;
  readonly rise_rate_cm_hr: number | null;
  readonly alert_status: AlertStatus;
  readonly quality_flag: QualityFlag;
  readonly air_temp_c: number;
  readonly battery_v: number;
  readonly solar_ma: number;
  readonly rssi_dbm: number;
  readonly sampling_mode: SamplingMode;
  readonly raw?: {
    readonly samples_mm: number[];
    readonly tof_us: number[];
    readonly valid_sample_count: number;
    readonly rejected_sample_count: number;
    readonly spike_count: number;
    readonly spread_mm: number | null;
    readonly rtc_drift_ms: number;
  };
}

export interface CanalProfileNode {
  readonly station_id: StationId;
  readonly device_id: DeviceId;
  readonly name: string;
  readonly name_th: string;
  readonly chainage_km: number;
  readonly bed_elevation_msl: number;
  readonly bank_elevation_msl: number;
  readonly sensor_elevation_msl: number;
  readonly water_level_msl: number | null;
  readonly freeboard_m: number | null;
  readonly water_depth_m: number | null;
  readonly rise_rate_cm_hr: number | null;
  readonly trend: WaterTrend;
  readonly alert_status: AlertStatus;
  readonly is_online: boolean;
  readonly recorded_at: string | null;
}

export interface CanalProfileResponse {
  readonly canal_name: string;
  readonly total_length_km: number;
  readonly active_scenario: ScenarioName;
  readonly time_scale: number;
  readonly generated_at: string;
  readonly profile: CanalProfileNode[];
  readonly segments: ReachSegmentHydraulics[];
}

export interface StationPeakSummary {
  readonly station_id: StationId;
  readonly chainage_km: number;
  readonly peak_level_msl: number | null;
  readonly peak_at: string | null;
}

export interface AlignedTimeSeriesPoint {
  readonly timestamp: string;
  readonly levels_msl: Record<StationId, number | null>;
}

export interface TimeSeriesCompareResponse {
  readonly canal_name: string;
  readonly active_scenario: ScenarioName;
  readonly bucket_seconds: number;
  readonly fill_mode: 'interpolate' | 'none';
  readonly generated_at: string;
  readonly stations: Array<{
    readonly station_id: StationId;
    readonly name: string;
    readonly chainage_km: number;
    readonly bank_elevation_msl: number;
  }>;
  readonly peaks: StationPeakSummary[];
  readonly timeline: AlignedTimeSeriesPoint[];
}

export interface ICanalStore {
  ingestBatch(
    station: StationConfig,
    records: readonly RawTelemetryInput[],
    options?: { receivedAtMs?: number; defaultSamplingMode?: SamplingMode },
  ): IngestBatchResult;
  getStationSnapshot(stationId: StationId, nowMs?: number): StationSnapshot;
  getAllStationSnapshots(nowMs?: number): StationSnapshot[];
  getStationTimeSeries(
    stationId: StationId,
    options?: { limit?: number; includeRaw?: boolean },
  ): TimeSeriesPointResponse[];
  getCanalProfile(nowMs?: number): CanalProfileResponse;
  getAlignedTimeSeriesCompare(options?: {
    limit?: number;
    bucketSeconds?: number;
    fill?: 'interpolate' | 'none';
    nowMs?: number;
  }): TimeSeriesCompareResponse;
  getScenario(): ScenarioState;
  updateScenario(patch: ScenarioPatch, nowMs?: number): ScenarioState;
  reset(nowMs?: number): void;
}

export const MAX_POINTS_PER_STATION = 1000;
const MAX_TRACKED_SEQS_PER_DEVICE = 50_000;
const MAX_INTERPOLATION_GAP_MS = 15 * 60 * 1000;

interface StationBucket {
  readonly records: StoredTelemetryRecord[];
  readonly seenSeqs: Set<number>;
  readonly seqOrderQueue: number[];
  lastReceivedAtMs: number | null;
  totalAccepted: number;
  totalDuplicates: number;
  totalFaults: number;
}

function createEmptyBucket(): StationBucket {
  return {
    records: [],
    seenSeqs: new Set<number>(),
    seqOrderQueue: [],
    lastReceivedAtMs: null,
    totalAccepted: 0,
    totalDuplicates: 0,
    totalFaults: 0,
  };
}

function defaultTimeScaleFromEnv(): number {
  const parsed = Number(process.env.TIME_SCALE);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 3600) {
    return parsed;
  }
  return 120;
}

export class CanalDataStore implements ICanalStore {
  private readonly buckets = new Map<StationId, StationBucket>();
  private scenarioState: ScenarioState;

  constructor(initialTimeScale = defaultTimeScaleFromEnv(), nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    this.scenarioState = {
      scenario: 'NORMAL_FLOW',
      time_scale: initialTimeScale,
      offline_nodes: [],
      revision: 1,
      scenario_started_at: nowIso,
      updated_at: nowIso,
    };
    this.initBuckets();
  }

  private initBuckets(): void {
    this.buckets.clear();
    for (const station of STATIONS) {
      this.buckets.set(station.stationId, createEmptyBucket());
    }
  }

  private getBucket(stationId: StationId): StationBucket {
    const bucket = this.buckets.get(stationId);
    if (!bucket) {
      throw new Error(`Unknown station bucket: ${stationId}`);
    }
    return bucket;
  }

  private trackSeq(bucket: StationBucket, seq: number): void {
    bucket.seenSeqs.add(seq);
    bucket.seqOrderQueue.push(seq);
    if (bucket.seqOrderQueue.length > MAX_TRACKED_SEQS_PER_DEVICE) {
      const evicted = bucket.seqOrderQueue.shift();
      if (evicted !== undefined) {
        bucket.seenSeqs.delete(evicted);
      }
    }
  }

  private insertChronologically(
    records: StoredTelemetryRecord[],
    record: StoredTelemetryRecord,
  ): number {
    const len = records.length;
    if (len === 0) {
      records.push(record);
      return 0;
    }

    const last = records[len - 1];
    if (
      last &&
      (record.recordedAtMs > last.recordedAtMs ||
        (record.recordedAtMs === last.recordedAtMs && record.seq >= last.seq))
    ) {
      records.push(record);
      return len;
    }

    // Binary search for insertion index to preserve strict chronological ordering
    let low = 0;
    let high = len;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const midRecord = records[mid];
      if (
        midRecord &&
        (midRecord.recordedAtMs < record.recordedAtMs ||
          (midRecord.recordedAtMs === record.recordedAtMs && midRecord.seq < record.seq))
      ) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    records.splice(low, 0, record);
    return low;
  }

  private recomputeRiseRatesFrom(records: StoredTelemetryRecord[], startIndex: number): void {
    const clampedStart = Math.max(0, startIndex);
    for (let i = clampedStart; i < records.length; i += 1) {
      const current = records[i];
      if (!current) {
        continue;
      }
      if (current.water_level_msl === null) {
        current.rise_rate_cm_hr = null;
        continue;
      }
      const prefix = records
        .slice(Math.max(0, i - 60), i + 1)
        .map((r) => ({ recordedAtMs: r.recordedAtMs, waterLevelMsl: r.water_level_msl }));
      current.rise_rate_cm_hr = computeRiseRateCmPerHr(prefix);
    }
  }

  ingestBatch(
    station: StationConfig,
    records: readonly RawTelemetryInput[],
    options?: { receivedAtMs?: number; defaultSamplingMode?: SamplingMode },
  ): IngestBatchResult {
    const receivedAtMs = options?.receivedAtMs ?? Date.now();
    const receivedAtIso = new Date(receivedAtMs).toISOString();
    const defaultSamplingMode = options?.defaultSamplingMode ?? 'NORMAL';
    const bucket = this.getBucket(station.stationId);

    let acceptedCount = 0;
    let duplicateCount = 0;
    let faultCount = 0;
    let earliestInsertedIndex = Number.POSITIVE_INFINITY;

    for (const rawRecord of records) {
      if (bucket.seenSeqs.has(rawRecord.seq)) {
        duplicateCount += 1;
        bucket.totalDuplicates += 1;
        continue;
      }

      const parsedMs = Date.parse(rawRecord.recorded_at);
      if (!Number.isFinite(parsedMs)) {
        throw new Error(`Invalid ISO-8601 recorded_at timestamp for seq ${rawRecord.seq}`);
      }

      const filtered = filterUltrasonicBurst(rawRecord.samples_mm);
      const waterLevelMsl =
        filtered.valid && filtered.medianMm !== null
          ? distanceMmToWaterLevelMsl(station.sensorElevationMsl, filtered.medianMm)
          : null;
      const freeboardM =
        waterLevelMsl !== null
          ? computeFreeboardM(station.bankElevationMsl, waterLevelMsl)
          : null;
      const waterDepthM =
        waterLevelMsl !== null
          ? computeWaterDepthM(station.bedElevationMsl, waterLevelMsl)
          : null;
      const alertStatus = evaluateAlertStatus({
        isOffline: false,
        waterLevelMsl,
        bankElevationMsl: station.bankElevationMsl,
        warningFreeboardM: station.warningFreeboardM,
        criticalFreeboardM: station.criticalFreeboardM,
      });

      if (!filtered.valid) {
        faultCount += 1;
        bucket.totalFaults += 1;
      }

      const stored: StoredTelemetryRecord = {
        seq: rawRecord.seq,
        recordedAtMs: parsedMs,
        recorded_at: new Date(parsedMs).toISOString(),
        received_at: receivedAtIso,
        water_level_msl: waterLevelMsl,
        freeboard_m: freeboardM,
        water_depth_m: waterDepthM,
        median_distance_mm: filtered.medianMm,
        rise_rate_cm_hr: null,
        alert_status: alertStatus,
        quality_flag: filtered.qualityFlag,
        air_temp_c: roundTo(rawRecord.air_temp_c, 2),
        battery_v: roundTo(rawRecord.battery_v, 3),
        solar_ma: roundTo(rawRecord.solar_ma, 1),
        rssi_dbm: Math.round(rawRecord.rssi_dbm),
        sampling_mode: rawRecord.sampling_mode ?? defaultSamplingMode,
        raw: {
          samples_mm: rawRecord.samples_mm.map((v) => roundTo(v, 2)),
          tof_us: (rawRecord.tof_us ?? []).map((v) => roundTo(v, 1)),
          valid_sample_count: filtered.validSamplesMm.length,
          rejected_sample_count: filtered.rejectedSamplesMm.length,
          spike_count: filtered.spikeSamplesMm.length,
          spread_mm: filtered.spreadMm,
          rtc_drift_ms: roundTo(rawRecord.rtc_drift_ms ?? 0, 1),
        },
      };

      this.trackSeq(bucket, rawRecord.seq);
      const insertedIndex = this.insertChronologically(bucket.records, stored);
      if (insertedIndex < earliestInsertedIndex) {
        earliestInsertedIndex = insertedIndex;
      }
      acceptedCount += 1;
      bucket.totalAccepted += 1;
    }

    bucket.lastReceivedAtMs = receivedAtMs;

    if (bucket.records.length > MAX_POINTS_PER_STATION) {
      const overflow = bucket.records.length - MAX_POINTS_PER_STATION;
      bucket.records.splice(0, overflow);
      earliestInsertedIndex = Math.max(0, earliestInsertedIndex - overflow);
    }

    if (acceptedCount > 0 && Number.isFinite(earliestInsertedIndex)) {
      this.recomputeRiseRatesFrom(bucket.records, earliestInsertedIndex);
    }

    const latest = bucket.records[bucket.records.length - 1];
    const latestAlert = latest
      ? latest.alert_status
      : evaluateAlertStatus({
          isOffline: false,
          waterLevelMsl: null,
          bankElevationMsl: station.bankElevationMsl,
        });

    return {
      device_id: station.deviceId,
      station_id: station.stationId,
      received_count: records.length,
      accepted_count: acceptedCount,
      duplicate_count: duplicateCount,
      fault_count: faultCount,
      latest_water_level_msl: latest?.water_level_msl ?? null,
      latest_alert_status: latestAlert,
      server_time: receivedAtIso,
    };
  }

  getStationSnapshot(stationId: StationId, nowMs = Date.now()): StationSnapshot {
    const station = getStationById(stationId);
    if (!station) {
      throw new Error(`Unknown station: ${stationId}`);
    }

    const bucket = this.getBucket(station.stationId);
    const latest = bucket.records[bucket.records.length - 1] ?? null;
    const offlineThresholdMs = computeOfflineThresholdMs(this.scenarioState.time_scale);
    const isOnline =
      bucket.lastReceivedAtMs !== null &&
      nowMs - bucket.lastReceivedAtMs <= offlineThresholdMs;

    const alertStatus = evaluateAlertStatus({
      isOffline: !isOnline,
      waterLevelMsl: latest?.water_level_msl ?? null,
      bankElevationMsl: station.bankElevationMsl,
      warningFreeboardM: station.warningFreeboardM,
      criticalFreeboardM: station.criticalFreeboardM,
    });

    const riseRate = latest?.rise_rate_cm_hr ?? null;

    return {
      station_id: station.stationId,
      device_id: station.deviceId,
      name: station.name,
      name_th: station.nameTh,
      location: station.location,
      chainage_km: station.chainageKm,
      coordinates: station.coordinates,
      bed_elevation_msl: station.bedElevationMsl,
      bank_elevation_msl: station.bankElevationMsl,
      sensor_elevation_msl: station.sensorElevationMsl,
      water_level_msl: latest?.water_level_msl ?? null,
      freeboard_m: latest?.freeboard_m ?? null,
      water_depth_m: latest?.water_depth_m ?? null,
      distance_mm: latest?.median_distance_mm ?? null,
      rise_rate_cm_hr: riseRate,
      trend: classifyTrend(riseRate),
      alert_status: alertStatus,
      quality_flag: latest?.quality_flag ?? null,
      air_temp_c: latest?.air_temp_c ?? null,
      battery_v: latest?.battery_v ?? null,
      solar_ma: latest?.solar_ma ?? null,
      rssi_dbm: latest?.rssi_dbm ?? null,
      sampling_mode: latest?.sampling_mode ?? null,
      is_online: isOnline,
      last_recorded_at: latest?.recorded_at ?? null,
      last_received_at:
        bucket.lastReceivedAtMs !== null
          ? new Date(bucket.lastReceivedAtMs).toISOString()
          : null,
      last_seq: latest?.seq ?? null,
      buffered_points: bucket.records.length,
    };
  }

  getAllStationSnapshots(nowMs = Date.now()): StationSnapshot[] {
    return STATIONS.map((station) => this.getStationSnapshot(station.stationId, nowMs));
  }

  getStationTimeSeries(
    stationId: StationId,
    options?: { limit?: number; includeRaw?: boolean },
  ): TimeSeriesPointResponse[] {
    const bucket = this.getBucket(stationId);
    const limit = Math.min(MAX_POINTS_PER_STATION, Math.max(1, options?.limit ?? 100));
    const includeRaw = options?.includeRaw ?? false;
    const sliced = bucket.records.slice(-limit);

    return sliced.map((record) => {
      const base: TimeSeriesPointResponse = {
        seq: record.seq,
        recorded_at: record.recorded_at,
        received_at: record.received_at,
        water_level_msl: record.water_level_msl,
        freeboard_m: record.freeboard_m,
        water_depth_m: record.water_depth_m,
        median_distance_mm: record.median_distance_mm,
        rise_rate_cm_hr: record.rise_rate_cm_hr,
        alert_status: record.alert_status,
        quality_flag: record.quality_flag,
        air_temp_c: record.air_temp_c,
        battery_v: record.battery_v,
        solar_ma: record.solar_ma,
        rssi_dbm: record.rssi_dbm,
        sampling_mode: record.sampling_mode,
      };
      if (includeRaw) {
        return {
          ...base,
          raw: {
            samples_mm: [...record.raw.samples_mm],
            tof_us: [...record.raw.tof_us],
            valid_sample_count: record.raw.valid_sample_count,
            rejected_sample_count: record.raw.rejected_sample_count,
            spike_count: record.raw.spike_count,
            spread_mm: record.raw.spread_mm,
            rtc_drift_ms: record.raw.rtc_drift_ms,
          },
        };
      }
      return base;
    });
  }

  getCanalProfile(nowMs = Date.now()): CanalProfileResponse {
    const snapshots = this.getAllStationSnapshots(nowMs);
    const profile: CanalProfileNode[] = snapshots.map((snap) => ({
      station_id: snap.station_id,
      device_id: snap.device_id,
      name: snap.name,
      name_th: snap.name_th,
      chainage_km: snap.chainage_km,
      bed_elevation_msl: snap.bed_elevation_msl,
      bank_elevation_msl: snap.bank_elevation_msl,
      sensor_elevation_msl: snap.sensor_elevation_msl,
      water_level_msl: snap.water_level_msl,
      freeboard_m: snap.freeboard_m,
      water_depth_m: snap.water_depth_m,
      rise_rate_cm_hr: snap.rise_rate_cm_hr,
      trend: snap.trend,
      alert_status: snap.alert_status,
      is_online: snap.is_online,
      recorded_at: snap.last_recorded_at,
    }));

    const segments: ReachSegmentHydraulics[] = [];
    for (let i = 0; i < STATIONS.length - 1; i += 1) {
      const upstreamStation = STATIONS[i];
      const downstreamStation = STATIONS[i + 1];
      const upstreamSnap = snapshots[i];
      const downstreamSnap = snapshots[i + 1];
      if (!upstreamStation || !downstreamStation || !upstreamSnap || !downstreamSnap) {
        continue;
      }
      segments.push(
        computeReachSegment(
          upstreamStation,
          upstreamSnap.water_level_msl,
          downstreamStation,
          downstreamSnap.water_level_msl,
        ),
      );
    }

    return {
      canal_name: CANAL_NAME,
      total_length_km: CANAL_LENGTH_KM,
      active_scenario: this.scenarioState.scenario,
      time_scale: this.scenarioState.time_scale,
      generated_at: new Date(nowMs).toISOString(),
      profile,
      segments,
    };
  }

  getAlignedTimeSeriesCompare(options?: {
    limit?: number;
    bucketSeconds?: number;
    fill?: 'interpolate' | 'none';
    nowMs?: number;
  }): TimeSeriesCompareResponse {
    const nowMs = options?.nowMs ?? Date.now();
    const limit = Math.min(MAX_POINTS_PER_STATION, Math.max(1, options?.limit ?? 120));
    const bucketSeconds = Math.min(3600, Math.max(10, options?.bucketSeconds ?? 60));
    const bucketMs = bucketSeconds * 1000;
    const fillMode = options?.fill ?? 'interpolate';

    const bucketTimestampsSet = new Set<number>();
    const stationValidRecords = new Map<StationId, StoredTelemetryRecord[]>();
    const stationBucketValues = new Map<StationId, Map<number, number>>();

    for (const station of STATIONS) {
      const bucket = this.getBucket(station.stationId);
      const validRecords = bucket.records.filter((r) => r.water_level_msl !== null);
      stationValidRecords.set(station.stationId, validRecords);

      const perBucket = new Map<number, number>();
      for (const rec of validRecords) {
        if (rec.water_level_msl === null) {
          continue;
        }
        const alignedTs = Math.floor(rec.recordedAtMs / bucketMs) * bucketMs;
        bucketTimestampsSet.add(alignedTs);
        perBucket.set(alignedTs, rec.water_level_msl);
      }
      stationBucketValues.set(station.stationId, perBucket);
    }

    const sortedTimestamps = [...bucketTimestampsSet]
      .sort((a, b) => a - b)
      .slice(-limit);

    const timeline: AlignedTimeSeriesPoint[] = sortedTimestamps.map((ts) => {
      const levels: Record<StationId, number | null> = {
        'KBB-01': null,
        'KBB-02': null,
        'KBB-03': null,
        'KBB-04': null,
      };

      for (const station of STATIONS) {
        const directValue = stationBucketValues.get(station.stationId)?.get(ts);
        if (directValue !== undefined) {
          levels[station.stationId] = directValue;
          continue;
        }

        if (fillMode === 'interpolate') {
          const validRecords = stationValidRecords.get(station.stationId) ?? [];
          levels[station.stationId] = this.interpolateAt(validRecords, ts);
        }
      }

      return {
        timestamp: new Date(ts).toISOString(),
        levels_msl: levels,
      };
    });

    const firstTs = sortedTimestamps[0];
    const lastTs = sortedTimestamps[sortedTimestamps.length - 1];

    const peaks: StationPeakSummary[] = STATIONS.map((station) => {
      const validRecords = stationValidRecords.get(station.stationId) ?? [];
      let peakLevel: number | null = null;
      let peakAt: string | null = null;

      for (const rec of validRecords) {
        if (rec.water_level_msl === null) {
          continue;
        }
        if (firstTs !== undefined && rec.recordedAtMs < firstTs) {
          continue;
        }
        if (lastTs !== undefined && rec.recordedAtMs >= lastTs + bucketMs) {
          continue;
        }
        if (peakLevel === null || rec.water_level_msl > peakLevel) {
          peakLevel = rec.water_level_msl;
          peakAt = rec.recorded_at;
        }
      }

      return {
        station_id: station.stationId,
        chainage_km: station.chainageKm,
        peak_level_msl: peakLevel,
        peak_at: peakAt,
      };
    });

    return {
      canal_name: CANAL_NAME,
      active_scenario: this.scenarioState.scenario,
      bucket_seconds: bucketSeconds,
      fill_mode: fillMode,
      generated_at: new Date(nowMs).toISOString(),
      stations: STATIONS.map((station) => ({
        station_id: station.stationId,
        name: station.name,
        chainage_km: station.chainageKm,
        bank_elevation_msl: station.bankElevationMsl,
      })),
      peaks,
      timeline,
    };
  }

  private interpolateAt(
    validRecords: readonly StoredTelemetryRecord[],
    targetMs: number,
  ): number | null {
    if (validRecords.length < 2) {
      return null;
    }

    const first = validRecords[0];
    const last = validRecords[validRecords.length - 1];
    if (!first || !last || targetMs < first.recordedAtMs || targetMs > last.recordedAtMs) {
      return null;
    }

    let low = 0;
    let high = validRecords.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const midRec = validRecords[mid];
      if (!midRec) {
        return null;
      }
      if (midRec.recordedAtMs === targetMs) {
        return midRec.water_level_msl;
      }
      if (midRec.recordedAtMs < targetMs) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const prev = validRecords[high];
    const next = validRecords[low];
    if (
      !prev ||
      !next ||
      prev.water_level_msl === null ||
      next.water_level_msl === null
    ) {
      return null;
    }

    const gapMs = next.recordedAtMs - prev.recordedAtMs;
    if (gapMs <= 0 || gapMs > MAX_INTERPOLATION_GAP_MS) {
      return null;
    }

    const ratio = (targetMs - prev.recordedAtMs) / gapMs;
    return roundTo(
      prev.water_level_msl + (next.water_level_msl - prev.water_level_msl) * ratio,
      4,
    );
  }

  getScenario(): ScenarioState {
    return {
      ...this.scenarioState,
      offline_nodes: [...this.scenarioState.offline_nodes],
    };
  }

  updateScenario(patch: ScenarioPatch, nowMs = Date.now()): ScenarioState {
    const nowIso = new Date(nowMs).toISOString();
    let offlineSet = new Set<StationId>(this.scenarioState.offline_nodes);

    if (patch.offline_nodes !== undefined) {
      offlineSet = new Set<StationId>();
      for (const id of patch.offline_nodes) {
        const resolved = resolveStationId(id);
        if (!resolved) {
          throw new Error(`Unknown station or device identifier: ${id}`);
        }
        offlineSet.add(resolved);
      }
    }

    if (patch.force_offline_node !== undefined) {
      const resolved = resolveStationId(patch.force_offline_node);
      if (!resolved) {
        throw new Error(`Unknown station or device identifier: ${patch.force_offline_node}`);
      }
      offlineSet.add(resolved);
    }

    if (patch.restore_node !== undefined) {
      const resolved = resolveStationId(patch.restore_node);
      if (!resolved) {
        throw new Error(`Unknown station or device identifier: ${patch.restore_node}`);
      }
      offlineSet.delete(resolved);
    }

    const nextScenario = patch.scenario ?? this.scenarioState.scenario;
    const scenarioChanged =
      patch.scenario !== undefined && patch.scenario !== this.scenarioState.scenario;
    const restartTimer =
      scenarioChanged ||
      patch.reset_scenario_timer === true ||
      patch.scenario !== undefined;

    const nextTimeScale =
      patch.time_scale !== undefined ? patch.time_scale : this.scenarioState.time_scale;

    this.scenarioState = {
      scenario: nextScenario,
      time_scale: nextTimeScale,
      offline_nodes: STATIONS.map((s) => s.stationId).filter((id) => offlineSet.has(id)),
      revision: this.scenarioState.revision + 1,
      scenario_started_at: restartTimer ? nowIso : this.scenarioState.scenario_started_at,
      updated_at: nowIso,
    };

    return this.getScenario();
  }

  reset(nowMs = Date.now()): void {
    const nowIso = new Date(nowMs).toISOString();
    this.initBuckets();
    this.scenarioState = {
      scenario: 'NORMAL_FLOW',
      time_scale: defaultTimeScaleFromEnv(),
      offline_nodes: [],
      revision: 1,
      scenario_started_at: nowIso,
      updated_at: nowIso,
    };
  }
}
