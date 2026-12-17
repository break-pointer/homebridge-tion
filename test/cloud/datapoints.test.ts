import {
    commandId,
    decodeDatapointValue,
    DpUpdate,
    encodeDatapointValue,
    subjectHelpers,
} from '../../src/cloud/datapoints';
import {DPAccess, DPSpec, DPType} from '../../src/cloud/profiles';

function spec(id: number, code: string, type: DPType, props: Partial<DPSpec> = {}): DPSpec {
    return {id, code, type, access: DPAccess.ReadWrite, ...props};
}

function hex(buffer: Buffer): string {
    return buffer.toString('hex');
}

describe('encodeDatapointValue', () => {
    it('encodes a bool as DPValue field 1, then the id and valid', () => {
        const onOff = spec(70, 'on_off', DPType.Bool);
        expect(hex(encodeDatapointValue(onOff, true))).toBe('080140465001');
        expect(hex(encodeDatapointValue(onOff, false))).toBe('080040465001');
    });

    it('encodes a scaled value, rounding to the profile scale', () => {
        const target = spec(130, 'target_temperature', DPType.Value, {min: -1000, max: 1000, scale: 1});
        expect(hex(encodeDatapointValue(target, 20.5))).toBe('10cd014082015001');
        expect(hex(encodeDatapointValue(target, 15))).toBe('1096014082015001');
    });

    it('encodes an unsigned speed level', () => {
        const speed = spec(140, 'fan_speed_level', DPType.Value, {min: 0, max: 10, scale: 0});
        expect(hex(encodeDatapointValue(speed, 3))).toBe('1003408c015001');
    });

    it('encodes a negative int64 as a ten-byte two-complement varint, as the reference encode_int64 does', () => {
        const rssi = spec(17, 'rssi_1', DPType.Value, {min: -150, max: 150, scale: 0});
        // The reference encodes a plain two's-complement int64, not zigzag, so -70 is sign-extended to ten bytes.
        expect(hex(encodeDatapointValue(rssi, -70))).toBe('10baffffffffffffffff0140115001');
    });

    it('encodes an enum', () => {
        const heater = spec(84, 'heater_on_off', DPType.Enum, {min: 0, max: 10, scale: 0});
        expect(hex(encodeDatapointValue(heater, 2))).toBe('180240545001');
    });

    it('encodes flags', () => {
        const flags = spec(10, 'state_flags', DPType.Flags);
        expect(hex(encodeDatapointValue(flags, 0x13))).toBe('3013400a5001');
    });

    it('encodes a string', () => {
        const version = spec(20, 'fw_version', DPType.String);
        expect(hex(encodeDatapointValue(version, '1.2'))).toBe('2203312e3240145001');
    });

    it('encodes raw bytes', () => {
        const mac = spec(30, 'primary_mac', DPType.Raw);
        expect(hex(encodeDatapointValue(mac, Buffer.from([0x03, 0xfb])))).toBe('2a0203fb401e5001');
    });

    it('encodes a float', () => {
        const pressure = spec(7, 'pressure', DPType.Float);
        expect(hex(encodeDatapointValue(pressure, 21.5))).toBe('3d0000ac4140075001');
    });

    it('rejects a value outside the profile range before encoding', () => {
        const speed = spec(140, 'fan_speed_level', DPType.Value, {min: 0, max: 10, scale: 0});
        expect(() => encodeDatapointValue(speed, 11)).toThrow('out of range');
        expect(() => encodeDatapointValue(speed, -1)).toThrow('out of range');
    });

    it('rejects an enum outside an explicit profile range', () => {
        const flap = spec(195, 'flap_mode', DPType.Enum, {min: 0, max: 2, scale: 0});
        expect(() => encodeDatapointValue(flap, 3)).toThrow('out of range');
    });

    it('requires bytes for a raw datapoint', () => {
        const mac = spec(30, 'primary_mac', DPType.Raw);
        expect(() => encodeDatapointValue(mac, 2)).toThrow('raw');
    });
});

describe('decodeDatapointValue', () => {
    it('decodes every kind back to its natural value', () => {
        const onOff = spec(70, 'on_off', DPType.Bool);
        expect(decodeDatapointValue(onOff, Buffer.from('080140465001', 'hex'))).toBe(true);

        const target = spec(130, 'target_temperature', DPType.Value, {min: -1000, max: 1000, scale: 1});
        expect(decodeDatapointValue(target, Buffer.from('10cd014082015001', 'hex'))).toBe(20.5);

        const rssi = spec(17, 'rssi_1', DPType.Value, {min: -150, max: 150, scale: 0});
        expect(decodeDatapointValue(rssi, Buffer.from('10baffffffffffffffff0140115001', 'hex'))).toBe(-70);

        const flags = spec(10, 'state_flags', DPType.Flags);
        expect(decodeDatapointValue(flags, Buffer.from('3013400a5001', 'hex'))).toBe(0x13);

        const version = spec(20, 'fw_version', DPType.String);
        expect(decodeDatapointValue(version, Buffer.from('2203312e3240145001', 'hex'))).toBe('1.2');

        const mac = spec(30, 'primary_mac', DPType.Raw);
        expect(decodeDatapointValue(mac, Buffer.from('2a0203fb401e5001', 'hex'))).toEqual(Buffer.from([0x03, 0xfb]));

        const pressure = spec(7, 'pressure', DPType.Float);
        expect(decodeDatapointValue(pressure, Buffer.from('3d0000ac4140075001', 'hex'))).toBe(21.5);
    });

    it('ignores the gateway counter and returns undefined without a value member', () => {
        const target = spec(130, 'target_temperature', DPType.Value, {min: -1000, max: 1000, scale: 1});
        const withCounter = Buffer.from('109601408201500148b8c2882e', 'hex');
        expect(decodeDatapointValue(target, withCounter)).toBe(15);
        expect(decodeDatapointValue(target, Buffer.from('4082015001', 'hex'))).toBeUndefined();
    });
});

describe('commandId', () => {
    it('returns a non-zero uint32 and varies', () => {
        const ids = new Set<number>();
        for (let index = 0; index < 50; index++) {
            const id = commandId();
            expect(id).toBeGreaterThan(0);
            expect(id).toBeLessThan(2 ** 32);
            ids.add(id);
        }
        expect(ids.size).toBeGreaterThan(1);
    });
});

describe('subjectHelpers', () => {
    it('addresses device state and update requests under hw.rx', () => {
        expect(subjectHelpers.deviceState('LOC1', 'DEV1')).toBe('hw.rx.LOC1.dps.DEV1');
        expect(subjectHelpers.deviceUpdate('LOC1', 'DEV1')).toBe('hw.rx.LOC1.dpu.DEV1');
    });

    it('subscribes to device reports and location events', () => {
        expect(subjectHelpers.deviceReports('LOC1')).toBe('hw.tx.LOC1.>');
        expect(subjectHelpers.locationEvents('LOC1')).toBe('app.location.LOC1.*');
    });
});

describe('DpUpdate', () => {
    it('pairs the datapoint id with the encoded value', () => {
        const update: DpUpdate = {
            dpId: 140,
            bytes: encodeDatapointValue(
                spec(140, 'fan_speed_level', DPType.Value, {min: 0, max: 10, scale: 0}),
                3
            ),
        };
        expect(update.dpId).toBe(140);
        expect(hex(update.bytes)).toBe('1003408c015001');
    });
});
