import * as crypto from 'crypto';
import {buildRenewProof, generateDeviceKey, loadDeviceKey} from '../../src/cloud/device_key';

// PKCS#8 P-256 (prime256v1) private key. Public point and key id below were
// derived independently with OpenSSL and SHA-256, so they pin the encoding.
const FIXTURE_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgvtu/71NBdS8W1FWq
nxjN0i4rUkQvUDBZJTF9Rl+L5OmhRANCAASpiunSlcvKY4jHtQ056EQBnmOk5O6f
Da8F+eK+5pJp+UxaSEGKKsbnT40Q89bVWYyEfxY8X8VB741kRc8H6O3b
-----END PRIVATE KEY-----`;

const FIXTURE_KEY_ID = 'lcT5hab7RLm2mLWD_opYRQ_zZc0SZSTns0lrUE_t_7g';
const FIXTURE_POINT = 'BKmK6dKVy8pjiMe1DTnoRAGeY6Tk7p8NrwX54r7mkmn5TFpIQYoqxudPjRDz1tVZjIR_FjxfxUHvjWRFzwfo7ds';

const FIXTURE_NONCE = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX';
const FIXTURE_PROOF =
    'ma4-renew-access-v1\n' +
    'appId=com.tion.magicair4\n' +
    `keyId=${FIXTURE_KEY_ID}\n` +
    'renewSessionTokenHash=LhkxsAy-qrl7yt1o6RR9tTDG1VMOpT2qi9IvhRiFgLM\n' +
    'accessTokenHash=xb80u-_Gg2ezXboVjrZ35gfdniHvvxxCJkBaa6YDzyo\n' +
    'ts=1764864000\n' +
    `nonce=${FIXTURE_NONCE}`;

function decodeBase64Url(value: string): Buffer {
    return Buffer.from(value, 'base64url');
}

describe('loadDeviceKey', () => {
    it('derives the key id and public point from a fixed PEM', () => {
        const key = loadDeviceKey(FIXTURE_PEM);

        expect(key.keyId).toBe(FIXTURE_KEY_ID);
        expect(key.publicKey).toBe(FIXTURE_POINT);
    });

    it('exposes a 65-byte uncompressed X9.63 point', () => {
        const point = decodeBase64Url(loadDeviceKey(FIXTURE_PEM).publicKey);

        expect(point).toHaveLength(65);
        expect(point[0]).toBe(0x04);
    });

    it('has keyId = base64url(sha256(point))', () => {
        const key = loadDeviceKey(FIXTURE_PEM);
        const point = decodeBase64Url(key.publicKey);
        const expected = crypto.createHash('sha256').update(point).digest('base64url');

        expect(key.keyId).toBe(expected);
    });

    it('rejects a key that is not on P-256', () => {
        const {privateKey} = crypto.generateKeyPairSync('ec', {
            namedCurve: 'secp384r1',
            privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
            publicKeyEncoding: {type: 'spki', format: 'pem'},
        });

        expect(() => loadDeviceKey(privateKey)).toThrow();
    });
});

describe('DeviceKey.sign', () => {
    it('returns a base64url DER ECDSA-SHA256 signature that verifies', () => {
        const key = loadDeviceKey(FIXTURE_PEM);
        const data = 'renew-proof-payload';
        const signature = key.sign(data);
        const publicKey = crypto.createPublicKey(FIXTURE_PEM);

        const verified = crypto.verify(
            'sha256',
            Buffer.from(data, 'utf8'),
            {key: publicKey, dsaEncoding: 'der'},
            decodeBase64Url(signature)
        );

        expect(verified).toBe(true);
        // A DER ECDSA-SHA256 signature is a SEQUENCE of two INTEGERs.
        expect(decodeBase64Url(signature)[0]).toBe(0x30);
    });

    it('does not verify for different data', () => {
        const key = loadDeviceKey(FIXTURE_PEM);
        const signature = key.sign('first-payload');
        const publicKey = crypto.createPublicKey(FIXTURE_PEM);

        const verified = crypto.verify(
            'sha256',
            Buffer.from('second-payload', 'utf8'),
            {key: publicKey, dsaEncoding: 'der'},
            decodeBase64Url(signature)
        );

        expect(verified).toBe(false);
    });
});

describe('buildRenewProof', () => {
    it('matches the pinned canonical string byte for byte', () => {
        const proof = buildRenewProof({
            keyId: FIXTURE_KEY_ID,
            renewSessionToken: 'renew-token-fixture',
            accessToken: 'access-token-fixture',
            ts: 1764864000,
            nonce: FIXTURE_NONCE,
        });

        expect(proof).toBe(FIXTURE_PROOF);
    });

    it('rejects a fractional ts', () => {
        expect(() =>
            buildRenewProof({
                keyId: FIXTURE_KEY_ID,
                renewSessionToken: 'renew-token-fixture',
                accessToken: 'access-token-fixture',
                ts: 1764864000.5,
            })
        ).toThrow(/positive integer/);
    });

    it('rejects zero, negative, NaN and infinite ts values', () => {
        for (const ts of [0, -1, NaN, Infinity, -Infinity]) {
            expect(() =>
                buildRenewProof({
                    keyId: FIXTURE_KEY_ID,
                    renewSessionToken: 'renew-token-fixture',
                    accessToken: 'access-token-fixture',
                    ts,
                })
            ).toThrow(/positive integer/);
        }
    });

    it('generates a fresh base64url nonce of 24 bytes when none is given', () => {
        const input = {
            keyId: FIXTURE_KEY_ID,
            renewSessionToken: 'renew-token-fixture',
            accessToken: 'access-token-fixture',
            ts: 1764864000,
        };

        const first = buildRenewProof(input);
        const second = buildRenewProof(input);
        const readNonce = (proof: string): string => proof.split('\n')[6].replace('nonce=', '');

        expect(decodeBase64Url(readNonce(first))).toHaveLength(24);
        expect(first).not.toBe(second);
    });

    it('signs the proof with the device key', () => {
        const key = loadDeviceKey(FIXTURE_PEM);
        const proof = buildRenewProof({
            keyId: key.keyId,
            renewSessionToken: 'renew-token-fixture',
            accessToken: 'access-token-fixture',
            ts: 1764864000,
            nonce: FIXTURE_NONCE,
        });
        const signature = key.sign(proof);

        const verified = crypto.verify(
            'sha256',
            Buffer.from(proof, 'utf8'),
            {key: crypto.createPublicKey(FIXTURE_PEM), dsaEncoding: 'der'},
            decodeBase64Url(signature)
        );

        expect(verified).toBe(true);
    });
});

describe('generateDeviceKey', () => {
    it('generates a P-256 PKCS#8 private key with a consistent id and point', () => {
        const generated = generateDeviceKey();
        const key = loadDeviceKey(generated.privateKeyPem);

        expect(generated.privateKeyPem.startsWith('-----BEGIN PRIVATE KEY-----')).toBe(true);
        expect(generated.keyId).toBe(key.keyId);
        expect(generated.publicKey).toBe(key.publicKey);

        const privateKey = crypto.createPrivateKey(generated.privateKeyPem);
        expect(privateKey.asymmetricKeyType).toBe('ec');
        expect(privateKey.asymmetricKeyDetails).toMatchObject({namedCurve: 'prime256v1'});
        expect(decodeBase64Url(generated.publicKey)).toHaveLength(65);
    });

    it('generates a distinct key every call', () => {
        expect(generateDeviceKey().keyId).not.toBe(generateDeviceKey().keyId);
    });
});

describe('base64url encoding', () => {
    it('never emits padding or standard-base64 characters', () => {
        const generated = generateDeviceKey();
        const signature = loadDeviceKey(generated.privateKeyPem).sign('payload');
        const proofValue = buildRenewProof({
            keyId: generated.keyId,
            renewSessionToken: 'renew',
            accessToken: 'access',
            ts: 1,
        })
            .split('\n')[6]
            .replace('nonce=', '');

        for (const value of [generated.keyId, generated.publicKey, signature, proofValue]) {
            expect(value).not.toMatch(/[+/=]/);
        }
    });
});
