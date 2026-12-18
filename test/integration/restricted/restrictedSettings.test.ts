// HK-79: in Restricted Mode, the four limits that decide what history a trim deletes come from the user only. A cloned
// repo's .vscode/settings.json must not loosen or tighten them before the user trusts the folder, so package.json lists
// them under capabilities.untrustedWorkspaces.restrictedConfigurations and VS Code ignores their workspace values.
// The window is the restricted one: alpha opened as a plain folder, untrusted, History Keeper installed from its .vsix.
// The workspace values are written straight to alpha/.vscode/settings.json, and a setting that is not restricted
// (mergeWindow) in the same file shows VS Code has read it.
import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigurationTarget, workspace } from 'vscode';
import { CONFIG_SECTION } from '../../../src/constants';
import type { Settings } from '../../../src/model';
import { readSettings } from '../../../src/shared/settings';

/** How long VS Code may take to apply a settings file written on disk. */
const SETTINGS_TIMEOUT_MS = 15000;

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Polls `condition` every 100 ms until it holds, failing after `timeoutMs`. */
async function waitUntil(condition: () => boolean, what: string, timeoutMs: number): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
    if (condition()) {
      return;
    }
    await pause(100);
  }
  assert.ok(condition(), `timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** One restricted setting: its key under `historyKeeper.`, its field in Settings, and a user and a workspace value that differ. */
interface Conflict {
  readonly key: string;
  readonly field: keyof Settings;
  readonly user: unknown;
  readonly workspace: unknown;
}

// The workspace values switch every limit off, the way a hostile repo would keep history growing; the user values are
// lenient too, so neither side trims anything the other tests in this window keep.
const CONFLICTS: readonly Conflict[] = [
  { key: 'daysLimit', field: 'daysLimit', user: 3650, workspace: 0 },
  { key: 'maxVersionsPerFile', field: 'maxVersionsPerFile', user: 500, workspace: 0 },
  { key: 'storage.maxSizeMB', field: 'storageMaxSizeMB', user: 50, workspace: 0 },
  { key: 'storage.trimOrder', field: 'storageTrimOrder', user: 'oldestFiles', workspace: 'newestVersions' },
];

/** The control: not restricted, so its workspace value applies even in Restricted Mode. The test user settings give 0. */
const CONTROL = { key: 'mergeWindow', workspace: 7 } as const;

describe('HK-79: the limit settings in Restricted Mode', function () {
  this.timeout(60000);

  /** What the suite must put back. */
  let restore: { settingsFile: string; vscodeDir: string; dirExisted: boolean; original: Buffer | undefined; globals: Map<string, unknown> } | undefined;

  before(async () => {
    assert.equal(workspace.isTrusted, false, 'setup: the window trusts its workspace, so this is not Restricted Mode');
    const [folder] = workspace.workspaceFolders ?? [];
    assert.ok(folder, 'setup: the restricted window has no folder open');
    const vscodeDir = join(folder.uri.fsPath, '.vscode');
    const settingsFile = join(vscodeDir, 'settings.json');
    const config = workspace.getConfiguration(CONFIG_SECTION);
    const globals = new Map(CONFLICTS.map((conflict) => [conflict.key, config.inspect(conflict.key)?.globalValue]));
    restore = { settingsFile, vscodeDir, dirExisted: existsSync(vscodeDir), original: existsSync(settingsFile) ? readFileSync(settingsFile) : undefined, globals };

    for (const conflict of CONFLICTS) {
      await config.update(conflict.key, conflict.user, ConfigurationTarget.Global);
    }
    await waitUntil(
      () => CONFLICTS.every((conflict) => workspace.getConfiguration(CONFIG_SECTION).inspect(conflict.key)?.globalValue === conflict.user),
      'the user values of the four limits',
      SETTINGS_TIMEOUT_MS,
    );

    const values: Record<string, unknown> = { [`${CONFIG_SECTION}.${CONTROL.key}`]: CONTROL.workspace };
    for (const conflict of CONFLICTS) {
      values[`${CONFIG_SECTION}.${conflict.key}`] = conflict.workspace;
    }
    mkdirSync(vscodeDir, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify(values, null, 2));
    await waitUntil(
      () => workspace.getConfiguration(CONFIG_SECTION).get(CONTROL.key) === CONTROL.workspace,
      `VS Code to apply the workspace value ${CONTROL.workspace} of ${CONFIG_SECTION}.${CONTROL.key} from ${settingsFile}`,
      SETTINGS_TIMEOUT_MS,
    );
  });

  after(async () => {
    const state = restore;
    restore = undefined;
    if (state === undefined) {
      return;
    }
    if (state.original !== undefined) {
      writeFileSync(state.settingsFile, state.original);
    } else if (!state.dirExisted) {
      rmSync(state.vscodeDir, { recursive: true, force: true });
    } else {
      rmSync(state.settingsFile, { force: true });
    }
    const config = workspace.getConfiguration(CONFIG_SECTION);
    for (const conflict of CONFLICTS) {
      await config.update(conflict.key, state.globals.get(conflict.key), ConfigurationTarget.Global);
    }
    await waitUntil(
      () => workspace.getConfiguration(CONFIG_SECTION).get(CONTROL.key) !== CONTROL.workspace,
      `VS Code to drop the workspace value of ${CONFIG_SECTION}.${CONTROL.key}`,
      SETTINGS_TIMEOUT_MS,
    );
  });

  it('HK-79 setup: the workspace settings file is on disk with a value for each of the four limits', () => {
    const file = restore?.settingsFile ?? '';
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    for (const conflict of CONFLICTS) {
      assert.deepEqual(written[`${CONFIG_SECTION}.${conflict.key}`], conflict.workspace, conflict.key);
    }
  });

  it('HK-79 control: a workspace value of historyKeeper.mergeWindow, which is not restricted, still applies in Restricted Mode', () => {
    assert.equal(readSettings().mergeWindow, CONTROL.workspace);
  });

  for (const conflict of CONFLICTS) {
    it(`HK-79: readSettings() gives the user value of historyKeeper.${conflict.key}, not the workspace value, in Restricted Mode`, () => {
      assert.deepEqual(
        readSettings()[conflict.field],
        conflict.user,
        `historyKeeper.${conflict.key}: the workspace value ${JSON.stringify(conflict.workspace)} applies in an untrusted window. ` +
          'package.json must list it under capabilities.untrustedWorkspaces.restrictedConfigurations.',
      );
    });
  }
});
