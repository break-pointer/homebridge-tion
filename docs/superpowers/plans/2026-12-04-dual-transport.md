# Dual Transport (new cloud + local) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** homebridge-tion 3.0.0 offers two selectable transports — the new Tion MagicAir 4 cloud and the local UDP mode — behind one normalized backend interface, with unchanged local behavior and shared HomeKit accessories.

**Architecture:** A thin `ITionBackend` exposes normalized devices, snapshots, health and commands. `LocalBackend` wraps the shipped `LocalStation` and its polling; `CloudBackend` wraps a port of the MIT reference cloud client (gRPC-Web + NATS). The platform, device adapters and MAC identity are transport-agnostic. Exactly one backend is constructed from `config.transport`; there is no failover.

**Tech Stack:** TypeScript 4.5 (`ttsc`), Jest 26/ts-jest, `ws` for NATS-over-WebSocket, Node >= 18, Homebridge >= 1.6.

**Spec:** `docs/superpowers/specs/2026-12-04-dual-transport-design.md` (authority). The cloud protocol is defined by `docs/superpowers/specs/2026-12-03-magicair4-cloud-design.md` §§6.2–6.7 (binding: field numbers, canonical string, subjects, product ids) and the reference implementation `vaproloff/tion_home_assistant` tag `2026.11.0` (MIT). The shipped local behavior is `docs/superpowers/specs/2026-12-03-local-first-design.md`.

## Global Constraints

- Node `>=18`; add `ws` and `@types/ws`. Build with `ttsc` (`npm run build`), never plain `tsc`.
- `transport` is explicit (`"local" | "cloud"`). Exactly one backend runs; **no automatic failover, no simultaneous transports**.
- If `transport` is absent: `local` when `localHash` is set (2.x compatibility), else `cloud` when a cloud bundle exists, else validation fails naming both remedies. Never silently fall back.
- Accessory identity: `mac:<lowercased mac>` when a MAC exists, else `id:<cloud device id>`. All current models report a MAC locally and in the cloud.
- Cloud protocol, auth chain, device-key format, NATS subjects and message shapes exactly per the cloud design §§6.2–6.7. Do not invent fields.
- Token + P-256 key bundle: `<persistPath>/homebridge-tion.auth.v2.json`, mode `0600`, atomic write, never logged. Passwords are never stored.
- `homeName` selects the cloud location (as in 1.x). Local warns and ignores it.
- `pollInterval` is local-only: 5–60 s, default 10. `requestTimeout`: local 1000–10000 ms default 3000; cloud 1000–60000 ms default 30000.
- Cloud refresh: structure every 60 s. Reconnect backoff 1/2/4/8/16/32/60 s; mark devices unreachable after a 60 s grace. Command acknowledgement timeout 10 s.
- Capability-driven services: station backlight (cloud only), breezer backlight/sound (cloud, only where the profile has the DP), 4S (cloud only). Reconciliation adds/removes them idempotently and subsumes the 2.0 one-time backlight removal.
- Filter values are computed by the backend: local `filterSeconds / (filterSeconds + runSeconds)`, change when `filterSeconds <= 0` or life `<= 0.05`; cloud `filter_hours / 15552000` and `climatic_flags` bit 2.
- Backend owns all retries after launch; the platform never runs a second retry loop. `stop()` cancels timers/sockets and must not be re-armed by late callbacks.
- Tests use synthetic fixtures only. No real tokens, account data, station data or cloud captures in git. No live cloud in CI.
- Version 3.0.0; keep the `tion-local-hash` bin (deprecated) and add `tion-login`. Tarball excludes `scripts/` and `CLAUDE.md`.
- Each task ends green — `npm test -- --runInBand`, `npm run type-check`, `npm run lint`, `npm run build` — with one ruled exception: Tasks 4 and 5 form a single refactor. After Task 4 the suite and lint pass and `type-check` reports errors only in `src/index.ts` (the constructor moved); Task 5 restores full green. This mirrors the local-first plan's accepted transitions. Commit per task; do not push.

## Review Focus

1. **Transport selection and inference.** An existing 2.x config (`localHash`, no `transport`) must select local; `transport: "cloud"` without a bundle must surface `auth-required` (never fall back to local); neither key must fail validation with both remedies. Tested in Tasks 6 and 17.
2. **Identity continuity across a transport switch.** The same MAC must yield the same `context.id` and accessory UUID from either backend; a MAC-less cloud device must not match a MAC accessory, and SerialNumber migration must apply only to MAC devices. Tested in Tasks 3, 4 and 16 (shared contract).
3. **Auth and secret safety.** Missing/stale bundle, renewal rejection and a corrupt bundle must produce `auth-required` health with clear guidance, retry, and never log or include token, key or hash material. Tested in Tasks 10 and 16.
4. **Capability reconciliation.** Station backlight is removed for local and added for cloud without touching other services; repeated merges are idempotent and do not churn services. Tested in Task 4.
5. **Command failure and ordering.** A cloud command that times out rolls the HomeKit characteristic back and does not block later commands; local auto→manual still precedes a settings command; commands are serialized per device. Tested in Tasks 3, 15 and 16.

---

## File structure

Create:
- `src/backend.ts` — normalized model, `ITionBackend`, command/health types, identity helper.
- `src/local/normalize.ts` — local decoded state → `BackendSnapshot`.
- `src/local/backend.ts` — `LocalBackend` (polling, retries, command mapping, auto→manual).
- `src/cloud/protobuf.ts`, `transport.ts`, `device_key.ts`, `auth.ts`, `profiles.ts`, `structure.ts`, `nats.ts`, `datapoints.ts`, `views.ts`, `cloud.ts` — cloud client per the cloud design.
- `src/cloud/backend.ts` — `CloudBackend` (normalized mapping, commands, health).
- `src/login/cli.ts`, `src/login/server.ts`, `src/login/page.ts` — `tion-login`.
- `test/backend/contract.ts` — shared backend contract suite.
- `test/cloud/*.test.ts`, `test/login/*.test.ts`, `test/local/backend.test.ts`, `test/local/normalize.test.ts`, `test/backend.test.ts`.

Modify:
- `src/platform.ts`, `src/platform_config.ts`, `src/index.ts`, `src/devices/{base,breezer,station,co2plus,factory}.ts`, `src/accessories_factory.ts`.
- `config.schema.json`, `package.json`, `README.md`, `deploy/deploy.sh`, `deploy/update.sh`, `.npmignore`.
- Existing tests for platform, devices, config.

---

### Task 1: Normalized model and backend interface

**Files:**
- Create: `src/backend.ts`
- Test: `test/backend.test.ts`

**Interfaces:**
- Produces: `Transport`, `Model`, `Capabilities`, `BreezerState`, `StationState`, `Co2PlusState`, `DeviceState`, `DeviceCommand`, `BackendDevice`, `BackendSnapshot`, `BackendHealth`, `ITionBackend`, and `deviceIdentity(mac: string | undefined, cloudId: string | undefined): string`.

- [ ] **Step 1: Write the failing test**

```ts
// test/backend.test.ts
import { deviceIdentity } from '../src/backend';

test('uses a lowercase compact MAC identity', () => {
  expect(deviceIdentity('AA:BB:CC:DD:EE:FF', 'cloud-1')).toBe('mac:aabbccddeeff');
});
test('falls back to the cloud id when no MAC exists', () => {
  expect(deviceIdentity(undefined, 'cloud-1')).toBe('id:cloud-1');
});
test('throws when neither identity exists', () => {
  expect(() => deviceIdentity(undefined, undefined)).toThrow(/identity/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest test/backend.test.ts --runInBand`
Expected: FAIL — cannot find module `../src/backend`.

- [ ] **Step 3: Implement `src/backend.ts`**

Define the types from design §6.2 exactly: `Transport = 'local' | 'cloud'`; `Model` with `magicAir | co2plus | breezerO2 | breezer3S | breezer4S`; `Capabilities` with `heater, flap, filter, recirculation, backlight, sound` booleans; `DeviceState` as a discriminated union (`kind: 'breezer' | 'station' | 'co2plus'`) carrying the fields listed in design §6.2 (including `filterLifeLevel`, `filterChangeIndication`, optional `backlight`/`sound`); `DeviceCommand` union (`setOnOff`, `setSettings`, `setZoneMode`, `setBacklight`, `setSound`); `BackendDevice`, `BackendSnapshot`, `BackendHealth`; `ITionBackend` with `transport`, `start`, `stop`, `snapshot`, `execute`, `onSnapshot`, `onHealth`. `deviceIdentity` strips non-hex from the MAC and lowercases it.

- [ ] **Step 4: Run tests, type-check, lint**

Run: `npx jest test/backend.test.ts --runInBand && npm run type-check && npm run lint`
Expected: 3 tests pass, no errors.

- [ ] **Step 5: Commit**

```bash
git add src/backend.ts test/backend.test.ts
git commit -m "feat: add normalized backend model and interface"
```

---

### Task 2: Local state to normalized snapshot

**Files:**
- Create: `src/local/normalize.ts`
- Test: `test/local/normalize.test.ts`
- Read: `src/local/state.ts`, `test/local/fixtures.ts`

**Interfaces:**
- Consumes: `StationSnapshot` and its device types from `src/local/state.ts`; Task 1 types.
- Produces: `normalizeLocalSnapshot(snapshot: StationSnapshot): BackendSnapshot`.

- [ ] **Step 1: Write the failing test**

Use the synthetic fixtures. Assert: a `breezer3` becomes model `breezer3S` with `capabilities = {heater: true, flap: true, filter: true, recirculation: true, backlight: false, sound: false}`; a `breezerO2` becomes `breezerO2` with `flap: false, recirculation: false`; a station becomes `magicAir` with `backlight` absent from state and `capabilities.backlight === false`; ids are `mac:` compact. Filter math: `filterSeconds = 3600000`, `runSeconds = 10800000` → `filterLifeLevel === 0.25`, change `false`; `filterSeconds = 0` → change `true`; both zero → life `0`, change `true`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest test/local/normalize.test.ts --runInBand`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `normalizeLocalSnapshot`**

Map `model` values (`breezer3` → `breezer3S`, `breezerO2` → `breezerO2`, `magicAir` → `magicAir`, `co2plus` → `co2plus`); carry the local fields unchanged (including the existing `tempIn`/`tempOut` semantics); compute `filterLifeLevel = clamp(filterSeconds / (filterSeconds + runSeconds), 0, 1)`, with both-zero → `0`; `filterChangeIndication = filterSeconds <= 0 || filterLifeLevel <= 0.05`. Set `online` from `status !== 0`. Never set `backlight`/`sound`.

- [ ] **Step 4: Run test, type-check, lint**

Run: `npx jest test/local/normalize.test.ts --runInBand && npm run type-check && npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/local/normalize.ts test/local/normalize.test.ts
git commit -m "feat(local): normalize decoded state for the backend interface"
```

---

### Task 3: Local backend and shared contract suite

**Files:**
- Create: `src/local/backend.ts`, `test/backend/contract.ts`
- Test: `test/local/backend.test.ts`
- Read: `src/local/station.ts`, `src/local/commands.ts`, `test/local/fake-station.ts`

**Interfaces:**
- Consumes: `LocalStation`, `decodeSystemState`, `buildBreezerSettings`, `buildZoneMode`, `buildDeviceOnOff`; Task 1, Task 2.
- Produces: `LocalBackend` implementing `ITionBackend`; `LocalBackendOptions {log, hash, stationMac?, pollIntervalSeconds, timeoutMs, discoveryHosts?}`; `runBackendContract(make: () => Promise<{backend: ITionBackend; close(): void}>)` exported from `test/backend/contract.ts`.

- [ ] **Step 1: Create the contract suite (failing until a backend satisfies it)**

`runBackendContract` registers tests: `start()` then `snapshot()` yields at least one device whose `id` matches `/^(mac|id):/`; every device has a `model` and `capabilities`; `execute(id, {type:'setOnOff', on})` resolves; `stop()` twice does not throw; after `stop()` no snapshot listener fires.

- [ ] **Step 2: Write local backend tests**

`test/local/backend.test.ts` (fake timers): start with `FakeMagicAirStation`; assert a snapshot is emitted after `pollIntervalSeconds`; `execute` on a breezer with zone mode `auto` sends the zone-mode manual frame first, then the settings frame; `setOnOff` sends the correct frame; `stop()` cancels timers and closes the station. Run the contract suite with LocalBackend + fake station.

Run: `npx jest test/local/backend.test.ts --runInBand`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `LocalBackend`**

Own a `LocalStation` and the existing retry/backoff policy (1/2/4/8/16 s, 60 s probe after six failures; never permanently disable). `start()` constructs and starts the station; on discovery/query failure emits `BackendHealth {state:'degraded'|'auth-required'}` as appropriate and keeps retrying. Poll every `pollIntervalSeconds`, decode, normalize, emit via `onSnapshot`. Keep the last raw `StationSnapshot` for command construction and the zone map. `execute(id, command)`: find the raw device and its zone; for breezer commands in an auto zone, send `buildZoneMode(zone, 'manual')` first; map `setOnOff`, `setSettings`, `setZoneMode`; `setBacklight`/`setSound` reject with `Unsupported command`. Serialize commands per device. `stop()` cancels timers, stops the station, and guards against late callbacks.

- [ ] **Step 4: Run tests, type-check, lint, build**

Run: `npx jest test/local/backend.test.ts --runInBand && npm run type-check && npm run lint && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/local/backend.ts test/backend/contract.ts test/local/backend.test.ts
git commit -m "feat(local): add local backend and shared contract suite"
```

---

### Task 4: Platform and devices on the backend interface

**Files:**
- Modify: `src/platform.ts`, `src/devices/base.ts`, `src/devices/breezer.ts`, `src/devices/station.ts`, `src/devices/co2plus.ts`, `src/devices/factory.ts`, `src/accessories_factory.ts`
- Modify: `test/platform.test.ts`, `test/devices.test.ts`
- Read: design §6.6, §6.7

**Interfaces:**
- Consumes: `ITionBackend`, `BackendDevice`, `DeviceCommand` (Task 1); `AccessoriesFactory`.
- Produces: `TionPlatform` constructor `(hbApi, config, log, backend, accessoriesFactory)`; `DevicesFactory.createDevice(device: BackendDevice, execute: (id: string, command: DeviceCommand) => Promise<void>)`; platform method `applySnapshot(snapshot: BackendSnapshot)`.

- [ ] **Step 1: Adapt the platform tests to a fake backend**

Create a `FakeBackend` in `test/mocks.ts` implementing `ITionBackend` with settable snapshots. Tests: a snapshot creates/merges the expected accessories; repeated identical snapshots are idempotent; the same MAC from two different fake backends yields the same accessory UUID; a station with `capabilities.backlight === false` has no Switch service and an existing Switch service is removed once; a station with `capabilities.backlight === true` gains it; command execution is forwarded to the backend; a rejected command rolls the characteristic back.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest test/platform.test.ts test/devices.test.ts --runInBand`
Expected: FAIL — constructor/type mismatches.

- [ ] **Step 3: Refactor platform and device adapters**

Platform: remove polling/backoff/timers; subscribe to `backend.onSnapshot` and `backend.onHealth` in `start()`; call `backend.start()`; `stop()` unsubscribes and calls `backend.stop()`. Keep migration and merge logic; use `device.id` for `context.id`. Replace `removeBacklightSwitch` with capability reconciliation: after merging a station, add a Switch service when `capabilities.backlight`, remove it otherwise, idempotently; leave all other services untouched. Devices: constructors take `BackendDevice` and the `execute` callback; replace local `build*` calls with `DeviceCommand` values; use `state.filterLifeLevel`/`filterChangeIndication` directly; add `breezer4S` to the factory (heater/flap/recirculation capabilities from the device). Health: log `auth-required` with the `tion-login` guidance; `degraded` marks unreachable without permanently disabling.

- [ ] **Step 4: Run the full suite**

Run: `npm test -- --runInBand && npm run lint`
Expected: all tests pass (local behavior unchanged). Then `npm run type-check`: the only errors are in `src/index.ts`, where the platform constructor is still the old one — Task 5 fixes exactly that. Do not touch `src/index.ts` here.

- [ ] **Step 5: Commit**

```bash
git add src/platform.ts src/devices src/accessories_factory.ts test/platform.test.ts test/devices.test.ts test/mocks.ts
git commit -m "refactor: drive the platform from backend snapshots"
```

---

### Task 5: Wire the local backend into index

**Files:**
- Modify: `src/index.ts`
- Test: `test/platform.test.ts` (existing wiring test, if any)

**Interfaces:**
- Consumes: `LocalBackend` (Task 3), `TionPlatform` (Task 4), sanitized config.

- [ ] **Step 1: Update `src/index.ts`**

Construct `new LocalBackend({log, hash, stationMac, pollIntervalSeconds: config.pollInterval, timeoutMs: config.requestTimeout})` and pass it to `TionPlatform`. Keep the existing registration and config sanitization; no config fields change in this task.

- [ ] **Step 2: Restore full green**

Run: `npm test -- --runInBand && npm run type-check && npm run lint && npm run build`
Expected: green, with `type-check` now clean at `src/index.ts`.

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "refactor: construct the local backend in index"
```

---

### Task 6: Transport-aware configuration

**Files:**
- Modify: `src/platform_config.ts`, `config.schema.json`
- Test: `test/config.test.ts`
- Read: design §6.5

**Interfaces:**
- Produces: `ITionPlatformConfig` with `transport?: Transport`, `localHash?`, `stationMac?`, `homeName?`, `cloudEmail?`, `co2Threshold`, `percentSpeed`, `pollInterval`, `requestTimeout`; `resolveTransport(config, hasCloudBundle: boolean): Transport`; `sanitize(log, config, hasCloudBundle: boolean)`.

- [ ] **Step 1: Write failing tests**

- `{localHash:'01020304'}`, `hasCloudBundle=false` → `resolveTransport` returns `'local'` and `sanitize` sets `transport: 'local'`.
- `{}` with `hasCloudBundle=true` → resolves `'cloud'`.
- `{transport:'cloud', homeName:'Home'}` → stays cloud; `pollInterval` is ignored with a warning; default `requestTimeout` is 30000; range 1000–60000.
- `{transport:'local'}` without a valid `localHash` → `validate` returns false.
- `{}` with `hasCloudBundle=false` → `validate` false and the error names both `localHash` and `tion-login`.
- `{transport: 'gcs'}` → invalid enum → validation false.
- Removed fields (`password`, `stationName`, `apiRequestTimeout`, `getStateDebounce`) are deleted with warnings; `apiRequestTimeout` maps to `requestTimeout` when the new key is absent.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest test/config.test.ts --runInBand`
Expected: FAIL.

- [ ] **Step 3: Implement config changes and schema**

Implement `resolveTransport(config, hasCloudBundle)` exactly per the Global Constraints inference. Branch `sanitize` by transport: local requires `localHash`; cloud uses the 30000/60000 request timeout range and drops `pollInterval` with a warning. The caller supplies `hasCloudBundle` (Task 17 computes it from the persist path); the config module never reads files itself. Keep `homeName`, `cloudEmail` (warning when the bundle's `userName` differs is added in Task 16). Update `config.schema.json`: `transport` enum `local|cloud`, `localHash` pattern, `homeName`, `cloudEmail`, remove `password`; document the cloud prerequisites in descriptions.

- [ ] **Step 4: Run tests, type-check, lint**

Run: `npx jest test/config.test.ts --runInBand && npm run type-check && npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/platform_config.ts config.schema.json test/config.test.ts
git commit -m "feat: add transport-aware configuration"
```

---

### Task 7: Protobuf wire codec

**Files:**
- Create: `src/cloud/protobuf.ts`
- Test: `test/cloud/protobuf.test.ts`

**Interfaces:**
- Produces: `ProtoReader` (`varint`, `sint`, `bytes`, `string`, `fixed32`, `fixed64`, `float`, `double`, `bool`, `message`, `skipField`, `available`), `ProtoWriter` (`varint`, `sint`, `bytes`, `string`, `fixed32`, `fixed64`, `float`, `double`, `bool`, `message`), and `encodeMessage(fields): Buffer` for the cloud calls. Unknown fields are skippable.

- [ ] **Step 1: Write failing tests** — varint round-trip (0, 127, 128, 2^32-1), zigzag (-1, 1, -2), fixed32/64, packed repeated, nested message, map entry, string UTF-8, truncated input throws `ProtoError`.
- [ ] **Step 2: Run** `npx jest test/cloud/protobuf.test.ts --runInBand` — FAIL.
- [ ] **Step 3: Implement the codec per cloud design §6.2.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add minimal protobuf codec`.

---

### Task 8: gRPC-Web transport

**Files:**
- Create: `src/cloud/transport.ts`
- Test: `test/cloud/transport.test.ts`

**Interfaces:**
- Produces: `GrpcWebTransport({baseUrl, fetchImpl?: typeof fetch, now?})` with `unary(method: string, request: Buffer, options?: {token?: string; locationId?: string}): Promise<Buffer>`; `GrpcError {status, message}`; `serverTimeMs(): number | undefined`.

- [ ] **Step 1: Write failing tests** with a fake `fetchImpl`: request URL is `${baseUrl}/${method}`; headers include `content-type: application/grpc-web+proto`, `x-grpc-web: 1`, `accept-language: ru`, optional `authorization: Bearer …` and `locationid`; request body is `[0x00][4-byte length][payload]`; response frames are unframed (data + trailer); `grpc-status` non-zero maps to `GrpcError`; server time is taken from `x-server-time-ms` falling back to `Date`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.2/§6.3.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add grpc-web transport`.

---

### Task 9: P-256 device key

**Files:**
- Create: `src/cloud/device_key.ts`
- Test: `test/cloud/device_key.test.ts`

**Interfaces:**
- Produces: `generateDeviceKey(): {privateKeyPem: string; keyId: string; publicKey: string}`, `loadDeviceKey(pem): DeviceKey`, `DeviceKey.keyId`, `.publicKey` (base64url uncompressed X9.63), `.sign(data: string): string` (base64url DER ECDSA-SHA256), `buildRenewProof(input): string` implementing the exact canonical string from cloud design §6.4.

- [ ] **Step 1: Write failing tests** — a fixed PEM yields a deterministic `keyId = base64url(sha256(point))`; a fixed proof string matches byte-for-byte; the signature verifies with Node's `crypto.verify`; key generation produces a P-256 PEM.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.4.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add P-256 device key and renewal proof`.

---

### Task 10: Cloud auth and token bundle

**Files:**
- Create: `src/cloud/auth.ts`
- Test: `test/cloud/auth.test.ts`

**Interfaces:**
- Produces: `TionAuth({transport, bundlePath, log, now?})` with `load(): Promise<TokenBundle>`, `save(bundle): Promise<void>` (0600, temp+rename), `getConfirmationCode(email, password, captchaToken)`, `checkConfirmationCode(emailCode, emailToken, emailVerifier)`, `getToken(loginToken, verifier, deviceKey)`, `ensureFresh(): Promise<string>` returning a valid access token, `renew(): Promise<void>`; `TokenBundle` exactly the shape in cloud design §6.4.

- [ ] **Step 1: Write failing tests** — request payload shapes against a fake transport; `ensureFresh` renews when < 60 s remain and not before; a rejected renewal sets `auth-required` and does not clear the bundle; a missing/corrupt bundle throws a typed `AuthRequiredError` whose message contains no token material; `save` writes mode 0600 and is atomic (temp file removed).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.4; never log tokens, the key or hashes.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add auth, renewal and token bundle`.

---

### Task 11: Device profiles

**Files:**
- Create: `src/cloud/profiles.ts`
- Test: `test/cloud/profiles.test.ts`

**Interfaces:**
- Produces: `decodeDeviceProfiles(body: Buffer): DeviceProfile[]`; `DeviceProfile {id, productId, dps: DPSpec[]}`; `DPSpec {id, code, type, access, min?, max?, step?, scale?, unit?}`.

- [ ] **Step 1: Write failing tests** using a synthetic fixture with two profiles (one breezer, one station) and one unknown field; assert ids, codes, ranges and that unknown fields are skipped.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.2/§6.3 and the reference `api/profiles.py`.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): decode device profiles`.

---

### Task 12: Account structure

**Files:**
- Create: `src/cloud/structure.ts`
- Test: `test/cloud/structure.test.ts`

**Interfaces:**
- Produces: `decodeStructure(body: Buffer): CloudLocation[]`; `CloudLocation {sid, name, wstoken, rooms: CloudRoom[]}`; `CloudRoom {id, name, devices: CloudDevice[]}`; `CloudDevice {id, productId, name, macs: string[], profileId, online}`; `encodeAutoControlParams(params): Buffer` and `decodeAutoControlParams`.

- [ ] **Step 1: Write failing tests** — a synthetic two-location body decodes locations/rooms/devices/`wstoken`; MACs are preserved as reported; auto-control params round-trip.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.3 and the reference `api/structure.py`.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): decode account structure`.

---

### Task 13: NATS-over-WebSocket client

**Files:**
- Create: `src/cloud/nats.ts`
- Test: `test/cloud/nats.test.ts`
- Modify: `package.json` (add `ws` and a TypeScript-4.5-compatible `@types/ws`)

**Interfaces:**
- Produces: `NatsClient({url, wsFactory?, createSocket?})` with `connect({user, authToken, onMessage, onDisconnect}): Promise<void>`, `subscribe(subject)`, `unsubscribe(subject)`, `publish(subject, payload: Buffer)`, `close()`; injectable WebSocket factory so tests need no network.

- [ ] **Step 1: Write failing tests** with a fake socket: CONNECT line carries `user`, `auth_token`, `subprotocols: ["maprot"]`; INFO → CONNECT → PING/PONG; SUB/PUB/UNSUB frames are exact; MSG and HMSG parse; partial frames across chunks; `-ERR` surfaces; ping every 15 s (fake timers); close notifies once.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Add `ws` + `@types/ws` and implement per cloud design §6.3** (injectable factory; pin a types version that type-checks under TypeScript 4.5.5).
- [ ] **Step 4: Run tests, type-check, lint, build** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add NATS-over-WebSocket client`.

---

### Task 14: Datapoints and semantic views

**Files:**
- Create: `src/cloud/datapoints.ts`, `src/cloud/views.ts`
- Test: `test/cloud/views.test.ts`

**Interfaces:**
- Produces: `encodeDatapointValue(spec, value)`, `decodeDatapointValue(spec, bytes)`, `commandId()`, `subjectHelpers`; `toBackendDevice(profile, device, dps: Map<string, unknown>, now): BackendDevice` per product; `breezerCommand(device, command): DpUpdate[]`; `stationCommand(device, command): DpUpdate[]`.

- [ ] **Step 1: Write failing tests** — product mapping `b4s_ble→breezer4S`, `br3s_rf→breezer3S`, `o2_rf→breezerO2`, `bs3xx_rf|bs4xx_rf→magicAir`, `thco2_rf→co2plus`; heater 4S uses `heater_mode` semantics, 3S/O2 use `heater_on_off`; flap codes per model; speed scaling from `fan_speed_maxavail`; filter life from `filter_hours` and change from `climatic_flags` bit 2; backlight/sound capabilities only when the profile has the DP; out-of-range values rejected before publishing; unknown DPs skipped.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.7 and the reference `api/views.py`, `api/datapoints.py`.**
- [ ] **Step 4: Run tests, type-check, lint** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): map datapoints to normalized devices`.

---

### Task 15: TionCloud lifecycle

**Files:**
- Create: `src/cloud/cloud.ts`
- Test: `test/cloud/cloud.test.ts`

**Interfaces:**
- Produces: `TionCloud({log, auth, transport, natsFactory, refreshIntervalMs = 60000, now?})` with `start()`, `stop()`, `snapshot(): Promise<BackendSnapshot>`, `execute(deviceId, command)`, `onSnapshot`, `onHealth`; constructor dependencies replaceable in tests.

- [ ] **Step 1: Write failing tests** with fake auth/transport/NATS: startup sequence is profiles → structure → location select (`homeName`; one location auto; many without name → error listing them) → NATS connect → subscribe `hw.tx.<sid>.>` and `app.location.<sid>.*` → query devices; a datapoint message updates the snapshot; 60 s refresh re-reads structure; command publishes to `hw.rx.<sid>.dpu.<id>`, waits ≤ 10 s for the matching response, and times out cleanly; a second command to the same device is not published until the first settles; reconnect backoff sequence; `stop()` prevents late emissions.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.6.**
- [ ] **Step 4: Run tests, type-check, lint, build** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add cloud lifecycle, refresh and commands`.

---

### Task 16: CloudBackend, cloud capabilities and contract

**Files:**
- Create: `src/cloud/backend.ts`
- Test: `test/cloud/backend.test.ts`
- Modify: `test/backend/contract.ts` usage (run with a fake TionCloud)

**Interfaces:**
- Produces: `CloudBackend` implementing `ITionBackend`, wrapping `TionCloud`; exposes its snapshots unchanged (Task 14 produced the normalized devices); maps `AuthRequiredError` and connection state to `BackendHealth`; forwards commands; applies the `cloudEmail`/bundle-`userName` warning check.

- [ ] **Step 1: Write failing tests** — auth-required health on missing bundle, no fallback to local; snapshot mapping for a cloud station with backlight and a 4S breezer (capabilities and services); command forwarding; contract suite passes against a fake TionCloud; the same MAC yields the same `context.id` as the local contract; a `cloudEmail` that differs from the bundle's `userName` logs one warning and still runs.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement `CloudBackend` and extend the contract run.**
- [ ] **Step 4: Run the full suite** — PASS.
- [ ] **Step 5: Commit** `feat(cloud): add cloud backend and contract coverage`.

---

### Task 17: Select the backend from configuration

**Files:**
- Modify: `src/index.ts`
- Test: `test/index.test.ts` (or extend `test/config.test.ts`)

**Interfaces:**
- Produces: `createBackend(config: ITionPlatformConfig, log, persistPath): ITionBackend` selecting local/cloud; `hasCloudBundle(persistPath): boolean` (checks `<persistPath>/homebridge-tion.auth.v2.json`); cloud constructs `TionAuth` with that bundle path and `GrpcWebTransport`.

- [ ] **Step 1: Write failing tests** — a 2.x config creates LocalBackend; `transport: 'cloud'` creates CloudBackend even when no bundle exists (health later reports auth-required; never falls back); an inferred cloud (bundle exists, no transport) creates CloudBackend; a config with neither fails validation. `src/index.ts` computes `hasCloudBundle` first and passes it to `sanitize`, so inference and construction see the same value.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement `createBackend` and use it in `src/index.ts`.**
- [ ] **Step 4: Run the full suite and build** — PASS.
- [ ] **Step 5: Commit** `feat: select the backend from config.transport`.

---

### Task 18: `tion-login` helper

**Files:**
- Create: `src/login/cli.ts`, `src/login/server.ts`, `src/login/page.ts`
- Test: `test/login/cli.test.ts`, `test/login/server.test.ts`
- Modify: `package.json` (bin)

**Interfaces:**
- Consumes: Task 10 auth, Task 9 device key.
- Produces: `tion-login` bin with options `--email`, `--persist-path`, `--out`, `--port` (default 80), `--sitekey`, `--password-stdin`; `createCaptchaServer({port, siteKey, onToken})`; `captchaPage(siteKey)` returning HTML.

- [ ] **Step 1: Write failing tests** — server serves `/` with the page containing the sitekey and accepts `POST /captcha` with the token then closes; CLI with a fake auth writes the bundle to `--out`, never prints the password or token, and exits non-zero on a rejected code without retrying the password; port 80 warning when `--port` differs.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement per cloud design §6.5.**
- [ ] **Step 4: Run tests, type-check, lint, build; verify shebang and 0755.**
- [ ] **Step 5: Commit** `feat(login): add tion-login helper`.

---

### Task 19: Packaging, documentation and release checks

**Files:**
- Modify: `package.json`, `README.md`, `deploy/deploy.sh`, `deploy/update.sh`, `.npmignore`
- Test: `npm pack --dry-run`, full suite

- [ ] **Step 1: Update package metadata** — version `3.0.0`; confirm `ws`/`@types/ws` from Task 13 are present; bins `tion-login` and `tion-local-hash`; keep `engines.node >=18`; `.npmignore` excludes `scripts/` and `CLAUDE.md`.
- [ ] **Step 2: Rewrite the README (Russian)** — transport choice and prerequisites; `tion-login` (including headless cases); what each transport supports (4S/backlight on cloud, no account on local); upgrade from 2.x (local configs unchanged; cloud needs login + `transport`); local-hash caution after account migration; which optional services can appear/disappear on a switch.
- [ ] **Step 3: Update deploy scripts** to `3.0.0`; do not run them.
- [ ] **Step 4: Full gates** — `npm test -- --runInBand`, `npm run type-check`, `npm run lint`, `npm run build`, `npm pack --dry-run` (both bins present; no `scripts/`, no `CLAUDE.md`).
- [ ] **Step 5: Commit** `chore: release 3.0.0 with dual transport`.

---

### Task 20: End-to-end verification (manual, owner-run)

**Files:** none.

- [ ] **Step 1: Local regression on League** — deploy the built tarball, confirm the 2.x config still works with no edits (discovery, state, commands, no `auth-required`).
- [ ] **Step 2: Cloud path on a real account** — run `tion-login`, set `transport: "cloud"` and `homeName`, restart; confirm devices, 4S (if present), station backlight, commands and reconnect after a Homebridge restart.
- [ ] **Step 3: Switch transports** — set `transport: "local"` and restart; confirm the same accessories (no duplicates) and local state.
- [ ] **Step 4: Record results** in the plan's execution ledger; no code changes without a new task.

---

## Self-review notes

- Spec coverage: transport interface §6.2 → T1; local §6.3 → T2–T5; cloud §6.4 → T7–T16; config §6.5 → T6/T17; platform §6.6 → T4; HomeKit §6.7 → T4/T16; helper §6.8 → T18; testing §6.9 → T3/T16 + per-module; packaging §6.10 → T19; manual → T20.
- Review Focus tests are placed: T6/T17 (inference), T3/T4/T16 (identity), T10/T16 (auth safety), T4 (reconciliation), T3/T15/T16 (commands).
- Cloud protocol details are referenced, not duplicated; the binding document travels with the plan.
