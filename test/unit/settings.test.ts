// parseSettings falls back to the default for any value it can't use.
import * as assert from 'node:assert/strict';
import { parseSettings, SETTING_KEYS, settingKey } from '../../src/core/settings';
import { DEFAULT_SETTINGS } from '../../src/model';

function parse(values: Record<string, unknown>) {
  return parseSettings((key) => values[key]);
}

describe('parseSettings', () => {
  it('gives the defaults when nothing is set', () => {
    assert.deepEqual(parse({}), DEFAULT_SETTINGS);
  });

  it('keeps valid values', () => {
    const settings = parse({ enabled: 'workspace', 'storage.mode': 'folder', daysLimit: 0, maxFileSizeMB: 0.5, exclude: ['**/*.log'], 'tree.pageSize': 3 });
    assert.equal(settings.enabled, 'workspace');
    assert.equal(settings.storageMode, 'folder');
    assert.equal(settings.daysLimit, 0);
    assert.equal(settings.maxFileSizeMB, 0.5);
    assert.deepEqual(settings.exclude, ['**/*.log']);
    assert.equal(settings.treePageSize, 3);
  });

  it('falls back on a wrong type, an unknown enum value or a number out of range', () => {
    const settings = parse({ enabled: 1, captureExternalChanges: 'some', daysLimit: -1, mergeWindow: 1.5, 'tree.pageSize': 0, maxFileSizeMB: Number.NaN });
    assert.equal(settings.enabled, DEFAULT_SETTINGS.enabled);
    assert.equal(settings.captureExternalChanges, DEFAULT_SETTINGS.captureExternalChanges);
    assert.equal(settings.daysLimit, DEFAULT_SETTINGS.daysLimit);
    assert.equal(settings.mergeWindow, DEFAULT_SETTINGS.mergeWindow);
    assert.equal(settings.treePageSize, DEFAULT_SETTINGS.treePageSize);
    assert.equal(settings.maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB);
  });

  it('reads tree.location as historyKeeper when it is not set', () => {
    assert.equal(parse({}).treeLocation, 'historyKeeper');
  });

  it('keeps tree.location explorer', () => {
    assert.equal(parse({ 'tree.location': 'explorer' }).treeLocation, 'explorer');
  });

  it('falls back to historyKeeper for an unknown tree.location value', () => {
    for (const value of ['sidebar', 'Explorer', ' explorer', '']) {
      assert.equal(parse({ 'tree.location': value }).treeLocation, 'historyKeeper', JSON.stringify(value));
    }
  });

  it('falls back to historyKeeper when tree.location is not a string', () => {
    for (const value of [1, true, null, ['explorer'], { explorer: true }]) {
      assert.equal(parse({ 'tree.location': value }).treeLocation, 'historyKeeper', JSON.stringify(value));
    }
  });

  it('falls back when exclude is not a list of strings', () => {
    assert.deepEqual(parse({ exclude: '**/*.log' }).exclude, DEFAULT_SETTINGS.exclude);
    assert.deepEqual(parse({ exclude: ['ok', 3] }).exclude, DEFAULT_SETTINGS.exclude);
  });
});

describe('parseSettings: excludeDotFiles', () => {
  it('defaults to true', () => {
    assert.equal(DEFAULT_SETTINGS.excludeDotFiles, true);
  });

  it('reads true when excludeDotFiles is not set', () => {
    assert.equal(parse({}).excludeDotFiles, true);
  });

  it('keeps false', () => {
    assert.equal(parse({ excludeDotFiles: false }).excludeDotFiles, false);
  });

  it('keeps true', () => {
    assert.equal(parse({ excludeDotFiles: true }).excludeDotFiles, true);
  });

  it('falls back to true for a value that is not a boolean', () => {
    for (const value of ['false', 'true', 0, 1, null, [false], { off: true }]) {
      assert.equal(parse({ excludeDotFiles: value }).excludeDotFiles, true, JSON.stringify(value));
    }
  });
});

describe('parseSettings: includeDotFiles', () => {
  it('defaults to the common config files', () => {
    assert.deepEqual(DEFAULT_SETTINGS.includeDotFiles, [
      '**/.github/**',
      '**/.gitignore',
      '**/.gitattributes',
      '**/.editorconfig',
      '**/.env.example',
      '**/.prettierrc*',
      '**/.eslintrc*',
    ]);
  });

  it('reads the default list when includeDotFiles is not set', () => {
    assert.deepEqual(parse({}).includeDotFiles, DEFAULT_SETTINGS.includeDotFiles);
  });

  it("keeps the user's own list, in order", () => {
    assert.deepEqual(parse({ includeDotFiles: ['**/.env', '~/.config/app/**', '**/.конфиг/**'] }).includeDotFiles, ['**/.env', '~/.config/app/**', '**/.конфиг/**']);
  });

  it('keeps an empty list, which lifts the dot rule for no file', () => {
    assert.deepEqual(parse({ includeDotFiles: [] }).includeDotFiles, []);
  });

  it('falls back to the default list for a value that is not a list of strings', () => {
    for (const value of ['**/.env', [1], ['**/.env', 2], [null], null, true, 0, { pattern: '**/.env' }]) {
      assert.deepEqual(parse({ includeDotFiles: value }).includeDotFiles, DEFAULT_SETTINGS.includeDotFiles, JSON.stringify(value));
    }
  });

  it('reads includeDotFiles apart from exclude', () => {
    const settings = parse({ exclude: ['**/*.log'], includeDotFiles: ['**/.env'] });
    assert.deepEqual(settings.exclude, ['**/*.log']);
    assert.deepEqual(settings.includeDotFiles, ['**/.env']);
  });
});

describe('parseSettings: storage.archive', () => {
  it('defaults to monthly', () => {
    assert.equal(DEFAULT_SETTINGS.storageArchive, 'monthly');
  });

  it('reads monthly when storage.archive is not set', () => {
    assert.equal(parse({}).storageArchive, 'monthly');
  });

  it('keeps monthly', () => {
    assert.equal(parse({ 'storage.archive': 'monthly' }).storageArchive, 'monthly');
  });

  it('keeps off', () => {
    assert.equal(parse({ 'storage.archive': 'off' }).storageArchive, 'off');
  });

  it('falls back to monthly for an unknown value', () => {
    for (const value of ['Off', 'OFF', ' off', 'daily', 'none', '']) {
      assert.equal(parse({ 'storage.archive': value }).storageArchive, 'monthly', JSON.stringify(value));
    }
  });

  it('falls back to monthly for a value that is not a string', () => {
    for (const value of [0, false, true, null, ['off'], { off: true }]) {
      assert.equal(parse({ 'storage.archive': value }).storageArchive, 'monthly', JSON.stringify(value));
    }
  });
});

describe('parseSettings: mergeWindow', () => {
  it('defaults to 5 seconds', () => {
    assert.equal(DEFAULT_SETTINGS.mergeWindow, 5);
  });

  it('reads 5 when mergeWindow is not set', () => {
    assert.equal(parse({}).mergeWindow, 5);
  });

  it('keeps 0, which keeps every change', () => {
    assert.equal(parse({ mergeWindow: 0 }).mergeWindow, 0);
  });

  it("keeps a user's own whole number of seconds", () => {
    for (const value of [1, 5, 60, 3600]) {
      assert.equal(parse({ mergeWindow: value }).mergeWindow, value);
    }
  });

  it('falls back to 5 for a negative, fractional or non-finite number', () => {
    for (const value of [-1, 0.5, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(parse({ mergeWindow: value }).mergeWindow, 5, String(value));
    }
  });

  it('falls back to 5 for a value that is not a number', () => {
    for (const value of ['5', true, null, [5], { seconds: 5 }]) {
      assert.equal(parse({ mergeWindow: value }).mergeWindow, 5, JSON.stringify(value));
    }
  });
});

describe('parseSettings: exclude and maxVersionsPerFile defaults', () => {
  it('reads exclude as [] when it is not set, since the built-in list applies on its own', () => {
    assert.deepEqual(parse({}).exclude, []);
  });

  it('keeps a list of ! entries as written, in order', () => {
    assert.deepEqual(parse({ exclude: ['!**/build/**', '**/*.tmp', '!'] }).exclude, ['!**/build/**', '**/*.tmp', '!']);
  });

  it('reads maxVersionsPerFile as 100 when it is not set', () => {
    assert.equal(parse({}).maxVersionsPerFile, 100);
  });

  it('keeps maxVersionsPerFile 0, which means no limit', () => {
    assert.equal(parse({ maxVersionsPerFile: 0 }).maxVersionsPerFile, 0);
  });

  it('falls back to 100 for a negative, fractional or non-numeric maxVersionsPerFile', () => {
    for (const value of [-1, 2.5, Number.NaN, '50', null]) {
      assert.equal(parse({ maxVersionsPerFile: value }).maxVersionsPerFile, 100, String(value));
    }
  });
});

describe('parseSettings: storage.maxSizeMB', () => {
  it('reads the field storageMaxSizeMB from the key storage.maxSizeMB', () => {
    assert.equal(SETTING_KEYS.storageMaxSizeMB, 'storage.maxSizeMB');
    assert.equal(settingKey('storageMaxSizeMB'), 'historyKeeper.storage.maxSizeMB');
  });

  it('defaults to 100', () => {
    assert.equal(DEFAULT_SETTINGS.storageMaxSizeMB, 100);
  });

  it('reads 100 when storage.maxSizeMB is not set', () => {
    assert.equal(parse({}).storageMaxSizeMB, 100);
  });

  it('keeps 0, which means no limit', () => {
    assert.equal(parse({ 'storage.maxSizeMB': 0 }).storageMaxSizeMB, 0);
  });

  it('keeps a fraction of a megabyte, 0.05', () => {
    assert.equal(parse({ 'storage.maxSizeMB': 0.05 }).storageMaxSizeMB, 0.05);
  });

  it("keeps a user's own number of megabytes, whole or not", () => {
    for (const value of [1, 1.5, 250, 10_000]) {
      assert.equal(parse({ 'storage.maxSizeMB': value }).storageMaxSizeMB, value);
    }
  });

  it('falls back to 100 for a negative number', () => {
    for (const value of [-1, -0.05]) {
      assert.equal(parse({ 'storage.maxSizeMB': value }).storageMaxSizeMB, 100, String(value));
    }
  });

  it('falls back to 100 for NaN and for an infinite number', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(parse({ 'storage.maxSizeMB': value }).storageMaxSizeMB, 100, String(value));
    }
  });

  it('falls back to 100 for a value that is not a number', () => {
    for (const value of ['100', '0', true, null, [100], { mb: 100 }]) {
      assert.equal(parse({ 'storage.maxSizeMB': value }).storageMaxSizeMB, 100, JSON.stringify(value));
    }
  });

  it('reads storage.maxSizeMB apart from maxFileSizeMB', () => {
    const settings = parse({ 'storage.maxSizeMB': 7, maxFileSizeMB: 3 });
    assert.equal(settings.storageMaxSizeMB, 7);
    assert.equal(settings.maxFileSizeMB, 3);
  });
});

describe('parseSettings: storage.trimOrder', () => {
  it('reads the field storageTrimOrder from the key storage.trimOrder', () => {
    assert.equal(SETTING_KEYS.storageTrimOrder, 'storage.trimOrder');
    assert.equal(settingKey('storageTrimOrder'), 'historyKeeper.storage.trimOrder');
  });

  it('defaults to oldestVersions', () => {
    assert.equal(DEFAULT_SETTINGS.storageTrimOrder, 'oldestVersions');
  });

  it('reads oldestVersions when storage.trimOrder is not set', () => {
    assert.equal(parse({}).storageTrimOrder, 'oldestVersions');
  });

  for (const order of ['oldestVersions', 'newestVersions', 'oldestFiles'] as const) {
    it(`keeps ${order}`, () => {
      assert.equal(parse({ 'storage.trimOrder': order }).storageTrimOrder, order);
    });
  }

  it('falls back to oldestVersions for an unknown value', () => {
    for (const value of ['OldestFiles', 'newest', ' oldestFiles', 'oldestFiles ', 'largestFiles', '']) {
      assert.equal(parse({ 'storage.trimOrder': value }).storageTrimOrder, 'oldestVersions', JSON.stringify(value));
    }
  });

  it('falls back to oldestVersions for a value that is not a string', () => {
    for (const value of [0, 1, true, null, ['oldestFiles'], { order: 'oldestFiles' }]) {
      assert.equal(parse({ 'storage.trimOrder': value }).storageTrimOrder, 'oldestVersions', JSON.stringify(value));
    }
  });
});

describe('parseSettings: metrics.enabled', () => {
  it('reads the field metricsEnabled from the key metrics.enabled', () => {
    assert.equal(SETTING_KEYS.metricsEnabled, 'metrics.enabled');
    assert.equal(settingKey('metricsEnabled'), 'historyKeeper.metrics.enabled');
  });

  it('defaults to false', () => {
    assert.equal(DEFAULT_SETTINGS.metricsEnabled, false);
  });

  it('reads false when metrics.enabled is not set', () => {
    assert.equal(parse({}).metricsEnabled, false);
  });

  it('keeps true', () => {
    assert.equal(parse({ 'metrics.enabled': true }).metricsEnabled, true);
  });

  it('keeps false', () => {
    assert.equal(parse({ 'metrics.enabled': false }).metricsEnabled, false);
  });

  it('falls back to false for a value that is not a boolean', () => {
    for (const value of ['true', 'on', 1, 0, null, [true], { enabled: true }]) {
      assert.equal(parse({ 'metrics.enabled': value }).metricsEnabled, false, JSON.stringify(value));
    }
  });
});
