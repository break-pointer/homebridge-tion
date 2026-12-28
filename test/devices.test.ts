import {AccessoriesFactory} from '../src/accessories_factory';
import {BackendDevice, BreezerState, StationState} from '../src/backend';
import {LocalDeviceBase} from '../src/devices/base';
import {BreezerDevice} from '../src/devices/breezer';
import {Co2PlusDevice} from '../src/devices/co2plus';
import {DevicesFactory} from '../src/devices/factory';
import {StationDevice} from '../src/devices/station';
import {normalizeLocalSnapshot} from '../src/local/normalize';
import {Co2PlusState, DeviceType} from '../src/local/state';
import {o2State, stationState, threeSDevice, testZone} from './local/fixtures';
import {MockHomebridge, MockLog, MockPlatformConfig} from './mocks';

const hb = new MockHomebridge();
const log = MockLog;
const services = hb.hap.Service;
const characteristics = hb.hap.Characteristic;
const config = Object.assign(new MockPlatformConfig(), {percentSpeed: false});

let o2Device: BackendDevice;
let o2BreezerState: BreezerState;
let threeSBackend: BackendDevice;
let threeSBreezerState: BreezerState;
let stationBackend: BackendDevice;
let stationBackendState: StationState;
let co2PlusBackend: BackendDevice;
let breezer4S: BackendDevice;

const execute = jest.fn().mockResolvedValue(undefined);
const factory = new AccessoriesFactory(log, services, characteristics, hb.platformAccessory, hb.hap.uuid.generate);

function attachAccessories(device: LocalDeviceBase) {
    const accessories = factory.createAccessories(device);
    accessories.forEach(accessory => device.addEventHandlers(accessory));
    return accessories;
}

beforeEach(() => {
    o2Device = normalizeLocalSnapshot({zones: [testZone], devices: [o2State]}).devices[0];
    o2BreezerState = o2Device.state as BreezerState;

    threeSBackend = normalizeLocalSnapshot({zones: [testZone], devices: [threeSDevice]}).devices[0];
    threeSBreezerState = threeSBackend.state as BreezerState;

    stationBackend = normalizeLocalSnapshot({zones: [testZone], devices: [stationState]}).devices[0];
    stationBackendState = stationBackend.state as StationState;

    const co2PlusLocal: Co2PlusState = {...stationState, type: DeviceType.Co2Plus, model: 'co2plus'};
    co2PlusBackend = normalizeLocalSnapshot({zones: [testZone], devices: [co2PlusLocal]}).devices[0];

    breezer4S = {
        id: 'mac:aabbccddeeff',
        mac: 'aa:bb:cc:dd:ee:ff',
        model: 'breezer4S',
        name: '4S',
        online: true,
        capabilities: {heater: true, flap: true, filter: true, recirculation: true, backlight: false, sound: false},
        state: {...o2BreezerState, gate: 2},
    };

    execute.mockClear();
});

afterEach(() => {
    jest.useRealTimers();
});

test('breezer creates the existing services and no station backlight', () => {
    const device = new BreezerDevice(o2Device, log, config, execute, services, characteristics);
    const accessories = factory.createAccessories(device);
    expect(accessories[0].getService(services.AirPurifier)).toBeDefined();
    expect(accessories[0].getService(services.FilterMaintenance)).toBeDefined();
    expect(accessories[0].getService(services.HeaterCooler)).toBeDefined();
    expect(accessories[0].getService(services.Switch)).toBeUndefined(); // O2 has no gate
    const station = new StationDevice(stationBackend, log, config, execute, services, characteristics);
    expect(factory.createAccessories(station)[0].getService(services.Switch)).toBeUndefined();
});

test('set handlers forward DeviceCommand values to the backend executor', async () => {
    const device = new BreezerDevice(o2Device, log, config, execute, services, characteristics);
    const [accessory] = factory.createAccessories(device);
    device.addEventHandlers(accessory);
    const active = accessory.getService(services.AirPurifier)!.getCharacteristic(characteristics.Active);
    await new Promise<void>((resolve, reject) => active.events.set(0, (err: any) => (err ? reject(err) : resolve())));
    expect(execute).toHaveBeenCalledWith('mac:aabbccddeeff', {type: 'setOnOff', on: false});
});

test('updateState updates characteristics and dynamic max props', () => {
    const device = new BreezerDevice(o2Device, log, config, execute, services, characteristics);
    attachAccessories(device);
    device.updateState({...o2BreezerState, maxSpeed: 6, speed: 4});
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.value).toBe(4);
    expect(speed.props.maxValue).toBe(6);
});

test('percentSpeed maps raw speed to 0..100', () => {
    const percentConfig = {...config, percentSpeed: true};
    const device = new BreezerDevice(
        {...o2Device, state: {...o2BreezerState, speed: 2, maxSpeed: 4}},
        log,
        percentConfig,
        execute,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...o2BreezerState, speed: 2, maxSpeed: 4});
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.value).toBe(50);
    expect(speed.props.maxValue).toBe(100);
});

test('raw RotationSpeed never exceeds the dynamic maxSpeed', async () => {
    const device = new BreezerDevice(
        {...o2Device, state: {...o2BreezerState, speed: 9, maxSpeed: 6}},
        log,
        config,
        execute,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...o2BreezerState, speed: 9, maxSpeed: 6});
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.value).toBe(6);

    await new Promise<void>((resolve, reject) => speed.events.set(9, (err: any) => (err ? reject(err) : resolve())));
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setSettings', speed: 6});
});

test('NaN sensor values do not reach HomeKit', () => {
    const device = new StationDevice(stationBackend, log, config, execute, services, characteristics);
    attachAccessories(device);
    device.updateState({...stationBackendState, co2: 800, temperature: 24, humidity: 40});
    const co2 = device.accessories[0]
        .getService(services.CarbonDioxideSensor)!
        .getCharacteristic(characteristics.CarbonDioxideLevel);
    expect(Number.isNaN(co2.value)).toBe(false);
});

test('NaN sensor readings are replaced with zero', () => {
    const device = new StationDevice(stationBackend, log, config, execute, services, characteristics);
    attachAccessories(device);
    device.updateState({...stationBackendState, co2: NaN, temperature: NaN, humidity: NaN});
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
    const device = new BreezerDevice(o2Device, log, config, execute, services, characteristics);
    const accessories = factory.createAccessories(device);
    expect(accessories).toHaveLength(2);
    expect(accessories[0].context.id).toBe('mac:aabbccddeeff');
    expect(accessories[1].context.id).toBe('mac:aabbccddeeff');
    expect(accessories[1].UUID).not.toBe(accessories[0].UUID);
});

test('non-positive maxSpeed and NaN speed are normalized for HomeKit', () => {
    const device = new BreezerDevice(
        {...o2Device, state: {...o2BreezerState, speed: NaN, maxSpeed: 0}},
        log,
        config,
        execute,
        services,
        characteristics
    );
    attachAccessories(device);
    device.updateState({...o2BreezerState, speed: NaN, maxSpeed: 0});
    const speed = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.RotationSpeed);
    expect(speed.props.maxValue).toBe(1);
    expect(speed.value).toBe(1);
    expect(Number.isNaN(speed.value)).toBe(false);
});

test('filter life level is scaled from the state fraction to HomeKit percent', () => {
    const device = new BreezerDevice(o2Device, log, config, execute, services, characteristics);
    attachAccessories(device);
    device.updateState({...o2BreezerState, filterLifeLevel: 2 / 3, filterChangeIndication: false});
    const filter = device.accessories[0].getService(services.FilterMaintenance)!;
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBe(67);
    expect(filter.getCharacteristic(characteristics.FilterChangeIndication).value).toBe(0);

    device.updateState({...o2BreezerState, filterLifeLevel: 92 / 180, filterChangeIndication: false});
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBe(51);

    device.updateState({...o2BreezerState, filterLifeLevel: 1, filterChangeIndication: false});
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBe(100);

    device.updateState({...o2BreezerState, filterLifeLevel: NaN, filterChangeIndication: false});
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBe(0);

    device.updateState({...o2BreezerState, filterLifeLevel: 0, filterChangeIndication: true});
    expect(filter.getCharacteristic(characteristics.FilterLifeLevel).value).toBe(0);
    expect(filter.getCharacteristic(characteristics.FilterChangeIndication).value).toBe(1);
});

test('a cloud 4S with backlight and sound gains both switches and forwards commands', async () => {
    const cloud4S: BackendDevice = {
        ...breezer4S,
        capabilities: {...breezer4S.capabilities, backlight: true, sound: true},
        state: {...(breezer4S.state as BreezerState), backlight: true, sound: false},
    };
    const device = new BreezerDevice(cloud4S, log, config, execute, services, characteristics);
    const [accessory] = factory.createAccessories(device);
    device.addEventHandlers(accessory);
    device.reconcileServices(accessory);

    const backlight = accessory.getServiceById(services.Switch, 'backlight');
    const sound = accessory.getServiceById(services.Switch, 'sound');
    expect(backlight).toBeDefined();
    expect(sound).toBeDefined();
    expect(backlight).not.toBe(sound);
    expect(backlight.getCharacteristic(characteristics.On).value).toBe(1);
    expect(sound.getCharacteristic(characteristics.On).value).toBe(0);

    // The recirculation Switch stays subtype-distinct and keeps its own handler.
    const recirculation = accessory.getServiceById(services.Switch, 'recirculation');
    expect(recirculation).toBeDefined();
    expect(recirculation.subtype).toBe('recirculation');
    expect(recirculation).not.toBe(backlight);
    await new Promise<void>((resolve, reject) =>
        recirculation.getCharacteristic(characteristics.On).events.set(0, (err: any) =>
            err ? reject(err) : resolve()
        )
    );
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setSettings', gate: 2});

    await new Promise<void>((resolve, reject) =>
        backlight.getCharacteristic(characteristics.On).events.set(0, (err: any) =>
            err ? reject(err) : resolve()
        )
    );
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setBacklight', on: false});

    await new Promise<void>((resolve, reject) =>
        sound.getCharacteristic(characteristics.On).events.set(1, (err: any) => (err ? reject(err) : resolve()))
    );
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setSound', on: true});
});

test('only the primary breezer accessory gains backlight and sound switches', () => {
    const cloud4S: BackendDevice = {
        ...breezer4S,
        capabilities: {...breezer4S.capabilities, backlight: true, sound: true},
        state: {...(breezer4S.state as BreezerState), backlight: true, sound: true},
    };
    const device = new BreezerDevice(cloud4S, log, config, execute, services, characteristics);
    const [main, outside] = factory.createAccessories(device);
    device.addEventHandlers(main);
    device.reconcileServices(main);
    device.addEventHandlers(outside);
    device.reconcileServices(outside);

    expect(main.getServiceById(services.Switch, 'backlight')).toBeDefined();
    expect(main.getServiceById(services.Switch, 'sound')).toBeDefined();
    expect(outside.getServiceById(services.Switch, 'backlight')).toBeUndefined();
    expect(outside.getServiceById(services.Switch, 'sound')).toBeUndefined();
    expect(outside.getService(services.Switch)).toBeUndefined();
});

test('an untagged cached recirculation switch is still resolved', async () => {
    const device = new BreezerDevice(threeSBackend, log, config, execute, services, characteristics);
    const [accessory] = factory.createAccessories(device);
    // Simulate a 2.x cached accessory: the recirculation Switch predates the subtype.
    const cached = accessory.getServiceById(services.Switch, 'recirculation')!;
    cached.subtype = undefined;
    device.addEventHandlers(accessory);

    const recirculation = accessory.getService(services.Switch)!;
    expect(recirculation.subtype).toBeUndefined();
    await new Promise<void>((resolve, reject) =>
        recirculation.getCharacteristic(characteristics.On).events.set(0, (err: any) =>
            err ? reject(err) : resolve()
        )
    );
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setSettings', gate: 2});
});

test('a breezer without backlight and sound capabilities has neither switch', () => {
    const device = new BreezerDevice(o2Device, log, config, execute, services, characteristics);
    const [accessory] = factory.createAccessories(device);
    device.addEventHandlers(accessory);
    device.reconcileServices(accessory);
    expect(accessory.getServiceById(services.Switch, 'backlight')).toBeUndefined();
    expect(accessory.getServiceById(services.Switch, 'sound')).toBeUndefined();
});

test('repeated reconciliation is idempotent and removes unreported switches', () => {
    const cloud4S: BackendDevice = {
        ...breezer4S,
        capabilities: {...breezer4S.capabilities, backlight: true, sound: true},
        state: {...(breezer4S.state as BreezerState), backlight: true, sound: true},
    };
    const device = new BreezerDevice(cloud4S, log, config, execute, services, characteristics);
    const [accessory] = factory.createAccessories(device);
    device.addEventHandlers(accessory);
    const addService = jest.spyOn(accessory, 'addService');

    device.reconcileServices(accessory);
    const backlight = accessory.getServiceById(services.Switch, 'backlight');
    const sound = accessory.getServiceById(services.Switch, 'sound');
    device.reconcileServices(accessory);

    expect(accessory.getServiceById(services.Switch, 'backlight')).toBe(backlight);
    expect(accessory.getServiceById(services.Switch, 'sound')).toBe(sound);
    const subtypes = addService.mock.calls.map(call => call[2]);
    expect(subtypes.filter(subtype => subtype === 'backlight')).toHaveLength(1);
    expect(subtypes.filter(subtype => subtype === 'sound')).toHaveLength(1);

    // A local device over the same cached accessory removes the cloud-only switches.
    const local = new BreezerDevice(threeSBackend, log, config, execute, services, characteristics);
    local.addEventHandlers(accessory);
    local.reconcileServices(accessory);
    expect(accessory.getServiceById(services.Switch, 'backlight')).toBeUndefined();
    expect(accessory.getServiceById(services.Switch, 'sound')).toBeUndefined();
    expect(accessory.removeService).toHaveBeenCalledWith(backlight);
    expect(accessory.removeService).toHaveBeenCalledWith(sound);
});

test('3S recirculation switch maps mixed and outside gates', async () => {
    const device = new BreezerDevice(threeSBackend, log, config, execute, services, characteristics);
    attachAccessories(device);
    const recirculation = device.accessories[0]
        .getServiceById(services.Switch, 'recirculation')!
        .getCharacteristic(characteristics.On);

    device.updateState({...threeSBreezerState, gate: 1});
    expect(recirculation.value).toBe(1);

    await new Promise<void>((resolve, reject) =>
        recirculation.events.set(0, (err: any) => (err ? reject(err) : resolve()))
    );
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setSettings', gate: 2});

    await new Promise<void>((resolve, reject) =>
        recirculation.events.set(1, (err: any) => (err ? reject(err) : resolve()))
    );
    expect(execute).toHaveBeenLastCalledWith('mac:aabbccddeeff', {type: 'setSettings', gate: 0});
});

test('heater is active only when on and not recirculating', () => {
    const device = new BreezerDevice(threeSBackend, log, config, execute, services, characteristics);
    attachAccessories(device);
    const active = () =>
        device.accessories[0].getService(services.HeaterCooler)!.getCharacteristic(characteristics.Active).value;

    device.updateState({...threeSBreezerState, on: true, heaterEnabled: true, gate: 2});
    expect(active()).toBe(1);

    device.updateState({...threeSBreezerState, on: true, heaterEnabled: true, gate: 0});
    expect(active()).toBe(0);

    device.updateState({...threeSBreezerState, on: false, heaterEnabled: true, gate: 2});
    expect(active()).toBe(0);
});

test('a rejected command rolls the characteristic back', async () => {
    jest.useFakeTimers();
    const rejected = jest.fn().mockRejectedValue(new Error('boom'));
    const device = new BreezerDevice(o2Device, log, config, rejected, services, characteristics);
    attachAccessories(device);
    const active = device.accessories[0]
        .getService(services.AirPurifier)!
        .getCharacteristic(characteristics.Active);
    await new Promise<void>(resolve => {
        active.events.set(0, () => resolve());
    });
    expect(rejected).toHaveBeenCalledWith('mac:aabbccddeeff', {type: 'setOnOff', on: false});
    jest.advanceTimersByTime(100);
    expect(active.value).toBe(1);
});

test('DevicesFactory creates supported devices and skips unknown ones', () => {
    const devicesFactory = new DevicesFactory(log, config, services, characteristics);
    expect(devicesFactory.createDevice(o2Device, execute)).toBeInstanceOf(BreezerDevice);
    expect(devicesFactory.createDevice(threeSBackend, execute)).toBeInstanceOf(BreezerDevice);
    expect(devicesFactory.createDevice(breezer4S, execute)).toBeInstanceOf(BreezerDevice);
    expect(devicesFactory.createDevice(stationBackend, execute)).toBeInstanceOf(StationDevice);
    expect(devicesFactory.createDevice(co2PlusBackend, execute)).toBeInstanceOf(Co2PlusDevice);
    expect(devicesFactory.createDevice({...o2Device, model: 'unknown'} as any, execute)).toBeNull();
});
