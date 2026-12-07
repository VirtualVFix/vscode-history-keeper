// Watched outside files in a window without folders, where every file is outside: a file open in a tab, or saved and
// then closed, gets a `disk` version when another program changes it. `mergeWindow` is 0, so no version is held back.
import * as assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Uri, window, workspace } from 'vscode';
import { EXPECTED_WRITE_MS } from '../../../src/core/rules/expectedWrites';
import { Cleanup, closeAllEditors, editAndSave, hooksFixture, sleep, versionsOf, type HooksFixture } from '../hooks/helpers';
import { freshFolder, replaceAtomically, untilWatched, waitForDiskVersion, writeUntilSeen } from '../hooks/outsideWatch';
import { setUserSetting } from '../e2e/steps';

/** The `empty` fixture copy that `.vscode-test.mjs` makes for this window, next to the compiled tests' repository root. */
const EMPTY_FIXTURE = resolve(__dirname, '..', '..', '..', '..', '.vscode-test', 'fixtures', 'empty');

describe('outside files without folders: changes on disk', function () {
  this.timeout(40000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  let folder: string;

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async () => {
    assert.equal(workspace.workspaceFolders, undefined, 'the empty window should have no folder');
    const outside = join(EMPTY_FIXTURE, 'outside');
    assert.ok(existsSync(outside), `setup: no fixture copy at ${outside}`);
    await closeAllEditors();
    await setUserSetting(cleanup, 'mergeWindow', 0);
    await setUserSetting(cleanup, 'enabled', 'always');
    await setUserSetting(cleanup, 'captureExternalChanges', 'tracked');
    folder = freshFolder(cleanup, outside, `watch-${Math.random().toString(16).slice(2, 10)}`);
  });

  afterEach(async () => {
    try {
      await fixture.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /** A new file in this test's folder, holding `text`, removed with its history on clean-up. */
  function newFile(name: string, text = 'first\n'): string {
    const file = Uri.file(join(folder, name)).fsPath;
    cleanup.writeFile(fixture.store, file, text);
    return file;
  }

  it('keeps a disk version when a file open in a tab changes on disk', async () => {
    const file = newFile('open.txt');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));
    await untilWatched(fixture.hooks, file);

    await writeUntilSeen(fixture.hooks, file, 'changed by another program\n');

    await waitForDiskVersion(fixture.store, file, 'changed by another program\n');
  });

  it('keeps a disk version when a file saved in VS Code and then closed is replaced atomically on disk', async () => {
    const file = newFile('saved.txt');
    await editAndSave(fixture.hooks, file, 'saved in VS Code\n');
    const kinds = (await versionsOf(fixture.store, file)).map((version) => version.kind);
    assert.ok(kinds.includes('save'), `setup not reached: the save of ${file} kept no version (${kinds.join(', ')})`);
    await closeAllEditors();
    await sleep(EXPECTED_WRITE_MS + 500);
    await untilWatched(fixture.hooks, file);

    await writeUntilSeen(fixture.hooks, file, 'replaced by another program\n', replaceAtomically);

    await waitForDiskVersion(fixture.store, file, 'replaced by another program\n');
  });
});
