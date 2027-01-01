export type StationId = 'KBB-01' | 'KBB-02' | 'KBB-03' | 'KBB-04';
export type DeviceId = 'NODE-KBB-01' | 'NODE-KBB-02' | 'NODE-KBB-03' | 'NODE-KBB-04';

export interface StationCoordinates {
  readonly lat: number;
  readonly lng: number;
}

export interface StationConfig {
  readonly stationId: StationId;
  readonly deviceId: DeviceId;
  readonly name: string;
  readonly nameTh: string;
  readonly location: string;
  readonly chainageKm: number;
  readonly bedElevationMsl: number;
  readonly bankElevationMsl: number;
  readonly sensorElevationMsl: number;
  readonly warningFreeboardM: number;
  readonly criticalFreeboardM: number;
  readonly coordinates: StationCoordinates;
  readonly deviceToken: string;
  readonly baselineRssiDbm: number;
}

export const CANAL_NAME = 'Khlong Bang Bua (คลองบางบัว)';
export const CANAL_LENGTH_KM = 4.2;

export const STATIONS: readonly StationConfig[] = [
  {
    stationId: 'KBB-01',
    deviceId: 'NODE-KBB-01',
    name: 'Vibhavadi Upstream',
    nameTh: 'คลองบางบัว - ถนนวิภาวดีรังสิต (ต้นน้ำ)',
    location: 'Vibhavadi Rangsit Rd. Bridge (Upstream)',
    chainageKm: 0.2,
    bedElevationMsl: -1.8,
    bankElevationMsl: 1.6,
    sensorElevationMsl: 3.6,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: { lat: 13.8648, lng: 100.5732 },
    deviceToken: process.env.TOKEN_KBB_01 ?? 'kbb-tok-node-01-vibhavadi',
    baselineRssiDbm: -72,
  },
  {
    stationId: 'KBB-02',
    deviceId: 'NODE-KBB-02',
    name: 'Wat Bang Bua Low-Bank',
    nameTh: 'คลองบางบัว - วัดบางบัว (พื้นที่ตลิ่งต่ำ)',
    location: 'Wat Bang Bua Community Bridge (Low-Bank Zone)',
    chainageKm: 1.5,
    bedElevationMsl: -1.9,
    bankElevationMsl: 1.4,
    sensorElevationMsl: 3.4,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: { lat: 13.8602, lng: 100.5819 },
    deviceToken: process.env.TOKEN_KBB_02 ?? 'kbb-tok-node-02-watbangbua',
    baselineRssiDbm: -81,
  },
  {
    stationId: 'KBB-03',
    deviceId: 'NODE-KBB-03',
    name: 'Phahonyothin BTS Bang Bua',
    nameTh: 'คลองบางบัว - ถนนพหลโยธิน (BTS บางบัว)',
    location: 'Phahonyothin Rd. / BTS Bang Bua Bridge',
    chainageKm: 2.8,
    bedElevationMsl: -2.0,
    bankElevationMsl: 1.5,
    sensorElevationMsl: 3.5,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: { lat: 13.8568, lng: 100.5858 },
    deviceToken: process.env.TOKEN_KBB_03 ?? 'kbb-tok-node-03-btsbangbua',
    baselineRssiDbm: -68,
  },
  {
    stationId: 'KBB-04',
    deviceId: 'NODE-KBB-04',
    name: 'Lat Phrao Sluice Gate & Pump',
    nameTh: 'คลองบางบัว - ประตูระบายน้ำและสถานีสูบน้ำคลองลาดพร้าว',
    location: 'Lat Phrao Canal Confluence Sluice Gate / Pump Station',
    chainageKm: 4.1,
    bedElevationMsl: -2.15,
    bankElevationMsl: 1.55,
    sensorElevationMsl: 3.55,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: { lat: 13.8529, lng: 100.5964 },
    deviceToken: process.env.TOKEN_KBB_04 ?? 'kbb-tok-node-04-latphrao',
    baselineRssiDbm: -76,
  },
] as const;

export const STATION_IDS: readonly StationId[] = STATIONS.map((s) => s.stationId);

const STATION_BY_ID = new Map<string, StationConfig>(
  STATIONS.map((station) => [station.stationId, station]),
);

const STATION_BY_DEVICE_ID = new Map<string, StationConfig>(
  STATIONS.map((station) => [station.deviceId, station]),
);

const STATION_BY_TOKEN = new Map<string, StationConfig>(
  STATIONS.map((station) => [station.deviceToken, station]),
);

export function getStationById(stationId: string): StationConfig | undefined {
  return STATION_BY_ID.get(stationId.toUpperCase());
}

export function getStationByDeviceId(deviceId: string): StationConfig | undefined {
  return STATION_BY_DEVICE_ID.get(deviceId.toUpperCase());
}

export function getStationByToken(token: string): StationConfig | undefined {
  return STATION_BY_TOKEN.get(token);
}

export function resolveStationId(identifier: string): StationId | undefined {
  const normalized = identifier.trim().toUpperCase();
  const byStation = STATION_BY_ID.get(normalized);
  if (byStation) {
    return byStation.stationId;
  }
  const byDevice = STATION_BY_DEVICE_ID.get(normalized);
  if (byDevice) {
    return byDevice.stationId;
  }
  return undefined;
}
