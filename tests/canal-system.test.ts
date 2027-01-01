import { describe, expect, test } from 'bun:test';
import {
  computeFreeboardM,
  computeReachSegment,
  computeRiseRateCmPerHr,
  distanceMmToWaterLevelMsl,
  evaluateAlertStatus,
  filterUltrasonicBurst,
} from '../src/api/processing.ts';
import { createApp } from '../src/api/server.ts';
import { CanalDataStore, MAX_POINTS_PER_STATION } from '../src/api/store.ts';
import { STATIONS, getStationById } from '../src/config/stations.ts';
import { KhlongBangBuaHydrology, SimulationClock } from '../src/simulator/hydrology.ts';
import { CanalSensorNode } from '../src/simulator/sensor-node.ts';

const BASE_TIME_MS = Date.parse('2027-01-01T06:00:00.000Z');

function makeRecord(overrides: {
  seq: number;
  recordedAtMs: number;
  samplesMm: number[];
  samplingMode?: 'NORMAL' | 'FAST_ALARM';
}) {
  return {
    seq: overrides.seq,
    recorded_at: new Date(overrides.recordedAtMs).toISOString(),
    samples_mm: overrides.samplesMm,
    tof_us: overrides.samplesMm.map((mm) => Math.round(((2 * (mm / 1000)) / 349.5) * 1_000_000)),
    air_temp_c: 30.0,
    battery_v: 12.8,
    solar_ma: 320,
    rssi_dbm: -74,
    sampling_mode: overrides.samplingMode ?? 'NORMAL',
    rtc_drift_ms: 120,
  };
}

describe('1. Ultrasonic Burst Median Filtering & Calibration', () => {
  test('rejects boat/debris spikes while preserving accurate median water distance', () => {
    const result = filterUltrasonicBurst([3202, 3198, 950, 3205, 3200]);

    expect(result.valid).toBe(true);
    expect(result.medianMm).toBe(3200);
    expect(result.qualityFlag).toBe('DEBRIS_FILTERED');
    expect(result.spikeSamplesMm).toEqual([950]);
    expect(result.rejectedSamplesMm).toEqual([]);

    const kbb01 = getStationById('KBB-01')!;
    const waterLevelMsl = distanceMmToWaterLevelMsl(
      kbb01.sensorElevationMsl,
      result.medianMm!,
    );
    expect(waterLevelMsl).toBe(0.4); // 3.60 - 3.200 = +0.40 m.MSL
    expect(computeFreeboardM(kbb01.bankElevationMsl, waterLevelMsl)).toBe(1.2);
  });

  test('ignores blinding-zone (< 200 mm) and out-of-range (> 10,000 mm) shots before median', () => {
    const result = filterUltrasonicBurst([75, 199, 3100, 3104, 11_400]);

    expect(result.valid).toBe(true);
    expect(result.validSamplesMm).toEqual([3100, 3104]);
    expect(result.rejectedSamplesMm).toEqual([75, 199, 11_400]);
    expect(result.medianMm).toBe(3102);
    expect(result.qualityFlag).toBe('LOW_SAMPLE_COUNT');
  });

  test('flags SENSOR_FAULT when all shots fall in blinding zone or out of range', () => {
    const result = filterUltrasonicBurst([50, 120, 199.9, 10_001, 15_000]);

    expect(result.valid).toBe(false);
    expect(result.medianMm).toBeNull();
    expect(result.qualityFlag).toBe('SENSOR_FAULT');

    const kbb02 = getStationById('KBB-02')!;
    expect(
      evaluateAlertStatus({
        isOffline: false,
        waterLevelMsl: null,
        bankElevationMsl: kbb02.bankElevationMsl,
      }),
    ).toBe('SENSOR_FAULT');
  });

  test('evaluates rise rate (cm/hr) and alert thresholds accurately', () => {
    const riseRate = computeRiseRateCmPerHr([
      { recordedAtMs: BASE_TIME_MS, waterLevelMsl: 0.4 },
      { recordedAtMs: BASE_TIME_MS + 10 * 60_000, waterLevelMsl: 0.55 },
      { recordedAtMs: BASE_TIME_MS + 20 * 60_000, waterLevelMsl: 0.7 },
    ]);
    expect(riseRate).toBe(90); // +0.30 m (30 cm) in 20 min (1/3 hr) = 90 cm/hr

    // Wat Bang Bua bank elevation is +1.40 m.MSL
    expect(
      evaluateAlertStatus({ isOffline: false, waterLevelMsl: 0.6, bankElevationMsl: 1.4 }),
    ).toBe('NORMAL');
    expect(
      evaluateAlertStatus({ isOffline: false, waterLevelMsl: 0.9, bankElevationMsl: 1.4 }),
    ).toBe('WARNING');
    expect(
      evaluateAlertStatus({ isOffline: false, waterLevelMsl: 1.2, bankElevationMsl: 1.4 }),
    ).toBe('CRITICAL');
    expect(
      evaluateAlertStatus({ isOffline: false, waterLevelMsl: 1.42, bankElevationMsl: 1.4 }),
    ).toBe('OVERFLOW');
    expect(
      evaluateAlertStatus({ isOffline: true, waterLevelMsl: 0.6, bankElevationMsl: 1.4 }),
    ).toBe('OFFLINE');
  });
});

describe('2. Sequence Deduplication, Out-of-Order Sorting & Auth', () => {
  test('deduplicates repeated seq numbers while sorting delayed flash-buffer batches chronologically', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);
    const kbb01 = getStationById('KBB-01')!;

    // First, newer seq=10 arrives live
    const liveRes = await app.handle(
      new Request('http://localhost:3000/api/v1/ingest/telemetry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': kbb01.deviceToken,
        },
        body: JSON.stringify({
          device_id: kbb01.deviceId,
          records: [
            makeRecord({
              seq: 10,
              recordedAtMs: BASE_TIME_MS + 30 * 60_000,
              samplesMm: [3000, 3002, 2998, 3001, 2999],
            }),
          ],
        }),
      }),
    );
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as { accepted_count: number; duplicate_count: number };
    expect(liveBody.accepted_count).toBe(1);
    expect(liveBody.duplicate_count).toBe(0);

    // Next, delayed offline flash-buffer batch arrives out of order with seq=7, 8, 9 + duplicate seq=10
    const batchRes = await app.handle(
      new Request('http://localhost:3000/api/v1/ingest/telemetry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': kbb01.deviceToken,
        },
        body: JSON.stringify({
          device_id: kbb01.deviceId,
          records: [
            makeRecord({
              seq: 8,
              recordedAtMs: BASE_TIME_MS + 10 * 60_000,
              samplesMm: [3150, 3152, 1100, 3148, 3150], // includes debris spike
            }),
            makeRecord({
              seq: 7,
              recordedAtMs: BASE_TIME_MS,
              samplesMm: [3200, 3201, 3199, 3200, 3202],
            }),
            makeRecord({
              seq: 10, // duplicate!
              recordedAtMs: BASE_TIME_MS + 30 * 60_000,
              samplesMm: [3000, 3002, 2998, 3001, 2999],
            }),
            makeRecord({
              seq: 9,
              recordedAtMs: BASE_TIME_MS + 20 * 60_000,
              samplesMm: [3080, 3082, 120, 3078, 3080], // includes blinding zone glitch
            }),
          ],
        }),
      }),
    );

    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as {
      received_count: number;
      accepted_count: number;
      duplicate_count: number;
    };
    expect(batchBody.received_count).toBe(4);
    expect(batchBody.accepted_count).toBe(3);
    expect(batchBody.duplicate_count).toBe(1);

    // Fetch timeseries with raw diagnostics and confirm strict chronological ordering
    const tsRes = await app.handle(
      new Request('http://localhost:3000/api/v1/stations/KBB-01/timeseries?limit=20&include_raw=true'),
    );
    expect(tsRes.status).toBe(200);
    const tsBody = (await tsRes.json()) as {
      count: number;
      include_raw: boolean;
      points: Array<{ seq: number; recorded_at: string; water_level_msl: number; raw?: { spike_count: number } }>;
    };
    expect(tsBody.count).toBe(4);
    expect(tsBody.include_raw).toBe(true);
    expect(tsBody.points.map((p) => p.seq)).toEqual([7, 8, 9, 10]);

    for (let i = 1; i < tsBody.points.length; i += 1) {
      expect(Date.parse(tsBody.points[i]!.recorded_at)).toBeGreaterThan(
        Date.parse(tsBody.points[i - 1]!.recorded_at),
      );
    }
    expect(tsBody.points[1]!.raw?.spike_count).toBe(1);
    expect(tsBody.points[1]!.water_level_msl).toBe(0.45); // 3.60 - 3.150
  });

  test('enforces X-Device-Token authentication and 1,000-point station ring buffer cap', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);
    const kbb01 = getStationById('KBB-01')!;
    const kbb02 = getStationById('KBB-02')!;

    // Missing token -> 401
    const noTokenRes = await app.handle(
      new Request('http://localhost:3000/api/v1/ingest/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: kbb01.deviceId,
          records: [makeRecord({ seq: 1, recordedAtMs: BASE_TIME_MS, samplesMm: [3100] })],
        }),
      }),
    );
    expect(noTokenRes.status).toBe(401);

    // Token for KBB-02 used to post for KBB-01 -> 403
    const mismatchRes = await app.handle(
      new Request('http://localhost:3000/api/v1/ingest/telemetry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': kbb02.deviceToken,
        },
        body: JSON.stringify({
          device_id: kbb01.deviceId,
          records: [makeRecord({ seq: 1, recordedAtMs: BASE_TIME_MS, samplesMm: [3100] })],
        }),
      }),
    );
    expect(mismatchRes.status).toBe(403);

    // Ring buffer cap at 1,000 points
    const manyRecords = Array.from({ length: 1050 }, (_, idx) =>
      makeRecord({
        seq: idx + 1,
        recordedAtMs: BASE_TIME_MS + idx * 60_000,
        samplesMm: [3100, 3102, 3098, 3101, 3099],
      }),
    );
    store.ingestBatch(kbb01, manyRecords, { receivedAtMs: BASE_TIME_MS });
    const storedSeries = store.getStationTimeSeries('KBB-01', { limit: 1000 });
    expect(storedSeries.length).toBe(MAX_POINTS_PER_STATION);
    expect(storedSeries[0]!.seq).toBe(51);
    expect(storedSeries[storedSeries.length - 1]!.seq).toBe(1050);
  });
});

describe('3. Hydrodynamics Wave Propagation Lag & Attenuation', () => {
  test('UPSTREAM_STORM flood peak arrives strictly KBB-01 < KBB-02 < KBB-03 < KBB-04 with attenuation', () => {
    const clock = new SimulationClock({
      initialTimeScale: 120,
      initialSimMs: BASE_TIME_MS,
      initialWallMs: BASE_TIME_MS,
    });
    const hydrology = new KhlongBangBuaHydrology({
      clock,
      initialScenario: 'NORMAL_FLOW',
      enableLogging: false,
    });

    const baselines = new Map<string, number>();
    for (const station of STATIONS) {
      baselines.set(
        station.stationId,
        hydrology.getWaterLevelMsl(station.chainageKm, BASE_TIME_MS),
      );
    }

    hydrology.setScenario('UPSTREAM_STORM', BASE_TIME_MS);

    const peaks = new Map<string, { peakLevel: number; peakSurge: number; peakTimeSec: number }>();
    for (const station of STATIONS) {
      peaks.set(station.stationId, {
        peakLevel: Number.NEGATIVE_INFINITY,
        peakSurge: Number.NEGATIVE_INFINITY,
        peakTimeSec: 0,
      });
    }

    // Sample every 60 simulated seconds over 4 hours (14,400 s)
    for (let tSec = 0; tSec <= 14_400; tSec += 60) {
      const simMs = BASE_TIME_MS + tSec * 1000;
      for (const station of STATIONS) {
        const level = hydrology.getWaterLevelMsl(station.chainageKm, simMs);
        const surge = level - (baselines.get(station.stationId) ?? 0);
        const current = peaks.get(station.stationId)!;
        if (level > current.peakLevel) {
          peaks.set(station.stationId, {
            peakLevel: level,
            peakSurge: surge,
            peakTimeSec: tSec,
          });
        }
      }
    }

    const p1 = peaks.get('KBB-01')!;
    const p2 = peaks.get('KBB-02')!;
    const p3 = peaks.get('KBB-03')!;
    const p4 = peaks.get('KBB-04')!;

    // Strict upstream-to-downstream flood peak travel lag
    expect(p1.peakTimeSec).toBeLessThan(p2.peakTimeSec);
    expect(p2.peakTimeSec).toBeLessThan(p3.peakTimeSec);
    expect(p3.peakTimeSec).toBeLessThan(p4.peakTimeSec);

    // Travel lag across 1.3 km at c ≈ 0.55 m/s should be > 30 minutes (> 1800 s)
    expect(p2.peakTimeSec - p1.peakTimeSec).toBeGreaterThanOrEqual(1800);
    expect(p3.peakTimeSec - p2.peakTimeSec).toBeGreaterThanOrEqual(1800);
    expect(p4.peakTimeSec - p3.peakTimeSec).toBeGreaterThanOrEqual(1800);

    // Exponential downstream wave attenuation
    expect(p1.peakSurge).toBeGreaterThan(p2.peakSurge);
    expect(p2.peakSurge).toBeGreaterThan(p3.peakSurge);
    expect(p3.peakSurge).toBeGreaterThan(p4.peakSurge);
    expect(p4.peakSurge).toBeGreaterThan(0.5);
  });

  test('GET /api/v1/canal/timeseries-compare aligns multi-station flood wave peaks in order', async () => {
    const clock = new SimulationClock({
      initialTimeScale: 120,
      initialSimMs: BASE_TIME_MS,
      initialWallMs: BASE_TIME_MS,
    });
    const hydrology = new KhlongBangBuaHydrology({
      clock,
      initialScenario: 'UPSTREAM_STORM',
      scenarioStartSimMs: BASE_TIME_MS,
      enableLogging: false,
    });
    const store = new CanalDataStore(120, BASE_TIME_MS);
    store.updateScenario({ scenario: 'UPSTREAM_STORM' }, BASE_TIME_MS);
    const app = createApp(store);

    // Feed 3.5 hours of simulated storm telemetry (every 5 min) across all 4 stations
    for (let step = 0; step <= 42; step += 1) {
      const simMs = BASE_TIME_MS + step * 5 * 60_000;
      for (const station of STATIONS) {
        const level = hydrology.getWaterLevelMsl(station.chainageKm, simMs);
        const distMm = (station.sensorElevationMsl - level) * 1000;
        store.ingestBatch(
          station,
          [
            makeRecord({
              seq: step + 1,
              recordedAtMs: simMs,
              samplesMm: [distMm, distMm + 2, distMm - 2, distMm + 1, distMm - 1],
            }),
          ],
          { receivedAtMs: Date.now() },
        );
      }
    }

    const res = await app.handle(
      new Request(
        'http://localhost:3000/api/v1/canal/timeseries-compare?limit=60&bucket_seconds=300',
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      peaks: Array<{ station_id: string; peak_level_msl: number; peak_at: string }>;
      timeline: Array<{ timestamp: string; levels_msl: Record<string, number | null> }>;
    };

    expect(body.timeline.length).toBeGreaterThan(20);
    expect(body.peaks[0]!.peak_level_msl).toBeGreaterThan(1.3);
    const peakTimes = body.peaks.map((p) => Date.parse(p.peak_at));
    expect(peakTimes[0]!).toBeLessThan(peakTimes[1]!);
    expect(peakTimes[1]!).toBeLessThan(peakTimes[2]!);
    expect(peakTimes[2]!).toBeLessThan(peakTimes[3]!);
  });
});

describe('4. Backwater Scenario & Reach Segment Hydraulics', () => {
  test('LAT_PHRAO_BACKWATER flips downstream reach flow_status to BACKWATER_REVERSE', async () => {
    const clock = new SimulationClock({
      initialTimeScale: 120,
      initialSimMs: BASE_TIME_MS,
      initialWallMs: BASE_TIME_MS,
    });
    const hydrology = new KhlongBangBuaHydrology({
      clock,
      initialScenario: 'NORMAL_FLOW',
      enableLogging: false,
    });
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);

    const postAllStations = async (simMs: number, seq: number) => {
      for (const station of STATIONS) {
        const level = hydrology.getWaterLevelMsl(station.chainageKm, simMs);
        const distMm = (station.sensorElevationMsl - level) * 1000;
        const res = await app.handle(
          new Request('http://localhost:3000/api/v1/ingest/telemetry', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Device-Token': station.deviceToken,
            },
            body: JSON.stringify({
              device_id: station.deviceId,
              records: [
                makeRecord({
                  seq,
                  recordedAtMs: simMs,
                  samplesMm: [distMm, distMm + 1, distMm - 1, distMm, distMm + 2],
                }),
              ],
            }),
          }),
        );
        expect(res.status).toBe(200);
      }
    };

    // Baseline NORMAL_FLOW: all reaches flow downstream
    await postAllStations(BASE_TIME_MS, 1);
    const normalProfileRes = await app.handle(
      new Request('http://localhost:3000/api/v1/canal/profile'),
    );
    expect(normalProfileRes.status).toBe(200);
    const normalProfile = (await normalProfileRes.json()) as {
      segments: Array<{
        segment_id: string;
        head_diff_m: number;
        flow_status: string;
      }>;
    };
    expect(normalProfile.segments.length).toBe(3);
    for (const seg of normalProfile.segments) {
      expect(seg.flow_status).toBe('FLOWING_DOWNSTREAM');
      expect(seg.head_diff_m).toBeGreaterThan(0.015);
    }

    // Trigger LAT_PHRAO_BACKWATER via sim-control API and advance 45 simulated minutes
    const ctrlRes = await app.handle(
      new Request('http://localhost:3000/api/v1/sim-control/scenario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario: 'LAT_PHRAO_BACKWATER' }),
      }),
    );
    expect(ctrlRes.status).toBe(200);

    hydrology.setScenario('LAT_PHRAO_BACKWATER', BASE_TIME_MS + 60_000);
    const backwaterSimMs = BASE_TIME_MS + 46 * 60_000;
    await postAllStations(backwaterSimMs, 2);

    const bwProfileRes = await app.handle(
      new Request('http://localhost:3000/api/v1/canal/profile'),
    );
    expect(bwProfileRes.status).toBe(200);
    const bwProfile = (await bwProfileRes.json()) as {
      active_scenario: string;
      segments: Array<{
        segment_id: string;
        head_diff_m: number;
        hydraulic_slope_m_per_km: number;
        flow_status: string;
      }>;
    };

    expect(bwProfile.active_scenario).toBe('LAT_PHRAO_BACKWATER');
    const downstreamSegment = bwProfile.segments.find(
      (s) => s.segment_id === 'KBB-03_TO_KBB-04',
    );
    expect(downstreamSegment).toBeDefined();
    expect(downstreamSegment!.flow_status).toBe('BACKWATER_REVERSE');
    expect(downstreamSegment!.head_diff_m).toBeLessThan(-0.015);
    expect(downstreamSegment!.hydraulic_slope_m_per_km).toBeLessThan(0);
  });

  test('PUMP_ACTIVE draws down downstream water level and increases downstream gradient', () => {
    const clock = new SimulationClock({
      initialTimeScale: 120,
      initialSimMs: BASE_TIME_MS,
      initialWallMs: BASE_TIME_MS,
    });
    const hydrology = new KhlongBangBuaHydrology({
      clock,
      initialScenario: 'NORMAL_FLOW',
      enableLogging: false,
    });
    const kbb03 = getStationById('KBB-03')!;
    const kbb04 = getStationById('KBB-04')!;

    const normalKbb04 = hydrology.getWaterLevelMsl(kbb04.chainageKm, BASE_TIME_MS);
    hydrology.setScenario('PUMP_ACTIVE', BASE_TIME_MS);

    const afterPumpMs = BASE_TIME_MS + 45 * 60_000;
    const pumpKbb03 = hydrology.getWaterLevelMsl(kbb03.chainageKm, afterPumpMs);
    const pumpKbb04 = hydrology.getWaterLevelMsl(kbb04.chainageKm, afterPumpMs);

    expect(pumpKbb04).toBeLessThan(normalKbb04 - 0.5);
    const seg = computeReachSegment(kbb03, pumpKbb03, kbb04, pumpKbb04);
    expect(seg.flow_status).toBe('FLOWING_DOWNSTREAM');
    expect(seg.head_diff_m!).toBeGreaterThan(0.35);
  });
});

describe('5. Independent Sensor Node Store-and-Forward & Adaptive Sampling', () => {
  test('retains failed HTTP posts in flash buffer and flushes complete batch on reconnect', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);
    const kbb02 = getStationById('KBB-02')!;

    let simTimeMs = BASE_TIME_MS;
    let simulateOutage = true;
    let postAttemptCount = 0;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      postAttemptCount += 1;
      if (simulateOutage) {
        return new Response('Service Unavailable', { status: 503 });
      }
      const req = new Request(typeof input === 'string' ? input : input.toString(), init);
      return app.handle(req);
    };

    const node = new CanalSensorNode({
      station: kbb02,
      apiBaseUrl: 'http://localhost:3000',
      measureWaterSurfaceMsl: () => 0.35,
      getSimTimeMs: () => simTimeMs,
      getTimeScale: () => 120,
      fetchImpl: mockFetch,
      random: () => 0.5, // deterministic: no random drop, no echo loss, no debris
      networkDropProbability: 0,
      debrisSpikeProbability: 0,
      echoLossProbability: 0,
      enableLogging: false,
    });

    // 3 wake cycles while network fails -> records accumulate in flash buffer
    for (let i = 0; i < 3; i += 1) {
      const outcome = await node.performWakeCycle();
      expect(outcome.transmitted).toBe(false);
      expect(outcome.dropReason).toBe('HTTP_ERROR');
      expect(outcome.bufferDepth).toBe(i + 1);
      simTimeMs += 600_000;
    }

    const bufferedBeforeReconnect = node.getFlashBufferSnapshot();
    expect(bufferedBeforeReconnect.map((r) => r.seq)).toEqual([1, 2, 3]);

    // Connectivity recovers on 4th wake cycle -> single batch flush of all 4 records
    simulateOutage = false;
    const reconnectOutcome = await node.performWakeCycle();
    expect(reconnectOutcome.transmitted).toBe(true);
    expect(reconnectOutcome.flushedCount).toBe(4);
    expect(reconnectOutcome.bufferDepth).toBe(0);
    expect(postAttemptCount).toBe(4);

    // Confirm server received all 4 records with original seq & recorded_at timestamps
    const stored = store.getStationTimeSeries('KBB-02', { limit: 10, includeRaw: true });
    expect(stored.map((p) => p.seq)).toEqual([1, 2, 3, 4]);
    expect(stored[0]!.recorded_at).toBe(bufferedBeforeReconnect[0]!.recorded_at);
    expect(stored[0]!.raw?.samples_mm.length).toBe(5);
    expect(stored[0]!.raw?.tof_us.length).toBe(5);
  });

  test('switches adaptively from NORMAL (600s) to FAST_ALARM (60s) on rapid rise or low freeboard', async () => {
    const kbb02 = getStationById('KBB-02')!; // bank +1.40 m.MSL
    let simTimeMs = BASE_TIME_MS;
    let currentWaterMsl = 0.3;

    const okFetch = async () =>
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 });

    const node = new CanalSensorNode({
      station: kbb02,
      apiBaseUrl: 'http://localhost:3000',
      measureWaterSurfaceMsl: () => currentWaterMsl,
      getSimTimeMs: () => simTimeMs,
      getTimeScale: () => 120,
      fetchImpl: okFetch,
      random: () => 0.5,
      networkDropProbability: 0,
      debrisSpikeProbability: 0,
      echoLossProbability: 0,
      enableLogging: false,
    });

    // Calm water -> NORMAL (600s)
    await node.performWakeCycle();
    expect(node.getSamplingMode()).toBe('NORMAL');
    expect(node.getSamplingIntervalSimSeconds()).toBe(600);

    // Rapid rise (+20 cm in 10 min = 120 cm/hr) -> FAST_ALARM (60s)
    simTimeMs += 600_000;
    currentWaterMsl = 0.5;
    await node.performWakeCycle();
    expect(node.getSamplingMode()).toBe('FAST_ALARM');
    expect(node.getSamplingIntervalSimSeconds()).toBe(60);

    // Sustained calm water safely below warning -> hysteresis returns to NORMAL after 2 calm cycles
    simTimeMs += 600_000;
    currentWaterMsl = 0.5;
    await node.performWakeCycle();
    expect(node.getSamplingMode()).toBe('FAST_ALARM'); // streak 1

    simTimeMs += 600_000;
    currentWaterMsl = 0.5;
    await node.performWakeCycle();
    expect(node.getSamplingMode()).toBe('NORMAL'); // streak 2 -> returned
  });
});

describe('6. Dashboard Endpoints & Sim-Control API Validation', () => {
  test('serves lightweight single-page web test console at GET /', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);

    const res = await app.handle(new Request('http://localhost:3000/'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('Longitudinal Canal Profile');
    expect(html).toContain('Multi-Station Hydrograph');
    expect(html).toContain('UPSTREAM_STORM');
    expect(html).toContain('LAT_PHRAO_BACKWATER');
    expect(html).toContain('PUMP_ACTIVE');
  });

  test('exposes stations list, sim-control updates, and handles 404/400 gracefully', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);

    const stationsRes = await app.handle(new Request('http://localhost:3000/api/v1/stations'));
    expect(stationsRes.status).toBe(200);
    const stationsBody = (await stationsRes.json()) as {
      total_stations: number;
      stations: Array<{ station_id: string; alert_status: string }>;
    };
    expect(stationsBody.total_stations).toBe(4);
    expect(stationsBody.stations.map((s) => s.station_id)).toEqual([
      'KBB-01',
      'KBB-02',
      'KBB-03',
      'KBB-04',
    ]);

    // Update scenario using TIME_SCALE alias + force_offline_node
    const updateRes = await app.handle(
      new Request('http://localhost:3000/api/v1/sim-control/scenario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: 'UPSTREAM_STORM',
          TIME_SCALE: 240,
          force_offline_node: 'NODE-KBB-02',
        }),
      }),
    );
    expect(updateRes.status).toBe(200);
    const scenarioBody = (await updateRes.json()) as {
      scenario: string;
      time_scale: number;
      offline_nodes: string[];
    };
    expect(scenarioBody.scenario).toBe('UPSTREAM_STORM');
    expect(scenarioBody.time_scale).toBe(240);
    expect(scenarioBody.offline_nodes).toEqual(['KBB-02']);

    // Unknown station returns 404
    const notFoundRes = await app.handle(
      new Request('http://localhost:3000/api/v1/stations/KBB-99/timeseries'),
    );
    expect(notFoundRes.status).toBe(404);

    // Invalid offline node returns 400
    const badNodeRes = await app.handle(
      new Request('http://localhost:3000/api/v1/sim-control/scenario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force_offline_node: 'INVALID-NODE' }),
      }),
    );
    expect(badNodeRes.status).toBe(400);

    // Invalid ISO-8601 timestamp rejected by TypeBox schema
    const kbb01 = getStationById('KBB-01')!;
    const badTimestampRes = await app.handle(
      new Request('http://localhost:3000/api/v1/ingest/telemetry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': kbb01.deviceToken,
        },
        body: JSON.stringify({
          device_id: kbb01.deviceId,
          records: [
            {
              seq: 1,
              recorded_at: 'not-a-timestamp',
              samples_mm: [3100, 3102, 3098, 3101, 3099],
              air_temp_c: 30,
              battery_v: 12.6,
              solar_ma: 200,
              rssi_dbm: -75,
            },
          ],
        }),
      }),
    );
    expect(badTimestampRes.status).toBe(422);
  });

  test('sensor node computes temperature-compensated ToF and respects forced offline state', async () => {
    const kbb01 = getStationById('KBB-01')!;
    let forcedOffline = true;

    const okFetch = async () =>
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 });

    const node = new CanalSensorNode({
      station: kbb01,
      apiBaseUrl: 'http://localhost:3000',
      measureWaterSurfaceMsl: () => 0.4, // distance = (3.60 - 0.40) * 1000 = 3200 mm
      getSimTimeMs: () => BASE_TIME_MS,
      getTimeScale: () => 120,
      isForcedOffline: () => forcedOffline,
      fetchImpl: okFetch,
      random: () => 0.5, // zero ripple noise, zero echo loss, zero debris
      networkDropProbability: 0,
      debrisSpikeProbability: 0,
      echoLossProbability: 0,
      enableLogging: false,
    });

    const offlineOutcome = await node.performWakeCycle();
    expect(offlineOutcome.transmitted).toBe(false);
    expect(offlineOutcome.dropReason).toBe('FORCED_OFFLINE');
    expect(offlineOutcome.bufferDepth).toBe(1);

    const record = node.getFlashBufferSnapshot()[0]!;
    expect(record.samples_mm).toEqual([3200, 3200, 3200, 3200, 3200]);
    const expectedSpeedOfSound = 331.3 + 0.606 * record.air_temp_c;
    const expectedTofUs = ((2 * 3.2) / expectedSpeedOfSound) * 1_000_000;
    expect(Math.abs(record.tof_us![0]! - expectedTofUs)).toBeLessThan(1.0);

    // Restore online and verify flush
    forcedOffline = false;
    const onlineOutcome = await node.performWakeCycle();
    expect(onlineOutcome.transmitted).toBe(true);
    expect(onlineOutcome.flushedCount).toBe(2);
    expect(onlineOutcome.bufferDepth).toBe(0);
  });
});
