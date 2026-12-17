import {ProtoError, ProtoReader, ProtoWriter, encodeMessage} from '../../src/cloud/protobuf';

function bytesOf(buffer: Buffer): number[] {
    return Array.from(buffer.values());
}

function fieldOf(tag: number): number {
    return Math.floor(tag / 8);
}

function wireTypeOf(tag: number): number {
    return tag % 8;
}

const VARINT_CASES: Array<[number, number[]]> = [
    [0, [0x00]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [300, [0xac, 0x02]],
    [0xffffffff, [0xff, 0xff, 0xff, 0xff, 0x0f]],
];

describe('varint', () => {
    test.each(VARINT_CASES)('round-trips %i through the pinned bytes', (value, expected) => {
        const writer = new ProtoWriter();
        writer.varint(value);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual(expected);

        const reader = new ProtoReader(encoded);
        expect(reader.varint()).toBe(value);
        expect(reader.atEnd()).toBe(true);
    });

    test('rejects a varint that is not terminated', () => {
        expect(() => new ProtoReader(Buffer.from([0x80])).varint()).toThrow(ProtoError);
    });

    test('rejects a varint longer than ten bytes', () => {
        const buffer = Buffer.alloc(11, 0x80);
        buffer[10] = 0x01;
        expect(() => new ProtoReader(buffer).varint()).toThrow(ProtoError);
    });

    test('rejects a varint outside the safe integer range', () => {
        const buffer = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]);
        expect(() => new ProtoReader(buffer).varint()).toThrow(ProtoError);
    });
});

const ZIGZAG_CASES: Array<[number, number[]]> = [
    [-1, [0x01]],
    [1, [0x02]],
    [-2, [0x03]],
    [2147483647, [0xfe, 0xff, 0xff, 0xff, 0x0f]],
    [-2147483648, [0xff, 0xff, 0xff, 0xff, 0x0f]],
];

describe('zigzag sint', () => {
    test.each(ZIGZAG_CASES)('round-trips %i through the pinned bytes', (value, expected) => {
        const writer = new ProtoWriter();
        writer.sint(value);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual(expected);

        const reader = new ProtoReader(encoded);
        expect(reader.sint()).toBe(value);
        expect(reader.atEnd()).toBe(true);
    });
});

describe('64-bit varints', () => {
    const MAX_INT64 = BigInt('9223372036854775807');
    const MIN_INT64 = BigInt('-9223372036854775808');
    const MAX_UINT64 = BigInt('18446744073709551615');

    function encodeVarint(value: bigint): Buffer {
        const writer = new ProtoWriter();
        writer.varintBigInt(value);
        return writer.finish();
    }

    function encodeSint(value: bigint): Buffer {
        const writer = new ProtoWriter();
        writer.sintBigInt(value);
        return writer.finish();
    }

    test('varintBigInt round-trips 2^63-1 through pinned bytes', () => {
        const encoded = encodeVarint(MAX_INT64);
        expect(bytesOf(encoded)).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]);
        expect(new ProtoReader(encoded).varintBigInt()).toBe(MAX_INT64);
    });

    test('varintBigInt round-trips uint64 max through pinned bytes', () => {
        const encoded = encodeVarint(MAX_UINT64);
        expect(bytesOf(encoded)).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
        expect(new ProtoReader(encoded).varintBigInt()).toBe(MAX_UINT64);
    });

    test('negative int64 is a ten-byte sign-extended varint', () => {
        const encoded = encodeVarint(BigInt(-1));
        expect(bytesOf(encoded)).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
        expect(new ProtoReader(encoded).varintBigInt()).toBe(MAX_UINT64);
        expect(new ProtoReader(encoded).int64()).toBe(BigInt(-1));
    });

    test('int64 views the uint64 high bit as negative', () => {
        const encoded = encodeVarint(MIN_INT64);
        expect(bytesOf(encoded)).toEqual([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
        expect(new ProtoReader(encoded).int64()).toBe(MIN_INT64);
    });

    test('sintBigInt round-trips 64-bit values through pinned bytes', () => {
        expect(bytesOf(encodeSint(BigInt(-1)))).toEqual([0x01]);
        expect(bytesOf(encodeSint(BigInt(1)))).toEqual([0x02]);
        const encoded = encodeSint(MAX_INT64);
        expect(bytesOf(encoded)).toEqual([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
        expect(new ProtoReader(encoded).sintBigInt()).toBe(MAX_INT64);
    });

    test('rejects values outside the 64-bit ranges', () => {
        expect(() => encodeVarint(BigInt('18446744073709551616'))).toThrow(ProtoError);
        expect(() => encodeVarint(BigInt('-9223372036854775809'))).toThrow(ProtoError);
        expect(() => encodeSint(BigInt('9223372036854775808'))).toThrow(ProtoError);
        const overflow = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
        expect(() => new ProtoReader(overflow).varintBigInt()).toThrow(ProtoError);
    });
});

describe('fixed-width values', () => {
    test('fixed32 writes little-endian and reads back', () => {
        const writer = new ProtoWriter();
        writer.fixed32(0x78563412);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([0x12, 0x34, 0x56, 0x78]);
        expect(new ProtoReader(encoded).fixed32()).toBe(0x78563412);
    });

    test('fixed32 rejects a truncated buffer', () => {
        expect(() => new ProtoReader(Buffer.from([1, 2, 3])).fixed32()).toThrow(ProtoError);
    });

    test('fixed64 writes little-endian and reads a bigint', () => {
        const value = BigInt('0x0102030405060708');
        const writer = new ProtoWriter();
        writer.fixed64(value);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01]);
        expect(new ProtoReader(encoded).fixed64()).toBe(value);
    });

    test('fixed64 rejects a truncated buffer', () => {
        expect(() => new ProtoReader(Buffer.alloc(7)).fixed64()).toThrow(ProtoError);
    });

    test('float is IEEE-754 little-endian', () => {
        const writer = new ProtoWriter();
        writer.float(1.5);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([0x00, 0x00, 0xc0, 0x3f]);
        expect(new ProtoReader(encoded).float()).toBeCloseTo(1.5);
    });

    test('double is IEEE-754 little-endian', () => {
        const writer = new ProtoWriter();
        writer.double(1.5);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x3f]);
        expect(new ProtoReader(encoded).double()).toBeCloseTo(1.5);
    });
});

describe('booleans', () => {
    test('are encoded as 0/1 varints', () => {
        const writer = new ProtoWriter();
        writer.bool(true);
        writer.bool(false);
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([0x01, 0x00]);

        const reader = new ProtoReader(encoded);
        expect(reader.bool()).toBe(true);
        expect(reader.bool()).toBe(false);
        expect(reader.atEnd()).toBe(true);
    });
});

describe('length-delimited values', () => {
    test('bytes are prefixed with their length', () => {
        const writer = new ProtoWriter();
        writer.bytes(Buffer.from([1, 2, 3]));
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([0x03, 0x01, 0x02, 0x03]);
        expect(new ProtoReader(encoded).bytes()).toEqual(Buffer.from([1, 2, 3]));
    });

    test('strings are UTF-8 with a byte length prefix', () => {
        const writer = new ProtoWriter();
        writer.string('Привет');
        const encoded = writer.finish();
        expect(bytesOf(encoded)).toEqual([
            0x0c, 0xd0, 0x9f, 0xd1, 0x80, 0xd0, 0xb8, 0xd0, 0xb2, 0xd0, 0xb5, 0xd1, 0x82,
        ]);
        expect(new ProtoReader(encoded).string()).toBe('Привет');
    });

    test('bytes reject a length longer than the remaining input', () => {
        expect(() => new ProtoReader(Buffer.from([0x03, 0x01])).bytes()).toThrow(ProtoError);
    });
});

describe('nested messages', () => {
    test('a message reader is bounded by its length prefix', () => {
        const innerBytes = encodeMessage([{field: 1, wireType: 2, value: 'hi'}]);
        const encoded = encodeMessage([
            {field: 1, wireType: 2, value: innerBytes},
            {field: 2, wireType: 0, value: 7},
        ]);
        expect(bytesOf(encoded)).toEqual([0x0a, 0x04, 0x0a, 0x02, 0x68, 0x69, 0x10, 0x07]);

        const outer = new ProtoReader(encoded);
        const tag = outer.varint();
        expect(fieldOf(tag)).toBe(1);
        expect(wireTypeOf(tag)).toBe(2);
        const inner = outer.message();
        expect(inner.varint()).toBe(0x0a);
        expect(inner.string()).toBe('hi');
        expect(inner.atEnd()).toBe(true);

        const next = outer.varint();
        expect(fieldOf(next)).toBe(2);
        expect(outer.varint()).toBe(7);
        expect(outer.atEnd()).toBe(true);
    });

    test('a message length beyond the parent buffer throws', () => {
        expect(() => new ProtoReader(Buffer.from([0x03, 0x0a])).message()).toThrow(ProtoError);
    });
});

describe('encodeMessage', () => {
    test('encodes a varint field with its tag', () => {
        const encoded = encodeMessage([{field: 1, wireType: 0, value: 150}]);
        expect(bytesOf(encoded)).toEqual([0x08, 0x96, 0x01]);
        const reader = new ProtoReader(encoded);
        expect(reader.varint()).toBe(0x08);
        expect(reader.varint()).toBe(150);
    });

    test('encodes explicit sint values', () => {
        const encoded = encodeMessage([{field: 2, wireType: 0, value: -1, type: 'sint'}]);
        expect(bytesOf(encoded)).toEqual([0x10, 0x01]);
    });

    test('encodes explicit float and double values', () => {
        const encoded = encodeMessage([
            {field: 5, wireType: 5, value: 1.5, type: 'float'},
            {field: 6, wireType: 1, value: 1.5, type: 'double'},
        ]);
        expect(bytesOf(encoded)).toEqual([
            0x2d, 0x00, 0x00, 0xc0, 0x3f, 0x31, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x3f,
        ]);
    });

    test('encodes booleans and bigint fixed64 values', () => {
        const encoded = encodeMessage([
            {field: 1, wireType: 0, value: true},
            {field: 2, wireType: 1, value: BigInt('0x0102030405060708')},
        ]);
        expect(bytesOf(encoded)).toEqual([0x08, 0x01, 0x11, 0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01]);
    });

    test('encodes a nested message supplied as encoded bytes', () => {
        const inner = encodeMessage([{field: 1, wireType: 2, value: 'hi'}]);
        const outer = encodeMessage([{field: 2, wireType: 2, value: inner}]);
        expect(bytesOf(outer)).toEqual([0x12, 0x04, 0x0a, 0x02, 0x68, 0x69]);
    });

    test('requires an explicit type for numbers on wire type 1', () => {
        expect(() => encodeMessage([{field: 1, wireType: 1, value: 1.5}])).toThrow(ProtoError);
        const explicitDouble = encodeMessage([{field: 1, wireType: 1, value: 1.5, type: 'double'}]);
        expect(bytesOf(explicitDouble)).toEqual([0x09, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x3f]);
        const explicitFixed = encodeMessage([{field: 1, wireType: 1, value: 42, type: 'fixed64'}]);
        expect(bytesOf(explicitFixed)).toEqual([0x09, 0x2a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    });

    test('rejects a scalar whose type does not match its wire type', () => {
        expect(() => encodeMessage([{field: 1, wireType: 5, value: 'nope'}])).toThrow(ProtoError);
        expect(() => encodeMessage([{field: 1, wireType: 0, value: 1, type: 'float'}])).toThrow(ProtoError);
    });
});

describe('packed repeated fields', () => {
    test('decode a packed varint payload', () => {
        const payload = Buffer.from([0x03, 0x8e, 0x02, 0x9e, 0xa7, 0x05]);
        const encoded = encodeMessage([{field: 4, wireType: 2, value: payload}]);
        expect(bytesOf(encoded)).toEqual([0x22, 0x06, 0x03, 0x8e, 0x02, 0x9e, 0xa7, 0x05]);

        const outer = new ProtoReader(encoded);
        const tag = outer.varint();
        expect(fieldOf(tag)).toBe(4);
        expect(wireTypeOf(tag)).toBe(2);
        const packed = new ProtoReader(outer.bytes());
        const values: number[] = [];
        while (!packed.atEnd()) {
            values.push(packed.varint());
        }
        expect(values).toEqual([3, 270, 86942]);
    });
});

describe('map entries', () => {
    test('encode and decode a string-to-varint entry', () => {
        const entry = encodeMessage([
            {field: 1, wireType: 2, value: 'a'},
            {field: 2, wireType: 0, value: 7},
        ]);
        expect(bytesOf(entry)).toEqual([0x0a, 0x01, 0x61, 0x10, 0x07]);

        const outer = encodeMessage([{field: 3, wireType: 2, value: entry}]);
        const reader = new ProtoReader(outer);
        expect(fieldOf(reader.varint())).toBe(3);
        const mapEntry = reader.message();
        expect(fieldOf(mapEntry.varint())).toBe(1);
        expect(mapEntry.string()).toBe('a');
        expect(fieldOf(mapEntry.varint())).toBe(2);
        expect(mapEntry.varint()).toBe(7);
        expect(mapEntry.atEnd()).toBe(true);
    });
});

describe('unknown fields', () => {
    test('can be skipped for every supported wire type', () => {
        const buffer = Buffer.concat([
            Buffer.from([0x08, 0x2a]), // field 1, varint
            Buffer.from([0x15, 0x01, 0x02, 0x03, 0x04]), // field 2, fixed32
            Buffer.from([0x19, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]), // field 3, fixed64
            Buffer.from([0x22, 0x03, 0x61, 0x62, 0x63]), // field 4, length-delimited
        ]);
        const reader = new ProtoReader(buffer);

        expect(reader.varint()).toBe(0x08);
        expect(reader.varint()).toBe(42);

        let tag = reader.varint();
        reader.skipField(wireTypeOf(tag));
        tag = reader.varint();
        reader.skipField(wireTypeOf(tag));
        tag = reader.varint();
        reader.skipField(wireTypeOf(tag));

        expect(reader.atEnd()).toBe(true);
    });

    test('skips an unknown negative int64 varint field', () => {
        const buffer = Buffer.concat([
            Buffer.from([0x08]), // field 1, varint
            Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), // -1 int64
            Buffer.from([0x10, 0x2a]), // field 2, varint
        ]);
        const reader = new ProtoReader(buffer);

        expect(reader.varint()).toBe(0x08);
        reader.skipField(0);
        expect(reader.varint()).toBe(0x10);
        expect(reader.varint()).toBe(42);
        expect(reader.atEnd()).toBe(true);
    });

    test('skipping a truncated field throws', () => {
        expect(() => new ProtoReader(Buffer.from([0x05])).skipField(2)).toThrow(ProtoError);
        expect(() => new ProtoReader(Buffer.from([1, 2, 3, 4])).skipField(1)).toThrow(ProtoError);
        expect(() => new ProtoReader(Buffer.from([1, 2])).skipField(5)).toThrow(ProtoError);
    });

    test('an unsupported wire type throws', () => {
        expect(() => new ProtoReader(Buffer.from([0x00])).skipField(3)).toThrow(ProtoError);
    });
});

describe('reader position', () => {
    test('reports available bytes and end of input', () => {
        const reader = new ProtoReader(Buffer.from([1, 2, 3]));
        expect(reader.available()).toBe(3);
        expect(reader.atEnd()).toBe(false);
        reader.varint();
        expect(reader.available()).toBe(2);
        reader.varint();
        reader.varint();
        expect(reader.available()).toBe(0);
        expect(reader.atEnd()).toBe(true);
    });

    test('ProtoError is an Error with a stable name', () => {
        const error = new ProtoError('bad input');
        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe('ProtoError');
    });
});
