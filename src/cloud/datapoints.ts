/**
 * Datapoint wire encoding and NATS subjects for the Tion cloud.
 *
 * A device profile describes each datapoint by id, code, type and range. On
 * the wire a datapoint travels as a `DPValue` message of the
 * `iot.device.messaging` package:
 *
 *   DPValue { bool value = 1 |
 *             int64 value = 2 (two's-complement varint; the reference's
 *             get_sint64 is a two's-complement decoder, not zigzag) |
 *             enum value = 3 | string value = 4 | bytes value = 5 |
 *             flags value = 6 | float value = 7; int32 dp_id = 8;
 *             int32 valid = 10 }
 *
 * The value member is numbered exactly like `DPType` (bool 1, value 2, enum 3,
 * string 4, raw 5, flags 6, float 7), so the profile type selects the field.
 * `valid` is always 1 in a request; a missing member decodes to `undefined`.
 * Field 9 is a gateway counter and is ignored.
 *
 * Values are exposed in natural units: a profile `scale` of 1 makes wire 205
 * decode to 20.5 °C. Encoding rounds a natural value back to the wire integer
 * and validates it against the profile's `min`/`max` before producing bytes.
 *
 * Reference: `vaproloff/tion_home_assistant` 2026.11.0, `api/datapoints.py`.
 */

import {randomBytes} from 'crypto';
import {DPSpec, DPType} from './profiles';
import {ProtoError, ProtoReader, ProtoWriter, WireType} from './protobuf';

/** DPValue oneof members, numbered as their wire fields. */
export enum DpKind {
    Bool = 1,
    Int = 2,
    Enum = 3,
    String = 4,
    Raw = 5,
    Flags = 6,
    Float = 7,
}

/** A datapoint value in natural units. */
export type DpValue = boolean | number | string | Buffer;

/** One datapoint to publish: its id and the encoded DPValue message. */
// tslint:disable-next-line:interface-name
export interface DpUpdate {
    dpId: number;
    /** Encoded `DPValue`: value member, `dp_id` (8) and `valid` (10). */
    bytes: Buffer;
}

/** A datapoint that cannot be encoded, decoded or validated. */
export class DatapointError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'DatapointError';
        Object.setPrototypeOf(this, DatapointError.prototype);
    }
}

/** NATS service suffix for a device answer to a state query. */
export const SERVICE_STATE = 'dps';
/** NATS service suffix for a device command. */
export const SERVICE_UPDATE = 'dpu';

const DP_ID_FIELD = 8;
const VALID_FIELD = 10;
const VALID = 1;

function requireNumber(value: DpValue, code: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new DatapointError(`${code} expects a finite number`);
    }
    return value;
}

function requireInteger(value: DpValue, code: string): number {
    const numeric = requireNumber(value, code);
    if (!Number.isInteger(numeric)) {
        throw new DatapointError(`${code} expects an integer, got ${numeric}`);
    }
    return numeric;
}

function wireRangeError(spec: DPSpec, raw: number): DatapointError {
    return new DatapointError(`${spec.code}=${raw} is out of range ${spec.min}..${spec.max}`);
}

function checkRawRange(spec: DPSpec, raw: number): void {
    if (spec.min !== undefined && raw < spec.min) {
        throw wireRangeError(spec, raw);
    }
    if (spec.max !== undefined && raw > spec.max) {
        throw wireRangeError(spec, raw);
    }
}

function writeValue(writer: ProtoWriter, spec: DPSpec, value: DpValue): void {
    switch (spec.type) {
        case DPType.Bool:
            writer.varint(DpKind.Bool * 8 + WireType.Varint).bool(Boolean(value));
            return;
        case DPType.Value: {
            const natural = requireNumber(value, spec.code);
            const scale = spec.scale === undefined ? 0 : spec.scale;
            const raw = Math.round(natural * 10 ** scale);
            checkRawRange(spec, raw);
            writer.varint(DpKind.Int * 8 + WireType.Varint).varintBigInt(BigInt(raw));
            return;
        }
        case DPType.Enum:
        case DPType.Flags: {
            const raw = requireInteger(value, spec.code);
            checkRawRange(spec, raw);
            writer.varint(spec.type * 8 + WireType.Varint).varint(raw);
            return;
        }
        case DPType.String:
            if (typeof value !== 'string') {
                throw new DatapointError(`${spec.code} expects a string`);
            }
            writer.varint(DpKind.String * 8 + WireType.LengthDelimited).string(value);
            return;
        case DPType.Raw:
            if (!(value instanceof Uint8Array)) {
                throw new DatapointError(`${spec.code} is raw and expects bytes`);
            }
            writer.varint(DpKind.Raw * 8 + WireType.LengthDelimited).bytes(value);
            return;
        case DPType.Float:
            writer.varint(DpKind.Float * 8 + WireType.Fixed32).float(requireNumber(value, spec.code));
            return;
    }
}

/**
 * Encode one natural value as a `DPValue`, validating it against the profile.
 *
 * The result is the value member followed by `dp_id` and `valid=1`, exactly
 * what a `DPUpdateRequest` embeds in each repeated field 4.
 */
export function encodeDatapointValue(spec: DPSpec, value: DpValue): Buffer {
    const writer = new ProtoWriter();
    writeValue(writer, spec, value);
    writer.varint(DP_ID_FIELD * 8 + WireType.Varint).varint(spec.id);
    writer.varint(VALID_FIELD * 8 + WireType.Varint).varint(VALID);
    return writer.finish();
}

function isDpKind(value: number): value is DpKind {
    return value >= DpKind.Bool && value <= DpKind.Float;
}

function matchesKind(kind: DpKind, wireType: number): boolean {
    switch (kind) {
        case DpKind.Bool:
        case DpKind.Int:
        case DpKind.Enum:
        case DpKind.Flags:
            return wireType === WireType.Varint;
        case DpKind.String:
        case DpKind.Raw:
            return wireType === WireType.LengthDelimited;
        case DpKind.Float:
            return wireType === WireType.Fixed32;
    }
}

function readKind(reader: ProtoReader, kind: DpKind): DpValue {
    switch (kind) {
        case DpKind.Bool:
            return reader.bool();
        case DpKind.Int: {
            const value = reader.int64();
            const numeric = Number(value);
            if (!Number.isSafeInteger(numeric)) {
                throw new ProtoError(`int64 datapoint value outside the safe integer range: ${value}`);
            }
            return numeric;
        }
        case DpKind.Enum:
        case DpKind.Flags:
            return reader.varint();
        case DpKind.String:
            return reader.string();
        case DpKind.Raw:
            return reader.bytes();
        case DpKind.Float:
            return reader.float();
    }
}

function toNatural(spec: DPSpec, kind: DpKind, raw: DpValue): DpValue {
    switch (spec.type) {
        case DPType.Bool:
            return Boolean(raw);
        case DPType.Value: {
            const numeric = typeof raw === 'number' ? raw : Number(raw);
            if (!Number.isFinite(numeric)) {
                throw new DatapointError(`${spec.code} carries no numeric value`);
            }
            const scale = spec.scale === undefined ? 0 : spec.scale;
            return numeric / 10 ** scale;
        }
        case DPType.Enum:
        case DPType.Flags:
        case DPType.Float:
            return typeof raw === 'number' ? raw : Number(raw);
        case DPType.String:
            return String(raw);
        case DPType.Raw:
            if (!(raw instanceof Uint8Array)) {
                throw new DatapointError(`${spec.code} carries no bytes`);
            }
            return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    }
}

/**
 * Decode one `DPValue` message into its natural value.
 *
 * Returns `undefined` when the message carries no value member (only an id
 * and a gateway counter, for example). The profile selects the scalar
 * interpretation, so a value is scaled exactly like `encodeDatapointValue`.
 */
export function decodeDatapointValue(spec: DPSpec, bytes: Buffer): DpValue | undefined {
    const reader = new ProtoReader(bytes);
    let kind: DpKind | undefined;
    let raw: DpValue | undefined;

    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (isDpKind(field) && matchesKind(field, wireType)) {
            if (kind === undefined) {
                kind = field;
                raw = readKind(reader, field);
            } else {
                reader.skipField(wireType);
            }
        } else if ((field === DP_ID_FIELD || field === VALID_FIELD) && wireType === WireType.Varint) {
            reader.varint();
        } else {
            reader.skipField(wireType);
        }
    }

    if (kind === undefined || raw === undefined) {
        return undefined;
    }
    return toNatural(spec, kind, raw);
}

/**
 * Return a random non-zero uint32 to correlate a request with its answer.
 * The zero value means "no command" on the wire.
 */
export function commandId(): number {
    const value = randomBytes(4).readUInt32BE(0);
    return (value % 0xffffffff) + 1;
}

/**
 * NATS subjects used by the cloud client.
 *
 * Requests are published under `hw.rx.<location sid>`, device reports arrive
 * under `hw.tx.<location sid>` and structure events under
 * `app.location.<location sid>`.
 */
export const subjectHelpers = {
    /** A command for one device: `hw.rx.<sid>.dpu.<device id>`. */
    deviceUpdate(locationSid: string, deviceId: string): string {
        return `hw.rx.${locationSid}.${SERVICE_UPDATE}.${deviceId}`;
    },
    /** A state query for one device: `hw.rx.<sid>.dps.<device id>`. */
    deviceState(locationSid: string, deviceId: string): string {
        return `hw.rx.${locationSid}.${SERVICE_STATE}.${deviceId}`;
    },
    /** Every device report of a location: `hw.tx.<sid>.>`. */
    deviceReports(locationSid: string): string {
        return `hw.tx.${locationSid}.>`;
    },
    /** Every structure event of a location: `app.location.<sid>.*`. */
    locationEvents(locationSid: string): string {
        return `app.location.${locationSid}.*`;
    },
};
