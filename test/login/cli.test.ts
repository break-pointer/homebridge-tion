import * as path from 'path';
import {PassThrough} from 'stream';
import * as vm from 'vm';

import {DeviceKey} from '../../src/cloud/device_key';
import {CloudLocation} from '../../src/cloud/structure';
import {LoginDeps, parseLoginArgs, promptUser, resolveBundlePath, runLogin} from '../../src/login/cli';

// Jest 26's node environment does not expose Node's AbortController; pull the
// host implementation into the sandbox so the CLI runs with its real signal.
if (typeof (global as any).AbortController === 'undefined') {
    (global as any).AbortController = vm.runInThisContext('AbortController');
}

const EMAIL = 'user@example.com';
const PASSWORD = 'correct-horse-battery-staple';
const CAPTCHA = 'captcha-token-value';
const CODE = '123456';
const ACCESS = 'access-token-value';
const RENEW = 'renew-token-value';

const LOCATIONS: CloudLocation[] = [
    {
        id: 'location-id',
        sid: 'location-sid',
        name: 'Home',
        wstoken: 'ws-token',
        rooms: [],
        devices: [
            {
                id: 'device-id',
                productId: 'breezer4',
                name: 'Breezer',
                macs: [],
                profileId: 'profile-id',
                online: true,
            },
        ],
    },
];

function makeDeps(overrides: Partial<LoginDeps> = {}): LoginDeps & {lines: string[]} {
    const lines: string[] = [];
    const deps: LoginDeps = {
        auth: {
            getConfirmationCode: jest.fn().mockResolvedValue({emailToken: Buffer.from('email'), emailVerifier: 'ev'}),
            checkConfirmationCode: jest.fn().mockResolvedValue({loginToken: Buffer.from('login'), verifier: 'lv'}),
            getToken: jest.fn().mockResolvedValue({
                accessToken: ACCESS,
                renewSessionToken: RENEW,
                accessExpiresAt: 1760000000,
                refreshExpiresAt: 1765000000,
            }),
            save: jest.fn().mockResolvedValue(undefined),
        },
        prompt: jest.fn().mockImplementation((question: string) => {
            return Promise.resolve(question === 'Password: ' ? PASSWORD : CODE);
        }),
        stdin: jest.fn().mockResolvedValue(''),
        captchaToken: jest.fn().mockResolvedValue(CAPTCHA),
        verifyStructure: jest.fn().mockResolvedValue(LOCATIONS),
        savePath: '/tmp/homebridge-persist/homebridge-tion.auth.v2.json',
        log: jest.fn((line: string) => {
            lines.push(line);
        }),
        now: () => new Date('2026-12-03T12:00:00.000Z'),
    };
    return Object.assign(deps, overrides, {lines});
}

describe('tion-login CLI', () => {
    test('writes the exact bundle and never logs secrets', async () => {
        const deps = makeDeps();
        expect(await runLogin(['--email', EMAIL, '--port', '80'], deps)).toBe(0);

        const auth = deps.auth as any;
        expect(auth.getConfirmationCode).toHaveBeenCalledTimes(1);
        expect(auth.getConfirmationCode).toHaveBeenCalledWith(EMAIL, PASSWORD, CAPTCHA);
        expect(auth.getToken).toHaveBeenCalledTimes(1);
        expect(auth.getToken.mock.calls[0][2]).toBeInstanceOf(DeviceKey);

        expect(auth.save).toHaveBeenCalledTimes(1);
        const bundle = auth.save.mock.calls[0][0];
        expect(bundle).toEqual({
            version: 2,
            userName: EMAIL,
            accessToken: ACCESS,
            renewSessionToken: RENEW,
            accessExpiresAt: 1760000000,
            refreshExpiresAt: 1765000000,
            deviceKeyPem: expect.stringMatching(/^-----BEGIN PRIVATE KEY-----/),
            savedAt: '2026-12-03T12:00:00.000Z',
        });
        expect(new Date(bundle.savedAt).toISOString()).toBe(bundle.savedAt);

        const output = deps.lines.join('\n');
        expect(output).toContain('Saved the Tion session to /tmp/homebridge-persist/homebridge-tion.auth.v2.json');
        expect(output).toContain(EMAIL);
        expect(output).toContain('Home');
        expect(output).toContain('Breezer');
        expect(output).toContain('"transport": "cloud"');
        expect(output).toContain(`"cloudEmail": "${EMAIL}"`);
        expect(output).toContain('restart Homebridge');
        for (const secret of [PASSWORD, CAPTCHA, ACCESS, RENEW]) {
            expect(output).not.toContain(secret);
        }
        expect(output).not.toContain('BEGIN PRIVATE KEY');
        const pemBody = String(bundle.deviceKeyPem)
            .replace(/-----[^-]+-----/g, '')
            .replace(/\s+/g, '');
        expect(output.replace(/\s+/g, '')).not.toContain(pemBody);
    });

    test('--out prints where the plugin expects the bundle on the Homebridge host', async () => {
        const deps = makeDeps({savePath: '/tmp/custom-bundle.json'});
        expect(await runLogin(['--email', EMAIL, '--out', '/tmp/custom-bundle.json', '--port', '80'], deps)).toBe(0);

        const output = deps.lines.join('\n');
        expect(output).toContain('Saved the Tion session to /tmp/custom-bundle.json');
        expect(output).toContain('homebridge-tion.auth.v2.json');
        expect(output).toContain('"transport": "cloud"');
        expect(output).toContain('<storage>/persist');
        expect(output).toContain('docker cp');
        expect(output).toContain('restart Homebridge');
    });

    test('a rejected e-mail code fails without retrying the password', async () => {
        const deps = makeDeps();
        (deps.auth.checkConfirmationCode as jest.Mock).mockRejectedValue(new Error('code rejected'));

        expect(await runLogin(['--email', EMAIL, '--port', '80'], deps)).toBe(1);

        expect(deps.auth.getConfirmationCode).toHaveBeenCalledTimes(1);
        expect(deps.auth.checkConfirmationCode).toHaveBeenCalledTimes(1);
        expect(deps.auth.save).not.toHaveBeenCalled();
        const passwordPrompts = (deps.prompt as jest.Mock).mock.calls.filter(call => call[0] === 'Password: ');
        expect(passwordPrompts).toHaveLength(1);
        expect(deps.lines.join('\n')).toContain('code rejected');
    });

    test('e-mail code timeout returns 1 and does not save the bundle', async () => {
        const deps = makeDeps();
        deps.emailCodeTimeoutMs = 5;
        (deps.prompt as jest.Mock).mockImplementation((question: string) =>
            question === 'Password: ' ? Promise.resolve(PASSWORD) : new Promise<string>(() => undefined)
        );

        expect(await runLogin(['--email', EMAIL, '--port', '80'], deps)).toBe(1);

        expect(deps.auth.save).not.toHaveBeenCalled();
        expect(deps.lines.join('\n')).toContain('Timed out waiting for the e-mail code; run tion-login again');
    });

    test('--port other than 80 logs the captcha origin warning', async () => {
        const deps = makeDeps();
        expect(await runLogin(['--email', EMAIL, '--port', '12345'], deps)).toBe(0);

        const output = deps.lines.join('\n');
        expect(output).toMatch(/origin/i);
        expect(output).toContain('--port 80');
        expect(output).toContain('ssh -L 80:127.0.0.1:12345');
    });

    test('resolveBundlePath prefers --out and otherwise uses the persist directory', () => {
        expect(resolveBundlePath(parseLoginArgs(['--out', '/tmp/custom-bundle.json']))).toBe('/tmp/custom-bundle.json');
        expect(resolveBundlePath(parseLoginArgs(['--persist-path', '/var/lib/homebridge/persist']))).toBe(
            path.join('/var/lib/homebridge/persist', 'homebridge-tion.auth.v2.json')
        );
    });

    test('--password-stdin reads stdin and does not call the hidden password prompt', async () => {
        const deps = makeDeps();
        (deps.stdin as jest.Mock).mockResolvedValue(`${PASSWORD}\r\n`);

        expect(await runLogin(['--email', EMAIL, '--password-stdin', '--port', '80'], deps)).toBe(0);

        expect(deps.stdin).toHaveBeenCalledTimes(1);
        const questions = (deps.prompt as jest.Mock).mock.calls.map(call => call[0]);
        expect(questions).not.toContain('Password: ');
        expect(deps.auth.getConfirmationCode).toHaveBeenCalledWith(EMAIL, PASSWORD, CAPTCHA);
    });

    test('--help returns 0 and unknown options are usage errors', async () => {
        const helpDeps = makeDeps();
        expect(await runLogin(['--help'], helpDeps)).toBe(0);
        expect(helpDeps.lines.join('\n')).toContain('--persist-path');
        expect(helpDeps.auth.getConfirmationCode as jest.Mock).not.toHaveBeenCalled();

        const errorDeps = makeDeps();
        expect(await runLogin(['--bogus'], errorDeps)).toBe(2);
        expect(errorDeps.lines.join('\n')).toContain('Unknown option');
    });

    test('promptUser rejects on abort and detaches its readline listener', async () => {
        const input = new PassThrough();
        const output = new PassThrough();
        const before = input.listenerCount('data');
        const controller = new AbortController();
        const message = 'Timed out waiting for the e-mail code; run tion-login again';

        const answer = promptUser('Code: ', false, controller.signal, input, output);
        setTimeout(() => controller.abort(new Error(message)), 5);

        await expect(answer).rejects.toThrow(message);
        await new Promise(resolve => setImmediate(resolve));
        expect(input.listenerCount('data')).toBe(before);
    });
});
