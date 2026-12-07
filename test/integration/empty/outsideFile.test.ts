// End to end in a window without folders: a file opened by its absolute path (from the `empty` fixture copy) keeps its
// versions in the extension's global storage under `history/_external/<absolute path>`, the History view shows them
// under Current File, and a click compares a version with the file.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { commands, workspace } from 'vscode';
import { COMMANDS, EXTENSION_ID } from '../../../src/constants';
import { DEFAULT_STORAGE_SUBFOLDER, EXTERNAL_FOLDER } from '../../../src/model';
import { Cleanup, closeAllEditors, editAndSave } from '../hooks/helpers';
import { showFile, versionRows, waitForRows } from '../tree/helpers';
import { clickRow, expectDiffWithCurrent, setUserSetting, versionFilesIn, windowEnv, type WindowEnv } from '../e2e/steps';

/** The `empty` fixture copy that `.vscode-test.mjs` makes for this window, next to the compiled tests' repository root. */
const EMPTY_FIXTURE = resolve(__dirname, '..', '..', '..', '..', '.vscode-test', 'fixtures', 'empty');

/** The folder under `_external` that mirrors the absolute folder `dir`: without the leading separator, a drive letter as a folder. */
function externalMirror(storageFolder: string, dir: string): string {
  return join(storageFolder, EXTERNAL_FOLDER, dir.replace(/^([A-Za-z]):/, '$1').replace(/^[/\\]+/, ''));
}

describe('e2e without folders', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let env: WindowEnv;
  let source: string;

  beforeEach(async () => {
    env = await windowEnv();
    assert.equal(workspace.workspaceFolders, undefined, 'the empty window should have no folder');
    const outside = join(EMPTY_FIXTURE, 'outside');
    assert.ok(existsSync(outside), `setup: no fixture copy at ${outside}`);
    await closeAllEditors();
    await setUserSetting(cleanup, 'enabled', 'always');
    await commands.executeCommand(COMMANDS.filterCurrentFile);
    await env.tree.idle();
    source = join(outside, `hk-e2e-empty-${Math.random().toString(16).slice(2, 10)}.txt`);
    cleanup.writeFile(env.store, source, 'on disk\n');
  });

  afterEach(async () => {
    try {
      await env.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  it("uses history in the extension's global storage as the storage folder when storage.folder is empty", () => {
    const folder = env.store.target.folder;
    assert.equal(basename(folder), DEFAULT_STORAGE_SUBFOLDER);
    assert.equal(basename(dirname(folder)).toLowerCase(), EXTENSION_ID.toLowerCase(), `${folder} is not in the extension's own storage folder`);
    assert.equal(basename(dirname(dirname(folder))), 'globalStorage', `${folder} is not in VS Code's global storage`);
  });

  it('keeps a save of a file opened by absolute path under <global storage>/history/_external/<absolute path>', async () => {
    // The classic layout is what `storage.archive: off` writes; the default puts new versions into a month's archive.
    await setUserSetting(cleanup, 'storage.archive', 'off');
    await editAndSave(env.hooks, source, 'saved without a folder\n');

    const versionDir = externalMirror(env.store.target.folder, dirname(source));
    const saved = versionFilesIn(versionDir, source).find((file) => readFileSync(file.path, 'utf8') === 'saved without a folder\n');
    assert.ok(saved, `no version file with the saved text in ${versionDir}`);
  });

  it('shows the versions of the active outside file under Current File', async () => {
    await editAndSave(env.hooks, source, 'saved without a folder\n');

    await showFile(env.tree, source);

    const rows = versionRows(await waitForRows(env.tree, (candidate) => versionRows(candidate).length > 0, 'version rows of the outside file'));
    assert.ok(rows.every((row) => row.node.version.sourcePath === source), 'a row of another file is shown');
    // Read through the store: the save is in the month's archive of `_external`.
    const texts: string[] = [];
    for (const row of rows) {
      texts.push(new TextDecoder().decode(await env.store.readVersion(row.node.version)));
    }
    assert.ok(texts.includes('saved without a folder\n'), `no row of the save: ${JSON.stringify(texts)}`);
  });

  it('compares a clicked row of the outside file with the current file, the version on the left and the file on the right', async () => {
    await editAndSave(env.hooks, source, 'saved without a folder\n');
    await showFile(env.tree, source);
    const [row] = versionRows(await waitForRows(env.tree, (candidate) => versionRows(candidate).length > 0, 'version rows of the outside file'));
    assert.ok(row);

    await clickRow(row);

    await expectDiffWithCurrent(row.node.version.versionPath, source);
  });
});
