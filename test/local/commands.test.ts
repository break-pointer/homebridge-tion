import { buildBreezerSettings, buildZoneMode, buildDeviceOnOff, buildResetFilter } from '../../src/local/commands';
import { o2Device, threeSDevice, testZone } from './fixtures';

test('O2 settings body is one group without gate', () => {
  const spec = buildBreezerSettings(o2Device, { speed: 2 });
  expect(spec.frameCode).toBe(0x4021);
  expect(spec.body.toString('hex')).toBe(
    'aabbccddeeff000000400000c84101010000000000008040');
});

test('O2 speed is clamped to the dynamic max', () => {
  // o2Device.maxSpeed is 3, so speed 99 becomes 3.0 (00 00 40 40).
  expect(buildBreezerSettings(o2Device, { speed: 99 }).body.toString('hex'))
    .toBe('aabbccddeeff000040400000c84101010000000000008040');
});

test('3S settings has a gate-bearing group then a repeat', () => {
  const spec = buildBreezerSettings(threeSDevice, { speed: 2 });
  expect(spec.frameCode).toBe(0x4023);
  expect(spec.body.length).toBe(49);
  expect(spec.body.toString('hex')).toBe(
    'aabbccddeeff000000400000c8410101000000000000a04002' +
    'aabbccddeeff000000400000c8410101000000000000a040');
});

test('zone mode body carries hw id, mode and settings', () => {
  const spec = buildZoneMode(testZone, 'manual');
  expect(spec.frameCode).toBe(0x4017);
  expect(spec.body.toString('hex')).toBe(
    '785634120100000048440000b04100000000000000000000000000000000');
});

test('on/off and filter reset use the device MAC', () => {
  expect(buildDeviceOnOff(Buffer.from('aabbccddeeff', 'hex'), true))
    .toEqual({ frameCode: 0x4019, body: Buffer.from('aabbccddeeff', 'hex') });
  expect(buildDeviceOnOff(Buffer.from('aabbccddeeff', 'hex'), false))
    .toEqual({ frameCode: 0x401a, body: Buffer.from('aabbccddeeff', 'hex') });
  expect(buildResetFilter(Buffer.from('aabbccddeeff', 'hex')))
    .toEqual({ frameCode: 0x4024, body: Buffer.from('aabbccddeeff', 'hex') });
});
