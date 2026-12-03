import { createSocket, RemoteInfo, Socket } from 'dgram';
import { FrameCode, makeFrame, parseFrame } from '../../src/local/protocol';
import { Packet } from './fixtures';

export interface FakeStationOptions {
  hash: Buffer;
  statePackets: Packet[];
  discoveryMacs?: string[];
  dropMiddleFirst?: boolean;
  alwaysDropMiddle?: boolean;
}

const DEFAULT_MAC = 'aabbccddeeff';
const DEVICE_TYPE = 0x1000;
const FIRMWARE = 0x01020304;
const HASH_LENGTH = 4;

function parseMac(mac: string): Buffer {
  const bytes = Buffer.from(mac.replace(/:/g, ''), 'hex');
  if (bytes.length !== 6) {
    throw new Error(`Invalid synthetic MAC: ${mac}`);
  }
  return bytes;
}

export class FakeMagicAirStation {
  public commandError?: number;
  public port = 0;

  private readonly socket: Socket;
  private readonly options: FakeStationOptions;
  private middleDropped = false;
  private closed = false;

  private constructor(options: FakeStationOptions) {
    this.options = options;
    this.socket = createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('message', (data, rinfo) => this.onMessage(data, rinfo));
    this.socket.on('error', () => undefined);
  }

  public static create(options: FakeStationOptions): Promise<FakeMagicAirStation> {
    const fake = new FakeMagicAirStation(options);
    return fake.bind();
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.socket.close();
    } catch (error) {
      // Already closed.
    }
  }

  private bind(): Promise<FakeMagicAirStation> {
    return new Promise<FakeMagicAirStation>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.socket.once('error', onError);
      this.socket.bind(0, '127.0.0.1', () => {
        this.socket.removeListener('error', onError);
        const address = this.socket.address();
        if (typeof address !== 'string') {
          this.port = address.port;
        }
        resolve(this);
      });
    });
  }

  private onMessage(data: Buffer, rinfo: RemoteInfo): void {
    const frame = parseFrame(data);
    if (!frame) {
      return;
    }
    if (frame.frameCode === FrameCode.Broadcast) {
      this.sendDiscovery(rinfo, frame.requestId);
      return;
    }
    if (!this.hasValidHash(frame.body)) {
      return;
    }
    if (frame.frameCode === FrameCode.SystemStateRequest) {
      this.sendState(rinfo, frame.requestId);
      return;
    }
    this.sendCommandResult(rinfo, frame.requestId);
  }

  private sendDiscovery(rinfo: RemoteInfo, requestId: number): void {
    const macs = this.options.discoveryMacs ?? [DEFAULT_MAC];
    for (const mac of macs) {
      const body = Buffer.alloc(12);
      parseMac(mac).copy(body, 0);
      body.writeUInt16LE(DEVICE_TYPE, 6);
      body.writeUInt32LE(FIRMWARE, 8);
      this.send(rinfo, makeFrame(FrameCode.BroadcastResponse, requestId, body));
    }
  }

  private sendState(rinfo: RemoteInfo, requestId: number): void {
    const dropMiddles =
      this.options.alwaysDropMiddle === true ||
      (this.options.dropMiddleFirst === true && !this.middleDropped);
    if (dropMiddles) {
      this.middleDropped = true;
    }
    for (const packet of this.options.statePackets) {
      if (dropMiddles && packet.frameCode === FrameCode.SystemStateMiddle) {
        continue;
      }
      this.send(rinfo, makeFrame(packet.frameCode, requestId, packet.body));
    }
  }

  private sendCommandResult(rinfo: RemoteInfo, requestId: number): void {
    const errorCode = this.commandError;
    if (errorCode === undefined) {
      this.send(rinfo, makeFrame(FrameCode.CommandSuccess, requestId));
      return;
    }
    const body = Buffer.alloc(4);
    body.writeUInt32LE(errorCode, 0);
    this.send(rinfo, makeFrame(FrameCode.CommandError, requestId, body));
  }

  private hasValidHash(body: Buffer): boolean {
    return body.length >= HASH_LENGTH && body.slice(0, HASH_LENGTH).equals(this.options.hash);
  }

  private send(rinfo: RemoteInfo, frame: Buffer): void {
    if (this.closed) {
      return;
    }
    this.socket.send(frame, rinfo.port, rinfo.address, () => undefined);
  }
}
