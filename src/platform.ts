import {AccessoriesFactory} from './accessories_factory';
import {BackendDevice, BackendHealth, BackendSnapshot, DeviceCommand, ITionBackend} from './backend';
import {LocalDeviceBase} from './devices/base';
import {DevicesFactory} from './devices/factory';
import {IHomebridgeAccessory, IHomebridgeApi, ILog} from './homebridge/framework';
import {ITionPlatformConfig, PluginName, PlatformName} from './platform_config';

const MAC_PATTERN = /^[0-9a-f]{12}$/;

// tslint:disable-next-line:interface-name
interface ActiveDevice {
    device: LocalDeviceBase;
    backend: BackendDevice;
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function normalizeMac(value: string): string {
    return value.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

export class TionPlatform {
    private readonly log: ILog;
    private readonly hbApi: IHomebridgeApi;
    private readonly backend: ITionBackend;
    private readonly config: ITionPlatformConfig;
    private readonly devicesFactory: DevicesFactory;
    private readonly accessoriesFactory: AccessoriesFactory;

    private readonly devices: Map<string, LocalDeviceBase>;
    private hbAccessories: IHomebridgeAccessory[];

    private migrationDone = false;
    private stopped = false;

    private unsubscribeSnapshot?: () => void;
    private unsubscribeHealth?: () => void;

    constructor(
        hbApi: IHomebridgeApi,
        config: ITionPlatformConfig,
        log: ILog,
        backend: ITionBackend,
        accessoriesFactory: AccessoriesFactory
    ) {
        this.log = log;
        this.hbApi = hbApi;
        this.backend = backend;
        this.config = config;
        this.accessoriesFactory = accessoriesFactory;
        this.devicesFactory = new DevicesFactory(
            log,
            config,
            accessoriesFactory.services,
            accessoriesFactory.characteristics
        );

        this.devices = new Map();
        this.hbAccessories = [];

        hbApi.on('didFinishLaunching', this.start);
        hbApi.on('shutdown', this.stop);
    }

    public loadCachedAccessory(accessory: IHomebridgeAccessory): void {
        this.log.debug(`Received accessory for ${accessory.context.id}`);

        if (!this.hbAccessories.find(cached => cached.UUID === accessory.UUID)) {
            this.hbAccessories.push(accessory);
        }
    }

    public applySnapshot(snapshot: BackendSnapshot): void {
        if (snapshot.devices.length === 0) {
            if (this.devices.size > 0 || this.hbAccessories.length > 0) {
                this.log.warn('Received an empty device snapshot; keeping the previously registered accessories.');
            }
            this.devices.forEach(device => {
                device.reachable = false;
                device.accessories.forEach(accessory => (accessory.reachable = false));
            });
            return;
        }

        const active: ActiveDevice[] = [];
        const seen = new Set<string>();

        for (const backendDevice of snapshot.devices) {
            const identity = backendDevice.id;
            let device = this.devices.get(identity);
            if (!device) {
                const created = this.devicesFactory.createDevice(backendDevice, this.execute);
                if (!created) {
                    continue;
                }
                device = created;
                this.devices.set(identity, device);
            }
            seen.add(identity);
            active.push({device, backend: backendDevice});
        }

        Array.from(this.devices.entries()).forEach(([identity, device]) => {
            if (seen.has(identity)) {
                return;
            }
            device.reachable = false;
            device.accessories.forEach(accessory => (accessory.reachable = false));
            this.devices.delete(identity);
        });

        this.mergeAccessories();
        this.reconcileServices();

        active.forEach(({device, backend: backendDevice}) => {
            device.reachable = backendDevice.online;
            device.updateState(backendDevice.state);
        });
    }

    public start = async (): Promise<void> => {
        this.log.debug('Initializing');
        this.stopped = false;

        this.unsubscribeSnapshot = this.backend.onSnapshot(snapshot => {
            if (this.stopped) {
                return;
            }
            try {
                this.migrate(snapshot);
                this.applySnapshot(snapshot);
            } catch (error) {
                this.log.error(`Failed to apply the station state: ${asError(error).message}`);
            }
        });

        this.unsubscribeHealth = this.backend.onHealth(health => {
            if (!this.stopped) {
                this.handleHealth(health);
            }
        });

        await this.backend.start();
    };

    public stop = (): void => {
        this.log.debug('Shutting down');
        this.stopped = true;

        if (this.unsubscribeSnapshot) {
            this.unsubscribeSnapshot();
            this.unsubscribeSnapshot = undefined;
        }
        if (this.unsubscribeHealth) {
            this.unsubscribeHealth();
            this.unsubscribeHealth = undefined;
        }

        this.backend.stop();
    };

    private execute = (id: string, command: DeviceCommand): Promise<void> => {
        return this.backend.execute(id, command);
    };

    private handleHealth(health: BackendHealth): void {
        if (health.state === 'auth-required') {
            this.log.error(
                health.message
                    ? `Tion authentication is required: ${health.message}. Run tion-login to sign in.`
                    : 'Tion authentication is required; run tion-login to sign in.'
            );
            return;
        }
        if (health.state === 'degraded') {
            this.markUnreachable();
        }
    }

    private mergeAccessories(): void {
        const identities = new Set(this.devices.keys());

        this.devices.forEach((device, identity) => {
            const registered = this.hbAccessories.filter(accessory => accessory.context.id === identity);
            if (registered.length > 0) {
                registered.forEach(accessory => device.addEventHandlers(accessory));
                return;
            }

            const created = this.accessoriesFactory.createAccessories(device);
            created.forEach(accessory => (accessory.context.id = identity));
            this.hbAccessories.push(...created);
            created.forEach(accessory => device.addEventHandlers(accessory));
            this.hbApi.registerPlatformAccessories(PluginName, PlatformName, created);
        });

        const toRemove = this.hbAccessories.filter(accessory => !identities.has(accessory.context.id));
        if (toRemove.length === 0) {
            return;
        }

        this.hbApi.unregisterPlatformAccessories(PluginName, PlatformName, toRemove);
        const removed = new Set(toRemove);
        this.hbAccessories = this.hbAccessories.filter(accessory => !removed.has(accessory));
    }

    private reconcileServices(): void {
        this.devices.forEach(device => {
            device.accessories.forEach(accessory => device.reconcileServices(accessory));
        });
    }

    private migrate(snapshot: BackendSnapshot): void {
        if (this.migrationDone) {
            return;
        }
        this.migrationDone = true;

        const migrated: IHomebridgeAccessory[] = [];
        snapshot.devices.forEach(device => {
            if (!device.mac) {
                return;
            }
            this.hbAccessories
                .filter(accessory => this.macIdentity(accessory) === device.id)
                .forEach(accessory => {
                    accessory.context.id = device.id;
                    migrated.push(accessory);
                });
        });

        if (migrated.length > 0 && this.hbApi.updatePlatformAccessories) {
            this.hbApi.updatePlatformAccessories(migrated);
        }
    }

    private macIdentity(accessory: IHomebridgeAccessory): string | undefined {
        const information = accessory.getService(this.accessoriesFactory.services.AccessoryInformation);
        if (!information) {
            return undefined;
        }
        const serial = information.getCharacteristic(this.accessoriesFactory.characteristics.SerialNumber);
        const value = serial && serial.value;
        if (typeof value !== 'string') {
            return undefined;
        }
        const mac = normalizeMac(value);
        return MAC_PATTERN.test(mac) ? `mac:${mac}` : undefined;
    }

    private markUnreachable(): void {
        this.devices.forEach(device => {
            device.reachable = false;
            device.accessories.forEach(accessory => (accessory.reachable = false));
        });
        this.hbAccessories.forEach(accessory => (accessory.reachable = false));
    }
}
