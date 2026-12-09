const OLD_CLOUD_API_BASE = 'https://api2.magicair.tion.ru';
const OLD_CLOUD_TOKEN_URL = `${OLD_CLOUD_API_BASE}/idsrv/oauth2/token`;
// Old password-grant client used by the 1.x plugin; the old cloud is a one-time bootstrap only.
const OLD_CLOUD_CLIENT_ID = 'a750d720-e146-47b0-b414-35e3b1dd7862';
const OLD_CLOUD_CLIENT_SECRET = 'DTT2jJnY3k2H2GyZ';

// tslint:disable-next-line:interface-name
export interface OldCloudLocation {
    name: string;
    guid: string;
    uniqueKey: string;
    mac: string;
    devices: Array<{name: string; type: string; mac: string}>;
}

// tslint:disable-next-line:interface-name
interface OldCloudDevicePayload {
    name?: string;
    type?: string;
    mac?: string;
}

// tslint:disable-next-line:interface-name
interface OldCloudZonePayload {
    devices?: OldCloudDevicePayload[];
}

// tslint:disable-next-line:interface-name
interface OldCloudLocationPayload {
    name?: string;
    guid?: string;
    unique_key?: string;
    mac?: string;
    zones?: OldCloudZonePayload[];
}

function mapLocation(payload: OldCloudLocationPayload): OldCloudLocation {
    const devices: Array<{name: string; type: string; mac: string}> = [];
    for (const zone of payload.zones ?? []) {
        for (const device of zone.devices ?? []) {
            devices.push({
                name: device.name ?? '',
                type: device.type ?? '',
                mac: device.mac ?? '',
            });
        }
    }
    return {
        name: payload.name ?? '',
        guid: payload.guid ?? '',
        uniqueKey: payload.unique_key ?? '',
        mac: payload.mac ?? '',
        devices,
    };
}

export async function fetchOldCloudLocations(
    email: string,
    password: string,
    fetchImpl?: typeof fetch
): Promise<OldCloudLocation[]> {
    const doFetch = fetchImpl ?? fetch;
    const tokenResponse = await doFetch(OLD_CLOUD_TOKEN_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({
            grant_type: 'password',
            username: email,
            password,
            client_id: OLD_CLOUD_CLIENT_ID,
            client_secret: OLD_CLOUD_CLIENT_SECRET,
        }),
    });
    if (!tokenResponse.ok) {
        throw new Error(`Old cloud authentication failed (HTTP ${tokenResponse.status})`);
    }
    const token = (await tokenResponse.json()) as {access_token?: string};
    if (!token || typeof token.access_token !== 'string' || token.access_token.length === 0) {
        throw new Error('Old cloud authentication returned no access token');
    }
    const locationsResponse = await doFetch(`${OLD_CLOUD_API_BASE}/location`, {
        headers: {Authorization: `Bearer ${token.access_token}`},
    });
    if (!locationsResponse.ok) {
        throw new Error(`Old cloud /location request failed (HTTP ${locationsResponse.status})`);
    }
    const payload = (await locationsResponse.json()) as OldCloudLocationPayload[] | null;
    if (!Array.isArray(payload)) {
        throw new Error('Old cloud /location returned an unexpected response');
    }
    return payload.map(mapLocation);
}
