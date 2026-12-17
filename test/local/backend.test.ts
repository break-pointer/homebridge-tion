import {BackendHealth, BackendSnapshot} from '../../src/backend';
import {ILog} from '../../src/homebridge/framework';
import {LocalBackend} from '../../src/local/backend';
import {ParsedFrame, parseFrame} from '../../src/local/protocol';
import {runBackendContract} from '../backend/contract';
import {FakeMagicAirStation} from './fake-station';
import {
    build3sPacket,
    buildZonePacket,
    firstPacket,
    lastPacket,
    Packet,
} from './fixtures';

const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;

const HASH = Buffer.from('01020304', 'hex');
const ZONE_ID = 1;
const BREEZER_ID = 'mac:aabbccddeeff';
const MAC_BYTES = Buffer.from('aabbccddeeff', 'hex');

const COMMAND_CODES = [0x4017, 0x4019, 0x401a, 0x4021, 0x4023];

const log: ILog = Object.assign(
    (..._messages: any[]) => undefined,
    {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
        log: () => undefined,
    }
);

function packets(zoneMode: number): Packet[] {
    return [
        firstPacket(4),
        buildZonePacket({name: 'Zone', hwId: ZONE_ID, mode: zoneMode}),
        build3sPacket({name: 'Breezer', mac: 'aabbccddeeff', zoneHwId: ZONE_ID, maxSpeed: 6}),
        lastPacket(4),
    ];
}

interface BackendHarness {
    backend: LocalBackend;
    fake: FakeMagicAirStation;
}

async function makeHarness(statePackets: Packet[], pollIntervalSeconds = 60, timeoutMs = 200): Promise<BackendHarness> {
    const fake = await FakeMagicAirStation.create({hash: HASH, statePackets});
    const backend = new LocalBackend({
        log,
        hash: HASH,
        stationMac: 'aa:bb:cc:dd:ee:ff',
        pollIntervalSeconds,
        timeoutMs,
        discoveryHosts: ['127.0.0.1'],
        listenPort: 0,
        stationPort: fake.port,
    });
    return {backend, fake};
}

function recordCommands(fake: FakeMagicAirStation): ParsedFrame[] {
    const frames: ParsedFrame[] = [];
    const socket = (fake as any).socket;
    socket.on('message', (data: Buffer) => {
        const frame = parseFrame(data);
        if (frame && COMMAND_CODES.indexOf(frame.frameCode) !== -1) {
            frames.push(frame);
        }
    });
    return frames;
}

async function flush(turns = 20): Promise<void> {
    for (let i = 0; i < turns; i++) {
        await new Promise<void>(resolve => {
            realSetImmediate(resolve);
        });
    }
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('Timed out waiting for condition');
        }
        await new Promise<void>(resolve => {
            realSetTimeout(resolve, 5);
        });
    }
}

afterEach(() => {
    jest.useRealTimers();
});

describe('LocalBackend polling', () => {
    test('emits a snapshot on the poll interval', async () => {
        const {backend, fake} = await makeHarness(packets(1), 5);
        const snapshots: BackendSnapshot[] = [];
        backend.onSnapshot(snapshot => snapshots.push(snapshot));
        jest.useFakeTimers();
        try {
            await backend.start();
            await waitFor(() => snapshots.length > 0);
            expect(snapshots[0].devices).toHaveLength(1);
            expect(snapshots[0].devices[0].id).toBe(BREEZER_ID);

            const emitted = snapshots.length;
            jest.advanceTimersByTime(5000);
            await waitFor(() => snapshots.length > emitted);
            expect(snapshots[snapshots.length - 1].devices[0].model).toBe('breezer3S');
        } finally {
            backend.stop();
            fake.close();
        }
    });

    test('stop() cancels the poll timer and closes the station', async () => {
        const {backend, fake} = await makeHarness(packets(1), 5);
        const snapshots: BackendSnapshot[] = [];
        backend.onSnapshot(snapshot => snapshots.push(snapshot));
        const stopSpy = jest.spyOn(require('../../src/local/station').LocalStation.prototype, 'stop');
        jest.useFakeTimers();
        try {
            await backend.start();
            await waitFor(() => snapshots.length > 0);
            expect(jest.getTimerCount()).toBeGreaterThan(0);

            backend.stop();
            expect(stopSpy).toHaveBeenCalledTimes(1);

            const emitted = snapshots.length;
            jest.advanceTimersByTime(60000);
            await flush();
            expect(snapshots.length).toBe(emitted);
            expect(() => backend.stop()).not.toThrow();
        } finally {
            stopSpy.mockRestore();
            backend.stop();
            fake.close();
        }
    });

    test('reports degraded health when discovery fails', async () => {
        const backend = new LocalBackend({
            log,
            hash: HASH,
            pollIntervalSeconds: 5,
            timeoutMs: 100,
            discoveryHosts: ['127.0.0.1'],
            listenPort: 0,
            stationPort: 9,
        });
        const health: BackendHealth[] = [];
        backend.onHealth(value => health.push(value));
        try {
            await backend.start();
            await waitFor(() => health.length > 0);
            expect(health[0].state).toBe('degraded');
        } finally {
            backend.stop();
        }
    });
});

describe('LocalBackend commands', () => {
    test('a breezer command in an auto zone sends manual mode first', async () => {
        const {backend, fake} = await makeHarness(packets(2));
        const commands = recordCommands(fake);
        try {
            await backend.start();
            await backend.execute(BREEZER_ID, {type: 'setSettings', speed: 2});

            expect(commands.map(frame => frame.frameCode)).toEqual([0x4017, 0x4023]);
            // The zone-mode body is hash(4) + hwId(4) + mode(2); manual is 1.
            expect(commands[0].body.readUInt16LE(8)).toBe(1);
        } finally {
            backend.stop();
            fake.close();
        }
    });

    test('setOnOff sends the device off frame', async () => {
        const {backend, fake} = await makeHarness(packets(1));
        const commands = recordCommands(fake);
        try {
            await backend.start();
            await backend.execute(BREEZER_ID, {type: 'setOnOff', on: false});

            expect(commands).toHaveLength(1);
            expect(commands[0].frameCode).toBe(0x401a);
            expect(commands[0].body.slice(4)).toEqual(MAC_BYTES);
        } finally {
            backend.stop();
            fake.close();
        }
    });

    test('rejects commands the local transport cannot send', async () => {
        const {backend, fake} = await makeHarness(packets(1));
        try {
            await backend.start();
            await expect(backend.execute(BREEZER_ID, {type: 'setBacklight', on: true}))
                .rejects.toThrow(/Unsupported command/);
            await expect(backend.execute(BREEZER_ID, {type: 'setSound', on: true}))
                .rejects.toThrow(/Unsupported command/);
        } finally {
            backend.stop();
            fake.close();
        }
    });
});

describe('LocalBackend contract', () => {
    runBackendContract(async () => {
        const {backend, fake} = await makeHarness(packets(1));
        return {
            backend,
            close: () => {
                backend.stop();
                fake.close();
            },
        };
    });
});
