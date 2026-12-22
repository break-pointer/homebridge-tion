/**
 * Decoder for the Tion cloud's `GetFullStructureLocations` response and the
 * room auto-control request used before manual commands.
 *
 * Field numbers follow the reference client (`vaproloff/tion_home_assistant`
 * 2026.11.0, `api/structure.py`) exactly:
 *
 *   GetFullStructureLocationsResponse { Success success = 1 | Err error = 2 }
 *   Success                 { repeated FullStructureLocation location = 1; string wstoken = 2 }
 *   FullStructureLocation   { wrapper<Guid> id = 1; wrapper<string> sid = 2;
 *                             wrapper<string> name = 3; repeated RoomInfo room = 9;
 *                             repeated DeviceInfo device = 10; … }
 *   RoomInfo                { wrapper<Guid> id = 1; wrapper<string> name = 2; AutoControl auto = 7; … }
 *   DeviceInfo              { wrapper<string> id = 1; wrapper<string> name = 2;
 *                             wrapper<int64> model = 3; wrapper<Guid> room = 10;
 *                             wrapper<Guid> profile = 11;
 *                             bool online = 15; wrapper<uint64> mac = 16..19;
 *                             wrapper<string> parent = 20; … }
 *   Guid                    { fixed64 lo = 1; fixed64 hi = 2 }   // .NET
 *
 * The response-level `wstoken` is attached to every location because the NATS
 * channel is opened per location and the token is account-wide.
 *
 * The device message references its model by `profile_id`; the product id
 * ("b4s_ble", "bs3xx_rf", …) lives in the profile catalog. Pass the catalog
 * decoded by `decodeDeviceProfiles` to fill `CloudDevice.productId`; without it
 * the field is an empty string. When the referenced profile is stale or absent,
 * `findProfile` falls back to the device's `model`/`submodel` exactly like the
 * reference `find_profile`.
 *
 * Devices appear twice: `CloudLocation.devices` holds every field-10 device
 * (including devices without a room, which the reference keeps at location
 * level), and each room lists the devices whose `room_id` matches it.
 *
 * Unknown fields at every level are skipped, so a newer server can add fields
 * without breaking decoding. Malformed wire data throws `ProtoError`; a
 * protocol-level error response throws `StructureError`.
 */

import {DeviceProfile} from './profiles';
import {ProtoError, ProtoReader, ProtoWriter, WireType} from './protobuf';

// tslint:disable-next-line:interface-name
export interface CloudDevice {
    id: string;
    productId: string;
    name: string;
    macs: string[];
    profileId: string;
    online: boolean;
    /** Device model number, when the cloud reports one. */
    model?: number;
    /** Device submodel number, when the cloud reports one. */
    submodel?: number;
}

// tslint:disable-next-line:interface-name
export interface AutoControlSettings {
    enabled: boolean;
    speedMin: number;
    speedMax: number;
    co2Target: number;
    algorithm: number;
}

// tslint:disable-next-line:interface-name
export interface CloudRoom {
    id: string;
    name: string;
    devices: CloudDevice[];
    auto?: AutoControlSettings;
}

// tslint:disable-next-line:interface-name
export interface CloudLocation {
    /** Location UUID (the `locationid` header for room-scoped RPCs); '' when absent. */
    id: string;
    /** NATS location suffix used to build the `hw.*` subjects. */
    sid: string;
    name: string;
    wstoken: string;
    rooms: CloudRoom[];
    /** Every device of the location, including devices without a room. */
    devices: CloudDevice[];
}

// tslint:disable-next-line:interface-name
export interface AutoControlParams {
    roomId: string;
    enabled: boolean;
    speedMin: number;
    speedMax: number;
    co2Target: number;
    algorithm: number;
}

/** A `GetFullStructureLocations` error or an unrecognized response. */
export class StructureError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'StructureError';
        Object.setPrototypeOf(this, StructureError.prototype);
    }
}

const MAC_FIELDS = [16, 17, 18, 19];
const MAC_MODULUS = BigInt('281474976710656'); // 2^48

// tslint:disable-next-line:interface-name
interface DecodedDevice {
    device: CloudDevice;
    roomId: string;
}

function readTag(reader: ProtoReader): {field: number; wireType: number} {
    const tag = reader.varint();
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (field === 0) {
        throw new ProtoError('field number 0');
    }
    return {field, wireType};
}

/** Render a .NET Guid message (two little-endian fixed64 fields) as a UUID string. */
function formatGuid(lo: bigint, hi: bigint): string {
    const bytes = Buffer.alloc(16);
    bytes.writeBigUInt64LE(lo, 0);
    bytes.writeBigUInt64LE(hi, 8);

    const timeLow = bytes.readUInt32LE(0).toString(16).padStart(8, '0');
    const timeMid = bytes.readUInt16LE(4).toString(16).padStart(4, '0');
    const timeHigh = bytes.readUInt16LE(6).toString(16).padStart(4, '0');
    const clockSeq = bytes.readUInt16BE(8).toString(16).padStart(4, '0');
    const node = bytes.subarray(10, 16).toString('hex');
    return `${timeLow}-${timeMid}-${timeHigh}-${clockSeq}-${node}`;
}

function decodeGuid(message: ProtoReader): string {
    let lo = BigInt(0);
    let hi = BigInt(0);
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Fixed64) {
            lo = message.fixed64();
        } else if (field === 2 && wireType === WireType.Fixed64) {
            hi = message.fixed64();
        } else {
            message.skipField(wireType);
        }
    }
    return formatGuid(lo, hi);
}

function decodeWrappedString(message: ProtoReader): string {
    let value: string | undefined;
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const candidate = message.string();
            if (value === undefined) {
                value = candidate;
            }
        } else {
            message.skipField(wireType);
        }
    }
    return value === undefined ? '' : value;
}

function decodeWrappedGuid(message: ProtoReader): string {
    let value: string | undefined;
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const candidate = decodeGuid(message.message());
            if (value === undefined) {
                value = candidate;
            }
        } else {
            message.skipField(wireType);
        }
    }
    return value === undefined ? '' : value;
}

function decodeWrappedUint64(message: ProtoReader): bigint {
    let value = BigInt(0);
    let seen = false;
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Varint) {
            const candidate = message.varintBigInt();
            if (!seen) {
                value = candidate;
                seen = true;
            }
        } else {
            message.skipField(wireType);
        }
    }
    return value;
}

function decodeWrappedInt64(message: ProtoReader): number | undefined {
    let value: number | undefined;
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Varint) {
            const candidate = Number(message.int64());
            if (value === undefined) {
                value = candidate;
            }
        } else {
            message.skipField(wireType);
        }
    }
    return value;
}

function decodeWrappedInt(message: ProtoReader): number | undefined {
    let value: number | undefined;
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Varint) {
            const candidate = message.varint();
            if (value === undefined) {
                value = candidate;
            }
        } else {
            message.skipField(wireType);
        }
    }
    return value;
}

/**
 * Resolve a device's profile: the referenced profile first, else the only
 * profile that fits the device's model and submodel (the reference
 * `find_profile` fallback for stale references).
 */
export function findProfile(
    profiles: ReadonlyMap<string, DeviceProfile>,
    device: Pick<CloudDevice, 'profileId' | 'model' | 'submodel'>
): DeviceProfile | undefined {
    const referenced = device.profileId === '' ? undefined : profiles.get(device.profileId);
    if (referenced !== undefined) {
        return referenced;
    }
    const model = device.model === undefined ? 0 : device.model;
    if (model === 0) {
        return undefined;
    }
    const submodel = device.submodel === undefined ? 0 : device.submodel;
    const fitting: DeviceProfile[] = [];
    profiles.forEach(profile => {
        const profileModel = profile.model === undefined ? 0 : profile.model;
        const submodels = profile.submodels === undefined ? [] : profile.submodels;
        if (profileModel === model && (submodels.length === 0 || submodels.indexOf(submodel) >= 0)) {
            fitting.push(profile);
        }
    });
    return fitting.length === 1 ? fitting[0] : undefined;
}

/** Decode the `AutoControlParamsInfo` nested in a room (field 7). */
function decodeAutoControlSettings(message: ProtoReader): AutoControlSettings {
    let enabled = false;
    let speedMin = 0;
    let speedMax = 0;
    let co2Target = 0;
    let algorithm = 0;

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Varint) {
            enabled = message.bool();
        } else if (field === 2 && wireType === WireType.Varint) {
            speedMin = message.varint();
        } else if (field === 3 && wireType === WireType.Varint) {
            speedMax = message.varint();
        } else if (field === 4 && wireType === WireType.Varint) {
            co2Target = message.varint();
        } else if (field === 5 && wireType === WireType.Varint) {
            algorithm = message.varint();
        } else {
            message.skipField(wireType);
        }
    }

    return {enabled, speedMin, speedMax, co2Target, algorithm};
}

/** Render a uint64 MAC field as `aa:bb:cc:dd:ee:ff`, or '' for zero. */
function formatMac(value: bigint): string {
    const mac = value % MAC_MODULUS;
    if (mac === BigInt(0)) {
        return '';
    }
    let hex = mac.toString(16);
    while (hex.length < 12) {
        hex = '0' + hex;
    }
    const octets: string[] = [];
    for (let index = 0; index < 12; index += 2) {
        octets.push(hex.slice(index, index + 2));
    }
    return octets.join(':');
}

function decodeDevice(message: ProtoReader, profiles: ReadonlyMap<string, DeviceProfile>): DecodedDevice {
    let id = '';
    let name = '';
    let roomId = '';
    let profileId = '';
    let online = false;
    let model: number | undefined;
    let submodel: number | undefined;
    const macs: string[] = [];

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedString(message.message());
            if (id === '') {
                id = value;
            }
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedString(message.message());
            if (name === '') {
                name = value;
            }
        } else if (field === 3 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedInt64(message.message());
            if (model === undefined) {
                model = value;
            }
        } else if (field === 4 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedInt(message.message());
            if (submodel === undefined) {
                submodel = value;
            }
        } else if (field === 10 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedGuid(message.message());
            if (roomId === '') {
                roomId = value;
            }
        } else if (field === 11 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedGuid(message.message());
            if (profileId === '') {
                profileId = value;
            }
        } else if (field === 15 && wireType === WireType.Varint) {
            online = message.bool();
        } else if (MAC_FIELDS.indexOf(field) >= 0 && wireType === WireType.LengthDelimited) {
            const mac = formatMac(decodeWrappedUint64(message.message()));
            if (mac !== '' && macs.indexOf(mac) < 0) {
                macs.push(mac);
            }
        } else {
            message.skipField(wireType);
        }
    }

    const device: CloudDevice = {id, productId: '', name, macs, profileId, online};
    if (model !== undefined) {
        device.model = model;
    }
    if (submodel !== undefined) {
        device.submodel = submodel;
    }
    const profile = findProfile(profiles, device);
    if (profile !== undefined) {
        device.productId = profile.productId;
    }
    return {device, roomId};
}

function decodeRoom(message: ProtoReader): CloudRoom {
    let id = '';
    let name = '';
    let auto: AutoControlSettings | undefined;

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedGuid(message.message());
            if (id === '') {
                id = value;
            }
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedString(message.message());
            if (name === '') {
                name = value;
            }
        } else if (field === 7 && wireType === WireType.LengthDelimited) {
            const value = decodeAutoControlSettings(message.message());
            if (auto === undefined) {
                auto = value;
            }
        } else {
            message.skipField(wireType);
        }
    }

    const room: CloudRoom = {id, name, devices: []};
    if (auto !== undefined) {
        room.auto = auto;
    }
    return room;
}

function decodeLocation(
    message: ProtoReader,
    wstoken: string,
    profiles: ReadonlyMap<string, DeviceProfile>
): CloudLocation {
    let id = '';
    let sid = '';
    let name = '';
    const rooms: CloudRoom[] = [];
    const devices: DecodedDevice[] = [];

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedGuid(message.message());
            if (id === '') {
                id = value;
            }
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedString(message.message());
            if (sid === '') {
                sid = value;
            }
        } else if (field === 3 && wireType === WireType.LengthDelimited) {
            const value = decodeWrappedString(message.message());
            if (name === '') {
                name = value;
            }
        } else if (field === 9 && wireType === WireType.LengthDelimited) {
            rooms.push(decodeRoom(message.message()));
        } else if (field === 10 && wireType === WireType.LengthDelimited) {
            devices.push(decodeDevice(message.message(), profiles));
        } else {
            message.skipField(wireType);
        }
    }

    const roomsById = new Map<string, CloudRoom>();
    for (const room of rooms) {
        if (!roomsById.has(room.id)) {
            roomsById.set(room.id, room);
        }
    }
    const allDevices = devices.map(item => item.device);
    for (const item of devices) {
        const room = roomsById.get(item.roomId);
        if (room !== undefined) {
            room.devices.push(item.device);
        }
    }

    return {id, sid, name, wstoken, rooms, devices: allDevices};
}

function decodeError(message: ProtoReader): {code: number; message: string} {
    let code = 0;
    let text = '';
    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Varint) {
            code = message.varint();
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            text = message.string();
        } else {
            message.skipField(wireType);
        }
    }
    return {code, message: text};
}

function decodeSuccess(message: ProtoReader, profiles: ReadonlyMap<string, DeviceProfile>): CloudLocation[] {
    const locations: Buffer[] = [];
    let wstoken = '';

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            locations.push(message.bytes());
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = message.string();
            if (wstoken === '') {
                wstoken = value;
            }
        } else {
            message.skipField(wireType);
        }
    }

    return locations.map(location => decodeLocation(new ProtoReader(location), wstoken, profiles));
}

/**
 * Decode a `GetFullStructureLocationsResponse`.
 *
 * `profiles` is optional so the response can be inspected without a catalog;
 * when supplied it resolves each device's product id by `profileId`.
 */
export function decodeStructure(
    body: Buffer,
    profiles: ReadonlyMap<string, DeviceProfile> = new Map<string, DeviceProfile>()
): CloudLocation[] {
    const response = new ProtoReader(body);
    let success: Buffer | undefined;
    let error: {code: number; message: string} | undefined;

    while (!response.atEnd()) {
        const {field, wireType} = readTag(response);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const value = response.bytes();
            if (success === undefined) {
                success = value;
            }
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = decodeError(response.message());
            if (error === undefined) {
                error = value;
            }
        } else {
            response.skipField(wireType);
        }
    }

    if (error !== undefined) {
        throw new StructureError(`GetFullStructureLocations failed (${error.code}): ${error.message}`);
    }
    if (success === undefined) {
        throw new StructureError('GetFullStructureLocations: unrecognized response');
    }
    return decodeSuccess(new ProtoReader(success), profiles);
}

function encodeGuid(uuid: string): Buffer {
    if (!/^[0-9a-fA-F]{32}$/.test(uuid.replace(/-/g, ''))) {
        throw new StructureError(`invalid UUID: ${uuid}`);
    }
    const canonical = Buffer.from(uuid.replace(/-/g, ''), 'hex');
    const bytesLe = Buffer.alloc(16);
    bytesLe.writeUInt32LE(canonical.readUInt32BE(0), 0);
    bytesLe.writeUInt16LE(canonical.readUInt16BE(4), 4);
    bytesLe.writeUInt16LE(canonical.readUInt16BE(6), 6);
    canonical.copy(bytesLe, 8, 8, 16);
    return new ProtoWriter()
        .varint(1 * 8 + WireType.Fixed64)
        .fixed64(bytesLe.readBigUInt64LE(0))
        .varint(2 * 8 + WireType.Fixed64)
        .fixed64(bytesLe.readBigUInt64LE(8))
        .finish();
}

/** Encode a `SetAutoControlParamsRequest`; the server wants every field. */
export function encodeAutoControlParams(params: AutoControlParams): Buffer {
    const roomRef = new ProtoWriter()
        .varint(1 * 8 + WireType.LengthDelimited)
        .message(encodeGuid(params.roomId))
        .finish();
    return new ProtoWriter()
        .varint(1 * 8 + WireType.LengthDelimited)
        .message(roomRef)
        .varint(2 * 8 + WireType.Varint)
        .bool(params.enabled)
        .varint(3 * 8 + WireType.Varint)
        .varint(params.speedMin)
        .varint(4 * 8 + WireType.Varint)
        .varint(params.speedMax)
        .varint(5 * 8 + WireType.Varint)
        .varint(params.co2Target)
        .varint(6 * 8 + WireType.Varint)
        .varint(params.algorithm)
        .finish();
}

/** Decode a `SetAutoControlParamsRequest` back to its params. */
export function decodeAutoControlParams(body: Buffer): AutoControlParams {
    const message = new ProtoReader(body);
    let roomId = '';
    let enabled = false;
    let speedMin = 0;
    let speedMax = 0;
    let co2Target = 0;
    let algorithm = 0;

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            roomId = decodeWrappedGuid(message.message());
        } else if (field === 2 && wireType === WireType.Varint) {
            enabled = message.bool();
        } else if (field === 3 && wireType === WireType.Varint) {
            speedMin = message.varint();
        } else if (field === 4 && wireType === WireType.Varint) {
            speedMax = message.varint();
        } else if (field === 5 && wireType === WireType.Varint) {
            co2Target = message.varint();
        } else if (field === 6 && wireType === WireType.Varint) {
            algorithm = message.varint();
        } else {
            message.skipField(wireType);
        }
    }

    return {roomId, enabled, speedMin, speedMax, co2Target, algorithm};
}
