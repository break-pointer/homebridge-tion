import {ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {DeviceState} from '../local/state';
import {ICommandController, LocalDeviceBase} from './base';
import {BreezerDevice} from './breezer';
import {StationDevice} from './station';
import {Co2PlusDevice} from './co2plus';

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

    public createDevice(state: DeviceState, controller: ICommandController): LocalDeviceBase | null {
        switch (state.model) {
            case 'breezerO2':
            case 'breezer3':
                return new BreezerDevice(
                    state,
                    this.log,
                    this.config,
                    controller,
                    this.serviceRegistry,
                    this.characteristicRegistry
                );
            case 'magicAir':
                return new StationDevice(
                    state,
                    this.log,
                    this.config,
                    controller,
                    this.serviceRegistry,
                    this.characteristicRegistry
                );
            case 'co2plus':
                return new Co2PlusDevice(
                    state,
                    this.log,
                    this.config,
                    controller,
                    this.serviceRegistry,
                    this.characteristicRegistry
                );
            default:
                this.log.warn(`Unsupported device type ${(state as any).model}`);
                return null;
        }
    }
}
