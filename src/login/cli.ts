#!/usr/bin/env node
/**
 * `tion-login` - link a Tion MagicAir 4 account to the Homebridge plugin.
 *
 * The helper walks the password -> SmartCaptcha -> e-mail code -> device key
 * login chain, validates the account with `GetFullStructureLocations`, and
 * writes the version-2 token bundle the cloud backend reads. Passwords and
 * tokens are never logged.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import readline from 'readline';

import {TionAuth, TokenBundle} from '../cloud/auth';
import {cloudBundlePath} from '../cloud/bundle';
import {DeviceKey, generateDeviceKey} from '../cloud/device_key';
import {CloudLocation, decodeStructure} from '../cloud/structure';
import {GrpcWebTransport} from '../cloud/transport';
import {ILog} from '../homebridge/framework';
import {CaptchaServer, createCaptchaServer} from './server';

// Public SmartCaptcha site key shipped by the MIT-licensed reference client
// `vaproloff/tion_home_assistant` 2026.11.0 (captcha.html).
export const DEFAULT_SITEKEY = 'ysc1_1957yv82UnvMkTSRqfnjpTYhNHo8TUSsbhbHdZCrb4b4a76f';

const DEFAULT_PORT = 80;
const CAPTCHA_TIMEOUT_MS = 5 * 60 * 1000;
const LOGIN_PROMPT_TIMEOUT_MS = 5 * 60 * 1000;
export const EMAIL_CODE_TIMEOUT_MS = 5 * 60 * 1000;
const EMAIL_TIMEOUT_MESSAGE = 'Timed out waiting for the Tion account email; run tion-login again';
const PASSWORD_TIMEOUT_MESSAGE = 'Timed out waiting for the password; run tion-login again';
const EMAIL_CODE_TIMEOUT_MESSAGE = 'Timed out waiting for the e-mail code; run tion-login again';
const LOCATION_METHOD = 'api.v1.scheme.location.LocationServiceReader/GetFullStructureLocations';

const USAGE = `Usage: tion-login [options]

Options:
  --email <address>      Tion account e-mail; prompted when omitted
  --persist-path <dir>   Homebridge persist directory
                         (default: ~/.homebridge/persist)
  --out <file>           Write the bundle to this exact file instead of
                         <persist-path>/homebridge-tion.auth.v2.json
  --port <number>        Local port for the captcha page (default: 80)
  --sitekey <key>        SmartCaptcha site key (default: the public Tion key)
  --password-stdin       Read the password from stdin instead of prompting
  --help                 Show this help

Run it from an installed plugin (<homebridge>/node_modules/.bin/tion-login) or
with: npx --package homebridge-tion tion-login.

Open the printed address (usually http://localhost/) on the machine running
this helper. Tion checks the captcha origin and accepts only http://localhost/
(port 80): use --port 80 on this machine, or for a remote/headless host run
the helper there on a free port (e.g. --port 8080) and from the browser
machine tunnel port 80 to it: sudo ssh -L 80:127.0.0.1:8080 <host>.
The bundle defaults to Homebridge's persist directory because that is what the
plugin reads through user.persistPath().
The tokens never go into config.json; after login the helper prints the
config lines to add ("transport": "cloud") and, with --out, where to copy the
bundle on the Homebridge host.`;

function originWarning(port: number): string {
    return (
        'Warning: Tion checks the captcha origin and accepts the page only at http://localhost/ (port 80). ' +
        'Either use --port 80 on this machine, or from the browser machine forward port 80 to this helper: ' +
        `sudo ssh -L 80:127.0.0.1:${port} <this-host>, then open http://localhost/.`
    );
}

// tslint:disable-next-line:interface-name
export interface LoginCliOptions {
    email?: string;
    persistPath: string;
    out?: string;
    port: number;
    sitekey: string;
    passwordStdin: boolean;
}

// tslint:disable-next-line:interface-name
export interface LoginDeps {
    auth: Pick<TionAuth, 'getConfirmationCode' | 'checkConfirmationCode' | 'getToken' | 'save'>;
    prompt: (question: string, hidden?: boolean, signal?: AbortSignal) => Promise<string>;
    stdin: () => Promise<string>;
    captchaToken: (options: {port: number; siteKey: string}) => Promise<string>;
    verifyStructure: (accessToken: string) => Promise<CloudLocation[]>;
    savePath: string;
    log: (line: string) => void;
    now: () => Date;
    /** E-mail code wait; defaults to `EMAIL_CODE_TIMEOUT_MS`. */
    emailCodeTimeoutMs?: number;
}

/**
 * Home of the invoking user when the helper runs under `sudo` (needed to bind
 * port 80). Without this, `sudo tion-login` would default to /root/.homebridge.
 */
function sudoUserHome(): string | undefined {
    const user = process.env.SUDO_USER;
    if (user === undefined || user === '' || typeof process.getuid !== 'function' || process.getuid() !== 0) {
        return undefined;
    }
    try {
        for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
            const fields = line.split(':');
            if (fields[0] === user && fields[5]) {
                return fields[5];
            }
        }
    } catch {
        // Fall through to the current home directory.
    }
    return undefined;
}

/** Homebridge stores its persisted data under `~/.homebridge/persist`. */
function defaultPersistPath(): string {
    return path.join(sudoUserHome() ?? os.homedir(), '.homebridge', 'persist');
}

/** Give a bundle written under sudo back to the invoking user (mode stays 0600). */
function giveSavedBundleToSudoUser(savePath: string): void {
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
        return;
    }
    const uid = Number(process.env.SUDO_UID);
    const gid = Number(process.env.SUDO_GID);
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || process.env.SUDO_USER === undefined) {
        return;
    }
    try {
        fs.chownSync(savePath, uid, gid);
    } catch {
        process.stderr.write(`Warning: could not change the owner of ${savePath} to ${process.env.SUDO_USER}\n`);
    }
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function requireValue(argv: string[], index: number, flag: string): string {
    const value = argv[index];
    if (value === undefined || value.length === 0) {
        throw new Error(`Missing value for ${flag}`);
    }
    return value;
}

function parsePort(value: string): number {
    if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid port: ${value}`);
    }
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${value}`);
    }
    return port;
}

export function parseLoginArgs(argv: string[]): LoginCliOptions {
    const options: LoginCliOptions = {
        persistPath: defaultPersistPath(),
        port: DEFAULT_PORT,
        sitekey: DEFAULT_SITEKEY,
        passwordStdin: false,
    };
    for (let index = 0; index < argv.length; index++) {
        const flag = argv[index];
        switch (flag) {
            case '--email':
                options.email = requireValue(argv, ++index, flag);
                break;
            case '--persist-path':
                options.persistPath = requireValue(argv, ++index, flag);
                break;
            case '--out':
                options.out = requireValue(argv, ++index, flag);
                break;
            case '--port':
                options.port = parsePort(requireValue(argv, ++index, flag));
                break;
            case '--sitekey':
                options.sitekey = requireValue(argv, ++index, flag);
                break;
            case '--password-stdin':
                options.passwordStdin = true;
                break;
            default:
                throw new Error(`Unknown option: ${flag}`);
        }
    }
    return options;
}

/** `--out` wins; otherwise use the bundle filename inside the persist directory. */
export function resolveBundlePath(options: LoginCliOptions): string {
    return options.out === undefined ? cloudBundlePath(options.persistPath) : options.out;
}

/**
 * Reject after `ms` unless `promise` settles first. The timer never keeps the
 * process alive, so a resolved login cannot be held open by a pending clock.
 * `onTimeout` runs before the rejection so callers can cancel their work.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string, onTimeout?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            settled = true;
            if (onTimeout !== undefined) {
                onTimeout();
            }
            reject(new Error(message));
        }, ms);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        promise.then(
            value => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

/**
 * Prompt the user with a bounded wait. When the timer fires the abort signal
 * closes the readline interface, so the prompt cannot keep the process alive.
 */
function promptWithTimeout(
    prompt: LoginDeps['prompt'],
    question: string,
    hidden: boolean | undefined,
    ms: number,
    message: string
): Promise<string> {
    const controller = new AbortController();
    return withTimeout(prompt(question, hidden, controller.signal), ms, message, () =>
        controller.abort(new Error(message))
    );
}

async function login(options: LoginCliOptions, deps: LoginDeps): Promise<number> {
    const email =
        options.email === undefined
            ? await promptWithTimeout(
                  deps.prompt,
                  'Tion account email: ',
                  undefined,
                  LOGIN_PROMPT_TIMEOUT_MS,
                  EMAIL_TIMEOUT_MESSAGE
              )
            : options.email;

    const password = options.passwordStdin
        ? (await deps.stdin()).replace(/\r?\n$/, '')
        : await promptWithTimeout(deps.prompt, 'Password: ', true, LOGIN_PROMPT_TIMEOUT_MS, PASSWORD_TIMEOUT_MESSAGE);

    const captchaToken = await deps.captchaToken({port: options.port, siteKey: options.sitekey});
    const confirmation = await deps.auth.getConfirmationCode(email, password, captchaToken);

    const emailCodeMs = deps.emailCodeTimeoutMs === undefined ? EMAIL_CODE_TIMEOUT_MS : deps.emailCodeTimeoutMs;
    const emailCode = await promptWithTimeout(
        deps.prompt,
        'E-mail code: ',
        undefined,
        emailCodeMs,
        EMAIL_CODE_TIMEOUT_MESSAGE
    );
    const loginToken = await deps.auth.checkConfirmationCode(
        emailCode,
        confirmation.emailToken,
        confirmation.emailVerifier
    );

    const deviceKey = generateDeviceKey();
    const tokens = await deps.auth.getToken(
        loginToken.loginToken,
        loginToken.verifier,
        new DeviceKey(deviceKey.privateKeyPem)
    );

    const locations = await deps.verifyStructure(tokens.accessToken);

    const bundle: TokenBundle = {
        version: 2,
        userName: email,
        accessToken: tokens.accessToken,
        renewSessionToken: tokens.renewSessionToken,
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        deviceKeyPem: deviceKey.privateKeyPem,
        savedAt: deps.now().toISOString(),
    };
    await deps.auth.save(bundle);

    deps.log(`Account: ${email}`);
    for (const location of locations) {
        deps.log(`Location: ${location.name}`);
        for (const device of location.devices) {
            deps.log(`  Device: ${device.name}`);
        }
    }
    deps.log(`Saved the Tion session to ${deps.savePath}`);
    logNextSteps(email, options, deps);
    return 0;
}

function logNextSteps(email: string, options: LoginCliOptions, deps: LoginDeps): void {
    deps.log('Next steps:');
    deps.log('  Add to the Tion platform block in Homebridge config.json:');
    deps.log('    "transport": "cloud"');
    deps.log(`    "cloudEmail": ${JSON.stringify(email)}`);
    if (options.out !== undefined) {
        deps.log('  Copy the bundle to the Homebridge host persist directory as homebridge-tion.auth.v2.json');
        deps.log('  with mode 0600. Homebridge uses <storage>/persist (by default ~/.homebridge/persist),');
        deps.log('  or <dir>/persist when started with -U <dir>.');
        deps.log('  For Homebridge in Docker, copy the file into the container persist directory');
        deps.log('  (usually /homebridge/persist) with docker cp, mode 0600.');
    } else {
        deps.log(`  The plugin reads the bundle from ${deps.savePath}.`);
    }
    deps.log('  Then restart Homebridge.');
}

/** Run one parsed login attempt; shared by `runLogin` and the bin entry point. */
export async function runLoginWithOptions(options: LoginCliOptions, deps: LoginDeps): Promise<number> {
    if (options.port !== DEFAULT_PORT) {
        deps.log(originWarning(options.port));
    }

    try {
        return await login(options, deps);
    } catch (error) {
        // Any login/validation failure ends the attempt: never retry the
        // password (account lockout risk) and never re-request the e-mail code.
        deps.log(asError(error).message);
        return 1;
    }
}

export async function runLogin(argv: string[], deps: LoginDeps): Promise<number> {
    if (argv.indexOf('--help') >= 0 || argv.indexOf('-h') >= 0) {
        deps.log(USAGE);
        return 0;
    }

    let options: LoginCliOptions;
    try {
        options = parseLoginArgs(argv);
    } catch (error) {
        deps.log(`Error: ${asError(error).message}`);
        deps.log(USAGE);
        return 2;
    }

    return runLoginWithOptions(options, deps);
}

function silentLogger(): ILog {
    const noop = (): void => undefined;
    return Object.assign(noop, {
        debug: noop,
        info: noop,
        warn: noop,
        error: noop,
        log: noop,
    }) as ILog;
}

/**
 * Read one answer from `input`. An abort closes the readline interface and
 * rejects with the signal's reason, so a timed-out prompt cannot keep the
 * process alive. The abort listener is removed once the answer arrives.
 */
export function promptUser(
    question: string,
    hidden?: boolean,
    signal?: AbortSignal,
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout
): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const rl = readline.createInterface({input, output});
        let settled = false;

        const detach = (): void => {
            if (signal !== undefined) {
                signal.removeEventListener('abort', onAbort);
            }
        };
        const onAbort = (): void => {
            if (settled) {
                return;
            }
            settled = true;
            detach();
            rl.close();
            const reason = signal === undefined ? undefined : signal.reason;
            reject(reason instanceof Error ? reason : new Error('Prompt cancelled'));
        };

        if (signal !== undefined) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort);
        }

        if (hidden) {
            // Redraw only the question on every readline refresh so typed characters stay hidden.
            (rl as any)._writeToOutput = (text: string) => {
                if (typeof text === 'string' && text.indexOf(question) === 0) {
                    output.write(question);
                }
            };
        }
        rl.question(question, answer => {
            if (settled) {
                return;
            }
            settled = true;
            detach();
            rl.close();
            if (hidden) {
                output.write('\n');
            }
            resolve(answer);
        });
    });
}

function readStdin(): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        process.stdin.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        process.stdin.on('error', reject);
    });
}

/** Start the one-shot captcha server, print its URL and wait for the token. */
function captchaFromBrowser(): (options: {port: number; siteKey: string}) => Promise<string> {
    return options =>
        new Promise<string>((resolve, reject) => {
            let settled = false;
            let server: CaptchaServer | undefined;

            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                if (server !== undefined) {
                    void server.close();
                }
                reject(new Error('Timed out waiting for the SmartCaptcha token (5 minutes)'));
            }, CAPTCHA_TIMEOUT_MS);

            server = createCaptchaServer({
                port: options.port,
                siteKey: options.siteKey,
                onToken: token => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    if (server !== undefined) {
                        void server.close();
                    }
                    resolve(token);
                },
            });

            server.listen().then(
                port => {
                    if (port === 80) {
                        process.stdout.write('Open http://localhost/ in a browser on this machine.\n');
                    } else {
                        process.stdout.write(
                            `Captcha page listening on http://127.0.0.1:${port}/. ` +
                                'Tion accepts it only at http://localhost/ (port 80): ' +
                                'open that address through the SSH tunnel, or rerun with --port 80.\n'
                        );
                    }
                },
                error => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    reject(asError(error));
                }
            );
        });
}

function main(): void {
    const argv = process.argv.slice(2);
    if (argv.indexOf('--help') >= 0 || argv.indexOf('-h') >= 0) {
        process.stdout.write(`${USAGE}\n`);
        return;
    }

    let options: LoginCliOptions;
    try {
        options = parseLoginArgs(argv);
    } catch (error) {
        process.stdout.write(`Error: ${asError(error).message}\n${USAGE}\n`);
        process.exitCode = 2;
        return;
    }

    // The plugin reads the bundle from Homebridge's `user.persistPath()`,
    // which defaults to `~/.homebridge/persist`; `--out` overrides it.
    const savePath = resolveBundlePath(options);
    const transport = new GrpcWebTransport();
    const deps: LoginDeps = {
        auth: new TionAuth({
            transport,
            bundlePath: savePath,
            log: silentLogger(),
        }),
        prompt: promptUser,
        stdin: readStdin,
        captchaToken: captchaFromBrowser(),
        verifyStructure: async accessToken => {
            const body = await transport.unary(LOCATION_METHOD, Buffer.alloc(0), {token: accessToken});
            return decodeStructure(body);
        },
        savePath,
        log: line => process.stdout.write(`${line}\n`),
        now: () => new Date(),
    };

    runLoginWithOptions(options, deps).then(
        code => {
            if (code === 0) {
                giveSavedBundleToSudoUser(savePath);
            }
            process.exitCode = code;
            // tion-login is a one-shot helper: never let a stray handle (for
            // example a readline prompt) keep the process alive after the
            // bundle was written.
            setImmediate(() => process.exit(code));
        },
        error => {
            process.stderr.write(`Error: ${asError(error).message}\n`);
            process.exitCode = 1;
            setImmediate(() => process.exit(1));
        }
    );
}

if (require.main === module) {
    main();
}
