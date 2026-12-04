import {decodeDeviceProfiles, DPAccess, DPType} from '../../src/cloud/profiles';
import {ProtoError, ProtoWriter, WireType} from '../../src/cloud/protobuf';

function varintField(field: number, value: number): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Varint)
        .varint(value)
        .finish();
}

function int64Field(field: number, value: number | bigint): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Varint)
        .varintBigInt(BigInt(value))
        .finish();
}

function fixed64Field(field: number, value: bigint): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Fixed64)
        .fixed64(value)
        .finish();
}

function floatField(field: number, value: number): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Fixed32)
        .float(value)
        .finish();
}

function bytesField(field: number, value: Buffer): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.LengthDelimited)
        .bytes(value)
        .finish();
}

function stringField(field: number, value: string): Buffer {
    return bytesField(field, Buffer.from(value, 'utf8'));
}

/**
 * Encode a UUID the way the .NET `bcl.Guid` message does: canonical UUID
 * bytes rearranged to `bytes_le`, then split into two little-endian fixed64
 * fields (`lo`, `hi`).
 */
function guidMessage(uuid: string): Buffer {
    const canonical = Buffer.from(uuid.replace(/-/g, ''), 'hex');
    const bytesLe = Buffer.alloc(16);
    bytesLe.writeUInt32LE(canonical.readUInt32BE(0), 0);
    bytesLe.writeUInt16LE(canonical.readUInt16BE(4), 4);
    bytesLe.writeUInt16LE(canonical.readUInt16BE(6), 6);
    canonical.copy(bytesLe, 8, 8, 16);
    return Buffer.concat([fixed64Field(1, bytesLe.readBigUInt64LE(0)), fixed64Field(2, bytesLe.readBigUInt64LE(8))]);
}

function profileEntry(uuid: string, source: Buffer): Buffer {
    const wrapper = bytesField(1, guidMessage(uuid));
    return Buffer.concat([bytesField(1, wrapper), bytesField(2, source)]);
}

function profileSource(productId: string, dps: Buffer[], extra: Buffer[] = []): Buffer {
    return Buffer.concat([stringField(1, productId), ...dps.map(dp => bytesField(13, dp)), ...extra]);
}

function intRange(min: number, max: number, step: number, scale: number, unit: string): Buffer {
    return Buffer.concat([
        int64Field(1, min),
        int64Field(2, max),
        int64Field(3, step),
        int64Field(4, scale),
        stringField(5, unit),
    ]);
}

function floatRange(min: number, max: number, step: number, scale: number, unit: string): Buffer {
    return Buffer.concat([
        floatField(1, min),
        floatField(2, max),
        floatField(3, step),
        varintField(4, scale),
        stringField(5, unit),
    ]);
}

function dp(id: number, code: string, type: number, access: number, propsField: number, props: Buffer): Buffer {
    return Buffer.concat([
        varintField(1, id),
        stringField(2, code),
        varintField(4, type),
        varintField(5, access),
        bytesField(propsField, props),
    ]);
}

const BREEZER_ID = '01a0cd78-0d3e-78b5-a357-a0b7d1c7af0b';
const STATION_ID = '01a08a28-c009-7883-9fc3-dffd5092d10d';

function fixtureBody(): Buffer {
    const breezer = profileSource(
        'b4s_ble',
        [
            dp(130, 'target_temperature', DPType.Value, DPAccess.ReadWrite, 8, intRange(-1000, 1000, 1, 1, '°C')),
            dp(100, 'temp_outdoor', DPType.Value, DPAccess.ReadOnly, 13, floatRange(-5.5, 60.5, 0.5, 1, '°C')),
            dp(70, 'on_off', DPType.Bool, DPAccess.ReadWrite, 8, intRange(0, 1, 1, 0, '')),
        ],
        [
            varintField(42, 7), // unknown field in the profile source
            varintField(7, 32771), // model
            bytesField(8, new ProtoWriter().varint(0).varint(1024).finish()), // packed submodels
        ]
    );
    const station = profileSource('bs3xx_rf', [
        dp(1, 'co2', DPType.Value, DPAccess.ReadOnly, 8, intRange(0, 10000, 1, 0, 'ppm')),
        dp(2, 'humidity', DPType.Value, DPAccess.ReadOnly, 8, intRange(0, 100, 1, 0, '%')),
    ]);
    const stationDpWithUnknownField = Buffer.concat([
        varintField(1, 3),
        stringField(2, 'temperature'),
        varintField(4, DPType.Value),
        varintField(5, DPAccess.ReadOnly),
        bytesField(8, intRange(0, 500, 1, 1, '°C')),
        varintField(99, 123), // unknown field inside a datapoint
    ]);

    return Buffer.concat([
        bytesField(1, profileEntry(BREEZER_ID, breezer)),
        bytesField(1, profileEntry(STATION_ID, station)),
        varintField(50, 999), // unknown top-level field
        bytesField(
            1,
            profileEntry('00000000-0000-0000-0000-000000000003', profileSource('extra', [stationDpWithUnknownField]))
        ),
    ]);
}

describe('decodeDeviceProfiles', () => {
    test('decodes profile ids, product ids and datapoint specs', () => {
        const profiles = decodeDeviceProfiles(fixtureBody());

        expect(profiles.map(profile => profile.id)).toEqual([
            BREEZER_ID,
            STATION_ID,
            '00000000-0000-0000-0000-000000000003',
        ]);
        expect(profiles.map(profile => profile.productId)).toEqual(['b4s_ble', 'bs3xx_rf', 'extra']);
        expect(profiles[0].model).toBe(32771);
        expect(profiles[0].submodels).toEqual([0, 1024]);
        expect(profiles[1].model).toBe(0);
        expect(profiles[1].submodels).toEqual([]);

        const breezer = profiles[0];
        expect(breezer.dps).toEqual([
            {
                id: 130,
                code: 'target_temperature',
                type: DPType.Value,
                access: DPAccess.ReadWrite,
                min: -1000,
                max: 1000,
                step: 1,
                scale: 1,
                unit: '°C',
            },
            {
                id: 100,
                code: 'temp_outdoor',
                type: DPType.Value,
                access: DPAccess.ReadOnly,
                min: -5.5,
                max: 60.5,
                step: 0.5,
                scale: 1,
                unit: '°C',
            },
            {
                id: 70,
                code: 'on_off',
                type: DPType.Bool,
                access: DPAccess.ReadWrite,
                min: 0,
                max: 1,
                step: 1,
                scale: 0,
                unit: '',
            },
        ]);

        const station = profiles[1];
        expect(station.dps).toEqual([
            {
                id: 1,
                code: 'co2',
                type: DPType.Value,
                access: DPAccess.ReadOnly,
                min: 0,
                max: 10000,
                step: 1,
                scale: 0,
                unit: 'ppm',
            },
            {
                id: 2,
                code: 'humidity',
                type: DPType.Value,
                access: DPAccess.ReadOnly,
                min: 0,
                max: 100,
                step: 1,
                scale: 0,
                unit: '%',
            },
        ]);
    });

    test('skips unknown fields at every level', () => {
        const profiles = decodeDeviceProfiles(fixtureBody());

        expect(profiles).toHaveLength(3);
        expect(profiles[2].dps).toEqual([
            {
                id: 3,
                code: 'temperature',
                type: DPType.Value,
                access: DPAccess.ReadOnly,
                min: 0,
                max: 500,
                step: 1,
                scale: 1,
                unit: '°C',
            },
        ]);
    });

    test('skips datapoints with a type or access it does not know', () => {
        const source = profileSource('future_rf', [
            dp(10, 'future', 99, DPAccess.ReadOnly, 8, intRange(0, 1, 1, 0, '')),
            dp(11, 'secret', DPType.Value, 99, 8, intRange(0, 1, 1, 0, '')),
            dp(12, 'on_off', DPType.Bool, DPAccess.ReadWrite, 8, intRange(0, 1, 1, 0, '')),
        ]);

        const profiles = decodeDeviceProfiles(bytesField(1, profileEntry(BREEZER_ID, source)));

        expect(profiles[0].dps.map(spec => spec.code)).toEqual(['on_off']);
    });

    test('an empty response decodes to no profiles', () => {
        expect(decodeDeviceProfiles(Buffer.alloc(0))).toEqual([]);
    });

    test('a truncated body throws a typed error', () => {
        expect(() => decodeDeviceProfiles(Buffer.from([0x0a, 0x05, 0x01]))).toThrow(ProtoError);
    });
});
