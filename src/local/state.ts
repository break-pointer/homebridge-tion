import {ILog} from '../homebridge/framework';
import {FrameCode} from './protocol';

export enum DeviceType {
    Station = 0x1000,
    Co2Plus = 0x1001,
    BreezerO2 = 0x1004,
    Breezer3S = 0x1007,
    Breezer4S = 0x1009,
    Clever = 0x1010,
}

export type ZoneMode = 'off' | 'manual' | 'auto';

// tslint:disable-next-line:interface-name
export interface ZoneState {
    name: string;
    hwId: number;
    mode: ZoneMode;
    maxCo2: number;
    targetTemp: number;
    maxNoise: number;
    targetHumidity: number;
    maxPm25: number;
    maxPm10: number;
    temperature: number | null;
    humidity: number | null;
    co2: number | null;
    pm25: number | null;
    pm10: number | null;
    radon: number | null;
}

// tslint:disable-next-line:interface-name
export interface DeviceStateBase {
    type: DeviceType;
    mac: string;
    macBytes: Buffer;
    zoneHwId: number;
    name: string;
    firmware: number;
    hardware: number;
    serial: string;
    status: number;
    signal: number;
}

// tslint:disable-next-line:interface-name
export interface BreezerState extends DeviceStateBase {
    model: 'breezer3' | 'breezerO2';
    on: boolean;
    speed: number;
    maxSpeed: number;
    tempIn: number;
    tempOut: number;
    targetTemp: number;
    heaterInstalled: boolean;
    heaterEnabled: boolean;
    gate?: number;
    autoSpeedMin: number;
    autoSpeedMax: number;
    runSeconds: number;
    filterSeconds: number;
    errors: number;
    remoteControlled: boolean;
}

// tslint:disable-next-line:interface-name
export interface StationState extends DeviceStateBase {
    model: 'magicAir';
    co2: number;
    temperature: number;
    humidity: number;
}

// tslint:disable-next-line:interface-name
export interface Co2PlusState extends DeviceStateBase {
    model: 'co2plus';
    co2: number;
    temperature: number;
    humidity: number;
}

export type DeviceState = BreezerState | StationState | Co2PlusState;

// tslint:disable-next-line:interface-name
export interface StationSnapshot {
    zones: ZoneState[];
    devices: DeviceState[];
}

export class StateParseError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StateParseError';
        Object.setPrototypeOf(this, StateParseError.prototype);
    }
}

const RECORD_HEADER_SIZE = 6;
const RECORD_ZONE = 0x100;
const RECORD_DEVICE = 0x101;
const DEVICE_PAYLOAD_BASE_SIZE = 136;
const unsupportedTypesLogged = new Set<number>();

class Reader {
    private offset: number;

    constructor(private readonly buffer: Buffer, offset: number = 0) {
        this.offset = offset;
    }

    public skip(length: number): void {
        this.ensure(length);
        this.offset += length;
    }

    public u8(): number {
        this.ensure(1);
        const value = this.buffer.readUInt8(this.offset);
        this.offset += 1;
        return value;
    }

    public i8(): number {
        this.ensure(1);
        const value = this.buffer.readInt8(this.offset);
        this.offset += 1;
        return value;
    }

    public u16(): number {
        this.ensure(2);
        const value = this.buffer.readUInt16LE(this.offset);
        this.offset += 2;
        return value;
    }

    public i16(): number {
        this.ensure(2);
        const value = this.buffer.readInt16LE(this.offset);
        this.offset += 2;
        return value;
    }

    public i32(): number {
        this.ensure(4);
        const value = this.buffer.readInt32LE(this.offset);
        this.offset += 4;
        return value;
    }

    public f32(): number {
        this.ensure(4);
        const value = this.buffer.readFloatLE(this.offset);
        this.offset += 4;
        return value;
    }

    public bytes(length: number): Buffer {
        this.ensure(length);
        const value = this.buffer.slice(this.offset, this.offset + length);
        this.offset += length;
        return value;
    }

    private ensure(length: number): void {
        if (this.offset + length > this.buffer.length) {
            throw new StateParseError(
                `Truncated record: need ${length} byte(s) at offset ${this.offset}, ` + `have ${this.buffer.length}`
            );
        }
    }
}

function decodeAscii(bytes: Buffer): string {
    const end = bytes.indexOf(0);
    return bytes.toString('ascii', 0, end === -1 ? bytes.length : end);
}

function decodeUtf16Le(bytes: Buffer): string {
    const value = bytes.toString('utf16le');
    const end = value.indexOf('\u0000');
    return end === -1 ? value : value.slice(0, end);
}

function formatMac(bytes: Buffer): string {
    const parts: string[] = [];
    for (const byte of bytes) {
        parts.push(('0' + byte.toString(16)).slice(-2));
    }
    return parts.join(':');
}

function finiteOrNull(value: number): number | null {
    return Number.isFinite(value) ? value : null;
}

function zoneMode(value: number): ZoneMode {
    switch (value) {
        case 1:
            return 'manual';
        case 2:
            return 'auto';
        default:
            return 'off';
    }
}

export function parseZone(body: Buffer): ZoneState {
    const r = new Reader(body);
    r.skip(RECORD_HEADER_SIZE);
    r.skip(2);
    const hwId = r.i32();
    const mode = zoneMode(r.i16());
    const maxCo2 = r.f32();
    const targetTemp = r.f32();
    const maxNoise = r.f32();
    const targetHumidity = r.f32();
    const maxPm25 = r.f32();
    const maxPm10 = r.f32();
    r.skip(4);
    r.skip(4);
    r.skip(1);
    r.skip(1);
    r.skip(2);
    r.skip(4);
    r.skip(4);
    const temperature = finiteOrNull(r.f32());
    const humidity = finiteOrNull(r.f32());
    const co2 = finiteOrNull(r.f32());
    const pm25 = finiteOrNull(r.f32());
    const pm10 = finiteOrNull(r.f32());
    const radon = finiteOrNull(r.f32());
    r.skip(16);
    const name = decodeUtf16Le(r.bytes(100));
    r.skip(1);
    r.skip(32);
    return {
        name,
        hwId,
        mode,
        maxCo2,
        targetTemp,
        maxNoise,
        targetHumidity,
        maxPm25,
        maxPm10,
        temperature,
        humidity,
        co2,
        pm25,
        pm10,
        radon,
    };
}

export function parseDevice(body: Buffer, log?: ILog): DeviceState | null {
    if (body.length < RECORD_HEADER_SIZE + DEVICE_PAYLOAD_BASE_SIZE) {
        throw new StateParseError(
            `Device record too short: ${body.length} byte(s), need at least ` +
                `${RECORD_HEADER_SIZE + DEVICE_PAYLOAD_BASE_SIZE}`
        );
    }
    const r = new Reader(body, RECORD_HEADER_SIZE);
    const type = r.u16();
    r.u16();
    const firmware = r.u16();
    const hardware = r.u16();
    const macBytes = Buffer.from(r.bytes(6));
    r.skip(2);
    const zoneHwId = r.i32();
    r.skip(4);
    const status = r.u8();
    const signal = r.u8();
    const serial = decodeAscii(r.bytes(15));
    r.skip(17);
    r.skip(6);
    const name = decodeUtf16Le(r.bytes(40));
    r.skip(32);
    const base: DeviceStateBase = {
        type,
        mac: formatMac(macBytes),
        macBytes,
        zoneHwId,
        name,
        firmware,
        hardware,
        serial,
        status,
        signal,
    };
    switch (type) {
        case DeviceType.Station: {
            r.skip(1);
            const temperature = r.f32();
            const humidity = r.f32();
            const co2 = r.f32();
            r.skip(3);
            return {...base, model: 'magicAir', co2, temperature, humidity};
        }
        case DeviceType.Co2Plus: {
            const temperature = r.f32();
            const humidity = r.f32();
            const co2 = r.f32();
            r.skip(3);
            return {...base, model: 'co2plus', co2, temperature, humidity};
        }
        case DeviceType.BreezerO2: {
            r.skip(1);
            const on = r.u8() !== 0;
            const tempIn = r.f32();
            const tempOut = r.f32();
            const speed = r.f32();
            r.skip(4);
            const targetTemp = r.f32();
            r.skip(1);
            const heaterInstalled = r.u8() !== 0;
            const heaterEnabled = r.u8() !== 0;
            r.skip(1);
            const runSeconds = r.i32();
            const filterSeconds = r.i32();
            const errors = r.i32();
            const remoteControlled = r.u8() !== 0;
            const autoSpeedMin = r.f32();
            const autoSpeedMax = r.f32();
            const maxSpeed = r.f32();
            return {
                ...base,
                model: 'breezerO2',
                on,
                speed,
                maxSpeed,
                tempIn,
                tempOut,
                targetTemp,
                heaterInstalled,
                heaterEnabled,
                autoSpeedMin,
                autoSpeedMax,
                runSeconds,
                filterSeconds,
                errors,
                remoteControlled,
            };
        }
        case DeviceType.Breezer3S: {
            r.skip(1);
            const on = r.u8() !== 0;
            const tempIn = r.f32();
            const tempOut = r.f32();
            const speed = r.f32();
            r.skip(4);
            const targetTemp = r.f32();
            const gate = r.i8();
            r.skip(1);
            const heaterInstalled = r.u8() !== 0;
            const heaterEnabled = r.u8() !== 0;
            r.skip(1);
            const runSeconds = r.i32();
            const filterSeconds = r.i32();
            const errors = r.i32();
            const remoteControlled = r.u8() !== 0;
            const autoSpeedMin = r.f32();
            const autoSpeedMax = r.f32();
            const maxSpeed = r.f32();
            return {
                ...base,
                model: 'breezer3',
                on,
                speed,
                maxSpeed,
                tempIn,
                tempOut,
                targetTemp,
                heaterInstalled,
                heaterEnabled,
                gate,
                autoSpeedMin,
                autoSpeedMax,
                runSeconds,
                filterSeconds,
                errors,
                remoteControlled,
            };
        }
        default:
            // 4S, Clever and unknown device types are recognised but not decoded.
            if ((type === DeviceType.Breezer4S || type === DeviceType.Clever) && log) {
                if (!unsupportedTypesLogged.has(type)) {
                    unsupportedTypesLogged.add(type);
                    log.warn(`Unsupported Tion device type 0x${type.toString(16)}; skipping`);
                }
            }
            return null;
    }
}

export function decodeSystemState(
    packets: Array<{frameCode: number; body: Buffer}>,
    log?: ILog
): StationSnapshot {
    const zones: ZoneState[] = [];
    const devices: DeviceState[] = [];
    for (const packet of packets) {
        if (packet.frameCode !== FrameCode.SystemStateMiddle) {
            continue;
        }
        if (packet.body.length < RECORD_HEADER_SIZE) {
            throw new StateParseError(`State packet too short: ${packet.body.length} byte(s)`);
        }
        const recordType = packet.body.readUInt16LE(4);
        if (recordType === RECORD_ZONE) {
            zones.push(parseZone(packet.body));
        } else if (recordType === RECORD_DEVICE) {
            const device = parseDevice(packet.body, log);
            if (device) {
                devices.push(device);
            }
        }
    }
    return {zones, devices};
}
