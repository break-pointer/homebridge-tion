/**
 * Decoder for the Tion cloud's `GetDeviceProfiles` response.
 *
 * The catalog describes every datapoint of every device model: its numeric id,
 * stable code, scalar type, access mode and numeric range. Field numbers follow
 * `iot.device.schema` exactly as used by the reference client
 * (`vaproloff/tion_home_assistant`, `api/profiles.py`); no DP ids or values are
 * hardcoded here.
 *
 * Layout:
 *   GetDeviceProfilesResponse { repeated entry = 1 }
 *   entry                     { wrapper = 1; DeviceProfileSource = 2 }
 *   wrapper                   { Guid guid = 1 }
 *   Guid                      { fixed64 lo = 1; fixed64 hi = 2 }   // .NET
 *   DeviceProfileSource       { string product_id = 1; int64 model = 7;
 *                               repeated int32 submodels = 8;
 *                               repeated DPSchema dps = 13; … }
 *   DPSchema                  { int dp_id = 1; string code = 2; DPType type = 4;
 *                               DPAccessMode access = 5;
 *                               IntRange props = 8 | FloatRange props = 13; … }
 *   IntRange                  { int64 min = 1; max = 2; step = 3; scale = 4; string unit = 5 }
 *   FloatRange                { float min = 1; max = 2; step = 3; int32 scale = 4; string unit = 5 }
 *
 * Unknown fields at every level are skipped, so a newer server can add fields
 * without breaking decoding. Malformed wire data throws `ProtoError`.
 */

import {ProtoError, ProtoReader, WireType} from './protobuf';

export enum DPType {
    Bool = 1,
    Value = 2,
    Enum = 3,
    String = 4,
    Raw = 5,
    Flags = 6,
    Float = 7,
}

export enum DPAccess {
    ReadWrite = 1,
    ReadOnly = 2,
    WriteOnly = 3,
}

// tslint:disable-next-line:interface-name
export interface DPSpec {
    id: number;
    code: string;
    type: DPType;
    access: DPAccess;
    min?: number;
    max?: number;
    step?: number;
    scale?: number;
    unit?: string;
}

// tslint:disable-next-line:interface-name
export interface DeviceProfile {
    id: string;
    productId: string;
    dps: DPSpec[];
    /** Device model number from `DeviceProfileSource.model`; 0 when absent. */
    model?: number;
    /** Models accepted by this profile; empty means every submodel. */
    submodels?: number[];
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

function readTag(reader: ProtoReader): {field: number; wireType: number} {
    const tag = reader.varint();
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (field === 0) {
        throw new ProtoError('field number 0');
    }
    return {field, wireType};
}

function isDPType(value: number): value is DPType {
    return value >= DPType.Bool && value <= DPType.Float;
}

function isDPAccess(value: number): value is DPAccess {
    return value >= DPAccess.ReadWrite && value <= DPAccess.WriteOnly;
}

function int64ToNumber(value: bigint): number {
    if (value > MAX_SAFE || value < MIN_SAFE) {
        throw new ProtoError(`int64 value outside the safe integer range: ${value}`);
    }
    return Number(value);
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

function applyIntRange(spec: DPSpec, range: ProtoReader): void {
    let min = 0;
    let max = 0;
    let step = 0;
    let scale = 0;
    let unit = '';
    while (!range.atEnd()) {
        const {field, wireType} = readTag(range);
        if (field === 1 && wireType === WireType.Varint) {
            min = int64ToNumber(range.int64());
        } else if (field === 2 && wireType === WireType.Varint) {
            max = int64ToNumber(range.int64());
        } else if (field === 3 && wireType === WireType.Varint) {
            step = int64ToNumber(range.int64());
        } else if (field === 4 && wireType === WireType.Varint) {
            scale = int64ToNumber(range.int64());
        } else if (field === 5 && wireType === WireType.LengthDelimited) {
            unit = range.string();
        } else {
            range.skipField(wireType);
        }
    }
    spec.min = min;
    spec.max = max;
    spec.step = step;
    spec.scale = scale;
    spec.unit = unit;
}

function applyFloatRange(spec: DPSpec, range: ProtoReader): void {
    let min = 0;
    let max = 0;
    let step = 0;
    let scale = 0;
    let unit = '';
    while (!range.atEnd()) {
        const {field, wireType} = readTag(range);
        if (field === 1 && wireType === WireType.Fixed32) {
            min = range.float();
        } else if (field === 2 && wireType === WireType.Fixed32) {
            max = range.float();
        } else if (field === 3 && wireType === WireType.Fixed32) {
            step = range.float();
        } else if (field === 4 && wireType === WireType.Varint) {
            scale = range.varint();
        } else if (field === 5 && wireType === WireType.LengthDelimited) {
            unit = range.string();
        } else {
            range.skipField(wireType);
        }
    }
    spec.min = min;
    spec.max = max;
    spec.step = step;
    spec.scale = scale;
    spec.unit = unit;
}

function decodeSpec(message: ProtoReader): DPSpec | undefined {
    let id = 0;
    let code: string | undefined;
    let type = 0;
    let access = 0;
    let intRange: ProtoReader | undefined;
    let floatRange: ProtoReader | undefined;

    while (!message.atEnd()) {
        const {field, wireType} = readTag(message);
        if (field === 1 && wireType === WireType.Varint) {
            id = message.varint();
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = message.string();
            if (code === undefined) {
                code = value;
            }
        } else if (field === 4 && wireType === WireType.Varint) {
            type = message.varint();
        } else if (field === 5 && wireType === WireType.Varint) {
            access = message.varint();
        } else if (field === 8 && wireType === WireType.LengthDelimited) {
            if (intRange === undefined) {
                intRange = message.message();
            } else {
                message.skipField(wireType);
            }
        } else if (field === 13 && wireType === WireType.LengthDelimited) {
            if (floatRange === undefined) {
                floatRange = message.message();
            } else {
                message.skipField(wireType);
            }
        } else {
            message.skipField(wireType);
        }
    }

    if (!isDPType(type) || !isDPAccess(access)) {
        return undefined;
    }

    const spec: DPSpec = {
        id,
        code: code === undefined ? '' : code,
        type,
        access,
    };
    if (intRange !== undefined) {
        applyIntRange(spec, intRange);
    } else if (floatRange !== undefined) {
        applyFloatRange(spec, floatRange);
    }
    return spec;
}

function decodePackedVarints(message: ProtoReader): number[] {
    const values: number[] = [];
    while (!message.atEnd()) {
        values.push(message.varint());
    }
    return values;
}

function decodeProfile(id: string, source: Buffer): DeviceProfile {
    const reader = new ProtoReader(source);
    let productId: string | undefined;
    let model = 0;
    const submodels: number[] = [];
    const dps: DPSpec[] = [];

    while (!reader.atEnd()) {
        const {field, wireType} = readTag(reader);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const value = reader.string();
            if (productId === undefined) {
                productId = value;
            }
        } else if (field === 7 && wireType === WireType.Varint) {
            model = reader.varint();
        } else if (field === 8 && wireType === WireType.LengthDelimited) {
            submodels.push(...decodePackedVarints(reader.message()));
        } else if (field === 8 && wireType === WireType.Varint) {
            submodels.push(reader.varint());
        } else if (field === 13 && wireType === WireType.LengthDelimited) {
            const spec = decodeSpec(reader.message());
            if (spec !== undefined) {
                dps.push(spec);
            }
        } else {
            reader.skipField(wireType);
        }
    }

    return {
        id,
        productId: productId === undefined ? '' : productId,
        dps,
        model,
        submodels,
    };
}

function decodeEntry(entry: ProtoReader): DeviceProfile | undefined {
    let id: string | undefined;
    let source: Buffer | undefined;

    while (!entry.atEnd()) {
        const {field, wireType} = readTag(entry);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const wrapper = entry.message();
            while (!wrapper.atEnd()) {
                const tag = readTag(wrapper);
                if (tag.field === 1 && tag.wireType === WireType.LengthDelimited) {
                    const value = decodeGuid(wrapper.message());
                    if (id === undefined) {
                        id = value;
                    }
                } else {
                    wrapper.skipField(tag.wireType);
                }
            }
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            const value = entry.bytes();
            if (source === undefined) {
                source = value;
            }
        } else {
            entry.skipField(wireType);
        }
    }

    if (id === undefined) {
        return undefined;
    }
    return decodeProfile(id, source === undefined ? Buffer.alloc(0) : source);
}

/** Decode a `GetDeviceProfilesResponse` into its device profiles. */
export function decodeDeviceProfiles(body: Buffer): DeviceProfile[] {
    const reader = new ProtoReader(body);
    const profiles: DeviceProfile[] = [];

    while (!reader.atEnd()) {
        const {field, wireType} = readTag(reader);
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const profile = decodeEntry(reader.message());
            if (profile !== undefined) {
                profiles.push(profile);
            }
        } else {
            reader.skipField(wireType);
        }
    }

    return profiles;
}
