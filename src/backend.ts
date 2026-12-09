export type Transport = 'local' | 'cloud';

export type Model = 'magicAir' | 'co2plus' | 'breezerO2' | 'breezer3S' | 'breezer4S';

// tslint:disable-next-line:interface-name
export interface Capabilities {
    heater: boolean;
    flap: boolean;
    filter: boolean;
    recirculation: boolean;
    backlight: boolean;
    sound: boolean;
}

// tslint:disable-next-line:interface-name
export interface BreezerState {
    kind: 'breezer';
    on: boolean;
    speed: number;
    maxSpeed: number;
    tempIn: number;
    tempOut: number;
    targetTemp: number;
    heaterEnabled: boolean;
    gate?: number;
    filterLifeLevel: number;
    filterChangeIndication: boolean;
    backlight?: boolean;
    sound?: boolean;
}

// tslint:disable-next-line:interface-name
export interface StationState {
    kind: 'station';
    co2: number;
    temperature: number;
    humidity: number;
    backlight?: boolean;
}

// tslint:disable-next-line:interface-name
export interface Co2PlusState {
    kind: 'co2plus';
    co2: number;
    temperature: number;
    humidity: number;
}

export type DeviceState = BreezerState | StationState | Co2PlusState;

export type DeviceCommand =
    | {type: 'setOnOff'; on: boolean}
    | {type: 'setSettings'; speed?: number; targetTemp?: number; heater?: boolean; gate?: number}
    | {type: 'setZoneMode'; mode: 'off' | 'manual' | 'auto'}
    | {type: 'setBacklight'; on: boolean}
    | {type: 'setSound'; on: boolean};

// tslint:disable-next-line:interface-name
export interface BackendDevice {
    id: string;
    mac?: string;
    model: Model;
    name: string;
    online: boolean;
    capabilities: Capabilities;
    state: DeviceState;
}

// tslint:disable-next-line:interface-name
export interface BackendSnapshot {
    devices: BackendDevice[];
}

// tslint:disable-next-line:interface-name
export interface BackendHealth {
    state: 'ok' | 'degraded' | 'auth-required';
    message?: string;
}

// tslint:disable-next-line:interface-name
export interface ITionBackend {
    readonly transport: Transport;
    start(): Promise<void>;
    stop(): void;
    snapshot(): Promise<BackendSnapshot>;
    execute(deviceId: string, command: DeviceCommand): Promise<void>;
    onSnapshot(listener: (snapshot: BackendSnapshot) => void): () => void;
    onHealth(listener: (health: BackendHealth) => void): () => void;
}

export function deviceIdentity(mac: string | undefined, cloudId: string | undefined): string {
    const compactMac = (mac || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    if (compactMac) {
        return `mac:${compactMac}`;
    }
    if (cloudId) {
        return `id:${cloudId}`;
    }
    throw new Error('Cannot derive device identity without a MAC or cloud device id');
}
