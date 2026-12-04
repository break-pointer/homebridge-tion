import {BackendDevice, DeviceState, StationState} from '../backend';
import {IHomebridgeAccessory, ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {DeviceExecutor, LocalDeviceBase} from './base';

export class StationDevice extends LocalDeviceBase {
    public state: StationState;
    private readonly backlightHandled: Set<string>;

    constructor(
        device: BackendDevice,
        log: ILog,
        config: ITionPlatformConfig,
        execute: DeviceExecutor,
        services: any,
        characteristics: any
    ) {
        super(device, log, config, execute, services, characteristics);
        this.state = device.state as StationState;
        this.backlightHandled = new Set();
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

    public reconcileServices(accessory: IHomebridgeAccessory): void {
        const existing = accessory.getService(this.serviceRegistry.Switch);
        if (this.capabilities.backlight) {
            if (!existing) {
                accessory
                    .addService(this.serviceRegistry.Switch, 'Подсветка')
                    .setCharacteristic(this.characteristicRegistry.On, this.state.backlight ? 1 : 0);
            }
            if (!this.backlightHandled.has(accessory.UUID)) {
                this.backlightHandled.add(accessory.UUID);
                this.attachBacklightHandlers(accessory);
            }
        } else {
            this.backlightHandled.delete(accessory.UUID);
            if (existing && accessory.removeService) {
                accessory.removeService(existing);
            }
        }
    }

    public updateState(state: DeviceState): void {
        if (state.kind !== 'station') {
            return;
        }
        this.state = state;
        this.applyState();
    }

    private attachBacklightHandlers(accessory: IHomebridgeAccessory): void {
        const backlight = accessory.getService(this.serviceRegistry.Switch);
        if (!backlight) {
            return;
        }

        backlight
            .getCharacteristic(this.characteristicRegistry.On)
            .on('get', callback => this.getState(callback, () => (this.state.backlight ? 1 : 0)))
            .on('set', async (value, callback) => {
                const on = Boolean(value);
                try {
                    await this.execute(this.identity, {type: 'setBacklight', on});
                    this.state.backlight = on;
                    this.applyState();
                    callback();
                } catch (err) {
                    this.handleError(
                        err,
                        backlight,
                        this.characteristicRegistry.On,
                        this.state.backlight ? 1 : 0
                    );
                    callback(err.message || err);
                }
            });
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

            const backlight = accessory.getService(this.serviceRegistry.Switch);
            if (backlight) {
                backlight.updateCharacteristic(this.characteristicRegistry.On, this.state.backlight ? 1 : 0);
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

    private handleError(err: any, service: any, characteristic: any, value: string | number | boolean): void {
        this.log.error(err.message || err);
        this.rollbackCharacteristic(service, characteristic, value);
    }
}
