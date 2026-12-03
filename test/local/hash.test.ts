import { uuidToLocalBytes, hash32, computeLocalHash } from '../../src/local/hash';

test('hash32 matches the APK test vector', () => {
  const bytes = Buffer.from([
    1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,
    21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,
  ]);
  expect(hash32(bytes)).toBe(0x43cd97fa);
});

test('UUID bytes use the APK mixed-endian transform', () => {
  expect(uuidToLocalBytes('11111111-1111-4111-8111-111111111111').toString('hex'))
    .toBe('d744f76df9938c4cb2eb0187bb520eab');
});

test('computeLocalHash returns the little-endian 4-byte hash', () => {
  expect(computeLocalHash(
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ).toString('hex')).toBe('ba8eaa12');
});

test('invalid UUID is rejected', () => {
  expect(() => uuidToLocalBytes('not-a-uuid')).toThrow();
});
