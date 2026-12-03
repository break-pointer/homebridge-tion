import crypto from 'crypto';

export const LOCAL_PORT = 50310;
export const MAGIC = 0xeb2bbc99;

export enum FrameCode {
    Broadcast = 0x4000,
    BroadcastResponse = 0x4001,
    WifiStateRequest = 0x400d,
    WifiStateResponse = 0x400e,
    SystemStateRequest = 0x4013,
    SystemStateFirst = 0x4014,
    SystemStateMiddle = 0x4015,
    SystemStateLast = 0x4016,
    SetZoneMode = 0x4017,
    DeviceOn = 0x4019,
    DeviceOff = 0x401a,
    SetO2Settings = 0x4021,
    Set3sSettings = 0x4023,
    ResetFilter = 0x4024,
    CommandSuccess = 0x4300,
    CommandError = 0x4301,
}

const HEADER_SIZE = 12;
const CRC_SIZE = 2;

/* tslint:disable:no-bitwise */
export function crc16ccitt(data: Buffer): number {
    let crc = 0xffff;
    for (const byte of data) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
    }
    return crc;
}
/* tslint:enable:no-bitwise */

export function makeFrame(frameCode: number, requestId: number, body: Buffer = Buffer.alloc(0)): Buffer {
    const frame = Buffer.alloc(HEADER_SIZE + body.length + CRC_SIZE);
    frame.writeUInt16LE(frame.length, 0);
    frame.writeUInt32LE(MAGIC, 2);
    frame.writeUInt32LE(requestId, 6);
    frame.writeUInt16LE(frameCode, 10);
    body.copy(frame, HEADER_SIZE);
    frame.writeUInt16BE(crc16ccitt(frame.slice(0, frame.length - CRC_SIZE)), frame.length - CRC_SIZE);
    return frame;
}

// tslint:disable-next-line:interface-name
export interface ParsedFrame {
    requestId: number;
    frameCode: number;
    body: Buffer;
}

export function parseFrame(data: Buffer): ParsedFrame | null {
    if (data.length < HEADER_SIZE + CRC_SIZE) {
        return null;
    }
    if (data.readUInt16LE(0) !== data.length) {
        return null;
    }
    if (data.readUInt32LE(2) !== MAGIC) {
        return null;
    }
    const crcOffset = data.length - CRC_SIZE;
    if (data.readUInt16BE(crcOffset) !== crc16ccitt(data.slice(0, crcOffset))) {
        return null;
    }
    return {
        requestId: data.readUInt32LE(6),
        frameCode: data.readUInt16LE(10),
        body: data.slice(HEADER_SIZE, crcOffset),
    };
}

export function randomRequestId(): number {
    return crypto.randomBytes(4).readUInt32LE(0);
}

// tslint:disable-next-line:interface-name
export interface BroadcastInfo {
    mac: string;
    macBytes: Buffer;
    deviceType: number;
    firmware: number;
}

export function parseBroadcastInfo(body: Buffer): BroadcastInfo {
    if (body.length < 12) {
        throw new Error('Broadcast body too short');
    }
    const macBytes = body.slice(0, 6);
    const macParts: string[] = [];
    for (const byte of macBytes) {
        macParts.push(('0' + byte.toString(16)).slice(-2));
    }
    return {
        mac: macParts.join(':'),
        macBytes,
        deviceType: body.readUInt16LE(6),
        firmware: body.readUInt32LE(8),
    };
}

export type CommandResult = {success: true} | {success: false; errorCode: number};

export function parseCommandResult(frameCode: number, body: Buffer): CommandResult {
    if (frameCode === FrameCode.CommandSuccess) {
        return {success: true};
    }
    if (frameCode === FrameCode.CommandError) {
        if (body.length < 4) {
            throw new Error('Command error body too short');
        }
        return {success: false, errorCode: body.readUInt32LE(0)};
    }
    throw new Error(`Unexpected command result frame code 0x${frameCode.toString(16)}`);
}
