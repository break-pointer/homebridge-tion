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

function sint64Field(field: number, value: number): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Varint)
        .sint(value)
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

function wrappedSint64(field: number, value: number): Buffer {
    return bytesField(field, sint64Field(1, value));
}

function autoControlSettings(
    enabled: boolean,
    speedMin: number,
    speedMax: number,
    co2Target: number,
    algorithm: number
): Buffer {
    return Buffer.concat([
        varintField(1, enabled ? 1 : 0),
        varintField(2, speedMin),
        varintField(3, speedMax),
        varintField(4, co2Target),
        varintField(5, algorithm),
    ]);
}

function room(id: string, name: string, extra: Buffer[] = []): Buffer {
    return Buffer.concat([wrappedGuid(1, id), wrappedString(2, name), ...extra]);
}

// tslint:disable-next-line:interface-name
interface DeviceParts {
    roomId?: string;
    profileId?: string;
    online?: boolean;
    macs?: Array<number | bigint>;
    model?: number;
    submodel?: number;
    extra?: Buffer[];
}

function device(id: string, name: string, parts: DeviceParts = {}): Buffer {
    const output: Buffer[] = [wrappedString(1, id), wrappedString(2, name)];
    if (parts.model !== undefined) {
        output.push(wrappedSint64(3, parts.model));
    }
    if (parts.submodel !== undefined) {
        output.push(wrappedInt(4, parts.submodel));
    }
    output.push(varintField(15, parts.online === false ? 0 : 1));
    if (parts.roomId !== undefined) {
        output.push(wrappedGuid(10, parts.roomId));
    }
    if (parts.profileId !== undefined) {
        output.push(wrappedGuid(11, parts.profileId));
    }
    const macs = parts.macs === undefined ? [] : parts.macs;
    [16, 17, 18, 19].forEach((field, index) => {
        output.push(wrappedInt(field, macs[index] === undefined ? 0 : macs[index]));
    });
    return Buffer.concat([...output, ...(parts.extra === undefined ? [] : parts.extra)]);
}

function location(sid: string, name: string, rooms: Buffer[], devices: Buffer[], extra: Buffer[] = [], id?: string): Buffer {
    const parts: Buffer[] = [];
    if (id !== undefined) {
        parts.push(wrappedGuid(1, id));
    }
    parts.push(wrappedString(2, sid), wrappedString(3, name));
    parts.push(...rooms.map(roomMessage => bytesField(9, roomMessage)));
    parts.push(...devices.map(deviceMessage => bytesField(10, deviceMessage)));
    return Buffer.concat([...parts, ...extra]);
}

function structureResponse(locations: Buffer[], wstoken: string, extra: Buffer[] = []): Buffer {
    const success = Buffer.concat([...locations.map(item => bytesField(1, item)), stringField(2, wstoken), ...extra]);
    return bytesField(1, success);
}

const BREEZER_PROFILE = '01a0cd78-0d3e-78b5-a357-a0b7d1c7af0b';
const STATION_PROFILE = '01a08a28-c009-7883-9fc3-dffd5092d10d';
const CO2_PROFILE = '01a089dc-82b2-7054-9163-c59be1cce0f5';
const STALE_PROFILE = '0199bbbb-0000-7000-8000-000000000001';
const LIVING_ROOM = '0199aaaa-0000-7000-8000-000000000002';
const BEDROOM = '0199aaaa-0000-7000-8000-000000000003';
const STUDY = '0199aaaa-0000-7000-8000-000000000004';

const MAC_4S = BigInt('0x000003FB39B5A6EF');
const MAC_WIFI = BigInt('0x0000AABBCCDDEEFF');
const MAC_STATION = BigInt('0x00001E3375343651');

function profile(id: string, productId: string, model: number = 0, submodels: number[] = []): DeviceProfile {
    return {id, productId, dps: [], model, submodels};
}

const PROFILES = new Map<string, DeviceProfile>([
    [BREEZER_PROFILE, profile(BREEZER_PROFILE, 'b4s_ble', 32771)],
    [STATION_PROFILE, profile(STATION_PROFILE, 'bs3xx_rf', 16384, [32772])],
    [CO2_PROFILE, profile(CO2_PROFILE, 'thco2_rf', 32769)],
]);

function fixtureBody(): Buffer {
    const home = location(
        'LOC0000001',
        'Дом',
        [
            room(LIVING_ROOM, 'Гостиная', [bytesField(7, autoControlSettings(true, 1, 5, 800, 2)), varintField(42, 1)]),
            room(BEDROOM, 'Спальня'),
        ],
        [
            device('BRZ0000001', 'Бризер', {
                roomId: LIVING_ROOM,
                profileId: BREEZER_PROFILE,
                online: true,
                macs: [MAC_4S, MAC_WIFI, MAC_4S, 0],
                model: 32771,
                submodel: 0,
                extra: [varintField(42, 2)],
            }),
            device('MAG0000001', 'MagicAir', {
                roomId: BEDROOM,
                profileId: STATION_PROFILE,
                online: false,
                macs: [MAC_STATION, 0, 0, 0],
                model: 16384,
                submodel: 32772,
            }),
            // A station/CO2+ device without a room stays on the location.
            device('CO20000001', 'CO2+', {
                profileId: CO2_PROFILE,
                online: true,
                macs: [0, 0, 0, 0],
                model: 32769,
                submodel: 0,
            }),
        ],
        [varintField(42, 3)]
    );
    const cottage = location(
        'LOC0000002',
        'Дача',
        [room(STUDY, 'Кабинет')],
        [
            device('BRZ0000002', 'Дачный бризер', {
                roomId: STUDY,
                profileId: BREEZER_PROFILE,
                online: true,
                macs: [2, 0, 0, 0],
                model: 32771,
                submodel: 0,
            }),
        ]
    );
    return structureResponse([home, cottage], 'ws-token-1', [varintField(7, 9)]);
}

const BREEZER_DEVICE = {
    id: 'BRZ0000001',
    productId: 'b4s_ble',
    name: 'Бризер',
    macs: ['03:fb:39:b5:a6:ef', 'aa:bb:cc:dd:ee:ff'],
    profileId: BREEZER_PROFILE,
    online: true,
    model: 32771,
    submodel: 0,
};

describe('decodeStructure', () => {
    test('decodes two locations with rooms, devices, MACs and the wstoken', () => {
        const expected: CloudLocation[] = [
            {
                id: '',
                sid: 'LOC0000001',
                name: 'Дом',
                wstoken: 'ws-token-1',
                rooms: [
                    {
                        id: LIVING_ROOM,
                        name: 'Гостиная',
                        auto: {enabled: true, speedMin: 1, speedMax: 5, co2Target: 800, algorithm: 2},
                        devices: [BREEZER_DEVICE],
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
                                model: 16384,
                                submodel: 32772,
                            },
                        ],
                    },
                ],
                devices: [
                    BREEZER_DEVICE,
                    {
                        id: 'MAG0000001',
                        productId: 'bs3xx_rf',
                        name: 'MagicAir',
                        macs: ['1e:33:75:34:36:51'],
                        profileId: STATION_PROFILE,
                        online: false,
                        model: 16384,
                        submodel: 32772,
                    },
                    {
                        id: 'CO20000001',
                        productId: 'thco2_rf',
                        name: 'CO2+',
                        macs: [],
                        profileId: CO2_PROFILE,
                        online: true,
                        model: 32769,
                        submodel: 0,
                    },
                ],
            },
            {
                id: '',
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
                                model: 32771,
                                submodel: 0,
                            },
                        ],
                    },
                ],
                devices: [
                    {
                        id: 'BRZ0000002',
                        productId: 'b4s_ble',
                        name: 'Дачный бризер',
                        macs: ['00:00:00:00:00:02'],
                        profileId: BREEZER_PROFILE,
                        online: true,
                        model: 32771,
                        submodel: 0,
                    },
                ],
            },
        ];

        expect(decodeStructure(fixtureBody(), PROFILES)).toEqual(expected);
    });

    test('decodes the location id from its wrapped Guid', () => {
        const body = structureResponse(
            [location('LOC0000001', 'Дом', [], [], [], '01990000-0000-7000-8000-000000000001')],
            'ws'
        );

        const [home] = decodeStructure(body, PROFILES);

        expect(home.id).toBe('01990000-0000-7000-8000-000000000001');
    });

    test('decodes the room auto control settings distinct from command params', () => {
        const [home] = decodeStructure(fixtureBody(), PROFILES);

        expect(home.rooms[0].auto).toEqual({enabled: true, speedMin: 1, speedMax: 5, co2Target: 800, algorithm: 2});
        expect(home.rooms[1].auto).toBeUndefined();
    });

    test('leaves the product id empty when the profile is unknown', () => {
        const body = structureResponse(
            [
                location(
                    'LOC0000001',
                    'Дом',
                    [room(LIVING_ROOM, 'Гостиная')],
                    [
                        device('UNK0000001', 'Неизвестный', {
                            roomId: LIVING_ROOM,
                            online: false,
                            macs: [0, 0, 0, 0],
                            model: 999,
                        }),
                    ]
                ),
            ],
            'ws'
        );

        expect(decodeStructure(body, PROFILES)).toEqual([
            {
                id: '',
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
                                model: 999,
                            },
                        ],
                    },
                ],
                devices: [
                    {
                        id: 'UNK0000001',
                        productId: '',
                        name: 'Неизвестный',
                        macs: [],
                        profileId: '',
                        online: false,
                        model: 999,
                    },
                ],
            },
        ]);
    });

    test('falls back to model and submodel when the profile reference is stale', () => {
        const body = structureResponse(
            [
                location(
                    'LOC0000001',
                    'Дом',
                    [],
                    [
                        device('BRZ0000001', 'Бризер', {
                            profileId: STALE_PROFILE,
                            macs: [0, 0, 0, 0],
                            model: 32771,
                            submodel: 0,
                        }),
                        device('MAG0000001', 'MagicAir', {
                            profileId: STALE_PROFILE,
                            macs: [0, 0, 0, 0],
                            model: 16384,
                            submodel: 32772,
                        }),
                        device('MAG0000002', 'MagicAir другой', {
                            profileId: STALE_PROFILE,
                            macs: [0, 0, 0, 0],
                            model: 16384,
                            submodel: 99999,
                        }),
                    ]
                ),
            ],
            'ws'
        );

        const [home] = decodeStructure(body, PROFILES);

        expect(home.devices.map(item => item.profileId)).toEqual([STALE_PROFILE, STALE_PROFILE, STALE_PROFILE]);
        expect(home.devices.map(item => item.productId)).toEqual(['b4s_ble', 'bs3xx_rf', '']);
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
