import {BackendHealth, BackendSnapshot, BreezerState} from '../../src/backend';
import {AuthRequiredError, TokenBundle} from '../../src/cloud/auth';
import {
    CloudCommandError,
    CloudCommandTimeoutError,
    CloudLocationError,
    CloudNats,
    TionCloud,
} from '../../src/cloud/cloud';
import {encodeDatapointValue} from '../../src/cloud/datapoints';
import {generateDeviceKey} from '../../src/cloud/device_key';
import {NatsConnectOptions} from '../../src/cloud/nats';
import {DPAccess, DPSpec, DPType} from '../../src/cloud/profiles';
import {ProtoReader, ProtoWriter, WireType} from '../../src/cloud/protobuf';
import {decodeAutoControlParams} from '../../src/cloud/structure';
import {GrpcTransportError} from '../../src/cloud/transport';
import {ILog} from '../../src/homebridge/framework';

const KEY = generateDeviceKey();
const ACCESS_TOKEN = 'access-token';
const WSTOKEN = 'ws-token-1';
const LOCATION_SID = 'LOC1';
const LOCATION_NAME = 'Home';
const DEVICE_ID = 'DEV1';
const MAC_VALUE = BigInt('0x000003FB39B5A6EF');
const BREZER_IDENTITY = 'mac:03fb39b5a6ef';
const BREEZER_PROFILE_ID = '01a0cd78-0d3e-78b5-a357-a0b7d1c7af0b';
const LOCATION_ID = '01990000-0000-7000-8000-000000000001';
const LIVING_ROOM_ID = '0199aaaa-0000-7000-8000-000000000002';
const FIXED_MS = 1764864000000;

const PROFILES_METHOD = 'api.v1.device.profile.DeviceProfileLookupService/GetDeviceProfiles';
const STRUCTURE_METHOD = 'api.v1.scheme.location.LocationServiceReader/GetFullStructureLocations';
const AUTO_CONTROL_METHOD = 'api.v1.scheme.room.RoomServiceWriter/SetAutoControlParams';

const BREEZER_DPS: DPSpec[] = [
    {id: 11, code: 'climatic_flags', type: DPType.Flags, access: DPAccess.ReadOnly},
    {id: 70, code: 'on_off', type: DPType.Bool, access: DPAccess.ReadWrite},
    {id: 76, code: 'brightness_onoff', type: DPType.Value, access: DPAccess.ReadWrite, min: 0, max: 1, scale: 0},
    {id: 78, code: 'beeper_on_off', type: DPType.Value, access: DPAccess.ReadWrite, min: 0, max: 1, scale: 0},
    {id: 84, code: 'heater_on_off', type: DPType.Value, access: DPAccess.ReadWrite, min: 0, max: 10, scale: 0},
    {id: 100, code: 'temp_outdoor', type: DPType.Value, access: DPAccess.ReadOnly, min: -500, max: 500, scale: 1},
    {id: 101, code: 'temp_indoor', type: DPType.Value, access: DPAccess.ReadOnly, min: -500, max: 500, scale: 1},
    {id: 130, code: 'target_temperature', type: DPType.Value, access: DPAccess.ReadWrite, min: -1000, max: 1000, scale: 1},
    {id: 140, code: 'fan_speed_level', type: DPType.Value, access: DPAccess.ReadWrite, min: 0, max: 10, scale: 0},
    {id: 150, code: 'fan_speed_maxavail', type: DPType.Value, access: DPAccess.ReadOnly, min: 0, max: 10, scale: 0},
    {id: 171, code: 'filter_hours', type: DPType.Value, access: DPAccess.ReadWrite, min: 0, max: 4294967295, scale: 0},
    {id: 195, code: 'flap_mode', type: DPType.Value, access: DPAccess.ReadWrite, min: 0, max: 2, scale: 0},
];

const ON_OFF = BREEZER_DPS[1];
const SPEED = BREEZER_DPS[8];
const SPEED_MAX = BREEZER_DPS[9];
const TARGET = BREEZER_DPS[7];

function varintField(field: number, value: number): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Varint)
        .varint(value)
        .finish();
}

function int64Field(field: number, value: number | bigint): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Varint)
        .varintBigInt(BigInt(value))
        .finish();
}

function fixed64Field(field: number, value: bigint): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.Fixed64)
        .fixed64(value)
        .finish();
}

function bytesField(field: number, value: Buffer): Buffer {
    return new ProtoWriter()
        .varint(field * 8 + WireType.LengthDelimited)
        .bytes(value)
        .finish();
}

function stringField(field: number, value: string): Buffer {
    return bytesField(field, Buffer.from(value, 'utf8'));
}

function guidMessage(uuid: string): Buffer {
    const canonical = Buffer.from(uuid.replace(/-/g, ''), 'hex');
    const bytesLe = Buffer.alloc(16);
    bytesLe.writeUInt32LE(canonical.readUInt32BE(0), 0);
    bytesLe.writeUInt16LE(canonical.readUInt16BE(4), 4);
    bytesLe.writeUInt16LE(canonical.readUInt16BE(6), 6);
    canonical.copy(bytesLe, 8, 8, 16);
    return Buffer.concat([fixed64Field(1, bytesLe.readBigUInt64LE(0)), fixed64Field(2, bytesLe.readBigUInt64LE(8))]);
}

function wrappedString(field: number, value: string): Buffer {
    return bytesField(field, stringField(1, value));
}

function wrappedGuid(field: number, uuid: string): Buffer {
    return bytesField(field, bytesField(1, guidMessage(uuid)));
}

function wrappedInt(field: number, value: number | bigint): Buffer {
    return bytesField(field, int64Field(1, value));
}

function intRange(min: number, max: number, step: number, scale: number, unit: string): Buffer {
    return Buffer.concat([
        int64Field(1, min),
        int64Field(2, max),
        int64Field(3, step),
        int64Field(4, scale),
        stringField(5, unit),
    ]);
}

function dpField(spec: DPSpec): Buffer {
    return Buffer.concat([
        varintField(1, spec.id),
        stringField(2, spec.code),
        varintField(4, spec.type),
        varintField(5, spec.access),
        bytesField(8, intRange(spec.min === undefined ? 0 : spec.min, spec.max === undefined ? 0 : spec.max, spec.step === undefined ? 0 : spec.step, spec.scale === undefined ? 0 : spec.scale, spec.unit === undefined ? '' : spec.unit)),
    ]);
}

function profileEntry(id: string, source: Buffer): Buffer {
    return Buffer.concat([bytesField(1, bytesField(1, guidMessage(id))), bytesField(2, source)]);
}

function profileSource(productId: string, model: number, submodels: number[], dps: Buffer[]): Buffer {
    const parts: Buffer[] = [stringField(1, productId)];
    if (model !== 0) {
        parts.push(varintField(7, model));
    }
    if (submodels.length > 0) {
        const packed = new ProtoWriter();
        for (const submodel of submodels) {
            packed.varint(submodel);
        }
        parts.push(bytesField(8, packed.finish()));
    }
    for (const dp of dps) {
        parts.push(bytesField(13, dp));
    }
    return Buffer.concat(parts);
}

function profilesBody(): Buffer {
    return bytesField(1, profileEntry(BREEZER_PROFILE_ID, profileSource('b4s_ble', 32771, [0], BREEZER_DPS.map(dpField))));
}

function autoControl(enabled: boolean, speedMin: number, speedMax: number, co2Target: number, algorithm: number): Buffer {
    return Buffer.concat([
        varintField(1, enabled ? 1 : 0),
        varintField(2, speedMin),
        varintField(3, speedMax),
        varintField(4, co2Target),
        varintField(5, algorithm),
    ]);
}

function room(id: string, name: string, auto?: Buffer): Buffer {
    const parts: Buffer[] = [wrappedGuid(1, id), wrappedString(2, name)];
    if (auto !== undefined) {
        parts.push(bytesField(7, auto));
    }
    return Buffer.concat(parts);
}

// tslint:disable-next-line:interface-name
interface DeviceParts {
    roomId?: string;
    profileId?: string;
    online?: boolean;
    macs?: Array<number | bigint>;
    model?: number;
    submodel?: number;
}

function device(id: string, name: string, parts: DeviceParts = {}): Buffer {
    const output: Buffer[] = [wrappedString(1, id), wrappedString(2, name)];
    if (parts.model !== undefined) {
        output.push(wrappedInt(3, parts.model));
    }
    if (parts.submodel !== undefined) {
        output.push(wrappedInt(4, parts.submodel));
    }
    output.push(varintField(15, parts.online === false ? 0 : 1));
    if (parts.roomId !== undefined) {
        output.push(wrappedGuid(10, parts.roomId));
    }
    if (parts.profileId !== undefined) {
        output.push(wrappedGuid(11, parts.profileId));
    }
    const macs = parts.macs === undefined ? [] : parts.macs;
    [16, 17, 18, 19].forEach((field, index) => {
        output.push(wrappedInt(field, macs[index] === undefined ? 0 : macs[index]));
    });
    return Buffer.concat(output);
}

function location(id: string, sid: string, name: string, rooms: Buffer[], devices: Buffer[]): Buffer {
    const parts: Buffer[] = [];
    if (id !== '') {
        parts.push(wrappedGuid(1, id));
    }
    parts.push(wrappedString(2, sid), wrappedString(3, name));
    parts.push(...rooms.map(item => bytesField(9, item)));
    parts.push(...devices.map(item => bytesField(10, item)));
    return Buffer.concat(parts);
}

function structureResponse(locations: Buffer[], wstoken: string): Buffer {
    const success = Buffer.concat([...locations.map(item => bytesField(1, item)), stringField(2, wstoken)]);
    return bytesField(1, success);
}

function breezerDevice(online: boolean): Buffer {
    return device(DEVICE_ID, 'Breezer', {
        roomId: LIVING_ROOM_ID,
        profileId: BREEZER_PROFILE_ID,
        online,
        macs: [MAC_VALUE],
        model: 32771,
        submodel: 0,
    });
}

function defaultStructure(online = true): Buffer {
    return structureResponse(
        [location(LOCATION_ID, LOCATION_SID, LOCATION_NAME, [room(LIVING_ROOM_ID, 'Living Room')], [breezerDevice(online)])],
        WSTOKEN
    );
}

function autoStructure(): Buffer {
    return structureResponse(
        [
            location(
                LOCATION_ID,
                LOCATION_SID,
                LOCATION_NAME,
                [room(LIVING_ROOM_ID, 'Living Room', autoControl(true, 1, 5, 800, 1))],
                [breezerDevice(true)]
            ),
        ],
        WSTOKEN
    );
}

function stateReport(deviceId: string, values: Buffer[], commandIdValue = 0): Buffer {
    const writer = new ProtoWriter();
    writer.varint(1 * 8 + WireType.LengthDelimited).string(deviceId);
    for (const value of values) {
        writer.varint(4 * 8 + WireType.LengthDelimited).bytes(value);
    }
    if (commandIdValue !== 0) {
        writer.varint(5 * 8 + WireType.Varint).varint(commandIdValue);
    }
    return writer.finish();
}

function updateResponse(commandIdValue: number, success: boolean, values: Buffer[], errorCode = 0, errorMessage = ''): Buffer {
    const writer = new ProtoWriter();
    writer.varint(2 * 8 + WireType.Varint).varint(commandIdValue);
    writer.varint(3 * 8 + WireType.Varint).bool(success);
    if (errorCode !== 0) {
        writer.varint(4 * 8 + WireType.Varint).varint(errorCode);
    }
    if (errorMessage !== '') {
        writer.varint(5 * 8 + WireType.LengthDelimited).string(errorMessage);
    }
    for (const value of values) {
        writer.varint(6 * 8 + WireType.LengthDelimited).bytes(value);
    }
    return writer.finish();
}

// tslint:disable-next-line:interface-name
interface DecodedUpdate {
    commandId: number;
    timestamp: number;
    values: Buffer[];
}

function decodeUpdateRequest(payload: Buffer): DecodedUpdate {
    const reader = new ProtoReader(payload);
    let commandId = 0;
    let timestamp = 0;
    const values: Buffer[] = [];
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 2 && wireType === WireType.Varint) {
            commandId = reader.varint();
        } else if (field === 3 && wireType === WireType.Varint) {
            timestamp = reader.varint();
        } else if (field === 4 && wireType === WireType.LengthDelimited) {
            values.push(reader.bytes());
        } else {
            reader.skipField(wireType);
        }
    }
    return {commandId, timestamp, values};
}

function decodeStateQuery(payload: Buffer): {dpIds: number[]; commandId: number} {
    const reader = new ProtoReader(payload);
    const dpIds: number[] = [];
    let commandId = 0;
    while (!reader.atEnd()) {
        const tag = reader.varint();
        const field = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (field === 3 && wireType === WireType.LengthDelimited) {
            const packed = reader.message();
            while (!packed.atEnd()) {
                dpIds.push(packed.varint());
            }
        } else if (field === 4 && wireType === WireType.Varint) {
            commandId = reader.varint();
        } else {
            reader.skipField(wireType);
        }
    }
    return {dpIds, commandId};
}

async function flush(): Promise<void> {
    for (let index = 0; index < 20; index++) {
        await Promise.resolve();
    }
}

// tslint:disable-next-line:interface-name
interface FakeLog extends ILog {
    messages: string[];
}

function makeLog(): FakeLog {
    const messages: string[] = [];
    const capture = (...args: unknown[]): void => {
        messages.push(args.map(value => String(value)).join(' '));
    };
    const log = capture as any;
    log.debug = capture;
    log.info = capture;
    log.warn = capture;
    log.error = capture;
    log.log = capture;
    log.messages = messages;
    return log as FakeLog;
}

class FakeAuth {
    public loadCalls = 0;
    public ensureFreshCalls = 0;
    public renewCalls = 0;
    public failAuth?: Error;

    public async renew(): Promise<void> {
        this.renewCalls += 1;
    }

    public async load(): Promise<TokenBundle> {
        this.loadCalls += 1;
        return {
            version: 2,
            userName: 'user@example.com',
            accessToken: ACCESS_TOKEN,
            renewSessionToken: 'renew-token',
            accessExpiresAt: 4102444800,
            refreshExpiresAt: 4102444800,
            deviceKeyPem: KEY.privateKeyPem,
            savedAt: '2026-12-07T00:00:00.000Z',
        };
    }

    public async ensureFresh(): Promise<string> {
        this.ensureFreshCalls += 1;
        if (this.failAuth !== undefined) {
            throw this.failAuth;
        }
        return ACCESS_TOKEN;
    }
}

// tslint:disable-next-line:interface-name
interface TransportCall {
    method: string;
    request: Buffer;
    token?: string;
    locationId?: string;
}

class FakeTransport {
    public calls: TransportCall[] = [];
    public profileBody = profilesBody();
    public structureBody = defaultStructure();
    public fail?: Error;
    public failOnce?: Error;
    public serverTime = 0;

    public unary(method: string, request: Buffer, options?: {token?: string; locationId?: string}): Promise<Buffer> {
        this.calls.push({
            method,
            request: Buffer.from(request),
            token: options === undefined ? undefined : options.token,
            locationId: options === undefined ? undefined : options.locationId,
        });
        if (this.failOnce !== undefined) {
            const error = this.failOnce;
            this.failOnce = undefined;
            return Promise.reject(error);
        }
        if (this.fail !== undefined) {
            return Promise.reject(this.fail);
        }
        if (method === PROFILES_METHOD) {
            return Promise.resolve(Buffer.from(this.profileBody));
        }
        if (method === STRUCTURE_METHOD) {
            return Promise.resolve(Buffer.from(this.structureBody));
        }
        if (method === AUTO_CONTROL_METHOD) {
            return Promise.resolve(varintField(1, 1));
        }
        return Promise.reject(new Error(`unexpected method ${method}`));
    }
}

class FakeNats implements CloudNats {
    public connectOptions?: NatsConnectOptions;
    public subscribed: string[] = [];
    public published: Array<{subject: string; payload: Buffer}> = [];
    public closed = false;
    public failConnect?: Error;

    public connect(options: NatsConnectOptions): Promise<void> {
        this.connectOptions = options;
        if (this.failConnect !== undefined) {
            return Promise.reject(this.failConnect);
        }
        return Promise.resolve();
    }

    public subscribe(subject: string): void {
        this.subscribed.push(subject);
    }

    public unsubscribe(subject: string): void {
        this.subscribed = this.subscribed.filter(item => item !== subject);
    }

    public publish(subject: string, payload: Buffer): void {
        this.published.push({subject, payload: Buffer.from(payload)});
    }

    public close(): void {
        this.closed = true;
    }

    public deliver(subject: string, payload: Buffer): void {
        if (this.connectOptions !== undefined) {
            this.connectOptions.onMessage(subject, payload);
        }
    }

    public disconnect(error?: Error): void {
        if (this.connectOptions !== undefined && this.connectOptions.onDisconnect !== undefined) {
            this.connectOptions.onDisconnect(error);
        }
    }
}

// tslint:disable-next-line:interface-name
interface Harness {
    cloud: TionCloud;
    auth: FakeAuth;
    transport: FakeTransport;
    nats: FakeNats[];
    snapshots: BackendSnapshot[];
    healths: BackendHealth[];
    log: FakeLog;
    failNextConnect: boolean;
}

function makeHarness(options: {homeName?: string; structureBody?: Buffer; refreshIntervalMs?: number} = {}): Harness {
    const auth = new FakeAuth();
    const transport = new FakeTransport();
    const log = makeLog();
    const snapshots: BackendSnapshot[] = [];
    const healths: BackendHealth[] = [];
    const nats: FakeNats[] = [];
    const state = {failNextConnect: false};

    if (options.structureBody !== undefined) {
        transport.structureBody = options.structureBody;
    }

    const natsFactory = (): FakeNats => {
        const client = new FakeNats();
        if (state.failNextConnect) {
            client.failConnect = new Error('connect boom');
        }
        nats.push(client);
        return client;
    };

    const cloud = new TionCloud({
        log,
        auth,
        transport,
        natsFactory,
        homeName: options.homeName,
        refreshIntervalMs: options.refreshIntervalMs,
        now: () => FIXED_MS,
    });
    cloud.onSnapshot(snapshot => snapshots.push(snapshot));
    cloud.onHealth(health => healths.push(health));

    return {
        cloud,
        auth,
        transport,
        nats,
        snapshots,
        healths,
        log,
        get failNextConnect() {
            return state.failNextConnect;
        },
        set failNextConnect(value: boolean) {
            state.failNextConnect = value;
        },
    };
}

function breezer(snapshot: BackendSnapshot): BreezerState {
    const found = snapshot.devices.find(item => item.id === BREZER_IDENTITY);
    if (found === undefined) {
        throw new Error(`breezer ${BREZER_IDENTITY} not found`);
    }
    if (found.state.kind !== 'breezer') {
        throw new Error('device is not a breezer');
    }
    return found.state;
}

describe('TionCloud lifecycle', () => {
    it('starts in order: auth, profiles, structure, NATS connect, subscribe, query, first snapshot', async () => {
        const harness = makeHarness();
        await harness.cloud.start();

        expect(harness.auth.loadCalls).toBe(1);
        expect(harness.auth.ensureFreshCalls).toBeGreaterThanOrEqual(1);
        expect(harness.transport.calls.map(call => call.method)).toEqual([PROFILES_METHOD, STRUCTURE_METHOD]);
        expect(harness.transport.calls[0].token).toBe(ACCESS_TOKEN);

        const nats = harness.nats[0];
        expect(nats.connectOptions).toBeDefined();
        expect(nats.connectOptions!.user).toBe(`mapp${KEY.keyId}`);
        expect(nats.connectOptions!.authToken).toBe(`${ACCESS_TOKEN}:${WSTOKEN}`);
        expect(nats.subscribed).toEqual([`hw.tx.${LOCATION_SID}.>`, `app.location.${LOCATION_SID}.*`]);

        const query = nats.published.find(item => item.subject === `hw.rx.${LOCATION_SID}.dps.${DEVICE_ID}`);
        expect(query).toBeDefined();
        expect(decodeStateQuery(query!.payload).dpIds).toEqual([11, 70, 76, 78, 84, 100, 101, 130, 140, 150, 171, 195]);

        expect(harness.snapshots).toHaveLength(1);
        expect(harness.healths).toEqual([{state: 'ok'}]);
    });

    it('renews once and retries when the server rejects the access token with HTTP 401', async () => {
        const harness = makeHarness();
        harness.transport.failOnce = new GrpcTransportError(
            `gRPC-Web request ${PROFILES_METHOD} failed with HTTP 401`
        );

        await harness.cloud.start();

        expect(harness.auth.renewCalls).toBe(1);
        expect(harness.auth.ensureFreshCalls).toBe(4);
        expect(harness.transport.calls.map(call => call.method)).toEqual([
            PROFILES_METHOD,
            PROFILES_METHOD,
            STRUCTURE_METHOD,
        ]);
        expect(harness.snapshots).toHaveLength(1);
        expect(harness.healths).toEqual([{state: 'ok'}]);
    });

    it('renews and retries a refresh rejected with HTTP 401', async () => {
        jest.useFakeTimers();
        try {
            const harness = makeHarness();
            await harness.cloud.start();
            harness.transport.failOnce = new GrpcTransportError(
                `gRPC-Web request ${STRUCTURE_METHOD} failed with HTTP 401`
            );

            jest.advanceTimersByTime(60000);
            for (let index = 0; index < 10; index++) {
                await Promise.resolve();
            }

            expect(harness.auth.renewCalls).toBe(1);
            expect(harness.log.messages.some(line => line.includes('Cloud refresh failed'))).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    it('selects the only location when homeName is absent', async () => {
        const harness = makeHarness();
        await harness.cloud.start();

        expect(harness.nats[0].connectOptions!.authToken).toBe(`${ACCESS_TOKEN}:${WSTOKEN}`);
        expect(harness.nats[0].subscribed).toContain(`hw.tx.${LOCATION_SID}.>`);
    });

    it('selects the named location when homeName is set', async () => {
        const secondLocation = location(
            '01990000-0000-7000-8000-000000000009',
            'LOC2',
            'Cottage',
            [room('0199aaaa-0000-7000-8000-00000000000a', 'Cabin')],
            [device('DEV2', 'Cottage Breezer', {profileId: BREEZER_PROFILE_ID, online: true, model: 32771})]
        );
        const body = structureResponse([location(LOCATION_ID, LOCATION_SID, LOCATION_NAME, [], []), secondLocation], WSTOKEN);
        const harness = makeHarness({homeName: 'Cottage', structureBody: body});
        await harness.cloud.start();

        expect(harness.nats[0].subscribed).toContain('hw.tx.LOC2.>');
        expect(harness.nats[0].published.some(item => item.subject === 'hw.rx.LOC2.dps.DEV2')).toBe(true);
    });

    it('rejects listing the names when several locations and no homeName', async () => {
        const secondLocation = location(
            '01990000-0000-7000-8000-000000000009',
            'LOC2',
            'Cottage',
            [],
            []
        );
        const body = structureResponse([location(LOCATION_ID, LOCATION_SID, LOCATION_NAME, [], []), secondLocation], WSTOKEN);
        const harness = makeHarness({structureBody: body});

        const outcome = harness.cloud.start().then(
            () => undefined,
            (error: Error) => error
        );
        const error = await outcome;
        expect(error).toBeInstanceOf(CloudLocationError);
        expect((error as Error).message).toContain('Home');
        expect((error as Error).message).toContain('Cottage');
    });

    it('updates the snapshot when a datapoint message arrives', async () => {
        const harness = makeHarness();
        await harness.cloud.start();
        expect(breezer(harness.snapshots[0]).on).toBe(false);

        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dps.${DEVICE_ID}`,
            stateReport(DEVICE_ID, [
                encodeDatapointValue(ON_OFF, true),
                encodeDatapointValue(SPEED, 3),
                encodeDatapointValue(SPEED_MAX, 6),
                encodeDatapointValue(TARGET, 20.5),
            ])
        );

        const state = breezer(harness.snapshots[harness.snapshots.length - 1]);
        expect(state.on).toBe(true);
        expect(state.speed).toBe(3);
        expect(state.maxSpeed).toBe(6);
        expect(state.targetTemp).toBe(20.5);
    });

    it('skips malformed and unknown messages without failing', async () => {
        const harness = makeHarness();
        await harness.cloud.start();
        const before = harness.snapshots.length;

        harness.nats[0].deliver(`hw.tx.${LOCATION_SID}.dps.${DEVICE_ID}`, Buffer.from([0x0a, 0x05, 0x01]));
        harness.nats[0].deliver(`hw.tx.${LOCATION_SID}.weird.${DEVICE_ID}`, Buffer.from('junk'));

        expect(harness.snapshots).toHaveLength(before);
        expect(harness.log.messages.some(message => message.includes('malformed'))).toBe(true);
    });

    it('warns when a device is skipped for a missing profile or an unsupported product', async () => {
        const unsupportedProfileId = '0199dead-0000-7000-8000-00000000000a';
        const body = structureResponse(
            [
                location(LOCATION_ID, LOCATION_SID, LOCATION_NAME, [], [
                    device('DEV8', 'Mystery', {profileId: unsupportedProfileId, model: 555}),
                    device('DEV9', 'Unknown', {profileId: '0199dead-0000-7000-8000-000000000009', model: 999}),
                ]),
            ],
            WSTOKEN
        );
        const harness = makeHarness({structureBody: body});
        harness.transport.profileBody = Buffer.concat([
            profilesBody(),
            bytesField(1, profileEntry(unsupportedProfileId, profileSource('mystery', 555, [0], []))),
        ]);
        await harness.cloud.start();

        expect(harness.snapshots[harness.snapshots.length - 1].devices).toEqual([]);
        expect(
            harness.log.messages.some(message => message.includes('Skipping device DEV9: no matching profile'))
        ).toBe(true);
        expect(
            harness.log.messages.some(message => message.includes('Skipping device DEV8: unsupported product "mystery"'))
        ).toBe(true);
    });

    it('re-reads the structure on the 60 s refresh and updates online', async () => {
        jest.useFakeTimers();
        try {
            const harness = makeHarness();
            await harness.cloud.start();
            expect(breezer(harness.snapshots[0]).on).toBe(false);

            harness.transport.structureBody = defaultStructure(false);
            jest.advanceTimersByTime(60000);
            await flush();

            expect(harness.transport.calls.filter(call => call.method === STRUCTURE_METHOD)).toHaveLength(2);
            const device = harness.snapshots[harness.snapshots.length - 1].devices.find(item => item.id === BREZER_IDENTITY);
            expect(device).toBeDefined();
            expect(device!.online).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    it('publishes the changed datapoint and waits for the matching response', async () => {
        const harness = makeHarness();
        await harness.cloud.start();

        const promise = harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: true});
        await flush();

        const update = harness.nats[0].published.find(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`);
        expect(update).toBeDefined();
        const decoded = decodeUpdateRequest(update!.payload);
        expect(decoded.commandId).toBeGreaterThan(0);
        expect(decoded.timestamp).toBe(Math.floor(FIXED_MS / 1000));
        expect(decoded.values.map(value => value.toString('hex'))).toEqual([encodeDatapointValue(ON_OFF, true).toString('hex')]);

        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dpu.${DEVICE_ID}`,
            updateResponse(decoded.commandId, true, [encodeDatapointValue(ON_OFF, true)])
        );
        await expect(promise).resolves.toBeUndefined();
    });

    it('addresses the device by cloud id when called with the normalized identity', async () => {
        const harness = makeHarness();
        await harness.cloud.start();

        const promise = harness.cloud.execute(BREZER_IDENTITY, {type: 'setOnOff', on: true});
        await flush();

        const subject = `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`;
        const update = harness.nats[0].published.find(item => item.subject === subject);
        expect(update).toBeDefined();
        expect(
            harness.nats[0].published.some(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${BREZER_IDENTITY}`)
        ).toBe(false);

        const decoded = decodeUpdateRequest(update!.payload);
        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dpu.${DEVICE_ID}`,
            updateResponse(decoded.commandId, true, [encodeDatapointValue(ON_OFF, true)])
        );
        await expect(promise).resolves.toBeUndefined();
    });

    it('times out cleanly when the device does not answer', async () => {
        jest.useFakeTimers();
        try {
            const harness = makeHarness();
            await harness.cloud.start();

            const promise = harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: true});
            await flush();
            jest.advanceTimersByTime(10000);
            await flush();

            await expect(promise).rejects.toBeInstanceOf(CloudCommandTimeoutError);
        } finally {
            jest.useRealTimers();
        }
    });

    it('serializes commands per device', async () => {
        const harness = makeHarness();
        await harness.cloud.start();

        const first = harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: true});
        await flush();
        const second = harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: false});
        await flush();

        const updates = () => harness.nats[0].published.filter(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`);
        expect(updates()).toHaveLength(1);

        const firstUpdate = decodeUpdateRequest(updates()[0].payload);
        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dpu.${DEVICE_ID}`,
            updateResponse(firstUpdate.commandId, true, [encodeDatapointValue(ON_OFF, true)])
        );
        await flush();

        expect(updates()).toHaveLength(2);
        const secondUpdate = decodeUpdateRequest(updates()[1].payload);
        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dpu.${DEVICE_ID}`,
            updateResponse(secondUpdate.commandId, true, [encodeDatapointValue(ON_OFF, false)])
        );
        await expect(first).resolves.toBeUndefined();
        await expect(second).resolves.toBeUndefined();
    });

    it('disables the room auto mode before a manual command', async () => {
        const harness = makeHarness({structureBody: autoStructure()});
        await harness.cloud.start();

        const promise = harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: true});
        // Synchronously the command must not have published: auto is disabled first.
        expect(harness.nats[0].published.some(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`)).toBe(false);
        await flush();

        const autoCall = harness.transport.calls.find(call => call.method === AUTO_CONTROL_METHOD);
        expect(autoCall).toBeDefined();
        expect(decodeAutoControlParams(autoCall!.request)).toEqual({
            roomId: LIVING_ROOM_ID,
            enabled: false,
            speedMin: 1,
            speedMax: 5,
            co2Target: 800,
            algorithm: 1,
        });
        expect(autoCall!.locationId).toBe(LOCATION_ID);
        expect(harness.nats[0].published.some(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`)).toBe(true);

        const update = harness.nats[0].published.find(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`)!;
        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dpu.${DEVICE_ID}`,
            updateResponse(decodeUpdateRequest(update.payload).commandId, true, [encodeDatapointValue(ON_OFF, true)])
        );
        await expect(promise).resolves.toBeUndefined();
    });

    it('fails the command with a typed error when the location has no id', async () => {
        const body = structureResponse(
            [
                location(
                    '',
                    LOCATION_SID,
                    LOCATION_NAME,
                    [room(LIVING_ROOM_ID, 'Living Room', autoControl(true, 1, 5, 800, 1))],
                    [breezerDevice(true)]
                ),
            ],
            WSTOKEN
        );
        const harness = makeHarness({structureBody: body});
        await harness.cloud.start();

        await expect(harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: true})).rejects.toThrow('Home');
        expect(harness.nats[0].published.some(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`)).toBe(false);
    });

    it('reconnects with the 1/2/4/8/16/32/60 s backoff', async () => {
        jest.useFakeTimers();
        try {
            const harness = makeHarness();
            await harness.cloud.start();
            expect(harness.nats).toHaveLength(1);

            harness.failNextConnect = true;
            harness.nats[0].disconnect();
            await flush();
            expect(harness.healths[harness.healths.length - 1].state).toBe('degraded');

            const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000];
            for (const delay of delays) {
                const before = harness.nats.length;
                jest.advanceTimersByTime(delay);
                await flush();
                expect(harness.nats.length).toBe(before + 1);
            }
        } finally {
            jest.useRealTimers();
        }
    });

    it('reports auth-required and keeps retrying when the session cannot renew', async () => {
        jest.useFakeTimers();
        try {
            const harness = makeHarness();
            harness.auth.failAuth = new AuthRequiredError('run tion-login to re-link the account');
            await harness.cloud.start();

            expect(harness.healths).toEqual([{state: 'auth-required', message: 'run tion-login to re-link the account'}]);
            expect(harness.auth.ensureFreshCalls).toBe(1);

            jest.advanceTimersByTime(1000);
            await flush();
            expect(harness.auth.ensureFreshCalls).toBe(2);
        } finally {
            jest.useRealTimers();
        }
    });

    it('stop prevents late emissions and closes NATS', async () => {
        const harness = makeHarness();
        await harness.cloud.start();
        const before = harness.snapshots.length;

        harness.cloud.stop();
        expect(harness.nats[0].closed).toBe(true);

        harness.nats[0].deliver(`hw.tx.${LOCATION_SID}.dps.${DEVICE_ID}`, stateReport(DEVICE_ID, [encodeDatapointValue(ON_OFF, true)]));
        harness.nats[0].disconnect();
        expect(harness.snapshots).toHaveLength(before);
    });

    it('rejects a command the device refuses', async () => {
        const harness = makeHarness();
        await harness.cloud.start();

        const promise = harness.cloud.execute(DEVICE_ID, {type: 'setOnOff', on: true});
        await flush();
        const update = harness.nats[0].published.find(item => item.subject === `hw.rx.${LOCATION_SID}.dpu.${DEVICE_ID}`)!;
        harness.nats[0].deliver(
            `hw.tx.${LOCATION_SID}.dpu.${DEVICE_ID}`,
            updateResponse(decodeUpdateRequest(update.payload).commandId, false, [], 4, 'busy')
        );
        await expect(promise).rejects.toBeInstanceOf(CloudCommandError);
    });
});
