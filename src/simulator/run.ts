import { CANAL_NAME, STATIONS } from '../config/stations.ts';
import { KhlongBangBuaHydrology, SimulationClock } from './hydrology.ts';
import { CanalSensorNode } from './sensor-node.ts';

function parseInitialTimeScale(): number {
  const raw = Number(process.env.TIME_SCALE);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 3600) {
    return raw;
  }
  return 120;
}

async function main(): Promise<void> {
  const apiBaseUrl = process.env.API_BASE_URL ?? 'http://localhost:3000';
  const initialTimeScale = parseInitialTimeScale();
  const pollIntervalMs = Number(process.env.SCENARIO_POLL_MS ?? 2000);

  const clock = new SimulationClock({ initialTimeScale });
  const hydrology = new KhlongBangBuaHydrology({
    clock,
    initialScenario: 'NORMAL_FLOW',
    enableLogging: true,
  });

  console.log(
    `[SIM] Starting ${CANAL_NAME} 4-Node IoT Simulator (API=${apiBaseUrl}, default TIME_SCALE=${initialTimeScale}x)`,
  );

  // Sync initial scenario from API if already up, then poll live for dashboard scenario changes
  await hydrology.syncScenarioOnce(apiBaseUrl);
  hydrology.startScenarioPolling(apiBaseUrl, pollIntervalMs);

  // Instantiate 4 strictly independent bridge-mounted sensor nodes.
  // Each node ONLY receives a physical water-surface callback at its own chainage.
  const nodes = STATIONS.map(
    (station) =>
      new CanalSensorNode({
        station,
        apiBaseUrl,
        measureWaterSurfaceMsl: (simTimeMs) =>
          hydrology.getWaterLevelMsl(station.chainageKm, simTimeMs),
        getSimTimeMs: () => hydrology.getSimulationNowMs(),
        getTimeScale: () => hydrology.getTimeScale(),
        isForcedOffline: () =>
          hydrology.isNodeForcedOffline(station.stationId, station.deviceId),
        enableLogging: true,
      }),
  );

  for (const node of nodes) {
    node.start();
  }

  const shutdown = (signal: string): void => {
    console.log(`[SIM] Received ${signal}; shutting down simulator nodes...`);
    hydrology.stopScenarioPolling();
    for (const node of nodes) {
      node.stop();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main();
