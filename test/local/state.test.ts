import { decodeSystemState, parseDevice, parseZone, StateParseError } from '../../src/local/state';
import {
  buildZonePacket, buildO2Packet, build3sPacket, buildStationPacket,
  buildCo2PlusPacket, build4sPacket, buildCleverPacket, firstPacket, lastPacket,
} from './fixtures';

test('zone decodes name, mode, settings and averages', () => {
  const zone = decodeSystemState([firstPacket(2), buildZonePacket({
    name: 'Test Zone', hwId: 0x12345678, mode: 1,
    maxCo2: 800, targetTemp: 22, maxNoise: 30, targetHumidity: 40,
    maxPm25: 35, maxPm10: 50,
    temperature: 24.4, humidity: 16.5, co2: 830,
  }), lastPacket(3)]).zones[0];
  expect(zone.name).toBe('Test Zone');
  expect(zone.hwId).toBe(0x12345678);
  expect(zone.mode).toBe('manual');
  expect(zone.co2).toBeCloseTo(830);
  expect(zone.temperature).toBeCloseTo(24.4);
});

test('O2 decodes speed, dynamic max, temperatures and heater', () => {
  const d = parseDevice(buildO2Packet({ mac: 'aabbccddeeff', zoneHwId: 1, speed: 2,
    maxSpeed: 3, tempIn: -14, tempOut: 25, targetTemp: 25, on: true,
    heaterInstalled: true, heaterEnabled: true, autoSpeedMin: 0, autoSpeedMax: 4 }).body);
  expect(d).toMatchObject({ model: 'breezerO2', speed: 2, maxSpeed: 3, on: true });
});

test('3S decodes the gate', () => {
  const d = parseDevice(build3sPacket({ mac: 'aabbccddeeff', zoneHwId: 1, gate: 2,
    speed: 1, maxSpeed: 6, tempIn: -13, tempOut: 19, targetTemp: 18,
    on: true, heaterInstalled: true, heaterEnabled: true,
    autoSpeedMin: 0, autoSpeedMax: 5 }).body);
  expect(d).toMatchObject({ model: 'breezer3', gate: 2, maxSpeed: 6 });
});

test('station and CO2+ decode their sensors', () => {
  expect(parseDevice(buildStationPacket({ co2: 803, temperature: 24.3, humidity: 16.4 }).body))
    .toMatchObject({ model: 'magicAir', co2: 803 });
  expect(parseDevice(buildCo2PlusPacket({ co2: 900, temperature: 21, humidity: 40 }).body))
    .toMatchObject({ model: 'co2plus', co2: 900 });
});

test('unsupported Clever and 4S are skipped', () => {
  expect(parseDevice(buildCleverPacket({}).body)).toBeNull();
  expect(parseDevice(build4sPacket({}).body)).toBeNull();
});

test('an unsupported 4S device is logged once per process', () => {
  const log = { warn: jest.fn() } as any;
  const packets = [firstPacket(1), build4sPacket({}), lastPacket(1)];
  decodeSystemState(packets, log);
  decodeSystemState(packets, log);
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(log.warn).toHaveBeenCalledWith('Unsupported Tion device type 0x1009; skipping');
});

test('NaN zone averages become null', () => {
  const zone = parseZone(buildZonePacket({ name: 'Empty', hwId: 0, co2: NaN }).body);
  expect(zone.co2).toBeNull();
});

test('truncated records throw StateParseError', () => {
  expect(() => parseDevice(Buffer.alloc(10))).toThrow(StateParseError);
});
