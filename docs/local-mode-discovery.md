# How the MagicAir local mode was found

This is the history behind `homebridge-tion`'s local transport: how a hidden
UDP mode was discovered in the Tion MagicAir Android app, how the protocol was
worked out, and how it was verified against real hardware. It ends with the
account migration that retired the mode for migrated accounts.

The work was done on the owner's own station and account, using an app
package the owner already had. No Tion service was attacked or bypassed; the
mode is a feature the firmware already exposed.

## Timeline

- **Before 2.0.0** — the plugin used the old Tion REST cloud
  (`api2.magicair.tion.ru`). That API was retired and stopped updating.
- **Late 2026** — static analysis of the MagicAir Android app (1.17.1) found
  an undocumented local UDP mode. The protocol and the local credential
  ("local hash") were reconstructed and verified on the live station.
- **2.0.0** — the plugin was rewritten as local-only. No account, no cloud;
  discovery and polling happen entirely on the LAN.
- **December 2026** — Tion moved accounts to the new MagicAir 4 cloud. After
  the owner's account was migrated, the station stopped answering on the LAN
  — not merely with a new hash, but to discovery as well. **3.0.0** therefore
  added the new cloud transport and kept local mode for accounts where it
  still answers.

## 1. The hint in the app

The app's UI only offers cloud operation, but its code contains a second
transport that the UI never exposes:

- UDP frames on port **50310**, addressed to a station on the LAN.
- A 4-byte credential the app calls the **local hash**.
- A provisioning call, `InitBaseStationUdpRequest`, that writes the
  location and station GUIDs into the station; `SetServerSettingsUdpRequest`
  only carries the cloud server address and port.

That was enough to know the mode existed, but not enough to use it: the hash
is not shown anywhere in the UI, and the app has no screen that sends the
local frames.

## 2. The frame format

Every packet is one frame:

| Offset | Size | Field |
|---|---|---|
| 0 | 2 | total frame length, little-endian (header + body + CRC) |
| 2 | 4 | magic `0xEB2BBC99`, little-endian |
| 6 | 4 | request id, random, little-endian |
| 10 | 2 | frame code |
| 12 | n | body |
| 12+n | 2 | CRC-16/CCITT over the header and body, big-endian |

Frame codes used by the plugin (`src/local/protocol.ts`):

| Code | Meaning |
|---|---|
| `0x4000` / `0x4001` | discovery broadcast / response |
| `0x400d` / `0x400e` | Wi-Fi state request / response |
| `0x4013` | system state request (body = the 4-byte local hash) |
| `0x4014` / `0x4015` / `0x4016` | system state, first / middle / last fragment |
| `0x4017` | set zone mode (off / manual / auto) |
| `0x4019` / `0x401a` | device on / off |
| `0x4021` / `0x4023` | breezer O2 / 3S settings |
| `0x4024` | reset filter |
| `0x4300` / `0x4301` | command success / error |

Discovery is unauthenticated: a `0x4000` broadcast with an empty body makes
every station answer with its MAC, device type and firmware. Everything else
needs the local hash, which is the body of the `0x4013` state request.

## 3. The state record

The `0x4014`–`0x4016` fragments concatenate into one buffer of records. Each
record starts with a 6-byte header whose type is `0x100` (zone) or `0x101`
(device); strings are UTF-16LE.

The device record is a fixed 136-byte base payload followed by
model-specific fields: type, firmware/hardware versions, a 6-byte MAC, zone
id, online status, signal, a 15-character serial, a 40-byte name, then
station or breezer values. The breezer part carries on/off, fan speed and
max speed (limited by the station according to outside temperature), target
temperature, indoor/outdoor temperatures, heater state, air-gate position,
filter and run seconds, and error/remote flags. The zone record carries the
zone name, mode and the auto-control limits.

The whole decoder now lives in `src/local/state.ts`, with tests against
synthetic packets in `test/local/`.

## 4. The local hash

The hash is derived from two GUIDs the old cloud assigned to the account:
the location GUID and the station GUID. The app converts each UUID to the
station's byte order (the first three UUID fields are reversed; the last two
are kept), concatenates the two 16-byte values and runs a 32-bit
Jenkins-style hash over the result. The 4 bytes are sent little-endian.

The implementation is `computeLocalHash` in `src/local/hash.ts`. The value is
a credential: the plugin reads it only from the Homebridge config, never
logs it, and the `tion-local-hash` helper can write it to a `0600` file
instead of printing it.

## 5. Proving it on real hardware

Three checks settled that the reconstruction was right:

1. **Discovery.** A broadcast `0x4000` produced `0x4001` responses from the
   station with the expected MAC and firmware.
2. **State.** Sending the computed hash as the body of `0x4013` produced the
   three state fragments, and the decoded values matched the Tion app
   (temperatures, CO₂, fan speeds, filter life).
3. **Commands.** Zone mode, breezer settings and on/off were sent and the
   next state poll reflected them. Auto mode has to be switched to manual
   first; the plugin does that before any manual command.

One deployment bug is part of the history: the first 2.0.0 release opened a
broadcast socket without enabling `SO_BROADCAST`, so discovery failed on the
production host while working in tests. The fix and a regression test are in
the local-first history.

## 6. What ended it

Migrating the account to the new MagicAir 4 cloud re-provisions the station.
On the owner's station the local UDP service stopped answering entirely:
ICMP still worked, but broadcast discovery, unicast discovery and state
requests all went unanswered, and a passive listen on 50310 saw no packets.
The old hash could not even be tested, because discovery itself was silent.

That is why 3.0.0 offers two transports: cloud for migrated accounts (and for
4S, station backlight and breezer backlight/sound), local for accounts where
the station still answers. The plugin never switches between them on its own;
`transport` chooses one.

The README keeps the practical guidance: check local mode immediately after
a migration, while the Tion app is still at hand, and fall back to
`tion-login` if the station goes quiet.
