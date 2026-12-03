import {IHomebridgeAccessory, ILog} from '../homebridge/framework';
import {ITionPlatformConfig} from '../platform_config';
import {BreezerState, DeviceState, ZoneState} from '../local/state';
import {ICommandController, LocalDeviceBase} from './base';

const FILTER_REPLACEMENT_THRESHOLD = 0.05;
const MAX_TARGET_TEMPERATURE = 30;

export class BreezerDevice extends LocalDeviceBase {
    public state: BreezerState;
    public zone: ZoneState | undefined;

    constructor(
        state: BreezerState,
        log: ILog,
        config: ITionPlatformConfig,
        controller: ICommandController,
        services: any,
        characteristics: any
    ) {
        super(state, log, config, controller, services, characteristics);
        this.state = state;
        this.zone = undefined;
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
                        await this.controller.setBreezerSettings(this.state, {on});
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
                        await this.controller.setBreezerSettings(this.state, {speed});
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
                        await this.controller.setBreezerSettings(this.state, {heaterEnabled});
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
                        await this.controller.setBreezerSettings(this.state, {targetTemp});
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
                        await this.controller.setBreezerSettings(this.state, {gate});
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

    public updateState(device: DeviceState, zone: ZoneState | undefined): void {
        if (device.model !== 'breezerO2' && device.model !== 'breezer3') {
            return;
        }
        this.state = device;
        this.zone = zone;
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
        return this.state.model === 'breezer3' && this.state.gate !== undefined && this.state.gate !== 2;
    }

    private isHeaterActive(): boolean {
        return this.state.on && this.state.heaterEnabled && !this.isRecirculationOn();
    }

    private filterLifeLevel(): number {
        const total = this.state.filterSeconds + this.state.runSeconds;
        if (total <= 0) {
            return 0;
        }
        return Math.min(1, Math.max(0, this.state.filterSeconds / total));
    }

    private filterChangeIndication(): boolean {
        return this.state.filterSeconds <= 0 || this.filterLifeLevel() <= FILTER_REPLACEMENT_THRESHOLD;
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
