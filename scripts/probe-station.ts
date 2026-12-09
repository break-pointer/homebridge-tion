/**
 * Development-only read-only probe for a local MagicAir station.
 *
 * Usage:
 *   TION_LOCAL_HASH=<8 hex> [TION_STATION_MAC=<mac>] npx ts-node scripts/probe-station.ts
 *
 * The probe discovers the station, reads one state snapshot and prints the
 * zones and devices. It never sends commands and never prints the hash.
 * This file is excluded from the npm package (see .npmignore).
 */
import {ILog} from '../src/homebridge/framework';
import {LocalStation} from '../src/local/station';
import {BreezerState, DeviceState, StationSnapshot, ZoneState} from '../src/local/state';

const LOCAL_HASH_PATTERN = /^[0-9a-fA-F]{8}$/;

function createLog(): ILog {
    const print = (...messages: any[]): void => {
        // tslint:disable-next-line:no-console
        console.log(...messages);
    };
    return Object.assign(print, {
        debug: (...messages: any[]): void => {
            if (process.env.TION_PROBE_DEBUG) {
                print('[debug]', ...messages);
            }
        },
        info: print,
        warn: (...messages: any[]): void => {
            // tslint:disable-next-line:no-console
            console.warn(...messages);
        },
        error: (...messages: any[]): void => {
            // tslint:disable-next-line:no-console
            console.error(...messages);
        },
        log: print,
    });
}

function parseHash(value: string | undefined): Buffer {
    const hash = (value ?? '').trim();
    if (!LOCAL_HASH_PATTERN.test(hash)) {
        throw new Error('TION_LOCAL_HASH must be exactly 8 hexadecimal characters');
    }
    return Buffer.from(hash, 'hex');
}

function formatValue(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) {
        return 'n/a';
    }
    return String(value);
}

function formatZone(zone: ZoneState): string {
    return [
        `- ${zone.name || '(unnamed)'} [hwId ${zone.hwId}]`,
        `mode=${zone.mode}`,
        `co2=${formatValue(zone.co2)}`,
        `temp=${formatValue(zone.temperature)}`,
        `humidity=${formatValue(zone.humidity)}`,
        `pm25=${formatValue(zone.pm25)}`,
        `pm10=${formatValue(zone.pm10)}`,
        `radon=${formatValue(zone.radon)}`,
    ].join(' ');
}

function isBreezer(device: DeviceState): device is BreezerState {
    return device.model === 'breezer3' || device.model === 'breezerO2';
}

function formatDevice(device: DeviceState): string {
    const header =
        `- ${device.model} mac=${device.mac} name=${device.name || '(unnamed)'} ` +
        `zone=${device.zoneHwId} signal=${device.signal}`;
    if (isBreezer(device)) {
        const parts = [
            `on=${device.on}`,
            `speed=${formatValue(device.speed)}/${formatValue(device.maxSpeed)}`,
            `tempIn=${formatValue(device.tempIn)}`,
            `tempOut=${formatValue(device.tempOut)}`,
            `targetTemp=${formatValue(device.targetTemp)}`,
            `heaterInstalled=${device.heaterInstalled}`,
            `heaterEnabled=${device.heaterEnabled}`,
        ];
        if (device.model === 'breezer3') {
            parts.push(`gate=${formatValue(device.gate)}`);
        }
        return `${header} ${parts.join(' ')}`;
    }
    return (
        `${header} co2=${formatValue(device.co2)} ` +
        `temp=${formatValue(device.temperature)} humidity=${formatValue(device.humidity)}`
    );
}

function printSnapshot(snapshot: StationSnapshot): void {
    // tslint:disable-next-line:no-console
    console.log(`Zones: ${snapshot.zones.length}`);
    snapshot.zones.forEach(zone => console.log(formatZone(zone)));
    // tslint:disable-next-line:no-console
    console.log(`Devices: ${snapshot.devices.length}`);
    snapshot.devices.forEach(device => console.log(formatDevice(device)));
}

async function main(): Promise<void> {
    const hash = parseHash(process.env.TION_LOCAL_HASH);
    const stationMac = (process.env.TION_STATION_MAC ?? '').trim() || undefined;
    const log = createLog();
    const station = new LocalStation({log, hash, stationMac});

    try {
        await station.start();
        const selected = station.selected;
        if (selected) {
            // tslint:disable-next-line:no-console
            console.log(
                `Discovered station ${selected.mac} at ${selected.host} ` +
                    `(type 0x${selected.deviceType.toString(16)}, firmware ${selected.firmware})`
            );
        }
        const snapshot = await station.queryState();
        printSnapshot(snapshot);
    } finally {
        station.stop();
    }
}

main().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    // tslint:disable-next-line:no-console
    console.error(`Probe failed: ${message}`);
    process.exitCode = 1;
});
