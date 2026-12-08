import {fetchOldCloudLocations} from '../../src/login/old-cloud';

const G = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';

test('old cloud login and /location are parsed', async () => {
    const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({ok: true, json: async () => ({access_token: 't'})})
        .mockResolvedValueOnce({
            ok: true,
            json: async () => [
                {
                    name: 'Home',
                    guid: G,
                    unique_key: S,
                    mac: 'AA:BB:CC:DD:EE:FF',
                    zones: [{devices: [{name: 'Breezer', type: 'breezer3', mac: '11:22:33:44:55:66'}]}],
                },
            ],
        });
    await expect(fetchOldCloudLocations('e', 'p', fetchMock as any)).resolves.toEqual([
        {
            name: 'Home',
            guid: G,
            uniqueKey: S,
            mac: 'AA:BB:CC:DD:EE:FF',
            devices: [{name: 'Breezer', type: 'breezer3', mac: '11:22:33:44:55:66'}],
        },
    ]);
});
