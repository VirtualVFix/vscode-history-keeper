// End to end with one folder open (alpha, as a plain folder): a save keeps a classic version in alpha/.history, the
// History view shows it under Current File, a click compares it with the file, and its row restores it.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { commands, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { stubConfirm } from '../commands/helpers';
import { Cleanup, closeAllEditors, editAndSave, sleep } from '../hooks/helpers';
import { showFile, versionRows, waitForRows, type VersionRow } from '../tree/helpers';
import { clickRow, expectDiffWithCurrent, localTimestamp, setUserSetting, versionFilesIn, windowEnv, type WindowEnv } from '../e2e/steps';

describe('e2e with one folder', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let env: WindowEnv;
  let root: string;

  beforeEach(async () => {
    env = await windowEnv();
    const folders = workspace.workspaceFolders ?? [];
    assert.equal(folders.length, 1, 'the single window should have one folder');
    const [folder] = folders;
    assert.ok(folder);
    root = folder.uri.fsPath;
    await closeAllEditors();
    // Saves are what these tests make; files written with Node must not turn into disk versions.
    await setUserSetting(cleanup, 'captureExternalChanges', 'off');
    await setUserSetting(cleanup, 'enabled', 'always');
    await commands.executeCommand(COMMANDS.filterCurrentFile);
    await env.tree.idle();
  });

  afterEach(async () => {
    try {
      await env.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /** A new file in alpha/src, removed with its history after the test. */
  function freshFile(prefix: string, content: string): string {
    const path = join(root, 'src', `hk-e2e-single-${prefix}-${Math.random().toString(16).slice(2, 10)}.ts`);
    cleanup.writeFile(env.store, path, content);
    return path;
  }

  /** A fresh file saved twice in the editor, a second apart, with its three rows under Current File, newest first. */
  async function savedTwice(prefix: string): Promise<{ source: string; rows: VersionRow[] }> {
    const source = freshFile(prefix, 'on disk\n');
    await editAndSave(env.hooks, source, 'first save\n');
    // A second later, so the second save gets its own timestamp.
    await sleep(1100);
    await editAndSave(env.hooks, source, 'second save\n');
    await showFile(env.tree, source);
    const rows = versionRows(await waitForRows(env.tree, (candidate) => versionRows(candidate).length === 3, 'three version rows under Current File'));
    return { source, rows };
  }

  it('keeps a save as alpha/.history/src/<name>_<yyyyMMddHHmmss>.ts holding the saved text', async () => {
    const source = freshFile('save', 'on disk\n');
    const before = localTimestamp(Math.floor(Date.now() / 1000) * 1000);

    await editAndSave(env.hooks, source, 'saved with one folder\n');

    const after = localTimestamp(Date.now());
    const saved = versionFilesIn(join(root, PROJECT_HISTORY_FOLDER, 'src'), source).find(
      (file) => readFileSync(file.path, 'utf8') === 'saved with one folder\n',
    );
    assert.ok(saved, 'no version file with the saved text in alpha/.history/src');
    assert.equal(basename(saved.path), `${basename(source, '.ts')}_${saved.timestamp}.ts`);
    assert.ok(before <= saved.timestamp && saved.timestamp <= after, `timestamp ${saved.timestamp} is not the local time of the save`);
  });

  it('shows the saves and the original of the active file under Current File, newest first', async () => {
    const { rows } = await savedTwice('rows');

    assert.deepEqual(
      rows.map((row) => readFileSync(row.node.version.versionPath, 'utf8')),
      ['second save\n', 'first save\n', 'on disk\n'],
    );
  });

  it('compares a clicked row with the current file, the version on the left and the file on the right', async () => {
    const { source, rows } = await savedTwice('compare');
    const [, older] = rows;
    assert.ok(older);

    await clickRow(older);

    await expectDiffWithCurrent(older.node.version.versionPath, source);
  });

  /** Restores the version holding `text` from its row menu, answering Restore to the question. */
  async function restoreFromRow(rows: readonly VersionRow[], text: string): Promise<void> {
    const row = rows.find((candidate) => readFileSync(candidate.node.version.versionPath, 'utf8') === text);
    assert.ok(row, `setup: no row of a version holding ${JSON.stringify(text)}`);
    stubConfirm(cleanup, env.hooks, true);
    await commands.executeCommand(COMMANDS.restore, row.node);
    await env.hooks.idle();
  }

  it('restores a version from its row menu onto the disk', async () => {
    const { source, rows } = await savedTwice('restore');

    await restoreFromRow(rows, 'first save\n');

    assert.equal(readFileSync(source, 'utf8'), 'first save\n');
  });

  it('keeps the text from before a restore as a beforeRestore version', async () => {
    const { source, rows } = await savedTwice('restore-safety');

    await restoreFromRow(rows, 'first save\n');

    const safety = (await env.store.listVersions(source)).filter((version) => version.kind === 'beforeRestore');
    assert.equal(safety.length, 1, 'expected one beforeRestore version');
    assert.equal(readFileSync(safety[0]?.versionPath ?? '', 'utf8'), 'second save\n');
  });
});
