const UUID_HEX = /^[0-9a-fA-F]{32}$/;

export function uuidToLocalBytes(uuid: string): Buffer {
    const hex = uuid.replace(/-/g, '');
    if (!UUID_HEX.test(hex)) {
        throw new Error(`Invalid UUID: ${uuid}`);
    }
    const source = Buffer.from(hex, 'hex');
    const local = Buffer.alloc(16);
    // Reverse the first three fields (time_low, time_mid, time_hi_and_version), keep the rest.
    local[0] = source[3];
    local[1] = source[2];
    local[2] = source[1];
    local[3] = source[0];
    local[4] = source[5];
    local[5] = source[4];
    local[6] = source[7];
    local[7] = source[6];
    source.copy(local, 8, 8, 16);
    return local;
}

/* tslint:disable:no-bitwise */
export function hash32(bytes: Buffer): number {
    let hash = 0;
    for (const byte of bytes) {
        hash = (hash + byte) >>> 0;
        hash = (hash + (hash << 10)) >>> 0;
        hash = (hash ^ (hash >>> 6)) >>> 0;
    }
    hash = (hash + (hash << 3)) >>> 0;
    hash = (hash ^ (hash >>> 11)) >>> 0;
    hash = (hash + (hash << 15)) >>> 0;
    return hash >>> 0;
}
/* tslint:enable:no-bitwise */

export function computeLocalHash(locationGuid: string, stationGuid: string): Buffer {
    const bytes = Buffer.concat([uuidToLocalBytes(locationGuid), uuidToLocalBytes(stationGuid)]);
    const hash = Buffer.alloc(4);
    hash.writeUInt32LE(hash32(bytes), 0);
    return hash;
}
