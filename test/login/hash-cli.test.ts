import {runHashCli} from '../../src/login/hash-cli';

const G = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';

test('--guid and --station-guid compute the hash', async () => {
    const deps = {
        log: jest.fn(),
        prompt: jest.fn(),
        verify: jest.fn().mockResolvedValue({zones: [], devices: []}),
        writeFile: jest.fn(),
        fetch: jest.fn(),
    };
    expect(await runHashCli(['--guid', G, '--station-guid', S], deps as any)).toBe(0);
    expect(deps.log.mock.calls.flat().join('\n')).toContain('localHash = "ba8eaa12"');
});

test('--old-cloud selects by station MAC and never prints the password', async () => {
    const password = 'secret-password';
    const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({ok: true, json: async () => ({access_token: 't'})})
        .mockResolvedValueOnce({
            ok: true,
            json: async () => [
                {name: 'A', guid: G, unique_key: S, mac: 'AA:BB:CC:DD:EE:FF', zones: []},
                {name: 'B', guid: G, unique_key: S, mac: '11:22:33:44:55:66', zones: []},
            ],
        });
    const deps = {
        fetch: fetchMock,
        prompt: jest.fn().mockResolvedValueOnce('user@example.com').mockResolvedValueOnce(password),
        verify: jest.fn().mockResolvedValue({zones: [], devices: []}),
        writeFile: jest.fn(),
        log: jest.fn(),
    };
    expect(await runHashCli(['--old-cloud', '--station-mac', '11:22:33:44:55:66'], deps as any)).toBe(0);
    const out = deps.log.mock.calls.flat().join('\n');
    expect(out).toContain('localHash = "ba8eaa12"');
    expect(out).toContain('stationMac = "11:22:33:44:55:66"');
    expect(out).not.toContain(password);
});

test('--out writes the JSON snippet with mode 0600', async () => {
    const deps = {
        log: jest.fn(),
        prompt: jest.fn(),
        verify: jest.fn().mockResolvedValue({zones: [], devices: []}),
        writeFile: jest.fn(),
        fetch: jest.fn(),
    };
    await runHashCli(['--guid', G, '--station-guid', S, '--out', '/tmp/tion.json'], deps as any);
    expect(deps.writeFile).toHaveBeenCalledWith('/tmp/tion.json', expect.stringContaining('"localHash"'), 0o600);
});
