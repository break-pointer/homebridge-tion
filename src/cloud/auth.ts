/**
 * Tion MagicAir 4 account session: login chain, token bundle and renewal.
 *
 * The three login calls and `RenewAccess` are unauthenticated gRPC-Web calls
 * on `api.v1.user.account.AccountService`. The request field numbers and the
 * canonical renewal string follow the cloud design §6.4 and the reference
 * implementation `vaproloff/tion_home_assistant` 2026.11.0.
 *
 * Tokens and the device private key live together in one bundle. Nothing in
 * this module logs a token, the private key or a token hash.
 */

import {createHash, randomBytes, randomInt} from 'crypto';
import {promises as fs} from 'fs';
import {ILog} from '../homebridge/framework';
import {buildRenewProof, DeviceKey, loadDeviceKey} from './device_key';
import {encodeMessage, ProtoField, ProtoReader, WireType} from './protobuf';
import {GrpcError, UnaryOptions} from './transport';

const ACCOUNT_SERVICE = 'api.v1.user.account.AccountService';
const CONFIRMATION_CODE_TYPE_LOGIN = 5;

const RENEW_THRESHOLD_SECONDS = 60;
const RENEW_RETRY_INTERVAL_MS = 15 * 60 * 1000;
const RENEW_STALE_AFTER_MS = 60 * 60 * 1000;
const RENEW_NONCE_BYTES = 24;

const VERIFIER_LENGTH = 20;
const VERIFIER_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UINT32_MAX = 0xffffffff;

const APP_ID = 'com.tion.magicair4';
const KEY_FORMAT = 'x963';
const KEY_ALGORITHM = 'ES256';
const SIGNATURE_FORMAT = 'der';
const KEY_ORIGIN = 'software';

const RENEW_INVALID_DEVICE_PROOF = 2;
const RENEW_TERMINAL_ERRORS = new Set([1, 2, 3, 4]);
const GRPC_FAILED_PRECONDITION = 9;
const GRPC_UNAUTHENTICATED = 16;

const AUTH_REQUIRED_MESSAGE = 'Tion cloud authentication is required; run tion-login to re-link the account.';

// tslint:disable-next-line:interface-name
export interface TokenBundle {
    version: 2;
    userName: string;
    accessToken: string;
    renewSessionToken: string;
    /** Unix seconds on the server clock. */
    accessExpiresAt: number;
    /** Unix seconds on the server clock. */
    refreshExpiresAt: number;
    deviceKeyPem: string;
    savedAt: string;
}

// tslint:disable-next-line:interface-name
export interface AuthTokens {
    accessToken: string;
    renewSessionToken: string;
    accessExpiresAt: number;
    refreshExpiresAt: number;
}

// tslint:disable-next-line:interface-name
export interface ConfirmationCodeResult {
    emailToken: Buffer;
    emailVerifier: string;
}

// tslint:disable-next-line:interface-name
export interface LoginTokenResult {
    loginToken: Buffer;
    verifier: string;
}

// tslint:disable-next-line:interface-name
export interface AuthTransport {
    unary(method: string, request: Buffer, options?: UnaryOptions): Promise<Buffer>;
    serverTimeMs(): number | undefined;
    /** Estimated current server time in milliseconds; preferred over the raw last reading. */
    serverNowMs?(): number | undefined;
}

// tslint:disable-next-line:interface-name
export interface TionAuthOptions {
    transport: AuthTransport;
    bundlePath: string;
    log: ILog;
    /** Wall clock in milliseconds; injectable for tests. Defaults to `Date.now`. */
    now?: () => number;
}

/** The bundle is missing, corrupt, past its refresh window or stale. */
export class AuthRequiredError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'AuthRequiredError';
        Object.setPrototypeOf(this, AuthRequiredError.prototype);
    }
}

/** The server refused a renewal; the design defers a retry for 15 minutes. */
export class RenewRejectedError extends Error {
    public readonly code: number;

    public constructor(code: number, message: string) {
        super(message === '' ? `RenewAccess rejected (${code})` : `RenewAccess rejected (${code}): ${message}`);
        this.name = 'RenewRejectedError';
        this.code = code;
        Object.setPrototypeOf(this, RenewRejectedError.prototype);
    }
}

// tslint:disable-next-line:interface-name
interface ServerError {
    code: number;
    message: string;
}

type ProtoFields = Map<number, number | Buffer>;

export class TionAuth {
    private readonly transport: AuthTransport;
    private readonly bundlePath: string;
    private readonly log: ILog;
    private readonly now: () => number;

    private bundle?: TokenBundle;
    private renewFailure?: Error;
    private renewRetryAtMs?: number;
    private renewFailingSinceMs?: number;
    private stale = false;

    public constructor(options: TionAuthOptions) {
        this.transport = options.transport;
        this.bundlePath = options.bundlePath;
        this.log = options.log;
        this.now = options.now === undefined ? Date.now : options.now;
    }

    /** True once a renewal failure streak crossed one hour, or the refresh window closed. */
    public get authRequired(): boolean {
        return this.stale;
    }

    /**
     * Read and validate the bundle. A missing, unreadable, malformed or
     * unparseable bundle raises `AuthRequiredError`; its message never echoes
     * file contents.
     */
    public async load(): Promise<TokenBundle> {
        let raw: string;
        try {
            raw = await fs.readFile(this.bundlePath, 'utf8');
        } catch {
            throw this.requireAuthError();
        }

        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch {
            throw this.requireAuthError();
        }

        let bundle: TokenBundle;
        try {
            bundle = validateBundle(value);
            loadDeviceKey(bundle.deviceKeyPem);
        } catch {
            throw this.requireAuthError();
        }

        const changed = !sameSession(this.bundle, bundle);
        this.bundle = bundle;
        if (changed) {
            // A fresh bundle (typically written by tion-login) heals the
            // session; re-reading the same file must not bypass the retry gate.
            this.resetRenewFailure();
        }
        return {...bundle};
    }

    /**
     * Write the bundle atomically in its own directory: a mode-0600 temp file
     * is renamed over the target. A failed write leaves the previous bundle
     * untouched and removes the temp file.
     */
    public async save(bundle: TokenBundle): Promise<void> {
        const validated = validateBundle(bundle);
        const data = `${JSON.stringify(validated, null, 2)}\n`;
        const tempPath = `${this.bundlePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
        try {
            await fs.writeFile(tempPath, data, {encoding: 'utf8', mode: 0o600});
            await fs.chmod(tempPath, 0o600);
            await fs.rename(tempPath, this.bundlePath);
        } catch (error) {
            try {
                await fs.unlink(tempPath);
            } catch {
                // The temp file was never created or has already been renamed.
            }
            throw error;
        }

        this.bundle = validated;
        this.resetRenewFailure();
    }

    /** Step 1: request an e-mail confirmation code. */
    public async getConfirmationCode(
        email: string,
        password: string,
        captchaToken: string
    ): Promise<ConfirmationCodeResult> {
        const emailVerifier = createVerifier();
        const request = encodeMessage([
            messageField(2, encodeMessage([stringField(1, email)])),
            messageField(3, encodeMessage([stringField(1, password)])),
            stringField(4, captchaToken),
            bytesField(5, sha256Bytes(emailVerifier)),
            varintField(6, CONFIRMATION_CODE_TYPE_LOGIN),
        ]);

        const fields = await this.call('GetConfirmationCode', request);
        throwOnError('GetConfirmationCode', fields.get(2));
        const emailToken = fields.get(1);
        if (!Buffer.isBuffer(emailToken)) {
            throw new Error('GetConfirmationCode returned no email token');
        }
        return {emailToken, emailVerifier};
    }

    /** Step 2: exchange the e-mail code for a login token. */
    public async checkConfirmationCode(
        emailCode: string,
        emailToken: Buffer,
        emailVerifier: string
    ): Promise<LoginTokenResult> {
        const digits = emailCode.replace(/\D/g, '');
        if (digits === '' || Number(digits) > UINT32_MAX) {
            throw new Error('Confirmation code is not a valid number');
        }

        const verifier = createVerifier();
        const request = encodeMessage([
            varintField(1, Number(digits)),
            bytesField(2, emailToken),
            stringField(3, emailVerifier),
            bytesField(4, sha256Bytes(verifier)),
            varintField(5, CONFIRMATION_CODE_TYPE_LOGIN),
        ]);

        const fields = await this.call('CheckConfirmationCode', request);
        throwOnError('CheckConfirmationCode', fields.get(3));
        if (fields.has(1)) {
            throw new Error('This account has no password set');
        }
        const loginToken = fields.get(2);
        if (!Buffer.isBuffer(loginToken)) {
            throw new Error('CheckConfirmationCode returned no login token');
        }
        return {loginToken, verifier};
    }

    /** Step 3: register the device key and receive the session tokens. */
    public async getToken(loginToken: Buffer, verifier: string, deviceKey: DeviceKey): Promise<AuthTokens> {
        const proof = encodeMessage([
            stringField(1, APP_ID),
            stringField(2, deviceKey.keyId),
            stringField(3, deviceKey.publicKey),
            stringField(4, KEY_FORMAT),
            stringField(5, KEY_ALGORITHM),
            varintField(6, 1),
            stringField(7, devicePlatform()),
            stringField(8, KEY_ORIGIN),
        ]);
        const request = encodeMessage([bytesField(1, loginToken), stringField(2, verifier), messageField(3, proof)]);

        const fields = await this.call('GetToken', request);
        throwOnError('GetToken', fields.get(2));
        const rawToken = fields.get(1);
        if (!Buffer.isBuffer(rawToken)) {
            throw new Error('GetToken returned no token');
        }
        return parseTokens(rawToken);
    }

    /**
     * Return a usable access token, renewing it when fewer than 60 seconds
     * remain. Throws `AuthRequiredError` when the session can no longer be
     * renewed and the user must run `tion-login` again.
     */
    public async ensureFresh(): Promise<string> {
        if (this.stale) {
            throw this.requireAuthError();
        }
        const bundle = this.bundle === undefined ? await this.load() : this.bundle;
        const nowSeconds = Math.floor(this.clockMs() / 1000);
        if (bundle.refreshExpiresAt <= nowSeconds) {
            this.markStale();
            throw this.requireAuthError();
        }
        if (bundle.accessExpiresAt - nowSeconds < RENEW_THRESHOLD_SECONDS) {
            await this.renew();
            return this.requireBundle().accessToken;
        }
        return bundle.accessToken;
    }

    /**
     * Renew the access token now. A rejected proof is retried once with a
     * fresh timestamp and nonce; a terminally refused renewal is deferred for
     * 15 minutes, and a failure streak longer than one hour marks auth stale.
     */
    public async renew(): Promise<void> {
        const bundle = this.requireBundle();
        if (this.stale) {
            throw this.requireAuthError();
        }

        const nowMs = this.clockMs();
        if (this.renewRetryAtMs !== undefined && nowMs < this.renewRetryAtMs) {
            throw this.renewFailure === undefined
                ? new Error('RenewAccess is deferred after a refusal')
                : this.renewFailure;
        }

        try {
            await this.renewOnce(bundle);
        } catch (error) {
            this.noteRenewFailure(error, nowMs);
            throw error;
        }
        this.resetRenewFailure();
    }

    private async renewOnce(bundle: TokenBundle): Promise<void> {
        const key = this.deviceKey(bundle);
        const rawToken = await this.callRenew(bundle, key);
        const tokens = parseTokens(rawToken, bundle);
        await this.save({
            version: 2,
            userName: bundle.userName,
            accessToken: tokens.accessToken,
            renewSessionToken: tokens.renewSessionToken,
            accessExpiresAt: tokens.accessExpiresAt,
            refreshExpiresAt: tokens.refreshExpiresAt,
            deviceKeyPem: bundle.deviceKeyPem,
            savedAt: new Date(this.now()).toISOString(),
        });
    }

    private deviceKey(bundle: TokenBundle): DeviceKey {
        try {
            return loadDeviceKey(bundle.deviceKeyPem);
        } catch {
            this.markStale();
            throw this.requireAuthError();
        }
    }

    private async callRenew(bundle: TokenBundle, key: DeviceKey): Promise<Buffer> {
        try {
            let fields = readFields(await this.sendRenew(bundle, key));
            let error = readError(fields.get(2));
            if (error !== undefined && error.code === RENEW_INVALID_DEVICE_PROOF) {
                // The rejected response re-syncs the server clock; one retry
                // with a fresh timestamp and nonce is worth it.
                this.log.debug('RenewAccess device proof rejected; retrying once');
                fields = readFields(await this.sendRenew(bundle, key));
                error = readError(fields.get(2));
            }

            const rawToken = fields.get(1);
            if (Buffer.isBuffer(rawToken)) {
                return rawToken;
            }
            if (error === undefined) {
                throw new Error('RenewAccess returned an empty response');
            }
            if (RENEW_TERMINAL_ERRORS.has(error.code)) {
                throw new RenewRejectedError(error.code, error.message);
            }
            throw new Error(`RenewAccess failed (${error.code})`);
        } catch (error) {
            if (
                error instanceof GrpcError &&
                (error.status === GRPC_FAILED_PRECONDITION || error.status === GRPC_UNAUTHENTICATED)
            ) {
                throw new RenewRejectedError(error.status, 'device proof rejected by transport');
            }
            throw error;
        }
    }

    private async sendRenew(bundle: TokenBundle, key: DeviceKey): Promise<Buffer> {
        const ts = Math.floor(this.clockMs() / 1000);
        const nonce = randomBytes(RENEW_NONCE_BYTES).toString('base64url');
        const proof = buildRenewProof({
            keyId: key.keyId,
            renewSessionToken: bundle.renewSessionToken,
            accessToken: bundle.accessToken,
            ts,
            nonce,
        });
        const request = encodeMessage([
            stringField(1, bundle.renewSessionToken),
            stringField(2, APP_ID),
            stringField(3, key.keyId),
            varintField(4, ts),
            stringField(5, nonce),
            stringField(7, hashBase64Url(bundle.accessToken)),
            stringField(8, key.sign(proof)),
            stringField(9, SIGNATURE_FORMAT),
            stringField(10, KEY_ALGORITHM),
        ]);
        return this.transport.unary(`${ACCOUNT_SERVICE}/RenewAccess`, request, {token: bundle.accessToken});
    }

    private async call(method: string, request: Buffer): Promise<ProtoFields> {
        return readFields(await this.transport.unary(`${ACCOUNT_SERVICE}/${method}`, request));
    }

    private noteRenewFailure(error: unknown, nowMs: number): void {
        if (this.renewFailingSinceMs === undefined) {
            this.renewFailingSinceMs = nowMs;
        }
        const failure = error instanceof Error ? error : new Error(String(error));
        this.renewFailure = failure;
        if (failure instanceof RenewRejectedError) {
            this.renewRetryAtMs = nowMs + RENEW_RETRY_INTERVAL_MS;
        }
        if (nowMs - this.renewFailingSinceMs >= RENEW_STALE_AFTER_MS) {
            this.markStale();
            throw this.requireAuthError();
        }
    }

    private resetRenewFailure(): void {
        this.renewFailure = undefined;
        this.renewRetryAtMs = undefined;
        this.renewFailingSinceMs = undefined;
        this.stale = false;
    }

    private markStale(): void {
        if (!this.stale) {
            this.stale = true;
            this.log.warn(AUTH_REQUIRED_MESSAGE);
        }
    }

    private requireBundle(): TokenBundle {
        if (this.bundle === undefined) {
            throw this.requireAuthError();
        }
        return this.bundle;
    }

    /**
     * Current server clock: the transport's clock estimate (last reading plus
     * elapsed local time) when available, else its raw reading, else wall clock.
     * Never use the raw last reading alone: it freezes between responses and can
     * hold an expiry check just outside the renewal window forever.
     */
    private clockMs(): number {
        const estimate =
            this.transport.serverNowMs === undefined ? undefined : this.transport.serverNowMs();
        if (estimate !== undefined && Number.isFinite(estimate)) {
            return estimate;
        }
        const serverTime = this.transport.serverTimeMs();
        return serverTime !== undefined && Number.isFinite(serverTime) ? serverTime : this.now();
    }

    private requireAuthError(): AuthRequiredError {
        return new AuthRequiredError(`${AUTH_REQUIRED_MESSAGE} (bundle: ${this.bundlePath})`);
    }
}

function varintField(field: number, value: number): ProtoField {
    return {field, wireType: WireType.Varint, type: 'varint', value};
}

function stringField(field: number, value: string): ProtoField {
    return {field, wireType: WireType.LengthDelimited, type: 'string', value};
}

function bytesField(field: number, value: Buffer): ProtoField {
    return {field, wireType: WireType.LengthDelimited, type: 'bytes', value};
}

function messageField(field: number, value: Buffer): ProtoField {
    return {field, wireType: WireType.LengthDelimited, type: 'message', value};
}

function readFields(buffer: Buffer): ProtoFields {
    const reader = new ProtoReader(buffer);
    const fields: ProtoFields = new Map();
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (wireType === WireType.Varint) {
            fields.set(field, reader.varint());
        } else if (wireType === WireType.LengthDelimited) {
            fields.set(field, reader.bytes());
        } else {
            reader.skipField(wireType);
        }
    }
    return fields;
}

function readError(value: unknown): ServerError | undefined {
    if (!Buffer.isBuffer(value)) {
        return undefined;
    }
    const fields = readFields(value);
    const code = fields.get(1);
    if (typeof code !== 'number') {
        return undefined;
    }
    const message = fields.get(2);
    return {code, message: Buffer.isBuffer(message) ? message.toString('utf8') : ''};
}

function throwOnError(step: string, value: unknown): void {
    const error = readError(value);
    if (error !== undefined) {
        const detail = error.message === '' ? '' : `: ${error.message}`;
        throw new Error(`${step} rejected (${error.code})${detail}`);
    }
}

function parseTokens(raw: Buffer, previous?: TokenBundle): AuthTokens {
    const fields = readFields(raw);
    const accessToken = stringValue(fields, 1);
    const renewSessionToken = stringValue(fields, 5) || (previous === undefined ? '' : previous.renewSessionToken);
    const accessExpiresAt = timestampValue(fields.get(3));
    const refreshExpiresAt = timestampValue(fields.get(4)) || (previous === undefined ? 0 : previous.refreshExpiresAt);

    if (accessToken === '' || renewSessionToken === '' || accessExpiresAt <= 0 || refreshExpiresAt <= 0) {
        throw new Error('Token response is missing fields');
    }
    return {accessToken, renewSessionToken, accessExpiresAt, refreshExpiresAt};
}

function stringValue(fields: ProtoFields, field: number): string {
    const value = fields.get(field);
    return Buffer.isBuffer(value) ? value.toString('utf8') : '';
}

function timestampValue(value: unknown): number {
    if (!Buffer.isBuffer(value)) {
        return 0;
    }
    const fields = readFields(value);
    const seconds = fields.get(1);
    const nanos = fields.get(2);
    if (typeof seconds !== 'number') {
        return 0;
    }
    return seconds + (typeof nanos === 'number' ? nanos / 1e9 : 0);
}

function validateBundle(value: unknown): TokenBundle {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('Token bundle must be an object');
    }
    const record = value as Record<string, unknown>;
    if (record.version !== 2) {
        throw new Error('Token bundle version must be 2');
    }
    return {
        version: 2,
        userName: requireString(record, 'userName'),
        accessToken: requireString(record, 'accessToken'),
        renewSessionToken: requireString(record, 'renewSessionToken'),
        accessExpiresAt: requireExpiry(record, 'accessExpiresAt'),
        refreshExpiresAt: requireExpiry(record, 'refreshExpiresAt'),
        deviceKeyPem: requireString(record, 'deviceKeyPem'),
        savedAt: requireString(record, 'savedAt'),
    };
}

/** Error text names the field only; it never includes the field value. */
function requireString(record: Record<string, unknown>, field: string): string {
    const value = record[field];
    if (typeof value !== 'string' || value === '') {
        throw new Error(`Token bundle field ${field} must be a non-empty string`);
    }
    return value;
}

function requireExpiry(record: Record<string, unknown>, field: string): number {
    const value = record[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new Error(`Token bundle field ${field} must be a positive finite number`);
    }
    return value;
}

function sameSession(left: TokenBundle | undefined, right: TokenBundle): boolean {
    return (
        left !== undefined &&
        left.userName === right.userName &&
        left.accessToken === right.accessToken &&
        left.renewSessionToken === right.renewSessionToken &&
        left.deviceKeyPem === right.deviceKeyPem
    );
}

function createVerifier(): string {
    let verifier = '';
    for (let index = 0; index < VERIFIER_LENGTH; index++) {
        verifier += VERIFIER_ALPHABET[randomInt(VERIFIER_ALPHABET.length)];
    }
    return verifier;
}

function sha256Bytes(value: string): Buffer {
    return createHash('sha256').update(value, 'utf8').digest();
}

function hashBase64Url(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('base64url');
}

/** Map Node's platform to the names the Tion client understands. */
function devicePlatform(platform: string = process.platform): string {
    switch (platform) {
        case 'linux':
            return 'linux';
        case 'darwin':
            return 'macos';
        case 'win32':
            return 'windows';
        default:
            return 'linux';
    }
}
