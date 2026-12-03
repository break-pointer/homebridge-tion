import {AccessoriesFactory} from '../src/accessories_factory';
import {DevicesFactory} from '../src/devices/factory';
import {IHomebridgeAccessory, ILog} from '../src/homebridge/framework';
import {ILocalStation} from '../src/local/station';
import {BreezerState, StationSnapshot} from '../src/local/state';
import {TionPlatform} from '../src/platform';
import {testZone, o2State, stationState} from './local/fixtures';
import {MockHomebridge, MockHomebridgeApi, MockPlatformAccessory, MockPlatformConfig} from './mocks';

const syntheticZone = {...testZone, hwId: 1};

const snapshotWithO2: StationSnapshot = {
    zones: [syntheticZone],
    devices: [o2State],
};

const snapshotWithStation: StationSnapshot = {
    zones: [syntheticZone],
    devices: [stationState],
};

interface FakeStation extends ILocalStation {
    start: jest.Mock;
    queryState: jest.Mock;
    sendCommand: jest.Mock;
    stop: jest.Mock;
}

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

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 25; i++) {
        await Promise.resolve();
    }
}

function cachedAccessory(name: string, uuid: string, serial: string): IHomebridgeAccessory {
    const accessory = new MockPlatformAccessory(name, uuid, serial) as unknown as IHomebridgeAccessory;
    accessory.context = {id: 'old-guid'};
    return accessory;
}

const activePlatforms: TionPlatform[] = [];

function setupWithFakeStation(snapshot: StationSnapshot) {
    const log = makeLog();
    const homebridge = new MockHomebridge();
    const hbApi = new MockHomebridgeApi();
    const config = Object.assign(new MockPlatformConfig(), {percentSpeed: false, pollInterval: 10});

    const station: FakeStation = {
        start: jest.fn().mockResolvedValue(undefined),
        queryState: jest.fn().mockResolvedValue(snapshot),
        sendCommand: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn(),
    };

    const devicesFactory = new DevicesFactory(
        log,
        config,
        homebridge.hap.Service,
        homebridge.hap.Characteristic
    );
    const accessoriesFactory = new AccessoriesFactory(
        log,
        homebridge.hap.Service,
        homebridge.hap.Characteristic,
        homebridge.platformAccessory,
        homebridge.hap.uuid.generate
    );
    const platform = new TionPlatform(log, hbApi, station, config, devicesFactory, accessoriesFactory);

    // Prime the platform with the snapshot so a breezer accessory exists for polling tests.
    platform['applySnapshot'](snapshot);
    const devices = platform['devices'] as Map<string, any>;
    const accessory: IHomebridgeAccessory = Array.from(devices.values())[0].accessories[0];

    activePlatforms.push(platform);

    return {platform, hbApi, station, accessory, log, homebridge, config, devicesFactory, accessoriesFactory};
}

afterEach(() => {
    activePlatforms.splice(0).forEach(platform => platform['shutdown']());
    jest.useRealTimers();
});

describe('Tion local platform', () => {
    test('init registers accessories for the snapshot', async () => {
        const {platform, hbApi, station} = setupWithFakeStation(snapshotWithO2);
        station.queryState.mockResolvedValue(snapshotWithO2);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        expect(hbApi.registerPlatformAccessories).toHaveBeenCalled();
    });

    test('MAC migration re-keys both breezer accessories', async () => {
        const main = cachedAccessory('Breezer', 'uuid-main', 'AA:BB:CC:DD:EE:FF');
        const outside = cachedAccessory('Breezer', 'uuid-outside', 'AA:BB:CC:DD:EE:FF');
        const {platform, hbApi, station} = setupWithFakeStation(snapshotWithO2);
        platform.loadCachedAccessory(main);
        platform.loadCachedAccessory(outside);
        station.queryState.mockResolvedValue(snapshotWithO2);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        expect(main.context.id).toBe('mac:aabbccddeeff');
        expect(outside.context.id).toBe('mac:aabbccddeeff');
        expect(hbApi.updatePlatformAccessories).toHaveBeenCalledWith(expect.arrayContaining([main, outside]));
    });

    test('migration removes the station backlight switch', async () => {
        const homebridge = new MockHomebridge();
        const services = homebridge.hap.Service;
        const stationAcc = cachedAccessory('MagicAir', 'uuid-station', 'AA:BB:CC:DD:EE:FF');
        stationAcc.addService(services.Switch, 'Подсветка');
        const {platform, hbApi, station} = setupWithFakeStation(snapshotWithStation);
        platform.loadCachedAccessory(stationAcc);
        station.queryState.mockResolvedValue(snapshotWithStation);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        expect(stationAcc.removeService).toHaveBeenCalled();
    });

    test('unmatched cached accessories are unregistered', async () => {
        const orphan = cachedAccessory('Old', 'uuid-old', '11:22:33:44:55:66');
        const {platform, hbApi, station} = setupWithFakeStation(snapshotWithO2);
        platform.loadCachedAccessory(orphan);
        station.queryState.mockResolvedValue(snapshotWithO2);
        hbApi.send('didFinishLaunching');
        await flushPromises();
        expect(hbApi.unregisterPlatformAccessories).toHaveBeenCalledWith('homebridge-tion', 'Tion', [orphan]);
    });

    test('query failure marks accessories unreachable and recovery clears it', async () => {
        const {platform, accessory, station} = setupWithFakeStation(snapshotWithO2);
        station.queryState.mockRejectedValueOnce(new Error('timeout'));
        await platform['poll']();
        expect(accessory.reachable).toBe(false);
        station.queryState.mockResolvedValue(snapshotWithO2);
        await platform['poll']();
        expect(accessory.reachable).toBe(true);
    });

    test('six consecutive query failures log the combined cause and keep a 60s probe', async () => {
        jest.useFakeTimers();
        const {platform, hbApi, station, log} = setupWithFakeStation(snapshotWithO2);
        station.queryState.mockRejectedValue(new Error('timeout'));
        hbApi.send('didFinishLaunching');
        for (let i = 0; i < 6; i++) {
            await flushMicrotasks();
            jest.advanceTimersByTime(60_000);
            await flushMicrotasks();
        }
        const message = log.error.mock.calls.map((call: any[]) => call.join(' ')).join(' ');
        expect(message).toContain('hash');
        expect(message).toContain('local control');
        expect(message).toContain('network');
    });

    test('manual breezer command forces an auto zone to manual first', async () => {
        const autoSnapshot = {
            ...snapshotWithO2,
            zones: [{...snapshotWithO2.zones[0], mode: 'auto' as const}],
        };
        const {platform, station} = setupWithFakeStation(autoSnapshot);
        const o2 = autoSnapshot.devices.find(d => d.model === 'breezerO2')! as BreezerState;
        await platform['setBreezerSettings'](o2, {speed: 3});
        expect(station.sendCommand.mock.calls.map(c => c[0])).toEqual([0x4017, 0x4021]);
    });

    test('a device missing from the snapshot is unregistered', async () => {
        const {platform, hbApi, station} = setupWithFakeStation(snapshotWithO2);
        // First poll creates the O2; then a snapshot without the O2 removes it.
        station.queryState
            .mockResolvedValueOnce(snapshotWithO2)
            .mockResolvedValueOnce({zones: snapshotWithO2.zones, devices: []});
        await platform['poll']();
        await platform['poll']();
        expect(hbApi.unregisterPlatformAccessories).toHaveBeenCalled();
    });

    test('an apply failure after the first poll retries and recovers', async () => {
        jest.useFakeTimers();
        const {platform, hbApi, station} = setupWithFakeStation(snapshotWithO2);
        const applySnapshot = jest.spyOn(platform as any, 'applySnapshot');
        applySnapshot.mockImplementationOnce(() => {
            throw new Error('boom');
        });
        station.queryState.mockResolvedValue(snapshotWithO2);
        hbApi.send('didFinishLaunching');
        await flushMicrotasks();
        expect(station.queryState).toHaveBeenCalledTimes(1);
        expect((platform as any).pollTimer).toBeUndefined();

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(station.queryState).toHaveBeenCalledTimes(2);
        expect((platform as any).pollTimer).toBeDefined();
    });

    test('an in-flight poll resolving after shutdown does not re-arm polling', async () => {
        jest.useFakeTimers();
        const {platform, station} = setupWithFakeStation(snapshotWithO2);
        let resolveQuery: (value: StationSnapshot) => void = () => undefined;
        station.queryState.mockImplementation(
            () =>
                new Promise<StationSnapshot>(resolve => {
                    resolveQuery = resolve;
                })
        );
        const poll = platform['poll']();
        platform['shutdown']();
        resolveQuery(snapshotWithO2);
        await poll;
        await flushMicrotasks();
        expect((platform as any).pollTimer).toBeUndefined();
        expect((platform as any).retryTimer).toBeUndefined();
    });
});
