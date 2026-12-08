import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {createBackend} from '../src/index';
import {CLOUD_BUNDLE_FILENAME, cloudBundlePath, hasCloudBundle} from '../src/cloud/bundle';
import {sanitize, validate} from '../src/platform_config';

function makeLog(): any {
    return Object.assign(jest.fn(), {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        log: jest.fn(),
    });
}

const realFetch = (global as any).fetch;

// `GrpcWebTransport` captures the global `fetch` when it is constructed. Jest's
// node environment does not expose Node's one, and no backend is started here,
// so a stub is enough and makes an accidental request fail loudly.
beforeAll(() => {
    (global as any).fetch = jest.fn(() => Promise.reject(new Error('unexpected network access')));
});

afterAll(() => {
    if (realFetch === undefined) {
        delete (global as any).fetch;
    } else {
        (global as any).fetch = realFetch;
    }
});

let tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tion-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of tempDirs) {
        fs.rmSync(dir, {recursive: true, force: true});
    }
    tempDirs = [];
    jest.clearAllMocks();
});

describe('hasCloudBundle', () => {
    test('reports the bundle file next to the persist directory', () => {
        const dir = makeTempDir();

        expect(cloudBundlePath(dir)).toBe(path.join(dir, CLOUD_BUNDLE_FILENAME));
        expect(hasCloudBundle(dir)).toBe(false);

        fs.writeFileSync(cloudBundlePath(dir), '{}');

        expect(hasCloudBundle(dir)).toBe(true);
    });
});

describe('createBackend', () => {
    test('a 2.x config selects the local backend after sanitize', () => {
        const dir = makeTempDir();
        const log = makeLog();
        const config: any = {name: 'Tion', localHash: 'deadbeef'};

        const sanitized = sanitize(log, config, hasCloudBundle(dir));

        expect(validate(log, sanitized)).toBe(true);
        expect(createBackend(sanitized, log, dir).transport).toBe('local');
    });

    test('an explicit cloud transport builds a cloud backend with an empty persist dir', () => {
        const dir = makeTempDir();
        const log = makeLog();
        const config: any = {name: 'Tion', transport: 'cloud'};

        const sanitized = sanitize(log, config, hasCloudBundle(dir));

        expect(validate(log, sanitized)).toBe(true);
        expect(() => createBackend(sanitized, log, dir)).not.toThrow();
        expect(createBackend(sanitized, log, dir).transport).toBe('cloud');
    });

    test('a cloud bundle infers the cloud backend', () => {
        const dir = makeTempDir();
        const log = makeLog();
        fs.writeFileSync(cloudBundlePath(dir), '{}');
        const config: any = {name: 'Tion'};

        const sanitized = sanitize(log, config, hasCloudBundle(dir));

        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('cloud'));
        expect(sanitized.transport).toBe('cloud');
        expect(validate(log, sanitized)).toBe(true);
        expect(createBackend(sanitized, log, dir).transport).toBe('cloud');
    });

    test('no localHash and no bundle fails and names both remedies', () => {
        const dir = makeTempDir();
        const log = makeLog();
        const config: any = {name: 'Tion'};

        const sanitized = sanitize(log, config, hasCloudBundle(dir));

        expect(validate(log, sanitized)).toBe(false);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('localHash'));
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('tion-login'));
    });

    test('an unresolved transport is rejected instead of falling back', () => {
        const dir = makeTempDir();
        const log = makeLog();
        const config: any = {name: 'Tion'};

        sanitize(log, config, false);

        expect(() => createBackend(config, log, dir)).toThrow(
            'config.transport is not resolved; sanitize and validate the config first'
        );
    });
});
