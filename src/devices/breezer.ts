import {BackendDevice, BreezerState, DeviceState} from '../backend';
import {IHomebridgeAccessory, ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {DeviceExecutor, LocalDeviceBase} from './base';

const MAX_TARGET_TEMPERATURE = 30;

export class BreezerDevice extends LocalDeviceBase {
    public state: BreezerState;

    constructor(
        device: BackendDevice,
        log: ILog,
        config: ITionPlatformConfig,
        execute: DeviceExecutor,
        services: any,
        characteristics: any
    ) {
        super(device, log, config, execute, services, characteristics);
        this.state = device.state as BreezerState;
    }

    public addEventHandlers(accessory: IHomebridgeAccessory): void {
        accessory.reachable = true;

        if (this.accessories.find(a => a.UUID === accessory.UUID)) {
            return;
        }

        this.accessories.push(accessory);

        const airPurifier = accessory.getService(this.serviceRegistry.AirPurifier);
        if (airPurifier) {
            airPurifier
                .getCharacteristic(this.characteristicRegistry.Active)
                .on('get', callback => this.getState(callback, () => (this.state.on ? 1 : 0)))
                .on('set', async (value, callback) => {
                    const on = Boolean(value);
                    try {
                        await this.execute(this.identity, {type: 'setOnOff', on});
                        this.state.on = on;
                        this.applyState();
                        callback();
                    } catch (err) {
                        this.handleError(err, airPurifier, this.characteristicRegistry.Active, this.state.on ? 1 : 0);
                        callback(err.message || err);
                    }
                });

            airPurifier
                .getCharacteristic(this.characteristicRegistry.CurrentAirPurifierState)
                .on('get', callback => this.getState(callback, () => (this.state.on ? 2 : 0)));

            airPurifier
                .getCharacteristic(this.characteristicRegistry.TargetAirPurifierState)
                .setProps({
                    minValue: 0,
                    maxValue: 1,
                    validValues: [1],
                })
                .on('get', callback => this.getState(callback, () => 1));

            airPurifier
                .getCharacteristic(this.characteristicRegistry.RotationSpeed)
                .on('get', callback => this.getState(callback, () => this.toHomekitSpeed(this.state.speed)))
                .on('set', async (value, callback) => {
                    const speed = this.toRawSpeed(Number(value));
                    try {
                        await this.execute(this.identity, {type: 'setSettings', speed});
                        this.state.speed = speed;
                        this.applyState();
                        callback();
                    } catch (err) {
                        this.handleError(
                            err,
                            airPurifier,
                            this.characteristicRegistry.RotationSpeed,
                            this.toHomekitSpeed(this.state.speed)
                        );
                        callback(err.message || err);
                    }
                });
        }

        const filter = accessory.getService(this.serviceRegistry.FilterMaintenance);
        if (filter) {
            filter
                .getCharacteristic(this.characteristicRegistry.FilterChangeIndication)
                .on('get', callback => this.getState(callback, () => (this.filterChangeIndication() ? 1 : 0)));

            filter
                .getCharacteristic(this.characteristicRegistry.FilterLifeLevel)
                .on('get', callback => this.getState(callback, () => this.filterLifeLevel()));
        }

        const heater = accessory.getService(this.serviceRegistry.HeaterCooler);
        if (heater) {
            heater
                .getCharacteristic(this.characteristicRegistry.Active)
                .on('get', callback => this.getState(callback, () => (this.isHeaterActive() ? 1 : 0)))
                .on('set', async (value, callback) => {
                    if (!this.state.on || this.isRecirculationOn()) {
                        this.rollbackCharacteristic(
                            heater,
                            this.characteristicRegistry.Active,
                            this.isHeaterActive() ? 1 : 0
                        );
                        return callback();
                    }
                    const heaterEnabled = Boolean(value);
                    try {
                        await this.execute(this.identity, {type: 'setSettings', heater: heaterEnabled});
                        this.state.heaterEnabled = heaterEnabled;
                        this.applyState();
                        callback();
                    } catch (err) {
                        this.handleError(
                            err,
                            heater,
                            this.characteristicRegistry.Active,
                            this.isHeaterActive() ? 1 : 0
                        );
                        callback(err.message || err);
                    }
                });

            heater
                .getCharacteristic(this.characteristicRegistry.CurrentHeaterCoolerState)
                .on('get', callback => this.getState(callback, () => (this.isHeaterActive() ? 2 : 0)));

            heater
                .getCharacteristic(this.characteristicRegistry.TargetHeaterCoolerState)
                .setProps({
                    minValue: 0,
                    maxValue: 2,
                    validValues: [1],
                })
                .on('get', callback => this.getState(callback, () => 1));

            heater
                .getCharacteristic(this.characteristicRegistry.CurrentTemperature)
                .on('get', callback => this.getState(callback, () => this.finite(this.state.tempOut)));

            heater
                .getCharacteristic(this.characteristicRegistry.HeatingThresholdTemperature)
                .setProps({
                    minValue: 0,
                    maxValue: MAX_TARGET_TEMPERATURE,
                    minStep: 1,
                })
                .on('get', callback => this.getState(callback, () => this.state.targetTemp))
                .on('set', async (value, callback) => {
                    if (!this.state.on || this.isRecirculationOn()) {
                        this.rollbackCharacteristic(
                            heater,
                            this.characteristicRegistry.HeatingThresholdTemperature,
                            this.state.targetTemp
                        );
                        return callback();
                    }
                    const targetTemp = Number(value);
                    try {
                        await this.execute(this.identity, {type: 'setSettings', targetTemp});
                        this.state.targetTemp = targetTemp;
                        this.applyState();
                        callback();
                    } catch (err) {
                        this.handleError(
                            err,
                            heater,
                            this.characteristicRegistry.HeatingThresholdTemperature,
                            this.state.targetTemp
                        );
                        callback(err.message || err);
                    }
                });
        }

        const outsideTemperature = accessory.getService(this.serviceRegistry.TemperatureSensor);
        if (outsideTemperature) {
            outsideTemperature
                .getCharacteristic(this.characteristicRegistry.StatusActive)
                .on('get', callback => this.getState(callback, () => (this.state.on ? 1 : 0)));

            outsideTemperature
                .getCharacteristic(this.characteristicRegistry.CurrentTemperature)
                .setProps({
                    minValue: -100,
                    maxValue: 100,
                })
                .on('get', callback => this.getState(callback, () => this.finite(this.state.tempIn)));
        }

        const recirculation = accessory.getService(this.serviceRegistry.Switch);
        if (recirculation) {
            recirculation
                .getCharacteristic(this.characteristicRegistry.On)
                .on('get', callback => this.getState(callback, () => (this.isRecirculationOn() ? 1 : 0)))
                .on('set', async (value, callback) => {
                    const gate = value ? 0 : 2;
                    try {
                        await this.execute(this.identity, {type: 'setSettings', gate});
                        this.state.gate = gate;
                        this.applyState();
                        callback();
                    } catch (err) {
                        this.handleError(
                            err,
                            recirculation,
                            this.characteristicRegistry.On,
                            this.isRecirculationOn() ? 1 : 0
                        );
                        callback(err.message || err);
                    }
                });
        }
    }

    public updateState(state: DeviceState): void {
        if (state.kind !== 'breezer') {
            return;
        }
        this.state = state;
        this.applyState();
    }

    private applyState(): void {
        this.accessories.forEach(accessory => {
            accessory.reachable = this.reachable;

            const airPurifier = accessory.getService(this.serviceRegistry.AirPurifier);
            if (airPurifier) {
                const rotationSpeed = airPurifier.getCharacteristic(this.characteristicRegistry.RotationSpeed);
                if (this.config.percentSpeed) {
                    rotationSpeed.setProps({minValue: 0, maxValue: 100, minStep: 1});
                } else {
                    rotationSpeed.setProps({minValue: 1, maxValue: this.effectiveMaxSpeed(), minStep: 1});
                }

                airPurifier.updateCharacteristic(this.characteristicRegistry.Active, this.state.on ? 1 : 0);
                airPurifier.updateCharacteristic(
                    this.characteristicRegistry.CurrentAirPurifierState,
                    this.state.on ? 2 : 0
                );
                airPurifier.updateCharacteristic(this.characteristicRegistry.TargetAirPurifierState, 1);
                airPurifier.updateCharacteristic(
                    this.characteristicRegistry.RotationSpeed,
                    this.toHomekitSpeed(this.state.speed)
                );
            }

            const filter = accessory.getService(this.serviceRegistry.FilterMaintenance);
            if (filter) {
                filter.updateCharacteristic(
                    this.characteristicRegistry.FilterChangeIndication,
                    this.filterChangeIndication() ? 1 : 0
                );
                filter.updateCharacteristic(this.characteristicRegistry.FilterLifeLevel, this.filterLifeLevel());
            }

            const heater = accessory.getService(this.serviceRegistry.HeaterCooler);
            if (heater) {
                heater.updateCharacteristic(this.characteristicRegistry.Active, this.isHeaterActive() ? 1 : 0);
                heater.updateCharacteristic(
                    this.characteristicRegistry.CurrentHeaterCoolerState,
                    this.isHeaterActive() ? 2 : 0
                );
                heater.updateCharacteristic(this.characteristicRegistry.TargetHeaterCoolerState, 1);
                heater.updateCharacteristic(
                    this.characteristicRegistry.CurrentTemperature,
                    this.finite(this.state.tempOut)
                );
                heater.updateCharacteristic(
                    this.characteristicRegistry.HeatingThresholdTemperature,
                    this.state.targetTemp
                );
            }

            const outsideTemperature = accessory.getService(this.serviceRegistry.TemperatureSensor);
            if (outsideTemperature) {
                outsideTemperature.updateCharacteristic(
                    this.characteristicRegistry.StatusActive,
                    this.state.on ? 1 : 0
                );
                outsideTemperature.updateCharacteristic(
                    this.characteristicRegistry.CurrentTemperature,
                    this.finite(this.state.tempIn)
                );
            }

            const recirculation = accessory.getService(this.serviceRegistry.Switch);
            if (recirculation) {
                recirculation.updateCharacteristic(this.characteristicRegistry.On, this.isRecirculationOn() ? 1 : 0);
            }
        });
    }

    private isRecirculationOn(): boolean {
        return this.capabilities.recirculation && this.state.gate !== undefined && this.state.gate !== 2;
    }

    private isHeaterActive(): boolean {
        return this.state.on && this.state.heaterEnabled && !this.isRecirculationOn();
    }

    private filterLifeLevel(): number {
        return this.finite(this.state.filterLifeLevel);
    }

    private filterChangeIndication(): boolean {
        return Boolean(this.state.filterChangeIndication);
    }

    private effectiveMaxSpeed(): number {
        const maxSpeed = this.finite(this.state.maxSpeed);
        return maxSpeed > 0 ? maxSpeed : 1;
    }

    private toHomekitSpeed(rawSpeed: number): number {
        const speed = Math.round(this.finite(rawSpeed));
        const maxSpeed = this.effectiveMaxSpeed();
        const clamped = Math.min(maxSpeed, Math.max(1, speed));
        if (!this.config.percentSpeed) {
            return clamped;
        }
        return Math.round((clamped / maxSpeed) * 100);
    }

    private toRawSpeed(homekitSpeed: number): number {
        const requested = this.finite(homekitSpeed);
        const maxSpeed = this.effectiveMaxSpeed();
        if (!this.config.percentSpeed) {
            return Math.min(maxSpeed, Math.max(1, Math.round(requested)));
        }
        return Math.min(maxSpeed, Math.max(1, Math.round((requested / 100) * maxSpeed)));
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
