import {IHomebridgeAccessory, ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {DeviceState, StationState, ZoneState} from '../local/state';
import {ICommandController, LocalDeviceBase} from './base';

export class StationDevice extends LocalDeviceBase {
    public state: StationState;

    constructor(
        state: StationState,
        log: ILog,
        config: ITionPlatformConfig,
        controller: ICommandController,
        services: any,
        characteristics: any
    ) {
        super(state, log, config, controller, services, characteristics);
        this.state = state;
    }

    public addEventHandlers(accessory: IHomebridgeAccessory): void {
        accessory.reachable = true;

        if (this.accessories.find(a => a.UUID === accessory.UUID)) {
            return;
        }

        this.accessories.push(accessory);

        const co2Sensor = accessory.getService(this.serviceRegistry.CarbonDioxideSensor);
        if (co2Sensor) {
            co2Sensor
                .getCharacteristic(this.characteristicRegistry.CarbonDioxideDetected)
                .on('get', callback => this.getState(callback, () => (this.carbonDioxideDetected() ? 1 : 0)));

            co2Sensor
                .getCharacteristic(this.characteristicRegistry.CarbonDioxideLevel)
                .on('get', callback => this.getState(callback, () => this.finite(this.state.co2)));
        }

        const temperatureSensor = accessory.getService(this.serviceRegistry.TemperatureSensor);
        if (temperatureSensor) {
            temperatureSensor
                .getCharacteristic(this.characteristicRegistry.CurrentTemperature)
                .on('get', callback => this.getState(callback, () => this.finite(this.state.temperature)));
        }

        const humiditySensor = accessory.getService(this.serviceRegistry.HumiditySensor);
        if (humiditySensor) {
            humiditySensor
                .getCharacteristic(this.characteristicRegistry.CurrentRelativeHumidity)
                .on('get', callback => this.getState(callback, () => this.finite(this.state.humidity)));
        }
    }

    public updateState(device: DeviceState, zone: ZoneState | undefined): void {
        if (device.model !== 'magicAir') {
            return;
        }
        this.state = device;
        this.applyState();
    }

    private applyState(): void {
        this.accessories.forEach(accessory => {
            accessory.reachable = this.reachable;

            const co2Sensor = accessory.getService(this.serviceRegistry.CarbonDioxideSensor);
            if (co2Sensor) {
                co2Sensor.updateCharacteristic(
                    this.characteristicRegistry.CarbonDioxideDetected,
                    this.carbonDioxideDetected() ? 1 : 0
                );
                co2Sensor.updateCharacteristic(
                    this.characteristicRegistry.CarbonDioxideLevel,
                    this.finite(this.state.co2)
                );
            }

            const temperatureSensor = accessory.getService(this.serviceRegistry.TemperatureSensor);
            if (temperatureSensor) {
                temperatureSensor.updateCharacteristic(
                    this.characteristicRegistry.CurrentTemperature,
                    this.finite(this.state.temperature)
                );
            }

            const humiditySensor = accessory.getService(this.serviceRegistry.HumiditySensor);
            if (humiditySensor) {
                humiditySensor.updateCharacteristic(
                    this.characteristicRegistry.CurrentRelativeHumidity,
                    this.finite(this.state.humidity)
                );
            }
        });
    }

    private carbonDioxideDetected(): boolean {
        return this.finite(this.state.co2) > this.config.co2Threshold;
    }

    private getState(callback: (err: any, value?: any) => any, getter: () => any): void {
        if (!this.reachable) {
            this.log.error(`Device ${this.name} (${this.identity}) not reachable`);
            return callback('Not reachable');
        }
        callback(null, getter());
    }
}
