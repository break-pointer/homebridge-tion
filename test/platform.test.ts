import {AccessoriesFactory} from '../src/accessories_factory';
import {BackendDevice, BackendSnapshot} from '../src/backend';
import {IHomebridgeAccessory, ILog} from '../src/homebridge/framework';
import {normalizeLocalSnapshot} from '../src/local/normalize';
import {TionPlatform} from '../src/platform';
import {o2State, stationState} from './local/fixtures';
import {FakeBackend, MockHomebridge, MockHomebridgeApi, MockPlatformAccessory, MockPlatformConfig} from './mocks';

function o2Snapshot(): BackendSnapshot {
    return normalizeLocalSnapshot({zones: [], devices: [o2State]});
}

function stationSnapshot(): BackendSnapshot {
    return normalizeLocalSnapshot({zones: [], devices: [stationState]});
}

const stationWithBacklight: BackendDevice = {
    id: 'mac:aabbccddeeff',
    mac: 'aa:bb:cc:dd:ee:ff',
    model: 'magicAir',
    name: 'MagicAir',
    online: true,
    capabilities: {heater: false, flap: false, filter: false, recirculation: false, backlight: true, sound: false},
    state: {kind: 'station', co2: 800, temperature: 24, humidity: 40, backlight: true},
};
const snapshotWithBacklightStation: BackendSnapshot = {devices: [stationWithBacklight]};

const cloud4SDevice: BackendDevice = {
    id: 'mac:aabbccddeeff',
    mac: 'aa:bb:cc:dd:ee:ff',
    model: 'breezer4S',
    name: 'Breezer 4S',
    online: true,
    capabilities: {heater: true, flap: true, filter: true, recirculation: true, backlight: true, sound: true},
    state: {
        kind: 'breezer',
        on: true,
        speed: 3,
        maxSpeed: 6,
        tempIn: -2,
        tempOut: 20,
        targetTemp: 22,
        heaterEnabled: false,
        gate: 2,
        filterLifeLevel: 0.5,
        filterChangeIndication: false,
        backlight: true,
        sound: false,
    },
};
const snapshotWith4S: BackendSnapshot = {devices: [cloud4SDevice]};

// tslint:disable-next-line:interface-name
interface MockLogger extends ILog {
    debug: jest.Mock;
    info: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    log: jest.Mock;
}

function makeLog(): MockLogger {
    return Object.assign(jest.fn(), {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        log: jest.fn(),
    }) as MockLogger;
}

function flushPromises(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

function cachedAccessory(name: string, uuid: string, serial: string): IHomebridgeAccessory {
    const accessory = new MockPlatformAccessory(name, uuid, serial) as unknown as IHomebridgeAccessory;
    accessory.context = {id: 'old-guid'};
    return accessory;
}

const activePlatforms: TionPlatform[] = [];

function setupWithBackend() {
    const log = makeLog();
    const homebridge = new MockHomebridge();
    const hbApi = new MockHomebridgeApi();
    const config = Object.assign(new MockPlatformConfig(), {percentSpeed: false, pollInterval: 10});

    const backend = new FakeBackend();
    const accessoriesFactory = new AccessoriesFactory(
        log,
        homebridge.hap.Service,
        homebridge.hap.Characteristic,
        homebridge.platformAccessory,
        homebridge.hap.uuid.generate
    );
    const platform = new TionPlatform(hbApi, config, log, backend, accessoriesFactory);

    activePlatforms.push(platform);

    return {platform, hbApi, backend, accessoriesFactory, log, homebridge, config};
}

afterEach(() => {
    activePlatforms.splice(0).forEach(platform => platform.stop());
    jest.useRealTimers();
});

describe('Tion platform on the backend interface', () => {
    test('a snapshot creates the expected accessories', async () => {
        const {hbApi, backend} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        expect(hbApi.registerPlatformAccessories).toHaveBeenCalled();
        const registered = hbApi.registerPlatformAccessories.mock.calls[0][2] as IHomebridgeAccessory[];
        expect(registered.map(accessory => accessory.context.id)).toContain('mac:aabbccddeeff');
    });

    test('repeated identical snapshots are idempotent', async () => {
        const {hbApi, backend} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        backend.emitSnapshot(o2Snapshot());
        expect(hbApi.registerPlatformAccessories).toHaveBeenCalledTimes(1);
        expect(hbApi.unregisterPlatformAccessories).not.toHaveBeenCalled();
    });

    test('the same MAC from two backends yields the same accessory UUID', async () => {
        const a = setupWithBackend();
        const b = setupWithBackend();
        a.hbApi.send('didFinishLaunching');
        b.hbApi.send('didFinishLaunching');
        await flushPromises();
        a.backend.emitSnapshot(o2Snapshot());
        b.backend.emitSnapshot(o2Snapshot());
        const aAccessories = a.hbApi.registerPlatformAccessories.mock.calls[0][2] as IHomebridgeAccessory[];
        const bAccessories = b.hbApi.registerPlatformAccessories.mock.calls[0][2] as IHomebridgeAccessory[];
        expect(aAccessories.map(accessory => accessory.UUID).sort()).toEqual(
            bAccessories.map(accessory => accessory.UUID).sort()
        );
    });

    test('a station without a backlight capability has no Switch service', async () => {
        const {hbApi, backend, homebridge} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(stationSnapshot());
        const registered = hbApi.registerPlatformAccessories.mock.calls[0][2] as IHomebridgeAccessory[];
        expect(registered[0].getService(homebridge.hap.Service.Switch)).toBeUndefined();
    });

    test('an existing backlight Switch on a local station is removed once', async () => {
        const services = new MockHomebridge().hap.Service;
        const stationAcc = cachedAccessory('MagicAir', 'uuid-station', 'AA:BB:CC:DD:EE:FF');
        stationAcc.addService(services.Switch, 'Подсветка');
        const {platform, hbApi, backend} = setupWithBackend();
        platform.loadCachedAccessory(stationAcc);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(stationSnapshot());
        backend.emitSnapshot(stationSnapshot());
        expect(stationAcc.removeService).toHaveBeenCalledTimes(1);
    });

    test('a station with a backlight capability gains a Switch service', async () => {
        const {hbApi, backend, homebridge} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(snapshotWithBacklightStation);
        const registered = hbApi.registerPlatformAccessories.mock.calls[0][2] as IHomebridgeAccessory[];
        expect(registered[0].getService(homebridge.hap.Service.Switch)).toBeDefined();
    });

    test('a cloud 4S gains backlight and sound switches and forwards their commands', async () => {
        const {hbApi, backend, homebridge} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(snapshotWith4S);

        const registered = hbApi.registerPlatformAccessories.mock.calls[0][2] as IHomebridgeAccessory[];
        const main = registered.find(accessory => accessory.getService(homebridge.hap.Service.AirPurifier))!;
        const outside = registered.find(
            accessory =>
                accessory.getService(homebridge.hap.Service.TemperatureSensor) &&
                !accessory.getService(homebridge.hap.Service.AirPurifier)
        )!;
        const switchService = homebridge.hap.Service.Switch;
        const onCharacteristic = homebridge.hap.Characteristic.On;
        const backlight = main.getServiceById(switchService, 'backlight');
        const sound = main.getServiceById(switchService, 'sound');
        expect(backlight).toBeDefined();
        expect(sound).toBeDefined();
        expect(backlight).not.toBe(sound);
        expect(backlight.getCharacteristic(onCharacteristic).value).toBe(1);
        expect(sound.getCharacteristic(onCharacteristic).value).toBe(0);

        // The outside-temperature accessory never gains the capability switches.
        expect(outside).toBeDefined();
        expect(outside.getServiceById(switchService, 'backlight')).toBeUndefined();
        expect(outside.getServiceById(switchService, 'sound')).toBeUndefined();
        expect(outside.getService(switchService)).toBeUndefined();
        const recirculation = main.getServiceById(switchService, 'recirculation');
        expect(recirculation).toBeDefined();
        expect(recirculation).not.toBe(backlight);
        expect(recirculation).not.toBe(sound);

        // A second identical snapshot must not duplicate services.
        backend.emitSnapshot(snapshotWith4S);
        expect(main.getServiceById(switchService, 'backlight')).toBe(backlight);
        expect(main.getServiceById(switchService, 'sound')).toBe(sound);

        await new Promise<void>((resolve, reject) =>
            backlight
                .getCharacteristic(onCharacteristic)
                .events.set(0, (err: any) => (err ? reject(err) : resolve()))
        );
        expect(backend.execute).toHaveBeenCalledWith('mac:aabbccddeeff', {type: 'setBacklight', on: false});

        await new Promise<void>((resolve, reject) =>
            sound.getCharacteristic(onCharacteristic).events.set(1, (err: any) => (err ? reject(err) : resolve()))
        );
        expect(backend.execute).toHaveBeenCalledWith('mac:aabbccddeeff', {type: 'setSound', on: true});
    });

    test('MAC migration re-keys both breezer accessories', async () => {
        const main = cachedAccessory('Breezer', 'uuid-main', 'AA:BB:CC:DD:EE:FF');
        const outside = cachedAccessory('Breezer', 'uuid-outside', 'AA:BB:CC:DD:EE:FF');
        const {platform, hbApi, backend} = setupWithBackend();
        platform.loadCachedAccessory(main);
        platform.loadCachedAccessory(outside);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        expect(main.context.id).toBe('mac:aabbccddeeff');
        expect(outside.context.id).toBe('mac:aabbccddeeff');
        expect(hbApi.updatePlatformAccessories).toHaveBeenCalledWith(expect.arrayContaining([main, outside]));
    });

    test('unmatched cached accessories are unregistered', async () => {
        const orphan = cachedAccessory('Old', 'uuid-old', '11:22:33:44:55:66');
        const {platform, hbApi, backend} = setupWithBackend();
        platform.loadCachedAccessory(orphan);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        expect(hbApi.unregisterPlatformAccessories).toHaveBeenCalledWith('homebridge-tion', 'Tion', [orphan]);
    });

    test('degraded health marks accessories unreachable and a snapshot restores them', async () => {
        const {platform, hbApi, backend} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        const devices = platform['devices'] as Map<string, any>;
        const breezer = Array.from(devices.values())[0];
        const accessory = breezer.accessories[0];
        expect(accessory.reachable).toBe(true);
        backend.emitHealth({state: 'degraded', message: 'timeout'});
        expect(accessory.reachable).toBe(false);
        backend.emitSnapshot(o2Snapshot());
        expect(accessory.reachable).toBe(true);
    });

    test('auth-required health logs the tion-login remedy', async () => {
        const {hbApi, backend, log} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitHealth({state: 'auth-required'});
        const message = log.error.mock.calls.map((call: any[]) => call.join(' ')).join(' ');
        expect(message).toContain('tion-login');
    });

    test('commands are forwarded to the backend', async () => {
        const {platform, hbApi, backend, homebridge} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        const devices = platform['devices'] as Map<string, any>;
        const breezer = Array.from(devices.values())[0];
        const accessory = breezer.accessories[0];
        const active = accessory
            .getService(homebridge.hap.Service.AirPurifier)
            .getCharacteristic(homebridge.hap.Characteristic.Active);
        await new Promise<void>((resolve, reject) =>
            active.events.set(0, (err: any) => (err ? reject(err) : resolve()))
        );
        expect(backend.execute).toHaveBeenCalledWith('mac:aabbccddeeff', {type: 'setOnOff', on: false});
    });

    test('a rejected command rolls the characteristic back', async () => {
        jest.useFakeTimers();
        const {platform, backend, homebridge} = setupWithBackend();
        platform.applySnapshot(o2Snapshot());
        const devices = platform['devices'] as Map<string, any>;
        const breezer = Array.from(devices.values())[0];
        const accessory = breezer.accessories[0];
        const active = accessory
            .getService(homebridge.hap.Service.AirPurifier)
            .getCharacteristic(homebridge.hap.Characteristic.Active);
        backend.execute.mockRejectedValueOnce(new Error('boom'));
        await new Promise<void>(resolve => {
            active.events.set(0, () => resolve());
        });
        jest.advanceTimersByTime(100);
        expect(active.value).toBe(1);
    });

    test('a device missing from the snapshot is unregistered', async () => {
        const {hbApi, backend} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        const replacement: BackendDevice = {...cloud4SDevice, id: 'mac:112233445566', mac: '11:22:33:44:55:66'};
        backend.emitSnapshot({devices: [replacement]});
        expect(hbApi.unregisterPlatformAccessories).toHaveBeenCalled();
    });

    test('an empty snapshot keeps accessories and marks them unreachable', async () => {
        const {platform, hbApi, backend, log} = setupWithBackend();
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot(o2Snapshot());
        const devices = platform['devices'] as Map<string, any>;
        const breezer = Array.from(devices.values())[0];
        const accessory = breezer.accessories[0];
        backend.emitSnapshot({devices: []});
        expect(hbApi.unregisterPlatformAccessories).not.toHaveBeenCalled();
        expect(devices.size).toBe(1);
        expect(accessory.reachable).toBe(false);
        const message = log.warn.mock.calls.map((call: any[]) => call.join(' ')).join(' ');
        expect(message).toContain('empty device snapshot');
        backend.emitSnapshot(o2Snapshot());
        expect(accessory.reachable).toBe(true);
    });

    test('an empty first snapshot keeps cached accessories', async () => {
        const cached = cachedAccessory('Breezer', 'uuid-main', 'AA:BB:CC:DD:EE:FF');
        const {platform, hbApi, backend} = setupWithBackend();
        platform.loadCachedAccessory(cached);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        backend.emitSnapshot({devices: []});
        expect(hbApi.unregisterPlatformAccessories).not.toHaveBeenCalled();
    });
});
