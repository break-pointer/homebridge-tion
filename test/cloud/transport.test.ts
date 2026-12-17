import {transferableAbortController} from 'util';
import {GrpcError, GrpcTransportError, GrpcWebTransport} from '../../src/cloud/transport';

// Jest 26's node environment does not forward AbortController from the Node realm, though Node >= 18
// exposes it globally. The polyfill is test-only: production code uses the native global.
if (typeof (global as any).AbortController === 'undefined') {
    (global as any).AbortController = transferableAbortController().constructor;
}

const BASE_URL = 'https://api-v4.magicair.tion.ru:5000';
const METHOD = 'api.v1.user.account.AccountService/GetToken';
const REQUEST = Buffer.from([0x08, 0x01, 0x12, 0x03, 0x61, 0x62, 0x63]);

interface FetchCall {
    url: string;
    init: RequestInit;
}

function frame(flag: number, payload: Buffer): Buffer {
    const header = Buffer.alloc(5);
    header[0] = flag;
    header.writeUInt32BE(payload.length, 1);
    return Buffer.concat([header, payload]);
}

function trailer(fields: Record<string, string>): Buffer {
    const text = Object.keys(fields)
        .map(key => `${key}: ${fields[key]}`)
        .join('\r\n');
    return frame(0x80, Buffer.from(`${text}\r\n`, 'utf8'));
}

const OK: Buffer = trailer({'grpc-status': '0'});

interface FakeHeaders {
    get(name: string): string | null;
}

function responseHeaders(entries: Record<string, string>): FakeHeaders {
    const values = new Map<string, string>();
    for (const name of Object.keys(entries)) {
        values.set(name.toLowerCase(), entries[name]);
    }
    return {
        get: (name: string): string | null => {
            const value = values.get(name.toLowerCase());
            return value === undefined ? null : value;
        },
    };
}

function grpcResponse(frames: Buffer[], headers: Record<string, string> = {}, status: number = 200): Response {
    const body = Buffer.concat(frames);
    return ({
        ok: status >= 200 && status < 300,
        status,
        headers: responseHeaders(headers),
        arrayBuffer: async (): Promise<ArrayBuffer> =>
            Uint8Array.from(body).buffer as ArrayBuffer,
    } as unknown) as Response;
}

function makeFetch(response: Response | (() => Response)): {fetchImpl: typeof fetch; calls: FetchCall[]} {
    const calls: FetchCall[] = [];
    const fetchImpl = jest.fn(async (url: any, init?: RequestInit) => {
        calls.push({url: String(url), init: init === undefined ? {} : init});
        return typeof response === 'function' ? response() : response;
    });
    return {fetchImpl: (fetchImpl as unknown) as typeof fetch, calls};
}

function makeTransport(
    response: Response | (() => Response),
    options: {baseUrl?: string; now?: () => number; timeoutMs?: number} = {}
): {transport: GrpcWebTransport; calls: FetchCall[]} {
    const fake = makeFetch(response);
    return {transport: new GrpcWebTransport({...options, fetchImpl: fake.fetchImpl}), calls: fake.calls};
}

function requestBody(call: FetchCall): Buffer {
    return Buffer.from(call.init.body as Uint8Array);
}

describe('request', () => {
    test('POSTs a framed request to the method URL with the required headers', async () => {
        const {transport, calls} = makeTransport(grpcResponse([OK]));

        const result = await transport.unary(METHOD, REQUEST, {token: 'token-1', locationId: 'loc-1'});

        expect(result).toEqual(Buffer.alloc(0));
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(`${BASE_URL}/${METHOD}`);
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers).toEqual({
            'content-type': 'application/grpc-web+proto',
            'x-grpc-web': '1',
            'accept-language': 'ru',
            authorization: 'Bearer token-1',
            locationid: 'loc-1',
        });
        expect(requestBody(calls[0])).toEqual(
            Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x00, REQUEST.length]), REQUEST])
        );
    });

    test('omits authorization and locationid when no token or location is given', async () => {
        const {transport, calls} = makeTransport(grpcResponse([OK]));

        await transport.unary(METHOD, Buffer.alloc(0));

        expect(calls[0].init.headers).toEqual({
            'content-type': 'application/grpc-web+proto',
            'x-grpc-web': '1',
            'accept-language': 'ru',
        });
    });

    test('uses a caller-supplied base URL and trims trailing slashes', async () => {
        const {transport, calls} = makeTransport(grpcResponse([OK]), {baseUrl: 'https://example.test:5000/'});

        await transport.unary(METHOD, Buffer.alloc(0));

        expect(calls[0].url).toBe(`https://example.test:5000/${METHOD}`);
    });

    test('frames a large request with a big-endian uint32 length', async () => {
        const {transport, calls} = makeTransport(grpcResponse([OK]));
        const request = Buffer.alloc(65536, 0xab);

        await transport.unary(METHOD, request);

        const body = requestBody(calls[0]);
        expect(body.subarray(0, 5)).toEqual(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x00]));
        expect(body.length).toBe(5 + request.length);
    });
});

describe('response', () => {
    test('returns the payload of a single data frame', async () => {
        const payload = Buffer.from([0x0a, 0x03, 0x66, 0x6f, 0x6f]);
        const {transport} = makeTransport(
            grpcResponse([frame(0x00, payload), trailer({'grpc-status': '0', 'grpc-message': 'ok'})])
        );

        await expect(transport.unary(METHOD, Buffer.alloc(0))).resolves.toEqual(payload);
    });

    test('concatenates multiple data frames and ignores trailers', async () => {
        const {transport} = makeTransport(
            grpcResponse([frame(0x00, Buffer.from([1, 2])), frame(0x00, Buffer.from([3])), OK])
        );

        await expect(transport.unary(METHOD, Buffer.alloc(0))).resolves.toEqual(Buffer.from([1, 2, 3]));
    });

    test('accepts a trailer-only response', async () => {
        const {transport} = makeTransport(grpcResponse([trailer({'grpc-status': '0'})]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).resolves.toEqual(Buffer.alloc(0));
    });

    test('maps a non-zero grpc-status to GrpcError', async () => {
        const {transport} = makeTransport(
            grpcResponse([trailer({'grpc-status': '5', 'grpc-message': 'device%20not%20found'})])
        );

        const error = await transport.unary(METHOD, Buffer.alloc(0)).catch(caught => caught);
        expect(error).toBeInstanceOf(GrpcError);
        expect(error).toMatchObject({status: 5, message: 'device not found'});
    });

    test('rejects a truncated frame header with a typed error', async () => {
        const {transport} = makeTransport(grpcResponse([Buffer.from([0x00, 0x00, 0x00])]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('rejects a truncated frame payload with a typed error', async () => {
        const truncated = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x05, 0x01, 0x02]);
        const {transport} = makeTransport(grpcResponse([truncated]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('rejects an empty response as missing frames', async () => {
        const {transport} = makeTransport(grpcResponse([]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('rejects a data-only response with no trailer status', async () => {
        const {transport} = makeTransport(grpcResponse([frame(0x00, Buffer.from([1]))]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('rejects a non-numeric grpc-status', async () => {
        const {transport} = makeTransport(grpcResponse([trailer({'grpc-status': 'unavailable'})]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('rejects an empty grpc-status instead of treating it as success', async () => {
        const {transport} = makeTransport(grpcResponse([trailer({'grpc-status': ''})]));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('wraps a response body read failure in a typed error', async () => {
        const response = grpcResponse([OK]);
        (response as any).arrayBuffer = async () => {
            throw new Error('connection reset');
        };
        const {transport} = makeTransport(response);

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('rejects an HTTP error response with a typed error', async () => {
        const {transport} = makeTransport(grpcResponse([], {}, 503));

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });

    test('wraps a fetch rejection in a typed error', async () => {
        const fetchImpl = (async () => {
            throw new Error('network down');
        }) as unknown as typeof fetch;
        const transport = new GrpcWebTransport({fetchImpl});

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toBeInstanceOf(GrpcTransportError);
    });
});

describe('request timeout', () => {
    function hangingFetch(): jest.Mock<Promise<Response>, [any, RequestInit?]> {
        return jest.fn(
            (_url: any, init?: RequestInit): Promise<Response> =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init === undefined ? undefined : init.signal;
                    if (signal === undefined || signal === null) {
                        return;
                    }
                    signal.addEventListener('abort', () => reject(new Error('aborted')));
                })
        );
    }

    test('aborts a hung request and rejects with the configured timeout', async () => {
        const fetchImpl = hangingFetch();
        const transport = new GrpcWebTransport({
            fetchImpl: fetchImpl as unknown as typeof fetch,
            timeoutMs: 15,
        });

        const error = await transport.unary(METHOD, Buffer.alloc(0)).catch(caught => caught);

        expect(error).toBeInstanceOf(GrpcTransportError);
        expect(error.message).toContain('timed out after 15 ms');
    });

    test('still resolves a fast response when a timeout is configured', async () => {
        const {transport} = makeTransport(grpcResponse([OK]), {timeoutMs: 1000});

        await expect(transport.unary(METHOD, Buffer.alloc(0))).resolves.toEqual(Buffer.alloc(0));
    });
});

describe('server time', () => {
    test('prefers x-server-time-ms over the Date header', async () => {
        const {transport} = makeTransport(
            grpcResponse([OK], {
                'x-server-time-ms': '1700000000000',
                date: 'Wed, 21 Oct 2015 07:28:00 GMT',
            })
        );
        expect(transport.serverTimeMs()).toBeUndefined();

        await transport.unary(METHOD, Buffer.alloc(0));

        expect(transport.serverTimeMs()).toBe(1700000000000);
    });

    test('falls back to the Date header', async () => {
        const date = 'Wed, 21 Oct 2015 07:28:00 GMT';
        const {transport} = makeTransport(grpcResponse([OK], {date}));

        await transport.unary(METHOD, Buffer.alloc(0));

        expect(transport.serverTimeMs()).toBe(Date.parse(date));
    });

    test('falls back to the Date header when x-server-time-ms is invalid', async () => {
        const date = 'Wed, 21 Oct 2015 07:28:00 GMT';
        const {transport} = makeTransport(grpcResponse([OK], {'x-server-time-ms': '', date}));

        await transport.unary(METHOD, Buffer.alloc(0));

        expect(transport.serverTimeMs()).toBe(Date.parse(date));
    });

    test('stays undefined when the response carries no server time', async () => {
        const {transport} = makeTransport(grpcResponse([OK]));

        await transport.unary(METHOD, Buffer.alloc(0));

        expect(transport.serverTimeMs()).toBeUndefined();
    });

    test('updates the cached server time on every response', async () => {
        const responses = [
            () => grpcResponse([OK], {'x-server-time-ms': '1700000000000'}),
            () => grpcResponse([OK], {'x-server-time-ms': '1700000060000'}),
        ];
        const {transport} = makeTransport(() => responses.shift()!());

        await transport.unary(METHOD, Buffer.alloc(0));
        expect(transport.serverTimeMs()).toBe(1700000000000);
        await transport.unary(METHOD, Buffer.alloc(0));
        expect(transport.serverTimeMs()).toBe(1700000060000);
    });

    test('estimates the current server time from the last reading and elapsed local time', async () => {
        let local = 1700000000000;
        const {transport} = makeTransport(
            grpcResponse([OK], {'x-server-time-ms': '1699999990000'}),
            {now: () => local}
        );
        expect(transport.serverNowMs()).toBeUndefined();

        await transport.unary(METHOD, Buffer.alloc(0));
        expect(transport.serverTimeMs()).toBe(1699999990000);
        expect(transport.serverNowMs()).toBe(1699999990000);

        local += 5000;
        expect(transport.serverNowMs()).toBe(1699999995000);
    });

    test('captures the server time from an HTTP error response', async () => {
        let local = 1700000000000;
        const {transport} = makeTransport(
            grpcResponse([], {'x-server-time-ms': '1699999990000'}, 401),
            {now: () => local}
        );

        await expect(transport.unary(METHOD, Buffer.alloc(0))).rejects.toThrow(/HTTP 401/);
        expect(transport.serverTimeMs()).toBe(1699999990000);
        expect(transport.serverNowMs()).toBe(1699999990000);
    });
});
