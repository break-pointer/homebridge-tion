import {
    BackendHealth,
    BackendSnapshot,
    DeviceCommand,
    ITionBackend,
    Transport,
    deviceIdentity,
} from '../backend';
import {ILog} from '../homebridge/framework';
import {BreezerChanges, CommandSpec, buildBreezerSettings, buildDeviceOnOff, buildZoneMode} from './commands';
import {normalizeLocalSnapshot} from './normalize';
import {LocalStation} from './station';
import {DeviceState, StationSnapshot, ZoneState} from './state';

const BACKOFF_SECONDS = [1, 2, 4, 8, 16];
const SLOW_PROBE_SECONDS = 60;
const FAILURE_LIMIT = 6;

// tslint:disable-next-line:interface-name
export interface LocalBackendOptions {
    log: ILog;
    hash: Buffer;
    stationMac?: string;
    pollIntervalSeconds: number;
    timeoutMs: number;
    discoveryHosts?: string[];
    /** Test seam: LocalStation's UDP listen port (0 picks an ephemeral port). */
    listenPort?: number;
    /** Test seam: LocalStation's destination port (defaults to the protocol port). */
    stationPort?: number;
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function backoffSeconds(failures: number): number {
    if (failures >= FAILURE_LIMIT) {
        return SLOW_PROBE_SECONDS;
    }
    return BACKOFF_SECONDS[failures - 1];
}

/**
 * The local (UDP) transport. Owns the station connection, the polling loop and the
 * existing retry policy; the platform only consumes snapshots and health.
 */
export class LocalBackend implements ITionBackend {
    public readonly transport: Transport = 'local';

    private readonly log: ILog;
    private readonly hash: Buffer;
    private readonly stationMac?: string;
    private readonly pollIntervalSeconds: number;
    private readonly timeoutMs: number;
    private readonly discoveryHosts?: string[];
    private readonly listenPort?: number;
    private readonly stationPort?: number;

    private readonly snapshotListeners: Array<(snapshot: BackendSnapshot) => void>;
    private readonly healthListeners: Array<(health: BackendHealth) => void>;
    private readonly commandQueues: Map<string, Promise<void>>;

    private station?: LocalStation;
    private launchPromise?: Promise<void>;
    private started = false;
    private stopped = false;

    private pollTimer?: NodeJS.Timeout;
    private retryTimer?: NodeJS.Timeout;

    private discoveryFailures = 0;
    private stateFailures = 0;
    private stateFailureReported = false;
    private lastHealthState?: BackendHealth['state'];

    private rawSnapshot?: StationSnapshot;
    private zones = new Map<number, ZoneState>();
    private lastSnapshot?: BackendSnapshot;

    constructor(options: LocalBackendOptions) {
        this.log = options.log;
        this.hash = options.hash;
        this.stationMac = options.stationMac;
        this.pollIntervalSeconds = options.pollIntervalSeconds;
        this.timeoutMs = options.timeoutMs;
        this.discoveryHosts = options.discoveryHosts;
        this.listenPort = options.listenPort;
        this.stationPort = options.stationPort;

        this.snapshotListeners = [];
        this.healthListeners = [];
        this.commandQueues = new Map();
    }

    public async start(): Promise<void> {
        if (this.started) {
            return;
        }
        this.started = true;
        this.stopped = false;
        this.station = new LocalStation({
            log: this.log,
            hash: this.hash,
            stationMac: this.stationMac,
            timeoutMs: this.timeoutMs,
            discoveryHosts: this.discoveryHosts,
            listenPort: this.listenPort,
            stationPort: this.stationPort,
        });
        this.launchPromise = this.launch();
    }

    public stop(): void {
        this.stopped = true;
        this.stopPolling();
        this.clearRetry();
        if (this.station) {
            this.station.stop();
        }
    }

    public async snapshot(): Promise<BackendSnapshot> {
        if (this.lastSnapshot) {
            return this.lastSnapshot;
        }
        await this.ensureRawSnapshot();
        if (!this.lastSnapshot) {
            throw new Error('No station snapshot is available');
        }
        return this.lastSnapshot;
    }

    public execute(deviceId: string, command: DeviceCommand): Promise<void> {
        const previous = this.commandQueues.get(deviceId);
        const run = (): Promise<void> => this.runCommand(deviceId, command);
        const result = previous ? previous.then(run, run) : run();
        const tail = result.then(
            () => undefined,
            () => undefined
        );
        this.commandQueues.set(deviceId, tail);
        void tail.then(() => {
            if (this.commandQueues.get(deviceId) === tail) {
                this.commandQueues.delete(deviceId);
            }
        });
        return result;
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

    private async launch(): Promise<void> {
        if (this.stopped || !this.station) {
            return;
        }
        try {
            await this.station.start();
        } catch (error) {
            if (this.stopped) {
                return;
            }
            this.discoveryFailures += 1;
            const message = asError(error).message;
            this.log.error(`Failed to discover the Tion station: ${message}`);
            this.emitHealth({state: 'degraded', message});
            this.scheduleLaunchRetry();
            return;
        }

        if (this.stopped) {
            return;
        }
        this.discoveryFailures = 0;
        this.stateFailures = 0;
        this.stateFailureReported = false;
        this.clearRetry();
        await this.poll();
    }

    private poll = async (): Promise<void> => {
        if (this.stopped || !this.station) {
            return;
        }

        let raw: StationSnapshot;
        try {
            raw = await this.station.queryState();
        } catch (error) {
            this.handleStateFailure(error);
            return;
        }

        if (this.stopped) {
            return;
        }

        this.ingest(raw);
        this.stateFailures = 0;
        this.stateFailureReported = false;
        this.clearRetry();
        this.emitHealth({state: 'ok'});
        this.startPolling();
    };

    private ingest(raw: StationSnapshot): void {
        this.rawSnapshot = raw;
        this.zones = new Map();
        raw.zones.forEach(zone => this.zones.set(zone.hwId, zone));
        const snapshot = normalizeLocalSnapshot(raw);
        this.lastSnapshot = snapshot;
        this.emitSnapshot(snapshot);
    }

    private handleStateFailure(error: unknown): void {
        if (this.stopped) {
            return;
        }
        const message = asError(error).message;
        this.log.warn(`Station state query failed: ${message}`);
        this.stopPolling();
        this.stateFailures += 1;
        this.emitHealth({state: 'degraded', message});

        if (this.stateFailures >= FAILURE_LIMIT) {
            if (!this.stateFailureReported) {
                this.stateFailureReported = true;
                this.log.error(
                    'Tion station did not answer six consecutive state queries. Check the localHash ' +
                        '(run tion-local-hash), that local control is enabled in the Tion app, and the ' +
                        'network/firewall between Homebridge and the station. Probing every 60 seconds.'
                );
            }
        }

        this.scheduleRetry(() => void this.poll(), backoffSeconds(this.stateFailures));
    }

    private scheduleLaunchRetry(): void {
        this.scheduleRetry(() => void this.launch(), backoffSeconds(this.discoveryFailures));
    }

    private scheduleRetry(retry: () => void, seconds: number): void {
        if (this.stopped) {
            return;
        }
        this.clearRetry();
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.stopped) {
                return;
            }
            retry();
        }, seconds * 1000);
    }

    private clearRetry(): void {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private startPolling(): void {
        if (this.stopped || this.pollTimer) {
            return;
        }
        this.pollTimer = setInterval(() => void this.poll(), this.pollIntervalSeconds * 1000);
    }

    private stopPolling(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    private async ensureRawSnapshot(): Promise<void> {
        if (this.rawSnapshot) {
            return;
        }
        if (!this.station) {
            throw new Error('The local backend has not been started');
        }
        if (!this.station.selected && this.launchPromise) {
            await this.launchPromise;
        }
        if (this.rawSnapshot) {
            return;
        }
        const raw = await this.station.queryState();
        this.ingest(raw);
    }

    private async runCommand(deviceId: string, command: DeviceCommand): Promise<void> {
        if (this.stopped) {
            throw new Error('The local backend has been stopped');
        }
        if (command.type === 'setBacklight' || command.type === 'setSound') {
            throw new Error(`Unsupported command: ${command.type}`);
        }
        await this.ensureRawSnapshot();

        const device = this.findDevice(deviceId);
        if (!device) {
            throw new Error(`Unknown device: ${deviceId}`);
        }

        switch (command.type) {
            case 'setOnOff':
                await this.ensureManualZone(device);
                await this.send(buildDeviceOnOff(device.macBytes, command.on));
                break;
            case 'setSettings':
                if (device.model !== 'breezerO2' && device.model !== 'breezer3') {
                    throw new Error(`setSettings is not supported for ${device.model}`);
                }
                await this.ensureManualZone(device);
                await this.send(buildBreezerSettings(device, this.toBreezerChanges(command)));
                break;
            case 'setZoneMode': {
                const zone = this.zoneFor(device);
                if (!zone) {
                    throw new Error(`No zone is associated with device: ${deviceId}`);
                }
                await this.send(buildZoneMode(zone, command.mode));
                zone.mode = command.mode;
                break;
            }
        }

        if (!this.stopped) {
            await this.poll();
        }
    }

    private toBreezerChanges(command: Extract<DeviceCommand, {type: 'setSettings'}>): BreezerChanges {
        const changes: BreezerChanges = {};
        if (command.speed !== undefined) {
            changes.speed = command.speed;
        }
        if (command.targetTemp !== undefined) {
            changes.targetTemp = command.targetTemp;
        }
        if (command.heater !== undefined) {
            changes.heaterEnabled = command.heater;
        }
        if (command.gate !== undefined) {
            changes.gate = command.gate;
        }
        return changes;
    }

    private async ensureManualZone(device: DeviceState): Promise<void> {
        if (device.model !== 'breezerO2' && device.model !== 'breezer3') {
            return;
        }
        const zone = this.zoneFor(device);
        if (!zone || zone.mode !== 'auto') {
            return;
        }
        await this.send(buildZoneMode(zone, 'manual'));
        zone.mode = 'manual';
    }

    private zoneFor(device: DeviceState): ZoneState | undefined {
        return this.zones.get(device.zoneHwId);
    }

    private findDevice(deviceId: string): DeviceState | undefined {
        if (!this.rawSnapshot) {
            return undefined;
        }
        return this.rawSnapshot.devices.find(device => deviceIdentity(device.mac, undefined) === deviceId);
    }

    private async send(spec: CommandSpec): Promise<void> {
        if (this.stopped || !this.station) {
            throw new Error('The local backend has been stopped');
        }
        await this.station.sendCommand(spec.frameCode, spec.body);
    }

    private emitSnapshot(snapshot: BackendSnapshot): void {
        if (this.stopped) {
            return;
        }
        for (const listener of this.snapshotListeners) {
            try {
                listener(snapshot);
            } catch (error) {
                this.log.error(`Backend snapshot listener failed: ${asError(error).message}`);
            }
        }
    }

    private emitHealth(health: BackendHealth): void {
        if (this.stopped || this.lastHealthState === health.state) {
            return;
        }
        this.lastHealthState = health.state;
        for (const listener of this.healthListeners) {
            try {
                listener(health);
            } catch (error) {
                this.log.error(`Backend health listener failed: ${asError(error).message}`);
            }
        }
    }
}
