/**
 * P-256 device key and `RenewAccess` proof used by the Tion MagicAir 4 cloud.
 *
 * A session is bound to an ECDSA P-256 key registered during `GetToken`. The
 * public key travels as a base64url uncompressed X9.63 point, its key id is
 * `base64url(sha256(point))`, and renewals are signed with DER ECDSA-SHA256.
 *
 * Only Node's built-in `crypto` is used. The private key never leaves this
 * module as anything but the caller-supplied PEM; nothing here logs it.
 */

import {
    createHash,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    KeyObject,
    randomBytes,
    sign as cryptoSign,
} from 'crypto';

const PRIME256V1 = 'prime256v1';
const UNCOMPRESSED_POINT_PREFIX = 0x04;
const COORDINATE_SIZE = 32;
const UNCOMPRESSED_POINT_SIZE = 1 + 2 * COORDINATE_SIZE;
const NONCE_SIZE = 24;

const RENEW_PROOF_VERSION = 'ma4-renew-access-v1';
const CLOUD_APP_ID = 'com.tion.magicair4';

// tslint:disable-next-line:interface-name
export interface GeneratedDeviceKey {
    /** PKCS#8 PEM; persist this beside the tokens with mode 0600. */
    privateKeyPem: string;
    /** `base64url(sha256(uncompressed X9.63 point))`. */
    keyId: string;
    /** base64url uncompressed X9.63 point. */
    publicKey: string;
}

// tslint:disable-next-line:interface-name
export interface RenewProofInput {
    keyId: string;
    renewSessionToken: string;
    accessToken: string;
    /** Integer server time in Unix seconds. */
    ts: number;
    /**
     * base64url of 24 random bytes. Generated when omitted; callers that need
     * a deterministic string (tests, replays) may pass a fixed nonce.
     */
    nonce?: string;
}

function hashBase64Url(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function generateNonce(): string {
    return randomBytes(NONCE_SIZE).toString('base64url');
}

/**
 * The exact canonical renewal string from the cloud design §6.4. Lines are
 * separated by a single `\n` and there is no trailing newline.
 */
export function buildRenewProof(input: RenewProofInput): string {
    if (!Number.isInteger(input.ts) || input.ts <= 0) {
        throw new Error(`Renew proof ts must be a positive integer in Unix seconds, got ${input.ts}`);
    }

    const nonce = input.nonce === undefined ? generateNonce() : input.nonce;

    return [
        RENEW_PROOF_VERSION,
        `appId=${CLOUD_APP_ID}`,
        `keyId=${input.keyId}`,
        `renewSessionTokenHash=${hashBase64Url(input.renewSessionToken)}`,
        `accessTokenHash=${hashBase64Url(input.accessToken)}`,
        `ts=${input.ts}`,
        `nonce=${nonce}`,
    ].join('\n');
}

export class DeviceKey {
    public readonly keyId: string;
    public readonly publicKey: string;
    private readonly privateKey: KeyObject;

    public constructor(privateKeyPem: string) {
        this.privateKey = createPrivateKey(privateKeyPem);

        if (
            this.privateKey.asymmetricKeyType !== 'ec' ||
            this.privateKey.asymmetricKeyDetails === undefined ||
            this.privateKey.asymmetricKeyDetails.namedCurve !== PRIME256V1
        ) {
            throw new Error('Device key must be a P-256 (prime256v1) private key');
        }

        this.publicKey = exportUncompressedPoint(this.privateKey);
        this.keyId = createHash('sha256').update(Buffer.from(this.publicKey, 'base64url')).digest('base64url');
    }

    /** DER ECDSA-SHA256 over the UTF-8 bytes of `data`, base64url encoded. */
    public sign(data: string): string {
        return cryptoSign('sha256', Buffer.from(data, 'utf8'), this.privateKey).toString('base64url');
    }
}

export function loadDeviceKey(pem: string): DeviceKey {
    return new DeviceKey(pem);
}

export function generateDeviceKey(): GeneratedDeviceKey {
    const {privateKey} = generateKeyPairSync('ec', {namedCurve: PRIME256V1});
    const privateKeyPem = privateKey.export({type: 'pkcs8', format: 'pem'}).toString();
    const key = new DeviceKey(privateKeyPem);

    return {
        privateKeyPem,
        keyId: key.keyId,
        publicKey: key.publicKey,
    };
}

/**
 * Export the public half as an uncompressed X9.63 point: `0x04 || X || Y`.
 * The JWK export provides fixed-width, base64url X and Y coordinates.
 */
function exportUncompressedPoint(privateKey: KeyObject): string {
    const publicKey = createPublicKey(privateKey);
    const jwk = publicKey.export({format: 'jwk'});

    if (jwk.x === undefined || jwk.y === undefined) {
        throw new Error('Device key has no EC public point');
    }

    const x = Buffer.from(jwk.x, 'base64url');
    const y = Buffer.from(jwk.y, 'base64url');
    if (x.length !== COORDINATE_SIZE || y.length !== COORDINATE_SIZE) {
        throw new Error('Device key has an unexpected public point size');
    }

    const point = Buffer.concat([Buffer.from([UNCOMPRESSED_POINT_PREFIX]), x, y]);
    if (point.length !== UNCOMPRESSED_POINT_SIZE) {
        // Defensive: the coordinate checks above already guarantee this.
        throw new Error('Device key public point is not an uncompressed X9.63 point');
    }

    return point.toString('base64url');
}
