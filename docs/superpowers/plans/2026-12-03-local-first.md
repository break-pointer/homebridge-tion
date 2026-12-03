# Local-first MagicAir Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the cloud-backed plugin with a LAN-only client for the Tion MagicAir station's hidden UDP protocol: discovery, full state, breezer/zone commands, HomeKit updates, and a one-time local-hash helper.

**Architecture:** A packet layer (`local/protocol.ts`), a hash module (`local/hash.ts`), state decoders (`local/state.ts`), command builders (`local/commands.ts`), and a UDP station client (`local/station.ts`). HomeKit adapters under `src/devices/` consume snapshots; `src/platform.ts` owns polling, accessory merge/MAC migration, and the command controller. `tion-local-hash` is a separate CLI that derives the 4-byte hash from the old cloud or explicit GUIDs.

**Tech Stack:** TypeScript, Node >= 18 (`dgram`, `crypto`, global `fetch`), Homebridge dynamic platform, Jest + ts-jest, ttypescript/ttsc build.

**Spec:** `docs/superpowers/specs/2026-12-03-local-first-design.md`

## Global Constraints

- UDP port **50310**; frame `length(uint16 LE) | magic 0xEB2BBC99(uint32 LE) | requestId(uint32 LE) | frameCode(uint16 LE) | body | CRC16-CCITT(uint16 BE)`.
- Every state/command body is prefixed by the 4-byte **local hash**, serialized little-endian.
- No Tion cloud call at runtime. The old cloud is used only by `tion-local-hash`.
- Supported devices: MagicAir station (`0x1000`), CO2+ (`0x1001`), O2 (`0x1004`), 3S (`0x1007`). 4S (`0x1009`) and Clever (`0x1010`) are recognized, logged, and skipped.
- The device-reported `maxSpeed` is the current dynamic maximum. Never hardcode 3/4/6; update HomeKit `RotationSpeed.maxValue` when it changes.
- No station backlight switch; local mode disables it.
- The local hash is a secret: never log it or include it in diagnostics.
- Fixtures must use synthetic MACs, names and UUIDs. Never commit the live hash, location GUID, station GUID, or the user's device MACs/names.
- Node `>=18`; the build uses `ttsc` (`npm run build`), not plain `tsc`.
- Each task ends with a commit; do not push.

## Review Focus

These are the input classes/failure modes most likely to bite a user; each is pinned by a test in the owning task.

1. A lost packet in the multi-packet state response: retry; never permanently disable the plugin.
2. A silent station (wrong hash, local control off, reboot, or UDP loss): distinguish from discovery failure, keep probing, and report all likely causes without a restart.
3. MAC migration when a breezer has two cached accessories and the station has a now-removed backlight service.
4. The dynamic `maxSpeed`: clamp commands to it and update HomeKit `RotationSpeed.maxValue` when it changes.
5. `NaN` zone sensor averages and unsupported 4S/Clever records: no `NaN` reaches HomeKit; unsupported devices create no accessories.

---

## File structure

```
src/local/protocol.ts        frame/CRC/magic/frame codes/broadcast/command parsing
src/local/hash.ts            UUID byte transform + 32-bit hash + local hash
src/local/state.ts           zone/device decoders + snapshot types
src/local/commands.ts        O2/3S settings, zone mode, on/off, reset-filter bodies
src/local/station.ts         UDP socket, discovery, query/retry, command, errors
src/devices/base.ts          HomeKit adapter base
src/devices/breezer.ts       AirPurifier/Filter/Heater/outside/recirculation
src/devices/station.ts       CO2/temperature/humidity
src/devices/co2plus.ts       CO2/temperature/humidity
src/devices/factory.ts       state -> device objects
src/accessories_factory.ts   HAP services (station backlight removed)
src/platform.ts              discovery/start, poll, merge, MAC migration, commands
src/platform_config.ts       new config type/sanitize/validate/hash parsing
src/index.ts                 wiring and registration
src/login/old-cloud.ts       minimal old-cloud login + /location client
src/login/hash-cli.ts        tion-local-hash CLI
test/local/*                 protocol, hash, state, commands, station, fixtures/fake
test/devices.test.ts         HomeKit adapters
test/platform.test.ts        platform/migration/commands
test/config.test.ts          config sanitize/validate
test/login/*                 old-cloud and hash CLI
scripts/probe-station.ts     optional hardware probe (not packaged)
```

The old `src/tion/**` cloud client is removed in Task 10; `src/homebridge/framework.ts` and `test/mocks.ts` are extended as needed.

---

### Task 1: Packet framing, CRC, and frame codes

**Files:**
- Create: `src/local/protocol.ts`
- Test: `test/local/protocol.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const LOCAL_PORT = 50310;
  export const MAGIC = 0xeb2bbc99;
  export enum FrameCode {
    Broadcast = 0x4000, BroadcastResponse = 0x4001,
    WifiStateRequest = 0x400d, WifiStateResponse = 0x400e,
    SystemStateRequest = 0x4013,
    SystemStateFirst = 0x4014, SystemStateMiddle = 0x4015, SystemStateLast = 0x4016,
    SetZoneMode = 0x4017,
    DeviceOn = 0x4019, DeviceOff = 0x401a,
    SetO2Settings = 0x4021, Set3sSettings = 0x4023, ResetFilter = 0x4024,
    CommandSuccess = 0x4300, CommandError = 0x4301,
  }
  export function crc16ccitt(data: Buffer): number;
  export function makeFrame(frameCode: number, requestId: number, body?: Buffer): Buffer;
  export interface ParsedFrame { requestId: number; frameCode: number; body: Buffer; }
  export function parseFrame(data: Buffer): ParsedFrame | null;
  export function randomRequestId(): number;
  export interface BroadcastInfo { mac: string; macBytes: Buffer; deviceType: number; firmware: number; }
  export function parseBroadcastInfo(body: Buffer): BroadcastInfo;
  export type CommandResult = { success: true } | { success: false; errorCode: number };
  export function parseCommandResult(frameCode: number, body: Buffer): CommandResult;
  ```

- [ ] **Step 1: Write the failing tests**

```ts
import {
  crc16ccitt, makeFrame, parseFrame, parseBroadcastInfo, parseCommandResult, FrameCode,
} from '../../src/local/protocol';

test('CRC matches the broadcast probe vector', () => {
  const header = Buffer.from('0e0099bc2beb94e103660040', 'hex');
  expect(crc16ccitt(header)).toBe(0x62e3);
});

test('makeFrame builds the exact broadcast frame', () => {
  expect(makeFrame(FrameCode.Broadcast, 0x6603e194).toString('hex'))
    .toBe('0e0099bc2beb94e10366004062e3');
});

test('parseFrame round-trips and rejects corruption', () => {
  const frame = makeFrame(0x4013, 0x12345678, Buffer.from('deadbeef', 'hex'));
  expect(parseFrame(frame)).toEqual({
    requestId: 0x12345678, frameCode: 0x4013, body: Buffer.from('deadbeef', 'hex'),
  });
  const bad = Buffer.from(frame);
  bad[bad.length - 1] ^= 0xff;
  expect(parseFrame(bad)).toBeNull();
});

test('broadcast info decodes MAC, type and firmware', () => {
  const info = parseBroadcastInfo(Buffer.from('aabbccddeeff001001020304', 'hex'));
  expect(info.mac).toBe('aa:bb:cc:dd:ee:ff');
  expect(info.macBytes.toString('hex')).toBe('aabbccddeeff');
  expect(info.deviceType).toBe(0x1000);
  expect(info.firmware).toBe(0x04030201);
});

test('command result decodes success and error', () => {
  expect(parseCommandResult(0x4300, Buffer.alloc(0))).toEqual({ success: true });
  expect(parseCommandResult(0x4301, Buffer.from('07000000', 'hex')))
    .toEqual({ success: false, errorCode: 7 });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/local/protocol.test.ts -v`
Expected: FAIL — module `src/local/protocol` not found.

- [ ] **Step 3: Implement `src/local/protocol.ts`**

Write the frame as 12 header bytes + body + 2 CRC bytes. Validate length, magic and CRC in `parseFrame`; return `null` for any mismatch. `randomRequestId` returns `crypto.randomBytes(4).readUInt32LE(0)`. `parseBroadcastInfo` reads MAC 6, type 2 LE, firmware 4 LE. `parseCommandResult` throws on an unknown frame code.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/local/protocol.test.ts -v`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/local/protocol.ts test/local/protocol.test.ts
git commit -m "feat(local): add UDP frame codec and CRC"
```

---

### Task 2: Local hash

**Files:**
- Create: `src/local/hash.ts`
- Test: `test/local/hash.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function uuidToLocalBytes(uuid: string): Buffer; // 16 bytes
  export function hash32(bytes: Buffer): number;          // uint32
  export function computeLocalHash(locationGuid: string, stationGuid: string): Buffer; // 4 bytes LE
  ```

- [ ] **Step 1: Write the failing tests**

```ts
import { uuidToLocalBytes, hash32, computeLocalHash } from '../../src/local/hash';

test('hash32 matches the APK test vector', () => {
  const bytes = Buffer.from([
    1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,
    21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,
  ]);
  expect(hash32(bytes)).toBe(0x43cd97fa);
});

test('UUID bytes use the APK mixed-endian transform', () => {
  expect(uuidToLocalBytes('11111111-1111-4111-8111-111111111111').toString('hex'))
    .toBe('d744f76df9938c4cb2eb0187bb520eab');
});

test('computeLocalHash returns the little-endian 4-byte hash', () => {
  expect(computeLocalHash(
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ).toString('hex')).toBe('ba8eaa12');
});

test('invalid UUID is rejected', () => {
  expect(() => uuidToLocalBytes('not-a-uuid')).toThrow();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/local/hash.test.ts -v`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/local/hash.ts`**

`uuidToLocalBytes` parses the hyphen-free hex, reverses bytes `0..3`, `4..5`, `6..7`, and keeps `8..15`. `hash32` follows the APK's `UdpUtils.a` (add byte, `h += h<<10`, `h ^= h>>6`, then the final `<<3`, `>>11`, `<<15`, masked to 32 bits). `computeLocalHash` concatenates the two transformed UUIDs, runs `hash32`, and writes the result **little-endian** into 4 bytes. Reject UUIDs that are not 32 hex characters.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/local/hash.test.ts -v`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/local/hash.ts test/local/hash.test.ts
git commit -m "feat(local): add station hash computation"
```

---

### Task 3: State decoders

**Files:**
- Create: `src/local/state.ts`, `test/local/state.test.ts`, `test/local/fixtures.ts`
- Test: `test/local/state.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export enum DeviceType {
    Station = 0x1000, Co2Plus = 0x1001, BreezerO2 = 0x1004,
    Breezer3S = 0x1007, Breezer4S = 0x1009, Clever = 0x1010,
  }
  export type ZoneMode = 'off' | 'manual' | 'auto';
  export interface ZoneState {
    name: string; hwId: number; mode: ZoneMode;
    maxCo2: number; targetTemp: number; maxNoise: number; targetHumidity: number;
    maxPm25: number; maxPm10: number;
    temperature: number | null; humidity: number | null; co2: number | null;
    pm25: number | null; pm10: number | null; radon: number | null;
  }
  export interface DeviceStateBase {
    type: DeviceType; mac: string; macBytes: Buffer; zoneHwId: number;
    name: string; firmware: number; hardware: number; serial: string;
    status: number; signal: number;
  }
  export interface BreezerState extends DeviceStateBase {
    model: 'breezer3' | 'breezerO2';
    on: boolean; speed: number; maxSpeed: number;
    tempIn: number; tempOut: number; targetTemp: number;
    heaterInstalled: boolean; heaterEnabled: boolean;
    gate?: number; autoSpeedMin: number; autoSpeedMax: number;
    runSeconds: number; filterSeconds: number; errors: number;
    remoteControlled: boolean;
  }
  export interface StationState extends DeviceStateBase {
    model: 'magicAir'; co2: number; temperature: number; humidity: number;
  }
  export interface Co2PlusState extends DeviceStateBase {
    model: 'co2plus'; co2: number; temperature: number; humidity: number;
  }
  export type DeviceState = BreezerState | StationState | Co2PlusState;
  export interface StationSnapshot { zones: ZoneState[]; devices: DeviceState[]; }
  export class StateParseError extends Error {}
  export function parseZone(body: Buffer): ZoneState;
  export function parseDevice(body: Buffer): DeviceState | null;
  export function decodeSystemState(packets: { frameCode: number; body: Buffer }[]): StationSnapshot;
  ```
- `test/local/fixtures.ts` produces `{ frameCode, body }` packets with `buildZonePacket`, `buildO2Packet`, `build3sPacket`, `buildStationPacket`, `buildCo2PlusPacket`, and the first/last wrappers.

- [ ] **Step 1: Write the failing tests**

```ts
import { decodeSystemState, parseDevice, parseZone, StateParseError } from '../../src/local/state';
import {
  buildZonePacket, buildO2Packet, build3sPacket, buildStationPacket,
  buildCo2PlusPacket, buildCleverPacket, firstPacket, lastPacket,
} from './fixtures';

test('zone decodes name, mode, settings and averages', () => {
  const zone = decodeSystemState([firstPacket(2), buildZonePacket({
    name: 'Test Zone', hwId: 0x12345678, mode: 1,
    maxCo2: 800, targetTemp: 22, maxNoise: 30, targetHumidity: 40,
    maxPm25: 35, maxPm10: 50,
    temperature: 24.4, humidity: 16.5, co2: 830,
  }) , lastPacket(3)]).zones[0];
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
});

test('NaN zone averages become null', () => {
  const zone = parseZone(buildZonePacket({ name: 'Empty', hwId: 0, co2: NaN }).body);
  expect(zone.co2).toBeNull();
});

test('truncated records throw StateParseError', () => {
  expect(() => parseDevice(Buffer.alloc(10))).toThrow(StateParseError);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/local/state.test.ts -v`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/local/state.ts` and `test/local/fixtures.ts`**

Use the spec §6.4 byte order exactly. Read with bounds checks and throw `StateParseError` on truncation. `decodeSystemState` decodes only `0x4015` packets, ignores `0x4014/0x4016`, and returns zones/devices; `parseDevice` returns `null` for `0x1009`/`0x1010` and unknown types after logging is the caller's job. Convert non-finite zone floats to `null`. The fixtures build realistic packets from the same field order (synthetic MACs/names only).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/local/state.test.ts -v`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/local/state.ts test/local/state.test.ts test/local/fixtures.ts
git commit -m "feat(local): decode zone and device state"
```

---

### Task 4: Command builders

**Files:**
- Create: `src/local/commands.ts`
- Test: `test/local/commands.test.ts`

**Interfaces:**
- Consumes: `BreezerState`, `ZoneState`, `ZoneMode` from `state.ts`.
- Produces:
  ```ts
  export interface BreezerChanges {
    on?: boolean; speed?: number; targetTemp?: number;
    heaterEnabled?: boolean; gate?: number;
  }
  export interface CommandSpec { frameCode: number; body: Buffer; }
  export function buildBreezerSettings(device: BreezerState, changes: BreezerChanges): CommandSpec;
  export interface ZoneModeChanges {
    maxCo2?: number; targetTemp?: number; maxNoise?: number;
    targetHumidity?: number; maxPm25?: number; maxPm10?: number;
  }
  export function buildZoneMode(zone: ZoneState, mode: ZoneMode, changes?: ZoneModeChanges): CommandSpec;
  export function buildDeviceOnOff(mac: Buffer, on: boolean): CommandSpec;
  export function buildResetFilter(mac: Buffer): CommandSpec;
  ```
- Bodies exclude the hash prefix; `LocalStation.sendCommand` prepends it.

- [ ] **Step 1: Write the failing tests**

```ts
import { buildBreezerSettings, buildZoneMode, buildDeviceOnOff, buildResetFilter } from '../../src/local/commands';
import { o2Device, threeSDevice, testZone } from './fixtures';

test('O2 settings body is one group without gate', () => {
  const spec = buildBreezerSettings(o2Device, { speed: 2 });
  expect(spec.frameCode).toBe(0x4021);
  expect(spec.body.toString('hex')).toBe(
    'aabbccddeeff000000400000c84101010000000000008040');
});

test('O2 speed is clamped to the dynamic max', () => {
  // o2Device.maxSpeed is 3, so speed 99 becomes 3.0 (00 00 40 40).
  expect(buildBreezerSettings(o2Device, { speed: 99 }).body.toString('hex'))
    .toBe('aabbccddeeff000040400000c84101010000000000008040');
});

test('3S settings has a gate-bearing group then a repeat', () => {
  const spec = buildBreezerSettings(threeSDevice, { speed: 2 });
  expect(spec.frameCode).toBe(0x4023);
  expect(spec.body.length).toBe(49);
  expect(spec.body.toString('hex')).toBe(
    'aabbccddeeff000000400000c8410101000000000000a04002' +
    'aabbccddeeff000000400000c8410101000000000000a040');
});

test('zone mode body carries hw id, mode and settings', () => {
  const spec = buildZoneMode(testZone, 'manual');
  expect(spec.frameCode).toBe(0x4017);
  expect(spec.body.toString('hex')).toBe(
    '785634120100000048440000b04100000000000000000000000000000000');
});

test('on/off and filter reset use the device MAC', () => {
  expect(buildDeviceOnOff(Buffer.from('aabbccddeeff', 'hex'), true))
    .toEqual({ frameCode: 0x4019, body: Buffer.from('aabbccddeeff', 'hex') });
  expect(buildDeviceOnOff(Buffer.from('aabbccddeeff', 'hex'), false))
    .toEqual({ frameCode: 0x401a, body: Buffer.from('aabbccddeeff', 'hex') });
  expect(buildResetFilter(Buffer.from('aabbccddeeff', 'hex')))
    .toEqual({ frameCode: 0x4024, body: Buffer.from('aabbccddeeff', 'hex') });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/local/commands.test.ts -v`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/local/commands.ts`**

Apply changes over the current device values. Clamp `speed` to `1..device.maxSpeed`, `targetTemp` to `0..30`, and gate to `0..2`. O2 body: MAC, speed float, target float, on byte, heater byte, min float, max float. 3S body: the same group plus gate after max, then the group again without gate. Zone body: `hwId uint32 LE`, `mode uint16 LE` (0 off, 1 manual, 2 auto), then `maxCo2`, `targetTemp`, `maxNoise`, `targetHumidity`, `maxPm25`, `maxPm10` as floats LE. `buildDeviceOnOff` picks `0x4019`/`0x401a`; `buildResetFilter` uses `0x4024`. Do not mutate the input.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/local/commands.test.ts -v`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/local/commands.ts test/local/commands.test.ts
git commit -m "feat(local): build breezer and zone commands"
```

---

### Task 5: UDP station client

**Files:**
- Create: `src/local/station.ts`, `test/local/station.test.ts`, `test/local/fake-station.ts`
- Test: `test/local/station.test.ts`

**Interfaces:**
- Consumes: protocol, hash, state.
- Produces:
  ```ts
  export interface DiscoveredStation {
    mac: string; macBytes: Buffer; host: string;
    deviceType: number; firmware: number;
  }
  export interface LocalStationOptions {
    log: ILog;
    hash: Buffer;
    stationMac?: string;
    listenPort?: number;   // default LOCAL_PORT
    stationPort?: number;  // default LOCAL_PORT
    timeoutMs?: number;    // default 3000
    discoveryHosts?: string[]; // default computed broadcasts + 255.255.255.255
  }
  export interface ILocalStation {
    start(): Promise<void>;
    queryState(): Promise<StationSnapshot>;
    sendCommand(frameCode: number, body?: Buffer): Promise<void>;
    stop(): void;
  }
  export class LocalStation implements ILocalStation {
    readonly selected?: DiscoveredStation;
    constructor(opts: LocalStationOptions);
  }
  export class StationDiscoveryError extends Error {}
  export class StationTimeoutError extends Error {}
  export class IncompleteStateError extends Error {}
  export class CommandError extends Error { constructor(message: string, readonly errorCode: number); }
  ```

- [ ] **Step 1: Write the failing tests**

Use a fake UDP station that binds `127.0.0.1:0`, answers `0x4000` with `0x4001`, verifies the hash on `0x4013`/commands, and returns the Task 3 fixtures. `LocalStation` is constructed with `listenPort: 0`, `stationPort: fake.port`, `discoveryHosts: ['127.0.0.1']`.

```ts
import {
  LocalStation, CommandError, IncompleteStateError, StationDiscoveryError,
} from '../../src/local/station';
import { FakeMagicAirStation } from './fake-station';
import { statePackets } from './fixtures';

test('discovers, selects and queries the station', async () => {
  const fake = new FakeMagicAirStation({ hash, statePackets });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  const snapshot = await client.queryState();
  expect(snapshot.zones[0].name).toBe('Test Zone');
  client.stop(); fake.close();
});

test('a missing middle packet retries and then succeeds', async () => {
  const fake = new FakeMagicAirStation({ hash, statePackets, dropMiddleFirst: true });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  const snapshot = await client.queryState();
  expect(snapshot.zones[0].name).toBe('Test Zone');
  client.stop(); fake.close();
});

test('permanently incomplete state throws IncompleteStateError', async () => {
  const fake = new FakeMagicAirStation({ hash, statePackets, alwaysDropMiddle: true });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  await expect(client.queryState()).rejects.toBeInstanceOf(IncompleteStateError);
  client.stop(); fake.close();
});

test('command success resolves and 0x4301 throws CommandError', async () => {
  const fake = new FakeMagicAirStation({ hash, statePackets });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  await expect(client.sendCommand(0x4021, Buffer.alloc(0))).resolves.toBeUndefined();
  fake.commandError = 7;
  await expect(client.sendCommand(0x4021, Buffer.alloc(0)))
    .rejects.toMatchObject({ errorCode: 7 });
  client.stop(); fake.close();
});

test('stationMac selects among several discovery responses', async () => {
  const fake = new FakeMagicAirStation({ hash, statePackets,
    discoveryMacs: ['aabbccddeeff', '112233445566'] });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'],
    stationMac: '11:22:33:44:55:66' });
  await client.start();
  expect(client.selected?.mac).toBe('11:22:33:44:55:66');
  client.stop(); fake.close();
});

test('unknown stationMac throws StationDiscoveryError', async () => {
  const fake = new FakeMagicAirStation({ hash, statePackets,
    discoveryMacs: ['aabbccddeeff'] });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'],
    stationMac: '112233445566' });
  await expect(client.start()).rejects.toBeInstanceOf(StationDiscoveryError);
  fake.close();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/local/station.test.ts -v`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/local/station.ts` and `test/local/fake-station.ts`**

Bind one UDP socket to `listenPort`; discovery sends `makeFrame(0x4000, id)` to each discovery host and collects `0x4001` responses (source host, MAC). `start` selects by `stationMac`, errors on none/multiple. `queryState` sends `0x4013` with the hash, collects `0x4014/15/16`, compares the received packet count to the last packet's 4-byte total, retries up to 3 times on timeout/incomplete, and calls `decodeSystemState`. `sendCommand` prepends the hash, sends the frame, waits for `0x4300/0x4301`; throw `CommandError` on error, `StationTimeoutError` on timeout. Serialize all requests through one promise queue. `stop` closes the socket. Compute default discovery hosts from `os.networkInterfaces()` IPv4 broadcasts plus `255.255.255.255`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/local/station.test.ts -v`
Expected: PASS (4+ tests).

- [ ] **Step 5: Commit**

```bash
git add src/local/station.ts test/local/station.test.ts test/local/fake-station.ts
git commit -m "feat(local): add UDP station client"
```

---

### Task 6: HomeKit device adapters and accessory factory

**Files:**
- Create: `src/devices/base.ts`, `src/devices/breezer.ts`, `src/devices/station.ts`, `src/devices/co2plus.ts`, `src/devices/factory.ts`
- Modify: `src/accessories_factory.ts`, `src/homebridge/framework.ts`, `test/mocks.ts`
- Test: `test/devices.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ICommandController {
    setBreezerSettings(device: BreezerState, changes: BreezerChanges): Promise<void>;
    setZoneMode(zone: ZoneState, mode: ZoneMode): Promise<void>;
  }
  export abstract class LocalDeviceBase {
    readonly identity: string; readonly mac: string; readonly macBytes: Buffer;
    readonly name: string; readonly modelName: string;
    readonly firmwareRevision: string; readonly hardwareRevision: string;
    readonly isHeaterInstalled: boolean; readonly isAirIntakeInstalled: boolean;
    readonly accessories: IHomebridgeAccessory[];
    reachable: boolean;
    protected constructor(state: DeviceStateBase, log: ILog,
      config: ITionPlatformConfig, controller: ICommandController,
      services: any, characteristics: any);
    abstract addEventHandlers(accessory: IHomebridgeAccessory): void;
    abstract updateState(device: DeviceState, zone: ZoneState | undefined): void;
  }
  export class BreezerDevice extends LocalDeviceBase {
    constructor(state: BreezerState, log: ILog, config: ITionPlatformConfig,
      controller: ICommandController, services: any, characteristics: any);
  }
  export class StationDevice extends LocalDeviceBase {
    constructor(state: StationState, log: ILog, config: ITionPlatformConfig,
      controller: ICommandController, services: any, characteristics: any);
  }
  export class Co2PlusDevice extends LocalDeviceBase {
    constructor(state: Co2PlusState, log: ILog, config: ITionPlatformConfig,
      controller: ICommandController, services: any, characteristics: any);
  }
  export class DevicesFactory {
    constructor(log: ILog, config: ITionPlatformConfig, serviceRegistry: any, characteristicRegistry: any);
    createDevice(state: DeviceState, controller: ICommandController): LocalDeviceBase | null;
  }
  ```
- `AccessoriesFactory.createAccessories(device: LocalDeviceBase): IHomebridgeAccessory[]` keeps the current services but the station has **no backlight Switch**. Every accessory builder sets `accessory.context = { id: device.identity }`; a breezer's outside-temperature accessory uses the same identity.
- `IHomebridgeAccessory` gains `removeService?: (service: any) => void`; `IHomebridgeApi` gains `updatePlatformAccessories?: (accessories: IHomebridgeAccessory[]) => void`.

- [ ] **Step 1: Write the failing tests**

```ts
test('breezer creates the existing services and no station backlight', () => {
  const device = new BreezerDevice(o2State, log, config, controller, services, characteristics);
  const accessories = factory.createAccessories(device);
  expect(accessories[0].getService(services.AirPurifier)).toBeDefined();
  expect(accessories[0].getService(services.FilterMaintenance)).toBeDefined();
  expect(accessories[0].getService(services.HeaterCooler)).toBeDefined();
  expect(accessories[0].getService(services.Switch)).toBeUndefined(); // O2 has no gate
  const station = new StationDevice(stationState, log, config, controller,
    services, characteristics);
  expect(factory.createAccessories(station)[0].getService(services.Switch)).toBeUndefined();
});

test('set handlers call the command controller', async () => {
  const controller = {
    setBreezerSettings: jest.fn().mockResolvedValue(undefined),
    setZoneMode: jest.fn().mockResolvedValue(undefined),
  };
  const hb = new MockHomebridge();
  const device = new BreezerDevice(o2State, log, config, controller as any,
    hb.hap.Service, hb.hap.Characteristic);
  const [accessory] = new AccessoriesFactory(log, hb.hap.Service,
    hb.hap.Characteristic, hb.platformAccessory, hb.hap.uuid.generate)
    .createAccessories(device);
  device.addEventHandlers(accessory);
  const active = accessory.getService(hb.hap.Service.AirPurifier)!
    .getCharacteristic(hb.hap.Characteristic.Active);
  await new Promise<void>((resolve, reject) => active.events.set(0,
    (err: any) => err ? reject(err) : resolve()));
  expect(controller.setBreezerSettings).toHaveBeenCalledWith(o2State, { on: false });
});

test('updateState updates characteristics and dynamic max props', () => {
  const device = new BreezerDevice(o2State, log, config, controller, services, characteristics);
  device.updateState({ ...o2State, maxSpeed: 6, speed: 4 }, undefined);
  const speed = device.accessories[0].getService(services.AirPurifier)!
    .getCharacteristic(characteristics.RotationSpeed);
  expect(speed.value).toBe(4);
  expect(speed.props.maxValue).toBe(6);
});

test('percentSpeed maps raw speed to 0..100', () => {
  const percentConfig = { ...config, percentSpeed: true };
  const device = new BreezerDevice({ ...o2State, speed: 2, maxSpeed: 4 },
    log, percentConfig, controller, services, characteristics);
  device.updateState({ ...o2State, speed: 2, maxSpeed: 4 }, undefined);
  const speed = device.accessories[0].getService(services.AirPurifier)!
    .getCharacteristic(characteristics.RotationSpeed);
  expect(speed.value).toBe(50);
  expect(speed.props.maxValue).toBe(100);
});

test('NaN sensor values do not reach HomeKit', () => {
  const device = new StationDevice({ ...stationState, co2: 800,
    temperature: 24, humidity: 40 }, log, config, controller, services, characteristics);
  device.updateState({ ...stationState, co2: 800, temperature: 24, humidity: 40 }, undefined);
  const co2 = device.accessories[0].getService(services.CarbonDioxideSensor)!
    .getCharacteristic(characteristics.CarbonDioxideLevel);
  expect(Number.isNaN(co2.value)).toBe(false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/devices.test.ts -v`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement the adapters and factory**

Port the existing service layout. `BreezerDevice` keeps `state`/`zone`; `updateState` updates AirPurifier (Active, states, RotationSpeed), FilterMaintenance (`filterSeconds / (filterSeconds + runSeconds)`, clamp; indication when `<= 0.05` or `filterSeconds <= 0`), HeaterCooler (Active, Current/Target state, CurrentTemperature = `tempOut`, threshold = `targetTemp`), outside TemperatureSensor (`tempIn`), and the 3S Switch (gate; on = gate 0/1, off = gate 2). Update `RotationSpeed` props: raw mode `{minValue: 1, maxValue: state.maxSpeed, minStep: 1}`; percent mode `{minValue: 0, maxValue: 100, minStep: 1}`. Get handlers return cached values. Set handlers call `controller.setBreezerSettings`; on error return the error and rollback the UI value after 100 ms. `StationDevice` exposes CO2/temp/humidity with `CarbonDioxideDetected = co2 > config.co2Threshold`; `Co2PlusDevice` the same. `DevicesFactory` maps `breezerO2`/`breezer3` to `BreezerDevice`, `magicAir` to `StationDevice`, `co2plus` to `Co2PlusDevice`, and returns `null` for anything else. Update `test/mocks.ts` for `updatePlatformAccessories`, `removeService`, and settable SerialNumber values.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/devices.test.ts -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/devices src/accessories_factory.ts src/homebridge/framework.ts test/mocks.ts test/devices.test.ts
git commit -m "feat(devices): adapt HomeKit devices to local state"
```

---

### Task 7: Platform polling, merge, migration, and commands

**Files:**
- Modify: `src/platform.ts` (rewrite), `test/mocks.ts`
- Test: `test/platform.test.ts`

**Interfaces:**
- Consumes: `ILocalStation`, `StationSnapshot`, `DevicesFactory`, `AccessoriesFactory`, `ICommandController`.
- Produces:
  ```ts
  export class TionPlatform {
    constructor(log: ILog, hbApi: IHomebridgeApi, station: ILocalStation,
      config: ITionPlatformConfig, devicesFactory: DevicesFactory,
      accessoriesFactory: AccessoriesFactory);
    loadCachedAccessory(accessory: IHomebridgeAccessory): void;
  }
  ```
- The platform is the `ICommandController`; `setBreezerSettings` forces the zone to manual when the zone mode is `auto`, sends the settings command, then refreshes.

- [ ] **Step 1: Write the failing tests**

Use `MockHomebridgeApi`, `MockHomebridge`, and a fake `ILocalStation` with a synthetic snapshot. Cover:

```ts
test('init registers accessories for the snapshot', async () => {
  const { platform, hbApi, station } = setupWithFakeStation(snapshotWithO2);
  station.queryState.mockResolvedValue(snapshotWithO2);
  hbApi.send('didFinishLaunching');
  await flushPromises();
  expect(hbApi.registerPlatformAccessories).toHaveBeenCalled();
});

test('MAC migration re-keys both breezer accessories', async () => {
  const main = cachedAccessory('Breezer', 'uuid-main', 'AA:BB:CC:DD:EE:FF');
  const outside = cachedAccessory('Breezer', 'uuid-outside', 'AA:BB:CC:DD:EE:FF');
  const { platform, hbApi, station } = setupWithFakeStation(snapshotWithO2);
  platform.loadCachedAccessory(main);
  platform.loadCachedAccessory(outside);
  station.queryState.mockResolvedValue(snapshotWithO2);
  hbApi.send('didFinishLaunching');
  await flushPromises();
  expect(main.context.id).toBe('mac:aabbccddeeff');
  expect(outside.context.id).toBe('mac:aabbccddeeff');
  expect(hbApi.updatePlatformAccessories).toHaveBeenCalledWith(
    expect.arrayContaining([main, outside]));
});

test('migration removes the station backlight switch', async () => {
  const stationAcc = cachedAccessory('MagicAir', 'uuid-station', 'AA:BB:CC:DD:EE:FF');
  stationAcc.addService(services.Switch, 'Подсветка');
  const { platform, hbApi, station } = setupWithFakeStation(snapshotWithStation);
  platform.loadCachedAccessory(stationAcc);
  station.queryState.mockResolvedValue(snapshotWithStation);
  hbApi.send('didFinishLaunching');
  await flushPromises();
  expect(stationAcc.removeService).toHaveBeenCalled();
});

test('unmatched cached accessories are unregistered', async () => {
  const orphan = cachedAccessory('Old', 'uuid-old', '11:22:33:44:55:66');
  const { platform, hbApi, station } = setupWithFakeStation(snapshotWithO2);
  platform.loadCachedAccessory(orphan);
  station.queryState.mockResolvedValue(snapshotWithO2);
  hbApi.send('didFinishLaunching');
  await flushPromises();
  expect(hbApi.unregisterPlatformAccessories).toHaveBeenCalledWith(
    'homebridge-tion', 'Tion', [orphan]);
});

test('query failure marks accessories unreachable and recovery clears it', async () => {
  const { platform, accessory, station } = setupWithFakeStation(snapshotWithO2);
  station.queryState.mockRejectedValueOnce(new Error('timeout'));
  await platform['poll']();
  expect(accessory.reachable).toBe(false);
  station.queryState.mockResolvedValue(snapshotWithO2);
  await platform['poll']();
  expect(accessory.reachable).toBe(true);
});

test('six consecutive query failures log the combined cause and keep a 60s probe', async () => {
  jest.useFakeTimers();
  const { platform, hbApi, station, log } = setupWithFakeStation(snapshotWithO2);
  station.queryState.mockRejectedValue(new Error('timeout'));
  hbApi.send('didFinishLaunching');
  for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(60_000);
  const message = log.error.mock.calls.flat().join(' ');
  expect(message).toContain('hash');
  expect(message).toContain('local control');
  expect(message).toContain('network');
});

test('manual breezer command forces an auto zone to manual first', async () => {
  const autoSnapshot = { ...snapshotWithO2,
    zones: [{ ...snapshotWithO2.zones[0], mode: 'auto' }] };
  const { platform, station } = setupWithFakeStation(autoSnapshot);
  const o2 = autoSnapshot.devices.find(d => d.model === 'breezerO2')!;
  await platform['setBreezerSettings'](o2, { speed: 3 });
  expect(station.sendCommand.mock.calls.map(c => c[0]))
    .toEqual([0x4017, 0x4021]);
});

test('a device missing from the snapshot is unregistered', async () => {
  const { platform, hbApi, station } = setupWithFakeStation(snapshotWithO2);
  // First poll creates the O2; then a snapshot without the O2 removes it.
  station.queryState.mockResolvedValueOnce(snapshotWithO2)
    .mockResolvedValueOnce({ zones: snapshotWithO2.zones, devices: [] });
  await platform['poll']();
  await platform['poll']();
  expect(hbApi.unregisterPlatformAccessories).toHaveBeenCalled();
});
```

`setupWithFakeStation(snapshot)` builds the `MockHomebridge`, `MockHomebridgeApi`, a `jest.fn`-backed `ILog`, a fake `ILocalStation`, `AccessoriesFactory`, `DevicesFactory`, and `TionPlatform`; it exposes `platform`, `hbApi`, `station`, the first breezer `accessory`, and `log`. `cachedAccessory(name, uuid, serial)` returns a `MockPlatformAccessory` with `context = { id: 'old-guid' }` and `AccessoryInformation.SerialNumber` set. `flushPromises()` awaits one macrotask. Use the Task 3 fixtures for `snapshotWithO2`/`snapshotWithStation`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/platform.test.ts -v`
Expected: FAIL — old platform interfaces don't match.

- [ ] **Step 3: Implement `src/platform.ts`**

`init` awaits `station.start()`; on discovery/start failure log, mark accessories unreachable, and retry with the backoff schedule instead of crashing. On success query state, migrate cached accessories, merge, and start `setInterval(this.poll, config.pollInterval * 1000)`. `shutdown` clears the timer and calls `station.stop()`. `poll` queries, finds each device by `identity` or calls `devicesFactory.createDevice(state, this)`, calls `device.updateState(state, zone)`, merges, and sets reachability. `mergeAccessories` keys by `device.identity` (`mac:<mac>`); registers new accessories, calls `addEventHandlers` for existing ones, and unregisters accessories whose identity is gone. Migration reads `AccessoryInformation.SerialNumber`, normalizes the MAC, rewrites `context.id`, removes a station `Switch` service, and calls `hbApi.updatePlatformAccessories?.(migrated)`. Error handling follows spec §6.9: backoff 1,2,4,8,16,30 s; after six consecutive query failures log the combined cause and continue at 60 s. `setBreezerSettings` finds the zone by `zoneHwId`, sends `buildZoneMode(zone, 'manual')` first when the zone is `auto`, then `buildBreezerSettings`; `setZoneMode` sends `buildZoneMode`; both refresh after success.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/platform.test.ts -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/platform.ts test/mocks.ts test/platform.test.ts
git commit -m "feat(platform): poll local state and migrate accessories"
```

---

### Task 8: Config, index wiring, config schema

**Files:**
- Modify: `src/platform_config.ts`, `src/index.ts`, `config.schema.json`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ITionPlatformConfig {
    name: string;
    localHash: string;        // 8 hex chars
    stationMac?: string;
    co2Threshold: number;     // 0..2500, default 800
    percentSpeed: boolean;    // default false
    pollInterval: number;     // 5..60 seconds, default 10
    requestTimeout: number;   // 1000..10000 ms, default 3000
  }
  export function sanitize(log: ILog, config: any): ITionPlatformConfig;
  export function validate(log: ILog, config: ITionPlatformConfig): boolean;
  export function parseLocalHash(value: string): Buffer; // throws on invalid
  ```
- `index.ts` builds `new LocalStation({ log, hash, stationMac, timeoutMs: config.requestTimeout })`, the factories, and `TionPlatform`. It registers the dynamic platform as before.

- [ ] **Step 1: Write the failing tests**

```ts
test('defaults are applied and removed cloud fields are warned away', () => {
  const config: any = { name: 'Tion', localHash: 'aabbccdd',
    userName: 'x', password: 'y', homeName: 'Home', apiRequestTimeout: 1500 };
  expect(sanitize(log, config)).toEqual({
    name: 'Tion', localHash: 'aabbccdd', co2Threshold: 800,
    percentSpeed: false, pollInterval: 10, requestTimeout: 3000,
  });
  expect(config.userName).toBeUndefined();
});

test('invalid localHash fails validation', () => {
  expect(validate(log, { name: 'Tion', localHash: 'xyz' } as any)).toBe(false);
});

test('parseLocalHash returns the 4 bytes', () => {
  expect(parseLocalHash('aabbccdd').toString('hex')).toBe('aabbccdd');
  expect(() => parseLocalHash('aabbcc')).toThrow();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/config.test.ts -v`
Expected: FAIL — old config shape.

- [ ] **Step 3: Implement the config and wiring**

Sanitize with the exact defaults/ranges, delete `userName`, `password`, `homeName`, `stationName`, `apiRequestTimeout`, `getStateDebounce` with warnings. Validate `localHash` /8 hex chars/ and log "run tion-local-hash" when missing. Replace the config schema with fields `name`, `localHash` (password-like), `stationMac`, `co2Threshold`, `percentSpeed`, `pollInterval`, `requestTimeout`; layout in a flex/fieldset. `index.ts` parses the hash, constructs the station/factories/platform, and keeps the existing HAP capture/registration.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/config.test.ts -v`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/platform_config.ts src/index.ts config.schema.json test/config.test.ts
git commit -m "feat: configure local station hash and polling"
```

---

### Task 9: `tion-local-hash` helper

**Files:**
- Create: `src/login/old-cloud.ts`, `src/login/hash-cli.ts`
- Test: `test/login/old-cloud.test.ts`, `test/login/hash-cli.test.ts`
- Modify: `package.json` (bin entry)

**Interfaces:**
- Produces:
  ```ts
  export interface OldCloudLocation {
    name: string; guid: string; uniqueKey: string; mac: string;
    devices: { name: string; type: string; mac: string }[];
  }
  export function fetchOldCloudLocations(
    email: string, password: string, fetchImpl?: typeof fetch,
  ): Promise<OldCloudLocation[]>;

  export interface HashCliOptions {
    mode: 'old-cloud' | 'guid' | 'hash';
    email?: string; guid?: string; stationGuid?: string;
    hash?: string; stationMac?: string; out?: string;
  }
  export function parseHashCliArgs(argv: string[]): HashCliOptions;
  export interface HashCliDeps {
    fetch: typeof fetch;
    prompt: (question: string, hidden?: boolean) => Promise<string>;
    verify: (hash: Buffer, stationMac?: string) => Promise<{ zones: string[]; devices: string[] }>;
    writeFile: (path: string, data: string, mode: number) => void;
    log: (line: string) => void;
  }
  export async function runHashCli(argv: string[], deps: HashCliDeps): Promise<number>;
  ```

- [ ] **Step 1: Write the failing tests**

```ts
import { fetchOldCloudLocations } from '../../src/login/old-cloud';
import { runHashCli } from '../../src/login/hash-cli';

const G = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';

test('old cloud login and /location are parsed', async () => {
  const fetchMock = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 't' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ([{
      name: 'Home', guid: G, unique_key: S, mac: 'AA:BB:CC:DD:EE:FF',
      zones: [{ devices: [
        { name: 'Breezer', type: 'breezer3', mac: '11:22:33:44:55:66' },
      ] }],
    }]) });
  await expect(fetchOldCloudLocations('e', 'p', fetchMock as any)).resolves.toEqual([{
    name: 'Home', guid: G, uniqueKey: S, mac: 'AA:BB:CC:DD:EE:FF',
    devices: [{ name: 'Breezer', type: 'breezer3', mac: '11:22:33:44:55:66' }],
  }]);
});

test('--guid and --station-guid compute the hash', async () => {
  const deps = { log: jest.fn(), prompt: jest.fn(),
    verify: jest.fn().mockResolvedValue({ zones: [], devices: [] }),
    writeFile: jest.fn(), fetch: jest.fn() };
  expect(await runHashCli(['--guid', G, '--station-guid', S], deps as any)).toBe(0);
  expect(deps.log.mock.calls.flat().join('\n')).toContain('localHash = "ba8eaa12"');
});

test('--old-cloud selects by station MAC and never prints the password', async () => {
  const password = 'secret-password';
  const fetchMock = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 't' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ([
      { name: 'A', guid: G, unique_key: S, mac: 'AA:BB:CC:DD:EE:FF', zones: [] },
      { name: 'B', guid: G, unique_key: S, mac: '11:22:33:44:55:66', zones: [] },
    ]) });
  const deps = { fetch: fetchMock, prompt: jest.fn()
      .mockResolvedValueOnce('user@example.com').mockResolvedValueOnce(password),
    verify: jest.fn().mockResolvedValue({ zones: [], devices: [] }),
    writeFile: jest.fn(), log: jest.fn() };
  expect(await runHashCli(
    ['--old-cloud', '--station-mac', '11:22:33:44:55:66'], deps as any)).toBe(0);
  const out = deps.log.mock.calls.flat().join('\n');
  expect(out).toContain('localHash = "ba8eaa12"');
  expect(out).toContain('stationMac = "11:22:33:44:55:66"');
  expect(out).not.toContain(password);
});

test('--out writes the JSON snippet with mode 0600', async () => {
  const deps = { log: jest.fn(), prompt: jest.fn(),
    verify: jest.fn().mockResolvedValue({ zones: [], devices: [] }),
    writeFile: jest.fn(), fetch: jest.fn() };
  await runHashCli(['--guid', G, '--station-guid', S,
    '--out', '/tmp/tion.json'], deps as any);
  expect(deps.writeFile).toHaveBeenCalledWith('/tmp/tion.json',
    expect.stringContaining('"localHash"'), 0o600);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx jest test/login -v`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement the old-cloud client and CLI**

`fetchOldCloudLocations` uses `POST https://api2.magicair.tion.ru/idsrv/oauth2/token` (password grant, the old client id/secret) and `GET /location` with the bearer token; map `guid`, `unique_key`, `mac`, `name`, devices. The CLI prompts for email/password (password echo muted), computes `computeLocalHash(guid, uniqueKey)`, verifies with `verify` (which starts a `LocalStation` and queries state), prints `localHash = "<hex>"` and `stationMac = "<mac>"`, and optionally writes `{ "localHash": "...", "stationMac": "..." }` with mode 0600. `--hash` mode verifies an existing hash. Add `"bin": {"tion-local-hash": "dist/login/hash-cli.js"}` and a shebang; `main()` runs only when executed directly. Never log the password or the hash in error paths.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx jest test/login -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/login test/login package.json
git commit -m "feat(cli): add tion-local-hash bootstrap helper"
```

---

### Task 10: Remove the cloud client, update docs and packaging

**Files:**
- Delete: `src/tion/api.ts`, `src/tion/auth.ts`, `src/tion/command.ts`, `src/tion/state.ts`, `src/tion/devices/**`, `test/tion_api.test.ts`, `__mocks__/node-fetch.js`, `__mocks__/data/**`, `test/data/**`
- Modify: `package.json`, `README.md`, `deploy/deploy.sh`, `deploy/update.sh`, `src/index.ts` (imports)
- Test: full `npm test`, `npm run type-check`, `npm run lint`, `npm run build`

**Interfaces:**
- No runtime module may import `node-fetch`, `src/tion/**`, or the old cloud endpoints.
- `package.json`: `version` 2.0.0, `engines.node >=18`, `bin` entry, remove `node-fetch`/`@types/node-fetch`; keep `ts-node` for the probe script.

- [ ] **Step 1: Remove the old cloud modules and tests**

Delete the files listed above and fix every import in `src/index.ts`, `src/platform.ts`, `src/accessories_factory.ts`, and `test/mocks.ts`. Keep `test/mocks.ts` (updated) and `tsconfig`/lint config.

- [ ] **Step 2: Run the full suite and type-check**

Run: `npm test -- --runInBand`
Expected: all suites pass, no references to `src/tion` or `node-fetch`.

Run: `npm run type-check`
Expected: no errors.

- [ ] **Step 3: Update README, package metadata, deploy scripts**

README (Russian): local mode, `tion-local-hash`, `localHash`/`stationMac` config, polling, 4S/Clever/backlight limitations, migration from 1.x, host-networking note for Docker. `package.json` 2.0.0/bin/engines/deps. Update `deploy/deploy.sh` and `deploy/update.sh` from `1.0.23` to `2.0.0`.

- [ ] **Step 4: Build and lint**

Run: `npm install` (updates the lockfile after dependency removal), then `npm run lint`.
Expected: no errors.
Run: `rm -rf dist && npm run build`
Expected: `dist/index.js` and `dist/login/hash-cli.js` exist; `dist/login/hash-cli.js` starts with the shebang.

- [ ] **Step 5: Commit**

```bash
git add src test package.json package-lock.json README.md config.schema.json deploy docs/superpowers
git commit -m "chore: remove cloud client and release 2.0.0"
```

---

### Task 11: Hardware verification (manual, not CI)

**Files:**
- Create: `scripts/probe-station.ts` (dev tool, not packaged)

**Interfaces:**
- Reads `TION_LOCAL_HASH` (8 hex) and optional `TION_STATION_MAC`; builds a `LocalStation`, queries state, prints zones/devices; no writes.

- [ ] **Step 1: Add the probe script**

Use relative imports from `../src/local/...`; print zone names, device models/MACs, CO2/temp/humidity, speed/maxSpeed, on/heater/gate; never print the hash. Run with `npx ts-node scripts/probe-station.ts`.

- [ ] **Step 2: Verify against the real station**

Run: `TION_LOCAL_HASH=<hash> npx ts-node scripts/probe-station.ts`
Expected: discovery finds the station; the state prints the expected zones/devices; Test Zone CO2 is finite; the O2/3S dynamic max matches the cold-weather limit.

- [ ] **Step 3: Verify one command and rollback**

Use the probe or a one-off script to set the Test Zone O2 speed +1, confirm the state changes, then set it back. Confirm the station returns `0x4300` and the final state matches the starting speed. This is manual; do not add it to CI.

- [ ] **Step 4: Commit the probe script**

```bash
git add scripts/probe-station.ts
git commit -m "chore: add local station probe script"
```

---

## Self-review notes

- Spec coverage: protocol (§4/§6.2) → Task 1; hash (§6.3) → Tasks 2/9; state/dynamic max (§6.4) → Task 3; commands (§6.5) → Task 4; transport (§6.2) → Task 5; HomeKit/migration (§6.6–6.7) → Tasks 6/7; config/migration (§6.8) → Task 8; error/security (§6.9) → Tasks 5/7; testing/packaging (§6.10–6.11) → Tasks 1–10; manual verification (§10) → Task 11.
- Review Focus lines are pinned: multi-packet loss (Tasks 3/5/7), silent station (Tasks 5/7), MAC migration/backlight (Task 7), dynamic max (Tasks 4/6), NaN/unsupported (Tasks 3/6).
- Names/types are consistent: `StationSnapshot`, `DeviceState`, `BreezerState`, `ILocalStation`, `buildBreezerSettings`, `ICommandController`, `LocalDeviceBase`, `DevicesFactory`.
- 4S/Clever are skipped everywhere; station backlight is removed; the hash is never logged; fixtures are synthetic.
