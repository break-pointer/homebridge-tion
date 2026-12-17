import {BackendDevice} from '../backend';
import {ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {DeviceExecutor, LocalDeviceBase} from './base';
import {BreezerDevice} from './breezer';
import {Co2PlusDevice} from './co2plus';
import {StationDevice} from './station';

export class DevicesFactory {
    private readonly log: ILog;
    private readonly config: ITionPlatformConfig;
    private readonly serviceRegistry: any;
    private readonly characteristicRegistry: any;

    constructor(log: ILog, config: ITionPlatformConfig, serviceRegistry: any, characteristicRegistry: any) {
        this.log = log;
        this.config = config;
        this.serviceRegistry = serviceRegistry;
        this.characteristicRegistry = characteristicRegistry;
    }

    public createDevice(device: BackendDevice, execute: DeviceExecutor): LocalDeviceBase | null {
        switch (device.model) {
            case 'breezerO2':
            case 'breezer3S':
            case 'breezer4S':
                return new BreezerDevice(
                    device,
                    this.log,
                    this.config,
                    execute,
                    this.serviceRegistry,
                    this.characteristicRegistry
                );
            case 'magicAir':
                return new StationDevice(
                    device,
                    this.log,
                    this.config,
                    execute,
                    this.serviceRegistry,
                    this.characteristicRegistry
                );
            case 'co2plus':
                return new Co2PlusDevice(
                    device,
                    this.log,
                    this.config,
                    execute,
                    this.serviceRegistry,
                    this.characteristicRegistry
                );
            default:
                this.log.warn(`Unsupported device type ${(device as any).model}`);
                return null;
        }
    }
}
