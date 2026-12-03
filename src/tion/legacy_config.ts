import {ITionPlatformConfig} from 'platform_config';

/**
 * @deprecated Cloud-only configuration used by the legacy cloud client.
 * The plugin no longer reads these fields; this type keeps the old tree
 * compiling until it is removed.
 */
export interface ITionCloudConfig extends ITionPlatformConfig {
    userName: string;
    password: string;
    homeName: string;
    apiRequestTimeout: number;
    getStateDebounce: number;
}
