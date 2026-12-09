import {
    HomebridgePlatform,
    IHomebridgeAccessory,
    ILog,
    IHomebridgeApi,
    IHomebridge,
    UuidGen,
} from 'homebridge/framework';
import {TionPlatform} from 'platform';
import {
    ITionPlatformConfig,
    PluginName,
    PlatformName,
    parseLocalHash,
    sanitize,
    validate,
} from 'platform_config';
import {LocalStation} from 'local/station';
import {DevicesFactory} from 'devices/factory';
import {AccessoriesFactory} from 'accessories_factory';

let GenerateUuid: UuidGen;
let Service: any;
let Characteristic: any;
let Accessory: any;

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

        const sanitized = sanitize(log, config);
        if (!validate(log, sanitized)) {
            this.log.error('config invalid, stopping platform');
            return;
        }

        const station = new LocalStation({
            log,
            hash: parseLocalHash(sanitized.localHash),
            stationMac: sanitized.stationMac,
            timeoutMs: sanitized.requestTimeout,
        });
        const devicesFactory = new DevicesFactory(log, sanitized, Service, Characteristic);
        const accessoriesFactory = new AccessoriesFactory(log, Service, Characteristic, Accessory, GenerateUuid);

        this.instance = new TionPlatform(log, hbApi, station, sanitized, devicesFactory, accessoriesFactory);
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

    homebridge.registerPlatform(PluginName, PlatformName, TionPlatformWrapper, true);
};
