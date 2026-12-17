import { parseLocalHash, resolveTransport, sanitize, validate } from '../src/platform_config';

function makeLog(): any {
    return Object.assign(jest.fn(), {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        log: jest.fn(),
    });
}

const log = makeLog();

beforeEach(() => jest.clearAllMocks());

describe('transport inference', () => {

    test('a valid localHash infers the local transport', () => {
        const config: any = { name: 'Tion', localHash: '01020304' };

        expect(resolveTransport(config, false)).toBe('local');
        expect(sanitize(log, config, false).transport).toBe('local');
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('local'));
    });

    test('a cloud bundle infers the cloud transport when there is no localHash', () => {
        const config: any = { name: 'Tion' };

        expect(resolveTransport(config, true)).toBe('cloud');
        expect(sanitize(log, config, true).transport).toBe('cloud');
        expect(config.requestTimeout).toBe(30000);
        expect(config.pollInterval).toBeUndefined();
    });

    test('neither source leaves the transport unresolved and validation names both remedies', () => {
        const config: any = { name: 'Tion' };

        expect(resolveTransport(config, false)).toBeUndefined();
        expect(sanitize(log, config, false).transport).toBeUndefined();
        expect(validate(log, config)).toBe(false);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('localHash'));
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('tion-login'));
    });

    test('an explicit transport wins over inference', () => {
        expect(resolveTransport({ transport: 'cloud', localHash: 'aabbccdd' } as any, false)).toBe('cloud');
        expect(resolveTransport({ transport: 'local' } as any, true)).toBe('local');
    });
});

describe('explicit cloud config', () => {

    test('keeps cloud settings and drops pollInterval with a warning', () => {
        const config: any = {
            name: 'Tion', transport: 'cloud', homeName: 'Home', cloudEmail: 'user@example.com', pollInterval: 10,
        };

        sanitize(log, config, false);

        expect(config.transport).toBe('cloud');
        expect(config.homeName).toBe('Home');
        expect(config.cloudEmail).toBe('user@example.com');
        expect(config.requestTimeout).toBe(30000);
        expect(config.pollInterval).toBeUndefined();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('pollInterval'));
        expect(validate(log, config)).toBe(true);
    });

    test('requestTimeout accepts 1000..60000 for cloud', () => {
        for (const value of [1000, 30000, 60000]) {
            const config: any = { name: 'Tion', transport: 'cloud', requestTimeout: value };
            expect(sanitize(log, { ...config }, false).requestTimeout).toBe(value);
        }
    });

    test('out-of-range cloud requestTimeout falls back to 30000', () => {
        for (const value of [999, 60001]) {
            const config: any = { name: 'Tion', transport: 'cloud', requestTimeout: value };
            expect(sanitize(log, { ...config }, false).requestTimeout).toBe(30000);
        }
    });

    test('cloud validation does not require the bundle file', () => {
        const config: any = { name: 'Tion', transport: 'cloud' };

        sanitize(log, config, false);

        expect(validate(log, config)).toBe(true);
    });
});

describe('explicit local config', () => {

    test('local without a valid localHash fails validation', () => {
        const config: any = { name: 'Tion', transport: 'local' };

        sanitize(log, config, false);

        expect(validate(log, config)).toBe(false);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('localHash'));
    });

    test('local uses the local timeout range and drops homeName with a warning', () => {
        const config: any = { name: 'Tion', transport: 'local', localHash: 'aabbccdd', homeName: 'Home' };

        sanitize(log, config, false);

        expect(config.requestTimeout).toBe(3000);
        expect(config.pollInterval).toBe(10);
        expect(config.homeName).toBeUndefined();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('homeName'));
        expect(validate(log, config)).toBe(true);
    });

    test('local out-of-range values fall back to defaults', () => {
        const config: any = {
            name: 'Tion', localHash: 'aabbccdd', co2Threshold: 2501, pollInterval: 4, requestTimeout: 999,
        };

        sanitize(log, config, false);

        expect(config.co2Threshold).toBe(800);
        expect(config.percentSpeed).toBe(false);
        expect(config.pollInterval).toBe(10);
        expect(config.requestTimeout).toBe(3000);
    });
});

describe('invalid values and migration', () => {

    test('an invalid transport enum fails validation', () => {
        const config: any = { name: 'Tion', transport: 'gcs' };

        sanitize(log, config, false);

        expect(validate(log, config)).toBe(false);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('transport'));
    });

    test('missing or invalid localHash fails validation', () => {
        expect(validate(log, { name: 'Tion', localHash: 'xyz' } as any)).toBe(false);
        expect(validate(log, { name: 'Tion' } as any)).toBe(false);
        expect(validate(log, { name: 'Tion', localHash: 12345678 } as any)).toBe(false);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('localHash'));
    });

    test('every removed field is deleted with a warning', () => {
        const config: any = {
            name: 'Tion', localHash: 'aabbccdd',
            userName: 'x', password: 'y', stationName: 'Station', getStateDebounce: 5000,
        };

        sanitize(log, config, false);

        for (const field of ['userName', 'password', 'stationName', 'getStateDebounce']) {
            expect(config[field]).toBeUndefined();
            expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(field));
        }
    });

    test('apiRequestTimeout maps to requestTimeout when the new key is absent', () => {
        const config: any = { name: 'Tion', localHash: 'aabbccdd', apiRequestTimeout: 1500 };

        sanitize(log, config, false);

        expect(config.requestTimeout).toBe(1500);
        expect(config.apiRequestTimeout).toBeUndefined();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('apiRequestTimeout'));
    });

    test('apiRequestTimeout does not override an explicit requestTimeout', () => {
        const config: any = { name: 'Tion', localHash: 'aabbccdd', requestTimeout: 4000, apiRequestTimeout: 1500 };

        sanitize(log, config, false);

        expect(config.requestTimeout).toBe(4000);
        expect(config.apiRequestTimeout).toBeUndefined();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('apiRequestTimeout'));
    });

    test('parseLocalHash returns the 4 bytes', () => {
        expect(parseLocalHash('aabbccdd').toString('hex')).toBe('aabbccdd');
        expect(() => parseLocalHash('aabbcc')).toThrow();
    });
});
