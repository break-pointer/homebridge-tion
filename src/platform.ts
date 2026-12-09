import {AccessoriesFactory} from './accessories_factory';
import {ICommandController, LocalDeviceBase} from './devices/base';
import {DevicesFactory} from './devices/factory';
import {IHomebridgeAccessory, IHomebridgeApi, ILog} from './homebridge/framework';
import {BreezerChanges, buildBreezerSettings, buildZoneMode} from './local/commands';
import {ILocalStation} from './local/station';
import {BreezerState, DeviceState, DeviceType, StationSnapshot, ZoneMode, ZoneState} from './local/state';
import {ITionPlatformConfig, PlatformName, PluginName} from './platform_config';

const DEFAULT_POLL_INTERVAL_SECONDS = 10;
const BACKOFF_SECONDS = [1, 2, 4, 8, 16, 30];
const SLOW_PROBE_SECONDS = 60;
const STATE_FAILURE_LIMIT = 6;
const MAC_PATTERN = /^[0-9a-f]{12}$/;

// tslint:disable-next-line:interface-name
interface ActiveDevice {
    device: LocalDeviceBase;
    state: DeviceState;
    zone?: ZoneState;
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function normalizeMac(value: string): string {
    return value.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

function identityOf(state: DeviceState): string {
    return state.mac ? `mac:${normalizeMac(state.mac)}` : state.serial;
}

export class TionPlatform implements ICommandController {
    private readonly log: ILog;
    private readonly hbApi: IHomebridgeApi;
    private readonly station: ILocalStation;
    private readonly config: ITionPlatformConfig;
    private readonly devicesFactory: DevicesFactory;
    private readonly accessoriesFactory: AccessoriesFactory;

    private readonly devices: Map<string, LocalDeviceBase>;
    private hbAccessories: IHomebridgeAccessory[];
    private zones: ZoneState[];

    private pollTimer?: NodeJS.Timeout;
    private retryTimer?: NodeJS.Timeout;
    private stateFailures = 0;
    private discoveryFailures = 0;
    private stateFailureReported = false;
    private migrationDone = false;
    private stopped = false;

    constructor(
        log: ILog,
        hbApi: IHomebridgeApi,
        station: ILocalStation,
        config: ITionPlatformConfig,
        devicesFactory: DevicesFactory,
        accessoriesFactory: AccessoriesFactory
    ) {
        this.log = log;
        this.hbApi = hbApi;
        this.station = station;
        this.config = config;
        this.devicesFactory = devicesFactory;
        this.accessoriesFactory = accessoriesFactory;

        this.devices = new Map();
        this.hbAccessories = [];
        this.zones = [];

        hbApi.on('didFinishLaunching', this.init);
        hbApi.on('shutdown', this.shutdown);
    }

    public loadCachedAccessory(accessory: IHomebridgeAccessory): void {
        this.log.debug(`Received accessory for ${accessory.context.id}`);

        if (!this.hbAccessories.find(cached => cached.UUID === accessory.UUID)) {
            this.hbAccessories.push(accessory);
        }
    }

    public async setBreezerSettings(device: BreezerState, changes: BreezerChanges): Promise<void> {
        const zone = this.zones.find(candidate => candidate.hwId === device.zoneHwId);
        if (zone && zone.mode === 'auto') {
            const zoneCommand = buildZoneMode(zone, 'manual');
            await this.station.sendCommand(zoneCommand.frameCode, zoneCommand.body);
            zone.mode = 'manual';
        }

        const settings = buildBreezerSettings(device, changes);
        await this.station.sendCommand(settings.frameCode, settings.body);
        await this.refresh();
    }

    public async setZoneMode(zone: ZoneState, mode: ZoneMode): Promise<void> {
        const command = buildZoneMode(zone, mode);
        await this.station.sendCommand(command.frameCode, command.body);
        await this.refresh();
    }

    private init = async (): Promise<void> => {
        this.log.debug('Initializing');
        this.stopped = false;

        try {
            await this.station.start();
        } catch (error) {
            this.log.error(`Failed to discover the Tion station: ${asError(error).message}`);
            this.markUnreachable();
            this.scheduleInitRetry();
            return;
        }

        if (this.stopped) {
            return;
        }

        this.discoveryFailures = 0;
        this.clearRetry();
        await this.poll();
    };

    private shutdown = (): void => {
        this.log.debug('Shutting down');
        this.stopped = true;
        this.stopPolling();
        this.clearRetry();
        this.station.stop();
    };

    private poll = async (): Promise<void> => {
        if (this.stopped) {
            return;
        }

        let snapshot: StationSnapshot;
        try {
            snapshot = await this.station.queryState();
        } catch (error) {
            this.handleStateFailure(error);
            return;
        }

        if (this.stopped) {
            return;
        }

        try {
            this.migrate(snapshot);
            this.applySnapshot(snapshot);
            this.stateFailures = 0;
            this.stateFailureReported = false;
            this.clearRetry();
            this.startPolling();
        } catch (error) {
            this.handleApplyFailure(error);
        }
    };

    private async refresh(): Promise<void> {
        await this.poll();
    }

    private applySnapshot(snapshot: StationSnapshot): void {
        this.zones = snapshot.zones;
        const zonesById = new Map<number, ZoneState>();
        snapshot.zones.forEach(zone => zonesById.set(zone.hwId, zone));

        const active: ActiveDevice[] = [];
        const seen = new Set<string>();
        for (const state of snapshot.devices) {
            const identity = identityOf(state);
            let device = this.devices.get(identity);
            if (!device) {
                const created = this.devicesFactory.createDevice(state, this);
                if (!created) {
                    continue;
                }
                device = created;
                this.devices.set(identity, device);
            }
            seen.add(identity);
            active.push({device, state, zone: zonesById.get(state.zoneHwId)});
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

        active.forEach(({device, state, zone}) => {
            device.reachable = true;
            device.updateState(state, zone);
        });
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

    private migrate(snapshot: StationSnapshot): void {
        if (this.migrationDone) {
            return;
        }
        this.migrationDone = true;

        const byIdentity = new Map<string, IHomebridgeAccessory[]>();
        snapshot.devices.forEach(state => {
            const identity = identityOf(state);
            byIdentity.set(
                identity,
                this.hbAccessories.filter(accessory => this.macIdentity(accessory) === identity)
            );
        });

        const migrated: IHomebridgeAccessory[] = [];
        byIdentity.forEach((accessories, identity) => {
            const device = snapshot.devices.find(state => identityOf(state) === identity);
            if (!device) {
                return;
            }
            accessories.forEach(accessory => {
                accessory.context.id = identity;
                migrated.push(accessory);
                if (device.type === DeviceType.Station) {
                    this.removeBacklightSwitch(accessory);
                }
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

    private removeBacklightSwitch(accessory: IHomebridgeAccessory): void {
        const service = accessory.getService(this.accessoriesFactory.services.Switch);
        if (service && accessory.removeService) {
            accessory.removeService(service);
        }
    }

    private handleStateFailure(error: unknown): void {
        if (this.stopped) {
            return;
        }
        this.log.warn(`Station state query failed: ${asError(error).message}`);
        this.markUnreachable();
        this.stopPolling();
        this.scheduleFailureRetry();
    }

    private handleApplyFailure(error: unknown): void {
        if (this.stopped) {
            return;
        }
        this.log.error(`Failed to apply the station state: ${asError(error).message}`);
        this.markUnreachable();
        this.stopPolling();
        this.scheduleFailureRetry();
    }

    private scheduleFailureRetry(): void {
        this.stateFailures += 1;
        if (this.stateFailures >= STATE_FAILURE_LIMIT) {
            if (!this.stateFailureReported) {
                this.stateFailureReported = true;
                this.log.error(
                    'Tion station did not answer six consecutive state queries. Check the localHash ' +
                        '(run tion-local-hash), that local control is enabled in the Tion app, and the ' +
                        'network/firewall between Homebridge and the station. Probing every 60 seconds.'
                );
            }
            this.scheduleRetry(SLOW_PROBE_SECONDS);
            return;
        }

        this.scheduleRetry(BACKOFF_SECONDS[this.stateFailures - 1]);
    }

    private scheduleInitRetry(): void {
        this.discoveryFailures += 1;
        const index = Math.min(this.discoveryFailures - 1, BACKOFF_SECONDS.length - 1);
        this.scheduleRetry(BACKOFF_SECONDS[index], () => this.init());
    }

    private scheduleRetry(seconds: number, retry: () => Promise<void> = () => this.poll()): void {
        if (this.stopped) {
            return;
        }
        this.clearRetry();
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void retry();
        }, seconds * 1000);
    }

    private clearRetry(): void {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private startPolling(): void {
        if (this.stopped || this.pollTimer) {
            return;
        }
        this.pollTimer = setInterval(() => void this.poll(), this.pollIntervalMs());
    }

    private stopPolling(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    private markUnreachable(): void {
        this.devices.forEach(device => {
            device.reachable = false;
            device.accessories.forEach(accessory => (accessory.reachable = false));
        });
        this.hbAccessories.forEach(accessory => (accessory.reachable = false));
    }

    private pollIntervalMs(): number {
        return (this.config.pollInterval ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000;
    }
}
