/**
 * Tiny HTTP server for the `tion-login` SmartCaptcha page.
 *
 * It binds to loopback, serves the embedded page and accepts exactly one
 * captcha token. The server is meant to live only for one login attempt: a
 * valid token is answered with 204 and then the server closes itself. Tracked
 * sockets are destroyed on close so a keep-alive browser connection cannot
 * keep the helper process alive.
 */

import {createServer, IncomingMessage, ServerResponse} from 'http';
import {Socket} from 'net';

import {captchaPage} from './page';

const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_LENGTH = 4096;

// tslint:disable-next-line:interface-name
export interface CaptchaServerOptions {
    /** Port to bind; 0 asks the OS for a free port. */
    port: number;
    /** Public SmartCaptcha site key embedded in the page. */
    siteKey: string;
    /** Called once with the first valid token; a duplicate is ignored. */
    onToken: (token: string) => void;
    /** Interface to bind; defaults to `127.0.0.1`. */
    host?: string;
}

// tslint:disable-next-line:interface-name
export interface CaptchaServer {
    /** Bind and return the actual port (useful when `port` is 0). */
    listen(): Promise<number>;
    /** Idempotent: destroy tracked sockets and wait for the listener to close. */
    close(): Promise<void>;
}

export function createCaptchaServer(options: CaptchaServerOptions): CaptchaServer {
    const host = options.host === undefined ? DEFAULT_HOST : options.host;
    const sockets = new Set<Socket>();
    let listening = false;
    let closing: Promise<void> | undefined;
    let accepted = false;

    const server = createServer((request, response) => {
        handle(request, response).catch(() => {
            if (!response.headersSent) {
                response.writeHead(500, {'content-type': 'text/plain; charset=utf-8'});
            }
            response.end('Internal error');
        });
    });

    server.on('connection', (socket: Socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const method = request.method === undefined ? '' : request.method;
        const path = request.url === undefined ? '' : request.url;

        if (method === 'GET' && path === '/') {
            const body = captchaPage(options.siteKey);
            response.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-length': Buffer.byteLength(body),
            });
            response.end(body);
            return;
        }

        if (method === 'POST' && path === '/captcha') {
            if (accepted) {
                respondNoContent(response);
                return;
            }
            const token = await readToken(request);
            if (token === undefined) {
                respondBadRequest(response);
                return;
            }
            if (accepted) {
                respondNoContent(response);
                return;
            }
            accepted = true;
            response.writeHead(204);
            response.end(() => {
                try {
                    options.onToken(token);
                } catch {
                    // The callback owns the token; a throw must not keep the
                    // server (and therefore the login helper) alive.
                }
                void close();
            });
            return;
        }

        response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'});
        response.end('Not found');
    }

    async function readToken(request: IncomingMessage): Promise<string | undefined> {
        let raw: string;
        try {
            raw = await readBody(request);
        } catch {
            return undefined;
        }
        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch {
            return undefined;
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return undefined;
        }
        const token = (value as Record<string, unknown>).token;
        if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
            return undefined;
        }
        return token;
    }

    function close(): Promise<void> {
        if (closing !== undefined) {
            return closing;
        }
        closing = new Promise<void>(resolve => {
            for (const socket of sockets) {
                socket.destroy();
            }
            sockets.clear();
            if (!listening) {
                resolve();
                return;
            }
            server.close(() => resolve());
        });
        return closing;
    }

    function listen(): Promise<number> {
        return new Promise<number>((resolve, reject) => {
            const onError = (error: Error): void => reject(error);
            server.once('error', onError);
            server.listen(options.port, host, () => {
                server.removeListener('error', onError);
                listening = true;
                const address = server.address();
                if (address === null || typeof address === 'string') {
                    reject(new Error('Captcha server has no TCP address'));
                    return;
                }
                resolve(address.port);
            });
        });
    }

    return {listen, close};
}

function readBody(request: IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        request.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Captcha request body is too large'));
                request.destroy();
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        request.on('error', reject);
    });
}

function respondNoContent(response: ServerResponse): void {
    response.writeHead(204);
    response.end();
}

function respondBadRequest(response: ServerResponse): void {
    response.writeHead(400, {'content-type': 'text/plain; charset=utf-8'});
    response.end('Bad request');
}
