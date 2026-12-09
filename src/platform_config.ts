import {IHomebridgePlatformConfig, ILog} from 'homebridge/framework';
import {Transport} from 'backend';

export const PluginName = 'homebridge-tion';
export const PlatformName = 'Tion';

const DEFAULT_NAME = 'Tion';
const LOCAL_HASH_PATTERN = /^[0-9a-fA-F]{8}$/;
const REMOVED_FIELDS = ['userName', 'password', 'stationName', 'getStateDebounce'];

export interface ITionPlatformConfig extends IHomebridgePlatformConfig {
    name: string;
    transport?: Transport;
    localHash?: string; // 8 hex chars, the 4-byte hash in the exact byte order sent to the station
    stationMac?: string;
    homeName?: string; // cloud only: selects the location by name
    cloudEmail?: string; // cloud only: expected account in the tion-login bundle
    co2Threshold: number; // 0..2500, default 800
    percentSpeed: boolean; // default false
    pollInterval: number; // local only: 5..60 seconds, default 10
    requestTimeout: number; // local 1000..10000 ms (default 3000), cloud 1000..60000 ms (default 30000)
}

export function parseLocalHash(value: string): Buffer {
    if (typeof value !== 'string' || !LOCAL_HASH_PATTERN.test(value)) {
        throw new Error('Invalid local hash: expected 8 hexadecimal characters');
    }

    return Buffer.from(value, 'hex');
}

/**
 * Resolves the transport from an explicit `transport`, else from a usable `localHash`, else from the
 * presence of a cloud bundle. `undefined` means the config cannot choose and validation must fail.
 */
export function resolveTransport(config: ITionPlatformConfig, hasCloudBundle = false): Transport | undefined {
    if (config && config.transport !== undefined) {
        return isTransport(config.transport) ? config.transport : undefined;
    }
    if (config && isValidLocalHash(config.localHash)) {
        return 'local';
    }

    return hasCloudBundle ? 'cloud' : undefined;
}

export function validate(log: ILog, config: ITionPlatformConfig): boolean {
    if (!config || typeof config !== 'object') {
        log.error('config not set');
        return false;
    }

    if (!isTransport(config.transport)) {
        log.error(
            'config.transport is missing or invalid; set "local" with a valid localHash (run tion-local-hash), ' +
                'or "cloud" after running tion-login'
        );
        return false;
    }

    if (config.transport === 'local' && !isValidLocalHash(config.localHash)) {
        log.error('config.localHash is missing or invalid; run tion-local-hash to get it');
        return false;
    }

    return true;
}

export function sanitize(log: ILog, config: any, hasCloudBundle = false): ITionPlatformConfig {
    sanitizeName(log, config);
    migrateApiRequestTimeout(log, config);
    removeDeprecatedFields(log, config);
    sanitizeLocalHash(config);
    sanitizeStationMac(log, config);
    sanitizeHomeName(log, config);
    sanitizeCloudEmail(log, config);

    const inferred = config.transport === undefined;
    const transport = resolveTransport(config, hasCloudBundle);
    if (transport !== undefined) {
        if (inferred) {
            log.info(`config.transport is not set, using "${transport}"`);
        }
        config.transport = transport;
    }

    if (transport === 'local') {
        removeCloudLocation(log, config);
    }

    config.co2Threshold = integerInRange(log, config, 'co2Threshold', 0, 2500, 800);
    config.percentSpeed = booleanOrDefault(log, config, 'percentSpeed', false);

    if (transport === 'cloud') {
        config.requestTimeout = integerInRange(log, config, 'requestTimeout', 1000, 60000, 30000);
        removePollInterval(log, config);
    } else {
        config.pollInterval = integerInRange(log, config, 'pollInterval', 5, 60, 10);
        config.requestTimeout = integerInRange(log, config, 'requestTimeout', 1000, 10000, 3000);
    }

    return config;
}

function isTransport(value: any): value is Transport {
    return value === 'local' || value === 'cloud';
}

function isValidLocalHash(value: any): boolean {
    return typeof value === 'string' && LOCAL_HASH_PATTERN.test(value.trim());
}

function sanitizeName(log: ILog, config: any): void {
    if (!config.name || typeof config.name !== 'string') {
        log.warn('config.name has incompatible value, setting "Tion"');
        config.name = DEFAULT_NAME;
    }
}

function migrateApiRequestTimeout(log: ILog, config: any): void {
    if (!('apiRequestTimeout' in config)) {
        return;
    }

    if (config.requestTimeout === undefined) {
        log.warn('config.apiRequestTimeout is deprecated, use requestTimeout; migrating the value');
        config.requestTimeout = config.apiRequestTimeout;
    } else {
        log.warn('config.apiRequestTimeout is deprecated and ignored because requestTimeout is set; removing');
    }
    delete config.apiRequestTimeout;
}

function removeDeprecatedFields(log: ILog, config: any): void {
    for (const field of REMOVED_FIELDS) {
        if (!(field in config)) {
            continue;
        }

        if (field === 'userName') {
            log.warn('config.userName is no longer supported; the account is read from the tion-login bundle ' +
                'instead, removing');
        } else {
            log.warn(`config.${field} is no longer supported, removing`);
        }
        delete config[field];
    }
}

function sanitizeLocalHash(config: any): void {
    if (typeof config.localHash === 'string') {
        config.localHash = config.localHash.trim();
    }
}

function sanitizeStationMac(log: ILog, config: any): void {
    if (!('stationMac' in config)) {
        return;
    }
    if (typeof config.stationMac !== 'string' || config.stationMac.trim() === '') {
        log.warn('config.stationMac has incompatible value, removing');
        delete config.stationMac;
        return;
    }

    config.stationMac = config.stationMac.trim();
}

function sanitizeHomeName(log: ILog, config: any): void {
    if (!('homeName' in config)) {
        return;
    }
    if (typeof config.homeName !== 'string' || config.homeName.trim() === '') {
        log.warn('config.homeName has incompatible value, removing');
        delete config.homeName;
        return;
    }

    config.homeName = config.homeName.trim();
}

function sanitizeCloudEmail(log: ILog, config: any): void {
    if (!('cloudEmail' in config)) {
        return;
    }
    if (typeof config.cloudEmail !== 'string' || config.cloudEmail.trim() === '') {
        log.warn('config.cloudEmail has incompatible value, removing');
        delete config.cloudEmail;
        return;
    }

    config.cloudEmail = config.cloudEmail.trim();
}

function removeCloudLocation(log: ILog, config: any): void {
    if ('homeName' in config) {
        log.warn('config.homeName is only supported for the cloud transport, removing');
        delete config.homeName;
    }
}

function removePollInterval(log: ILog, config: any): void {
    if (!('pollInterval' in config)) {
        return;
    }

    log.warn('config.pollInterval is only supported for the local transport, removing');
    delete config.pollInterval;
}

function integerInRange(log: ILog, config: any, field: string, min: number, max: number, fallback: number): number {
    if (!(field in config)) {
        return fallback;
    }

    const value = config[field];
    if (!Number.isInteger(value) || value < min || value > max) {
        log.warn(`config.${field} has incompatible value, setting ${fallback}`);
        return fallback;
    }

    return value;
}

function booleanOrDefault(log: ILog, config: any, field: string, fallback: boolean): boolean {
    if (!(field in config)) {
        return fallback;
    }

    const value = config[field];
    if (value !== true && value !== false) {
        log.warn(`config.${field} has incompatible value, setting ${fallback}`);
        return fallback;
    }

    return value;
}
