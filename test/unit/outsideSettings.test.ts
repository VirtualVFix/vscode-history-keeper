// historyKeeper.watchOutsideFiles: a boolean, on by default, declared in package.json and read by parseSettings.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSettings, SETTING_KEYS, settingKey } from '../../src/core/settings';
import { DEFAULT_SETTINGS } from '../../src/model';

interface Property {
  readonly type?: unknown;
  readonly default?: unknown;
  readonly markdownDescription?: unknown;
}

/** The repository root, from `out/test/unit`. */
const REPO_ROOT = join(__dirname, '../../..');
const properties = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, Property | undefined> } };
}).contributes.configuration.properties;

/** The text the setting shows in the Settings editor. */
const DESCRIPTION =
  'Watch files outside the workspace folders that are open or got a version in this window, and keep their changes made outside VS Code. ' +
  'Follows `captureExternalChanges`, `exclude` and `excludeDotFiles`.';

function parse(values: Record<string, unknown>) {
  return parseSettings((key) => values[key]);
}

describe('settings: watchOutsideFiles', () => {
  it('is on by default', () => {
    assert.equal(DEFAULT_SETTINGS.watchOutsideFiles, true);
  });

  it('is read from historyKeeper.watchOutsideFiles', () => {
    assert.equal(SETTING_KEYS.watchOutsideFiles, 'watchOutsideFiles');
    assert.equal(settingKey('watchOutsideFiles'), 'historyKeeper.watchOutsideFiles');
  });

  it('gives true when the setting is not set', () => {
    assert.equal(parse({}).watchOutsideFiles, true);
  });

  it('keeps false when the user turns it off', () => {
    assert.equal(parse({ watchOutsideFiles: false }).watchOutsideFiles, false);
  });

  it('keeps true when the user sets it', () => {
    assert.equal(parse({ watchOutsideFiles: true }).watchOutsideFiles, true);
  });

  it('falls back to true for a value that is not a boolean', () => {
    for (const value of ['false', 0, 1, null, [], {}]) {
      assert.equal(parse({ watchOutsideFiles: value }).watchOutsideFiles, true, JSON.stringify(value));
    }
  });

  it('does not change the other settings when it is turned off', () => {
    assert.deepEqual({ ...parse({ watchOutsideFiles: false }), watchOutsideFiles: true }, DEFAULT_SETTINGS);
  });

  it('is declared in package.json as a boolean, default true, with its description', () => {
    const property = properties['historyKeeper.watchOutsideFiles'];
    assert.ok(property, 'package.json declares no historyKeeper.watchOutsideFiles');
    assert.equal(property.type, 'boolean');
    assert.equal(property.default, true);
    assert.equal(property.markdownDescription, DESCRIPTION);
  });
});
