import {NatsClient, NatsError, NatsSocket, NatsSocketFactory, NATS_URL} from '../../src/cloud/nats';

interface DeliveredMessage {
    subject: string;
    payload: Buffer;
}

interface ConnectResult {
    client: NatsClient;
    socket: FakeSocket;
    sockets: FakeSocket[];
    calls: Array<{url: string; protocols: string[]}>;
    messages: DeliveredMessage[];
    disconnects: Array<Error | undefined>;
}

class FakeSocket implements NatsSocket {
    public readyState = 1;
    public readonly sent: Array<string | Buffer> = [];
    private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();

    public on(event: string, listener: (...args: any[]) => void): void {
        const registered = this.listeners.get(event);
        if (registered === undefined) {
            this.listeners.set(event, [listener]);
        } else {
            registered.push(listener);
        }
    }

    public send(data: string | Buffer, callback?: (error?: Error) => void): void {
        this.sent.push(data);
        if (callback !== undefined) {
            callback();
        }
    }

    public close(): void {
        this.readyState = 3;
        this.emit('close', 1000, Buffer.alloc(0));
    }

    public emit(event: string, ...args: any[]): void {
        const registered = this.listeners.get(event);
        if (registered === undefined) {
            return;
        }
        for (const listener of registered) {
            listener(...args);
        }
    }

    /** Deliver a raw NATS chunk from the server to the client. */
    public receive(chunk: string | Buffer): void {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        this.emit('message', buffer, true);
    }

    public sentText(): string[] {
        return this.sent.map(data => (typeof data === 'string' ? data : data.toString('utf8')));
    }

    public sentBuffer(index: number): Buffer {
        const data = this.sent[index];
        return typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    }

    public countSent(command: string): number {
        return this.sentText().filter(text => text === command).length;
    }
}

function buildClient(): {
    client: NatsClient;
    sockets: FakeSocket[];
    calls: Array<{url: string; protocols: string[]}>;
} {
    const sockets: FakeSocket[] = [];
    const calls: Array<{url: string; protocols: string[]}> = [];
    const wsFactory: NatsSocketFactory = (url, protocols) => {
        calls.push({url, protocols});
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
    };
    return {client: new NatsClient({wsFactory}), sockets, calls};
}

async function connectClient(): Promise<ConnectResult> {
    const built = buildClient();
    const messages: DeliveredMessage[] = [];
    const disconnects: Array<Error | undefined> = [];
    const connecting = built.client.connect({
        user: 'mappkey-id',
        authToken: 'access-token:wstoken',
        onMessage: (subject, payload) => messages.push({subject, payload}),
        onDisconnect: error => disconnects.push(error),
    });
    const socket = built.sockets[0];
    socket.receive('INFO {"server_id":"test"}\r\n');
    socket.receive('PONG\r\n');
    await connecting;
    return {...built, socket, messages, disconnects};
}

const INFO = 'INFO {"server_id":"test","max_payload":1048576}\r\n';

describe('NatsClient', () => {
    it('opens the Tion gateway with the maprot subprotocol', async () => {
        const {client, sockets, calls} = buildClient();
        const connecting = client.connect({
            user: 'u',
            authToken: 'a',
            onMessage: () => undefined,
        });
        sockets[0].receive(INFO);
        sockets[0].receive('PONG\r\n');
        await connecting;

        expect(calls).toEqual([{url: NATS_URL, protocols: ['maprot']}]);
        expect(NATS_URL).toBe('wss://hwgate-v4.magicair.tion.ru:443');
    });

    it('sends the exact CONNECT JSON and PING after INFO, resolving on PONG', async () => {
        const built = buildClient();
        let resolved = false;
        const connecting = built.client.connect({
            user: 'mappkey-id',
            authToken: 'access-token:wstoken',
            onMessage: () => undefined,
        });
        void connecting.then(() => {
            resolved = true;
        });
        const socket = built.sockets[0];
        socket.receive(INFO);

        const connectJson = JSON.stringify({
            verbose: false,
            pedantic: false,
            name: 'mappV1.1.1225',
            lang: 'nats.ws',
            version: '3.3.1',
            protocol: 1,
            headers: true,
            no_responders: true,
            user: 'mappkey-id',
            auth_token: 'access-token:wstoken',
            subprotocols: ['maprot'],
        });
        expect(socket.sentText()).toEqual([`CONNECT ${connectJson}\r\n`, 'PING\r\n']);

        await Promise.resolve();
        expect(resolved).toBe(false);
        socket.receive('PONG\r\n');
        await connecting;
        expect(resolved).toBe(true);
    });

    it('answers a server PING with PONG', async () => {
        const {socket} = await connectClient();
        socket.receive('PING\r\n');
        expect(socket.sentText()[socket.sentText().length - 1]).toBe('PONG\r\n');
    });

    it('sends exact SUB and UNSUB frames', async () => {
        const {client, socket} = await connectClient();
        client.subscribe('hw.tx.location.>');
        expect(socket.sentText()).toContain('SUB hw.tx.location.> 1\r\n');
        client.unsubscribe('hw.tx.location.>');
        expect(socket.sentText()).toContain('UNSUB 1\r\n');
    });

    it('sends every protocol frame as a binary WebSocket message', async () => {
        const {client, socket} = await connectClient();
        client.subscribe('hw.tx.location.>');
        client.unsubscribe('hw.tx.location.>');
        client.publish('hw.rx.location.dps.device', Buffer.from([0x01]));

        expect(socket.sent.length).toBeGreaterThan(0);
        for (const frame of socket.sent) {
            expect(Buffer.isBuffer(frame)).toBe(true);
        }
    });

    it('sends an exact PUB frame with a binary payload', async () => {
        const {client, socket} = await connectClient();
        const payload = Buffer.from([0x08, 0x01, 0x00, 0xff]);
        client.publish('hw.rx.location.dps.device', payload);
        const frame = socket.sentBuffer(socket.sent.length - 1);
        expect(frame).toEqual(
            Buffer.concat([Buffer.from('PUB hw.rx.location.dps.device 4\r\n'), payload, Buffer.from('\r\n')])
        );
    });

    it('parses MSG frames and reports the concrete subject', async () => {
        const {client, socket, messages} = await connectClient();
        client.subscribe('hw.tx.location.>');
        socket.receive('MSG hw.tx.location.device.dps 1 5\r\nhello\r\n');
        expect(messages).toEqual([{subject: 'hw.tx.location.device.dps', payload: Buffer.from('hello')}]);
    });

    it('parses HMSG frames, skipping the headers', async () => {
        const {client, socket, messages} = await connectClient();
        client.subscribe('app.location.location.*');
        socket.receive('HMSG app.location.location.event 1 6 11\r\nX: y\r\nhello\r\n');
        expect(messages).toEqual([{subject: 'app.location.location.event', payload: Buffer.from('hello')}]);
    });

    it('handles a frame split across chunks', async () => {
        const {client, socket, messages} = await connectClient();
        client.subscribe('hw.tx.location.>');
        socket.receive('MSG hw.tx.location.device.dps 1 5\r\nhel');
        expect(messages).toEqual([]);
        socket.receive('lo\r\n');
        expect(messages).toEqual([{subject: 'hw.tx.location.device.dps', payload: Buffer.from('hello')}]);
    });

    it('handles a control line split across chunks', async () => {
        const {socket} = await connectClient();
        const before = socket.countSent('PONG\r\n');
        socket.receive('PI');
        expect(socket.countSent('PONG\r\n')).toBe(before);
        socket.receive('NG\r\n');
        expect(socket.countSent('PONG\r\n')).toBe(before + 1);
    });

    it('parses several frames delivered in one chunk', async () => {
        const {client, socket, messages} = await connectClient();
        client.subscribe('hw.tx.location.>');
        socket.receive('MSG hw.tx.location.a 1 1\r\nx\r\nMSG hw.tx.location.b 1 1\r\ny\r\n');
        expect(messages).toEqual([
            {subject: 'hw.tx.location.a', payload: Buffer.from('x')},
            {subject: 'hw.tx.location.b', payload: Buffer.from('y')},
        ]);
    });

    it('sends a PING every 15 seconds', async () => {
        jest.useFakeTimers();
        try {
            const {socket} = await connectClient();
            expect(socket.countSent('PING\r\n')).toBe(1);
            jest.advanceTimersByTime(14999);
            expect(socket.countSent('PING\r\n')).toBe(1);
            jest.advanceTimersByTime(1);
            expect(socket.countSent('PING\r\n')).toBe(2);
            socket.receive('PONG\r\n');
            jest.advanceTimersByTime(15000);
            expect(socket.countSent('PING\r\n')).toBe(3);
        } finally {
            jest.useRealTimers();
        }
    });

    it('notifies once when a PING gets no PONG within 10 seconds', async () => {
        jest.useFakeTimers();
        try {
            const {socket, disconnects} = await connectClient();
            jest.advanceTimersByTime(15000);
            expect(socket.countSent('PING\r\n')).toBe(2);
            expect(disconnects).toHaveLength(0);

            jest.advanceTimersByTime(10000);
            expect(disconnects).toHaveLength(1);
            expect(disconnects[0]).toBeInstanceOf(NatsError);
            expect((disconnects[0] as Error).message).toContain('PONG timeout');

            const sentAfterDisconnect = socket.sent.length;
            jest.advanceTimersByTime(60000);
            expect(socket.sent.length).toBe(sentAfterDisconnect);
            expect(disconnects).toHaveLength(1);
        } finally {
            jest.useRealTimers();
        }
    });

    it('rejects with a typed error and closes the socket when connect times out', async () => {
        jest.useFakeTimers();
        try {
            const {client, sockets} = buildClient();
            const outcome = client
                .connect({
                    user: 'u',
                    authToken: 'a',
                    onMessage: () => undefined,
                    onDisconnect: () => undefined,
                })
                .then(
                    () => undefined,
                    (error: Error) => error
                );
            expect(sockets[0].readyState).toBe(1);

            jest.advanceTimersByTime(9999);
            expect(sockets[0].readyState).toBe(1);
            jest.advanceTimersByTime(1);

            const error = await outcome;
            expect(error).toBeInstanceOf(NatsError);
            expect((error as Error).message).toContain('connect timeout');
            expect(sockets[0].readyState).toBe(3);
        } finally {
            jest.useRealTimers();
        }
    });

    it('surfaces -ERR once through onDisconnect', async () => {
        const {socket, disconnects} = await connectClient();
        socket.receive("-ERR 'Authorization Violation'\r\n");
        expect(disconnects).toHaveLength(1);
        expect(disconnects[0]).toBeInstanceOf(Error);
        expect((disconnects[0] as Error).message).toContain('Authorization Violation');

        socket.emit('close', 1006, Buffer.alloc(0));
        expect(disconnects).toHaveLength(1);
    });

    it('notifies onDisconnect exactly once when the socket closes', async () => {
        const {socket, disconnects} = await connectClient();
        socket.emit('close', 1006, Buffer.from('gone'));
        socket.emit('close', 1006, Buffer.from('gone'));
        expect(disconnects).toHaveLength(1);
    });

    it('rejects connect and notifies when the socket errors before handshake', async () => {
        const {client, sockets} = buildClient();
        const connecting = client.connect({
            user: 'u',
            authToken: 'a',
            onMessage: () => undefined,
            onDisconnect: () => undefined,
        });
        const failure = new Error('boom');
        sockets[0].emit('error', failure);
        await expect(connecting).rejects.toThrow('boom');
    });

    it('close stops the ping timer without notifying onDisconnect', async () => {
        jest.useFakeTimers();
        try {
            const {client, socket, disconnects} = await connectClient();
            const sentBeforeClose = socket.sent.length;
            client.close();
            expect(socket.readyState).toBe(3);
            jest.advanceTimersByTime(60000);
            expect(socket.sent.length).toBe(sentBeforeClose);
            expect(disconnects).toEqual([]);
        } finally {
            jest.useRealTimers();
        }
    });
});
