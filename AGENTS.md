# AGENTS.md - Khlong Bang Bua Realistic Canal Sensor & REST API

## Tech Stack & Runtime
- Runtime: Bun (TypeScript strict mode)
- Web Framework: ElysiaJS with @elysiajs/cors
- Architecture: Modular separation between Ingestion/Public REST API (`src/api/`) and Realistic Multi-Node IoT Simulator (`src/simulator/`)

## Domain Rules (Must Preserve)
1. **Strict Layer Separation**:
   - `KhlongBangBuaHydrology` computes shared physical canal water levels along a 4.2 km reach (upstream to downstream) with wave travel time lag, wave attenuation, downstream tide, and pump drawdown.
   - `CanalSensorNode` instances represent independent hardware boxes mounted under bridges. Nodes MUST NOT share memory or read each other's state; they only read physical distance from their own bridge elevation to the water surface below them and POST via HTTP to the REST API.
2. **Realistic Hardware Physics**:
   - Sensors measure raw ultrasonic distance in millimeters (5-shot burst sampling per wake cycle) plus Time-of-Flight (us) adjusted by ambient air temperature.
   - Simulate field noise: surface ripples (+-8 mm), floating debris/boats (~6% chance of sudden shorter distance in individual burst shots), echo loss (~2% chance), RTC clock drift between nodes, solar charging curve by time of day, and 4G network drops (~5-10% chance).
   - Store-and-Forward: Failed HTTP transmissions MUST remain in an internal flash buffer with sequence numbers (`seq`) and original `recorded_at` timestamps, flushing in batches on the next successful connection.
   - Adaptive Sampling: Switch node interval from `NORMAL` (600s sim time) to `FAST_ALARM` (60s sim time) when water rises rapidly or approaches critical level.
3. **Server-Side Processing**:
   - Deduplicate incoming records by `device_id` + `seq`.
   - Apply median filtering on `samples_mm` (ignoring blinding zone < 200 mm and out-of-range > 10000 mm) before converting to `m.MSL` using server-side station calibration (`sensorElevationMsl - medianMm / 1000`).

## Commands
- Install: `bun install`
- Start API Server: `bun run src/api/server.ts`
- Start Multi-Node Simulator: `bun run src/simulator/run.ts`
- Run Tests: `bun test`
