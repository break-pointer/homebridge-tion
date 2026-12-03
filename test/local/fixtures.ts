import { FrameCode } from '../../src/local/protocol';
import { BreezerState, DeviceType, StationState, ZoneState } from '../../src/local/state';

export interface Packet {
  frameCode: number;
  body: Buffer;
}

interface ZoneOptions {
  name?: string;
  hwId?: number;
  mode?: number;
  maxCo2?: number;
  targetTemp?: number;
  maxNoise?: number;
  targetHumidity?: number;
  maxPm25?: number;
  maxPm10?: number;
  temperature?: number;
  humidity?: number;
  co2?: number;
  pm25?: number;
  pm10?: number;
  radon?: number;
}

interface DeviceOptions {
  mac?: string;
  zoneHwId?: number;
  name?: string;
  firmware?: number;
  hardware?: number;
  serial?: string;
  status?: number;
  signal?: number;
}

interface BreezerOptions extends DeviceOptions {
  on?: boolean;
  speed?: number;
  maxSpeed?: number;
  tempIn?: number;
  tempOut?: number;
  targetTemp?: number;
  heaterInstalled?: boolean;
  heaterEnabled?: boolean;
  gate?: number;
  autoSpeedMin?: number;
  autoSpeedMax?: number;
  runSeconds?: number;
  filterSeconds?: number;
  errors?: number;
  remoteControlled?: boolean;
}

interface SensorOptions extends DeviceOptions {
  co2?: number;
  temperature?: number;
  humidity?: number;
}

class Writer {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  public skip(length: number): void {
    this.offset += length;
  }

  public u8(value: number): void {
    this.buffer.writeUInt8(value, this.offset);
    this.offset += 1;
  }

  public i8(value: number): void {
    this.buffer.writeInt8(value, this.offset);
    this.offset += 1;
  }

  public u16(value: number): void {
    this.buffer.writeUInt16LE(value, this.offset);
    this.offset += 2;
  }

  public i16(value: number): void {
    this.buffer.writeInt16LE(value, this.offset);
    this.offset += 2;
  }

  public u32(value: number): void {
    this.buffer.writeUInt32LE(value, this.offset);
    this.offset += 4;
  }

  public i32(value: number): void {
    this.buffer.writeInt32LE(value, this.offset);
    this.offset += 4;
  }

  public f32(value: number): void {
    this.buffer.writeFloatLE(value, this.offset);
    this.offset += 4;
  }

  public bool(value: boolean): void {
    this.u8(value ? 1 : 0);
  }

  public bytes(value: Buffer): void {
    value.copy(this.buffer, this.offset);
    this.offset += value.length;
  }

  public ascii(value: string, length: number): void {
    Buffer.from(value, 'ascii').copy(this.buffer, this.offset, 0, length);
    this.offset += length;
  }

  public utf16(value: string, length: number): void {
    Buffer.from(value, 'utf16le').copy(this.buffer, this.offset, 0, length);
    this.offset += length;
  }
}

function parseMac(mac: string): Buffer {
  const bytes = Buffer.from(mac.replace(/:/g, ''), 'hex');
  if (bytes.length !== 6) {
    throw new Error(`Invalid synthetic MAC: ${mac}`);
  }
  return bytes;
}

const ZONE_PAYLOAD_SIZE = 225;
const DEVICE_HEADER_SIZE = 6;
const DEVICE_PAYLOAD_BASE_SIZE = 136;

function buildDeviceBody(
  devType: number,
  options: DeviceOptions,
  specificLength: number,
  writeSpecific: (writer: Writer) => void,
): Buffer {
  const body = Buffer.alloc(DEVICE_HEADER_SIZE + DEVICE_PAYLOAD_BASE_SIZE + specificLength);
  const w = new Writer(body);
  w.u32(1);
  w.u16(0x101);
  w.u16(devType);
  w.u16(0);
  w.u16(options.firmware ?? 0x0102);
  w.u16(options.hardware ?? 0x0001);
  w.bytes(parseMac(options.mac ?? 'aabbccddeeff'));
  w.skip(2);
  w.i32(options.zoneHwId ?? 1);
  w.skip(4);
  w.u8(options.status ?? 1);
  w.u8(options.signal ?? 0);
  w.ascii(options.serial ?? 'SN0000000000001', 15);
  w.skip(17);
  w.skip(6);
  w.utf16(options.name ?? 'Breezer', 40);
  w.skip(32);
  writeSpecific(w);
  return body;
}

export function firstPacket(sequence: number): Packet {
  const body = Buffer.alloc(4);
  body.writeUInt32LE(sequence, 0);
  return {frameCode: FrameCode.SystemStateFirst, body};
}

export function lastPacket(count: number): Packet {
  const body = Buffer.alloc(4);
  body.writeUInt32LE(count, 0);
  return {frameCode: FrameCode.SystemStateLast, body};
}

export function buildZonePacket(options: ZoneOptions = {}): Packet {
  const body = Buffer.alloc(DEVICE_HEADER_SIZE + ZONE_PAYLOAD_SIZE);
  const w = new Writer(body);
  w.u32(1);
  w.u16(0x100);
  w.skip(2);
  w.i32(options.hwId ?? 1);
  w.i16(options.mode ?? 0);
  w.f32(options.maxCo2 ?? 800);
  w.f32(options.targetTemp ?? 22);
  w.f32(options.maxNoise ?? 30);
  w.f32(options.targetHumidity ?? 40);
  w.f32(options.maxPm25 ?? 35);
  w.f32(options.maxPm10 ?? 50);
  w.skip(4);
  w.skip(4);
  w.skip(1);
  w.skip(1);
  w.skip(2);
  w.skip(4);
  w.skip(4);
  w.f32(options.temperature !== undefined ? options.temperature : 20);
  w.f32(options.humidity !== undefined ? options.humidity : 40);
  w.f32(options.co2 !== undefined ? options.co2 : 600);
  w.f32(options.pm25 !== undefined ? options.pm25 : 10);
  w.f32(options.pm10 !== undefined ? options.pm10 : 15);
  w.f32(options.radon !== undefined ? options.radon : NaN);
  w.skip(16);
  w.utf16(options.name ?? 'Zone', 100);
  w.u8(0);
  w.skip(32);
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

export function buildO2Packet(options: BreezerOptions = {}): Packet {
  const body = buildDeviceBody(0x1004, options, 51, w => {
    w.bool(false);
    w.bool(options.on ?? true);
    w.f32(options.tempIn ?? -14);
    w.f32(options.tempOut ?? 25);
    w.f32(options.speed ?? 2);
    w.f32(0);
    w.f32(options.targetTemp ?? 25);
    w.bool(false);
    w.bool(options.heaterInstalled ?? true);
    w.bool(options.heaterEnabled ?? true);
    w.bool(false);
    w.i32(options.runSeconds ?? 1000);
    w.i32(options.filterSeconds ?? 2000);
    w.i32(options.errors ?? 0);
    w.bool(options.remoteControlled ?? false);
    w.f32(options.autoSpeedMin ?? 0);
    w.f32(options.autoSpeedMax ?? 4);
    w.f32(options.maxSpeed ?? 3);
  });
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

export function build3sPacket(options: BreezerOptions = {}): Packet {
  const body = buildDeviceBody(0x1007, options, 52, w => {
    w.bool(false);
    w.bool(options.on ?? true);
    w.f32(options.tempIn ?? -13);
    w.f32(options.tempOut ?? 19);
    w.f32(options.speed ?? 1);
    w.f32(0);
    w.f32(options.targetTemp ?? 18);
    w.i8(options.gate ?? 2);
    w.bool(false);
    w.bool(options.heaterInstalled ?? true);
    w.bool(options.heaterEnabled ?? true);
    w.bool(false);
    w.i32(options.runSeconds ?? 1000);
    w.i32(options.filterSeconds ?? 2000);
    w.i32(options.errors ?? 0);
    w.bool(options.remoteControlled ?? false);
    w.f32(options.autoSpeedMin ?? 0);
    w.f32(options.autoSpeedMax ?? 5);
    w.f32(options.maxSpeed ?? 6);
  });
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

export function buildStationPacket(options: SensorOptions = {}): Packet {
  const body = buildDeviceBody(0x1000, options, 16, w => {
    w.i8(-50);
    w.f32(options.temperature !== undefined ? options.temperature : 24.3);
    w.f32(options.humidity !== undefined ? options.humidity : 16.4);
    w.f32(options.co2 !== undefined ? options.co2 : 803);
    w.skip(3);
  });
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

export function buildCo2PlusPacket(options: SensorOptions = {}): Packet {
  const body = buildDeviceBody(0x1001, options, 15, w => {
    w.f32(options.temperature !== undefined ? options.temperature : 21);
    w.f32(options.humidity !== undefined ? options.humidity : 40);
    w.f32(options.co2 !== undefined ? options.co2 : 900);
    w.skip(3);
  });
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

export function build4sPacket(options: DeviceOptions = {}): Packet {
  const body = buildDeviceBody(0x1009, options, 0, () => undefined);
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

export function buildCleverPacket(options: DeviceOptions = {}): Packet {
  const body = buildDeviceBody(0x1010, options, 0, () => undefined);
  return {frameCode: FrameCode.SystemStateMiddle, body};
}

const SYNTHETIC_MAC = 'aabbccddeeff';

// One zone and one station device: first + 2 middles + last = 4 packets total.
export const statePackets: Packet[] = [
  firstPacket(3),
  buildZonePacket({
    name: 'Test Zone',
    hwId: 0x12345678,
    mode: 1,
    maxCo2: 800,
    targetTemp: 22,
    maxNoise: 30,
    targetHumidity: 40,
    maxPm25: 35,
    maxPm10: 50,
    temperature: 24.4,
    humidity: 16.5,
    co2: 830,
  }),
  buildStationPacket({ name: 'MagicAir', mac: 'aabbccddeeff', zoneHwId: 1 }),
  lastPacket(4),
];

export const o2Device: BreezerState = {
  type: DeviceType.BreezerO2,
  mac: 'aa:bb:cc:dd:ee:ff',
  macBytes: parseMac(SYNTHETIC_MAC),
  zoneHwId: 1,
  name: 'O2',
  firmware: 0x0102,
  hardware: 0x0001,
  serial: 'SN0000000000001',
  status: 1,
  signal: 0,
  model: 'breezerO2',
  on: true,
  speed: 1,
  maxSpeed: 3,
  tempIn: -14,
  tempOut: 25,
  targetTemp: 25,
  heaterInstalled: true,
  heaterEnabled: true,
  autoSpeedMin: 0,
  autoSpeedMax: 4,
  runSeconds: 1000,
  filterSeconds: 2000,
  errors: 0,
  remoteControlled: false,
};

// Alias used by the device-adapter tests; the values are entirely synthetic.
export const o2State: BreezerState = {...o2Device};

export const stationState: StationState = {
  type: DeviceType.Station,
  mac: 'aa:bb:cc:dd:ee:ff',
  macBytes: parseMac(SYNTHETIC_MAC),
  zoneHwId: 1,
  name: 'MagicAir',
  firmware: 0x0102,
  hardware: 0x0001,
  serial: 'SN0000000000001',
  status: 1,
  signal: 0,
  model: 'magicAir',
  co2: 800,
  temperature: 24,
  humidity: 40,
};

export const threeSDevice: BreezerState = {
  type: DeviceType.Breezer3S,
  mac: 'aa:bb:cc:dd:ee:ff',
  macBytes: parseMac(SYNTHETIC_MAC),
  zoneHwId: 1,
  name: '3S',
  firmware: 0x0102,
  hardware: 0x0001,
  serial: 'SN0000000000001',
  status: 1,
  signal: 0,
  model: 'breezer3',
  on: true,
  speed: 1,
  maxSpeed: 6,
  tempIn: -13,
  tempOut: 19,
  targetTemp: 25,
  heaterInstalled: true,
  heaterEnabled: true,
  gate: 2,
  autoSpeedMin: 0,
  autoSpeedMax: 5,
  runSeconds: 1000,
  filterSeconds: 2000,
  errors: 0,
  remoteControlled: false,
};

export const testZone: ZoneState = {
  name: 'Test Zone',
  hwId: 0x12345678,
  mode: 'manual',
  maxCo2: 800,
  targetTemp: 22,
  maxNoise: 0,
  targetHumidity: 0,
  maxPm25: 0,
  maxPm10: 0,
  temperature: null,
  humidity: null,
  co2: null,
  pm25: null,
  pm10: null,
  radon: null,
};
