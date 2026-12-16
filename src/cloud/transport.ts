/**
 * gRPC-Web unary transport for the Tion MagicAir 4 cloud.
 *
 * Requests are framed as `[0x00][uint32BE length][payload]` and POSTed to
 * `${baseUrl}/${method}`. Responses are a sequence of five-byte framed
 * messages: a frame whose flag has the 0x80 bit set is a trailer carrying
 * `grpc-status` / `grpc-message`; every other frame carries protobuf response
 * bytes and their payloads are concatenated.
 */

const DEFAULT_BASE_URL = 'https://api-v4.magicair.tion.ru:5000';
const DEFAULT_TIMEOUT_MS = 30000;
const FRAME_HEADER_SIZE = 5;
const TRAILER_FLAG = 0x80;
const MAX_FRAME_LENGTH = 0xffffffff;

export class GrpcError extends Error {
    public readonly status: number;

    public constructor(status: number, message: string) {
        super(message);
        this.name = 'GrpcError';
        this.status = status;
        Object.setPrototypeOf(this, GrpcError.prototype);
    }
}

export class GrpcTransportError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'GrpcTransportError';
        Object.setPrototypeOf(this, GrpcTransportError.prototype);
    }
}

// tslint:disable-next-line:interface-name
export interface GrpcWebTransportOptions {
    /** gRPC-Web endpoint; defaults to the Tion MagicAir 4 cloud. */
    baseUrl?: string;
    /** Fetch implementation; inject a fake in tests so no request leaves the process. */
    fetchImpl?: typeof fetch;
    /**
     * Clock hook shared with the other cloud modules. The transport itself
     * reports server time verbatim from response headers and does not need it.
     */
    now?: () => number;
    /** Per-request timeout in milliseconds; defaults to 30000. */
    timeoutMs?: number;
}

// tslint:disable-next-line:interface-name
export interface UnaryOptions {
    token?: string;
    locationId?: string;
}

export class GrpcWebTransport {
    private readonly baseUrl: string;
    private readonly fetchImpl: typeof fetch;
    private readonly timeoutMs: number;
    private readonly now: () => number;
    private serverTime?: number;
    private serverOffsetMs?: number;

    public constructor(options: GrpcWebTransportOptions = {}) {
        const baseUrl = options.baseUrl === undefined ? DEFAULT_BASE_URL : options.baseUrl;
        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.fetchImpl = options.fetchImpl === undefined ? fetch : options.fetchImpl;
        this.timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
        this.now = options.now === undefined ? Date.now : options.now;
    }

    /**
     * Call one unary gRPC-Web method and return the concatenated response
     * payload. A non-zero `grpc-status` trailer is rejected with `GrpcError`;
     * transport, HTTP and framing failures are rejected with
     * `GrpcTransportError`.
     */
    public async unary(method: string, request: Buffer, options: UnaryOptions = {}): Promise<Buffer> {
        const headers: Record<string, string> = {
            'content-type': 'application/grpc-web+proto',
            'x-grpc-web': '1',
            'accept-language': 'ru',
        };
        if (options.token !== undefined) {
            headers.authorization = `Bearer ${options.token}`;
        }
        if (options.locationId !== undefined) {
            headers.locationid = options.locationId;
        }

        const path = method.replace(/^\/+/, '');
        const url = `${this.baseUrl}/${path}`;
        const body = frameRequest(request);
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, this.timeoutMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }

        try {
            let response: Response;
            try {
                response = await this.fetchImpl(url, {method: 'POST', headers, body, signal: controller.signal});
            } catch (error) {
                if (timedOut) {
                    throw new GrpcTransportError(`gRPC-Web request ${path} timed out after ${this.timeoutMs} ms`);
                }
                throw new GrpcTransportError(`gRPC-Web request ${path} failed: ${describeError(error)}`);
            }
            // Even an HTTP error carries a fresh clock reading (Date or x-server-time-ms).
            this.captureServerTime(response.headers);
            if (!response.ok) {
                throw new GrpcTransportError(`gRPC-Web request ${path} failed with HTTP ${response.status}`);
            }

            let raw: ArrayBuffer;
            try {
                raw = await response.arrayBuffer();
            } catch (error) {
                throw new GrpcTransportError(`gRPC-Web response ${path} could not be read: ${describeError(error)}`);
            }
            return parseResponse(Buffer.from(raw));
        } finally {
            clearTimeout(timer);
        }
    }

    /** Latest server clock reading (milliseconds), taken from a response header. */
    public serverTimeMs(): number | undefined {
        return this.serverTime;
    }

    /**
     * Estimated current server time: the last header reading plus the local time
     * elapsed since it was captured. The raw reading is stale between calls, so
     * expiry checks must use this instead of `serverTimeMs()`.
     */
    public serverNowMs(): number | undefined {
        if (this.serverOffsetMs === undefined) {
            return undefined;
        }
        return this.now() + this.serverOffsetMs;
    }

    private captureServerTime(headers: Headers): void {
        const rawTime = headers.get('x-server-time-ms');
        if (rawTime !== null && rawTime.trim() !== '') {
            const value = Number(rawTime.trim());
            if (Number.isFinite(value)) {
                this.setServerTime(value);
                return;
            }
        }
        const rawDate = headers.get('date');
        if (rawDate !== null) {
            const value = Date.parse(rawDate);
            if (!Number.isNaN(value)) {
                this.setServerTime(value);
            }
        }
    }

    private setServerTime(value: number): void {
        this.serverTime = value;
        this.serverOffsetMs = value - this.now();
    }
}

function frameRequest(payload: Buffer): Buffer {
    if (payload.length > MAX_FRAME_LENGTH) {
        throw new GrpcTransportError(`gRPC-Web request exceeds ${MAX_FRAME_LENGTH} payload bytes`);
    }
    const header = Buffer.alloc(FRAME_HEADER_SIZE);
    header[0] = 0x00;
    header.writeUInt32BE(payload.length, 1);
    return Buffer.concat([header, payload]);
}

function parseResponse(body: Buffer): Buffer {
    if (body.length === 0) {
        throw new GrpcTransportError('empty gRPC-Web response: no frames');
    }

    const dataFrames: Buffer[] = [];
    const trailers = new Map<string, string>();
    let offset = 0;
    while (offset < body.length) {
        if (body.length - offset < FRAME_HEADER_SIZE) {
            throw new GrpcTransportError(`truncated gRPC-Web frame header at byte ${offset}`);
        }
        const flag = body[offset];
        const length = body.readUInt32BE(offset + 1);
        const start = offset + FRAME_HEADER_SIZE;
        const end = start + length;
        if (end > body.length) {
            throw new GrpcTransportError(
                `truncated gRPC-Web frame at byte ${offset}: need ${length} payload byte(s), ` +
                    `have ${body.length - start}`
            );
        }
        const payload = body.subarray(start, end);
        if (flag >= TRAILER_FLAG) {
            parseTrailer(payload, trailers);
        } else {
            dataFrames.push(payload);
        }
        offset = end;
    }

    const statusText = trailers.get('grpc-status');
    if (statusText === undefined) {
        throw new GrpcTransportError('gRPC-Web response is missing the grpc-status trailer');
    }
    const trimmedStatus = statusText.trim();
    const status = Number(trimmedStatus);
    if (!/^\d+$/.test(trimmedStatus) || !Number.isSafeInteger(status)) {
        throw new GrpcTransportError(`invalid grpc-status trailer: ${statusText}`);
    }
    if (status !== 0) {
        const message = decodeGrpcMessage(trailers.get('grpc-message') || '');
        throw new GrpcError(status, message === '' ? `gRPC status ${status}` : message);
    }
    return Buffer.concat(dataFrames);
}

function parseTrailer(payload: Buffer, trailers: Map<string, string>): void {
    for (const line of payload.toString('utf8').split('\r\n')) {
        if (line === '') {
            continue;
        }
        const separator = line.indexOf(':');
        if (separator <= 0) {
            continue;
        }
        const name = line.slice(0, separator).trim().toLowerCase();
        trailers.set(name, line.slice(separator + 1).trim());
    }
}

/** gRPC percent-encodes `grpc-message`; keep the raw text if it is malformed. */
function decodeGrpcMessage(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
