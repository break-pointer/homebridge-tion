#!/usr/bin/env node
import fs from 'fs';
import readline from 'readline';

import {ILog} from '../homebridge/framework';
import {computeLocalHash} from '../local/hash';
import {LocalStation} from '../local/station';
import {fetchOldCloudLocations, OldCloudLocation} from './old-cloud';

// tslint:disable-next-line:interface-name
export interface HashCliOptions {
    mode: 'old-cloud' | 'guid' | 'hash';
    email?: string;
    guid?: string;
    stationGuid?: string;
    hash?: string;
    stationMac?: string;
    out?: string;
}

// tslint:disable-next-line:interface-name
export interface HashCliDeps {
    fetch: typeof fetch;
    prompt: (question: string, hidden?: boolean) => Promise<string>;
    verify: (hash: Buffer, stationMac?: string) => Promise<{zones: string[]; devices: string[]}>;
    writeFile: (path: string, data: string, mode: number) => void;
    log: (line: string) => void;
}

// tslint:disable-next-line:interface-name
interface HashResult {
    localHash: string;
    stationMac?: string;
}

const HASH_PATTERN = /^[0-9a-fA-F]{8}$/;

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

export function parseHashCliArgs(argv: string[]): HashCliOptions {
    const options: Partial<HashCliOptions> = {};
    let oldCloud = false;
    for (let index = 0; index < argv.length; index++) {
        const flag = argv[index];
        switch (flag) {
            case '--old-cloud':
                oldCloud = true;
                break;
            case '--email':
                options.email = requireValue(argv, ++index, flag);
                break;
            case '--guid':
                options.guid = requireValue(argv, ++index, flag);
                break;
            case '--station-guid':
                options.stationGuid = requireValue(argv, ++index, flag);
                break;
            case '--hash':
                options.hash = requireValue(argv, ++index, flag);
                break;
            case '--station-mac':
                options.stationMac = requireValue(argv, ++index, flag);
                break;
            case '--out':
                options.out = requireValue(argv, ++index, flag);
                break;
            default:
                throw new Error(`Unknown option: ${flag}`);
        }
    }
    const hasGuid = options.guid !== undefined || options.stationGuid !== undefined;
    const hasHash = options.hash !== undefined;
    const selectors = [oldCloud, hasGuid, hasHash].filter(selected => selected).length;
    if (selectors === 0) {
        throw new Error('Specify --old-cloud, --guid with --station-guid, or --hash');
    }
    if (selectors > 1) {
        throw new Error('Choose exactly one of --old-cloud, --guid with --station-guid, or --hash');
    }
    if (oldCloud) {
        options.mode = 'old-cloud';
    } else if (hasGuid) {
        if (options.guid === undefined || options.stationGuid === undefined) {
            throw new Error('--guid requires --station-guid');
        }
        options.mode = 'guid';
    } else {
        options.mode = 'hash';
    }
    return options as HashCliOptions;
}

function normalizeMac(mac: string): string {
    return mac.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

function selectLocation(locations: OldCloudLocation[], stationMac?: string): OldCloudLocation {
    if (stationMac !== undefined) {
        const wanted = normalizeMac(stationMac);
        const match = locations.find(location => normalizeMac(location.mac) === wanted);
        if (!match) {
            throw new Error(`No old-cloud location has the station MAC ${stationMac}`);
        }
        return match;
    }
    if (locations.length === 1) {
        return locations[0];
    }
    if (locations.length === 0) {
        throw new Error('The old-cloud account has no locations');
    }
    throw new Error('Several old-cloud locations were found; pass --station-mac to choose one');
}

function emitResult(options: HashCliOptions, result: HashResult, deps: HashCliDeps): void {
    if (options.out !== undefined) {
        const snippet: {localHash: string; stationMac?: string} = {localHash: result.localHash};
        if (result.stationMac !== undefined) {
            snippet.stationMac = result.stationMac;
        }
        deps.writeFile(options.out, `${JSON.stringify(snippet, null, 2)}\n`, 0o600);
        deps.log(`Wrote the hash snippet to ${options.out}`);
        return;
    }
    deps.log(`localHash = "${result.localHash}"`);
    if (result.stationMac !== undefined) {
        deps.log(`stationMac = "${result.stationMac}"`);
    }
}

async function runOldCloud(options: HashCliOptions, deps: HashCliDeps): Promise<number> {
    const email = options.email ?? (await deps.prompt('Email: '));
    const password = await deps.prompt('Password: ', true);
    const locations = await fetchOldCloudLocations(email, password, deps.fetch);
    const location = selectLocation(locations, options.stationMac);
    const hash = computeLocalHash(location.guid, location.uniqueKey);
    await deps.verify(hash, location.mac);
    emitResult(options, {localHash: hash.toString('hex'), stationMac: location.mac}, deps);
    return 0;
}

function runGuid(options: HashCliOptions, deps: HashCliDeps): number {
    if (options.guid === undefined || options.stationGuid === undefined) {
        throw new Error('--guid requires --station-guid');
    }
    const hash = computeLocalHash(options.guid, options.stationGuid);
    emitResult(options, {localHash: hash.toString('hex'), stationMac: options.stationMac}, deps);
    return 0;
}

async function runKnownHash(options: HashCliOptions, deps: HashCliDeps): Promise<number> {
    if (options.hash === undefined || !HASH_PATTERN.test(options.hash)) {
        throw new Error('--hash must be exactly 8 hexadecimal characters');
    }
    const hashHex = options.hash.toLowerCase();
    const hash = Buffer.from(hashHex, 'hex');
    await deps.verify(hash, options.stationMac);
    emitResult(options, {localHash: hashHex, stationMac: options.stationMac}, deps);
    return 0;
}

export async function runHashCli(argv: string[], deps: HashCliDeps): Promise<number> {
    try {
        const options = parseHashCliArgs(argv);
        switch (options.mode) {
            case 'old-cloud':
                return await runOldCloud(options, deps);
            case 'guid':
                return runGuid(options, deps);
            case 'hash':
                return await runKnownHash(options, deps);
            default:
                throw new Error(`Unsupported mode: ${options.mode}`);
        }
    } catch (error) {
        deps.log(`Error: ${asError(error).message}`);
        return 1;
    }
}

function silentLog(): ILog {
    const noop = (): void => undefined;
    return Object.assign(noop, {
        debug: noop,
        info: noop,
        warn: noop,
        error: noop,
        log: noop,
    }) as ILog;
}

async function verifyWithStation(hash: Buffer, stationMac?: string): Promise<{zones: string[]; devices: string[]}> {
    const station = new LocalStation({log: silentLog(), hash, stationMac});
    try {
        await station.start();
        const snapshot = await station.queryState();
        return {
            zones: snapshot.zones.map(zone => zone.name),
            devices: snapshot.devices.map(device => device.name),
        };
    } finally {
        station.stop();
    }
}

function promptUser(question: string, hidden?: boolean): Promise<string> {
    return new Promise(resolve => {
        const rl = readline.createInterface({input: process.stdin, output: process.stdout});
        if (hidden) {
            // Redraw only the question on every readline refresh so typed characters stay hidden.
            (rl as any)._writeToOutput = (text: string) => {
                if (typeof text === 'string' && text.indexOf(question) === 0) {
                    process.stdout.write(question);
                }
            };
        }
        rl.question(question, answer => {
            rl.close();
            if (hidden) {
                process.stdout.write('\n');
            }
            resolve(answer);
        });
    });
}

function main(): void {
    const deps: HashCliDeps = {
        fetch,
        prompt: promptUser,
        verify: verifyWithStation,
        writeFile: (path, data, mode) => {
            fs.writeFileSync(path, data, {encoding: 'utf8', mode});
            fs.chmodSync(path, mode);
        },
        log: line => process.stdout.write(`${line}\n`),
    };
    runHashCli(process.argv.slice(2), deps).then(
        code => {
            process.exitCode = code;
        },
        error => {
            process.stderr.write(`Error: ${asError(error).message}\n`);
            process.exitCode = 1;
        }
    );
}

if (require.main === module) {
    main();
}
