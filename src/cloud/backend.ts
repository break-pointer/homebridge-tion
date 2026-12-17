/**
 * CloudBackend: the `ITionBackend` adapter over the Tion MagicAir 4 cloud lifecycle.
 *
 * `TionCloud` already produces the normalized `BackendDevice`s (Task 14) and
 * owns reconnection, retries and command delivery. This adapter adds only the
 * transport-agnostic surface the platform expects:
 *
 * - `transport = 'cloud'` and the `ITionBackend` methods, delegating to the
 *   lifecycle;
 * - a one-shot `cloudEmail` / bundle `userName` check at startup;
 * - `auth-required` health with `tion-login` guidance, and `degraded` for any
 *   other startup or connection failure;
 * - fan-out of snapshots and health to every registered listener, with late
 *   callbacks ignored once `stop()` has run.
 *
 * Tokens, token hashes and device keys are never logged here.
 */

import {BackendHealth, BackendSnapshot, DeviceCommand, ITionBackend, Transport} from '../backend';
import {ILog} from '../homebridge/framework';
import {AuthRequiredError} from './auth';
import {CloudNatsFactory, TionAuthLike, TionCloud, TionCloudTransport} from './cloud';

const AUTH_GUIDANCE = 'run tion-login to sign in again';

/**
 * The subset of `TionCloud` this adapter drives. Keeping it structural lets
 * tests inject a fake lifecycle without a gRPC-Web transport or NATS socket.
 */
// tslint:disable-next-line:interface-name
export interface CloudLifecycle {
    start(): Promise<void>;
    stop(): void;
    snapshot(): Promise<BackendSnapshot>;
    execute(deviceId: string, command: DeviceCommand): Promise<void>;
    onSnapshot(listener: (snapshot: BackendSnapshot) => void): () => void;
    onHealth(listener: (health: BackendHealth) => void): () => void;
}

// tslint:disable-next-line:interface-name
export interface CloudBackendOptions {
    log: ILog;
    auth: TionAuthLike;
    /** Optional: when absent, `TionCloud` is constructed from `transport` and `natsFactory`. */
    cloud?: CloudLifecycle;
    /** Required when `cloud` is absent. */
    transport?: TionCloudTransport;
    /** Required when `cloud` is absent. */
    natsFactory?: CloudNatsFactory;
    /** Selects the cloud location by name; optional for a single-location account. */
    homeName?: string;
    /** Expected account in the `tion-login` bundle; a mismatch only warns. */
    cloudEmail?: string;
    refreshIntervalMs?: number;
    /** Wall clock in milliseconds; injectable for tests. Defaults to `Date.now`. */
    now?: () => number;
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/** Guarantee an `auth-required` message tells the user the remedy. */
function authRequiredHealth(message?: string): BackendHealth {
    if (message === undefined || message === '') {
        return {state: 'auth-required', message: AUTH_GUIDANCE};
    }
    if (/tion-login/i.test(message)) {
        return {state: 'auth-required', message};
    }
    return {state: 'auth-required', message: `${message}; ${AUTH_GUIDANCE}`};
}

/**
 * The cloud transport. Owns the `TionCloud` lifecycle and forwards snapshots,
 * health and commands to the platform.
 */
export class CloudBackend implements ITionBackend {
    public readonly transport: Transport = 'cloud';

    private readonly log: ILog;
    private readonly auth: TionAuthLike;
    private readonly cloudEmail?: string;
    private readonly cloud: CloudLifecycle;

    private readonly snapshotListeners: Array<(snapshot: BackendSnapshot) => void> = [];
    private readonly healthListeners: Array<(health: BackendHealth) => void> = [];

    private unsubscribeSnapshot?: () => void;
    private unsubscribeHealth?: () => void;

    private started = false;
    private stopped = false;
    private lastHealthState?: BackendHealth['state'];

    public constructor(options: CloudBackendOptions) {
        this.log = options.log;
        this.auth = options.auth;
        this.cloudEmail = options.cloudEmail;

        const injected = options.cloud;
        if (injected !== undefined) {
            this.cloud = injected;
        } else {
            if (options.transport === undefined || options.natsFactory === undefined) {
                throw new Error('CloudBackend requires a transport and a NATS factory when no cloud is injected');
            }
            this.cloud = new TionCloud({
                log: options.log,
                auth: options.auth,
                transport: options.transport,
                natsFactory: options.natsFactory,
                homeName: options.homeName,
                refreshIntervalMs: options.refreshIntervalMs,
                now: options.now,
            });
        }

        this.unsubscribeSnapshot = this.cloud.onSnapshot(snapshot => this.handleSnapshot(snapshot));
        this.unsubscribeHealth = this.cloud.onHealth(health => this.handleHealth(health));
    }

    /**
     * Check the bundle account, then launch the lifecycle. Transient and auth
     * failures are reported through health and retried by `TionCloud`; they do
     * not reject `start()`.
     */
    public async start(): Promise<void> {
        if (this.started) {
            return;
        }
        this.started = true;
        this.stopped = false;

        await this.checkAccount();
        if (this.stopped) {
            return;
        }

        try {
            await this.cloud.start();
        } catch (error) {
            if (this.stopped) {
                return;
            }
            this.reportStartFailure(asError(error));
        }
    }

    /** Clear listeners, detach from the lifecycle and stop it. Idempotent. */
    public stop(): void {
        if (this.stopped) {
            return;
        }
        this.stopped = true;

        if (this.unsubscribeSnapshot !== undefined) {
            this.unsubscribeSnapshot();
            this.unsubscribeSnapshot = undefined;
        }
        if (this.unsubscribeHealth !== undefined) {
            this.unsubscribeHealth();
            this.unsubscribeHealth = undefined;
        }
        this.snapshotListeners.length = 0;
        this.healthListeners.length = 0;

        this.cloud.stop();
    }

    public snapshot(): Promise<BackendSnapshot> {
        return this.cloud.snapshot();
    }

    public execute(deviceId: string, command: DeviceCommand): Promise<void> {
        if (this.stopped) {
            return Promise.reject(new Error('The cloud backend has been stopped'));
        }
        return this.cloud.execute(deviceId, command);
    }

    public onSnapshot(listener: (snapshot: BackendSnapshot) => void): () => void {
        return this.addListener(this.snapshotListeners, listener);
    }

    public onHealth(listener: (health: BackendHealth) => void): () => void {
        return this.addListener(this.healthListeners, listener);
    }

    /**
     * Read the bundle once, compare `cloudEmail` with its `userName` and warn
     * on a mismatch. A missing or unreadable bundle is an auth-required state;
     * any other failure is degraded. Both keep the backend running so a bundle
     * dropped in by `tion-login` heals it.
     */
    private async checkAccount(): Promise<void> {
        let userName: string;
        try {
            const bundle = await this.auth.load();
            userName = bundle.userName;
        } catch (error) {
            const failure = asError(error);
            if (failure instanceof AuthRequiredError) {
                this.emitHealth(authRequiredHealth(failure.message));
            } else {
                this.emitHealth({state: 'degraded', message: failure.message});
            }
            return;
        }

        const expected = this.cloudEmail === undefined ? '' : this.cloudEmail.trim();
        if (expected !== '' && expected.toLowerCase() !== userName.toLowerCase()) {
            this.log.warn(
                `config.cloudEmail (${expected}) does not match the tion-login bundle account (${userName}); ` +
                    'using the bundle account. Run tion-login for the other account if this is wrong.'
            );
        }
    }

    private reportStartFailure(error: Error): void {
        if (error instanceof AuthRequiredError) {
            this.emitHealth(authRequiredHealth(error.message));
            return;
        }
        this.emitHealth({state: 'degraded', message: error.message});
    }

    private addListener<T>(listeners: Array<(value: T) => void>, listener: (value: T) => void): () => void {
        if (this.stopped) {
            return () => undefined;
        }
        listeners.push(listener);
        return () => {
            const index = listeners.indexOf(listener);
            if (index !== -1) {
                listeners.splice(index, 1);
            }
        };
    }

    private handleSnapshot(snapshot: BackendSnapshot): void {
        if (this.stopped) {
            return;
        }
        for (const listener of this.snapshotListeners) {
            try {
                listener(snapshot);
            } catch (error) {
                this.log.error(`Cloud snapshot listener failed: ${asError(error).message}`);
            }
        }
    }

    private handleHealth(health: BackendHealth): void {
        if (this.stopped) {
            return;
        }
        this.emitHealth(health.state === 'auth-required' ? authRequiredHealth(health.message) : health);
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
