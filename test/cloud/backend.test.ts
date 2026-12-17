import {
    BackendDevice,
    BackendHealth,
    BackendSnapshot,
    BreezerState,
    DeviceCommand,
    StationState,
    deviceIdentity,
} from '../../src/backend';
import {AuthRequiredError, TokenBundle} from '../../src/cloud/auth';
import {CloudBackend, CloudLifecycle} from '../../src/cloud/backend';
import {TionAuthLike} from '../../src/cloud/cloud';
import {AccessoriesFactory} from '../../src/accessories_factory';
import {DevicesFactory} from '../../src/devices/factory';
import {ILog} from '../../src/homebridge/framework';
import {MockHomebridge, MockPlatformConfig} from '../mocks';
import {runBackendContract} from '../backend/contract';

const MAC = 'aa:bb:cc:dd:ee:ff';
const MAC_ID = 'mac:aabbccddeeff';
const STATION_ID = 'id:station-1';

interface TestLog extends ILog {
    debug: jest.Mock;
    info: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
}

function makeLog(): TestLog {
    const log = jest.fn() as any;
    log.debug = jest.fn();
    log.info = jest.fn();
    log.warn = jest.fn();
    log.error = jest.fn();
    log.log = jest.fn();
    return log as TestLog;
}

function tokenBundle(userName: string): TokenBundle {
    return {
        version: 2,
        userName,
        accessToken: 'access-token-not-logged',
        renewSessionToken: 'renew-token-not-logged',
        accessExpiresAt: 2000000000,
        refreshExpiresAt: 2000000000,
        deviceKeyPem: 'unused-by-this-test',
        savedAt: '2026-12-04T00:00:00.000Z',
    };
}

function authWith(result: TokenBundle | Error): TionAuthLike {
    return {
        ensureFresh: async () => 'access-token',
        renew: async () => undefined,
        load: async () => {
            if (result instanceof Error) {
                throw result;
            }
            return result;
        },
    };
}

class FakeCloud implements CloudLifecycle {
    public start = jest.fn(async () => undefined);
    public stop = jest.fn();
    public execute = jest.fn(async (_deviceId: string, _command: DeviceCommand) => undefined);
    public snapshotValue: BackendSnapshot = {devices: []};

    private snapshotListeners: Array<(snapshot: BackendSnapshot) => void> = [];
    private healthListeners: Array<(health: BackendHealth) => void> = [];

    public async snapshot(): Promise<BackendSnapshot> {
        return this.snapshotValue;
    }

    public onSnapshot(listener: (snapshot: BackendSnapshot) => void): () => void {
        this.snapshotListeners.push(listener);
        return () => {
            const index = this.snapshotListeners.indexOf(listener);
            if (index !== -1) {
                this.snapshotListeners.splice(index, 1);
            }
        };
    }

    public onHealth(listener: (health: BackendHealth) => void): () => void {
        this.healthListeners.push(listener);
        return () => {
            const index = this.healthListeners.indexOf(listener);
            if (index !== -1) {
                this.healthListeners.splice(index, 1);
            }
        };
    }

    public emitSnapshot(snapshot: BackendSnapshot): void {
        this.snapshotValue = snapshot;
        this.snapshotListeners.forEach(listener => listener(snapshot));
    }

    public emitHealth(health: BackendHealth): void {
        this.healthListeners.forEach(listener => listener(health));
    }
}

function stationDevice(): BackendDevice {
    return {
        id: STATION_ID,
        model: 'magicAir',
        name: 'Living room',
        online: true,
        capabilities: {
            heater: false,
            flap: false,
            filter: false,
            recirculation: false,
            backlight: true,
            sound: false,
        },
        state: {kind: 'station', co2: 650, temperature: 21.5, humidity: 40, backlight: true},
    };
}

function breezer4SDevice(): BackendDevice {
    return {
        id: MAC_ID,
        mac: MAC,
        model: 'breezer4S',
        name: 'Bedroom 4S',
        online: true,
        capabilities: {
            heater: true,
            flap: true,
            filter: true,
            recirculation: true,
            backlight: true,
            sound: true,
        },
        state: {
            kind: 'breezer',
            on: true,
            speed: 3,
            maxSpeed: 6,
            tempIn: -2,
            tempOut: 20,
            targetTemp: 22,
            heaterEnabled: true,
            gate: 0,
            filterLifeLevel: 0.75,
            filterChangeIndication: false,
            backlight: true,
            sound: false,
        },
    };
}

function cloudSnapshot(): BackendSnapshot {
    return {devices: [stationDevice(), breezer4SDevice()]};
}

function delay(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
        setTimeout(resolve, ms);
    });
}

describe('CloudBackend health', () => {
    test('a missing bundle reports auth-required and never falls back to local', async () => {
        const log = makeLog();
        const cloud = new FakeCloud();
        const health: BackendHealth[] = [];
        const backend = new CloudBackend({
            log,
            auth: authWith(new AuthRequiredError('The token bundle is missing')),
            cloud,
        });
        backend.onHealth(value => health.push(value));

        try {
            await backend.start();

            expect(backend.transport).toBe('cloud');
            expect(cloud.start).toHaveBeenCalledTimes(1);
            const authRequired = health.find(value => value.state === 'auth-required');
            expect(authRequired).toBeDefined();
            expect(authRequired!.message).toMatch(/tion-login/);
        } finally {
            backend.stop();
        }
    });

    test('a cloudEmail that differs from the bundle account warns once and still runs', async () => {
        const log = makeLog();
        const cloud = new FakeCloud();
        const backend = new CloudBackend({
            log,
            auth: authWith(tokenBundle('owner@example.com')),
            cloudEmail: 'other@example.com',
            cloud,
        });

        try {
            await backend.start();

            expect(cloud.start).toHaveBeenCalledTimes(1);
            expect(log.warn).toHaveBeenCalledTimes(1);
            const warning = String(log.warn.mock.calls[0][0]);
            expect(warning).toContain('other@example.com');
            expect(warning).toContain('owner@example.com');
        } finally {
            backend.stop();
        }
    });

    test('a matching cloudEmail (case-insensitive) logs no warning', async () => {
        const log = makeLog();
        const cloud = new FakeCloud();
        const backend = new CloudBackend({
            log,
            auth: authWith(tokenBundle('owner@example.com')),
            cloudEmail: 'Owner@Example.com',
            cloud,
        });

        try {
            await backend.start();
            expect(cloud.start).toHaveBeenCalledTimes(1);
            expect(log.warn).not.toHaveBeenCalled();
        } finally {
            backend.stop();
        }
    });

    test('cloud health is forwarded to every listener', async () => {
        const cloud = new FakeCloud();
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });
        const first: BackendHealth[] = [];
        const second: BackendHealth[] = [];
        backend.onHealth(value => first.push(value));
        backend.onHealth(value => second.push(value));

        try {
            await backend.start();
            cloud.emitHealth({state: 'degraded', message: 'link lost'});

            expect(first).toEqual([{state: 'degraded', message: 'link lost'}]);
            expect(second).toEqual([{state: 'degraded', message: 'link lost'}]);
        } finally {
            backend.stop();
        }
    });
});

describe('CloudBackend snapshots and commands', () => {
    test('exposes the TionCloud snapshot unchanged with cloud capabilities', async () => {
        const snapshot = cloudSnapshot();
        const cloud = new FakeCloud();
        cloud.snapshotValue = snapshot;
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });

        try {
            await backend.start();
            const result = await backend.snapshot();

            expect(result).toBe(snapshot);
            expect(result.devices.map(device => device.id)).toEqual([STATION_ID, MAC_ID]);

            const station = result.devices[0];
            expect(station.model).toBe('magicAir');
            expect(station.capabilities.backlight).toBe(true);
            expect((station.state as StationState).backlight).toBe(true);

            const breezer = result.devices[1];
            expect(breezer.model).toBe('breezer4S');
            expect(breezer.capabilities.backlight).toBe(true);
            expect(breezer.capabilities.sound).toBe(true);
            expect((breezer.state as BreezerState).backlight).toBe(true);
            expect((breezer.state as BreezerState).sound).toBe(false);
        } finally {
            backend.stop();
        }
    });

    test('the station backlight capability yields a Switch service downstream', async () => {
        const hb = new MockHomebridge();
        const config = Object.assign(new MockPlatformConfig(), {percentSpeed: false});
        const devices = new DevicesFactory(makeLog(), config, hb.hap.Service, hb.hap.Characteristic);
        const accessories = new AccessoriesFactory(
            makeLog(),
            hb.hap.Service,
            hb.hap.Characteristic,
            hb.platformAccessory,
            hb.hap.uuid.generate
        );

        const device = devices.createDevice(stationDevice(), async () => undefined)!;
        const accessory = accessories.createAccessories(device)[0];
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            device.addEventHandlers(accessory);
            device.reconcileServices(accessory);
        } finally {
            logSpy.mockRestore();
        }

        expect(accessory.getService(hb.hap.Service.Switch)).toBeDefined();
    });

    test('the 4S backlight and sound capabilities yield distinct switches that forward commands', async () => {
        const hb = new MockHomebridge();
        const config = Object.assign(new MockPlatformConfig(), {percentSpeed: false});
        const execute = jest.fn(async () => undefined);
        const devices = new DevicesFactory(makeLog(), config, hb.hap.Service, hb.hap.Characteristic);
        const accessories = new AccessoriesFactory(
            makeLog(),
            hb.hap.Service,
            hb.hap.Characteristic,
            hb.platformAccessory,
            hb.hap.uuid.generate
        );
        const device = devices.createDevice(breezer4SDevice(), execute)!;
        const [accessory, outside] = accessories.createAccessories(device);
        device.addEventHandlers(accessory);
        device.reconcileServices(accessory);
        device.addEventHandlers(outside);
        device.reconcileServices(outside);

        const backlight = accessory.getServiceById(hb.hap.Service.Switch, 'backlight');
        const sound = accessory.getServiceById(hb.hap.Service.Switch, 'sound');
        expect(backlight).toBeDefined();
        expect(sound).toBeDefined();
        expect(backlight).not.toBe(sound);
        expect(backlight.getCharacteristic(hb.hap.Characteristic.On).value).toBe(1);
        expect(sound.getCharacteristic(hb.hap.Characteristic.On).value).toBe(0);

        // The outside-temperature accessory stays switch-free; recirculation is independent.
        expect(outside.getServiceById(hb.hap.Service.Switch, 'backlight')).toBeUndefined();
        expect(outside.getServiceById(hb.hap.Service.Switch, 'sound')).toBeUndefined();
        expect(outside.getService(hb.hap.Service.Switch)).toBeUndefined();
        const recirculation = accessory.getServiceById(hb.hap.Service.Switch, 'recirculation');
        expect(recirculation).toBeDefined();
        expect(recirculation).not.toBe(backlight);

        await new Promise<void>((resolve, reject) =>
            backlight
                .getCharacteristic(hb.hap.Characteristic.On)
                .events.set(0, (err: any) => (err ? reject(err) : resolve()))
        );
        expect(execute).toHaveBeenLastCalledWith(MAC_ID, {type: 'setBacklight', on: false});

        await new Promise<void>((resolve, reject) =>
            sound
                .getCharacteristic(hb.hap.Characteristic.On)
                .events.set(1, (err: any) => (err ? reject(err) : resolve()))
        );
        expect(execute).toHaveBeenLastCalledWith(MAC_ID, {type: 'setSound', on: true});
    });

    test('the same MAC yields the same accessory identity as the local contract', async () => {
        const identity = deviceIdentity(MAC, 'cloud-device-1');
        expect(identity).toBe(MAC_ID);

        const cloud = new FakeCloud();
        cloud.snapshotValue = cloudSnapshot();
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });

        try {
            await backend.start();
            const snapshot = await backend.snapshot();
            const breezer = snapshot.devices.find(device => device.state.kind === 'breezer');
            expect(breezer!.id).toBe(identity);
        } finally {
            backend.stop();
        }
    });

    test('execute forwards the command to TionCloud unchanged', async () => {
        const cloud = new FakeCloud();
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });
        const command: DeviceCommand = {type: 'setOnOff', on: true};

        try {
            await backend.start();
            await expect(backend.execute(MAC_ID, command)).resolves.toBeUndefined();
            expect(cloud.execute).toHaveBeenCalledWith(MAC_ID, command);
        } finally {
            backend.stop();
        }
    });

    test('execute after stop() rejects', async () => {
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud: new FakeCloud(),
        });
        await backend.start();
        backend.stop();

        await expect(backend.execute(MAC_ID, {type: 'setOnOff', on: true})).rejects.toThrow(/stopped/);
    });
});

describe('CloudBackend shutdown', () => {
    test('stop() detaches listeners and ignores late emissions', async () => {
        const cloud = new FakeCloud();
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });
        const snapshots: BackendSnapshot[] = [];
        const health: BackendHealth[] = [];
        backend.onSnapshot(value => snapshots.push(value));
        backend.onHealth(value => health.push(value));

        await backend.start();
        cloud.emitSnapshot(cloudSnapshot());
        cloud.emitHealth({state: 'degraded', message: 'link lost'});
        expect(snapshots).toHaveLength(1);
        expect(health).toHaveLength(1);

        backend.stop();
        cloud.emitSnapshot({devices: []});
        cloud.emitHealth({state: 'ok'});
        await delay(20);

        expect(snapshots).toHaveLength(1);
        expect(health).toHaveLength(1);
        expect(cloud.stop).toHaveBeenCalledTimes(1);
        expect(() => backend.stop()).not.toThrow();
    });

    test('the unsubscribe functions returned by onSnapshot/onHealth work', async () => {
        const cloud = new FakeCloud();
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });
        const snapshotListener = jest.fn();
        const healthListener = jest.fn();
        const unsubscribeSnapshot = backend.onSnapshot(snapshotListener);
        const unsubscribeHealth = backend.onHealth(healthListener);

        try {
            await backend.start();
            unsubscribeSnapshot();
            unsubscribeHealth();
            cloud.emitSnapshot(cloudSnapshot());
            cloud.emitHealth({state: 'ok'});

            expect(snapshotListener).not.toHaveBeenCalled();
            expect(healthListener).not.toHaveBeenCalled();
        } finally {
            backend.stop();
        }
    });
});

describe('CloudBackend contract', () => {
    runBackendContract(async () => {
        const cloud = new FakeCloud();
        cloud.snapshotValue = cloudSnapshot();
        const backend = new CloudBackend({
            log: makeLog(),
            auth: authWith(tokenBundle('owner@example.com')),
            cloud,
        });
        return {
            backend,
            close: () => {
                backend.stop();
            },
        };
    });
});
