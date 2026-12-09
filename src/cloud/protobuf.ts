/**
 * Minimal Protocol Buffers wire-format codec used by the Tion cloud client.
 *
 * Only the wire format is implemented: callers know the field numbers and
 * scalar types from the reference protocol. Unknown fields can be skipped via
 * `ProtoReader.skipField()`. No generated code or schema is involved.
 *
 * Wire types: 0 = varint, 1 = 64-bit, 2 = length-delimited, 5 = 32-bit.
 * Packed repeated fields are length-delimited payloads decoded with a nested
 * `ProtoReader`. Maps are repeated length-delimited entries containing a key
 * and a value field.
 */

export enum WireType {
    Varint = 0,
    Fixed64 = 1,
    LengthDelimited = 2,
    Fixed32 = 5,
}

const MAX_VARINT_BYTES = 10;

const BIGINT_ZERO = BigInt(0);
const BIGINT_ONE = BigInt(1);
const BIGINT_TWO = BigInt(2);
const BIGINT_128 = BigInt(128);
const TWO_63 = BigInt('9223372036854775808');
const TWO_64 = BigInt('18446744073709551616');
const MAX_UINT64 = BigInt('18446744073709551615');
const MAX_INT64 = BigInt('9223372036854775807');
const MIN_INT64 = BigInt('-9223372036854775808');

export class ProtoError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'ProtoError';
        Object.setPrototypeOf(this, ProtoError.prototype);
    }
}

export type ProtoScalarType =
    | 'varint'
    | 'sint'
    | 'bool'
    | 'fixed32'
    | 'fixed64'
    | 'float'
    | 'double'
    | 'bytes'
    | 'string'
    | 'message';

export type ProtoValue = number | bigint | boolean | string | Buffer | Uint8Array | ProtoWriter;

// tslint:disable-next-line:interface-name
export interface ProtoField {
    field: number;
    wireType: number;
    value: ProtoValue;
    /** Overrides the encoding inferred from `wireType` and the runtime value. */
    type?: ProtoScalarType;
}

const SCALAR_WIRE_TYPES: Record<ProtoScalarType, WireType> = {
    varint: WireType.Varint,
    sint: WireType.Varint,
    bool: WireType.Varint,
    fixed32: WireType.Fixed32,
    fixed64: WireType.Fixed64,
    float: WireType.Fixed32,
    double: WireType.Fixed64,
    bytes: WireType.LengthDelimited,
    string: WireType.LengthDelimited,
    message: WireType.LengthDelimited,
};

/**
 * Sequential reader over a protobuf payload.
 *
 * The reader does not know field numbers; read a tag with `varint()` and
 * dispatch on `field = tag / 8`, `wireType = tag % 8`. All methods throw
 * `ProtoError` when the input is truncated or malformed.
 */
export class ProtoReader {
    private readonly buffer: Buffer;
    private readonly end: number;
    private offset: number;

    public constructor(buffer: Buffer, offset: number = 0, length?: number) {
        const end = length === undefined ? buffer.length : offset + length;
        if (offset < 0 || end < offset || end > buffer.length) {
            throw new ProtoError('invalid reader bounds');
        }
        this.buffer = buffer;
        this.offset = offset;
        this.end = end;
    }

    public available(): number {
        return this.end - this.offset;
    }

    public atEnd(): boolean {
        return this.offset >= this.end;
    }

    public varint(): number {
        let result = 0;
        let multiplier = 1;
        for (let index = 0; index < MAX_VARINT_BYTES; index++) {
            this.requireBytes(1);
            const byte = this.buffer[this.offset];
            this.offset += 1;
            result += (byte % 128) * multiplier;
            if (byte < 128) {
                if (!Number.isSafeInteger(result)) {
                    throw new ProtoError('varint exceeds the safe integer range');
                }
                return result;
            }
            multiplier *= 128;
        }
        throw new ProtoError('varint exceeds ten bytes');
    }

    public varintBigInt(): bigint {
        let result = BIGINT_ZERO;
        let multiplier = BIGINT_ONE;
        for (let index = 0; index < MAX_VARINT_BYTES; index++) {
            this.requireBytes(1);
            const byte = this.buffer[this.offset];
            this.offset += 1;
            result += BigInt(byte % 128) * multiplier;
            if (byte < 128) {
                if (result > MAX_UINT64) {
                    throw new ProtoError('varint exceeds the unsigned 64-bit range');
                }
                return result;
            }
            multiplier *= BIGINT_128;
        }
        throw new ProtoError('varint exceeds ten bytes');
    }

    /**
     * Read a signed int64: the unsigned 64-bit varint reinterpreted as two's
     * complement. Negative int64 values arrive as ten-byte sign-extended
     * varints and decode correctly here.
     */
    public int64(): bigint {
        const raw = this.varintBigInt();
        return raw >= TWO_63 ? raw - TWO_64 : raw;
    }

    public sint(): number {
        const raw = this.varint();
        return raw % 2 === 0 ? raw / 2 : -(raw + 1) / 2;
    }

    public sintBigInt(): bigint {
        const raw = this.varintBigInt();
        return raw % BIGINT_TWO === BIGINT_ZERO ? raw / BIGINT_TWO : -(raw + BIGINT_ONE) / BIGINT_TWO;
    }

    public bytes(): Buffer {
        const length = this.varint();
        if (length > this.available()) {
            throw new ProtoError(`truncated length-delimited field: need ${length} byte(s)`);
        }
        const start = this.offset;
        this.offset += length;
        return this.buffer.slice(start, this.offset);
    }

    public string(): string {
        return this.bytes().toString('utf8');
    }

    public fixed32(): number {
        this.requireBytes(4);
        const value = this.buffer.readUInt32LE(this.offset);
        this.offset += 4;
        return value;
    }

    public fixed64(): bigint {
        this.requireBytes(8);
        const value = this.buffer.readBigUInt64LE(this.offset);
        this.offset += 8;
        return value;
    }

    public float(): number {
        this.requireBytes(4);
        const value = this.buffer.readFloatLE(this.offset);
        this.offset += 4;
        return value;
    }

    public double(): number {
        this.requireBytes(8);
        const value = this.buffer.readDoubleLE(this.offset);
        this.offset += 8;
        return value;
    }

    public bool(): boolean {
        return this.varint() !== 0;
    }

    public message(): ProtoReader {
        return new ProtoReader(this.bytes());
    }

    public skipField(wireType: number): void {
        switch (wireType) {
            case WireType.Varint:
                // Use the 64-bit path: an unknown negative int64 field arrives
                // as a ten-byte sign-extended varint that `varint()` rejects.
                this.varintBigInt();
                return;
            case WireType.Fixed64:
                this.requireBytes(8);
                this.offset += 8;
                return;
            case WireType.LengthDelimited: {
                const length = this.varint();
                if (length > this.available()) {
                    throw new ProtoError(`truncated length-delimited field: need ${length} byte(s)`);
                }
                this.offset += length;
                return;
            }
            case WireType.Fixed32:
                this.requireBytes(4);
                this.offset += 4;
                return;
            default:
                throw new ProtoError(`unsupported wire type ${wireType}`);
        }
    }

    private requireBytes(count: number): void {
        if (this.offset + count > this.end) {
            throw new ProtoError(`truncated input: need ${count} byte(s), have ${this.available()}`);
        }
    }
}

/**
 * Append-only protobuf payload writer. Values are written without tags;
 * `encodeMessage()` writes the tags for the cloud calls.
 */
export class ProtoWriter {
    private readonly chunks: Buffer[] = [];

    public varint(value: number): this {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new ProtoError(`varint expects a non-negative safe integer, got ${value}`);
        }
        const bytes: number[] = [];
        let remaining = value;
        do {
            let byte = remaining % 128;
            remaining = Math.floor(remaining / 128);
            if (remaining > 0) {
                byte += 128;
            }
            bytes.push(byte);
        } while (remaining > 0);
        this.chunks.push(Buffer.from(bytes));
        return this;
    }

    public sint(value: number): this {
        if (!Number.isSafeInteger(value)) {
            throw new ProtoError(`sint expects a safe integer, got ${value}`);
        }
        return this.varint(value >= 0 ? value * 2 : -value * 2 - 1);
    }

    /**
     * Encode an unsigned uint64 varint. Negative values are accepted as signed
     * int64 and encoded as a ten-byte two's-complement sign-extended varint.
     */
    public varintBigInt(value: bigint): this {
        if (typeof value !== 'bigint') {
            throw new ProtoError('varintBigInt expects a bigint');
        }
        let remaining = value;
        if (remaining < BIGINT_ZERO) {
            if (remaining < MIN_INT64) {
                throw new ProtoError(`varintBigInt is below the signed 64-bit range: ${value}`);
            }
            remaining += TWO_64;
        } else if (remaining > MAX_UINT64) {
            throw new ProtoError(`varintBigInt exceeds the unsigned 64-bit range: ${value}`);
        }
        const bytes: number[] = [];
        do {
            let byte = Number(remaining % BIGINT_128);
            remaining /= BIGINT_128;
            if (remaining > BIGINT_ZERO) {
                byte += 128;
            }
            bytes.push(byte);
        } while (remaining > BIGINT_ZERO);
        this.chunks.push(Buffer.from(bytes));
        return this;
    }

    public sintBigInt(value: bigint): this {
        if (typeof value !== 'bigint') {
            throw new ProtoError('sintBigInt expects a bigint');
        }
        if (value > MAX_INT64 || value < MIN_INT64) {
            throw new ProtoError(`sintBigInt is outside the signed 64-bit range: ${value}`);
        }
        const zigzag = value >= BIGINT_ZERO ? value * BIGINT_TWO : -value * BIGINT_TWO - BIGINT_ONE;
        return this.varintBigInt(zigzag);
    }

    public bytes(value: Buffer | Uint8Array): this {
        if (!(value instanceof Uint8Array)) {
            throw new ProtoError('bytes expects a Buffer or Uint8Array');
        }
        this.varint(value.length);
        this.chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
        return this;
    }

    public string(value: string): this {
        if (typeof value !== 'string') {
            throw new ProtoError('string expects a string');
        }
        return this.bytes(Buffer.from(value, 'utf8'));
    }

    public fixed32(value: number): this {
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
            throw new ProtoError(`fixed32 expects an unsigned 32-bit integer, got ${value}`);
        }
        const buffer = Buffer.alloc(4);
        buffer.writeUInt32LE(value, 0);
        this.chunks.push(buffer);
        return this;
    }

    public fixed64(value: bigint): this {
        if (typeof value !== 'bigint') {
            throw new ProtoError('fixed64 expects a bigint');
        }
        const buffer = Buffer.alloc(8);
        try {
            buffer.writeBigUInt64LE(value, 0);
        } catch (error) {
            throw new ProtoError(`fixed64 expects an unsigned 64-bit integer: ${error}`);
        }
        this.chunks.push(buffer);
        return this;
    }

    public float(value: number): this {
        if (typeof value !== 'number') {
            throw new ProtoError('float expects a number');
        }
        const buffer = Buffer.alloc(4);
        buffer.writeFloatLE(value, 0);
        this.chunks.push(buffer);
        return this;
    }

    public double(value: number): this {
        if (typeof value !== 'number') {
            throw new ProtoError('double expects a number');
        }
        const buffer = Buffer.alloc(8);
        buffer.writeDoubleLE(value, 0);
        this.chunks.push(buffer);
        return this;
    }

    public bool(value: boolean): this {
        if (typeof value !== 'boolean') {
            throw new ProtoError('bool expects a boolean');
        }
        return this.varint(value ? 1 : 0);
    }

    public message(value: Buffer | Uint8Array | ProtoWriter): this {
        if (value instanceof ProtoWriter) {
            return this.bytes(value.finish());
        }
        return this.bytes(value);
    }

    public finish(): Buffer {
        return Buffer.concat(this.chunks);
    }
}

function inferScalarType(field: ProtoField): ProtoScalarType {
    switch (field.wireType) {
        case WireType.Varint:
            return typeof field.value === 'boolean' ? 'bool' : 'varint';
        case WireType.Fixed64:
            if (typeof field.value === 'bigint') {
                return 'fixed64';
            }
            throw new ProtoError('wire type 1 requires an explicit type for non-bigint values (double or fixed64)');
        case WireType.LengthDelimited:
            return typeof field.value === 'string' ? 'string' : 'bytes';
        case WireType.Fixed32:
            return 'fixed32';
        default:
            throw new ProtoError(`unsupported wire type ${field.wireType}`);
    }
}

function requireNumber(value: ProtoValue, type: ProtoScalarType): number {
    if (typeof value !== 'number') {
        throw new ProtoError(`${type} expects a number`);
    }
    return value;
}

function requireBoolean(value: ProtoValue): boolean {
    if (typeof value !== 'boolean') {
        throw new ProtoError('bool expects a boolean');
    }
    return value;
}

function requireString(value: ProtoValue): string {
    if (typeof value !== 'string') {
        throw new ProtoError('string expects a string');
    }
    return value;
}

function requireBigInt(value: ProtoValue): bigint {
    if (typeof value === 'bigint') {
        return value;
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return BigInt(value);
    }
    throw new ProtoError('fixed64 expects a bigint');
}

function requireBytes(value: ProtoValue, type: ProtoScalarType): Buffer | Uint8Array {
    if (value instanceof Uint8Array) {
        return value;
    }
    throw new ProtoError(`${type} expects a Buffer or Uint8Array`);
}

function requireMessageValue(value: ProtoValue): Buffer | Uint8Array | ProtoWriter {
    if (value instanceof ProtoWriter || value instanceof Uint8Array) {
        return value;
    }
    throw new ProtoError('message expects a Buffer, Uint8Array or ProtoWriter');
}

/**
 * Encode a flat message from field descriptors. Each descriptor carries the
 * field number, wire type and value; the scalar encoding is inferred from the
 * value type unless `type` is given (needed for `sint`, `float` and `double`,
 * which share their wire type with another scalar).
 */
export function encodeMessage(fields: ProtoField[]): Buffer {
    const writer = new ProtoWriter();
    for (const field of fields) {
        if (!Number.isInteger(field.field) || field.field <= 0) {
            throw new ProtoError(`invalid field number ${field.field}`);
        }
        const type = field.type === undefined ? inferScalarType(field) : field.type;
        if (SCALAR_WIRE_TYPES[type] !== field.wireType) {
            throw new ProtoError(`type ${type} requires wire type ${SCALAR_WIRE_TYPES[type]}, got ${field.wireType}`);
        }
        writer.varint(field.field * 8 + field.wireType);
        switch (type) {
            case 'varint':
                writer.varint(requireNumber(field.value, type));
                break;
            case 'sint':
                writer.sint(requireNumber(field.value, type));
                break;
            case 'bool':
                writer.bool(requireBoolean(field.value));
                break;
            case 'fixed32':
                writer.fixed32(requireNumber(field.value, type));
                break;
            case 'fixed64':
                writer.fixed64(requireBigInt(field.value));
                break;
            case 'float':
                writer.float(requireNumber(field.value, type));
                break;
            case 'double':
                writer.double(requireNumber(field.value, type));
                break;
            case 'bytes':
                writer.bytes(requireBytes(field.value, type));
                break;
            case 'string':
                writer.string(requireString(field.value));
                break;
            case 'message':
                writer.message(requireMessageValue(field.value));
                break;
            default:
                throw new ProtoError(`unsupported scalar type ${type}`);
        }
    }
    return writer.finish();
}
