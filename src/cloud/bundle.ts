import {existsSync} from 'fs';
import * as path from 'path';

export const CLOUD_BUNDLE_FILENAME = 'homebridge-tion.auth.v2.json';

export function cloudBundlePath(persistPath: string): string {
    return path.join(persistPath, CLOUD_BUNDLE_FILENAME);
}

/**
 * True when Homebridge's persist directory already holds a `tion-login` bundle.
 * Existence is enough here: a corrupt bundle is reported later as `auth-required`
 * by the cloud backend, so the file is deliberately not parsed.
 */
export function hasCloudBundle(persistPath: string): boolean {
    return existsSync(cloudBundlePath(persistPath));
}
