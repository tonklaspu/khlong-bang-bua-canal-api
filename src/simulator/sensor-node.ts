import type { StationConfig } from '../config/stations.ts';
import {
  FAST_ALARM_SAMPLING_INTERVAL_SIM_S,
  NORMAL_SAMPLING_INTERVAL_SIM_S,
  ULTRASONIC_BLINDING_ZONE_MM,
  ULTRASONIC_MAX_RANGE_MM,
  computeMedian,
  roundTo,
  type SamplingMode,
} from '../api/processing.ts';
import type { RawTelemetryInput } from '../api/store.ts';

import type { FetchLike } from './hydrology.ts';

export interface CanalSensorNodeOptions {
  readonly station: StationConfig;
  readonly apiBaseUrl: string;
  /**
   * Isolated physical bridge-to-water probe for THIS station only.
   * Sensor nodes must never share memory or read other nodes' state.
   */
  readonly measureWaterSurfaceMsl: (simTimeMs: number) => number;
  readonly getSimTimeMs: () => number;
  readonly getTimeScale: () => number;
  readonly isForcedOffline?: () => boolean;
  readonly fetchImpl?: FetchLike;
  readonly random?: () => number;
  readonly bootJitterRangeMs?: readonly [number, number];
  readonly networkDropProbability?: number;
  readonly debrisSpikeProbability?: number;
  readonly echoLossProbability?: number;
  readonly maxFlashBufferSize?: number;
  readonly enableLogging?: boolean;
}

export interface WakeCycleOutcome {
  readonly seq: number;
  readonly recordedAt: string;
  readonly samplingMode: SamplingMode;
  readonly transmitted: boolean;
  readonly flushedCount: number;
  readonly bufferDepth: number;
  readonly dropReason: 'FORCED_OFFLINE' | 'CELLULAR_DROP' | 'HTTP_ERROR' | null;
}

const BURST_SHOT_COUNT = 5;
const MAX_UPLOAD_BATCH_SIZE = 100;
const FAST_ALARM_RISE_RATE_CM_HR = 15;
const NORMAL_HYSTERESIS_FREEBOARD_BUFFER_M = 0.1;
const NORMAL_HYSTERESIS_RISE_RATE_CM_HR = 10;
const FIRMWARE_VERSION = 'kbb-mcu-2.4.1';

/**
 * Independent microcontroller water-level sensor box mounted under a single bridge.
 * Measures 5-shot ultrasonic bursts + temperature-compensated ToF, adapts wake intervals,
 * simulates solar/battery/4G field conditions, and buffers failed posts in internal flash.
 */
export class CanalSensorNode {
  private readonly station: StationConfig;
  private readonly ingestUrl: string;
  private readonly measureWaterSurfaceMsl: (simTimeMs: number) => number;
  private readonly getSimTimeMs: () => number;
  private readonly getTimeScale: () => number;
  private readonly isForcedOffline: () => boolean;
  private readonly fetchImpl: FetchLike;
  private readonly random: () => number;
  private readonly bootJitterRangeMs: readonly [number, number];
  private readonly networkDropProbability: number;
  private readonly debrisSpikeProbability: number;
  private readonly echoLossProbability: number;
  private readonly maxFlashBufferSize: number;
  private readonly enableLogging: boolean;

  private readonly bootSimTimeMs: number;
  private readonly rtcInitialOffsetMs: number;
  private readonly rtcDriftPpm: number;

  private seq = 0;
  private samplingMode: SamplingMode = 'NORMAL';
  private calmStreak = 0;
  private batteryV: number;
  private lastWakeSimTimeMs: number | null = null;
  private lastLocalEstimate: { simTimeMs: number; waterLevelMsl: number } | null = null;

  private readonly flashBuffer: RawTelemetryInput[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(options: CanalSensorNodeOptions) {
    this.station = options.station;
    this.ingestUrl = `${options.apiBaseUrl.replace(/\/+$/, '')}/api/v1/ingest/telemetry`;
    this.measureWaterSurfaceMsl = options.measureWaterSurfaceMsl;
    this.getSimTimeMs = options.getSimTimeMs;
    this.getTimeScale = options.getTimeScale;
    this.isForcedOffline = options.isForcedOffline ?? (() => false);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.random = options.random ?? Math.random;
    this.bootJitterRangeMs = options.bootJitterRangeMs ?? [200, 1400];
    this.networkDropProbability = options.networkDropProbability ?? 0.07;
    this.debrisSpikeProbability = options.debrisSpikeProbability ?? 0.06;
    this.echoLossProbability = options.echoLossProbability ?? 0.02;
    this.maxFlashBufferSize = options.maxFlashBufferSize ?? 500;
    this.enableLogging = options.enableLogging ?? true;

    this.bootSimTimeMs = this.getSimTimeMs();
    // Independent quartz RTC offset (-3.5s to +3.5s) and drift (-25 to +25 ppm)
    this.rtcInitialOffsetMs = (this.random() * 2 - 1) * 3500;
    this.rtcDriftPpm = (this.random() * 2 - 1) * 25;
    this.batteryV = roundTo(12.55 + (this.random() - 0.5) * 0.45, 3);
  }

  getStationId(): string {
    return this.station.stationId;
  }

  getDeviceId(): string {
    return this.station.deviceId;
  }

  getSamplingMode(): SamplingMode {
    return this.samplingMode;
  }

  getSamplingIntervalSimSeconds(): number {
    return this.samplingMode === 'FAST_ALARM'
      ? FAST_ALARM_SAMPLING_INTERVAL_SIM_S
      : NORMAL_SAMPLING_INTERVAL_SIM_S;
  }

  getFlashBufferDepth(): number {
    return this.flashBuffer.length;
  }

  getFlashBufferSnapshot(): readonly RawTelemetryInput[] {
    return [...this.flashBuffer];
  }

  getCurrentSeq(): number {
    return this.seq;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    const [minJitter, maxJitter] = this.bootJitterRangeMs;
    const bootDelayMs = Math.round(
      minJitter + this.random() * Math.max(0, maxJitter - minJitter),
    );

    if (this.enableLogging) {
      console.log(
        `[${this.station.deviceId}] Booting at ${this.station.stationId} (km ${this.station.chainageKm.toFixed(2)}, RTC offset ${Math.round(this.rtcInitialOffsetMs)}ms, boot jitter ${bootDelayMs}ms)`,
      );
    }

    this.timer = setTimeout(() => {
      void this.runLoopTick();
    }, bootDelayMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async runLoopTick(): Promise<void> {
    if (!this.running) {
      return;
    }

    await this.performWakeCycle();

    if (!this.running) {
      return;
    }

    const intervalSimS = this.getSamplingIntervalSimSeconds();
    const scale = Math.max(1, this.getTimeScale());
    const nextWallDelayMs = Math.max(150, Math.round((intervalSimS / scale) * 1000));

    this.timer = setTimeout(() => {
      void this.runLoopTick();
    }, nextWallDelayMs);
  }

  /**
   * Executes one hardware wake cycle: sample 5-shot ultrasonic burst, evaluate local
   * adaptive sampling mode, append to flash buffer, and attempt HTTP batch flush.
   */
  async performWakeCycle(): Promise<WakeCycleOutcome> {
    const simTimeMs = this.getSimTimeMs();
    const rtcDriftMs = roundTo(
      this.rtcInitialOffsetMs +
        ((simTimeMs - this.bootSimTimeMs) * this.rtcDriftPpm) / 1_000_000,
      1,
    );
    const recordedAt = new Date(Math.round(simTimeMs + rtcDriftMs)).toISOString();

    const bkkHour = this.getBangkokLocalHour(simTimeMs);
    const airTempC = this.simulateAirTemperatureC(bkkHour);
    const speedOfSoundMs = 331.3 + 0.606 * airTempC;

    // Physical vertical distance from transducer under bridge down to water surface
    const trueWaterSurfaceMsl = this.measureWaterSurfaceMsl(simTimeMs);
    const trueDistanceMm = (this.station.sensorElevationMsl - trueWaterSurfaceMsl) * 1000;

    // 5-shot ultrasonic burst + temperature-compensated round-trip Time-of-Flight (us)
    const { samplesMm, tofUs } = this.sampleUltrasonicBurst(
      trueDistanceMm,
      speedOfSoundMs,
    );

    // Local MCU adaptive sampling evaluation (NORMAL 600s <-> FAST_ALARM 60s)
    this.updateAdaptiveSamplingMode(simTimeMs, samplesMm);

    // Solar charging curve & battery voltage update
    const solarMa = this.simulateSolarCurrentMa(bkkHour);
    const dtSimHours =
      this.lastWakeSimTimeMs !== null
        ? Math.max(0, (simTimeMs - this.lastWakeSimTimeMs) / 3_600_000)
        : this.getSamplingIntervalSimSeconds() / 3600;
    this.updateBatteryVoltage(solarMa, dtSimHours);
    this.lastWakeSimTimeMs = simTimeMs;

    const rssiDbm = Math.round(
      this.station.baselineRssiDbm + (this.random() * 2 - 1) * 5,
    );

    this.seq += 1;
    const record: RawTelemetryInput = {
      seq: this.seq,
      recorded_at: recordedAt,
      samples_mm: samplesMm,
      tof_us: tofUs,
      air_temp_c: airTempC,
      battery_v: this.batteryV,
      solar_ma: solarMa,
      rssi_dbm: rssiDbm,
      sampling_mode: this.samplingMode,
      rtc_drift_ms: rtcDriftMs,
    };

    // Store-and-Forward flash buffer (preserve original seq and recorded_at)
    this.flashBuffer.push(record);
    if (this.flashBuffer.length > this.maxFlashBufferSize) {
      this.flashBuffer.shift();
    }

    // Attempt 4G transmission
    if (this.isForcedOffline()) {
      if (this.enableLogging) {
        console.log(
          `[${this.station.deviceId}] FORCED_OFFLINE seq=${this.seq} buffered=${this.flashBuffer.length}`,
        );
      }
      return {
        seq: this.seq,
        recordedAt,
        samplingMode: this.samplingMode,
        transmitted: false,
        flushedCount: 0,
        bufferDepth: this.flashBuffer.length,
        dropReason: 'FORCED_OFFLINE',
      };
    }

    if (this.random() < this.networkDropProbability) {
      if (this.enableLogging) {
        console.log(
          `[${this.station.deviceId}] 4G drop simulated seq=${this.seq} retained in flash buffer (depth=${this.flashBuffer.length})`,
        );
      }
      return {
        seq: this.seq,
        recordedAt,
        samplingMode: this.samplingMode,
        transmitted: false,
        flushedCount: 0,
        bufferDepth: this.flashBuffer.length,
        dropReason: 'CELLULAR_DROP',
      };
    }

    let totalFlushed = 0;
    try {
      while (this.flashBuffer.length > 0) {
        const batch = this.flashBuffer.slice(0, MAX_UPLOAD_BATCH_SIZE);
        const response = await this.fetchImpl(this.ingestUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Device-Token': this.station.deviceToken,
          },
          body: JSON.stringify({
            device_id: this.station.deviceId,
            firmware_version: FIRMWARE_VERSION,
            sampling_mode: this.samplingMode,
            buffer_depth: this.flashBuffer.length,
            records: batch,
          }),
        });

        if (!response.ok) {
          if (this.enableLogging) {
            console.warn(
              `[${this.station.deviceId}] HTTP ${response.status} on ingest; keeping ${this.flashBuffer.length} records in flash buffer`,
            );
          }
          return {
            seq: this.seq,
            recordedAt,
            samplingMode: this.samplingMode,
            transmitted: totalFlushed > 0,
            flushedCount: totalFlushed,
            bufferDepth: this.flashBuffer.length,
            dropReason: 'HTTP_ERROR',
          };
        }

        this.flashBuffer.splice(0, batch.length);
        totalFlushed += batch.length;
      }

      if (this.enableLogging) {
        const batchNote = totalFlushed > 1 ? ` (flushed batch of ${totalFlushed})` : '';
        console.log(
          `[${this.station.deviceId}] Sent seq=${this.seq}${batchNote} mode=${this.samplingMode} trueLevel=${trueWaterSurfaceMsl.toFixed(3)}m batt=${this.batteryV.toFixed(2)}V solar=${solarMa.toFixed(0)}mA`,
        );
      }

      return {
        seq: this.seq,
        recordedAt,
        samplingMode: this.samplingMode,
        transmitted: true,
        flushedCount: totalFlushed,
        bufferDepth: this.flashBuffer.length,
        dropReason: null,
      };
    } catch {
      if (this.enableLogging) {
        console.warn(
          `[${this.station.deviceId}] Network error posting to API; retained ${this.flashBuffer.length} records in flash buffer`,
        );
      }
      return {
        seq: this.seq,
        recordedAt,
        samplingMode: this.samplingMode,
        transmitted: totalFlushed > 0,
        flushedCount: totalFlushed,
        bufferDepth: this.flashBuffer.length,
        dropReason: 'HTTP_ERROR',
      };
    }
  }

  private sampleUltrasonicBurst(
    trueDistanceMm: number,
    speedOfSoundMs: number,
  ): { samplesMm: number[]; tofUs: number[] } {
    const samplesMm: number[] = [];
    const tofUs: number[] = [];

    for (let shot = 0; shot < BURST_SHOT_COUNT; shot += 1) {
      const roll = this.random();
      let measuredMm: number;

      if (roll < this.echoLossProbability) {
        // ~2% echo loss: either blinding-zone glitch (< 200 mm) or echo timeout (> 10,000 mm)
        if (this.random() < 0.5) {
          measuredMm = 50 + this.random() * 130;
        } else {
          measuredMm = 10_500 + this.random() * 1500;
        }
      } else if (roll < this.echoLossProbability + this.debrisSpikeProbability) {
        // ~6% floating debris / passing boat: sudden shorter reflection distance
        const objectHeightMm = 350 + this.random() * 1100;
        measuredMm = Math.max(240, trueDistanceMm - objectHeightMm);
      } else {
        // Normal water reflection with +-8 mm surface ripple noise (triangular distribution)
        const rippleMm = (this.random() + this.random() - 1) * 8;
        measuredMm = Math.max(205, trueDistanceMm + rippleMm);
      }

      const roundedMm = roundTo(measuredMm, 1);
      // Round-trip Time-of-Flight (microseconds) adjusted by ambient air temperature
      const roundTripUs = roundTo(
        ((2 * (roundedMm / 1000)) / speedOfSoundMs) * 1_000_000,
        1,
      );

      samplesMm.push(roundedMm);
      tofUs.push(roundTripUs);
    }

    return { samplesMm, tofUs };
  }

  private updateAdaptiveSamplingMode(
    simTimeMs: number,
    samplesMm: readonly number[],
  ): void {
    const validMm = samplesMm.filter(
      (s) => s >= ULTRASONIC_BLINDING_ZONE_MM && s <= ULTRASONIC_MAX_RANGE_MM,
    );
    const localMedianMm = computeMedian(validMm);
    if (localMedianMm === null) {
      return;
    }

    const localWaterMsl = this.station.sensorElevationMsl - localMedianMm / 1000;
    const localFreeboardM = this.station.bankElevationMsl - localWaterMsl;

    let localRiseRateCmHr: number | null = null;
    if (this.lastLocalEstimate !== null) {
      const dtHours = (simTimeMs - this.lastLocalEstimate.simTimeMs) / 3_600_000;
      if (dtHours > 0) {
        localRiseRateCmHr =
          ((localWaterMsl - this.lastLocalEstimate.waterLevelMsl) * 100) / dtHours;
      }
    }
    this.lastLocalEstimate = { simTimeMs, waterLevelMsl: localWaterMsl };

    const nearCritical = localFreeboardM <= this.station.warningFreeboardM;
    const risingRapidly =
      localRiseRateCmHr !== null && localRiseRateCmHr >= FAST_ALARM_RISE_RATE_CM_HR;

    const prevMode = this.samplingMode;
    if (nearCritical || risingRapidly) {
      this.samplingMode = 'FAST_ALARM';
      this.calmStreak = 0;
    } else if (this.samplingMode === 'FAST_ALARM') {
      const safelyBelowAlarm =
        localFreeboardM >
        this.station.warningFreeboardM + NORMAL_HYSTERESIS_FREEBOARD_BUFFER_M;
      const stableRate =
        localRiseRateCmHr === null ||
        Math.abs(localRiseRateCmHr) < NORMAL_HYSTERESIS_RISE_RATE_CM_HR;

      if (safelyBelowAlarm && stableRate) {
        this.calmStreak += 1;
        if (this.calmStreak >= 2) {
          this.samplingMode = 'NORMAL';
          this.calmStreak = 0;
        }
      } else {
        this.calmStreak = 0;
      }
    }

    if (this.enableLogging && prevMode !== this.samplingMode) {
      console.log(
        `[${this.station.deviceId}] Adaptive sampling switched ${prevMode} -> ${this.samplingMode} (freeboard=${localFreeboardM.toFixed(2)}m, riseRate=${localRiseRateCmHr !== null ? localRiseRateCmHr.toFixed(1) : 'n/a'} cm/hr)`,
      );
    }
  }

  private getBangkokLocalHour(simTimeMs: number): number {
    const utcMs = simTimeMs + 7 * 3_600_000;
    const date = new Date(utcMs);
    return date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  }

  private simulateAirTemperatureC(bkkHour: number): number {
    // Bangkok diurnal cycle: ~26°C near 05:00, ~34.5°C near 14:30
    const diurnal = 30.2 + 4.3 * Math.sin(((bkkHour - 8.5) / 24) * 2 * Math.PI);
    const noise = (this.random() * 2 - 1) * 0.35;
    return roundTo(diurnal + noise, 2);
  }

  private simulateSolarCurrentMa(bkkHour: number): number {
    if (bkkHour < 6.0 || bkkHour > 18.5) {
      return roundTo(this.random() * 1.5, 1);
    }
    const dayFraction = (bkkHour - 6.0) / 12.5;
    const clearSkyMa = 490 * Math.sin(Math.PI * dayFraction);
    const cloudFactor = 0.78 + this.random() * 0.25;
    return roundTo(Math.max(0, clearSkyMa * cloudFactor), 1);
  }

  private updateBatteryVoltage(solarMa: number, dtSimHours: number): void {
    const loadMa = this.samplingMode === 'FAST_ALARM' ? 68 : 26;
    const netCurrentA = (solarMa - loadMa) / 1000;
    // Approximate 12V LiFePO4 / SLA pack voltage dynamics
    const deltaV = netCurrentA * dtSimHours * 0.35;
    this.batteryV = roundTo(Math.min(13.85, Math.max(11.45, this.batteryV + deltaV)), 3);
  }
}
