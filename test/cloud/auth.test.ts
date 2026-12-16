import * as crypto from 'crypto';
import {promises as fs} from 'fs';
import {promises as fsp} from 'fs';
import * as os from 'os';
import * as path from 'path';
import {AuthRequiredError, RenewRejectedError, TionAuth, TokenBundle} from '../../src/cloud/auth';
import {buildRenewProof, loadDeviceKey} from '../../src/cloud/device_key';
import {encodeMessage, ProtoField, ProtoReader, WireType} from '../../src/cloud/protobuf';
import {ILog} from '../../src/homebridge/framework';

// Same P-256 fixture as device_key.test.ts; key id and point are pinned there.
const FIXTURE_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgvtu/71NBdS8W1FWq
nxjN0i4rUkQvUDBZJTF9Rl+L5OmhRANCAASpiunSlcvKY4jHtQ056EQBnmOk5O6f
Da8F+eK+5pJp+UxaSEGKKsbnT40Q89bVWYyEfxY8X8VB741kRc8H6O3b
-----END PRIVATE KEY-----`;

const FIXTURE_KEY_ID = 'lcT5hab7RLm2mLWD_opYRQ_zZc0SZSTns0lrUE_t_7g';

const ACCOUNT = 'api.v1.user.account.AccountService';
const GET_CODE = `${ACCOUNT}/GetConfirmationCode`;
const CHECK_CODE = `${ACCOUNT}/CheckConfirmationCode`;
const GET_TOKEN = `${ACCOUNT}/GetToken`;
const RENEW_ACCESS = `${ACCOUNT}/RenewAccess`;

const FIXED_MS = 1764864000250;
const FIXED_SECONDS = 1764864000;
const FIXTURE_ACCESS = 'access-token-fixture';
const FIXTURE_RENEW = 'renew-token-fixture';

type Handler = (request: Buffer) => Buffer | Promise<Buffer>;

interface Call {
    method: string;
    request: Buffer;
    token?: string;
}

interface FakeLog extends ILog {
    messages: string[];
}

function makeLog(): FakeLog {
    const messages: string[] = [];
    const capture = (...args: any[]): void => {
        messages.push(args.map(value => String(value)).join(' '));
    };
    const log = capture as any;
    log.debug = capture;
    log.info = capture;
    log.warn = capture;
    log.error = capture;
    log.log = capture;
    log.messages = messages;
    return log as FakeLog;
}

interface Harness {
    auth: TionAuth;
    calls: Call[];
    log: FakeLog;
    setClock(ms: number): void;
    setServerOffset(ms: number | undefined): void;
    freezeRawServerTime(ms: number | undefined): void;
    setHandler(method: string, handler: Handler): void;
}

function makeHarness(handlers: Record<string, Handler> = {}): Harness {
    const calls: Call[] = [];
    const active: Record<string, Handler> = {...handlers};
    let clockMs = FIXED_MS;
    let serverOffsetMs: number | undefined;
    let frozenRawServerMs: number | undefined;

    const transport = {
        unary: async (method: string, request: Buffer, options?: {token?: string}): Promise<Buffer> => {
            calls.push({
                method,
                request: Buffer.from(request),
                token: options === undefined ? undefined : options.token,
            });
            const handler = active[method];
            if (handler === undefined) {
                throw new Error(`unexpected gRPC method ${method}`);
            }
            return Buffer.from(await handler(Buffer.from(request)));
        },
        serverTimeMs: (): number | undefined =>
            frozenRawServerMs !== undefined
                ? frozenRawServerMs
                : serverOffsetMs === undefined
                ? undefined
                : clockMs + serverOffsetMs,
        serverNowMs: (): number | undefined =>
            serverOffsetMs === undefined ? undefined : clockMs + serverOffsetMs,
    };

    const log = makeLog();
    const auth = new TionAuth({
        transport,
        bundlePath: getBundlePath(),
        log,
        now: () => clockMs,
    });

    return {
        auth,
        calls,
        log,
        setClock(ms: number): void {
            clockMs = ms;
        },
        setServerOffset(ms: number | undefined): void {
            serverOffsetMs = ms;
        },
        freezeRawServerTime(ms: number | undefined): void {
            frozenRawServerMs = ms;
        },
        setHandler(method: string, handler: Handler): void {
            active[method] = handler;
        },
    };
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

function timestamp(seconds: number): Buffer {
    return encodeMessage([varintField(1, seconds)]);
}

interface TokenFixture {
    accessToken: string;
    renewSessionToken?: string;
    accessExpiresAt: number;
    refreshExpiresAt: number;
}

function tokenMessage(tokens: TokenFixture): Buffer {
    const fields: ProtoField[] = [stringField(1, tokens.accessToken)];
    if (tokens.renewSessionToken !== undefined) {
        fields.push(stringField(5, tokens.renewSessionToken));
    }
    fields.push(messageField(3, timestamp(tokens.accessExpiresAt)));
    fields.push(messageField(4, timestamp(tokens.refreshExpiresAt)));
    return encodeMessage(fields);
}

function tokenResponse(tokens: TokenFixture): Buffer {
    return encodeMessage([messageField(1, tokenMessage(tokens))]);
}

function errorResponse(field: number, code: number, message: string = ''): Buffer {
    const error = encodeMessage([varintField(1, code), stringField(2, message)]);
    return encodeMessage([messageField(field, error)]);
}

type Fields = Map<number, number | Buffer>;

function readFields(buffer: Buffer): Fields {
    const reader = new ProtoReader(buffer);
    const fields: Fields = new Map();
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

function asBuffer(fields: Fields, field: number): Buffer {
    const value = fields.get(field);
    if (!Buffer.isBuffer(value)) {
        throw new Error(`field ${field} is not length-delimited`);
    }
    return value;
}

function asString(fields: Fields, field: number): string {
    return asBuffer(fields, field).toString('utf8');
}

function asNumber(fields: Fields, field: number): number {
    const value = fields.get(field);
    if (typeof value !== 'number') {
        throw new Error(`field ${field} is not a varint`);
    }
    return value;
}

function nested(fields: Fields, field: number): Fields {
    return readFields(asBuffer(fields, field));
}

function fieldNumbers(fields: Fields): number[] {
    return Array.from(fields.keys()).sort((left, right) => left - right);
}

let dir: string;

function getBundlePath(): string {
    return path.join(dir, 'homebridge-tion.auth.v2.json');
}

beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tion-auth-'));
});

afterEach(async () => {
    await fsp.rm(dir, {recursive: true, force: true});
});

function makeBundle(overrides: Partial<TokenBundle> = {}): TokenBundle {
    return {
        version: 2,
        userName: 'user@example.com',
        accessToken: FIXTURE_ACCESS,
        renewSessionToken: FIXTURE_RENEW,
        accessExpiresAt: FIXED_SECONDS + 3600,
        refreshExpiresAt: FIXED_SECONDS + 86400,
        deviceKeyPem: FIXTURE_PEM,
        savedAt: new Date(FIXED_MS).toISOString(),
        ...overrides,
    };
}

describe('getConfirmationCode', () => {
    it('sends the reference payload and returns the email token and verifier', async () => {
        const emailToken = Buffer.from('email-token-fixture');
        const harness = makeHarness({
            [GET_CODE]: () => encodeMessage([bytesField(1, emailToken)]),
        });

        const result = await harness.auth.getConfirmationCode('user@example.com', 'secret', 'captcha-token');

        expect(result.emailToken).toEqual(emailToken);
        expect(result.emailVerifier).toMatch(/^[A-Za-z0-9]{20}$/);
        expect(harness.calls).toHaveLength(1);
        expect(harness.calls[0].method).toBe(GET_CODE);
        expect(harness.calls[0].token).toBeUndefined();

        const request = readFields(harness.calls[0].request);
        expect(fieldNumbers(request)).toEqual([2, 3, 4, 5, 6]);
        expect(asString(nested(request, 2), 1)).toBe('user@example.com');
        expect(asString(nested(request, 3), 1)).toBe('secret');
        expect(asString(request, 4)).toBe('captcha-token');
        expect(asBuffer(request, 5)).toEqual(crypto.createHash('sha256').update(result.emailVerifier).digest());
        expect(asNumber(request, 6)).toBe(5);
    });

    it('rejects when the server reports an error', async () => {
        const harness = makeHarness({[GET_CODE]: () => errorResponse(2, 3, 'PasswordIsInvalid')});

        await expect(harness.auth.getConfirmationCode('user@example.com', 'wrong', 'captcha')).rejects.toThrow(
            /GetConfirmationCode rejected \(3\)/
        );
    });
});

describe('checkConfirmationCode', () => {
    it('sends the reference payload and returns the login token and new verifier', async () => {
        const emailToken = Buffer.from('email-token-fixture');
        const loginToken = Buffer.from('login-token-fixture');
        const harness = makeHarness({
            [CHECK_CODE]: () => encodeMessage([bytesField(2, loginToken)]),
        });

        const result = await harness.auth.checkConfirmationCode(' 123456 ', emailToken, 'email-verifier');

        expect(result.loginToken).toEqual(loginToken);
        expect(result.verifier).toMatch(/^[A-Za-z0-9]{20}$/);
        expect(harness.calls).toHaveLength(1);
        expect(harness.calls[0].method).toBe(CHECK_CODE);

        const request = readFields(harness.calls[0].request);
        expect(fieldNumbers(request)).toEqual([1, 2, 3, 4, 5]);
        expect(asNumber(request, 1)).toBe(123456);
        expect(asBuffer(request, 2)).toEqual(emailToken);
        expect(asString(request, 3)).toBe('email-verifier');
        expect(asBuffer(request, 4)).toEqual(crypto.createHash('sha256').update(result.verifier).digest());
        expect(asNumber(request, 5)).toBe(5);
    });

    it('rejects a non-numeric code before calling the server', async () => {
        const harness = makeHarness();

        await expect(
            harness.auth.checkConfirmationCode('not-a-code', Buffer.from('token'), 'verifier')
        ).rejects.toThrow(/valid number/);
        expect(harness.calls).toHaveLength(0);
    });

    it('rejects when the account has no password set', async () => {
        const harness = makeHarness({
            [CHECK_CODE]: () => encodeMessage([varintField(1, 1)]),
        });

        await expect(harness.auth.checkConfirmationCode('123456', Buffer.from('token'), 'verifier')).rejects.toThrow(
            /no password/
        );
    });
});

describe('getToken', () => {
    it('sends the device proof and parses the session tokens', async () => {
        const deviceKey = loadDeviceKey(FIXTURE_PEM);
        const loginToken = Buffer.from('login-token-fixture');
        const harness = makeHarness({
            [GET_TOKEN]: () =>
                tokenResponse({
                    accessToken: 'access-new',
                    renewSessionToken: 'renew-new',
                    accessExpiresAt: FIXED_SECONDS + 3600,
                    refreshExpiresAt: FIXED_SECONDS + 86400,
                }),
        });

        const tokens = await harness.auth.getToken(loginToken, 'login-verifier', deviceKey);

        expect(tokens).toEqual({
            accessToken: 'access-new',
            renewSessionToken: 'renew-new',
            accessExpiresAt: FIXED_SECONDS + 3600,
            refreshExpiresAt: FIXED_SECONDS + 86400,
        });
        expect(harness.calls).toHaveLength(1);
        expect(harness.calls[0].method).toBe(GET_TOKEN);
        expect(harness.calls[0].token).toBeUndefined();

        const request = readFields(harness.calls[0].request);
        expect(fieldNumbers(request)).toEqual([1, 2, 3]);
        expect(asBuffer(request, 1)).toEqual(loginToken);
        expect(asString(request, 2)).toBe('login-verifier');

        const proof = nested(request, 3);
        expect(fieldNumbers(proof)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(asString(proof, 1)).toBe('com.tion.magicair4');
        expect(asString(proof, 2)).toBe(FIXTURE_KEY_ID);
        expect(asString(proof, 3)).toBe(deviceKey.publicKey);
        expect(asString(proof, 4)).toBe('x963');
        expect(asString(proof, 5)).toBe('ES256');
        expect(asNumber(proof, 6)).toBe(1);
        expect(asString(proof, 7)).toBe(
            process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
        );
        expect(asString(proof, 8)).toBe('software');
    });

    it('rejects when the server reports an error', async () => {
        const harness = makeHarness({[GET_TOKEN]: () => errorResponse(2, 2, 'LoginTokenIsExpired')});

        await expect(
            harness.auth.getToken(Buffer.from('login-token'), 'verifier', loadDeviceKey(FIXTURE_PEM))
        ).rejects.toThrow(/GetToken rejected \(2\)/);
    });
});

describe('token bundle', () => {
    it('saves atomically with mode 0600 and round-trips', async () => {
        const harness = makeHarness();
        const bundle = makeBundle();

        await harness.auth.save(bundle);

        const stat = await fs.stat(getBundlePath());
        expect(stat.mode & 0o777).toBe(0o600);
        const onDisk = JSON.parse(await fs.readFile(getBundlePath(), 'utf8'));
        expect(onDisk).toEqual(bundle);
        expect(await fs.readdir(dir)).toEqual(['homebridge-tion.auth.v2.json']);
        await expect(harness.auth.load()).resolves.toEqual(bundle);
    });

    it('removes the temporary file when the rename fails', async () => {
        const harness = makeHarness();
        const target = path.join(dir, 'target');
        await fs.mkdir(target);
        const failing = new TionAuth({
            transport: {
                unary: async () => Buffer.alloc(0),
                serverTimeMs: () => undefined,
            },
            bundlePath: target,
            log: makeLog(),
            now: () => FIXED_MS,
        });

        await expect(failing.save(makeBundle())).rejects.toThrow();

        expect(await fs.readdir(dir)).toEqual(['target']);
        await expect(harness.auth.load()).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('throws AuthRequiredError for a missing bundle without leaking anything', async () => {
        const harness = makeHarness();

        const error = await harness.auth.load().then(
            () => undefined,
            (reason: Error) => reason
        );

        expect(error).toBeInstanceOf(AuthRequiredError);
        expect((error as Error).message).not.toMatch(/access-token|renew-token|PRIVATE KEY/);
    });

    it('throws AuthRequiredError for corrupt JSON without echoing its contents', async () => {
        const harness = makeHarness();
        await fs.writeFile(getBundlePath(), '{"accessToken":"super-secret-token"', 'utf8');

        const error = await harness.auth.load().then(
            () => undefined,
            (reason: Error) => reason
        );

        expect(error).toBeInstanceOf(AuthRequiredError);
        expect((error as Error).message).not.toContain('super-secret-token');
    });

    it('throws AuthRequiredError for a wrong version or invalid device key', async () => {
        const harness = makeHarness();

        await fs.writeFile(
            getBundlePath(),
            JSON.stringify({...makeBundle(), version: 1, accessToken: 'secret-access'}),
            'utf8'
        );
        await expect(harness.auth.load()).rejects.toBeInstanceOf(AuthRequiredError);
        await expect(harness.auth.load()).rejects.not.toThrow(/secret-access/);

        await fs.writeFile(getBundlePath(), JSON.stringify(makeBundle({deviceKeyPem: 'not-a-key'})), 'utf8');
        await expect(harness.auth.load()).rejects.toBeInstanceOf(AuthRequiredError);
    });
});

describe('ensureFresh', () => {
    it('does not renew with 60 seconds or more left', async () => {
        const harness = makeHarness();
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 60}));

        await expect(harness.auth.ensureFresh()).resolves.toBe(FIXTURE_ACCESS);
        expect(harness.calls).toHaveLength(0);
    });

    it('renews using the estimated server clock even when the raw last reading is frozen', async () => {
        const harness = makeHarness({
            [RENEW_ACCESS]: () =>
                tokenResponse({
                    accessToken: 'access-2',
                    renewSessionToken: 'renew-2',
                    accessExpiresAt: FIXED_SECONDS + 3600,
                    refreshExpiresAt: FIXED_SECONDS + 86400,
                }),
        });
        harness.setServerOffset(0);
        // Last header reading stuck at T0 while real time moves on by 2 seconds.
        harness.freezeRawServerTime(FIXED_MS);
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 61}));
        harness.setClock(FIXED_MS + 2000);

        await expect(harness.auth.ensureFresh()).resolves.toBe('access-2');
        expect(harness.calls.map(call => call.method)).toEqual([RENEW_ACCESS]);
    });

    it('renews inside the 60-second window with the canonical signed proof', async () => {
        const harness = makeHarness({
            [RENEW_ACCESS]: () =>
                tokenResponse({
                    accessToken: 'access-2',
                    renewSessionToken: 'renew-2',
                    accessExpiresAt: FIXED_SECONDS + 3600,
                    refreshExpiresAt: FIXED_SECONDS + 86400,
                }),
        });
        harness.setServerOffset(500);
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 59}));

        await expect(harness.auth.ensureFresh()).resolves.toBe('access-2');

        expect(harness.calls).toHaveLength(1);
        const call = harness.calls[0];
        expect(call.method).toBe(RENEW_ACCESS);
        expect(call.token).toBe(FIXTURE_ACCESS);

        const request = readFields(call.request);
        expect(fieldNumbers(request)).toEqual([1, 2, 3, 4, 5, 7, 8, 9, 10]);
        expect(asString(request, 1)).toBe(FIXTURE_RENEW);
        expect(asString(request, 2)).toBe('com.tion.magicair4');
        expect(asString(request, 3)).toBe(FIXTURE_KEY_ID);
        expect(asNumber(request, 4)).toBe(FIXED_SECONDS);
        const nonce = asString(request, 5);
        expect(Buffer.from(nonce, 'base64url')).toHaveLength(24);
        expect(asString(request, 7)).toBe(crypto.createHash('sha256').update(FIXTURE_ACCESS).digest('base64url'));
        expect(asString(request, 9)).toBe('der');
        expect(asString(request, 10)).toBe('ES256');

        const proof = buildRenewProof({
            keyId: FIXTURE_KEY_ID,
            renewSessionToken: FIXTURE_RENEW,
            accessToken: FIXTURE_ACCESS,
            ts: FIXED_SECONDS,
            nonce,
        });
        const verified = crypto.verify(
            'sha256',
            Buffer.from(proof, 'utf8'),
            {key: crypto.createPublicKey(FIXTURE_PEM), dsaEncoding: 'der'},
            Buffer.from(asString(request, 8), 'base64url')
        );
        expect(verified).toBe(true);

        const stored = await harness.auth.load();
        expect(stored.accessToken).toBe('access-2');
        expect(stored.renewSessionToken).toBe('renew-2');
        expect(stored.accessExpiresAt).toBe(FIXED_SECONDS + 3600);
        expect(stored.savedAt).toBe(new Date(FIXED_MS).toISOString());
        expect((await fs.stat(getBundlePath())).mode & 0o777).toBe(0o600);
    });

    it('retries once when the device proof is rejected', async () => {
        let attempts = 0;
        const nonces: string[] = [];
        const harness = makeHarness({
            [RENEW_ACCESS]: (request: Buffer) => {
                attempts += 1;
                nonces.push(asString(readFields(request), 5));
                return attempts === 1
                    ? errorResponse(2, 2, 'InvalidDeviceProof')
                    : tokenResponse({
                          accessToken: 'access-2',
                          accessExpiresAt: FIXED_SECONDS + 3600,
                          refreshExpiresAt: FIXED_SECONDS + 86400,
                      });
            },
        });
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 10}));

        await expect(harness.auth.ensureFresh()).resolves.toBe('access-2');

        expect(harness.calls).toHaveLength(2);
        expect(nonces).toHaveLength(2);
        expect(nonces[0]).not.toBe(nonces[1]);
    });

    it('keeps the bundle and defers a refused renewal for 15 minutes', async () => {
        const harness = makeHarness({
            [RENEW_ACCESS]: () => errorResponse(2, 1, 'InvalidSession'),
        });
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 10}));

        await expect(harness.auth.ensureFresh()).rejects.toBeInstanceOf(RenewRejectedError);
        expect(harness.calls).toHaveLength(1);
        expect((await harness.auth.load()).accessToken).toBe(FIXTURE_ACCESS);

        await expect(harness.auth.ensureFresh()).rejects.toBeInstanceOf(RenewRejectedError);
        expect(harness.calls).toHaveLength(1);

        const later = FIXED_MS + 15 * 60 * 1000;
        harness.setClock(later);
        harness.setHandler(RENEW_ACCESS, () =>
            tokenResponse({
                accessToken: 'access-3',
                renewSessionToken: 'renew-3',
                accessExpiresAt: Math.floor(later / 1000) + 3600,
                refreshExpiresAt: FIXED_SECONDS + 86400,
            })
        );

        await expect(harness.auth.ensureFresh()).resolves.toBe('access-3');
        expect(harness.calls).toHaveLength(2);
        expect((await harness.auth.load()).renewSessionToken).toBe('renew-3');
    });

    it('marks auth-required after renewal has failed for more than an hour', async () => {
        const harness = makeHarness({
            [RENEW_ACCESS]: () => errorResponse(2, 1, 'InvalidSession'),
        });
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 10}));

        await expect(harness.auth.ensureFresh()).rejects.toBeInstanceOf(RenewRejectedError);
        harness.setClock(FIXED_MS + 15 * 60 * 1000);
        await expect(harness.auth.ensureFresh()).rejects.toBeInstanceOf(RenewRejectedError);
        harness.setClock(FIXED_MS + 61 * 60 * 1000);
        await expect(harness.auth.ensureFresh()).rejects.toBeInstanceOf(AuthRequiredError);

        expect(harness.auth.authRequired).toBe(true);
        expect(harness.calls).toHaveLength(3);

        const error = await harness.auth.ensureFresh().then(
            () => undefined,
            (reason: Error) => reason
        );
        expect(error).toBeInstanceOf(AuthRequiredError);
        expect((error as Error).message).not.toMatch(/access-token|renew-token|PRIVATE KEY|sha256/i);
        expect(harness.calls).toHaveLength(3);
        expect((await harness.auth.load()).accessToken).toBe(FIXTURE_ACCESS);

        const logged = harness.log.messages.join('\n');
        expect(logged).not.toMatch(/access-token-fixture|renew-token-fixture|BEGIN PRIVATE KEY/);
    });

    it('requires a new login when the refresh window has expired', async () => {
        const harness = makeHarness();
        await harness.auth.save(makeBundle({accessExpiresAt: FIXED_SECONDS + 3600, refreshExpiresAt: FIXED_SECONDS}));

        await expect(harness.auth.ensureFresh()).rejects.toBeInstanceOf(AuthRequiredError);
        expect(harness.auth.authRequired).toBe(true);
        expect(harness.calls).toHaveLength(0);
    });
});
