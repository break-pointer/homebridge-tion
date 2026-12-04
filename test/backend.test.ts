import { deviceIdentity } from '../src/backend';

test('uses a lowercase compact MAC identity', () => {
  expect(deviceIdentity('AA:BB:CC:DD:EE:FF', 'cloud-1')).toBe('mac:aabbccddeeff');
});
test('falls back to the cloud id when no MAC exists', () => {
  expect(deviceIdentity(undefined, 'cloud-1')).toBe('id:cloud-1');
});
test('throws when neither identity exists', () => {
  expect(() => deviceIdentity(undefined, undefined)).toThrow(/identity/);
});
