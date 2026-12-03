import {ILog, IHomebridgeAccessory, UuidGen} from './homebridge/framework';
import {LocalDeviceBase} from './devices/base';
import {BreezerDevice} from './devices/breezer';
import {StationDevice} from './devices/station';
import {Co2PlusDevice} from './devices/co2plus';

export interface IAccessoriesFactory {
    createAccessories(device: LocalDeviceBase): IHomebridgeAccessory[];
}

export class AccessoriesFactory implements IAccessoriesFactory {
    private readonly log: ILog;
    private readonly serviceRegistry: any;
    private readonly characteristicRegistry: any;
    private readonly accessoryClass: any;
    private readonly generateUuid: UuidGen;

    constructor(
        log: ILog,
        serviceRegistry: any,
        characteristicRegistry: any,
        accessoryClass: any,
        generateUuid: UuidGen
    ) {
        this.log = log;
        this.serviceRegistry = serviceRegistry;
        this.characteristicRegistry = characteristicRegistry;
        this.accessoryClass = accessoryClass;
        this.generateUuid = generateUuid;
    }

    public get services(): any {
        return this.serviceRegistry;
    }

    public get characteristics(): any {
        return this.characteristicRegistry;
    }

    public createAccessories(device: LocalDeviceBase): IHomebridgeAccessory[] {
        if (device instanceof BreezerDevice) {
            return this.createBreezerAccessories(device);
        } else if (device instanceof StationDevice) {
            return this.createStationAccessories(device);
        } else if (device instanceof Co2PlusDevice) {
            return this.createCO2PlusAccessories(device);
        } else {
            throw new Error(`Unsupported device type ${device.constructor.name}`);
        }
    }

    private createStationAccessories(device: StationDevice): IHomebridgeAccessory[] {
        const ret: IHomebridgeAccessory[] = [];
        const accessory = this.createAccessory(device.name, device.identity, device);

        accessory
            .addService(this.serviceRegistry.CarbonDioxideSensor, 'CO2')
            .setCharacteristic(this.characteristicRegistry.CarbonDioxideDetected, 0)
            .setCharacteristic(this.characteristicRegistry.CarbonDioxideLevel, 0);

        accessory
            .addService(this.serviceRegistry.TemperatureSensor, 'Температура')
            .setCharacteristic(this.characteristicRegistry.CurrentTemperature, 0);

        accessory
            .addService(this.serviceRegistry.HumiditySensor, 'Влажность')
            .setCharacteristic(this.characteristicRegistry.CurrentRelativeHumidity, 0);

        ret.push(accessory);

        return ret;
    }

    private createBreezerAccessories(device: BreezerDevice): IHomebridgeAccessory[] {
        const ret: IHomebridgeAccessory[] = [];
        const breezerAccessory = this.createAccessory(device.name, device.identity, device);

        const airPurifier = breezerAccessory
            .addService(this.serviceRegistry.AirPurifier, 'Приток')
            .setCharacteristic(this.characteristicRegistry.Active, 0)
            .setCharacteristic(this.characteristicRegistry.CurrentAirPurifierState, 0)
            .setCharacteristic(this.characteristicRegistry.TargetAirPurifierState, 1)
            .setCharacteristic(this.characteristicRegistry.RotationSpeed, 1);

        const filter = breezerAccessory
            .addService(this.serviceRegistry.FilterMaintenance, 'Фильтр')
            .setCharacteristic(this.characteristicRegistry.FilterChangeIndication, 0)
            .setCharacteristic(this.characteristicRegistry.FilterLifeLevel, 0);

        airPurifier.addLinkedService(filter);

        if (device.isAirIntakeInstalled) {
            breezerAccessory
                .addService(this.serviceRegistry.Switch, 'Рециркуляция')
                .setCharacteristic(this.characteristicRegistry.On, false);
        }

        if (device.isHeaterInstalled) {
            breezerAccessory
                .addService(this.serviceRegistry.HeaterCooler, 'Нагрев')
                .setCharacteristic(this.characteristicRegistry.Active, 0)
                .setCharacteristic(this.characteristicRegistry.CurrentHeaterCoolerState, 0)
                .setCharacteristic(this.characteristicRegistry.TargetHeaterCoolerState, 1)
                .setCharacteristic(this.characteristicRegistry.CurrentTemperature, 0)
                .setCharacteristic(this.characteristicRegistry.HeatingThresholdTemperature, 0);
        }

        ret.push(breezerAccessory);

        const tempSensorAccessory = this.createAccessory(device.name, `${device.identity}:outside_temperature`, device);

        tempSensorAccessory
            .addService(this.serviceRegistry.TemperatureSensor, 'Температура уличного воздуха')
            .setCharacteristic(this.characteristicRegistry.StatusActive, 0)
            .setCharacteristic(this.characteristicRegistry.CurrentTemperature, 0);

        ret.push(tempSensorAccessory);

        return ret;
    }

    private createCO2PlusAccessories(device: Co2PlusDevice): IHomebridgeAccessory[] {
        const ret: IHomebridgeAccessory[] = [];
        const accessory = this.createAccessory(device.name, device.identity, device);

        accessory
            .addService(this.serviceRegistry.CarbonDioxideSensor, 'CO2')
            .setCharacteristic(this.characteristicRegistry.CarbonDioxideDetected, 0)
            .setCharacteristic(this.characteristicRegistry.CarbonDioxideLevel, 0);

        accessory
            .addService(this.serviceRegistry.TemperatureSensor, 'Температура')
            .setCharacteristic(this.characteristicRegistry.CurrentTemperature, 0);

        accessory
            .addService(this.serviceRegistry.HumiditySensor, 'Влажность')
            .setCharacteristic(this.characteristicRegistry.CurrentRelativeHumidity, 0);

        ret.push(accessory);

        return ret;
    }

    private createAccessory(name: string, uuidSeed: string, device: LocalDeviceBase): IHomebridgeAccessory {
        const Accessory = this.accessoryClass;
        const accessory: IHomebridgeAccessory = new Accessory(name, this.generateUuid(uuidSeed));

        accessory.context = {
            id: device.identity,
        };

        accessory.on('identify', (paired, callback) => {
            this.log.info(`Identify ${device.identity}`);

            callback();
        });

        accessory
            .getService(this.serviceRegistry.AccessoryInformation)
            .setCharacteristic(this.characteristicRegistry.Manufacturer, 'Tion')
            .setCharacteristic(this.characteristicRegistry.Model, device.modelName)
            .setCharacteristic(this.characteristicRegistry.SerialNumber, device.mac)
            .setCharacteristic(this.characteristicRegistry.FirmwareRevision, device.firmwareRevision)
            .setCharacteristic(this.characteristicRegistry.HardwareRevision, device.hardwareRevision);

        return accessory;
    }
}
