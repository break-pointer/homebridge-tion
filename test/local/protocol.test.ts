import {
    crc16ccitt,
    makeFrame,
    parseFrame,
    parseBroadcastInfo,
    parseCommandResult,
    FrameCode,
} from '../../src/local/protocol';

test('CRC matches the broadcast probe vector', () => {
    const header = Buffer.from('0e0099bc2beb94e103660040', 'hex');
    expect(crc16ccitt(header)).toBe(0x62e3);
});

test('makeFrame builds the exact broadcast frame', () => {
    expect(makeFrame(FrameCode.Broadcast, 0x6603e194).toString('hex')).toBe('0e0099bc2beb94e10366004062e3');
});

test('parseFrame round-trips and rejects corruption', () => {
    const frame = makeFrame(0x4013, 0x12345678, Buffer.from('deadbeef', 'hex'));
    expect(parseFrame(frame)).toEqual({
        requestId: 0x12345678,
        frameCode: 0x4013,
        body: Buffer.from('deadbeef', 'hex'),
    });
    const bad = Buffer.from(frame);
    bad[bad.length - 1] ^= 0xff;
    expect(parseFrame(bad)).toBeNull();
});

test('broadcast info decodes MAC, type and firmware', () => {
    const info = parseBroadcastInfo(Buffer.from('aabbccddeeff001001020304', 'hex'));
    expect(info.mac).toBe('aa:bb:cc:dd:ee:ff');
    expect(info.macBytes.toString('hex')).toBe('aabbccddeeff');
    expect(info.deviceType).toBe(0x1000);
    expect(info.firmware).toBe(0x04030201);
});

test('command result decodes success and error', () => {
    expect(parseCommandResult(0x4300, Buffer.alloc(0))).toEqual({success: true});
    expect(parseCommandResult(0x4301, Buffer.from('07000000', 'hex'))).toEqual({
        success: false,
        errorCode: 7,
    });
});
