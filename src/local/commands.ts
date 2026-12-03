import {FrameCode} from './protocol';
import {BreezerState, ZoneMode, ZoneState} from './state';

// tslint:disable-next-line:interface-name
export interface BreezerChanges {
    on?: boolean;
    speed?: number;
    targetTemp?: number;
    heaterEnabled?: boolean;
    gate?: number;
}

// tslint:disable-next-line:interface-name
export interface CommandSpec {
    frameCode: number;
    body: Buffer;
}

// tslint:disable-next-line:interface-name
export interface ZoneModeChanges {
    maxCo2?: number;
    targetTemp?: number;
    maxNoise?: number;
    targetHumidity?: number;
    maxPm25?: number;
    maxPm10?: number;
}

// tslint:disable-next-line:interface-name
interface BreezerSettings {
    speed: number;
    targetTemp: number;
    on: boolean;
    heaterEnabled: boolean;
    gate: number;
}

const O2_GROUP_SIZE = 6 + 4 + 4 + 1 + 1 + 4 + 4;
const GATE_SIZE = 1;
const ZONE_BODY_SIZE = 4 + 2 + 6 * 4;

const ZONE_MODE_VALUES: {[mode in ZoneMode]: number} = {
    off: 0,
    manual: 1,
    auto: 2,
};

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function resolveBreezerSettings(device: BreezerState, changes: BreezerChanges): BreezerSettings {
    return {
        speed: clamp(changes.speed ?? device.speed, 1, device.maxSpeed),
        targetTemp: clamp(changes.targetTemp ?? device.targetTemp, 0, 30),
        on: changes.on ?? device.on,
        heaterEnabled: changes.heaterEnabled ?? device.heaterEnabled,
        gate: clamp(changes.gate ?? device.gate ?? 0, 0, 2),
    };
}

function writeSettingsGroup(
    body: Buffer,
    offset: number,
    device: BreezerState,
    settings: BreezerSettings,
    withGate: boolean
): number {
    device.macBytes.copy(body, offset, 0, 6);
    offset += 6;
    body.writeFloatLE(settings.speed, offset);
    offset += 4;
    body.writeFloatLE(settings.targetTemp, offset);
    offset += 4;
    body.writeUInt8(settings.on ? 1 : 0, offset);
    offset += 1;
    body.writeUInt8(settings.heaterEnabled ? 1 : 0, offset);
    offset += 1;
    body.writeFloatLE(device.autoSpeedMin, offset);
    offset += 4;
    body.writeFloatLE(device.autoSpeedMax, offset);
    offset += 4;
    if (withGate) {
        body.writeUInt8(settings.gate, offset);
        offset += GATE_SIZE;
    }
    return offset;
}

export function buildBreezerSettings(device: BreezerState, changes: BreezerChanges): CommandSpec {
    const settings = resolveBreezerSettings(device, changes);
    if (device.model === 'breezerO2') {
        const body = Buffer.alloc(O2_GROUP_SIZE);
        writeSettingsGroup(body, 0, device, settings, false);
        return {frameCode: FrameCode.SetO2Settings, body};
    }
    if (device.model === 'breezer3') {
        const body = Buffer.alloc(O2_GROUP_SIZE + GATE_SIZE + O2_GROUP_SIZE);
        const groupEnd = writeSettingsGroup(body, 0, device, settings, true);
        writeSettingsGroup(body, groupEnd, device, settings, false);
        return {frameCode: FrameCode.Set3sSettings, body};
    }
    throw new Error(`Unsupported breezer model: ${device.model}`);
}

export function buildZoneMode(zone: ZoneState, mode: ZoneMode, changes: ZoneModeChanges = {}): CommandSpec {
    const body = Buffer.alloc(ZONE_BODY_SIZE);
    body.writeInt32LE(zone.hwId, 0);
    body.writeUInt16LE(ZONE_MODE_VALUES[mode], 4);
    body.writeFloatLE(changes.maxCo2 ?? zone.maxCo2, 6);
    body.writeFloatLE(changes.targetTemp ?? zone.targetTemp, 10);
    body.writeFloatLE(changes.maxNoise ?? zone.maxNoise, 14);
    body.writeFloatLE(changes.targetHumidity ?? zone.targetHumidity, 18);
    body.writeFloatLE(changes.maxPm25 ?? zone.maxPm25, 22);
    body.writeFloatLE(changes.maxPm10 ?? zone.maxPm10, 26);
    return {frameCode: FrameCode.SetZoneMode, body};
}

export function buildDeviceOnOff(mac: Buffer, on: boolean): CommandSpec {
    return {
        frameCode: on ? FrameCode.DeviceOn : FrameCode.DeviceOff,
        body: Buffer.from(mac),
    };
}

export function buildResetFilter(mac: Buffer): CommandSpec {
    return {frameCode: FrameCode.ResetFilter, body: Buffer.from(mac)};
}
