import {ITionBackend} from '../../src/backend';

const IDENTITY_PATTERN = /^(mac|id):/;
const STOP_SETTLE_MS = 50;

function delay(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
        setTimeout(resolve, ms);
    });
}

/**
 * Registers the transport-agnostic backend contract. Each backend under test supplies a
 * factory that returns a fresh, unstarted backend plus a cleanup function.
 */
export function runBackendContract(make: () => Promise<{backend: ITionBackend; close(): void}>): void {
    describe('ITionBackend contract', () => {
        let backend: ITionBackend | undefined;
        let close: (() => void) | undefined;

        beforeEach(async () => {
            const opened = await make();
            backend = opened.backend;
            close = opened.close;
            await backend.start();
        });

        afterEach(() => {
            if (backend) {
                try {
                    backend.stop();
                } catch (error) {
                    // Cleanup must not mask the test result; stop() itself is asserted below.
                }
            }
            if (close) {
                close();
            }
            backend = undefined;
            close = undefined;
        });

        function current(): ITionBackend {
            if (!backend) {
                throw new Error('Contract backend was not created');
            }
            return backend;
        }

        test('snapshot() yields identified devices with a model and capabilities', async () => {
            const snapshot = await current().snapshot();
            expect(snapshot.devices.length).toBeGreaterThan(0);
            for (const device of snapshot.devices) {
                expect(device.id).toMatch(IDENTITY_PATTERN);
                expect(typeof device.model).toBe('string');
                expect(device.model.length).toBeGreaterThan(0);
                expect(device.capabilities).toBeDefined();
                expect(typeof device.capabilities.heater).toBe('boolean');
            }
        });

        test('execute(setOnOff) resolves', async () => {
            const snapshot = await current().snapshot();
            const breezer = snapshot.devices.find(device => device.state.kind === 'breezer');
            if (!breezer) {
                throw new Error(
                    'Backend contract requires a controllable breezer (state.kind === "breezer") ' +
                        'to exercise execute(setOnOff)'
                );
            }
            await expect(current().execute(breezer.id, {type: 'setOnOff', on: true})).resolves.toBeUndefined();
        });

        test('stop() twice does not throw', () => {
            expect(() => current().stop()).not.toThrow();
            expect(() => current().stop()).not.toThrow();
        });

        test('no snapshot listener fires after stop()', async () => {
            const listener = jest.fn();
            current().onSnapshot(listener);
            current().stop();
            await delay(STOP_SETTLE_MS);
            expect(listener).not.toHaveBeenCalled();
        });
    });
}
