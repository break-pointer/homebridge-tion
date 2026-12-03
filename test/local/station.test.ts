import { Socket } from 'dgram';
import { ILog } from '../../src/homebridge/framework';
import {
  LocalStation, CommandError, IncompleteStateError, StationDiscoveryError,
} from '../../src/local/station';
import { FakeMagicAirStation } from './fake-station';
import { statePackets } from './fixtures';

const log = Object.assign(
  (..._messages: any[]) => undefined,
  {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    log: () => undefined,
  },
) as ILog;

const hash = Buffer.from('01020304', 'hex');

test('discovers, selects and queries the station', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  const snapshot = await client.queryState();
  expect(snapshot.zones[0].name).toBe('Test Zone');
  client.stop(); fake.close();
});

test('a missing middle packet retries and then succeeds', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets, dropMiddleFirst: true });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  const snapshot = await client.queryState();
  expect(snapshot.zones[0].name).toBe('Test Zone');
  client.stop(); fake.close();
});

test('permanently incomplete state throws IncompleteStateError', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets, alwaysDropMiddle: true });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  await expect(client.queryState()).rejects.toBeInstanceOf(IncompleteStateError);
  client.stop(); fake.close();
});

test('command success resolves and 0x4301 throws CommandError', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  await client.start();
  await expect(client.sendCommand(0x4021, Buffer.alloc(0))).resolves.toBeUndefined();
  fake.commandError = 7;
  await expect(client.sendCommand(0x4021, Buffer.alloc(0)))
    .rejects.toMatchObject({ errorCode: 7 });
  client.stop(); fake.close();
});

test('stationMac selects among several discovery responses', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets,
    discoveryMacs: ['aabbccddeeff', '112233445566'] });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'],
    stationMac: '11:22:33:44:55:66' });
  await client.start();
  expect(client.selected?.mac).toBe('11:22:33:44:55:66');
  client.stop(); fake.close();
});

test('multiple stations without stationMac lists the discovered MACs', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets,
    discoveryMacs: ['aabbccddeeff', '112233445566'] });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'] });
  let message = '';
  try {
    await client.start();
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain('Multiple Tion stations found');
  expect(message).toContain('aa:bb:cc:dd:ee:ff');
  expect(message).toContain('11:22:33:44:55:66');
  fake.close();
});

test('unknown stationMac throws StationDiscoveryError', async () => {
  const fake = await FakeMagicAirStation.create({ hash, statePackets,
    discoveryMacs: ['aabbccddeeff'] });
  const client = new LocalStation({ log, hash, listenPort: 0,
    stationPort: fake.port, discoveryHosts: ['127.0.0.1'],
    stationMac: '112233445566' });
  await expect(client.start()).rejects.toBeInstanceOf(StationDiscoveryError);
  fake.close();
});

test('enables UDP broadcast before discovery', async () => {
  const spy = jest.spyOn(Socket.prototype, 'setBroadcast');
  const client = new LocalStation({ log, hash, listenPort: 0, stationPort: 9,
    discoveryHosts: ['127.0.0.1'], timeoutMs: 20 });
  try {
    await expect(client.start()).rejects.toBeInstanceOf(StationDiscoveryError);
    expect(spy).toHaveBeenCalledWith(true);
  } finally {
    client.stop();
    spy.mockRestore();
  }
});
