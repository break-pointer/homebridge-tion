import { normalizeLocalSnapshot } from '../../src/local/normalize';
import { BreezerState as BackendBreezerState } from '../../src/backend';
import { BreezerState, DeviceState, parseDevice, StationSnapshot } from '../../src/local/state';
import { buildCo2PlusPacket, o2Device, stationState, threeSDevice } from './fixtures';

function snapshotOf(...devices: DeviceState[]): StationSnapshot {
  return { zones: [], devices };
}

function normalizedBreezer(overrides: Partial<BreezerState>): BackendBreezerState {
  const device = normalizeLocalSnapshot(snapshotOf({ ...threeSDevice, ...overrides })).devices[0];
  if (device.state.kind !== 'breezer') {
    throw new Error(`Expected a breezer state, got ${device.state.kind}`);
  }
  return device.state;
}

const NO_CAPABILITIES = {
  heater: false,
  flap: false,
  filter: false,
  recirculation: false,
  backlight: false,
  sound: false,
};

test('a 3S becomes a normalized breezer3S device', () => {
  const result = normalizeLocalSnapshot(snapshotOf(threeSDevice));
  expect(result.devices).toHaveLength(1);
  const device = result.devices[0];
  expect(device.id).toBe('mac:aabbccddeeff');
  expect(device.mac).toBe('aa:bb:cc:dd:ee:ff');
  expect(device.model).toBe('breezer3S');
  expect(device.name).toBe('3S');
  expect(device.online).toBe(true);
  expect(device.capabilities).toEqual({
    heater: true,
    flap: true,
    filter: true,
    recirculation: true,
    backlight: false,
    sound: false,
  });
  expect(device.state).toMatchObject({
    kind: 'breezer',
    on: true,
    speed: 1,
    maxSpeed: 6,
    tempIn: -13,
    tempOut: 19,
    targetTemp: 25,
    heaterEnabled: true,
    gate: 2,
  });
});

test('an O2 keeps its model and drops flap/recirculation', () => {
  const device = normalizeLocalSnapshot(snapshotOf(o2Device)).devices[0];
  expect(device.model).toBe('breezerO2');
  expect(device.capabilities).toEqual({
    heater: true,
    flap: false,
    filter: true,
    recirculation: false,
    backlight: false,
    sound: false,
  });
  expect('gate' in device.state).toBe(false);
});

test('a station becomes magicAir with no backlight in state', () => {
  const device = normalizeLocalSnapshot(snapshotOf(stationState)).devices[0];
  expect(device.model).toBe('magicAir');
  expect(device.id).toBe('mac:aabbccddeeff');
  expect(device.capabilities).toEqual(NO_CAPABILITIES);
  expect(device.state).toEqual({ kind: 'station', co2: 800, temperature: 24, humidity: 40 });
  expect('backlight' in device.state).toBe(false);
  expect('sound' in device.state).toBe(false);
});

test('an unnamed station gets a non-empty display name', () => {
  const device = normalizeLocalSnapshot(snapshotOf({ ...stationState, name: '' })).devices[0];
  expect(device.name).toBe('MagicAir Station');
});

test('a CO2+ sensor becomes co2plus with no capabilities', () => {
  const co2plus = parseDevice(buildCo2PlusPacket({ co2: 900, temperature: 21, humidity: 40 }).body)!;
  const device = normalizeLocalSnapshot(snapshotOf(co2plus)).devices[0];
  expect(device.model).toBe('co2plus');
  expect(device.id).toBe('mac:aabbccddeeff');
  expect(device.capabilities).toEqual(NO_CAPABILITIES);
  expect(device.state).toEqual({ kind: 'co2plus', co2: 900, temperature: 21, humidity: 40 });
});

test('filter life level is filterSeconds over total lifetime', () => {
  const state = normalizedBreezer({ filterSeconds: 3600000, runSeconds: 10800000 });
  expect(state.filterLifeLevel).toBeCloseTo(0.25);
  expect(state.filterChangeIndication).toBe(false);
});

test('an exhausted filter reports a change indication', () => {
  const state = normalizedBreezer({ filterSeconds: 0, runSeconds: 10800000 });
  expect(state.filterLifeLevel).toBe(0);
  expect(state.filterChangeIndication).toBe(true);
});

test('zero filter and run seconds report no life and a change indication', () => {
  const state = normalizedBreezer({ filterSeconds: 0, runSeconds: 0 });
  expect(state.filterLifeLevel).toBe(0);
  expect(state.filterChangeIndication).toBe(true);
});

test('a nearly exhausted filter reports a change indication at the 5% threshold', () => {
  const state = normalizedBreezer({ filterSeconds: 500000, runSeconds: 9500000 });
  expect(state.filterLifeLevel).toBeCloseTo(0.05);
  expect(state.filterChangeIndication).toBe(true);
});

test('offline devices keep their identity but report online false', () => {
  const device = normalizeLocalSnapshot(snapshotOf({ ...threeSDevice, status: 0 })).devices[0];
  expect(device.id).toBe('mac:aabbccddeeff');
  expect(device.online).toBe(false);
});
