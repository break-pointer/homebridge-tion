import * as http from 'http';

import {CaptchaServer, createCaptchaServer} from '../../src/login/server';

const SITEKEY = 'test-sitekey';
const TOKEN = 'captcha-token-value';

// tslint:disable-next-line:interface-name
interface TestResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

function request(port: number, method: string, path: string, body?: string): Promise<TestResponse> {
    return new Promise((resolve, reject) => {
        const headers: http.OutgoingHttpHeaders =
            body === undefined ? {} : {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)};
        const req = http.request({host: '127.0.0.1', port, method, path, headers}, res => {
            const chunks: Buffer[] = [];
            res.on('data', chunk => chunks.push(Buffer.from(chunk)));
            res.on('end', () =>
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                })
            );
        });
        req.on('error', reject);
        if (body !== undefined) {
            req.write(body);
        }
        req.end();
    });
}

describe('captcha server', () => {
    const servers: CaptchaServer[] = [];

    afterEach(async () => {
        for (const server of servers.splice(0)) {
            await server.close();
        }
    });

    async function start(onToken: (token: string) => void = jest.fn()): Promise<{server: CaptchaServer; port: number}> {
        const server = createCaptchaServer({port: 0, siteKey: SITEKEY, onToken});
        servers.push(server);
        const port = await server.listen();
        return {server, port};
    }

    test('GET / serves the captcha page with the sitekey and post target', async () => {
        const {port} = await start();
        const response = await request(port, 'GET', '/');

        expect(response.status).toBe(200);
        expect(String(response.headers['content-type'])).toContain('text/html');
        expect(response.body).toContain(SITEKEY);
        expect(response.body).toContain('/captcha');
        // The widget callback must be defined before the deferred SmartCaptcha script runs.
        expect(response.body).toContain('function onCaptchaLoad');
        expect(response.body.indexOf('function onCaptchaLoad')).toBeLessThan(response.body.indexOf('captcha.js'));
        expect(response.body).toContain('defer');
        expect(response.body).toContain("getElementById('captcha')");
    });

    test('POST /captcha accepts a token once and then closes the server', async () => {
        const onToken = jest.fn();
        const {server, port} = await start(onToken);
        const response = await request(port, 'POST', '/captcha', JSON.stringify({token: TOKEN}));

        expect(response.status).toBe(204);
        expect(onToken).toHaveBeenCalledTimes(1);
        expect(onToken).toHaveBeenCalledWith(TOKEN);

        // `close` is idempotent and resolves after the internal close finishes.
        await server.close();
        await expect(request(port, 'GET', '/')).rejects.toBeDefined();
    });

    test('POST /captcha with malformed JSON returns 400', async () => {
        const onToken = jest.fn();
        const {port} = await start(onToken);
        const response = await request(port, 'POST', '/captcha', '{not-json');

        expect(response.status).toBe(400);
        expect(onToken).not.toHaveBeenCalled();
    });

    test('POST /captcha with an empty or oversized token returns 400', async () => {
        const onToken = jest.fn();
        const {port} = await start(onToken);

        expect((await request(port, 'POST', '/captcha', JSON.stringify({token: ''}))).status).toBe(400);
        expect((await request(port, 'POST', '/captcha', JSON.stringify({token: 'x'.repeat(4097)}))).status).toBe(400);
        expect(onToken).not.toHaveBeenCalled();
    });

    test('unknown paths and methods return 404', async () => {
        const {port} = await start();

        expect((await request(port, 'GET', '/missing')).status).toBe(404);
        expect((await request(port, 'GET', '/captcha')).status).toBe(404);
        expect((await request(port, 'POST', '/')).status).toBe(404);
    });

    test('POST /captcha rejects a body over the 16 KB cap without crashing', async () => {
        const onToken = jest.fn();
        const {port} = await start(onToken);
        const response = await request(port, 'POST', '/captcha', JSON.stringify({token: 'x'.repeat(20000)}));

        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.status).toBeLessThan(500);
        expect(onToken).not.toHaveBeenCalled();
    });

    test('duplicate POSTs invoke onToken exactly once', async () => {
        const onToken = jest.fn();
        const {server, port} = await start(onToken);
        const results = await Promise.allSettled([
            request(port, 'POST', '/captcha', JSON.stringify({token: 'first'})),
            request(port, 'POST', '/captcha', JSON.stringify({token: 'second'})),
        ]);

        await server.close();
        expect(results.some(result => result.status === 'fulfilled')).toBe(true);
        expect(onToken).toHaveBeenCalledTimes(1);
    });

    test('close is idempotent', async () => {
        const {server} = await start();
        await server.close();
        await server.close();
    });
});
