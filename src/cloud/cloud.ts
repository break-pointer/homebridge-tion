/**
 * TionCloud: the live lifecycle of a Tion MagicAir 4 account.
 *
 * `start()` loads the device profiles and the account structure over gRPC-Web,
 * selects one location, opens the NATS push channel with the location's
 * `wstoken`, subscribes to device reports and location events, queries every
 * supported device and emits the first snapshot. A 60 s refresh re-reads the
 * structure so online flags and room membership stay current. Commands publish
 * only the changed datapoints and wait up to 10 s for the matching `dpu`
 * answer; a manual breezer command first disables the room's auto mode while
 * preserving its speed limits and target. A dropped NATS channel is recreated
 * with a 1/2/4/8/16/32/60 s backoff and devices are marked offline after a
 * 60 s grace period.
 *
 * The lifecycle follows the cloud design §6.6 and the reference
 * `vaproloff/tion_home_assistant` 2026.11.0 (`api/cloud.py`,
 * `api/datapoints.py`, `api/structure.py`).
 */

import {BackendDevice, BackendHealth, BackendSnapshot, DeviceCommand, deviceIdentity} from '../backend';
import {ILog} from '../homebridge/framework';
import {AuthRequiredError, TokenBundle} from './auth';
import {commandId, decodeDatapointValue, DpUpdate, SERVICE_STATE, SERVICE_UPDATE, subjectHelpers} from './datapoints';
import {loadDeviceKey} from './device_key';
import {NatsConnectOptions} from './nats';
import {DPAccess, decodeDeviceProfiles, DeviceProfile} from './profiles';
import {ProtoReader, ProtoWriter, WireType} from './protobuf';
import {
    AutoControlParams,
    CloudDevice,
    CloudLocation,
    decodeStructure,
    encodeAutoControlParams,
    findProfile,
} from './structure';
import {UnaryOptions} from './transport';
import {breezerCommand, DeviceData, productModel, stationCommand, toBackendDevice} from './views';

const PROFILES_SERVICE = 'api.v1.device.profile.DeviceProfileLookupService';
const PROFILES_METHOD = 'GetDeviceProfiles';
const LOCATION_READER_SERVICE = 'api.v1.scheme.location.LocationServiceReader';
const STRUCTURE_METHOD = 'GetFullStructureLocations';
const ROOM_WRITER_SERVICE = 'api.v1.scheme.room.RoomServiceWriter';
const AUTO_CONTROL_METHOD = 'SetAutoControlParams';

const NATS_USER_PREFIX = 'mapp';
const DEFAULT_REFRESH_INTERVAL_MS = 60000;
const COMMAND_TIMEOUT_MS = 10000;
const GRACE_MS = 60000;
const STRUCTURE_REFRESH_DELAY_MS = 5000;
const BACKOFF_SECONDS = [1, 2, 4, 8, 16, 32, 60];

/** The subset of `TionAuth` the cloud lifecycle needs; never modified here. */
// tslint:disable-next-line:interface-name
export interface TionAuthLike {
    /** Return a usable access token, renewing it when near expiry. */
    ensureFresh(): Promise<string>;
    /** Re-read the token bundle; also heals a session replaced by `tion-login`. */
    load(): Promise<TokenBundle>;
}

/** The gRPC-Web transport surface used by the lifecycle. */
// tslint:disable-next-line:interface-name
export interface TionCloudTransport {
    unary(method: string, request: Buffer, options?: UnaryOptions): Promise<Buffer>;
    /** Latest server clock reading in milliseconds, when a response carried one. */
    serverTimeMs?(): number | undefined;
}

/** The NATS surface the lifecycle drives; `NatsClient` satisfies it. */
// tslint:disable-next-line:interface-name
export interface CloudNats {
    connect(options: NatsConnectOptions): Promise<void>;
    subscribe(subject: string): void;
    unsubscribe(subject: string): void;
    publish(subject: string, payload: Buffer): void;
    close(): void;
}

export type CloudNatsFactory = () => CloudNats;

// tslint:disable-next-line:interface-name
export interface TionCloudOptions {
    log: ILog;
    auth: TionAuthLike;
    transport: TionCloudTransport;
    natsFactory: CloudNatsFactory;
    /** Selects the location by name; optional when the account has one location. */
    homeName?: string;
    refreshIntervalMs?: number;
    /** Wall clock in milliseconds; injectable for tests. Defaults to `Date.now`. */
    now?: () => number;
}

/** The account has no matching location, or several without a chosen name. */
export class CloudLocationError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'CloudLocationError';
        Object.setPrototypeOf(this, CloudLocationError.prototype);
    }
}

/** A command could not be delivered or the device refused it. */
export class CloudCommandError extends Error {
    public readonly code?: number;

    public constructor(message: string, code?: number) {
        super(message);
        this.name = 'CloudCommandError';
        if (code !== undefined) {
            this.code = code;
        }
        Object.setPrototypeOf(this, CloudCommandError.prototype);
    }
}

/** A device did not answer a command within 10 seconds. */
export class CloudCommandTimeoutError extends CloudCommandError {
    public constructor(message: string) {
        super(message);
        this.name = 'CloudCommandTimeoutError';
        Object.setPrototypeOf(this, CloudCommandTimeoutError.prototype);
    }
}

// tslint:disable-next-line:interface-name
interface StateReport {
    deviceId: string;
    originalCommandId: number;
    values: Buffer[];
}

// tslint:disable-next-line:interface-name
interface UpdateResponse {
    originalCommandId: number;
    success: boolean;
    errorCode: number;
    errorMessage: string;
    values: Buffer[];
}

// tslint:disable-next-line:interface-name
interface PendingCommand {
    resolve: (value: UpdateResponse) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export class TionCloud {
    private readonly log: ILog;
    private readonly auth: TionAuthLike;
    private readonly transport: TionCloudTransport;
    private readonly natsFactory: CloudNatsFactory;
    private readonly homeName?: string;
    private readonly refreshIntervalMs: number;
    private readonly now: () => number;

    private readonly snapshotListeners: Array<(snapshot: BackendSnapshot) => void> = [];
    private readonly healthListeners: Array<(health: BackendHealth) => void> = [];
    private readonly commandQueues = new Map<string, Promise<void>>();
    private readonly pendingCommands = new Map<number, PendingCommand>();
    private readonly profilesRetried = new Set<string>();

    private profiles = new Map<string, DeviceProfile>();
    private location?: CloudLocation;
    private locationId?: string;
    private nats?: CloudNats;
    private currentAttempt?: object;
    private dps = new Map<string, Map<string, unknown>>();
    private readonly subscribedSubjects = new Set<string>();

    private started = false;
    private stopped = false;
    private connected = false;
    private graceExpired = false;
    private refreshing = false;
    private reconnectAttempt = 0;
    private lastSnapshot?: BackendSnapshot;
    private lastHealthState?: BackendHealth['state'];

    private refreshTimer?: NodeJS.Timeout;
    private reconnectTimer?: NodeJS.Timeout;
    private graceTimer?: NodeJS.Timeout;
    private structureTimer?: NodeJS.Timeout;

    public constructor(options: TionCloudOptions) {
        this.log = options.log;
        this.auth = options.auth;
        this.transport = options.transport;
        this.natsFactory = options.natsFactory;
        this.homeName = options.homeName;
        this.refreshIntervalMs =
            options.refreshIntervalMs === undefined ? DEFAULT_REFRESH_INTERVAL_MS : options.refreshIntervalMs;
        this.now = options.now === undefined ? Date.now : options.now;
    }

    /**
     * Launch the cloud: run the first connection attempt. On success the first
     * snapshot is emitted and the refresh timer starts; on failure the backend
     * reports its health and schedules a retry, so `start()` resolves once the
     * backend is launched, not once it is connected.
     */
    public async start(): Promise<void> {
        if (this.started) {
            return;
        }
        this.started = true;
        this.stopped = false;
        try {
            await this.connectOnce();
        } catch (error) {
            if (this.stopped) {
                return;
            }
            const failure = asError(error);
            if (failure instanceof CloudLocationError) {
                // A configuration error; retrying cannot fix it, so surface it.
                throw failure;
            }
            this.reportConnectionFailure(failure);
            this.scheduleReconnect();
        }
    }

    /** Clear timers, close NATS and ignore any late callback. */
    public stop(): void {
        this.stopped = true;
        this.stopRefreshTimer();
        this.stopStructureTimer();
        this.clearReconnect();
        this.clearGrace();
        this.failPendingCommands(new CloudCommandError('The Tion cloud has been stopped'));
        const nats = this.nats;
        this.nats = undefined;
        this.currentAttempt = undefined;
        if (nats !== undefined) {
            nats.close();
        }
        this.connected = false;
    }

    public async snapshot(): Promise<BackendSnapshot> {
        return this.lastSnapshot === undefined ? {devices: []} : this.lastSnapshot;
    }

    /** Serialize commands per device so a second command waits for the first. */
    public execute(deviceId: string, command: DeviceCommand): Promise<void> {
        const previous = this.commandQueues.get(deviceId);
        const run = (): Promise<void> => this.runCommand(deviceId, command);
        const result = previous === undefined ? run() : previous.then(run, run);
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

    private async tryConnect(): Promise<void> {
        if (this.stopped) {
            return;
        }
        try {
            await this.connectOnce();
        } catch (error) {
            if (this.stopped) {
                return;
            }
            this.reportConnectionFailure(asError(error));
            this.scheduleReconnect();
        }
    }

    private reportConnectionFailure(error: Error): void {
        if (error instanceof AuthRequiredError) {
            this.log.warn(`Tion cloud authentication is required: ${error.message}`);
            this.emitHealth({state: 'auth-required', message: error.message});
            return;
        }
        this.log.warn(`Tion cloud connection failed: ${error.message}`);
        this.emitHealth({state: 'degraded', message: error.message});
    }

    private async connectOnce(): Promise<void> {
        const bundle = await this.auth.load();
        const accessToken = await this.auth.ensureFresh();
        const keyId = loadDeviceKey(bundle.deviceKeyPem).keyId;

        const profilesBody = await this.transport.unary(
            `${PROFILES_SERVICE}/${PROFILES_METHOD}`,
            Buffer.alloc(0),
            {token: accessToken}
        );
        this.setProfiles(profilesBody);

        const structureBody = await this.transport.unary(
            `${LOCATION_READER_SERVICE}/${STRUCTURE_METHOD}`,
            Buffer.alloc(0),
            {token: accessToken}
        );
        const locations = decodeStructure(structureBody, this.profiles);
        const location = this.selectLocation(locations);
        const locationId = readLocationIds(structureBody).get(location.sid);

        const attempt = {};
        const nats = this.natsFactory();
        await nats.connect({
            user: NATS_USER_PREFIX + keyId,
            authToken: `${accessToken}:${location.wstoken}`,
            onMessage: (subject, payload) => this.handleMessage(subject, payload),
            onDisconnect: error => this.handleDisconnect(attempt, error),
        });
        if (this.stopped) {
            nats.close();
            return;
        }

        this.currentAttempt = attempt;
        this.nats = nats;
        this.location = location;
        this.locationId = locationId;
        this.subscribedSubjects.clear();

        this.syncSubscriptions(location, nats);
        this.queryAll();

        this.connected = true;
        this.graceExpired = false;
        this.reconnectAttempt = 0;
        this.clearGrace();
        this.emitSnapshot(this.buildSnapshot());
        this.emitHealth({state: 'ok'});
        this.startRefreshTimer();
    }

    private handleDisconnect(attempt: object, error?: Error): void {
        if (this.stopped || attempt !== this.currentAttempt) {
            this.log.debug('Ignoring a stale NATS disconnect');
            return;
        }
        this.nats = undefined;
        this.currentAttempt = undefined;
        this.connected = false;
        this.graceExpired = false;
        this.stopRefreshTimer();
        const message = error === undefined ? 'NATS connection lost' : error.message;
        this.log.warn(`Tion live channel lost: ${message}`);
        this.emitHealth({state: 'degraded', message});
        this.failPendingCommands(new CloudCommandError('Tion live channel lost'));
        this.startGrace();
        this.scheduleReconnect();
    }

    private async refresh(): Promise<void> {
        const location = this.location;
        const nats = this.nats;
        if (this.stopped || this.refreshing || location === undefined || nats === undefined) {
            return;
        }
        this.refreshing = true;
        try {
            const accessToken = await this.auth.ensureFresh();
            const structureBody = await this.transport.unary(
                `${LOCATION_READER_SERVICE}/${STRUCTURE_METHOD}`,
                Buffer.alloc(0),
                {token: accessToken}
            );
            let locations = decodeStructure(structureBody, this.profiles);
            const freshProfiles = this.unknownProfileIds(locations);
            if (freshProfiles.length > 0) {
                const profilesBody = await this.transport.unary(
                    `${PROFILES_SERVICE}/${PROFILES_METHOD}`,
                    Buffer.alloc(0),
                    {token: accessToken}
                );
                this.setProfiles(profilesBody);
                freshProfiles.forEach(id => this.profilesRetried.add(id));
                locations = decodeStructure(structureBody, this.profiles);
            }

            const fresh = locations.find(item => item.sid === location.sid);
            if (fresh === undefined) {
                this.log.warn(`Cloud refresh: location ${location.sid} is no longer in the account`);
                return;
            }
            this.location = fresh;
            this.syncSubscriptions(fresh, nats);
            this.queryAll();
            this.emitSnapshot(this.buildSnapshot());
        } catch (error) {
            this.log.warn(`Cloud refresh failed: ${asError(error).message}`);
        } finally {
            this.refreshing = false;
        }
    }

    private unknownProfileIds(locations: CloudLocation[]): string[] {
        const unknown: string[] = [];
        for (const location of locations) {
            for (const device of location.devices) {
                const unknownProfile =
                    device.profileId !== '' &&
                    !this.profiles.has(device.profileId) &&
                    !this.profilesRetried.has(device.profileId);
                if (unknownProfile) {
                    unknown.push(device.profileId);
                }
            }
        }
        return unknown;
    }

    private syncSubscriptions(location: CloudLocation, nats: CloudNats): void {
        // The cloud is scoped to one location, so the subject set is stable; a
        // new connection starts from an empty set and re-subscribes everything.
        const subjects = [subjectHelpers.deviceReports(location.sid), subjectHelpers.locationEvents(location.sid)];
        for (const subject of subjects) {
            if (this.subscribedSubjects.has(subject)) {
                continue;
            }
            nats.subscribe(subject);
            this.subscribedSubjects.add(subject);
        }
    }

    private queryAll(): void {
        const location = this.location;
        const nats = this.nats;
        if (location === undefined || nats === undefined) {
            return;
        }
        for (const device of location.devices) {
            const profile = this.profileOf(device);
            if (profile === undefined || productModel(this.productIdOf(device, profile)) === undefined) {
                continue;
            }
            nats.publish(
                subjectHelpers.deviceState(location.sid, device.id),
                encodeStateQuery(queryDpIds(profile), commandId())
            );
        }
    }

    private async runCommand(deviceId: string, command: DeviceCommand): Promise<void> {
        if (this.stopped) {
            throw new CloudCommandError('The Tion cloud has been stopped');
        }
        const location = this.location;
        const nats = this.nats;
        if (location === undefined || nats === undefined || !this.connected) {
            throw new CloudCommandError('The Tion live channel is not connected');
        }

        const device = this.findDevice(deviceId);
        if (device === undefined) {
            throw new CloudCommandError(`Unknown device: ${deviceId}`);
        }
        const profile = this.profileOf(device);
        if (profile === undefined) {
            throw new CloudCommandError(`Device ${deviceId} has no profile`);
        }
        const model = productModel(this.productIdOf(device, profile));
        if (model === undefined) {
            throw new CloudCommandError(`Unsupported device: ${deviceId}`);
        }

        const data: DeviceData = {profile, device, dps: this.dps.get(deviceId) ?? new Map<string, unknown>()};
        const updates =
            model === 'breezer4S' || model === 'breezer3S' || model === 'breezerO2'
                ? breezerCommand(data, command)
                : stationCommand(data, command);

        if (updates.length === 0) {
            return;
        }
        if (command.type === 'setOnOff' || command.type === 'setSettings') {
            await this.disableRoomAuto(device, model);
        }

        const id = commandId();
        const payload = encodeUpdateRequest(id, this.serverTimestamp(), updates);
        await this.publishAndWait(nats, location.sid, deviceId, id, payload);
    }

    /** Disable the room's auto mode before a manual breezer command, preserving limits. */
    private async disableRoomAuto(device: CloudDevice, model: string): Promise<void> {
        if (model !== 'breezer4S' && model !== 'breezer3S' && model !== 'breezerO2') {
            return;
        }
        const location = this.location;
        if (location === undefined) {
            return;
        }
        const room = location.rooms.find(item => item.devices.some(candidate => candidate.id === device.id));
        if (room === undefined || room.auto === undefined || !room.auto.enabled) {
            return;
        }
        const auto = room.auto;
        // Mark disabled before the await so concurrent commands do not re-trigger.
        room.auto.enabled = false;
        try {
            await this.setAutoControl({
                roomId: room.id,
                enabled: false,
                speedMin: auto.speedMin,
                speedMax: auto.speedMax,
                co2Target: auto.co2Target,
                algorithm: auto.algorithm,
            });
        } catch (error) {
            room.auto.enabled = true;
            throw error;
        }
    }

    private async setAutoControl(params: AutoControlParams): Promise<void> {
        const token = await this.auth.ensureFresh();
        const response = await this.transport.unary(
            `${ROOM_WRITER_SERVICE}/${AUTO_CONTROL_METHOD}`,
            encodeAutoControlParams(params),
            {token, locationId: this.locationId}
        );
        checkAutoControlResponse(response);
    }

    private publishAndWait(
        nats: CloudNats,
        sid: string,
        deviceId: string,
        id: number,
        payload: Buffer
    ): Promise<UpdateResponse> {
        return new Promise<UpdateResponse>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingCommands.delete(id);
                reject(new CloudCommandTimeoutError('The device did not answer the command'));
            }, COMMAND_TIMEOUT_MS);
            this.pendingCommands.set(id, {resolve, reject, timer});
            nats.publish(subjectHelpers.deviceUpdate(sid, deviceId), payload);
        });
    }

    private handleMessage(subject: string, payload: Buffer): void {
        if (this.stopped) {
            return;
        }
        const device = parseDeviceSubject(subject);
        if (device !== undefined) {
            const [, service, deviceId] = device;
            try {
                if (service === SERVICE_STATE) {
                    this.handleStateReport(deviceId, decodeStateReport(payload));
                } else if (service === SERVICE_UPDATE) {
                    this.handleUpdateResponse(deviceId, decodeUpdateResponse(payload));
                } else {
                    this.log.debug(`Ignoring a message on ${subject}`);
                }
            } catch (error) {
                this.log.warn(`Skipping a malformed message on ${subject}: ${asError(error).message}`);
            }
            return;
        }
        if (parseLocationEvent(subject) !== undefined) {
            this.scheduleStructureRefresh();
        }
    }

    private handleStateReport(deviceId: string, report: StateReport): void {
        const profile = this.profileOfDevice(deviceId);
        if (this.mergeValues(deviceId, profile, report.values)) {
            this.emitSnapshot(this.buildSnapshot());
        }
    }

    private handleUpdateResponse(deviceId: string, response: UpdateResponse): void {
        const pending = this.pendingCommands.get(response.originalCommandId);
        if (pending === undefined) {
            return;
        }
        clearTimeout(pending.timer);
        this.pendingCommands.delete(response.originalCommandId);
        if (!response.success) {
            pending.reject(new CloudCommandError(response.errorMessage, response.errorCode));
            return;
        }
        const profile = this.profileOfDevice(deviceId);
        this.mergeValues(deviceId, profile, response.values);
        this.emitSnapshot(this.buildSnapshot());
        pending.resolve(response);
    }

    private mergeValues(deviceId: string, profile: DeviceProfile | undefined, values: Buffer[]): boolean {
        if (profile === undefined || values.length === 0) {
            return false;
        }
        let map = this.dps.get(deviceId);
        if (map === undefined) {
            map = new Map<string, unknown>();
            this.dps.set(deviceId, map);
        }
        let merged = false;
        for (const value of values) {
            const dpId = readDpId(value);
            if (dpId === undefined) {
                continue;
            }
            const spec = profile.dps.find(item => item.id === dpId);
            if (spec === undefined) {
                this.log.debug(`Ignoring an unknown datapoint ${dpId} from ${deviceId}`);
                continue;
            }
            try {
                const natural = decodeDatapointValue(spec, value);
                if (natural !== undefined) {
                    map.set(spec.code, natural);
                    merged = true;
                }
            } catch (error) {
                this.log.warn(
                    `Skipping a malformed datapoint ${spec.code} from ${deviceId}: ${asError(error).message}`
                );
            }
        }
        return merged;
    }

    private profileOfDevice(deviceId: string): DeviceProfile | undefined {
        if (this.location === undefined) {
            return undefined;
        }
        const device = this.location.devices.find(item => item.id === deviceId);
        return device === undefined ? undefined : this.profileOf(device);
    }

    /** Resolve a command target by its normalized identity or its raw cloud id. */
    private findDevice(deviceId: string): CloudDevice | undefined {
        const location = this.location;
        if (location === undefined) {
            return undefined;
        }
        return location.devices.find(device => device.id === deviceId || cloudIdentity(device) === deviceId);
    }

    private profileOf(device: CloudDevice): DeviceProfile | undefined {
        return findProfile(this.profiles, device);
    }

    private setProfiles(body: Buffer): void {
        this.profiles = new Map(decodeDeviceProfiles(body).map(profile => [profile.id, profile] as const));
    }

    private productIdOf(device: CloudDevice, profile: DeviceProfile): string {
        return device.productId === '' ? profile.productId : device.productId;
    }

    private buildSnapshot(): BackendSnapshot {
        const location = this.location;
        if (location === undefined) {
            return {devices: []};
        }
        const devices: BackendDevice[] = [];
        for (const device of location.devices) {
            const profile = this.profileOf(device);
            if (profile === undefined) {
                continue;
            }
            const productId = this.productIdOf(device, profile);
            if (productModel(productId) === undefined) {
                continue;
            }
            try {
                const backendDevice = toBackendDevice(
                    profile,
                    device,
                    this.dps.get(device.id) ?? new Map<string, unknown>(),
                    this.now()
                );
                if (this.graceExpired) {
                    backendDevice.online = false;
                }
                devices.push(backendDevice);
            } catch (error) {
                this.log.warn(`Skipping device ${device.id}: ${asError(error).message}`);
            }
        }
        return {devices};
    }

    private selectLocation(locations: CloudLocation[]): CloudLocation {
        if (locations.length === 0) {
            throw new CloudLocationError('The account has no locations');
        }
        if (this.homeName !== undefined && this.homeName !== '') {
            const match = locations.find(location => location.name === this.homeName);
            if (match !== undefined) {
                return match;
            }
            const available = locations.map(location => location.name).join(', ');
            throw new CloudLocationError(`Location "${this.homeName}" not found; available: ${available}`);
        }
        if (locations.length === 1) {
            return locations[0];
        }
        const names = locations.map(location => location.name).join(', ');
        throw new CloudLocationError(
            `The account has ${locations.length} locations; set homeName to one of: ${names}`
        );
    }

    private serverTimestamp(): number {
        const serverMs = this.transport.serverTimeMs === undefined ? undefined : this.transport.serverTimeMs();
        const ms = serverMs !== undefined && Number.isFinite(serverMs) ? serverMs : this.now();
        return Math.floor(ms / 1000);
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer !== undefined) {
            return;
        }
        const delaySeconds = backoffSeconds(this.reconnectAttempt);
        this.reconnectAttempt += 1;
        this.reconnectTimer = this.unref(
            setTimeout(() => {
                this.reconnectTimer = undefined;
                if (this.stopped) {
                    return;
                }
                void this.tryConnect();
            }, delaySeconds * 1000)
        );
    }

    private clearReconnect(): void {
        if (this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    private startGrace(): void {
        this.clearGrace();
        this.graceTimer = this.unref(
            setTimeout(() => {
                this.graceTimer = undefined;
                if (this.stopped) {
                    return;
                }
                this.graceExpired = true;
                this.emitSnapshot(this.buildSnapshot());
            }, GRACE_MS)
        );
    }

    private clearGrace(): void {
        if (this.graceTimer !== undefined) {
            clearTimeout(this.graceTimer);
            this.graceTimer = undefined;
        }
    }

    private scheduleStructureRefresh(): void {
        if (this.stopped || this.structureTimer !== undefined) {
            return;
        }
        this.structureTimer = this.unref(
            setTimeout(() => {
                this.structureTimer = undefined;
                if (this.stopped) {
                    return;
                }
                void this.refresh();
            }, STRUCTURE_REFRESH_DELAY_MS)
        );
    }

    private stopStructureTimer(): void {
        if (this.structureTimer !== undefined) {
            clearTimeout(this.structureTimer);
            this.structureTimer = undefined;
        }
    }

    private startRefreshTimer(): void {
        this.stopRefreshTimer();
        this.refreshTimer = this.unref(setInterval(() => void this.refresh(), this.refreshIntervalMs));
    }

    private stopRefreshTimer(): void {
        if (this.refreshTimer !== undefined) {
            clearInterval(this.refreshTimer);
            this.refreshTimer = undefined;
        }
    }

    private unref(timer: NodeJS.Timeout): NodeJS.Timeout {
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        return timer;
    }

    private failPendingCommands(error: Error): void {
        for (const pending of this.pendingCommands.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pendingCommands.clear();
    }

    private emitSnapshot(snapshot: BackendSnapshot): void {
        if (this.stopped) {
            return;
        }
        this.lastSnapshot = snapshot;
        for (const listener of this.snapshotListeners) {
            try {
                listener(snapshot);
            } catch (error) {
                this.log.error(`Cloud snapshot listener failed: ${asError(error).message}`);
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
                this.log.error(`Cloud health listener failed: ${asError(error).message}`);
            }
        }
    }
}

function backoffSeconds(attempt: number): number {
    return BACKOFF_SECONDS[Math.min(attempt, BACKOFF_SECONDS.length - 1)];
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/** The normalized identity of a cloud device, or undefined when it has neither. */
function cloudIdentity(device: CloudDevice): string | undefined {
    const mac = device.macs.find(candidate => candidate !== '');
    if (mac === undefined && device.id === '') {
        return undefined;
    }
    return deviceIdentity(mac, device.id);
}

function parseDeviceSubject(subject: string): [string, string, string] | undefined {
    const parts = subject.split('.');
    if (parts.length !== 5 || parts[0] !== 'hw' || parts[1] !== 'tx') {
        return undefined;
    }
    return [parts[2], parts[3], parts[4]];
}

function parseLocationEvent(subject: string): [string, string] | undefined {
    const parts = subject.split('.');
    if (parts.length !== 4 || parts[0] !== 'app' || parts[1] !== 'location') {
        return undefined;
    }
    return [parts[2], parts[3]];
}

/** The readable datapoint ids of a profile, sorted; the query asks for all of them. */
function queryDpIds(profile: DeviceProfile): number[] {
    return profile.dps
        .filter(spec => spec.access !== DPAccess.WriteOnly)
        .map(spec => spec.id)
        .sort((left, right) => left - right);
}

/** `SetAutoControlParamsResponse`: the room RPC must answer Ok (1) without an error (2). */
function checkAutoControlResponse(payload: Buffer): void {
    const reader = new ProtoReader(payload);
    let ok = false;
    let hasError = false;
    let errorText = '';
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 1 && wireType === WireType.Varint) {
            ok = reader.bool();
        } else if (field === 2 && wireType === WireType.LengthDelimited) {
            hasError = true;
            const error = reader.message();
            while (!error.atEnd()) {
                const errorTag = error.varint();
                const errorField = Math.floor(errorTag / 8);
                const errorWire = errorTag % 8;
                if (errorField === 2 && errorWire === WireType.LengthDelimited) {
                    errorText = error.string();
                } else {
                    error.skipField(errorWire);
                }
            }
        } else {
            reader.skipField(wireType);
        }
    }
    if (hasError) {
        throw new CloudCommandError(`SetAutoControlParams failed: ${errorText}`);
    }
    if (!ok) {
        throw new CloudCommandError('SetAutoControlParams was not accepted');
    }
}

/** `DPStateQuery`: packed dp ids (3) and the correlating command id (4). */
function encodeStateQuery(dpIds: number[], commandIdValue: number): Buffer {
    const packed = new ProtoWriter();
    for (const id of dpIds) {
        packed.varint(id);
    }
    const writer = new ProtoWriter();
    writer.varint(3 * 8 + WireType.LengthDelimited).bytes(packed.finish());
    if (commandIdValue !== 0) {
        writer.varint(4 * 8 + WireType.Varint).varint(commandIdValue);
    }
    return writer.finish();
}

/** `DPUpdateRequest`: command id (2), server timestamp (3) and values (4). */
function encodeUpdateRequest(commandIdValue: number, timestamp: number, updates: DpUpdate[]): Buffer {
    const writer = new ProtoWriter();
    writer.varint(2 * 8 + WireType.Varint).varint(commandIdValue);
    writer.varint(3 * 8 + WireType.Varint).varint(timestamp);
    for (const update of updates) {
        writer.varint(4 * 8 + WireType.LengthDelimited).bytes(update.bytes);
    }
    return writer.finish();
}

/** `DPStateReport`: device id (1), repeated DPValues (4), original command id (5). */
function decodeStateReport(payload: Buffer): StateReport {
    const reader = new ProtoReader(payload);
    let deviceId = '';
    let originalCommandId = 0;
    const values: Buffer[] = [];
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 1 && wireType === WireType.LengthDelimited) {
            deviceId = reader.string();
        } else if (field === 4 && wireType === WireType.LengthDelimited) {
            values.push(reader.bytes());
        } else if (field === 5 && wireType === WireType.Varint) {
            originalCommandId = reader.varint();
        } else {
            reader.skipField(wireType);
        }
    }
    return {deviceId, originalCommandId, values};
}

/** `DPUpdateResponse`: command id (2), success (3), error code (4), message (5), values (6). */
function decodeUpdateResponse(payload: Buffer): UpdateResponse {
    const reader = new ProtoReader(payload);
    let originalCommandId = 0;
    let success = false;
    let errorCode = 0;
    let errorMessage = '';
    const values: Buffer[] = [];
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 2 && wireType === WireType.Varint) {
            originalCommandId = reader.varint();
        } else if (field === 3 && wireType === WireType.Varint) {
            success = reader.bool();
        } else if (field === 4 && wireType === WireType.Varint) {
            errorCode = reader.varint();
        } else if (field === 5 && wireType === WireType.LengthDelimited) {
            errorMessage = reader.string();
        } else if (field === 6 && wireType === WireType.LengthDelimited) {
            values.push(reader.bytes());
        } else {
            reader.skipField(wireType);
        }
    }
    return {originalCommandId, success, errorCode, errorMessage, values};
}

/** Read the `dp_id` field (8) of one DPValue message, if present. */
function readDpId(bytes: Buffer): number | undefined {
    const reader = new ProtoReader(bytes);
    let dpId: number | undefined;
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 8 && wireType === WireType.Varint) {
            dpId = reader.varint();
        } else {
            reader.skipField(wireType);
        }
    }
    return dpId;
}

/** Extract each location's id (a .NET Guid) keyed by its sid, for the `locationid` header. */
function readLocationIds(body: Buffer): Map<string, string> {
    const ids = new Map<string, string>();
    const response = new ProtoReader(body);
    while (!response.atEnd()) {
        const tag = response.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 1 && wireType === WireType.LengthDelimited) {
            const success = response.message();
            while (!success.atEnd()) {
                const locationTag = success.varint();
                const locationField = Math.floor(locationTag / 8);
                const locationWire = locationTag % 8;
                if (locationField === 1 && locationWire === WireType.LengthDelimited) {
                    const location = success.message();
                    let id = '';
                    let sid = '';
                    while (!location.atEnd()) {
                        const itemTag = location.varint();
                        const itemField = Math.floor(itemTag / 8);
                        const itemWire = itemTag % 8;
                        if (itemField === 1 && itemWire === WireType.LengthDelimited) {
                            const guid = firstMessage(location.message());
                            if (guid !== undefined && id === '') {
                                id = formatGuid(guid);
                            }
                        } else if (itemField === 2 && itemWire === WireType.LengthDelimited) {
                            const value = firstString(location.message());
                            if (sid === '') {
                                sid = value;
                            }
                        } else {
                            location.skipField(itemWire);
                        }
                    }
                    if (sid !== '' && id !== '') {
                        ids.set(sid, id);
                    }
                } else {
                    success.skipField(locationWire);
                }
            }
        } else {
            response.skipField(wireType);
        }
    }
    return ids;
}

/** The field-1 sub-message of a `{Value = 1}` wrapper, if present. */
function firstMessage(message: ProtoReader): ProtoReader | undefined {
    while (!message.atEnd()) {
        const tag = message.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 1 && wireType === WireType.LengthDelimited) {
            return message.message();
        }
        message.skipField(wireType);
    }
    return undefined;
}

/** The field-1 string of a `{Value = 1}` wrapper, or ''. */
function firstString(message: ProtoReader): string {
    while (!message.atEnd()) {
        const tag = message.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 1 && wireType === WireType.LengthDelimited) {
            return message.string();
        }
        message.skipField(wireType);
    }
    return '';
}

/** Render a .NET Guid message (two little-endian fixed64 fields) as a UUID string. */
function formatGuid(message: ProtoReader): string {
    let lo = BigInt(0);
    let hi = BigInt(0);
    while (!message.atEnd()) {
        const tag = message.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 1 && wireType === WireType.Fixed64) {
            lo = message.fixed64();
        } else if (field === 2 && wireType === WireType.Fixed64) {
            hi = message.fixed64();
        } else {
            message.skipField(wireType);
        }
    }
    const bytes = Buffer.alloc(16);
    bytes.writeBigUInt64LE(lo, 0);
    bytes.writeBigUInt64LE(hi, 8);
    const timeLow = bytes.readUInt32LE(0).toString(16).padStart(8, '0');
    const timeMid = bytes.readUInt16LE(4).toString(16).padStart(4, '0');
    const timeHigh = bytes.readUInt16LE(6).toString(16).padStart(4, '0');
    const clockSeq = bytes.readUInt16BE(8).toString(16).padStart(4, '0');
    const node = bytes.subarray(10, 16).toString('hex');
    return `${timeLow}-${timeMid}-${timeHigh}-${clockSeq}-${node}`;
}
