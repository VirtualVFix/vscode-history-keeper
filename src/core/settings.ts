// Turns raw `historyKeeper.*` values into checked `Settings`. A value of the wrong type, outside its enum or below
// its minimum falls back to its default.
import { DEFAULT_SETTINGS, type Settings } from '../model';

/** The key of each setting under `historyKeeper.`, as `package.json` names it. */
export const SETTING_KEYS: Readonly<Record<keyof Settings, string>> = {
  enabled: 'enabled',
  storageMode: 'storage.mode',
  storageFolder: 'storage.folder',
  storageArchive: 'storage.archive',
  exclude: 'exclude',
  excludeDotFiles: 'excludeDotFiles',
  includeDotFiles: 'includeDotFiles',
  daysLimit: 'daysLimit',
  maxVersionsPerFile: 'maxVersionsPerFile',
  maxFileSizeMB: 'maxFileSizeMB',
  storageMaxSizeMB: 'storage.maxSizeMB',
  storageTrimOrder: 'storage.trimOrder',
  mergeWindow: 'mergeWindow',
  skipUnchanged: 'skipUnchanged',
  saveOriginal: 'saveOriginal',
  trackRenames: 'trackRenames',
  captureExternalChanges: 'captureExternalChanges',
  watchOutsideFiles: 'watchOutsideFiles',
  suggestIgnore: 'suggestIgnore',
  dateLocale: 'dateLocale',
  treeLocation: 'tree.location',
  treePageSize: 'tree.pageSize',
  metricsEnabled: 'metrics.enabled',
};

/** The allowed values of each enum setting. */
const ENUMS: Partial<Record<keyof Settings, readonly string[]>> = {
  enabled: ['never', 'always', 'workspace'],
  storageMode: ['project', 'folder'],
  storageArchive: ['monthly', 'off'],
  storageTrimOrder: ['oldestVersions', 'newestVersions', 'oldestFiles'],
  captureExternalChanges: ['off', 'tracked', 'all'],
  treeLocation: ['historyKeeper', 'explorer'],
};

/** Number settings that must be whole numbers, with their minimum. */
const INTEGERS: Partial<Record<keyof Settings, number>> = {
  daysLimit: 0,
  maxVersionsPerFile: 0,
  mergeWindow: 0,
  treePageSize: 1,
};

/** Reads every setting through `get`, which takes a key under `historyKeeper.` and returns its raw value. */
export function parseSettings(get: (key: string) => unknown): Settings {
  const settings: Record<string, unknown> = {};
  for (const field of Object.keys(SETTING_KEYS) as (keyof Settings)[]) {
    settings[field] = checked(field, get(SETTING_KEYS[field]));
  }
  return settings as unknown as Settings;
}

/** The full key of a setting, like `historyKeeper.storage.mode`, for `ConfigurationChangeEvent.affectsConfiguration`. */
export function settingKey(field: keyof Settings): string {
  return `historyKeeper.${SETTING_KEYS[field]}`;
}

function checked(field: keyof Settings, value: unknown): unknown {
  const fallback = DEFAULT_SETTINGS[field];
  if (Array.isArray(fallback)) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : fallback;
  }
  if (typeof value !== typeof fallback) {
    return fallback;
  }
  const allowed = ENUMS[field];
  if (allowed && !allowed.includes(value as string)) {
    return fallback;
  }
  if (typeof value === 'number') {
    const minimum = INTEGERS[field];
    if (!Number.isFinite(value) || value < (minimum ?? 0) || (minimum !== undefined && !Number.isInteger(value))) {
      return fallback;
    }
  }
  return value;
}
