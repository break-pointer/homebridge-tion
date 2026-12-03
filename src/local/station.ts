import {createSocket, RemoteInfo, Socket} from 'dgram';
import os from 'os';
import {ILog} from '../homebridge/framework';
import {
    CommandResult,
    FrameCode,
    LOCAL_PORT,
    makeFrame,
    ParsedFrame,
    parseBroadcastInfo,
    parseCommandResult,
    parseFrame,
    randomRequestId,
} from './protocol';
import {decodeSystemState, StationSnapshot} from './state';

const DEFAULT_TIMEOUT_MS = 3000;
const STATE_QUERY_RETRIES = 3;
const BROADCAST_BODY_SIZE = 12;

// tslint:disable-next-line:interface-name
export interface DiscoveredStation {
    mac: string;
    macBytes: Buffer;
    host: string;
    deviceType: number;
    firmware: number;
}

// tslint:disable-next-line:interface-name
export interface LocalStationOptions {
    log: ILog;
    hash: Buffer;
    stationMac?: string;
    listenPort?: number;
    stationPort?: number;
    timeoutMs?: number;
    discoveryHosts?: string[];
}

// tslint:disable-next-line:interface-name
export interface ILocalStation {
    start(): Promise<void>;
    queryState(): Promise<StationSnapshot>;
    sendCommand(frameCode: number, body?: Buffer): Promise<void>;
    stop(): void;
}

export class StationDiscoveryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StationDiscoveryError';
        Object.setPrototypeOf(this, StationDiscoveryError.prototype);
    }
}

export class StationTimeoutError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StationTimeoutError';
        Object.setPrototypeOf(this, StationTimeoutError.prototype);
    }
}

export class IncompleteStateError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'IncompleteStateError';
        Object.setPrototypeOf(this, IncompleteStateError.prototype);
    }
}

export class CommandError extends Error {
    constructor(message: string, public readonly errorCode: number) {
        super(message);
        this.name = 'CommandError';
        Object.setPrototypeOf(this, CommandError.prototype);
    }
}

// tslint:disable-next-line:interface-name
interface RequestDestination {
    host: string;
    port: number;
}

// tslint:disable-next-line:interface-name
interface RequestOptions<T> {
    frameCode: number;
    body: Buffer;
    destinations: RequestDestination[];
    timeoutMs: number;
    acceptedFrameCodes: number[];
    onFrame: (frame: ParsedFrame, rinfo: RemoteInfo, resolve: (value: T) => void) => void;
    onTimeout: () => T | Error;
}

function normalizeMac(mac: string): string {
    return mac.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/* tslint:disable:no-bitwise */
function ipv4ToNumber(value: string): number | null {
    const parts = value.split('.');
    if (parts.length !== 4) {
        return null;
    }
    let result = 0;
    for (const part of parts) {
        const octet = Number(part);
        if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
            return null;
        }
        result = (result << 8) | octet;
    }
    return result >>> 0;
}

function numberToIpv4(value: number): string {
    return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
}

function broadcastAddress(address: string, netmask: string): string | null {
    const addr = ipv4ToNumber(address);
    const mask = ipv4ToNumber(netmask);
    if (addr === null || mask === null) {
        return null;
    }
    return numberToIpv4(((addr & mask) | (~mask >>> 0)) >>> 0);
}
/* tslint:enable:no-bitwise */

function defaultDiscoveryHosts(): string[] {
    const hosts = new Set<string>(['255.255.255.255']);
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const info of interfaces[name] ?? []) {
            const isIpv4 = info.family === 'IPv4' || (info.family as unknown as number) === 4;
            if (!isIpv4 || info.internal) {
                continue;
            }
            const broadcast = broadcastAddress(info.address, info.netmask);
            if (broadcast) {
                hosts.add(broadcast);
            }
        }
    }
    return Array.from(hosts);
}

export class LocalStation implements ILocalStation {
    private readonly log: ILog;
    private readonly hash: Buffer;
    private readonly stationMac?: string;
    private readonly listenPort: number;
    private readonly stationPort: number;
    private readonly timeoutMs: number;
    private readonly discoveryHosts: string[];

    private socket?: Socket;
    private chosen?: DiscoveredStation;
    private pendingId: number | null = null;
    private pendingHandler: ((frame: ParsedFrame, rinfo: RemoteInfo) => void) | null = null;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(opts: LocalStationOptions) {
        this.log = opts.log;
        this.hash = opts.hash;
        this.stationMac = opts.stationMac;
        this.listenPort = opts.listenPort ?? LOCAL_PORT;
        this.stationPort = opts.stationPort ?? LOCAL_PORT;
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.discoveryHosts = opts.discoveryHosts ?? defaultDiscoveryHosts();
    }

    public get selected(): DiscoveredStation | undefined {
        return this.chosen;
    }

    public start(): Promise<void> {
        return this.enqueue(async () => {
            if (this.socket) {
                return;
            }
            try {
                await this.openSocket();
                this.chosen = await this.discover();
            } catch (error) {
                this.closeSocket();
                throw error;
            }
        });
    }

    public queryState(): Promise<StationSnapshot> {
        return this.enqueue(async () => {
            const station = this.requireStation();
            let lastError: Error | undefined;
            for (let attempt = 0; attempt <= STATE_QUERY_RETRIES; attempt++) {
                try {
                    const packets = await this.collectState(station);
                    return decodeSystemState(packets, this.log);
                } catch (error) {
                    lastError = asError(error);
                    const retryable =
                        lastError instanceof IncompleteStateError || lastError instanceof StationTimeoutError;
                    if (!retryable || attempt === STATE_QUERY_RETRIES) {
                        throw lastError;
                    }
                    this.log.debug(
                        `State query failed, retrying (${attempt + 1}/${STATE_QUERY_RETRIES}): ${lastError.message}`
                    );
                }
            }
            throw lastError as Error;
        });
    }

    public sendCommand(frameCode: number, body: Buffer = Buffer.alloc(0)): Promise<void> {
        return this.enqueue(async () => {
            const station = this.requireStation();
            const result = await this.request<CommandResult>({
                frameCode,
                body: Buffer.concat([this.hash, body]),
                destinations: [this.destination(station)],
                timeoutMs: this.timeoutMs,
                acceptedFrameCodes: [FrameCode.CommandSuccess, FrameCode.CommandError],
                onFrame: (frame, rinfo, resolve) => resolve(parseCommandResult(frame.frameCode, frame.body)),
                onTimeout: () => new StationTimeoutError('Timed out waiting for the station command result'),
            });
            if (!result.success) {
                throw new CommandError(`Station rejected the command with error ${result.errorCode}`, result.errorCode);
            }
        });
    }

    public stop(): void {
        this.pendingId = null;
        this.pendingHandler = null;
        this.closeSocket();
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const result = this.queue.then(task, task);
        this.queue = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    private requireStation(): DiscoveredStation {
        if (!this.chosen) {
            throw new StationDiscoveryError('No station selected; call start() first');
        }
        return this.chosen;
    }

    private destination(station: DiscoveredStation): RequestDestination {
        return {host: station.host, port: this.stationPort};
    }

    private collectState(station: DiscoveredStation): Promise<ParsedFrame[]> {
        const packets: ParsedFrame[] = [];
        return this.request<ParsedFrame[]>({
            frameCode: FrameCode.SystemStateRequest,
            body: this.hash,
            destinations: [this.destination(station)],
            timeoutMs: this.timeoutMs,
            acceptedFrameCodes: [FrameCode.SystemStateFirst, FrameCode.SystemStateMiddle, FrameCode.SystemStateLast],
            onFrame: (frame, rinfo, resolve) => {
                packets.push(frame);
                if (frame.frameCode !== FrameCode.SystemStateLast) {
                    return;
                }
                if (frame.body.length < 4) {
                    throw new IncompleteStateError('State response ended with a truncated packet count');
                }
                const total = frame.body.readUInt32LE(0);
                if (total === 0 || packets.length !== total) {
                    throw new IncompleteStateError(`Incomplete state: received ${packets.length} of ${total} packets`);
                }
                resolve(packets);
            },
            onTimeout: () => new StationTimeoutError('Timed out waiting for the station state'),
        });
    }

    private discover(): Promise<DiscoveredStation> {
        const responses: DiscoveredStation[] = [];
        const select = (): DiscoveredStation => {
            if (this.stationMac) {
                const wanted = normalizeMac(this.stationMac);
                const match = responses.find(response => normalizeMac(response.mac) === wanted);
                if (!match) {
                    throw new StationDiscoveryError(`Tion station ${this.stationMac} was not found`);
                }
                return match;
            }
            if (responses.length === 0) {
                throw new StationDiscoveryError('No Tion station responded to discovery');
            }
            if (responses.length > 1) {
                const macs = responses.map(response => response.mac).join(', ');
                throw new StationDiscoveryError(
                    `Multiple Tion stations found; set stationMac to choose one: ${macs}`
                );
            }
            return responses[0];
        };

        return this.request<DiscoveredStation>({
            frameCode: FrameCode.Broadcast,
            body: Buffer.alloc(0),
            destinations: this.discoveryHosts.map(host => ({host, port: this.stationPort})),
            timeoutMs: this.timeoutMs,
            acceptedFrameCodes: [FrameCode.BroadcastResponse],
            onFrame: (frame, rinfo, resolve) => {
                if (frame.body.length < BROADCAST_BODY_SIZE) {
                    return;
                }
                const info = parseBroadcastInfo(frame.body);
                const station: DiscoveredStation = {
                    mac: info.mac,
                    macBytes: info.macBytes,
                    host: rinfo.address,
                    deviceType: info.deviceType,
                    firmware: info.firmware,
                };
                if (this.stationMac && normalizeMac(info.mac) === normalizeMac(this.stationMac)) {
                    resolve(station);
                    return;
                }
                if (!responses.some(response => normalizeMac(response.mac) === normalizeMac(station.mac))) {
                    responses.push(station);
                }
            },
            onTimeout: () => select(),
        });
    }

    private request<T>(options: RequestOptions<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const socket = this.socket;
            if (!socket) {
                reject(new StationTimeoutError('UDP socket is not open'));
                return;
            }
            const requestId = randomRequestId();
            let settled = false;
            let timer: NodeJS.Timeout;
            const finish = (error: Error | null, value?: T): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                if (this.pendingId === requestId) {
                    this.pendingId = null;
                    this.pendingHandler = null;
                }
                if (error) {
                    reject(error);
                } else {
                    resolve(value as T);
                }
            };
            this.pendingId = requestId;
            this.pendingHandler = (frame, rinfo) => {
                if (options.acceptedFrameCodes.indexOf(frame.frameCode) === -1) {
                    return;
                }
                try {
                    options.onFrame(frame, rinfo, value => finish(null, value));
                } catch (error) {
                    finish(asError(error));
                }
            };
            timer = setTimeout(() => {
                try {
                    const outcome = options.onTimeout();
                    if (outcome instanceof Error) {
                        finish(outcome);
                    } else {
                        finish(null, outcome);
                    }
                } catch (error) {
                    finish(asError(error));
                }
            }, options.timeoutMs);
            const outgoingFrame = makeFrame(options.frameCode, requestId, options.body);
            for (const destination of options.destinations) {
                socket.send(outgoingFrame, destination.port, destination.host, error => {
                    if (error) {
                        this.log.error(
                            `Failed to send UDP packet to ${destination.host}:${destination.port}: ${error.message}`
                        );
                    }
                });
            }
        });
    }

    private openSocket(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const socket = createSocket({type: 'udp4', reuseAddr: true});
            this.socket = socket;
            const onError = (error: Error): void => {
                socket.removeListener('listening', onListening);
                socket.removeListener('error', onError);
                socket.on('error', () => undefined);
                this.closeSocket();
                reject(error);
            };
            const onListening = (): void => {
                try {
                    socket.setBroadcast(true);
                } catch (error) {
                    onError(error as Error);
                    return;
                }
                socket.removeListener('error', onError);
                socket.on('error', error => this.log.error(`UDP socket error: ${error.message}`));
                resolve();
            };
            socket.once('error', onError);
            socket.once('listening', onListening);
            socket.on('message', (data, rinfo) => this.handleSocketMessage(data, rinfo));
            socket.bind({port: this.listenPort, address: '0.0.0.0', exclusive: false});
        });
    }

    private handleSocketMessage(data: Buffer, rinfo: RemoteInfo): void {
        const frame = parseFrame(data);
        if (!frame) {
            return;
        }
        if (frame.requestId !== this.pendingId || !this.pendingHandler) {
            return;
        }
        this.pendingHandler(frame, rinfo);
    }

    private closeSocket(): void {
        const socket = this.socket;
        this.socket = undefined;
        if (!socket) {
            return;
        }
        try {
            socket.close();
        } catch (error) {
            this.log.debug(`Ignoring UDP close error: ${asError(error).message}`);
        }
    }
}
