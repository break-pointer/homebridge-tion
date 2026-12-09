import {IHomebridgePlatformConfig, ILog} from 'homebridge/framework';

export const PluginName = 'homebridge-tion';
export const PlatformName = 'Tion';

const DEFAULT_NAME = 'Tion';
const LOCAL_HASH_PATTERN = /^[0-9a-fA-F]{8}$/;
const REMOVED_FIELDS = ['userName', 'password', 'homeName', 'stationName', 'apiRequestTimeout', 'getStateDebounce'];

export interface ITionPlatformConfig extends IHomebridgePlatformConfig {
    name: string;
    localHash: string; // 8 hex chars, the 4-byte hash in the exact byte order sent to the station
    stationMac?: string;
    co2Threshold: number; // 0..2500, default 800
    percentSpeed: boolean; // default false
    pollInterval: number; // 5..60 seconds, default 10
    requestTimeout: number; // 1000..10000 ms, default 3000
}

export function parseLocalHash(value: string): Buffer {
    if (typeof value !== 'string' || !LOCAL_HASH_PATTERN.test(value)) {
        throw new Error('Invalid local hash: expected 8 hexadecimal characters');
    }

    return Buffer.from(value, 'hex');
}

export function validate(log: ILog, config: ITionPlatformConfig): boolean {
    if (!config || typeof config.localHash !== 'string' || !LOCAL_HASH_PATTERN.test(config.localHash)) {
        log.error('config.localHash is missing or invalid; run tion-local-hash to get it');
        return false;
    }

    return true;
}

export function sanitize(log: ILog, config: any): ITionPlatformConfig {
    sanitizeName(log, config);
    removeCloudFields(log, config);
    sanitizeLocalHash(config);
    sanitizeStationMac(log, config);

    config.co2Threshold = integerInRange(log, config, 'co2Threshold', 0, 2500, 800);
    config.percentSpeed = booleanOrDefault(log, config, 'percentSpeed', false);
    config.pollInterval = integerInRange(log, config, 'pollInterval', 5, 60, 10);
    config.requestTimeout = integerInRange(log, config, 'requestTimeout', 1000, 10000, 3000);

    return config;
}

function sanitizeName(log: ILog, config: any): void {
    if (!config.name || typeof config.name !== 'string') {
        log.warn('config.name has incompatible value, setting "Tion"');
        config.name = DEFAULT_NAME;
    }
}

function removeCloudFields(log: ILog, config: any): void {
    for (const field of REMOVED_FIELDS) {
        if (!(field in config)) {
            continue;
        }

        if (field === 'homeName') {
            log.warn('config.homeName is no longer supported; set stationMac to choose the station');
        } else {
            log.warn(`config.${field} is no longer supported in local mode, removing`);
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
