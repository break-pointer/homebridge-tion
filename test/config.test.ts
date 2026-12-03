import { parseLocalHash, sanitize, validate } from '../src/platform_config';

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

describe('Test Platform Config', () => {

    test('defaults are applied and removed cloud fields are warned away', () => {
        const config: any = { name: 'Tion', localHash: 'aabbccdd',
            userName: 'x', password: 'y', homeName: 'Home', apiRequestTimeout: 1500 };

        expect(sanitize(log, config)).toEqual({
            name: 'Tion', localHash: 'aabbccdd', co2Threshold: 800,
            percentSpeed: false, pollInterval: 10, requestTimeout: 3000,
        });
        expect(config.userName).toBeUndefined();
    });

    test('missing or invalid localHash fails validation', () => {
        expect(validate(log, { name: 'Tion', localHash: 'xyz' } as any)).toBe(false);
        expect(validate(log, { name: 'Tion' } as any)).toBe(false);
        expect(validate(log, { name: 'Tion', localHash: 12345678 } as any)).toBe(false);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('tion-local-hash'));
    });

    test('parseLocalHash returns the 4 bytes', () => {
        expect(parseLocalHash('aabbccdd').toString('hex')).toBe('aabbccdd');
        expect(() => parseLocalHash('aabbcc')).toThrow();
    });

    test('out-of-range values fall back to defaults', () => {
        const config: any = {
            name: 'Tion', localHash: 'aabbccdd',
            co2Threshold: 2501, pollInterval: 4, requestTimeout: 999,
        };

        expect(sanitize(log, config)).toEqual({
            name: 'Tion', localHash: 'aabbccdd', co2Threshold: 800,
            percentSpeed: false, pollInterval: 10, requestTimeout: 3000,
        });
    });

    test('every removed cloud field is deleted with a warning', () => {
        const config: any = {
            name: 'Tion', localHash: 'aabbccdd',
            userName: 'x', password: 'y', homeName: 'Home', stationName: 'Station',
            apiRequestTimeout: 1500, getStateDebounce: 5000,
        };

        sanitize(log, config);

        for (const field of [
            'userName',
            'password',
            'homeName',
            'stationName',
            'apiRequestTimeout',
            'getStateDebounce',
        ]) {
            expect(config[field]).toBeUndefined();
        }
        expect(log.warn).toHaveBeenCalledTimes(6);
    });
});
