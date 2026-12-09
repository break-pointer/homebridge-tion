/**
 * NATS-over-WebSocket transport for the Tion MagicAir 4 cloud.
 *
 * The gateway speaks a small subset of the NATS text protocol over a
 * WebSocket opened with the `maprot` subprotocol: the server sends `INFO`,
 * the client answers with `CONNECT` and `PING`, then exchanges `SUB`/`UNSUB`/
 * `PUB` with binary `MSG`/`HMSG` payloads. This module only handles framing,
 * heartbeats and the handshake; subjects, payload encoding and reconnect
 * policy live in the caller.
 */

import WebSocket from 'ws';

export const NATS_URL = 'wss://hwgate-v4.magicair.tion.ru:443';
export const NATS_SUBPROTOCOL = 'maprot';

const PING_INTERVAL_MS = 15000;
const CONNECT_TIMEOUT_MS = 10000;
const PONG_TIMEOUT_MS = 10000;
const CRLF = Buffer.from('\r\n');
const CRLF_LENGTH = 2;

// tslint:disable-next-line:interface-name
export interface NatsSocket {
    readonly readyState: number;
    on(event: string, listener: (...args: any[]) => void): void;
    send(data: string | Buffer, callback?: (error?: Error) => void): void;
    close(): void;
}

export type NatsSocketFactory = (url: string, protocols: string[]) => NatsSocket;

// tslint:disable-next-line:interface-name
export interface NatsClientOptions {
    /** Gateway URL; defaults to the Tion MagicAir 4 NATS endpoint. */
    url?: string;
    /** Injectable socket factory; tests pass a fake so no network is used. */
    wsFactory?: NatsSocketFactory;
    /** Alias for `wsFactory`, kept for callers that prefer an explicit name. */
    createSocket?: NatsSocketFactory;
}

// tslint:disable-next-line:interface-name
export interface NatsConnectOptions {
    /** `"mapp" + keyId`, as required by the cloud gateway. */
    user: string;
    /** `accessToken + ":" + wstoken`, as required by the cloud gateway. */
    authToken: string;
    onMessage: (subject: string, payload: Buffer) => void;
    /** Called at most once when the connection ends; local `close()` does not call it. */
    onDisconnect?: (error?: Error) => void;
}

export class NatsError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'NatsError';
        Object.setPrototypeOf(this, NatsError.prototype);
    }
}

interface IMessageFrame {
    subject: string;
    sid: string;
    headerLength: number;
    payloadLength: number;
}

export class NatsClient {
    private readonly url: string;
    private readonly socketFactory: NatsSocketFactory;

    private socket?: NatsSocket;
    private connectOptions?: NatsConnectOptions;
    private connectSent = false;
    private handshakeSettled = false;
    private handshakeResolve?: () => void;
    private handshakeReject?: (error: Error) => void;
    private disconnectedNotified = false;
    private closing = false;
    private pingTimer?: NodeJS.Timeout;
    private pongTimer?: NodeJS.Timeout;
    private connectTimer?: NodeJS.Timeout;
    private buffer: Buffer = Buffer.alloc(0);
    private nextSid = 1;
    private readonly subjectSids = new Map<string, string[]>();

    public constructor(options: NatsClientOptions = {}) {
        this.url = options.url === undefined ? NATS_URL : options.url;
        this.socketFactory = options.wsFactory || options.createSocket || defaultSocketFactory;
    }

    /**
     * Open the socket and complete the INFO/CONNECT/PING/PONG handshake.
     * Resolves when the server's first PONG confirms the CONNECT.
     */
    public connect(options: NatsConnectOptions): Promise<void> {
        if (this.socket !== undefined) {
            return Promise.reject(new NatsError('NATS client is already connected'));
        }

        this.connectOptions = options;
        this.connectSent = false;
        this.handshakeSettled = false;
        this.disconnectedNotified = false;
        this.closing = false;
        this.buffer = Buffer.alloc(0);
        this.nextSid = 1;
        this.subjectSids.clear();

        return new Promise<void>((resolve, reject) => {
            this.handshakeResolve = resolve;
            this.handshakeReject = reject;

            let socket: NatsSocket;
            try {
                socket = this.socketFactory(this.url, [NATS_SUBPROTOCOL]);
            } catch (error) {
                this.handshakeSettled = true;
                this.clearHandshake();
                reject(toError(error));
                return;
            }
            this.socket = socket;

            socket.on('message', (data: unknown) => this.handleData(data));
            socket.on('error', (error: unknown) => this.handleSocketError(toError(error)));
            socket.on('close', (code: unknown, reason: unknown) => {
                const closeCode = typeof code === 'number' ? code : undefined;
                const closeReason = Buffer.isBuffer(reason) ? reason : undefined;
                this.handleSocketClose(closeCode, closeReason);
            });
            this.startConnectTimer();
        });
    }

    public subscribe(subject: string): void {
        const sid = String(this.nextSid);
        this.nextSid += 1;
        const sids = this.subjectSids.get(subject);
        if (sids === undefined) {
            this.subjectSids.set(subject, [sid]);
        } else {
            sids.push(sid);
        }
        this.send(`SUB ${subject} ${sid}\r\n`);
    }

    public unsubscribe(subject: string): void {
        const sids = this.subjectSids.get(subject);
        if (sids === undefined) {
            return;
        }
        for (const sid of sids) {
            this.send(`UNSUB ${sid}\r\n`);
        }
        this.subjectSids.delete(subject);
    }

    public publish(subject: string, payload: Buffer): void {
        const header = Buffer.from(`PUB ${subject} ${payload.length}\r\n`, 'utf8');
        this.send(Buffer.concat([header, payload, CRLF]));
    }

    /** Close the socket locally; the ping timer is cleared and `onDisconnect` is not called. */
    public close(): void {
        if (this.closing) {
            return;
        }
        this.closing = true;
        this.clearTimers();
        this.buffer = Buffer.alloc(0);
        this.subjectSids.clear();
        const socket = this.socket;
        if (socket !== undefined) {
            socket.close();
        }
    }

    private handleData(data: unknown): void {
        const chunk = toBuffer(data);
        if (chunk.length === 0) {
            return;
        }
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        this.parseBuffer();
    }

    private parseBuffer(): void {
        let offset = 0;
        while (offset < this.buffer.length) {
            const lineEnd = this.buffer.indexOf(CRLF, offset);
            if (lineEnd < 0) {
                break;
            }
            const line = this.buffer.toString('utf8', offset, lineEnd);
            if (line === '') {
                offset = lineEnd + CRLF_LENGTH;
                continue;
            }

            const frame = parseMessageLine(line);
            if (frame === undefined) {
                offset = lineEnd + CRLF_LENGTH;
                this.handleControlLine(line);
                continue;
            }

            const payloadStart = lineEnd + CRLF_LENGTH;
            // `payloadLength` is the total wire length; for HMSG it includes the headers.
            const payloadEnd = payloadStart + frame.payloadLength;
            if (this.buffer.length < payloadEnd + CRLF_LENGTH) {
                break;
            }
            const payload = this.buffer.subarray(payloadStart + frame.headerLength, payloadEnd);
            offset = payloadEnd + CRLF_LENGTH;
            this.deliver(frame.subject, payload);
        }
        this.buffer = this.buffer.subarray(offset);
    }

    private handleControlLine(line: string): void {
        if (line === 'PING') {
            this.send('PONG\r\n');
            return;
        }
        if (line === 'PONG') {
            this.handlePong();
            return;
        }
        if (line === 'INFO' || line.startsWith('INFO ')) {
            this.handleInfo();
            return;
        }
        if (line.startsWith('-ERR')) {
            this.handleErrorFrame(parseErrorLine(line));
        }
        // `+OK` and unknown control lines are ignored.
    }

    private handleInfo(): void {
        if (this.connectSent) {
            return;
        }
        this.connectSent = true;
        const options = this.connectOptions;
        if (options === undefined) {
            return;
        }

        const connect = {
            verbose: false,
            pedantic: false,
            name: 'mappV1.1.1225',
            lang: 'nats.ws',
            version: '3.3.1',
            protocol: 1,
            headers: true,
            no_responders: true,
            user: options.user,
            auth_token: options.authToken,
            subprotocols: [NATS_SUBPROTOCOL],
        };
        this.send(`CONNECT ${JSON.stringify(connect)}\r\n`);
        this.send('PING\r\n');
        this.armPongTimeout();
        this.startPingTimer();
    }

    private handlePong(): void {
        this.clearPongTimer();
        if (this.handshakeSettled) {
            return;
        }
        this.handshakeSettled = true;
        this.clearConnectTimer();
        const resolve = this.handshakeResolve;
        this.clearHandshake();
        if (resolve !== undefined) {
            resolve();
        }
    }

    private handleConnectTimeout(): void {
        this.connectTimer = undefined;
        if (this.handshakeSettled) {
            return;
        }
        this.notifyDisconnect(new NatsError('NATS connect timeout'));
        this.closeTransport();
    }

    private handlePongTimeout(): void {
        this.pongTimer = undefined;
        this.notifyDisconnect(new NatsError('NATS PONG timeout'));
        this.closeTransport();
    }

    private handleErrorFrame(message: string): void {
        this.notifyDisconnect(new NatsError(message));
        this.closeTransport();
    }

    private handleSocketError(error: Error): void {
        this.notifyDisconnect(error);
    }

    private handleSocketClose(code?: number, reason?: Buffer): void {
        if (this.closing) {
            return;
        }
        let message = code === undefined ? 'NATS connection closed' : `NATS connection closed with code ${code}`;
        if (reason !== undefined && reason.length > 0) {
            message += `: ${reason.toString('utf8')}`;
        }
        this.notifyDisconnect(new NatsError(message));
    }

    private notifyDisconnect(error?: Error): void {
        if (this.disconnectedNotified) {
            return;
        }
        this.disconnectedNotified = true;
        this.clearTimers();

        if (!this.handshakeSettled) {
            this.handshakeSettled = true;
            const reject = this.handshakeReject;
            this.handshakeResolve = undefined;
            this.handshakeReject = undefined;
            if (reject !== undefined) {
                reject(
                    error === undefined ? new NatsError('NATS connection closed before the handshake completed') : error
                );
            }
        }

        const options = this.connectOptions;
        if (options !== undefined && options.onDisconnect !== undefined) {
            options.onDisconnect(error);
        }
    }

    /**
     * Surface the concrete subject carried by the frame, not the wildcard
     * subscription pattern the sid was registered with.
     */
    private deliver(subject: string, payload: Buffer): void {
        const options = this.connectOptions;
        if (options !== undefined) {
            options.onMessage(subject, payload);
        }
    }

    private startPingTimer(): void {
        this.clearPingTimer();
        const timer = setInterval(() => {
            this.send('PING\r\n');
            this.armPongTimeout();
        }, PING_INTERVAL_MS);
        this.unrefTimer(timer);
        this.pingTimer = timer;
    }

    private armPongTimeout(): void {
        this.clearPongTimer();
        const timer = setTimeout(() => this.handlePongTimeout(), PONG_TIMEOUT_MS);
        this.unrefTimer(timer);
        this.pongTimer = timer;
    }

    private startConnectTimer(): void {
        this.clearConnectTimer();
        const timer = setTimeout(() => this.handleConnectTimeout(), CONNECT_TIMEOUT_MS);
        this.unrefTimer(timer);
        this.connectTimer = timer;
    }

    private clearPingTimer(): void {
        if (this.pingTimer !== undefined) {
            clearInterval(this.pingTimer);
            this.pingTimer = undefined;
        }
    }

    private clearPongTimer(): void {
        if (this.pongTimer !== undefined) {
            clearTimeout(this.pongTimer);
            this.pongTimer = undefined;
        }
    }

    private clearConnectTimer(): void {
        if (this.connectTimer !== undefined) {
            clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
    }

    /** Stop heartbeats and deadlines; used by `close()` and by every disconnect path. */
    private clearTimers(): void {
        this.clearPingTimer();
        this.clearPongTimer();
        this.clearConnectTimer();
    }

    /** A heartbeat or deadline alone must not keep the Node process alive. */
    private unrefTimer(timer: NodeJS.Timeout): void {
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    private clearHandshake(): void {
        this.handshakeResolve = undefined;
        this.handshakeReject = undefined;
    }

    private closeTransport(): void {
        const socket = this.socket;
        if (socket !== undefined) {
            socket.close();
        }
    }

    private send(data: string | Buffer): void {
        const socket = this.socket;
        if (socket === undefined) {
            throw new NatsError('NATS client is not connected');
        }
        // NATS-over-WebSocket expects binary frames, never WebSocket text frames.
        socket.send(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
    }
}

function defaultSocketFactory(url: string, protocols: string[]): NatsSocket {
    return new WebSocket(url, protocols) as unknown as NatsSocket;
}

function parseMessageLine(line: string): IMessageFrame | undefined {
    if (!line.startsWith('MSG ') && !line.startsWith('HMSG ')) {
        return undefined;
    }
    const tokens = line.split(' ').filter(token => token !== '');
    if (line.startsWith('MSG ')) {
        // MSG <subject> <sid> [reply] <#bytes>
        if (tokens.length < 4) {
            return undefined;
        }
        const payloadLength = parseLength(tokens[tokens.length - 1]);
        if (payloadLength === undefined) {
            return undefined;
        }
        return {subject: tokens[1], sid: tokens[2], headerLength: 0, payloadLength};
    }
    // HMSG <subject> <sid> [reply] <#header bytes> <#total bytes>
    if (tokens.length < 5) {
        return undefined;
    }
    const headerLength = parseLength(tokens[tokens.length - 2]);
    const totalLength = parseLength(tokens[tokens.length - 1]);
    if (headerLength === undefined || totalLength === undefined || headerLength > totalLength) {
        return undefined;
    }
    return {subject: tokens[1], sid: tokens[2], headerLength, payloadLength: totalLength};
}

function parseLength(value: string): number | undefined {
    if (!/^\d+$/.test(value)) {
        return undefined;
    }
    const length = Number(value);
    return Number.isSafeInteger(length) ? length : undefined;
}

function parseErrorLine(line: string): string {
    let message = line.slice('-ERR'.length).trim();
    const quoted =
        message.length >= 2 &&
        ((message.startsWith("'") && message.endsWith("'")) || (message.startsWith('"') && message.endsWith('"')));
    if (quoted) {
        message = message.slice(1, -1);
    }
    return message === '' ? 'NATS server reported an error' : message;
}

function toBuffer(data: unknown): Buffer {
    if (Buffer.isBuffer(data)) {
        return data;
    }
    if (typeof data === 'string') {
        return Buffer.from(data, 'utf8');
    }
    if (data instanceof ArrayBuffer) {
        return Buffer.from(data);
    }
    if (Array.isArray(data)) {
        return Buffer.concat(data.map(item => toBuffer(item)));
    }
    if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    return Buffer.alloc(0);
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new NatsError(String(error));
}
