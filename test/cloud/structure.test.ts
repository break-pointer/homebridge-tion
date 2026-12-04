import {DeviceProfile} from '../../src/cloud/profiles';
import {ProtoError, ProtoWriter, WireType} from '../../src/cloud/protobuf';
import {
    AutoControlParams,
    CloudLocation,
    decodeAutoControlParams,
    decodeStructure,
    encodeAutoControlParams,
    StructureError,
} from '../../src/cloud/structure';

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

function wrappedString(field: number, value: string): Buffer {
    return bytesField(field, stringField(1, value));
}

function wrappedGuid(field: number, uuid: string): Buffer {
    return bytesField(field, bytesField(1, guidMessage(uuid)));
}

function wrappedInt(field: number, value: number | bigint): Buffer {
    return bytesField(field, int64Field(1, value));
}

function room(id: string, name: string, extra: Buffer[] = []): Buffer {
    return Buffer.concat([wrappedGuid(1, id), wrappedString(2, name), ...extra]);
}

function device(
    id: string,
    name: string,
    roomId: string | undefined,
    profileId: string | undefined,
    online: boolean,
    macs: Array<number | bigint>,
    extra: Buffer[] = []
): Buffer {
    const parts: Buffer[] = [wrappedString(1, id), wrappedString(2, name), varintField(15, online ? 1 : 0)];
    if (roomId !== undefined) {
        parts.push(wrappedGuid(10, roomId));
    }
    if (profileId !== undefined) {
        parts.push(wrappedGuid(11, profileId));
    }
    [16, 17, 18, 19].forEach((field, index) => {
        parts.push(wrappedInt(field, macs[index] === undefined ? 0 : macs[index]));
    });
    return Buffer.concat([...parts, ...extra]);
}

function location(sid: string, name: string, rooms: Buffer[], devices: Buffer[], extra: Buffer[] = []): Buffer {
    return Buffer.concat([
        wrappedString(2, sid),
        wrappedString(3, name),
        ...rooms.map(roomMessage => bytesField(9, roomMessage)),
        ...devices.map(deviceMessage => bytesField(10, deviceMessage)),
        ...extra,
    ]);
}

function structureResponse(locations: Buffer[], wstoken: string, extra: Buffer[] = []): Buffer {
    const success = Buffer.concat([...locations.map(item => bytesField(1, item)), stringField(2, wstoken), ...extra]);
    return bytesField(1, success);
}

const BREEZER_PROFILE = '01a0cd78-0d3e-78b5-a357-a0b7d1c7af0b';
const STATION_PROFILE = '01a08a28-c009-7883-9fc3-dffd5092d10d';
const CO2_PROFILE = '01a089dc-82b2-7054-9163-c59be1cce0f5';
const LIVING_ROOM = '0199aaaa-0000-7000-8000-000000000002';
const BEDROOM = '0199aaaa-0000-7000-8000-000000000003';
const STUDY = '0199aaaa-0000-7000-8000-000000000004';

const MAC_4S = BigInt('0x000003FB39B5A6EF');
const MAC_WIFI = BigInt('0x0000AABBCCDDEEFF');
const MAC_STATION = BigInt('0x00001E3375343651');

function profile(id: string, productId: string): DeviceProfile {
    return {id, productId, dps: []};
}

const PROFILES = new Map<string, DeviceProfile>([
    [BREEZER_PROFILE, profile(BREEZER_PROFILE, 'b4s_ble')],
    [STATION_PROFILE, profile(STATION_PROFILE, 'bs3xx_rf')],
    [CO2_PROFILE, profile(CO2_PROFILE, 'thco2_rf')],
]);

function fixtureBody(): Buffer {
    const home = location(
        'LOC0000001',
        'Дом',
        [room(LIVING_ROOM, 'Гостиная', [varintField(42, 1)]), room(BEDROOM, 'Спальня')],
        [
            device(
                'BRZ0000001',
                'Бризер',
                LIVING_ROOM,
                BREEZER_PROFILE,
                true,
                [MAC_4S, MAC_WIFI, MAC_4S, 0],
                [varintField(42, 2)]
            ),
            device('MAG0000001', 'MagicAir', BEDROOM, STATION_PROFILE, false, [MAC_STATION, 0, 0, 0]),
            // A device without a room is not part of any room of the returned structure.
            device('CO20000001', 'CO2+', undefined, CO2_PROFILE, true, [0, 0, 0, 0]),
        ],
        [varintField(42, 3)]
    );
    const cottage = location(
        'LOC0000002',
        'Дача',
        [room(STUDY, 'Кабинет')],
        [device('BRZ0000002', 'Дачный бризер', STUDY, BREEZER_PROFILE, true, [2, 0, 0, 0])]
    );
    return structureResponse([home, cottage], 'ws-token-1', [varintField(7, 9)]);
}

describe('decodeStructure', () => {
    test('decodes two locations with rooms, devices, MACs and the wstoken', () => {
        const expected: CloudLocation[] = [
            {
                sid: 'LOC0000001',
                name: 'Дом',
                wstoken: 'ws-token-1',
                rooms: [
                    {
                        id: LIVING_ROOM,
                        name: 'Гостиная',
                        devices: [
                            {
                                id: 'BRZ0000001',
                                productId: 'b4s_ble',
                                name: 'Бризер',
                                macs: ['03:fb:39:b5:a6:ef', 'aa:bb:cc:dd:ee:ff'],
                                profileId: BREEZER_PROFILE,
                                online: true,
                            },
                        ],
                    },
                    {
                        id: BEDROOM,
                        name: 'Спальня',
                        devices: [
                            {
                                id: 'MAG0000001',
                                productId: 'bs3xx_rf',
                                name: 'MagicAir',
                                macs: ['1e:33:75:34:36:51'],
                                profileId: STATION_PROFILE,
                                online: false,
                            },
                        ],
                    },
                ],
            },
            {
                sid: 'LOC0000002',
                name: 'Дача',
                wstoken: 'ws-token-1',
                rooms: [
                    {
                        id: STUDY,
                        name: 'Кабинет',
                        devices: [
                            {
                                id: 'BRZ0000002',
                                productId: 'b4s_ble',
                                name: 'Дачный бризер',
                                macs: ['00:00:00:00:00:02'],
                                profileId: BREEZER_PROFILE,
                                online: true,
                            },
                        ],
                    },
                ],
            },
        ];

        expect(decodeStructure(fixtureBody(), PROFILES)).toEqual(expected);
    });

    test('leaves the product id empty when the profile is unknown', () => {
        const body = structureResponse(
            [
                location(
                    'LOC0000001',
                    'Дом',
                    [room(LIVING_ROOM, 'Гостиная')],
                    [device('UNK0000001', 'Неизвестный', LIVING_ROOM, undefined, false, [0, 0, 0, 0])]
                ),
            ],
            'ws'
        );

        expect(decodeStructure(body, PROFILES)).toEqual([
            {
                sid: 'LOC0000001',
                name: 'Дом',
                wstoken: 'ws',
                rooms: [
                    {
                        id: LIVING_ROOM,
                        name: 'Гостиная',
                        devices: [
                            {
                                id: 'UNK0000001',
                                productId: '',
                                name: 'Неизвестный',
                                macs: [],
                                profileId: '',
                                online: false,
                            },
                        ],
                    },
                ],
            },
        ]);
    });

    test('an empty success response decodes to no locations', () => {
        expect(decodeStructure(structureResponse([], 'ws'), PROFILES)).toEqual([]);
    });

    test('a response error raises a typed error', () => {
        const body = bytesField(2, Buffer.concat([varintField(1, 3), stringField(2, 'denied')]));

        expect(() => decodeStructure(body, PROFILES)).toThrow(StructureError);
    });

    test('a truncated body throws a typed error', () => {
        expect(() => decodeStructure(Buffer.from([0x0a, 0x05, 0x01]), PROFILES)).toThrow(ProtoError);
    });
});

describe('auto control params', () => {
    const params: AutoControlParams = {
        roomId: LIVING_ROOM,
        enabled: true,
        speedMin: 2,
        speedMax: 5,
        co2Target: 800,
        algorithm: 1,
    };
    // Pinned from the reference `encode_set_auto_control`
    // (vaproloff/tion_home_assistant@2026.11.0, api/structure.py).
    const pinned = Buffer.from('0a140a1209aaaa99010000007011800000000000000210011802200528a0063001', 'hex');

    test('encodes the room auto control request byte for byte', () => {
        expect(encodeAutoControlParams(params)).toEqual(pinned);
    });

    test('decodes the pinned request back to the params', () => {
        expect(decodeAutoControlParams(pinned)).toEqual(params);
    });

    test('round-trips a disabled request', () => {
        const disabled: AutoControlParams = {...params, enabled: false, speedMin: 1, speedMax: 3, algorithm: 2};

        expect(decodeAutoControlParams(encodeAutoControlParams(disabled))).toEqual(disabled);
    });
});
