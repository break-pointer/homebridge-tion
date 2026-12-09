import {
    BackendDevice,
    BackendSnapshot,
    BreezerState as BackendBreezerState,
    Capabilities,
    deviceIdentity,
} from '../backend';
import {
    BreezerState as LocalBreezerState,
    Co2PlusState as LocalCo2PlusState,
    DeviceState as LocalDeviceState,
    StationSnapshot,
    StationState as LocalStationState,
} from './state';

const NO_CAPABILITIES: Capabilities = {
    heater: false,
    flap: false,
    filter: false,
    recirculation: false,
    backlight: false,
    sound: false,
};

const FILTER_CHANGE_THRESHOLD = 0.05;

function filterLifeLevel(filterSeconds: number, runSeconds: number): number {
    const total = filterSeconds + runSeconds;
    if (total <= 0) {
        return 0;
    }
    return Math.min(1, Math.max(0, filterSeconds / total));
}

function filterChangeIndication(filterSeconds: number, level: number): boolean {
    return filterSeconds <= 0 || level <= FILTER_CHANGE_THRESHOLD;
}

function normalizeBreezer(device: LocalBreezerState): BackendDevice {
    const level = filterLifeLevel(device.filterSeconds, device.runSeconds);
    const state: BackendBreezerState = {
        kind: 'breezer',
        on: device.on,
        speed: device.speed,
        maxSpeed: device.maxSpeed,
        tempIn: device.tempIn,
        tempOut: device.tempOut,
        targetTemp: device.targetTemp,
        heaterEnabled: device.heaterEnabled,
        filterLifeLevel: level,
        filterChangeIndication: filterChangeIndication(device.filterSeconds, level),
    };
    if (device.gate !== undefined) {
        state.gate = device.gate;
    }
    const is3s = device.model === 'breezer3';
    return {
        id: deviceIdentity(device.mac, undefined),
        mac: device.mac,
        model: is3s ? 'breezer3S' : 'breezerO2',
        name: device.name,
        online: device.status !== 0,
        capabilities: {
            heater: device.heaterInstalled,
            flap: is3s,
            filter: true,
            recirculation: is3s,
            backlight: false,
            sound: false,
        },
        state,
    };
}

const STATION_FALLBACK_NAME = 'MagicAir Station';

function normalizeStation(device: LocalStationState): BackendDevice {
    return {
        id: deviceIdentity(device.mac, undefined),
        mac: device.mac,
        model: 'magicAir',
        // The station reports no name over UDP; Homebridge rejects empty display names.
        name: device.name || STATION_FALLBACK_NAME,
        online: device.status !== 0,
        capabilities: {...NO_CAPABILITIES},
        state: {
            kind: 'station',
            co2: device.co2,
            temperature: device.temperature,
            humidity: device.humidity,
        },
    };
}

function normalizeCo2Plus(device: LocalCo2PlusState): BackendDevice {
    return {
        id: deviceIdentity(device.mac, undefined),
        mac: device.mac,
        model: 'co2plus',
        name: device.name,
        online: device.status !== 0,
        capabilities: {...NO_CAPABILITIES},
        state: {
            kind: 'co2plus',
            co2: device.co2,
            temperature: device.temperature,
            humidity: device.humidity,
        },
    };
}

function normalizeDevice(device: LocalDeviceState): BackendDevice {
    switch (device.model) {
        case 'breezer3':
        case 'breezerO2':
            return normalizeBreezer(device);
        case 'magicAir':
            return normalizeStation(device);
        case 'co2plus':
            return normalizeCo2Plus(device);
    }
}

export function normalizeLocalSnapshot(snapshot: StationSnapshot): BackendSnapshot {
    return {devices: snapshot.devices.map(normalizeDevice)};
}
