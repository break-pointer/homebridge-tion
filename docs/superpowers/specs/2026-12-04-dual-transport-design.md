# homebridge-tion 3.0 — dual transport: new Tion cloud and local mode

- **Date:** 2026-12-04
- **Status:** Proposed (awaiting approval)
- **Branch:** `feature/dual-transport` (based on the local-first branch)
- **Related:** `2026-12-03-local-first-design.md` (shipped as 2.0.0), `2026-12-03-magicair4-cloud-design.md` (superseded as a whole, but its protocol and cloud-client sections remain the binding reference for the cloud transport)

## 1. Intent

The plugin should offer two **generally supported** ways to reach the same hardware:

- **Cloud** — the new Tion MagicAir 4 cloud. Works for any Tion account, gives push state, supports 4S and the settings the app exposes (backlight, sound).
- **Local** — the station's hidden UDP mode. No account, no cloud, LAN-only.

They are alternatives chosen by the user per installation. Exactly one is active. This is not failover; the plugin never silently switches.

## 2. Goals

1. A **transport-agnostic platform**: both transports produce one normalized device/state model that feeds the existing HomeKit layer, accessory factory and MAC-based identity.
2. **Cloud transport** with parity to the superseded cloud design: login helper, gRPC-Web structure, NATS state/commands, profiles, reconnect, session renewal.
3. **Local transport unchanged**: a 2.0.0 config keeps working with no edits and the same behavior.
4. **Explicit selection**: `transport` in config; no automatic switching; no simultaneous transports.
5. **Cloud is the fuller path**: 4S support, station backlight, breezer backlight/sound where the device profile provides those datapoints.
6. **Accessory continuity**: switching transports preserves HomeKit accessory UUIDs, rooms and names (identity stays `mac:<mac>`).

## 3. Non-goals

- Automatic failover between cloud and local, or running both at once.
- The retired old REST cloud (`api2.magicair.tion.ru`).
- Captcha or login UI inside Homebridge itself.
- New HomeKit entity classes beyond what the app exposes (schedules, history, PM2.5 as a separate sensor).
- Local-mode support for 4S/Clever.
- Migrating 2.x auth artifacts; `tion-login` creates a fresh cloud session.

## 4. Constraints

- Cloud protocol, auth chain, device-key format, NATS subjects and message shapes are exactly as documented in `2026-12-03-magicair4-cloud-design.md` §§6.2–6.7 and its reference implementation (`vaproloff/tion_home_assistant`, tag `2026.11.0`). That document's field numbers and canonical renewal string are the schema; do not invent fields.
- Login cannot be headless without a browser on `http://localhost`: a standalone helper is the only accepted shape.
- Node `>=18`; cloud WebSocket support comes from the `ws` package (Node 18 has no global `WebSocket`).
- Tokens and the device private key live in one bundle at mode `0600`; never logged.
- Homebridge `>=1.6.0`; `updatePlatformAccessories` is available.
- The Homebridge host is on the station's LAN, so local mode is always physically available when selected.

## 5. Approaches considered

- **A. One package, two backends behind a small interface (chosen).** `LocalBackend` wraps the existing `LocalStation`; `CloudBackend` wraps the new-cloud client. A thin backend interface exposes devices, snapshots and commands. Platform, accessories and identity stay shared. Chosen because "alternative per installation" is exactly a backend choice, and identity continuity across a switch is what users notice.
- **B. Two independent platform implementations in one package.** Less abstraction risk, but duplicated HomeKit mapping, identity and migration logic that will drift.
- **C. Separate cloud plugin package.** Clean code boundary, worst UX: two packages, two issue streams, fragile accessory identity when switching.

## 6. Design

### 6.1 Architecture

```
index.ts ── registers TionPlatform, constructs the selected backend
platform.ts ── transport-agnostic: accessories, identity, state application
  │
  ├── backend.ts ── ITionBackend, normalized model, DeviceCommand
  │     ├── local/backend.ts ── LocalStation + polling + command builders
  │     └── cloud/backend.ts ── TionCloud + NATS + 60 s refresh
  │
  ├── devices/* ── HomeKit adapters (consume the normalized model)
  └── accessories_factory.ts
cloud/* ── protocol modules per the superseded cloud design
login/cli.ts ── `tion-login` helper (separate process)
```

The local protocol modules (`src/local/*`) and `src/login/old-cloud.ts` stay as they are for the local transport and the deprecated `tion-local-hash` bin.

### 6.2 Normalized model

The backend interface is the only contract the platform knows:

```ts
type Transport = 'local' | 'cloud';

interface ITionBackend {
    readonly transport: Transport;
    start(): Promise<void>;
    stop(): void;
    snapshot(): Promise<BackendSnapshot>;
    execute(deviceId: string, command: DeviceCommand): Promise<void>;
    onSnapshot(listener: (snapshot: BackendSnapshot) => void): () => void;
    onHealth(listener: (health: BackendHealth) => void): () => void;
}

interface BackendSnapshot {
    devices: BackendDevice[];
}

interface BackendDevice {
    id: string;          // 'mac:<lowercased mac>' when a MAC exists, else 'id:<cloud device id>'
    mac?: string;        // absent for cloud devices that report no MAC
    model: 'magicAir' | 'co2plus' | 'breezerO2' | 'breezer3S' | 'breezer4S';
    name: string;
    online: boolean;
    capabilities: Capabilities;   // heater, flap, backlight, sound, filter, recirculation
    state: DeviceState;           // discriminated union by model
}

interface BackendHealth {
    state: 'ok' | 'degraded' | 'auth-required';
    message?: string;             // already sanitized: no tokens, keys or hashes
}
```

`DeviceState` fields mirror today's local state (on, speed, maxSpeed, temperatures, target, heater, gate, sensor values) plus optional `backlight` and `sound` booleans that only the cloud populates. Two filter readings are **derived by the backend**, not by HomeKit: `filterLifeLevel` (0..1) and `filterChangeIndication` (boolean). Local computes them from `filterSeconds`/`runSeconds`; cloud from `filter_hours / 15,552,000` and `climatic_flags` bit 2. Commands are a discriminated union: `setOnOff`, `setSettings` (speed / targetTemp / heater / gate), `setZoneMode`, `setBacklight`, `setSound`. The backend validates and maps them; the platform only forwards. Each backend serializes commands per device.

**Identity across transports:** the canonical MAC for a cloud device is the first entry in the cloud structure's `macs` list, lowercased. All current models report a MAC both locally and in the cloud, so a transport switch preserves accessories for them. A cloud-only MAC-less device gets `id:<cloud device id>`; it cannot keep an accessory identity across a switch, and `SerialNumber`, when no MAC exists, holds the cloud device id.

**Update delivery:** the backend owns its update mechanism. `LocalBackend` runs the existing polling loop with `pollInterval` and retry policy and emits snapshots to `onSnapshot` listeners; the platform no longer schedules polls itself. `CloudBackend` emits on NATS datapoint messages and on its 60 s structure refresh. `onHealth` reports auth/connection state for logging and unreachable marking.

### 6.3 Local backend

Behavior-preserving extraction of today's implementation:

- `LocalStation.discover`/`queryState`/`sendCommand`, `decodeSystemState`, and the command builders stay.
- Polling, backoff, never-permanently-disable and the state-query retry policy move under `LocalBackend`.
- Device mapping: the existing local device types → normalized devices; no 4S/Clever; backlight/sound absent from `capabilities`.
- Config: `localHash`, optional `stationMac`, `co2Threshold`, `percentSpeed`, `pollInterval`, `requestTimeout` — unchanged.

### 6.4 Cloud backend

Port the cloud client from the superseded design as a self-contained module tree under `src/cloud/`:

- protobuf codec, gRPC-Web transport, device key (P-256), auth (confirmation code → token → renewal), profiles, structure, NATS-over-WSS, datapoints, and the semantic views.
- Product ids (`b4s_ble`, `br3s_rf`, `o2_rf`, `bs3xx_rf`/`bs4xx_rf`, `thco2_rf`) → normalized models; **4S is supported on the cloud path**.
- State arrives by push; a 60 s structure refresh keeps online/offline and room membership current.
- Commands publish only the changed datapoints and wait for the acknowledgement, with the superseded design's room-auto → manual behavior preserved.
- Reconnect backoff 1/2/4/8/16/32/60 s; keep last state, mark devices unreachable after a 60 s grace; renew tokens before reconnecting when near expiry.
- Station backlight and breezer backlight/sound are exposed only when the device's profile provides `brightness_onoff` / `beeper_on_off`; unknown datapoints are skipped, never fatal.

### 6.5 Configuration and migration

```jsonc
// cloud
{"platform": "Tion", "name": "Tion", "transport": "cloud",
 "cloudEmail": "user@example.com", "co2Threshold": 800, "percentSpeed": false, "requestTimeout": 30000}

// local (2.0.0 configs unchanged)
{"platform": "Tion", "name": "Tion", "transport": "local",
 "localHash": "…", "co2Threshold": 800, "pollInterval": 10}
```

- `transport` is explicit. If omitted: `local` when `localHash` is present (2.x compatibility), otherwise `cloud` when a cloud bundle exists, otherwise validation fails with both remedies named. The inferred choice is logged once.
- **Location (cloud):** `homeName` is kept and selects the location by name, as in 1.x. With one location the selector is optional; with several and no `homeName`, validation fails and lists the location names. The cloud backend is scoped to one location; the local transport ignores `homeName` with a warning.
- Cloud bundle: `<persistPath>/homebridge-tion.auth.v2.json` (format in the superseded design §6.4). `cloudEmail` is optional; when set, it must match the bundle's `userName` or the plugin logs a warning.
- `pollInterval` is local-only (5–60 s, default 10). `requestTimeout` is shared with per-transport ranges and defaults: local 1000–10000 ms / 3000, cloud 1000–60000 ms / 30000 (the superseded design's value).
- Removed fields with warnings: `password`, `stationName`, `apiRequestTimeout` (mapped to `requestTimeout`), `getStateDebounce`.
- Bins: new `tion-login`; `tion-local-hash` stays for 2.x local users but is documented as deprecated (the old cloud is retired).
- Version **3.0.0**. Existing local users upgrade with no config change; cloud users run `tion-login` once and set `transport`.

### 6.6 Platform behavior and retry ownership

- Configuration is validated before construction. If it is invalid, the platform logs the remedy and does not construct a backend.
- `start()` resolves once the backend is **launched**, not once it is connected. All remote and transient failures — missing or stale cloud bundle, local discovery failure, initial NATS/auth failure — are retried **inside the backend** with its own backoff, reported through `BackendHealth`, and resumed automatically when they heal (e.g. a bundle dropped in by `tion-login` while Homebridge runs). The platform never runs a second retry loop, so there is no double backoff. `start()` rejects only for an internal construction error.
- Backend snapshots drive `mergeAccessories` and characteristic updates. Accessory identity is `mac:<mac>` where a MAC exists, else `id:<cloud id>`; the existing SerialNumber-based migration handles MAC devices.
- Service reconciliation is capability-driven: on every merge, optional services (station backlight, breezer backlight/sound) are added when `capabilities` reports them and removed when it does not. This subsumes the 2.0 one-time `removeBacklightSwitch`: local reports no backlight capability, so the legacy 1.x switch is removed; cloud reports it only where the device profile provides it.
- Errors:
  - `auth-required` → log "run tion-login", keep the backend retrying, never crash or permanently disable;
  - connection loss → keep last values, mark devices unreachable after the grace period;
  - command failure → return the error to HomeKit and roll the characteristic back (existing `rollbackCharacteristic`).
- No failover. When the selected transport is unhealthy, logs name the alternative and its prerequisite (`tion-login` for cloud, `localHash` for local).
- Shutdown stops the backend, cancels its timers and releases sockets; a late callback after `stop()` must not emit or restart anything.

### 6.7 HomeKit mapping

The existing layout (AirPurifier + FilterMaintenance + HeaterCooler + outside TemperatureSensor + recirculation Switch for breezers; CO2/temperature/humidity for station and CO2+) is preserved and shared by both transports.

- Services that depend on a capability appear only when the active transport reports it: station backlight (cloud), breezer backlight/sound (cloud, where the profile has the datapoint), heater (both), flap (both), 4S (cloud only). The capability reconciliation in §6.6 owns adding and removing them, including the legacy local backlight switch.
- A transport switch can therefore add or remove optional services; accessory UUIDs and names stay stable.
- CO2 detection remains `co2ppm > config.co2Threshold`. HomeKit writes `filterLifeLevel` and `filterChangeIndication` straight from the backend-derived values (§6.2), so local and cloud formulas never leak into the shared layer.
- Percent/raw speed, rollback and room-auto handling stay as they are.

### 6.8 Login helper (`tion-login`)

Exactly as specified in the superseded design §6.5: separate `bin`, binds `127.0.0.1:80`, serves the SmartCaptcha page, prompts for the email code, writes the P-256/token bundle atomically with mode `0600`, exits. Password is never stored; no auto-retry (lockout risk). README documents the headless cases (run on the browser machine and copy the bundle, or SSH-tunnel port 80).

### 6.9 Testing

- **Backend contract suite** run twice: once against a fake local backend (existing in-process fake station) and once against a fake cloud backend (fake gRPC-Web + fake NATS), asserting the same normalized snapshots, capabilities and command effects.
- Cloud protocol unit tests per the superseded design §6.12 (codec, framing, device key, auth/renewal proof, profiles, structure, datapoints, NATS parser, views).
- Platform tests with each backend: accessory creation/merge, MAC re-key migration, transport switch preserves `context.id`, unreachable/backoff behavior, command rollback.
- No live accounts, tokens, station data or cloud fixtures in CI.

### 6.10 Packaging and release

- `3.0.0`; keep `engines.node >=18`, add `ws` and `@types/ws`.
- `bin`: `tion-login` and `tion-local-hash`.
- README (Russian): how to choose a transport, `tion-login`, what each transport supports (4S/backlight on cloud; no account on local), upgrade from 2.x, and the local-hash caution after account migration.
- Deploy scripts updated for the new version; the tarball excludes `scripts/` and `CLAUDE.md`.

## 7. Decisions

| Decision | Choice | Why |
|---|---|---|
| Transport selection | Explicit `transport`, no failover | The user wants an alternative, not automatic switching. |
| Common code | Backend interface + normalized model | Preserves one HomeKit layer and identity. |
| Local behavior | Unchanged extraction | 2.0.0 users see no regression. |
| Cloud protocol | Port the MIT reference | Only complete, tested description of the new cloud. |
| WebSocket | `ws` dependency, keep Node >=18 | Node 18 lacks a global WebSocket; local users need not upgrade. |
| Cloud-only features | Exposed via capabilities | Station backlight, sound, 4S where the app supports them. |
| Version | 3.0.0 | New config surface and a second transport. |

## 8. Risks

- Tion may change the new-cloud protocol, captcha policy or sitekey; keep the protocol layer isolated and the sitekey overridable.
- NATS reliability and online detection are the least-proven part; the 60 s refresh is the safety net.
- The normalized model may not fit every cloud profile quirk; capability flags and skip-unknown behavior contain that.
- A transport switch changes the optional service set; HomeKit tolerates it, but the README should say so.
- Local mode's hash can change when the Tion account is migrated; cloud mode + `tion-login` is the documented fallback.
- Two transports double the surface; the shared contract suite is the guard.

## 9. Left to the builder

- Exact normalized `DeviceState` fields after checking every local and cloud mapping (the filter readings, capabilities and identity fields above are fixed).
- Which Homebridge minimum exposes `updatePlatformAccessories` on the supported baseline.
- Concrete fake-cloud fixtures and how much of the MIT reference's test data is reused (with attribution).
- Task ordering and phasing for the plan.
- Manual verification once a cloud login exists: compare the cloud `macs` with the MACs the station reports locally. A mismatch would not change the design, only the continuity expectation for those devices.
