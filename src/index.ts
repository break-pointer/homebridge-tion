import {
    HomebridgePlatform,
    IHomebridgeAccessory,
    ILog,
    IHomebridgeApi,
    IHomebridge,
    UuidGen,
} from 'homebridge/framework';
import {TionPlatform} from 'platform';
import {ITionPlatformConfig, PluginName, PlatformName, parseLocalHash, sanitize, validate} from 'platform_config';
import {ITionBackend} from 'backend';
import {LocalBackend} from 'local/backend';
import {AccessoriesFactory} from 'accessories_factory';
import {TionAuth} from 'cloud/auth';
import {CloudBackend} from 'cloud/backend';
import {cloudBundlePath, hasCloudBundle} from 'cloud/bundle';
import {NatsClient} from 'cloud/nats';
import {GrpcWebTransport} from 'cloud/transport';

let GenerateUuid: UuidGen;
let Service: any;
let Characteristic: any;
let Accessory: any;
let User: any;

/**
 * Build the backend chosen by `config.transport`. `sanitize` and `validate` must
 * have run first: an unresolved transport is an error, never a fallback, so a
 * cloud configuration can never silently talk to the local station (or vice versa).
 */
export function createBackend(config: ITionPlatformConfig, log: ILog, persistPath: string): ITionBackend {
    switch (config.transport) {
        case 'local':
            return new LocalBackend({
                log,
                hash: parseLocalHash(config.localHash ?? ''),
                stationMac: config.stationMac,
                pollIntervalSeconds: config.pollInterval,
                timeoutMs: config.requestTimeout,
            });
        case 'cloud': {
            const grpc = new GrpcWebTransport({timeoutMs: config.requestTimeout});
            const auth = new TionAuth({transport: grpc, bundlePath: cloudBundlePath(persistPath), log});
            return new CloudBackend({
                log,
                auth,
                transport: grpc,
                natsFactory: () => new NatsClient(),
                homeName: config.homeName,
                cloudEmail: config.cloudEmail,
            });
        }
        default:
            throw new Error('config.transport is not resolved; sanitize and validate the config first');
    }
}

/**
 * Resolve the persist directory into a backend: detect the cloud bundle once,
 * sanitize and validate the (mutated in place) config, then build the selected
 * transport. An unavailable persist path or an invalid config is logged and
 * yields `undefined`.
 */
export function prepareBackend(
    log: ILog,
    config: ITionPlatformConfig,
    persistPath: string | undefined
): ITionBackend | undefined {
    if (persistPath === undefined) {
        log.error('Homebridge persist path is unavailable, stopping platform');
        return undefined;
    }

    const cloudBundle = hasCloudBundle(persistPath);
    const sanitized = sanitize(log, config, cloudBundle);
    if (!validate(log, sanitized)) {
        log.error('config invalid, stopping platform');
        return undefined;
    }

    return createBackend(sanitized, log, persistPath);
}

class TionPlatformWrapper extends HomebridgePlatform {
    private readonly instance: TionPlatform;

    constructor(log: ILog, config: ITionPlatformConfig, hbApi: IHomebridgeApi) {
        super(log, config, hbApi);

        if (!log) {
            throw new Error('Tion: log service not found. Probably incompatible Homebridge version');
        }
        if (!config || typeof config !== 'object') {
            log.error('config not set, stopping platform');
            return;
        }
        if (!hbApi) {
            log.error('api service not found, probably incompatible Homebridge version, stopping platform');
            return;
        }

        const persistPath: string | undefined =
            User && typeof User.persistPath === 'function' ? User.persistPath() : undefined;
        const backend = prepareBackend(log, config, persistPath);
        if (!backend) {
            return;
        }

        const accessoriesFactory = new AccessoriesFactory(log, Service, Characteristic, Accessory, GenerateUuid);

        this.instance = new TionPlatform(hbApi, config, log, backend, accessoriesFactory);
    }

    public configureAccessory = (accessory: IHomebridgeAccessory) => {
        return this.instance && this.instance.loadCachedAccessory(accessory);
    };
}

export default (homebridge: IHomebridge): void => {
    GenerateUuid = homebridge.hap.uuid.generate;
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    Accessory = homebridge.platformAccessory;
    User = homebridge.user;

    homebridge.registerPlatform(PluginName, PlatformName, TionPlatformWrapper, true);
};
