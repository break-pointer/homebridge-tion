# homebridge-tion 2.0 — local-first MagicAir control

- **Date:** 2026-12-03
- **Status:** Draft for approval
- **Branch:** `feature/local-first`
- **Supersedes:** `docs/superpowers/specs/2026-12-03-magicair4-cloud-design.md`
- **Evidence:** reverse-engineered MagicAir 1.17.1 APK plus live UDP testing against the station on the LAN

## 1. Intent

The old cloud is being retired and the new cloud requires a captcha-bound account
session. The station, however, has a hidden local UDP control protocol that the
app uses when "Локальное управление" is enabled. This design makes that
protocol the plugin's primary and only runtime path: discover the station on the
LAN, read its full state, and send commands over UDP. The Tion cloud is not
needed at runtime.

Success: after a one-time hash bootstrap, the plugin works on the LAN with no
Tion login, no captcha, no token renewal, no NATS/gRPC, and no internet
dependency. State updates at a configurable interval (default 10 s) and
commands are acknowledged by the station.

## 2. Goals

1. Discover the MagicAir station by UDP broadcast and identify it by MAC.
2. Query and decode the full system state: zones, devices, sensors, filter,
   heater, flap/gate, and the current dynamic maximum fan speed.
3. Control breezers locally: on/off, speed, target temperature, heater enable,
   and 3S gate. Reset the filter counter. Switch zone auto/manual mode.
4. Preserve the existing HomeKit service layout and accessory identity across
   the upgrade.
5. Keep the 4-byte local hash out of logs and provide a one-time helper to
   derive it.
6. Run on a headless Homebridge host on the same LAN as the station.

## 3. Non-goals and scope limits

- **No runtime cloud dependency.** The old/new Tion cloud is used only by the
  hash helper, and only when the user chooses that path.
- **No 4S or Clever support in v1.** The captured APK's local parser recognizes
  the MagicAir station (`0x1000`), CO2+ (`0x1001`), O2 (`0x1004`), 3S (`0x1007`),
  and Clever (`0x1010`); there is no 4S (`0x1009`) parser or settings frame. The
  current plugin has no Clever device class either, so adding one is new scope.
  Both 4S and Clever are recognized and logged, then skipped. 4S users stay on
  1.0.23 until a newer APK/protocol is reverse-engineered; Clever can be added
  later if there is demand.
- **No station backlight control in local mode.** The APK contains the string
  `backlight_disabled_in_local_control_mode`; the local state has no station
  backlight field. The existing backlight switch must be removed/disabled.
- **No new HomeKit entities** beyond today's plugin: no PM2.5, no breezer
  backlight/sound, no three-position flap selector, no filter-reset button.
- **No local pairing/provisioning.** The station must already be on the LAN and
  associated with a location; the plugin does not configure Wi-Fi, pair devices,
  or create zones.

## 4. Constraints and findings

- **Transport:** UDP port **50310**. The station answers on the same port; the
  client binds 50310 and sends from it. Broadcast discovery works; state and
  commands were verified both to the station's IP and to the subnet broadcast.
- **Frame:** `length (uint16 LE, body+14) | magic 0xEB2BBC99 (uint32 LE) |
  requestId (uint32 LE) | frameCode (uint16 LE) | body | CRC16-CCITT
  (uint16 BE over everything before the CRC)`. CRC is the CCITT-FALSE
  polynomial `0x1021`, init `0xFFFF`, no final xor.
- **Authentication:** every state/command body is prefixed with a **4-byte
  hash**. The hash is the 32-bit hash of the two station UUIDs (location GUID
  and station GUID), serialized **little-endian** (verified live; the
  big-endian form is ignored by the station). The UUID byte transform reverses
  the first 4, next 2, and next 2 bytes and keeps the last 8 (the APK's
  `UdpHash.b(UUID)`); the 32-bit hash function is verified against the APK's own
  test vector (`43CD97FA` for bytes `01..10` + `15..24`).
- **Hash source:** the old cloud `/location` response still provides `guid` and
  `unique_key` for the account (verified live on 2026-12-03). The old cloud is
  being retired; this is a bootstrap path, not a runtime dependency.
- **Discovery response:** frame `0x4001`, data `MAC(6) | deviceType(2 LE) |
  firmware(4)`. The source address is the station's IP.
- **State:** request frame `0x4013`, body = hash. Responses are
  `0x4014` (first), `0x4015` (middle, eight packets in the live test), and
  `0x4016` (last, data = total packet count). Each response data starts with
  `sequence(4 LE) | type(2 LE)`; `0x100` = zone, `0x101` = device.
- **Commands:** response frame `0x4300` = success, `0x4301` = error (error code
  follows in 4 bytes). Command bodies are `hash + command body`.
- **Dynamic max speed:** the device record's `maxSpeed` field is the current
  permitted maximum, lowered in cold weather/heater conditions. In the live
  test at about -14 °C the running O2 and 3S reported max 3, while an off 3S
  reported 6. Never hardcode or permanently clamp the HomeKit max to 3/4/6.
- **Station backlight:** disabled in local mode (see non-goals).
- **Frame codes used:**

| Code | Meaning |
|---|---|
| `0x4000` / `0x4001` | broadcast / broadcast response |
| `0x400d` / `0x400e` | Wi-Fi state request / response |
| `0x4013` | system state request |
| `0x4014` / `0x4015` / `0x4016` | state first / middle / last |
| `0x4017` | set climate zone mode |
| `0x4019` / `0x401a` | device on / off |
| `0x4021` | set O2 RF settings |
| `0x4023` | set 3S settings |
| `0x4024` | reset filter |
| `0x4300` / `0x4301` | command success / error |

- **Device type codes:** station `0x1000`, CO2+ `0x1001`, O2 `0x1004`,
  3S `0x1007`, Clever `0x1010`; 4S `0x1009` is not parsed by the captured app.
  Clever's `0x4026` settings frame is present in the APK but unused in v1
  (Clever is out of scope).

## 5. Approaches considered

### 5.1 Runtime architecture

- **Local-first (chosen).** UDP discovery/state/commands; one hash bootstrap.
  No cloud at runtime, simplest long-term path, works during the cloud
  migration.
- Cloud port (previous spec). Much larger surface (gRPC-Web, protobuf, NATS,
  captcha/email login) and depends on Tion's new session policy. Rejected as
  the primary path.
- Hybrid (cloud for 4S/backlight, local for the rest). Two clients, two auth
  models, and the cloud still breaks in the same way. Rejected for v1.

### 5.2 Hash bootstrap

- **Helper using old-cloud credentials (chosen for v1, when available).** One
  login, fetch `/location`, compute the hash, print the config snippet. Does
  not store credentials.
- **Manual values.** The user provides location GUID + station GUID (the helper
  computes the hash), or the app's `prefUdpHashUtils` JSON / a captured
  `SYSTEM_STATE_REQUEST` packet provides the hash. Documented for users whose
  accounts are already migrated.
- **New-cloud bootstrap.** If the new cloud's structure still carries the
  station GUID (or an equivalent `sid`), a captcha login can fetch it. This is
  a follow-up investigation, not a v1 requirement.

## 6. Design

### 6.1 Architecture

```
Homebridge
  index.ts ── registers TionPlatform
  platform.ts ── discovery, polling, accessory merge/migration
                 │
                 ├── local/station.ts ── UDP socket, request/response, retries
                 ├── local/protocol.ts ── frame, CRC, hash, frame codes
                 ├── local/state.ts ── zone/device decoders
                 ├── local/commands.ts ── per-model command builders
                 └── local/discovery.ts ── broadcast + station selection
                 │
                 └── devices/* ── HomeKit adapters
                        └── accessories_factory.ts ── HAP services

tion-local-hash (bin, separate process)
  login/hash-cli.ts ── old-cloud fetch or GUID inputs, computes/prints hash
```

The old cloud client, NATS, protobuf and auth code from the current plugin are
removed. The Homebridge-facing layers stay, adapted to the local device model.

### 6.2 UDP protocol layer (`local/protocol.ts`, `local/station.ts`)

- Bind UDP 50310 with `reuseAddr`; one socket for send/receive; buffer 1024.
- Build/parse frames exactly as in §4. Validate CRC and requestId; ignore
  mismatched or malformed packets.
- Discovery: send `0x4000` to the subnet broadcast (and `255.255.255.255` as a
  fallback); parse `0x4001` responses; keep MAC, IP, device type, firmware.
- Request/response: serialize requests; one outstanding state query; commands
  serialized per station/device. Retry state queries up to 3 times; command
  retries are not automatic (avoid duplicate RF commands) — surface the
  timeout/failure to HomeKit.
- State query: send `0x4013` with the hash; collect `0x4014/15/16` until the
  last packet or a timeout; validate completeness; retry on loss.
- Command: send `hash + body`; wait for `0x4300/0x4301`; on success, schedule a
  state refresh after ~1 s.
- Bound the request timeout (default 3000 ms) and the poll interval (default
  10 s, range 5–60 s).

### 6.3 Hash bootstrap (`tion-local-hash`)

Config/CLI inputs:

- `--old-cloud`: prompt for email/password (or `--email`), authenticate to
  `api2.magicair.tion.ru`, fetch `/location`, select the location/station
  (`--station-mac` or the only location), compute the hash, verify it with a
  `SYSTEM_STATE_REQUEST`, and print the `localHash` and `stationMac` config
  lines.
- `--guid <location-guid> --station-guid <station-guid>`: compute the hash
  directly.
- `--hash <8-hex-chars>`: validate a known hash by querying the station.
- `--out <file>`: write a small JSON snippet (mode 0600) instead of printing.
- Never persist the old-cloud password. The helper is a separate process; the
  plugin never performs captcha/login.

The hash is a 4-byte LAN credential: do not log it, do not include it in
diagnostics. The plugin stores it in the Homebridge config (or a 0600 file it
reads); the config UI should treat it as a password field.

For migrated accounts where the old cloud rejects the login, the README
documents: extract `prefUdpHashUtils` from the old app on a rooted phone, or
capture one `SYSTEM_STATE_REQUEST` packet (the body is the hash). The new-cloud
bootstrap is tracked as a follow-up.

### 6.4 State model and decoders (`local/state.ts`)

Zone record (after `sequence(4) + type(2)`):

```
skip 2; hwId(int32); mode(int16: 0 off, 1 manual, 2 auto);
maxCo2(float); targetTemp(float); maxNoise(float); targetHumidity(float);
maxPm25(float); maxPm10(float); skip 4; skip 4; skip 1; skip 1; skip 2; skip 4;
skip 4; sensorTemperature(float); sensorHumidity(float); sensorCo2(float);
sensorPm25(float); sensorPm10(float); radon(float); skip 16;
name(UTF-16LE, 100 bytes); type(byte); skip 32
```

Device record (after `sequence(4) + type(2)`):

```
devType(uint16); subtype(uint16); firmware(uint16); hardware(uint16);
mac(6); skip 2; zoneHwId(int32); skip 4; status(uint8); signal(uint8);
serial(15 ASCII); skip 17; skip 6; name(UTF-16LE, 40 bytes); skip 32;
model-specific fields
```

Model-specific:

- **Station `0x1000`:** `signalWifi(int8)`, `temperature(float)`,
  `humidity(float)`, `co2(float)`, 3 bytes.
- **O2 `0x1004`:** skip bool, `on(bool)`, `tempIn(float)`, `tempOut(float)`,
  `speed(float)`, `m3h(float)`, `targetTemp(float)`, skip bool,
  `heaterInstalled(bool)`, `heaterEnabled(bool)`, skip bool,
  `runSeconds(int32)`, `filterSeconds(int32)`, `errors(int32)`,
  `remoteControlled(bool)`, `autoSpeedMin(float)`, `autoSpeedMax(float)`,
  `maxSpeed(float)`.
- **3S `0x1007`:** same as O2, with `gate(int8)` after `targetTemp`.
- **CO2+ `0x1001`:** `temperature(float)`, `humidity(float)`, `co2(float)`,
  3 bytes.
- Clever (`0x1010`) and 4S (`0x1009`) are recognized but intentionally skipped:
  log once per type and create no accessories. Clever's decoder and `0x4026`
  command exist in the APK but are out of scope for v1.
- Unknown device types are logged and skipped, not fatal.

The `maxSpeed` field is the **current dynamic maximum**. It must be refreshed on
every state read and used for both clamping and HomeKit `RotationSpeed.maxValue`.

### 6.5 Commands (`local/commands.ts`)

- **Breezer settings (atomic):** use the per-model settings frame for all
  breezer changes (on/off, speed, target temperature, heater, gate):
  - O2 `0x4021`: one group
    `mac(6) | speed(float) | target(float) | on(1) | heater(1) |
    minSpeed(float) | maxSpeedSet(float)`.
  - 3S `0x4023`: first group adds `gate(1)` after `maxSpeedSet`, followed by a
    repeat group without the gate.
  - `speed` is the desired level, clamped to the device's `maxSpeed`;
    `target` is the desired target temperature; `minSpeed`/`maxSpeedSet` are
    the zone auto limits (`autoSpeedMin`/`autoSpeedMax`, default 0/max) and are
    preserved, not the dynamic hardware max.
  - The generic `0x4020` `SET_SPEED` is acknowledged by the station but did not
    change the O2 in testing; do not use it.
- **On/off:** `0x4019` / `0x401a` with `mac(6)`, or the settings command with
  the `on` flag. Prefer the settings command for a single atomic update.
- **Filter reset:** `0x4024` with `mac(6)`. Not exposed in HomeKit v1.
- **Zone mode:** `0x4017` with
  `zoneHwId(int32) | state(int16: 0 off, 1 manual, 2 auto) |
  maxCo2(float) | targetTemp(float) | maxNoise(float) | targetHumidity(float) |
  maxPm25(float) | maxPm10(float)`.
  When a manual breezer command is issued and the zone is in auto, send
  `state = manual` with the zone's current settings first, preserving the old
  plugin's behavior.
- Commands are serialized; a command failure is returned to HomeKit and any
  optimistic characteristic value is rolled back.

### 6.6 HomeKit mapping

Keep the current service layout:

- **Breezer:** AirPurifier (Active, Current/Target state, RotationSpeed),
  FilterMaintenance (linked), HeaterCooler when a heater is installed, a
  separate TemperatureSensor accessory for intake/outdoor temperature, and a
  recirculation Switch on 3S.
- **Station:** CarbonDioxideSensor, TemperatureSensor, HumiditySensor. No
  backlight Switch (local mode disables it); remove it from migrated
  accessories.
- **CO2+:** CarbonDioxideSensor, TemperatureSensor, HumiditySensor.
- CO2 detection remains `co2 > config.co2Threshold`.
- **RotationSpeed:** raw mode uses `1..dynamicMax` (update `maxValue` when it
  changes); percent mode maps the same range to 0–100. Never exceed the
  device-reported `maxSpeed`.
- **Filter:** `FilterLifeLevel = filterSeconds / (filterSeconds + runSeconds)`
  (the 1.x formula), clamped 0..1; `FilterChangeIndication` when the level is
  at or below the replacement threshold (default 5%) or `filterSeconds <= 0`.
  Verify against a real filter-reset cycle during implementation.
- **Heater:** preserve 1.x semantics: `Active` true only when the breezer is on
  and heating is allowed and recirculation is off; `CurrentHeaterCoolerState`
  heating; `TargetHeaterCoolerState = HEAT`; threshold settable only when on
  and not recirculating. Current temperature is `tempOut` (outlet).
- **Outside sensor:** `tempIn` (intake/outdoor); `StatusActive` follows on/off.
- **Recirculation Switch:** 3S gate codes 0 inside, 1 mixed, 2 outside; on =
  inside (mixed counts as on), off = outside; setting on sends inside, off
  sends outside. O2 has no gate.
- **Zone auto:** not exposed as a HomeKit switch. A manual breezer command
  forces the zone to manual as above.

### 6.7 Accessory identity and migration

- New installations: `context.id = "mac:" + lowercased MAC` (fallback to the
  device id if the MAC is unavailable).
- Upgrades: old accessories store the device MAC in
  `AccessoryInformation.SerialNumber`. Build a MAC → accessories map, match new
  devices by MAC, rewrite `context.id`, and persist with
  `updatePlatformAccessories`. A breezer has two accessories sharing the same
  MAC (main and outside-temperature sensor); re-key **all** of them, grouped by
  MAC and service type. Unmatched old accessories are removed; unmatched new
  devices get new accessories.
- Remove the station backlight Switch during the migration (local mode
  supports it no longer). If a Homebridge version lacks
  `updatePlatformAccessories`, the in-memory mapping still works for that run.
- If a device has no MAC, fall back to recreating its accessories and log a
  warning.

### 6.8 Configuration and migration

New config fields:

```json
{
  "platform": "Tion",
  "name": "Tion",
  "localHash": "<8 hex chars>",
  "stationMac": "<optional; required when several stations are discovered>",
  "co2Threshold": 800,
  "percentSpeed": false,
  "pollInterval": 10,
  "requestTimeout": 3000
}
```

- `localHash` is the 4-byte hash in the exact byte order sent to the station.
- `stationMac` selects the station; if omitted and exactly one station is
  discovered, use it; if several, log the discovered MACs and stop.
- Remove `userName`, `password`, `homeName`, `apiRequestTimeout`,
  `getStateDebounce`; sanitize logs a warning and deletes them. `homeName` has
  no local equivalent; use `stationMac`.
- Plugin version **2.0.0**. The README gets a Russian migration section: run
  `tion-local-hash`, put `localHash`/`stationMac` in the config, restart
  Homebridge. Users with 4S or a migrated account without a hash stay on
  1.0.23 for now.
- The config UI schema exposes `localHash` as a password-like field with a
  description pointing at the helper; it does not include cloud credentials.

### 6.9 Polling, errors, security

- Poll the station every `pollInterval`; on success update all
  characteristics and dynamic props. On failure mark accessories unreachable
  and retry with backoff (1, 2, 4, 8, 16, 30 s max).
- Discovery failure: log the error, mark everything unreachable, retry with
  backoff (1, 2, 4, 8, 16, 30 s max). This is a network/station-offline case.
- Discovery succeeds but every state query times out: the station is silent for
  a wrong hash, local control disabled, a station busy/reboot, or UDP loss.
  These are not distinguishable from the wire. Do not stop permanently: retry
  with the same backoff. After six consecutive state failures, mark accessories
  unreachable and log one message naming the likely causes (hash, local
  control, network/firewall) and how to re-run `tion-local-hash`. Keep probing
  at a slow interval (60 s) so a transient outage or a corrected hash/config
  recovers without a restart. A single lost packet must not disable the plugin.
- Malformed/CRC-invalid frames: ignore; incomplete state: retry.
- **Per-device reachability:** the local protocol has no online flag. The device
  `status` byte is a firmware management state (unknown/managed/bootloader/wait
  update), not connectivity; ignore it. A device is reachable while the station
  answers and the device appears in the latest state. If a device disappears
  from the state, mark its accessories unreachable. A command error returns the
  error and rolls back, but does not permanently mark the device unreachable;
  the next state poll decides. RF-lost devices may show their last reported
  values until they disappear from the state.
- Command failure: return the error to the HomeKit callback and roll back.
- The local hash is a secret: never log it, never include it in diagnostics;
  store it in the config (or a 0600 file).
- The client only uses UDP 50310 on the LAN; no internet calls at runtime.

### 6.10 Testing

- Unit tests: frame encode/decode, CRC vector, hash test vector, UUID transform,
  zone/device decoders with synthetic fixtures, command builders for O2/3S/zone
  mode with byte-level expectations, dynamic max-speed clamping, config
  sanitize/migration.
- Platform tests with a fake station (in-process UDP server) that serves a
  synthetic state and acknowledges commands; accessory creation, merge,
  MAC migration, unreachable/rollback paths.
- A hardware probe script (`scripts/probe-station.ts` or similar, not in CI)
  reads the hash from an env var/0600 file and prints the decoded state; used
  for manual verification.
- Fixtures must use synthetic MACs/names/GUIDs; never commit the live hash,
  location GUID/station GUID, or the user's device names/MACs.

### 6.11 Packaging and release

- Add `"bin": {"tion-local-hash": "dist/local/hash-cli.js"}`; preserve the
  shebang and executable bit in the packed package.
- No new runtime dependencies beyond Node built-ins (`dgram`, `crypto`);
  `node-fetch` is removed from the plugin runtime (the helper uses global
  `fetch`).
- `engines.node >= 18`; Homebridge baseline that supports
  `updatePlatformAccessories`.
- `.npmignore` includes `dist/` and excludes nothing needed by the bin.
- Update `deploy/deploy.sh`/`update.sh` (they hardcode 1.0.23) and run the full
  `preversion` checks before `npm version 2.0.0`.

## 7. Decisions

| Decision | Choice | Why |
|---|---|---|
| Runtime | Local UDP only | No cloud dependency; verified working against the live station. |
| Transport | UDP 50310, framed with CRC16-CCITT | Reverse-engineered and verified live. |
| Auth | 4-byte station hash, little-endian | The form the station accepts; no tokens/expiry. |
| Hash bootstrap | `tion-local-hash` (old cloud or GUIDs) + manual app/capture path | Works now; no runtime credentials. |
| State | Polling `SYSTEM_STATE_REQUEST` every 10 s | The station is request/response; no push. |
| Commands | Per-model settings frames (`0x4021`/`0x4023`), zone mode `0x4017` | The generic set-speed frame was ignored by the O2. |
| Max speed | Device-reported dynamic `maxSpeed` | Cold-weather limit; must not be hardcoded. |
| Accessory identity | MAC-based, migrate by SerialNumber | Preserves HomeKit accessories/rooms/names. |
| 4S | Unsupported locally in v1 | No 4S parser/frame in the captured APK. |
| Station backlight | Removed | Local mode disables it (`backlight_disabled_in_local_control_mode`). |
| Version | 2.0.0 | Breaking config/auth/runtime change. |

## 8. Risks and limitations

- **4S users** cannot use local mode with v1; they must stay on 1.0.23 or wait
  for a newer APK/protocol. This is the largest product regression.
- **Migrated accounts** may not be able to use the old-cloud bootstrap; they
  need the app-data/packet-capture path until a new-cloud bootstrap is
  investigated.
- **Multiple stations / VLANs:** broadcast discovery only finds stations on the
  same L2 segment; Docker bridge networking can block it. Document host
  networking and `stationMac`.
- **Firmware changes** can alter the protocol or the dynamic max; the frame
  layer is isolated and testable.
- **Filter semantics** are derived from the 1.x formula; verify on a real reset
  cycle.
- **Command retries** are intentionally not automatic to avoid duplicate RF
  commands; transient UDP loss is surfaced to the user.
- **No cloud fallback** means a station that is offline on the LAN is
  unavailable even if its cloud connection is up. This is the trade-off of
  local-first.
- **No per-device online signal:** a breezer that is RF-lost may keep its last
  state until the station drops it; HomeKit reachability is station-level.

## 9. Scope decisions for approval

1. **4S/Clever:** v1 supports station, CO2+, O2, 3S; 4S has no local parser and
   Clever is not in the current plugin, so both are out of scope unless we
   first reverse-engineer/add them. Confirm.
2. **Station backlight:** remove the switch; local mode does not support it.
   Confirm.
3. **Hash bootstrap:** ship the old-cloud/GUID helper plus the manual
   app-data/packet-capture instructions; treat the new-cloud bootstrap as a
   follow-up. Confirm.

## 10. Reference and probe material

- MagicAir 1.17.1 APK (local APK) — `UdpUtils`, `UdpHash`, `AbsUdpRequest`,
  `UdpDeviceInfo`/`UdpZoneInfo`, `SetDeviceSettingUdpRequest`,
  `SetClimateModeUdpRequest`, `FrameCode`, `LocalManagementHelper`.
- The live station probe confirmed the frame/CRC/hash, the multi-packet state,
  and the O2 settings command. The probe scripts are temporary development
  tools and are not part of the shipped package.
- The previous cloud design (`2026-12-03-magicair4-cloud-design.md`) is
  superseded; it remains as background on the new-cloud protocol.

## 11. Left to the builder

- Exact Homebridge API baseline for `updatePlatformAccessories`/service removal.
- The final threshold for `FilterChangeIndication` (start at 5%).
- Whether to expose a filter-reset control later.
- The hash helper's exact output format and whether to write a JSON snippet.
- The new-cloud bootstrap investigation, if 4S/migrated-account support is
  prioritized later.

## 12. Builder-check resolutions

- **Hash-vs-silence:** discovery and state are treated separately. A state
  timeout is never fatal; retry with backoff, and after six consecutive
  failures log one combined cause message and keep a 60 s probe. A single lost
  packet does not disable the plugin.
- **Clever:** out of scope for v1. The APK has a parser and `0x4026` settings
  frame, but the current plugin has no Clever class; decode/log/skip.
- **Per-device reachability:** station-level; ignore the firmware `status` byte.
  A device absent from the latest state is unreachable. Command errors roll
  back but do not permanently mark a device unreachable.
