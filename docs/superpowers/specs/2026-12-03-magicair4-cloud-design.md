# homebridge-tion 2.0 — Tion MagicAir 4 cloud support

- **Date:** 2026-12-03
- **Status:** Superseded — kept as background on the new-cloud protocol
- **Superseded by:** `2026-12-03-local-first-design.md`
- **Branch:** `feature/magicair4-cloud`
- **Issue:** [break-pointer/homebridge-tion#48](https://github.com/break-pointer/homebridge-tion/issues/48)
- **Reference implementation:** [vaproloff/tion_home_assistant](https://github.com/vaproloff/tion_home_assistant) tag `2026.11.0`, MIT

## 1. Intent

Tion migrated its accounts from the old REST cloud (`api2.magicair.tion.ru`) to
the MagicAir 4 app/cloud. Once an account is migrated, the old cloud rejects it
with 401/timeouts, so this plugin's data freezes and commands fail. The old
cloud is being retired.

Port the plugin to the new cloud so an existing user can keep their HomeKit
devices after a one-time login. Success means: the user runs the bundled
`tion-login` helper once, restarts Homebridge, and sees live devices and
controls; state arrives without 60-second polling; commands work; sessions
renew automatically; the password and captcha are never needed at runtime.

## 2. Goals

1. Decode the account structure (locations → rooms → devices) and the
   device-profile catalog from the new cloud.
2. Implement the new login chain (password → Yandex SmartCaptcha → email
   code → P-256 device key) in a standalone helper, and persist the tokens
   plus private key.
3. Renew access tokens automatically with the signed `RenewAccess` proof.
4. Maintain live state over NATS-over-WebSocket and update HomeKit
   characteristics as datapoints change.
5. Send commands through the same NATS channel and wait for the device's
   acknowledgement.
6. Preserve the current HomeKit service layout and, where possible, existing
   accessory identity across the upgrade.
7. Keep the plugin usable on a headless Homebridge host.

## 3. Non-goals

- Local BLE/UART/USB control of breezers or the base station.
- Supporting the old cloud at runtime alongside the new one.
- New HomeKit entities beyond today's plugin: PM2.5, breezer backlight/sound,
  a three-position flap selector, measurement history, schedules.
- Running the captcha page inside Homebridge or Config UI X.
- Migrating old auth tokens automatically (the new session is bound to a new
  device key; the old token cannot be exchanged).

## 4. Constraints and findings

- **Login cannot be fully headless.** Tion accepts the SmartCaptcha page only
  when its origin is exactly `http://localhost` (no port). Homebridge has no
  web UI, and Config UI X runs on `:8581`. A helper that listens on
  `127.0.0.1:80` and is opened from the same machine as the browser is the
  only practical shape.
- **State and commands require NATS.** The new cloud exposes structure and
  profiles over gRPC-Web, but device state and commands travel over
  NATS-over-WebSocket (`wss://hwgate-v4.magicair.tion.ru:443`, subprotocol
  `maprot`). A periodic gRPC state fetch does not exist.
- **Datapoints are profile-driven.** DP ids, types, ranges and scales come
  from `GetDeviceProfiles`; they must not be hardcoded. Product ids also
  changed from the old type strings (`co2mb`, `breezer3`, …).
- **Sessions are device-bound.** `RenewAccess` is signed with the P-256 key
  registered during `GetToken`; the key and tokens must live together.
- **TLS is currently valid.** Node 20 verified both `api-v4...:5000` and
  `hwgate-v4...:443` against the public chain (tested 2026-12-03). The Python
  reference carries a custom intermediate CA workaround; treat that as a
  fallback only if Node starts failing.
- **Node baseline.** The new client needs `fetch`, `AbortController`, modern
  `crypto` EC support and WebSocket. Raise `engines.node` to `>=18`.
- **Old cloud status.** As of 2026-12-03 `api2` still answers unauthenticated
  probes, but migrated accounts cannot use it and it is scheduled for
  shutdown. Old-cloud support is not worth maintaining.

## 5. Approaches considered

### 5.1 Login UX

- **A. Standalone `tion-login` helper (chosen).** A small CLI bundled with
  the plugin. It listens on `127.0.0.1:80`, serves the SmartCaptcha page,
  prompts for the email code, creates the device key, validates the account,
  and writes a token+key bundle. The plugin only reads the bundle and renews.
  Works on a headless host via a copied file or an SSH tunnel.
- **B. Login server embedded in the plugin.** Same origin requirement, but
  adds a listening socket to every Homebridge install and still needs port
  80. Rejected.
- **C. Bring-your-own token bundle.** No reliable source: the HA integration
  does not export its key/session, and a token alone cannot be renewed.
  Rejected.

### 5.2 Protocol implementation

- **Port the MIT Python reference to TypeScript (chosen).** The reference is
  complete, tested and recently maintained. Translation is mechanical.
- **Spawn the Python integration as a child process.** Adds a Python runtime
  and a second process to every install. Rejected.
- **Generate gRPC/protobuf stubs from `.proto` files.** No `.proto` files
  exist, and profiles are decoded dynamically. Rejected.

### 5.3 State source

- **NATS push + a 60-second structure refresh (chosen).** Matches the
  protocol and gives immediate state, reconnects and online/offline changes.
- **Periodic NATS queries only.** Still requires NATS, loses push and online
  events, and is not simpler. Rejected.

## 6. Design

### 6.1 Architecture

```
Homebridge
  index.ts ── registers TionPlatform
  platform.ts ── owns TionCloud, merges accessories, refreshes structure
                 │
                 ├── cloud/cloud.ts ── lifecycle, listeners, commands
                 │      ├── auth.ts ── login/renew/token bundle
                 │      ├── transport.ts ── gRPC-Web unary calls
                 │      ├── profiles.ts / structure.ts ── decode account
                 │      ├── nats.ts ── NATS-over-WSS client
                 │      ├── datapoints.ts ── DP encode/decode
                 │      ├── model.ts / views.ts ── domain + DP mapping
                 │      └── protobuf.ts ── minimal wire codec
                 │
                 └── devices/* ── HomeKit adapters (one per product class)
                        └── accessories_factory.ts ── HAP services

tion-login (separate process, same package)
  login/cli.ts ── prompt, HTTP server on :80, captcha page, email code
  login/server.ts / login/page.ts
        └── cloud/auth.ts + device_key.ts ── same login code
```

The old `src/tion/{api,auth,command,state}.ts` and old device classes are
removed. `homebridge/framework.ts` stays, extended with
`updatePlatformAccessories`.

### 6.2 Module responsibilities

| Module | Responsibility |
|---|---|
| `cloud/protobuf.ts` | Minimal protobuf reader/writer: varint, zigzag, length-delimited, fixed32/64, packed repeated, nested messages, maps. No generated code. |
| `cloud/transport.ts` | gRPC-Web framing (`5-byte header + payload`, trailers), headers (`content-type: application/grpc-web+proto`, `x-grpc-web: 1`, `accept-language: ru`, `authorization: Bearer …`, `locationid`), `grpc-status` mapping, server-time sync from `x-server-time-ms`/`Date`. |
| `cloud/device_key.ts` | P-256 key generation/import, uncompressed X9.63 public point, `key_id = base64url(sha256(point))`, DER ECDSA-SHA256 signing, renewal proof string. |
| `cloud/auth.ts` | `GetConfirmationCode`, `CheckConfirmationCode`, `GetToken`, `RenewAccess`; token bundle load/save; renewal scheduling; auth error types. |
| `cloud/profiles.ts` | Decode `GetDeviceProfiles` into `DeviceProfile` + `DPSpec` (id, code, type, access, min/max/step/scale/unit/labels). |
| `cloud/structure.ts` | Decode `GetFullStructureLocations` into locations/rooms/devices and `wstoken`; encode/decode room auto-control messages. |
| `cloud/nats.ts` | WebSocket transport, INFO/CONNECT handshake, SUB/UNSUB/PUB, PING/PONG, buffer parser, disconnect notification. |
| `cloud/datapoints.ts` | DP value encode/decode, state query, update request/response, random command id, subject helpers. |
| `cloud/views.ts` | The only module that knows DP codes: `Breezer` and `Station` semantic views for both reading and commands. |
| `cloud/cloud.ts` | `TionCloud`: start/stop, profiles, structure, NATS connection, subscriptions, queries, commands, room auto, reconnect/backoff, listener events. |
| `devices/*` | HomeKit adapters; wrap a cloud device and write/read characteristics. |
| `platform.ts` | Select location, create/merge accessories, migrate identity, refresh structure, route cloud events. |
| `login/*` | CLI and captcha server; reuses `auth.ts`/`device_key.ts`. |

### 6.3 Protocol details

- **gRPC-Web base URL:** `https://api-v4.magicair.tion.ru:5000`.
- **Services/methods (from the reference):**
  - `api.v1.user.account.AccountService/GetConfirmationCode`
  - `…/CheckConfirmationCode`
  - `…/GetToken`
  - `…/RenewAccess`
  - `api.v1.device.profile.DeviceProfileLookupService/GetDeviceProfiles`
  - `api.v1.scheme.location.LocationServiceReader/GetFullStructureLocations`
  - `api.v1.scheme.room.RoomServiceWriter/SetAutoControlParams`
- **NATS:** `wss://hwgate-v4.magicair.tion.ru:443`, subprotocol `maprot`,
  client info `{name: "mappV1.1.1225", lang: "nats.ws", version: "3.3.1"}`,
  ping every 15 s. Subjects:
  - subscribe `hw.tx.<location.sid>.>` (device reports)
  - subscribe `app.location.<location.sid>.*` (location events)
  - publish `hw.rx.<location.sid>.dps.<deviceId>` (state query)
  - publish `hw.rx.<location.sid>.dpu.<deviceId>` (update request)
- **NATS auth:** `user = "mapp" + keyId`, `auth_token = accessToken + ":" + wstoken`.
- **Message formats:** port `api/datapoints.py`, `api/profiles.py`,
  `api/structure.py`, `api/auth.py` field numbers exactly. Do not invent
  schemas; the reference is the schema.

### 6.4 Auth and device key

Login chain (all over gRPC-Web, unauthenticated until `GetToken`):

1. `GetConfirmationCode`: email, password, captcha token, a random verifier
   and its SHA-256 challenge, type `5`.
2. `CheckConfirmationCode`: email code, email token, email verifier, a new
   login verifier/challenge, type `5`.
3. `GetToken`: login token, verifier, device proof public key.
   Device proof: `app_id = com.tion.magicair4`, `key_id`, `public_key`
   (base64url uncompressed X9.63), `public_key_format = x963`,
   `algorithm = ES256`, `hardware_backed = true`, `platform` (map
   `process.platform` to a sane value; fall back to `linux`),
   `key_origin = software`.
4. `RenewAccess`: signed proof. Canonical string, exact order:

   ```
   ma4-renew-access-v1
   appId=com.tion.magicair4
   keyId=<key_id>
   renewSessionTokenHash=<base64url sha256(renew token)>
   accessTokenHash=<base64url sha256(access token)>
   ts=<integer server time>
   nonce=<base64url 24 random bytes>
   ```

   Signature is DER ECDSA over SHA-256, base64url. Send a fresh timestamp and
   nonce each time; retry once on a rejected device proof (the rejected
   response re-syncs the server clock).

**Token bundle** (`homebridge-tion.auth.v2.json`, mode `0600`):

```json
{
  "version": 2,
  "userName": "user@example.com",
  "accessToken": "…",
  "renewSessionToken": "…",
  "accessExpiresAt": 1760000000.0,
  "refreshExpiresAt": 1765000000.0,
  "deviceKeyPem": "-----BEGIN PRIVATE KEY-----\n…",
  "savedAt": "2026-12-03T12:00:00.000Z"
}
```

Expiry times are Unix seconds on the server clock. Renew when less than 60 s
remain. On a refused renewal, retry after 15 minutes. If renewal has failed
for more than one hour, mark auth as stale and require `tion-login` again.
Never log tokens or the private key.

The plugin reads the bundle from Homebridge's `user.persistPath()`. The old
`homebridge-tion.auth.json` file is ignored; if only that file exists, log a
clear "account must be re-linked; run tion-login" error.

### 6.5 Login helper (`tion-login`)

Packaged as a `bin` entry (`dist/login/cli.js`, shebang preserved).

- Options: `--email`, `--persist-path` (default `~/.homebridge`; also accepts
  `--out` for an explicit file), `--port` (default `80`), `--sitekey`
  (default the public Tion SmartCaptcha key from the reference),
  `--password-stdin`.
- Prompts for the password with echo muted, then starts an HTTP server
  bound to `127.0.0.1:<port>`.
- Serves `/` with the SmartCaptcha page (embed the HTML as a TS template;
  do not rely on asset copying) and `POST /captcha` to receive the token.
  The page loads
  `https://smartcaptcha.yandexcloud.net/captcha.js?render=onload&onload=…`
  and renders with the sitekey.
- Prints `http://localhost:<port>` for the user to open **on the same
  machine as the browser**. If the port is not 80, warn that Tion checks the
  origin and may reject the captcha.
- After the token: call `GetConfirmationCode`, prompt for the email code,
  call `CheckConfirmationCode` and `GetToken`.
- Validate by calling `GetFullStructureLocations` and print the location and
  device names. Write the bundle atomically (temp file + rename), chmod 0600,
  close the server.
- Timeouts: 5 minutes for the captcha, 5 minutes for the email code. Do not
  auto-retry the password (account lockout risk).
- For a headless Homebridge: run the helper on the machine with the browser,
  then copy the bundle to the Homebridge host's persist directory; or run it
  on the host and use an SSH tunnel so the browser's `localhost:80` reaches
  it. Document both in the README.

### 6.6 Cloud client lifecycle

`TionCloud.start()`:

1. Load/validate the token bundle; renew if near expiry.
2. `GetDeviceProfiles`.
3. `GetFullStructureLocations` (with `locationid` where required).
4. Open NATS with the location's `wstoken`.
5. Subscribe to each location's device reports and events.
6. Query every supported device's DPs.
7. Emit an initial snapshot.

`TionCloud.refresh()` every 60 s: re-read structure (and profiles if a
device references an unknown profile), sync subscriptions, query all
devices. NATS does not push online/offline events, so this refresh is what
keeps `is_online` current.

Commands: build the changed DPs through `views.ts`, publish an update
request with a random uint32 command id, wait up to 10 s for the matching
`dpu` response, and surface a failure to HomeKit. Do not send a full
device state when one DP changed.

Reconnect: backoff 1, 2, 4, 8, 16, 32, 60 s. On disconnect, keep the last
state but mark accessories unreachable after a 60 s grace period. Renew the
token before reconnecting if it is near expiry.

### 6.7 Data model and DP mapping

Supported product ids (new cloud): `b4s_ble` (4S), `br3s_rf` (3S), `o2_rf`
(O2), `bs3xx_rf` / `bs4xx_rf` (MagicAir), `thco2_rf` (CO2+).

Breezer view (from `api/views.py`):

| Property | DP code | Notes |
|---|---|---|
| on/off | `on_off` | bool |
| speed | `fan_speed_level` | 0..`fan_speed_maxavail`; fallback 6/6/4 by product |
| target temperature | `target_temperature` | scaled value, 0..30 °C |
| intake/outdoor temp | `temp_outdoor` | |
| outlet/room temp | `temp_indoor` | used for the heater's current temperature |
| heater installed | `climatic_flags` bit 0 | |
| heater enabled | `heater_on_off` | 4S: VALUE, 0 = heating allowed; 3S/O2: bool |
| flap | `flap_mode` | 3S: 0 inside / 1 mixed / 2 outside; 4S: 0 outside / 1 inside; O2: none |
| filter remaining | `filter_hours` | seconds; life = 15,552,000 s (180 days) |
| filter replace | `climatic_flags` bit 2 | |
| backlight / sound | `brightness_onoff` / `beeper_on_off` | decoded but not exposed in v1 |

Station/CO2+ view: `co2ppm`, `temperature_external`, `humidityexternal`,
`pm2p5` (BS410 only), `brightness_onoff`. CO2+ uses the same view.

Validation uses the profile's min/max/scale; reject out-of-range values
before publishing. Unknown DPs and malformed messages are logged and
skipped, never fatal.

### 6.8 HomeKit mapping

Keep the current service layout:

- **Breezer:** AirPurifier (Active, Current/Target state,
  RotationSpeed), FilterMaintenance (linked), HeaterCooler when a heater is
  installed, a separate TemperatureSensor accessory for intake/outdoor
  temperature, and a recirculation Switch on 3S/4S.
- **MagicAir station:** CarbonDioxideSensor, TemperatureSensor,
  HumiditySensor, backlight Switch.
- **CO2+:** CarbonDioxideSensor, TemperatureSensor, HumiditySensor.
- CO2 detection remains `co2ppm > config.co2Threshold`.
- FilterLifeLevel = `filter_hours / 15,552,000`, clamped 0..1;
  FilterChangeIndication = `climatic_flags` bit 2.
- RotationSpeed keeps the existing raw/percent modes. Percent:
  `trunc(speed/max*100)`; set: `ceil(percent/100*max)`, clamped to 1..max.
- Recirculation Switch: on = inside (3S also treats mixed as on), off =
  outside; O2 has no switch. Setting on sends `inside`, off sends `outside`.
  A three-position mixed selector is out of scope.
- Room auto mode is not exposed as its own HomeKit control. Any manual
  breezer command first disables room auto (if enabled) via
  `SetAutoControlParams`, preserving its current speed limits and target,
  matching the old plugin's "force manual mode" behavior.
- Outside TemperatureSensor `StatusActive` follows breezer on/off, as today.

### 6.9 Accessory continuity across the upgrade

New installations key accessories by MAC when available, else by the new
device id: `context.id = "mac:<lowercased mac>"` (or `"id:<device id>"`).
The existing `mergeAccessories` logic then works unchanged.

For upgrades, old accessories store the device MAC in
`AccessoryInformation.SerialNumber` (the current factory sets it). On first
start:

1. Read each cached accessory's SerialNumber and build a MAC → accessory map.
2. Match new devices by their `macs` list (case-insensitive).
3. Rewrite the accessory's `context.id` to the new canonical identity.
4. Persist the context with `updatePlatformAccessories` (add it to
   `IHomebridgeApi`); if the Homebridge version lacks it, the in-memory
   mapping still works for that run.
5. Unmatched old accessories are removed by the existing cleanup; unmatched
   new devices get new accessories.

This preserves HomeKit accessory UUIDs, room assignments and names for
matched devices. If a device has no MAC in either cloud, fall back to
recreating its accessories.

### 6.10 Configuration and migration

Keep: `name`, `homeName`, `co2Threshold` (800), `percentSpeed` (false),
`apiRequestTimeout` (now 30000 ms, range 1000–60000). `userName` is kept for
display and to warn if the bundle belongs to a different account. Remove
`password` and `getStateDebounce`; sanitize logs a warning and deletes them.
The Homebridge UI schema drops `password` and documents that `tion-login`
must be run. The deprecated `stationName` handling stays.

Plugin version: **2.0.0**. README gets a Russian migration section: update the
plugin, run `tion-login`, restart Homebridge, and what to do on a headless
host. Existing 1.x users who have not migrated their Tion account can stay
on 1.0.23.

### 6.11 Errors, security, logging

- Auth errors: log the reason, mark devices unreachable, never crash the
  platform. A stale session requires a new `tion-login`; the plugin cannot
  prompt.
- Connection errors: reconnect with backoff; keep last state; mark
  unreachable after grace.
- Command errors: return the error to the HomeKit callback and roll back the
  optimistic characteristic value (reuse `rollbackCharacteristic`).
- Malformed protobuf/NATS: log at debug/warn and skip.
- The auth bundle is sensitive: 0600, atomic write, never logged. The helper
  binds only `127.0.0.1`, serves only the captcha flow, and exits after
  success. No telemetry.

### 6.12 Testing

Unit tests (Jest, no live cloud):

- protobuf codec: varint, zigzag, packed, fixed, nested, maps, truncation.
- gRPC-Web framing/unframing and `grpc-status` mapping.
- device key: key id, public point, signature verification with a fixed key.
- auth: request payload shapes, error-code mapping, renewal proof string,
  token bundle round-trip, expiry logic with a fake clock.
- profiles/structure/datapoints: decode fixture payloads, including unknown
  profile and malformed input.
- views: product → DP mapping, heater 4S/3S distinction, flap codes, range
  validation, speed conversion.
- NATS parser: INFO/CONNECT, MSG/HMSG, ping/pong, partial frames, -ERR.
- platform: fake cloud emits snapshots; accessories are created/merged and
  the MAC migration path is exercised.

Fixtures: synthesize most payloads in TypeScript. The MIT reference's
`tests/api/fixtures/device_profiles.bin` and snapshots may be copied with
attribution; no real account data or tokens. Remove the old node-fetch
auth/location fixtures and old API tests.

Manual verification: run `tion-login` against a real migrated account; check
devices, sensors, commands, reconnect, and a restart with a valid bundle.
CI must not need credentials.

### 6.13 Packaging and release

- Add `"bin": {"tion-login": "dist/login/cli.js"}`; ensure the shebang is
  preserved through `ttsc` and the file is executable in the package.
- Add `ws` and `@types/ws`; keep `node-fetch` only if the transport still
  needs it (Node 18+ `fetch` is sufficient, so prefer removing it).
- Raise `engines.node` to `>=18`; set Homebridge baseline to a version that
  supports `updatePlatformAccessories` (verify at implementation time).
- `.npmignore` must include `dist/` and exclude nothing needed by the bin.
- Update `deploy/deploy.sh` and `deploy/update.sh` (they hardcode
  `1.0.23`) and run the full `preversion` checks before `npm version 2.0.0`.

## 7. Decisions

| Decision | Choice | Why |
|---|---|---|
| Login UX | Standalone `tion-login` helper | Only shape that satisfies Tion's `http://localhost` captcha origin without putting a server in every Homebridge install. |
| Old cloud | Remove | It is being retired; dual protocol doubles the code and test surface. |
| Protocol | Port the MIT Python reference | Complete, tested, recently maintained; translation is mechanical. |
| Protobuf | Hand-rolled codec | No `.proto` files; dynamic profiles; avoids a codegen build step. |
| State | NATS push + 60 s structure refresh | Required by the protocol; gives immediate updates. |
| Accessory identity | MAC-based `context.id`, one-time re-key | Preserves accessory UUIDs, rooms and names across the upgrade. |
| New HomeKit entities | None in v1 | Keeps the change focused on the cloud migration. |
| Version | 2.0.0 | Breaking auth/config change. |

## 8. Risks

- Tion can change the protocol, captcha policy or sitekey again. Keep the
  protocol layer isolated and the sitekey overridable.
- `hardware_backed: true` on a software key is what the server currently
  requires; a future server change would break login. No workaround exists.
- Repeated password attempts can lock the account; the helper must not
  auto-retry credentials.
- Accessory re-keying depends on old accessories retaining SerialNumber.
  Users who edited accessories manually may see duplicates.
- NATS reconnect/online detection is the least-tested part; the 60 s
  structure refresh is the safety net.
- The TLS chain workaround may be needed again; verify at startup and fail
  with a clear error.

## 9. Reference implementation

Read these files completely before planning or implementing; they are the
specification for the wire format and behavior:

- `custom_components/tion/api/protobuf.py`
- `api/transport.py`
- `api/device_key.py`
- `api/auth.py`
- `api/profiles.py`
- `api/structure.py`
- `api/datapoints.py`
- `api/nats.py`
- `api/views.py`
- `api/cloud.py`
- `api/model.py`
- `captcha.html`, `captcha_view.py`, `docs/captcha-localhost.md`

Pin `2026.11.0`. The Python tests and snapshots under `tests/` are a useful
source of expected values.

## 10. Left to the builder

- Exact Homebridge API version baseline and whether `updatePlatformAccessories`
  is available on the oldest supported version.
- Whether to keep `node-fetch` or move entirely to global `fetch`.
- The final shape of the muted password prompt in the CLI (no built-in
  cross-platform helper in Node).
- How to present the "run tion-login" instruction in Config UI X (static
  description text is sufficient).
