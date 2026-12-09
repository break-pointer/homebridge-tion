import {IHomebridgeAccessory, ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {BreezerChanges} from '../local/commands';
import {BreezerState, DeviceState, DeviceStateBase, DeviceType, ZoneMode, ZoneState} from '../local/state';

// tslint:disable-next-line:interface-name
export interface ICommandController {
    setBreezerSettings(device: BreezerState, changes: BreezerChanges): Promise<void>;
    setZoneMode(zone: ZoneState, mode: ZoneMode): Promise<void>;
}

const MODEL_NAMES: {[model: string]: string} = {
    breezerO2: 'Tion O2',
    breezer3: 'Tion 3S',
    magicAir: 'MagicAir',
    co2plus: 'CO2+',
};

export abstract class LocalDeviceBase {
    public readonly identity: string;
    public readonly mac: string;
    public readonly macBytes: Buffer;
    public readonly name: string;
    public readonly modelName: string;
    public readonly firmwareRevision: string;
    public readonly hardwareRevision: string;
    public readonly isHeaterInstalled: boolean;
    public readonly isAirIntakeInstalled: boolean;
    public readonly accessories: IHomebridgeAccessory[];
    public reachable: boolean;

    protected readonly log: ILog;
    protected readonly config: ITionPlatformConfig;
    protected readonly controller: ICommandController;
    protected readonly serviceRegistry: any;
    protected readonly characteristicRegistry: any;

    protected constructor(
        state: DeviceStateBase,
        log: ILog,
        config: ITionPlatformConfig,
        controller: ICommandController,
        services: any,
        characteristics: any
    ) {
        this.mac = state.mac;
        this.macBytes = state.macBytes;
        this.identity = state.mac
            ? `mac:${state.mac.replace(/[^0-9a-fA-F]/g, '').toLowerCase()}`
            : state.serial;
        this.name = state.name;
        this.modelName = MODEL_NAMES[(state as DeviceState).model] || (state as DeviceState).model;
        this.firmwareRevision = String(state.firmware);
        this.hardwareRevision = String(state.hardware);
        this.isHeaterInstalled =
            state.type !== DeviceType.Station &&
            state.type !== DeviceType.Co2Plus &&
            Boolean((state as BreezerState).heaterInstalled);
        this.isAirIntakeInstalled = state.type === DeviceType.Breezer3S;
        this.reachable = true;

        this.log = log;
        this.config = config;
        this.controller = controller;
        this.serviceRegistry = services;
        this.characteristicRegistry = characteristics;
        this.accessories = [];
    }

    public abstract addEventHandlers(accessory: IHomebridgeAccessory): void;

    public abstract updateState(device: DeviceState, zone: ZoneState | undefined): void;

    protected finite(value: number): number {
        return Number.isFinite(value) ? value : 0;
    }

    protected rollbackCharacteristic(service: any, characteristic: any, value: string | number | boolean): void {
        setTimeout(() => {
            service.updateCharacteristic(characteristic, value);
        }, 100);
    }
}
