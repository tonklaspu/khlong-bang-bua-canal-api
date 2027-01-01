import {
  CANAL_LENGTH_KM,
  resolveStationId,
  type DeviceId,
  type StationId,
} from '../config/stations.ts';
import type { ScenarioName, ScenarioState } from '../api/store.ts';
import { roundTo } from '../api/processing.ts';

export const WAVE_CELERITY_M_S = 0.55;
export const WAVE_ATTENUATION_PER_KM = 0.11;
export const BACKWATER_CELERITY_M_S = 0.7;
export const PUMP_DRAWDOWN_CELERITY_M_S = 0.8;
export const TIDE_PERIOD_S = 44_714; // Semi-diurnal M2 tidal period (~12.42 hours)
export const SCENARIO_DECAY_TAU_S = 1200; // 20 min simulated drainage decay on scenario switch

/**
 * Monotonically continuous accelerated simulation clock.
 * Changing TIME_SCALE re-anchors the clock so simulated time never jumps backwards.
 */
export class SimulationClock {
  private anchorWallMs: number;
  private anchorSimMs: number;
  private timeScale: number;

  constructor(options?: {
    initialTimeScale?: number;
    initialSimMs?: number;
    initialWallMs?: number;
  }) {
    const wallMs = options?.initialWallMs ?? Date.now();
    this.anchorWallMs = wallMs;
    this.anchorSimMs = options?.initialSimMs ?? wallMs;
    this.timeScale = Math.max(1, options?.initialTimeScale ?? 120);
  }

  nowMs(wallMs = Date.now()): number {
    const elapsedWallMs = Math.max(0, wallMs - this.anchorWallMs);
    return this.anchorSimMs + elapsedWallMs * this.timeScale;
  }

  getTimeScale(): number {
    return this.timeScale;
  }

  setTimeScale(newTimeScale: number, wallMs = Date.now()): void {
    const clamped = Math.min(3600, Math.max(1, newTimeScale));
    if (clamped === this.timeScale) {
      return;
    }
    this.anchorSimMs = this.nowMs(wallMs);
    this.anchorWallMs = wallMs;
    this.timeScale = clamped;
  }
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface HydrologyOptions {
  readonly clock?: SimulationClock;
  readonly initialScenario?: ScenarioName;
  readonly scenarioStartSimMs?: number;
  readonly enableLogging?: boolean;
  readonly fetchImpl?: FetchLike;
}

/**
 * Continuous physical canal hydrodynamics model H(x, t) for Khlong Bang Bua (4.2 km).
 * Computes water surface elevation (m.MSL) at any chainage x in [0, 4.2] km and simulation time t:
 *  - Base downstream hydraulic grade line
 *  - Mild semi-diurnal downstream tide damped upstream
 *  - UPSTREAM_STORM: flood wave traveling at c = 0.55 m/s with exponential attenuation & dispersion
 *  - LAT_PHRAO_BACKWATER: downstream surge propagating upstream (M1 backwater curve)
 *  - PUMP_ACTIVE: downstream pumping station drawdown (M2 curve)
 */
export class KhlongBangBuaHydrology {
  private readonly clock: SimulationClock;
  private readonly enableLogging: boolean;
  private readonly fetchImpl: FetchLike;

  private scenario: ScenarioName;
  private scenarioStartSimMs: number;

  private previousScenario: ScenarioName | null = null;
  private previousScenarioStartSimMs = 0;
  private transitionSimMs = 0;

  private offlineNodes = new Set<StationId>();
  private lastSyncedRevision: number | null = null;
  private lastRemoteScenarioStartedAt: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: HydrologyOptions) {
    this.clock = options?.clock ?? new SimulationClock();
    this.enableLogging = options?.enableLogging ?? true;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.scenario = options?.initialScenario ?? 'NORMAL_FLOW';
    this.scenarioStartSimMs = options?.scenarioStartSimMs ?? this.clock.nowMs();
  }

  getClock(): SimulationClock {
    return this.clock;
  }

  getSimulationNowMs(wallMs = Date.now()): number {
    return this.clock.nowMs(wallMs);
  }

  getTimeScale(): number {
    return this.clock.getTimeScale();
  }

  getScenario(): ScenarioName {
    return this.scenario;
  }

  getOfflineNodes(): StationId[] {
    return [...this.offlineNodes];
  }

  isNodeForcedOffline(stationId: StationId, deviceId?: DeviceId): boolean {
    if (this.offlineNodes.has(stationId)) {
      return true;
    }
    if (deviceId) {
      const resolved = resolveStationId(deviceId);
      if (resolved && this.offlineNodes.has(resolved)) {
        return true;
      }
    }
    return false;
  }

  setOfflineNodes(nodes: readonly string[]): void {
    const next = new Set<StationId>();
    for (const id of nodes) {
      const resolved = resolveStationId(id);
      if (resolved) {
        next.add(resolved);
      }
    }
    this.offlineNodes = next;
  }

  setScenario(nextScenario: ScenarioName, simTimeMs = this.clock.nowMs()): void {
    if (this.scenario !== 'NORMAL_FLOW') {
      this.previousScenario = this.scenario;
      this.previousScenarioStartSimMs = this.scenarioStartSimMs;
      this.transitionSimMs = simTimeMs;
    } else {
      this.previousScenario = null;
    }

    this.scenario = nextScenario;
    this.scenarioStartSimMs = simTimeMs;
  }

  /**
   * Computes continuous canal bed elevation (m.MSL) along the 4.2 km reach.
   */
  getBedElevationMsl(chainageKm: number): number {
    const x = Math.min(CANAL_LENGTH_KM, Math.max(0, chainageKm));
    return -1.78 - 0.09 * x;
  }

  /**
   * Computes continuous water surface elevation H(x, t) in m.MSL at chainage x (km)
   * and simulated timestamp simTimeMs.
   */
  getWaterLevelMsl(chainageKm: number, simTimeMs = this.clock.nowMs()): number {
    const x = Math.min(CANAL_LENGTH_KM, Math.max(0, chainageKm));
    const distFromDownstream = Math.max(0, CANAL_LENGTH_KM - x);
    const tSec = simTimeMs / 1000;

    // 1. Base dry-weather hydraulic grade line (gentle downstream slope ~8.5 cm/km)
    const hBase = 0.45 - 0.085 * x;

    // 2. Downstream semi-diurnal tidal influence damped exponentially upstream
    const tideLagS = (distFromDownstream * 1000) / 0.85;
    const hTide =
      0.065 *
      Math.sin((2 * Math.PI * (tSec - tideLagS)) / TIDE_PERIOD_S) *
      Math.exp(-0.45 * distFromDownstream);

    // 3. Mild background flow fluctuation propagating downstream at wave celerity
    const upstreamTravelS = (x * 1000) / WAVE_CELERITY_M_S;
    const hAmbient =
      0.015 *
      Math.sin((2 * Math.PI * (tSec - upstreamTravelS)) / 7200) *
      Math.exp(-0.08 * x);

    // 4. Active scenario hydrodynamic perturbation
    const activeTauS = (simTimeMs - this.scenarioStartSimMs) / 1000;
    const activeDelta = this.computeScenarioDelta(this.scenario, x, activeTauS);

    // 5. Smoothly decaying residual from the previous scenario (if any)
    let residualDelta = 0;
    if (this.previousScenario !== null) {
      const elapsedSinceSwitchS = Math.max(0, (simTimeMs - this.transitionSimMs) / 1000);
      const decay = Math.exp(-elapsedSinceSwitchS / SCENARIO_DECAY_TAU_S);
      if (decay > 0.005) {
        const prevTauAtSwitchS =
          (this.transitionSimMs - this.previousScenarioStartSimMs) / 1000;
        residualDelta =
          this.computeScenarioDelta(this.previousScenario, x, prevTauAtSwitchS) * decay;
      }
    }

    const rawLevel = hBase + hTide + hAmbient + activeDelta + residualDelta;
    const minPhysicalLevel = this.getBedElevationMsl(x) + 0.15;
    return roundTo(Math.max(minPhysicalLevel, rawLevel), 4);
  }

  private computeScenarioDelta(
    scenario: ScenarioName,
    xKm: number,
    tauSec: number,
  ): number {
    if (tauSec <= 0 || scenario === 'NORMAL_FLOW') {
      return 0;
    }

    const distFromDownstream = Math.max(0, CANAL_LENGTH_KM - xKm);

    switch (scenario) {
      case 'UPSTREAM_STORM': {
        // Flood wave enters at x=0 and propagates downstream at c = 0.55 m/s
        const travelLagS = (xKm * 1000) / WAVE_CELERITY_M_S;
        const tauLocal = tauSec - travelLagS;
        if (tauLocal <= 0) {
          return 0;
        }
        // Wave broadens slightly as it moves downstream (diffusive dispersion)
        const timeToPeakS = 1500 + 180 * xKm;
        const u = tauLocal / timeToPeakS;
        // Skewed Nash/gamma-like flood pulse peaking cleanly at u = 1 (value = 1.0)
        const floodPulse = u * u * Math.exp(2 * (1 - u));
        // Sustained storm runoff baseflow tail
        const sustainedRunoff = 0.22 * (1 - Math.exp(-tauLocal / 1200));
        // Exponential downstream attenuation
        const attenuation = Math.exp(-WAVE_ATTENUATION_PER_KM * xKm);
        return (1.15 * floodPulse + sustainedRunoff) * attenuation;
      }

      case 'LAT_PHRAO_BACKWATER': {
        // Downstream Lat Phrao canal surges high and pushes backwater upstream (M1 curve)
        const backwaterLagS = (distFromDownstream * 1000) / BACKWATER_CELERITY_M_S;
        const tauLocal = tauSec - backwaterLagS;
        if (tauLocal <= 0) {
          return 0;
        }
        const ramp = 1 - Math.exp(-tauLocal / 750);
        return 1.35 * ramp * Math.exp(-0.42 * distFromDownstream);
      }

      case 'PUMP_ACTIVE': {
        // Lat Phrao pump station draws water level down near x=4.2 km (M2 drawdown curve)
        const pumpLagS = (distFromDownstream * 1000) / PUMP_DRAWDOWN_CELERITY_M_S;
        const tauLocal = tauSec - pumpLagS;
        if (tauLocal <= 0) {
          return 0;
        }
        const ramp = 1 - Math.exp(-tauLocal / 600);
        return -0.85 * ramp * Math.exp(-0.55 * distFromDownstream);
      }
    }
  }

  /**
   * Fetches GET /api/v1/sim-control/scenario once and applies any live changes.
   */
  async syncScenarioOnce(apiBaseUrl: string): Promise<ScenarioState | null> {
    const url = `${apiBaseUrl.replace(/\/+$/, '')}/api/v1/sim-control/scenario`;
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        return null;
      }

      const remote = (await response.json()) as ScenarioState;
      this.applyRemoteScenario(remote);
      return remote;
    } catch {
      return null;
    }
  }

  applyRemoteScenario(remote: ScenarioState): void {
    const isInitialSync = this.lastSyncedRevision === null;
    if (!isInitialSync && remote.revision === this.lastSyncedRevision) {
      return;
    }

    const prevScenario = this.scenario;
    const prevScale = this.clock.getTimeScale();
    const prevOffline = this.getOfflineNodes().join(',');

    this.clock.setTimeScale(remote.time_scale);
    this.setOfflineNodes(remote.offline_nodes);

    const scenarioRestarted =
      remote.scenario !== this.scenario ||
      (!isInitialSync && remote.scenario_started_at !== this.lastRemoteScenarioStartedAt);

    if (scenarioRestarted) {
      this.setScenario(remote.scenario, this.clock.nowMs());
    } else if (isInitialSync) {
      this.scenario = remote.scenario;
      this.scenarioStartSimMs = this.clock.nowMs();
    }

    this.lastSyncedRevision = remote.revision;
    this.lastRemoteScenarioStartedAt = remote.scenario_started_at;

    const nextOffline = this.getOfflineNodes().join(',');
    if (
      this.enableLogging &&
      (isInitialSync ||
        prevScenario !== this.scenario ||
        prevScale !== this.clock.getTimeScale() ||
        prevOffline !== nextOffline)
    ) {
      console.log(
        `[HYDROLOGY] Synced scenario=${this.scenario} TIME_SCALE=${this.clock.getTimeScale()}x offline=[${nextOffline}] (rev ${remote.revision})`,
      );
    }
  }

  startScenarioPolling(apiBaseUrl: string, pollIntervalMs = 2000): void {
    this.stopScenarioPolling();
    void this.syncScenarioOnce(apiBaseUrl);
    this.pollTimer = setInterval(() => {
      void this.syncScenarioOnce(apiBaseUrl);
    }, pollIntervalMs);
  }

  stopScenarioPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
