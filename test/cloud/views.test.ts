import {
    BackendDevice,
    BreezerState,
    Co2PlusState,
    StationState,
} from '../../src/backend';
import {DpUpdate} from '../../src/cloud/datapoints';
import {DPAccess, DPSpec, DPType} from '../../src/cloud/profiles';
import {CloudDevice} from '../../src/cloud/structure';
import {breezerCommand, DeviceData, stationCommand, toBackendDevice} from '../../src/cloud/views';

const RW = DPAccess.ReadWrite;
const RO = DPAccess.ReadOnly;

function spec(
    id: number,
    code: string,
    type: DPType,
    access: DPAccess,
    props: Partial<DPSpec> = {}
): DPSpec {
    return {id, code, type, access, ...props};
}

const ON_OFF = spec(70, 'on_off', DPType.Bool, RW);
const CLIMATIC = spec(11, 'climatic_flags', DPType.Flags, RO);
const TEMP_OUTDOOR = spec(100, 'temp_outdoor', DPType.Value, RO, {min: -500, max: 500, scale: 1});
const TEMP_INDOOR = spec(101, 'temp_indoor', DPType.Value, RO, {min: -500, max: 500, scale: 1});
const TARGET = spec(130, 'target_temperature', DPType.Value, RW, {min: -1000, max: 1000, scale: 1});
const SPEED = spec(140, 'fan_speed_level', DPType.Value, RW, {min: 0, max: 10, scale: 0});
const SPEED_MAX = spec(150, 'fan_speed_maxavail', DPType.Value, RO, {min: 0, max: 10, scale: 0});
const FILTER = spec(171, 'filter_hours', DPType.Value, RW, {min: 0, max: 4294967295, scale: 0});
const FLAP = spec(195, 'flap_mode', DPType.Value, RW, {min: 0, max: 2, scale: 0});
const BACKLIGHT = spec(76, 'brightness_onoff', DPType.Value, RW, {min: 0, max: 1, scale: 0});
const BEEPER = spec(78, 'beeper_on_off', DPType.Value, RW, {min: 0, max: 1, scale: 0});
const HEATER_BOOL = spec(72, 'heater_on_off', DPType.Bool, RW);
const HEATER_4S = spec(84, 'heater_on_off', DPType.Value, RW, {min: 0, max: 10, scale: 0});
const CO2 = spec(113, 'co2ppm', DPType.Value, RO, {min: 0, max: 65535, scale: 0});
const STATION_TEMP = spec(100, 'temperature_external', DPType.Value, RO, {min: -1270, max: 1270, scale: 1});
const HUMIDITY = spec(110, 'humidityexternal', DPType.Value, RO, {min: 0, max: 1000, scale: 1});

const B4S_DPS = [
    ON_OFF,
    BACKLIGHT,
    BEEPER,
    HEATER_4S,
    TEMP_OUTDOOR,
    TEMP_INDOOR,
    TARGET,
    SPEED,
    SPEED_MAX,
    FILTER,
    CLIMATIC,
    FLAP,
];
const BR3S_DPS = [ON_OFF, HEATER_BOOL, TEMP_OUTDOOR, TEMP_INDOOR, TARGET, SPEED, SPEED_MAX, FILTER, CLIMATIC, FLAP];
const O2_DPS = [ON_OFF, HEATER_BOOL, TEMP_OUTDOOR, TEMP_INDOOR, TARGET, SPEED, FILTER, FLAP];
const STATION_DPS = [CO2, STATION_TEMP, HUMIDITY, BACKLIGHT];
const CO2PLUS_DPS = [CO2, STATION_TEMP, HUMIDITY, BACKLIGHT];

function profile(productId: string, dps: DPSpec[]): {id: string; productId: string; dps: DPSpec[]} {
    return {id: `${productId}-profile`, productId, dps};
}

function cloudDevice(productId: string, overrides: Partial<CloudDevice> = {}): CloudDevice {
    return {
        id: 'cloud-device-1',
        productId,
        name: 'Breezer',
        macs: ['AA:BB:CC:DD:EE:01'],
        profileId: `${productId}-profile`,
        online: true,
        ...overrides,
    };
}

function values(entries: Array<[string, unknown]>): Map<string, unknown> {
    return new Map(entries);
}

function data(
    productId: string,
    dps: DPSpec[],
    entries: Array<[string, unknown]> = [],
    overrides: Partial<CloudDevice> = {}
): DeviceData {
    return {profile: profile(productId, dps), device: cloudDevice(productId, overrides), dps: values(entries)};
}

function deviceOf(
    productId: string,
    dps: DPSpec[],
    entries: Array<[string, unknown]> = [],
    overrides: Partial<CloudDevice> = {}
): BackendDevice {
    return toBackendDevice(profile(productId, dps), cloudDevice(productId, overrides), values(entries), Date.now());
}

function breezerState(device: BackendDevice): BreezerState {
    if (device.state.kind !== 'breezer') {
        throw new Error('not a breezer');
    }
    return device.state;
}

function stationState(device: BackendDevice): StationState {
    if (device.state.kind !== 'station') {
        throw new Error('not a station');
    }
    return device.state;
}

function co2PlusState(device: BackendDevice): Co2PlusState {
    if (device.state.kind !== 'co2plus') {
        throw new Error('not a co2plus');
    }
    return device.state;
}

function hex(update: DpUpdate): string {
    return update.bytes.toString('hex');
}

describe('product mapping', () => {
    const cases: Array<[string, string, DPSpec[]]> = [
        ['b4s_ble', 'breezer4S', B4S_DPS],
        ['br3s_rf', 'breezer3S', BR3S_DPS],
        ['o2_rf', 'breezerO2', O2_DPS],
        ['bs3xx_rf', 'magicAir', STATION_DPS],
        ['bs4xx_rf', 'magicAir', STATION_DPS],
        ['thco2_rf', 'co2plus', CO2PLUS_DPS],
    ];
    for (const [productId, model, dps] of cases) {
        it(`maps ${productId} to ${model}`, () => {
            expect(deviceOf(productId, dps).model).toBe(model);
        });
    }

    it('rejects an unsupported product', () => {
        expect(() => deviceOf('clever_rf', [])).toThrow('clever_rf');
    });
});

describe('breezer state', () => {
    const entries: Array<[string, unknown]> = [
        ['on_off', true],
        ['fan_speed_level', 1],
        ['fan_speed_maxavail', 6],
        ['target_temperature', 15],
        ['temp_outdoor', 19],
        ['temp_indoor', 21],
        ['heater_on_off', 0],
        ['climatic_flags', 0x13],
        ['flap_mode', 0],
        ['filter_hours', 2466193],
        ['brightness_onoff', 0],
        ['beeper_on_off', 0],
    ];

    it('reads the 4S in natural units with outdoor as tempIn and indoor as tempOut', () => {
        const state = breezerState(deviceOf('b4s_ble', B4S_DPS, entries));

        expect(state.on).toBe(true);
        expect(state.speed).toBe(1);
        expect(state.maxSpeed).toBe(6);
        expect(state.targetTemp).toBe(15);
        expect(state.tempIn).toBe(19);
        expect(state.tempOut).toBe(21);
        expect(state.heaterEnabled).toBe(true);
        expect(state.gate).toBe(2); // 4S code 0 is outside
        expect(state.filterLifeLevel).toBeCloseTo(2466193 / 15552000, 8);
        expect(state.filterChangeIndication).toBe(false);
        expect(state.backlight).toBe(false);
        expect(state.sound).toBe(false);
    });

    it('reports the 4S capabilities', () => {
        const device = deviceOf('b4s_ble', B4S_DPS, entries);

        expect(device.capabilities).toEqual({
            heater: true,
            flap: true,
            filter: true,
            recirculation: true,
            backlight: true,
            sound: true,
        });
    });

    it('uses identity from the MAC when present', () => {
        const device = deviceOf('b4s_ble', B4S_DPS, entries);

        expect(device.id).toBe('mac:aabbccddee01');
        expect(device.mac).toBe('AA:BB:CC:DD:EE:01');
    });

    it('falls back to the cloud id without a MAC', () => {
        const device = deviceOf('b4s_ble', B4S_DPS, entries, {macs: []});

        expect(device.id).toBe('id:cloud-device-1');
        expect(device.mac).toBeUndefined();
    });

    it('uses the profile product id when the device has none', () => {
        const device = toBackendDevice(
            profile('b4s_ble', B4S_DPS),
            cloudDevice('', {}),
            values(entries),
            Date.now()
        );

        expect(device.model).toBe('breezer4S');
    });
});

describe('heater semantics', () => {
    const levels: Array<[number, boolean]> = [
        [0, true],
        [1, false],
        [3, false],
    ];
    for (const [level, enabled] of levels) {
        it(`4S heater level ${level} means enabled ${enabled}`, () => {
            const state = breezerState(
                deviceOf('b4s_ble', B4S_DPS, [
                    ['heater_on_off', level],
                    ['climatic_flags', 0x1],
                ])
            );

            expect(state.heaterEnabled).toBe(enabled);
        });
    }

    it('3S keeps the heater switch as a bool and its presence in the flags', () => {
        const on = breezerState(
            deviceOf('br3s_rf', BR3S_DPS, [
                ['heater_on_off', true],
                ['climatic_flags', 0b011],
            ])
        );
        const off = breezerState(
            deviceOf('br3s_rf', BR3S_DPS, [
                ['heater_on_off', false],
                ['climatic_flags', 0b001],
            ])
        );
        const absent = deviceOf('br3s_rf', BR3S_DPS, [['climatic_flags', 0b000]]);

        expect(on.heaterEnabled).toBe(true);
        expect(off.heaterEnabled).toBe(false);
        expect(absent.capabilities.heater).toBe(false);
    });

    it('an O2 without climatic_flags has no heater capability', () => {
        expect(deviceOf('o2_rf', O2_DPS).capabilities.heater).toBe(false);
    });
});

describe('flap codes', () => {
    const threeS: Array<[number, number]> = [
        [0, 0],
        [1, 1],
        [2, 2],
    ];
    for (const [code, gate] of threeS) {
        it(`maps 3S code ${code} to gate ${gate}`, () => {
            expect(breezerState(deviceOf('br3s_rf', BR3S_DPS, [['flap_mode', code]])).gate).toBe(gate);
        });
    }

    const fourS: Array<[number, number]> = [
        [0, 2],
        [1, 0],
    ];
    for (const [code, gate] of fourS) {
        it(`maps 4S code ${code} to gate ${gate}`, () => {
            expect(breezerState(deviceOf('b4s_ble', B4S_DPS, [['flap_mode', code]])).gate).toBe(gate);
        });
    }

    it('an unknown code or an O2 has no flap', () => {
        expect(breezerState(deviceOf('br3s_rf', BR3S_DPS, [['flap_mode', 7]])).gate).toBeUndefined();
        const o2 = deviceOf('o2_rf', O2_DPS, [['flap_mode', 1]]);
        expect(breezerState(o2).gate).toBeUndefined();
        expect(o2.capabilities.flap).toBe(false);
        expect(o2.capabilities.recirculation).toBe(false);
    });
});

describe('speed', () => {
    const cases: Array<[string, DPSpec[], Array<[string, unknown]>, number]> = [
        ['b4s_ble', B4S_DPS, [], 6],
        ['b4s_ble', B4S_DPS, [['fan_speed_maxavail', 4]], 4],
        ['br3s_rf', BR3S_DPS, [], 6],
        ['o2_rf', O2_DPS, [], 4],
        ['b4s_ble', B4S_DPS, [['fan_speed_maxavail', 0]], 6],
    ];
    for (const [productId, dps, entries, maxSpeed] of cases) {
        it(`${productId} reports max speed ${maxSpeed}`, () => {
            expect(breezerState(deviceOf(productId, dps, entries)).maxSpeed).toBe(maxSpeed);
        });
    }
});

describe('filter', () => {
    it('derives the life from filter_hours and the change flag from bit 2', () => {
        const fresh = breezerState(deviceOf('br3s_rf', BR3S_DPS, [['filter_hours', 7776000], ['climatic_flags', 0]]));
        const due = breezerState(deviceOf('br3s_rf', BR3S_DPS, [['filter_hours', 0], ['climatic_flags', 0b100]]));
        const over = breezerState(deviceOf('br3s_rf', BR3S_DPS, [['filter_hours', 20000000]]));

        expect(fresh.filterLifeLevel).toBe(0.5);
        expect(fresh.filterChangeIndication).toBe(false);
        expect(due.filterLifeLevel).toBe(0);
        expect(due.filterChangeIndication).toBe(true);
        expect(over.filterLifeLevel).toBe(1);
        expect(deviceOf('br3s_rf', BR3S_DPS).capabilities.filter).toBe(true);
    });
});

describe('backlight and sound capabilities', () => {
    it('4S exposes both, 3S and O2 neither', () => {
        expect(deviceOf('b4s_ble', B4S_DPS).capabilities.backlight).toBe(true);
        expect(deviceOf('b4s_ble', B4S_DPS).capabilities.sound).toBe(true);
        expect(deviceOf('br3s_rf', BR3S_DPS).capabilities.backlight).toBe(false);
        expect(deviceOf('br3s_rf', BR3S_DPS).capabilities.sound).toBe(false);
        expect(deviceOf('o2_rf', O2_DPS).capabilities.backlight).toBe(false);
        expect(deviceOf('o2_rf', O2_DPS).capabilities.sound).toBe(false);
    });

    it('a station exposes backlight but a CO2+ does not', () => {
        const station = deviceOf('bs3xx_rf', STATION_DPS, [['brightness_onoff', 1]]);
        const co2Plus = deviceOf('thco2_rf', CO2PLUS_DPS);

        expect(station.capabilities.backlight).toBe(true);
        expect(stationState(station).backlight).toBe(true);
        expect(co2Plus.capabilities.backlight).toBe(false);
    });

    it('omits the optional state fields when the profile has no datapoint', () => {
        const state = breezerState(deviceOf('br3s_rf', BR3S_DPS));

        expect('backlight' in state).toBe(false);
        expect('sound' in state).toBe(false);
    });
});

describe('station and CO2+ state', () => {
    it('reads MagicAir values in natural units', () => {
        const state = stationState(
            deviceOf('bs3xx_rf', STATION_DPS, [
                ['co2ppm', 405],
                ['temperature_external', 24.4],
                ['humidityexternal', 38.7],
                ['brightness_onoff', 1],
            ])
        );

        expect(state.co2).toBe(405);
        expect(state.temperature).toBe(24.4);
        expect(state.humidity).toBe(38.7);
        expect(state.backlight).toBe(true);
    });

    it('reads CO2+ values', () => {
        const state = co2PlusState(
            deviceOf('thco2_rf', CO2PLUS_DPS, [
                ['co2ppm', 900],
                ['temperature_external', 21.5],
                ['humidityexternal', 40],
            ])
        );

        expect(state.co2).toBe(900);
        expect(state.temperature).toBe(21.5);
        expect(state.humidity).toBe(40);
    });
});

describe('breezerCommand', () => {
    const fourS = data('b4s_ble', B4S_DPS, [
        ['on_off', true],
        ['fan_speed_level', 1],
        ['fan_speed_maxavail', 6],
        ['target_temperature', 15],
        ['heater_on_off', 0],
        ['flap_mode', 0],
        ['brightness_onoff', 0],
        ['beeper_on_off', 0],
    ]);

    it('pins the on/off update to the app bytes', () => {
        const updates = breezerCommand(fourS, {type: 'setOnOff', on: false});

        expect(updates).toHaveLength(1);
        expect(updates[0].dpId).toBe(70);
        expect(hex(updates[0])).toBe('080040465001');
    });

    it('pins the speed update to the app bytes', () => {
        const updates = breezerCommand(fourS, {type: 'setSettings', speed: 3});

        expect(updates).toHaveLength(1);
        expect(updates[0].dpId).toBe(140);
        expect(hex(updates[0])).toBe('1003408c015001');
    });

    it('pins the scaled target temperature update', () => {
        const updates = breezerCommand(fourS, {type: 'setSettings', targetTemp: 20.5});

        expect(updates).toHaveLength(1);
        expect(updates[0].dpId).toBe(130);
        expect(hex(updates[0])).toBe('10cd014082015001');
    });

    it('encodes the 4S heater as level 0 for allowed and 1 for blocked', () => {
        const blocked = data('b4s_ble', B4S_DPS, [['heater_on_off', 1]]);

        expect(hex(breezerCommand(blocked, {type: 'setSettings', heater: true})[0])).toBe('100040545001');
        expect(hex(breezerCommand(fourS, {type: 'setSettings', heater: false})[0])).toBe('100140545001');
    });

    it('encodes the 3S heater as a bool', () => {
        const threeS = data('br3s_rf', BR3S_DPS, [['heater_on_off', false]]);
        const updates = breezerCommand(threeS, {type: 'setSettings', heater: true});

        expect(updates[0].dpId).toBe(72);
        expect(hex(updates[0])).toBe('080140485001');
    });

    it('encodes the flap codes of each model', () => {
        const threeS = data('br3s_rf', BR3S_DPS, [['flap_mode', 7]]);
        const fourS = data('b4s_ble', B4S_DPS, [['flap_mode', 7]]);

        expect(hex(breezerCommand(threeS, {type: 'setSettings', gate: 0})[0])).toBe('100040c3015001');
        expect(hex(breezerCommand(threeS, {type: 'setSettings', gate: 1})[0])).toBe('100140c3015001');
        expect(hex(breezerCommand(threeS, {type: 'setSettings', gate: 2})[0])).toBe('100240c3015001');
        expect(hex(breezerCommand(fourS, {type: 'setSettings', gate: 0})[0])).toBe('100140c3015001');
        expect(hex(breezerCommand(fourS, {type: 'setSettings', gate: 2})[0])).toBe('100040c3015001');
    });

    it('encodes backlight and sound where the datapoint exists', () => {
        expect(hex(breezerCommand(fourS, {type: 'setBacklight', on: true})[0])).toBe('1001404c5001');
        expect(hex(breezerCommand(fourS, {type: 'setSound', on: true})[0])).toBe('1001404e5001');
        expect(breezerCommand(data('br3s_rf', BR3S_DPS), {type: 'setSound', on: true})).toEqual([]);
        expect(breezerCommand(data('br3s_rf', BR3S_DPS), {type: 'setBacklight', on: true})).toEqual([]);
    });

    it('sends only changed datapoints', () => {
        expect(breezerCommand(fourS, {type: 'setOnOff', on: true})).toEqual([]);
        expect(breezerCommand(fourS, {type: 'setSettings', speed: 1})).toEqual([]);
        expect(breezerCommand(fourS, {type: 'setSettings', targetTemp: 15})).toEqual([]);
        expect(breezerCommand(fourS, {type: 'setSettings', heater: true})).toEqual([]);
        expect(breezerCommand(fourS, {type: 'setSettings', gate: 2})).toEqual([]);
        expect(breezerCommand(fourS, {type: 'setBacklight', on: false})).toEqual([]);
    });

    it('sends several changes in order', () => {
        const updates = breezerCommand(fourS, {
            type: 'setSettings',
            speed: 3,
            targetTemp: 20.5,
            heater: false,
            gate: 0,
        });

        expect(updates.map(update => update.dpId)).toEqual([140, 130, 84, 195]);
    });

    it('rejects out-of-range speeds before publishing', () => {
        expect(() => breezerCommand(fourS, {type: 'setSettings', speed: 7})).toThrow('out of range');
        expect(() => breezerCommand(fourS, {type: 'setSettings', speed: -1})).toThrow('out of range');
    });

    it('rejects temperatures outside 0..30 before publishing', () => {
        expect(() => breezerCommand(fourS, {type: 'setSettings', targetTemp: 31})).toThrow('out of range');
        expect(() => breezerCommand(fourS, {type: 'setSettings', targetTemp: -1})).toThrow('out of range');
        expect(breezerCommand(fourS, {type: 'setSettings', targetTemp: 30})).toHaveLength(1);
    });

    it('rejects a flap position the model does not have', () => {
        expect(() => breezerCommand(fourS, {type: 'setSettings', gate: 1})).toThrow('flap');
        expect(() => breezerCommand(fourS, {type: 'setSettings', gate: 9})).toThrow('flap');
    });

    it('skips commands the profile cannot express, never fatally', () => {
        const o2 = data('o2_rf', O2_DPS);
        expect(breezerCommand(o2, {type: 'setSettings', gate: 0})).toEqual([]);
        expect(breezerCommand(data('b4s_ble', []), {type: 'setSettings', speed: 1, heater: true})).toEqual([]);
        expect(breezerCommand(fourS, {type: 'setZoneMode', mode: 'manual'})).toEqual([]);
    });
});

describe('stationCommand', () => {
    it('pins the backlight update', () => {
        const station = data('bs3xx_rf', STATION_DPS, [['brightness_onoff', 1]]);
        const updates = stationCommand(station, {type: 'setBacklight', on: false});

        expect(updates).toHaveLength(1);
        expect(updates[0].dpId).toBe(76);
        expect(hex(updates[0])).toBe('1000404c5001');
    });

    it('sends nothing when the light is already in the requested state', () => {
        const station = data('bs3xx_rf', STATION_DPS, [['brightness_onoff', 0]]);

        expect(stationCommand(station, {type: 'setBacklight', on: false})).toEqual([]);
    });

    it('ignores commands a station does not have', () => {
        const station = data('bs3xx_rf', STATION_DPS);

        expect(stationCommand(station, {type: 'setOnOff', on: true})).toEqual([]);
        expect(stationCommand(station, {type: 'setSettings', speed: 2})).toEqual([]);
        expect(stationCommand(station, {type: 'setSound', on: true})).toEqual([]);
    });
});
