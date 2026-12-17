/**
 * Semantic views of Tion cloud devices: the layer that knows datapoint codes.
 *
 * `toBackendDevice` turns a profile, a device and its decoded datapoints into
 * the transport-agnostic `BackendDevice` the HomeKit platform consumes.
 * `breezerCommand` and `stationCommand` do the reverse: they turn a
 * `DeviceCommand` into the datapoints to publish, validating every value
 * against the profile and sending only values that actually change.
 *
 * Datapoints in `Map<string, unknown>` are natural values keyed by DP code
 * (the numeric id, as a string, is accepted as a fallback). `temp_outdoor` is
 * the intake/outdoor air and maps to `tempIn`; `temp_indoor` is the air
 * leaving the breezer (the room temperature the heater sees) and maps to
 * `tempOut`, matching the local transport.
 *
 * Products, codes, flap positions and heater semantics follow
 * `vaproloff/tion_home_assistant` 2026.11.0, `api/views.py`, and design §6.7:
 *
 * - 4S (`b4s_ble`): `heater_on_off` is a level where 0 allows heating;
 *   flap codes 0 outside / 1 inside.
 * - 3S (`br3s_rf`): `heater_on_off` is a bool; flap codes 0 inside /
 *   1 mixed / 2 outside.
 * - O2 (`o2_rf`): bool heater, no flap (the profile has the datapoint but the
 *   Tion app offers no flap control, so no recirculation switch).
 * - MagicAir (`bs3xx_rf`/`bs4xx_rf`) and CO2+ (`thco2_rf`) use the station
 *   view; only MagicAir exposes its backlight.
 */

import {
    BackendDevice,
    BreezerState,
    Capabilities,
    Co2PlusState,
    DeviceCommand,
    deviceIdentity,
    Model,
    StationState,
} from '../backend';
import {DpUpdate, encodeDatapointValue} from './datapoints';
import {DPAccess, DeviceProfile, DPSpec, DPType} from './profiles';
import {CloudDevice} from './structure';

/** Filter life of every breezer, seconds (180 days). */
export const FILTER_RESOURCE_SECONDS = 15552000;

const TARGET_TEMPERATURE_MIN = 0;
const TARGET_TEMPERATURE_MAX = 30;

const CLIMATIC_HEATER_INSTALLED = 0;
const CLIMATIC_FILTER_REPLACE = 2;

const SPEED_MAX_FALLBACK: Record<string, number | undefined> = {
    b4s_ble: 6,
    br3s_rf: 6,
    o2_rf: 4,
};

/**
 * Normalized gate positions (0 inside, 1 mixed, 2 outside) to each model's
 * `flap_mode` code. The O2 has no row: it has no flap control.
 */
const FLAP_CODES: Record<string, Record<number, number> | undefined> = {
    b4s_ble: {0: 1, 2: 0},
    br3s_rf: {0: 0, 1: 1, 2: 2},
};

const PRODUCT_MODELS: Record<string, Model | undefined> = {
    b4s_ble: 'breezer4S',
    br3s_rf: 'breezer3S',
    o2_rf: 'breezerO2',
    bs3xx_rf: 'magicAir',
    bs4xx_rf: 'magicAir',
    thco2_rf: 'co2plus',
};

/** One device as the cloud sees it: profile plus its decoded datapoints. */
// tslint:disable-next-line:interface-name
export interface DeviceData {
    profile: DeviceProfile;
    device: CloudDevice;
    dps: Map<string, unknown>;
}

/** A datapoint cannot be mapped to a device property or command. */
export class CloudViewError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'CloudViewError';
        Object.setPrototypeOf(this, CloudViewError.prototype);
    }
}

/** Resolve a product id to its normalized model, or `undefined` if unknown. */
export function productModel(productId: string): Model | undefined {
    return PRODUCT_MODELS[productId];
}

function productOf(data: DeviceData): string {
    return data.device.productId === '' ? data.profile.productId : data.device.productId;
}

function findSpec(profile: DeviceProfile, code: string): DPSpec | undefined {
    return profile.dps.find(spec => spec.code === code);
}

function writableSpec(profile: DeviceProfile, code: string): DPSpec | undefined {
    const spec = findSpec(profile, code);
    return spec !== undefined && spec.access === DPAccess.ReadWrite ? spec : undefined;
}

/** Read a datapoint by code, falling back to its numeric id as a string. */
function readRaw(dps: Map<string, unknown>, spec: DPSpec): unknown {
    if (dps.has(spec.code)) {
        return dps.get(spec.code);
    }
    const byId = String(spec.id);
    return dps.has(byId) ? dps.get(byId) : undefined;
}

function numeric(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw;
    }
    if (typeof raw === 'bigint') {
        return Number(raw);
    }
    if (typeof raw === 'boolean') {
        return raw ? 1 : 0;
    }
    return undefined;
}

function truthy(raw: unknown): boolean {
    const value = numeric(raw);
    return value !== undefined && value !== 0;
}

function numberOf(dps: Map<string, unknown>, spec: DPSpec | undefined): number | undefined {
    return spec === undefined ? undefined : numeric(readRaw(dps, spec));
}

function flag(dps: Map<string, unknown>, spec: DPSpec | undefined, bit: number): boolean {
    const value = numberOf(dps, spec);
    if (value === undefined) {
        return false;
    }
    return Math.floor(value / 2 ** bit) % 2 === 1;
}

function emptyCapabilities(): Capabilities {
    return {
        heater: false,
        flap: false,
        filter: false,
        recirculation: false,
        backlight: false,
        sound: false,
    };
}

function baseDevice(profile: DeviceProfile, device: CloudDevice, model: Model): BackendDevice {
    const mac = device.macs.find(candidate => candidate !== '');
    const result: BackendDevice = {
        id: deviceIdentity(mac, device.id),
        model,
        name: device.name,
        online: device.online,
        capabilities: emptyCapabilities(),
        state: {kind: 'co2plus', co2: 0, temperature: 0, humidity: 0},
    };
    if (mac !== undefined) {
        result.mac = mac;
    }
    return result;
}

function speedMax(profile: DeviceProfile, productId: string, dps: Map<string, unknown>): number {
    const reported = numberOf(dps, findSpec(profile, 'fan_speed_maxavail'));
    if (reported !== undefined && reported > 0) {
        return reported;
    }
    const fallback = SPEED_MAX_FALLBACK[productId];
    return fallback === undefined ? 0 : fallback;
}

/** The normalized gate for a reported flap code, or `undefined` if unknown. */
function gateFromRaw(profile: DeviceProfile, productId: string, dps: Map<string, unknown>): number | undefined {
    const codes = FLAP_CODES[productId];
    if (codes === undefined) {
        return undefined;
    }
    const raw = numberOf(dps, findSpec(profile, 'flap_mode'));
    if (raw === undefined) {
        return undefined;
    }
    for (const gate of Object.keys(codes)) {
        if (codes[Number(gate)] === raw) {
            return Number(gate);
        }
    }
    return undefined;
}

function heaterEnabled(profile: DeviceProfile, dps: Map<string, unknown>): boolean {
    const spec = findSpec(profile, 'heater_on_off');
    if (spec === undefined) {
        return false;
    }
    const raw = numberOf(dps, spec);
    if (raw === undefined) {
        return false;
    }
    // 4S models heating as a level where 0 allows it; 3S/O2 as a bool.
    return spec.type === DPType.Value ? raw === 0 : raw !== 0;
}

function breezerDevice(
    profile: DeviceProfile,
    device: CloudDevice,
    dps: Map<string, unknown>,
    productId: string,
    model: Model
): BackendDevice {
    const result = baseDevice(profile, device, model);
    const climatic = findSpec(profile, 'climatic_flags');
    const flapSpec = findSpec(profile, 'flap_mode');
    const hasFlap = flapSpec !== undefined && FLAP_CODES[productId] !== undefined;
    const backlightSpec = findSpec(profile, 'brightness_onoff');
    const soundSpec = findSpec(profile, 'beeper_on_off');
    const filterSeconds = numberOf(dps, findSpec(profile, 'filter_hours'));

    result.capabilities = {
        heater: flag(dps, climatic, CLIMATIC_HEATER_INSTALLED),
        flap: hasFlap,
        filter: findSpec(profile, 'filter_hours') !== undefined,
        recirculation: hasFlap,
        backlight: backlightSpec !== undefined,
        sound: soundSpec !== undefined,
    };

    const state: BreezerState = {
        kind: 'breezer',
        on: truthy(numberOf(dps, findSpec(profile, 'on_off'))),
        speed: numberOf(dps, findSpec(profile, 'fan_speed_level')) || 0,
        maxSpeed: speedMax(profile, productId, dps),
        tempIn: numberOf(dps, findSpec(profile, 'temp_outdoor')) || 0,
        tempOut: numberOf(dps, findSpec(profile, 'temp_indoor')) || 0,
        targetTemp: numberOf(dps, findSpec(profile, 'target_temperature')) || 0,
        heaterEnabled: heaterEnabled(profile, dps),
        filterLifeLevel:
            filterSeconds === undefined
                ? 0
                : Math.min(1, Math.max(0, filterSeconds / FILTER_RESOURCE_SECONDS)),
        filterChangeIndication: flag(dps, climatic, CLIMATIC_FILTER_REPLACE),
    };

    if (hasFlap) {
        const gate = gateFromRaw(profile, productId, dps);
        if (gate !== undefined) {
            state.gate = gate;
        }
    }
    if (backlightSpec !== undefined) {
        const raw = readRaw(dps, backlightSpec);
        if (raw !== undefined) {
            state.backlight = truthy(raw);
        }
    }
    if (soundSpec !== undefined) {
        const raw = readRaw(dps, soundSpec);
        if (raw !== undefined) {
            state.sound = truthy(raw);
        }
    }

    result.state = state;
    return result;
}

function stationDevice(
    profile: DeviceProfile,
    device: CloudDevice,
    dps: Map<string, unknown>,
    model: Model
): BackendDevice {
    const result = baseDevice(profile, device, model);
    const backlightSpec = findSpec(profile, 'brightness_onoff');
    result.capabilities.backlight = model === 'magicAir' && backlightSpec !== undefined;

    const state: StationState = {
        kind: 'station',
        co2: numberOf(dps, findSpec(profile, 'co2ppm')) || 0,
        temperature: numberOf(dps, findSpec(profile, 'temperature_external')) || 0,
        humidity: numberOf(dps, findSpec(profile, 'humidityexternal')) || 0,
    };
    if (result.capabilities.backlight && backlightSpec !== undefined) {
        const raw = readRaw(dps, backlightSpec);
        if (raw !== undefined) {
            state.backlight = truthy(raw);
        }
    }

    result.state = state;
    return result;
}

function co2PlusDevice(
    profile: DeviceProfile,
    device: CloudDevice,
    dps: Map<string, unknown>,
    model: Model
): BackendDevice {
    const result = baseDevice(profile, device, model);
    const state: Co2PlusState = {
        kind: 'co2plus',
        co2: numberOf(dps, findSpec(profile, 'co2ppm')) || 0,
        temperature: numberOf(dps, findSpec(profile, 'temperature_external')) || 0,
        humidity: numberOf(dps, findSpec(profile, 'humidityexternal')) || 0,
    };
    result.state = state;
    return result;
}

/**
 * Build the normalized device for a profile, a cloud device and its decoded
 * datapoints. Datapoints are natural values keyed by DP code (or DP id as a
 * string). An unsupported product is a caller error.
 *
 * @param now reserved for callers that timestamp a snapshot; the state model
 *            has no time-dependent fields yet.
 */
export function toBackendDevice(
    profile: DeviceProfile,
    device: CloudDevice,
    dps: Map<string, unknown>,
    now: number | Date
): BackendDevice {
    const productId = device.productId === '' ? profile.productId : device.productId;
    const model = productModel(productId);
    if (model === undefined) {
        throw new CloudViewError(`unsupported product id: ${productId}`);
    }
    switch (model) {
        case 'breezer4S':
        case 'breezer3S':
        case 'breezerO2':
            return breezerDevice(profile, device, dps, productId, model);
        case 'magicAir':
            return stationDevice(profile, device, dps, model);
        case 'co2plus':
            return co2PlusDevice(profile, device, dps, model);
    }
}

function makeUpdate(spec: DPSpec, value: boolean | number | string | Buffer): DpUpdate {
    return {dpId: spec.id, bytes: encodeDatapointValue(spec, value)};
}

/**
 * Build an update for a boolean property (or a 0/1 value, like the
 * backlight). Returns `undefined` when the profile has no writable datapoint
 * or the device already reports the requested state.
 */
function booleanUpdate(data: DeviceData, code: string, desired: boolean): DpUpdate | undefined {
    const spec = writableSpec(data.profile, code);
    if (spec === undefined) {
        return undefined;
    }
    const raw = readRaw(data.dps, spec);
    if (raw !== undefined && truthy(raw) === desired) {
        return undefined;
    }
    if (spec.type === DPType.Bool) {
        return makeUpdate(spec, desired);
    }
    if (spec.type === DPType.Value || spec.type === DPType.Enum || spec.type === DPType.Flags) {
        return makeUpdate(spec, desired ? 1 : 0);
    }
    return undefined;
}

function speedUpdate(data: DeviceData, value: number): DpUpdate | undefined {
    const spec = writableSpec(data.profile, 'fan_speed_level');
    if (spec === undefined) {
        return undefined;
    }
    const max = speedMax(data.profile, productOf(data), data.dps);
    if (!Number.isFinite(value) || value < 0 || value > max) {
        throw new CloudViewError(`speed=${value} is out of range 0..${max}`);
    }
    if (numberOf(data.dps, spec) === value) {
        return undefined;
    }
    return makeUpdate(spec, value);
}

function targetTemperatureUpdate(data: DeviceData, value: number): DpUpdate | undefined {
    const spec = writableSpec(data.profile, 'target_temperature');
    if (spec === undefined) {
        return undefined;
    }
    if (!Number.isFinite(value) || value < TARGET_TEMPERATURE_MIN || value > TARGET_TEMPERATURE_MAX) {
        throw new CloudViewError(
            `target temperature=${value} is out of range ${TARGET_TEMPERATURE_MIN}..${TARGET_TEMPERATURE_MAX}`
        );
    }
    if (numberOf(data.dps, spec) === value) {
        return undefined;
    }
    return makeUpdate(spec, value);
}

function heaterUpdate(data: DeviceData, desired: boolean): DpUpdate | undefined {
    const spec = writableSpec(data.profile, 'heater_on_off');
    if (spec === undefined) {
        return undefined;
    }
    const raw = readRaw(data.dps, spec);
    if (raw !== undefined && heaterEnabled(data.profile, data.dps) === desired) {
        return undefined;
    }
    // 4S: level 0 allows heating; 3S/O2: a bool.
    if (spec.type === DPType.Value) {
        return makeUpdate(spec, desired ? 0 : 1);
    }
    if (spec.type === DPType.Bool) {
        return makeUpdate(spec, desired);
    }
    return undefined;
}

function gateUpdate(data: DeviceData, gate: number): DpUpdate | undefined {
    const productId = productOf(data);
    const codes = FLAP_CODES[productId];
    if (codes === undefined) {
        // The O2 has no flap control, whatever its profile carries.
        return undefined;
    }
    const spec = writableSpec(data.profile, 'flap_mode');
    if (spec === undefined) {
        return undefined;
    }
    const code = codes[gate];
    if (code === undefined) {
        throw new CloudViewError(`flap position ${gate} is not available on ${productId}`);
    }
    const current = gateFromRaw(data.profile, productId, data.dps);
    if (current === gate) {
        return undefined;
    }
    return makeUpdate(spec, code);
}

function collect(updates: Array<DpUpdate | undefined>): DpUpdate[] {
    return updates.filter((update): update is DpUpdate => update !== undefined);
}

/** Translate a breezer command into datapoints, skipping what the model lacks. */
export function breezerCommand(device: DeviceData, command: DeviceCommand): DpUpdate[] {
    const model = productModel(productOf(device));
    if (model !== 'breezer4S' && model !== 'breezer3S' && model !== 'breezerO2') {
        return [];
    }

    switch (command.type) {
        case 'setOnOff':
            return collect([booleanUpdate(device, 'on_off', command.on)]);
        case 'setSettings': {
            const updates: Array<DpUpdate | undefined> = [];
            if (command.speed !== undefined) {
                updates.push(speedUpdate(device, command.speed));
            }
            if (command.targetTemp !== undefined) {
                updates.push(targetTemperatureUpdate(device, command.targetTemp));
            }
            if (command.heater !== undefined) {
                updates.push(heaterUpdate(device, command.heater));
            }
            if (command.gate !== undefined) {
                updates.push(gateUpdate(device, command.gate));
            }
            return collect(updates);
        }
        case 'setBacklight':
            return collect([booleanUpdate(device, 'brightness_onoff', command.on)]);
        case 'setSound':
            return collect([booleanUpdate(device, 'beeper_on_off', command.on)]);
        case 'setZoneMode':
            // Room auto mode is composed by the cloud lifecycle, not here.
            return [];
    }
}

/** Translate a station command into datapoints; a station only has its light. */
export function stationCommand(device: DeviceData, command: DeviceCommand): DpUpdate[] {
    const model = productModel(productOf(device));
    if (model !== 'magicAir' && model !== 'co2plus') {
        return [];
    }
    if (command.type === 'setBacklight') {
        return collect([booleanUpdate(device, 'brightness_onoff', command.on)]);
    }
    return [];
}
