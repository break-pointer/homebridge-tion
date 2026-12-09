import {AccessoriesFactory} from '../src/accessories_factory';
import {BreezerDevice} from '../src/devices/breezer';
import {Co2PlusDevice} from '../src/devices/co2plus';
import {DevicesFactory} from '../src/devices/factory';
import {StationDevice} from '../src/devices/station';
import {LocalDeviceBase} from '../src/devices/base';
import {MockHomebridge, MockLog, MockPlatformConfig} from './mocks';
import {DeviceType} from '../src/local/state';
import {o2State, stationState, threeSDevice} from './local/fixtures';

const hb = new MockHomebridge();
const log = MockLog;
const services = hb.hap.Service;
const characteristics = hb.hap.Characteristic;
const config = Object.assign(new MockPlatformConfig(), {percentSpeed: false});
const controller = {
    setBreezerSettings: jest.fn().mockResolvedValue(undefined),
    setZoneMode: jest.fn().mockResolvedValue(undefined),
};
const factory = new AccessoriesFactory(log, services, characteristics, hb.platformAccessory, hb.hap.uuid.generate);

function attachAccessories(device: LocalDeviceBase) {
    const accessories = factory.createAccessories(device);
    accessories.forEach(accessory => device.addEventHandlers(accessory));
    return accessories;
}

beforeEach(() => {
    controller.setBreezerSettings.mockClear();
    controller.setZoneMode.mockClear();
});

test('breezer creates the existing services and no station backlight', () => {
    const device = new BreezerDevice(o2State, log, config, controller, services, characteristics);
    const accessories = factory.createAccessories(device);
    expect(accessories[0].getService(services.AirPurifier)).toBeDefined();
    expect(accessories[0].getService(services.FilterMaintenance)).toBeDefined();
    expect(accessories[0].getService(services.HeaterCooler)).toBeDefined();
    expect(accessories[0].getService(services.Switch)).toBeUndefined(); // O2 has no gate
    const station = new StationDevice(stationState, log, config, controller, services, characteristics);
    expect(factory.createAccessories(station)[0].getService(services.Switch)).toBeUndefined();
});

test('set handlers call the command controller', async () => {
    const localController = {
        setBreezerSettings: jest.fn().mockResolvedValue(undefined),
        setZoneMode: jest.fn().mockResolvedValue(undefined),
    };
    const localHb = new MockHomebridge();
    const device = new BreezerDevice(
        o2State,
        log,
        config,
        localController as any,
        localHb.hap.Service,
        localHb.hap.Characteristic
    );
    const [accessory] = new AccessoriesFactory(
        log,
        localHb.hap.Service,
        localHb.hap.Characteristic,
        localHb.platformAccessory,
        localHb.hap.uuid.generate
    ).createAccessories(device);
    device.addEventHandlers(accessory);
    const active = accessory
        .getService(localHb.hap.Service.AirPurifier)!
        .getCharacteristic(localHb.hap.Characteristic.Active);
    await new Promise<void>((resolve, reject) => active.events.set(0, (err: any) => (err ? reject(err) : resolve())));
    expect(localController.setBreezerSettings).toHaveBeenCalledWith(o2State, {on: false});
});

test('updateState updates characteristics and dynamic max props', () => {
    const device = new BreezerDevice(o2State, log, config, controller, services, characteristics);
    attachAccessories(device);
    device.updateState({...o2State, maxSpeed: 6, speed: 4}, undefined);
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.value).toBe(4);
    expect(speed.props.maxValue).toBe(6);
});

test('percentSpeed maps raw speed to 0..100', () => {
    const percentConfig = {...config, percentSpeed: true};
    const device = new BreezerDevice(
        {...o2State, speed: 2, maxSpeed: 4},
        log,
        percentConfig,
        controller,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...o2State, speed: 2, maxSpeed: 4}, undefined);
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.value).toBe(50);
    expect(speed.props.maxValue).toBe(100);
});

test('raw RotationSpeed never exceeds the dynamic maxSpeed', async () => {
    const device = new BreezerDevice(
        {...o2State, speed: 9, maxSpeed: 6},
        log,
        config,
        controller,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...o2State, speed: 9, maxSpeed: 6}, undefined);
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.value).toBe(6);

    await new Promise<void>((resolve, reject) => speed.events.set(9, (err: any) => (err ? reject(err) : resolve())));
    expect(controller.setBreezerSettings).toHaveBeenLastCalledWith(expect.objectContaining({mac: o2State.mac}), {
        speed: 6,
    });
});

test('NaN sensor values do not reach HomeKit', () => {
    const device = new StationDevice(
        {...stationState, co2: 800, temperature: 24, humidity: 40},
        log,
        config,
        controller,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...stationState, co2: 800, temperature: 24, humidity: 40}, undefined);
    const co2 = device.accessories[0]
        .getService(services.CarbonDioxideSensor)!
        .getCharacteristic(characteristics.CarbonDioxideLevel);
    expect(Number.isNaN(co2.value)).toBe(false);
});

test('NaN sensor readings are replaced with zero', () => {
    const device = new StationDevice(stationState, log, config, controller, services, characteristics);
    attachAccessories(device);
    device.updateState({...stationState, co2: NaN, temperature: NaN, humidity: NaN}, undefined);
    const accessory = device.accessories[0];
    expect(
        accessory.getService(services.CarbonDioxideSensor)!.getCharacteristic(characteristics.CarbonDioxideLevel).value
    ).toBe(0);
    expect(
        accessory.getService(services.TemperatureSensor)!.getCharacteristic(characteristics.CurrentTemperature).value
    ).toBe(0);
    expect(
        accessory.getService(services.HumiditySensor)!.getCharacteristic(characteristics.CurrentRelativeHumidity).value
    ).toBe(0);
});

test('every accessory shares the MAC identity and the outside sensor is separate', () => {
    const device = new BreezerDevice(o2State, log, config, controller, services, characteristics);
    const accessories = factory.createAccessories(device);
    expect(accessories).toHaveLength(2);
    expect(accessories[0].context.id).toBe('mac:aabbccddeeff');
    expect(accessories[1].context.id).toBe('mac:aabbccddeeff');
    expect(accessories[1].UUID).not.toBe(accessories[0].UUID);
});

test('non-positive maxSpeed and NaN speed are normalized for HomeKit', () => {
    const device = new BreezerDevice(
        {...o2State, speed: NaN, maxSpeed: 0},
        log,
        config,
        controller,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...o2State, speed: NaN, maxSpeed: 0}, undefined);
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.props.maxValue).toBe(1);
    expect(speed.value).toBe(1);
    expect(Number.isNaN(speed.value)).toBe(false);
});

test('filter level follows the 1.x formula and indicates replacement', () => {
    const device = new BreezerDevice(o2State, log, config, controller, services, characteristics);
    attachAccessories(device);
    device.updateState({...o2State, filterSeconds: 2000, runSeconds: 1000}, undefined);
    const filter = device.accessories[0].getService(services.FilterMaintenance)!;
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBeCloseTo(2 / 3);
    expect(filter.getCharacteristic(characteristics.FilterChangeIndication).value).toBe(0);

    device.updateState({...o2State, filterSeconds: 0, runSeconds: 1000}, undefined);
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBe(0);
    expect(filter.getCharacteristic(characteristics.FilterChangeIndication).value).toBe(1);
});

test('3S recirculation switch maps mixed and outside gates', async () => {
    const device = new BreezerDevice(threeSDevice, log, config, controller, services, characteristics);
    attachAccessories(device);
    const recirculation = device.accessories[0].getService(services.Switch)!.getCharacteristic(characteristics.On);

    device.updateState({...threeSDevice, gate: 1}, undefined);
    expect(recirculation.value).toBe(1);

    await new Promise<void>((resolve, reject) =>
        recirculation.events.set(0, (err: any) => (err ? reject(err) : resolve()))
    );
    expect(controller.setBreezerSettings).toHaveBeenLastCalledWith(expect.objectContaining({mac: threeSDevice.mac}), {
        gate: 2,
    });

    await new Promise<void>((resolve, reject) =>
        recirculation.events.set(1, (err: any) => (err ? reject(err) : resolve()))
    );
    expect(controller.setBreezerSettings).toHaveBeenLastCalledWith(expect.objectContaining({mac: threeSDevice.mac}), {
        gate: 0,
    });
});

test('heater is active only when on and not recirculating', () => {
    const device = new BreezerDevice(threeSDevice, log, config, controller, services, characteristics);
    attachAccessories(device);
    const active = () =>
        device.accessories[0].getService(services.HeaterCooler)!.getCharacteristic(characteristics.Active).value;

    device.updateState({...threeSDevice, on: true, heaterEnabled: true, gate: 2}, undefined);
    expect(active()).toBe(1);

    device.updateState({...threeSDevice, on: true, heaterEnabled: true, gate: 0}, undefined);
    expect(active()).toBe(0);

    device.updateState({...threeSDevice, on: false, heaterEnabled: true, gate: 2}, undefined);
    expect(active()).toBe(0);
});

test('DevicesFactory creates supported devices and skips unknown ones', () => {
    const devicesFactory = new DevicesFactory(log, config, services, characteristics);
    expect(devicesFactory.createDevice(o2State, controller)).toBeInstanceOf(BreezerDevice);
    expect(devicesFactory.createDevice(threeSDevice, controller)).toBeInstanceOf(BreezerDevice);
    expect(devicesFactory.createDevice(stationState, controller)).toBeInstanceOf(StationDevice);
    expect(
        devicesFactory.createDevice({...stationState, type: DeviceType.Co2Plus, model: 'co2plus'} as any, controller)
    ).toBeInstanceOf(Co2PlusDevice);
    expect(devicesFactory.createDevice({...o2State, model: 'unknown'} as any, controller)).toBeNull();
});
