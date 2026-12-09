import {BackendDevice, Capabilities, DeviceCommand, DeviceState, Model} from '../backend';
import {IHomebridgeAccessory, ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';

export type DeviceExecutor = (id: string, command: DeviceCommand) => Promise<void>;

const MODEL_NAMES: {[model in Model]: string} = {
    breezerO2: 'Tion O2',
    breezer3S: 'Tion 3S',
    breezer4S: 'Tion 4S',
    magicAir: 'MagicAir',
    co2plus: 'CO2+',
};

export abstract class LocalDeviceBase {
    public readonly identity: string;
    public readonly mac?: string;
    public readonly name: string;
    public readonly model: Model;
    public readonly modelName: string;
    public readonly capabilities: Capabilities;
    public readonly serialNumber: string;
    public readonly isHeaterInstalled: boolean;
    public readonly isAirIntakeInstalled: boolean;
    public readonly accessories: IHomebridgeAccessory[];
    public reachable: boolean;

    protected readonly log: ILog;
    protected readonly config: ITionPlatformConfig;
    protected readonly execute: DeviceExecutor;
    protected readonly serviceRegistry: any;
    protected readonly characteristicRegistry: any;

    protected constructor(
        device: BackendDevice,
        log: ILog,
        config: ITionPlatformConfig,
        execute: DeviceExecutor,
        services: any,
        characteristics: any
    ) {
        this.identity = device.id;
        this.mac = device.mac;
        this.name = device.name;
        this.model = device.model;
        this.modelName = MODEL_NAMES[device.model];
        this.capabilities = device.capabilities;
        this.serialNumber = device.mac ?? device.id.replace(/^id:/, '');
        this.isHeaterInstalled = device.capabilities.heater;
        this.isAirIntakeInstalled = device.capabilities.recirculation;
        this.reachable = true;

        this.log = log;
        this.config = config;
        this.execute = execute;
        this.serviceRegistry = services;
        this.characteristicRegistry = characteristics;
        this.accessories = [];
    }

    public abstract addEventHandlers(accessory: IHomebridgeAccessory): void;

    public abstract updateState(state: DeviceState): void;

    public reconcileServices(accessory: IHomebridgeAccessory): void {
        // The base device exposes no capability-driven services; subclasses override.
        return;
    }

    protected finite(value: number): number {
        return Number.isFinite(value) ? value : 0;
    }

    protected rollbackCharacteristic(service: any, characteristic: any, value: string | number | boolean): void {
        setTimeout(() => {
            service.updateCharacteristic(characteristic, value);
        }, 100);
    }
}
