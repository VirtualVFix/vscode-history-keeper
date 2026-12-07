// Renames in VS Code move a file's history to the new path, unless `trackRenames` is off.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { ConfigurationTarget, Uri, workspace, WorkspaceEdit } from 'vscode';
import { CONFIG_SECTION } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import { Cleanup, closeAllEditors, hooksFixture, versionsOf, waitFor, type HooksFixture } from './helpers';
import { hooksFile, settle } from './scenario';

describe('renames', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
  });

  /** A file with two versions, and a free path to rename it to. Both are cleaned up. */
  async function renamePair(store: HistoryStore, prefix: string): Promise<{ oldPath: string; newPath: string }> {
    // Changes on disk stay out of the counts.
    await cleanup.setting('captureExternalChanges', 'off');
    const oldPath = hooksFile('alpha', `${prefix}-old`, '.txt');
    const newPath = hooksFile('alpha', `${prefix}-new`, '.txt');
    cleanup.writeFile(store, oldPath, 'first\n');
    cleanup.forget(store, newPath);
    assert.ok((await store.saveVersion(oldPath, { kind: 'save', time: Date.now() - 5000 })).saved, 'setup: first version');
    fs.writeFileSync(oldPath, 'second\n');
    assert.ok((await store.saveVersion(oldPath, { kind: 'save' })).saved, 'setup: second version');
    return { oldPath, newPath };
  }

  async function rename(oldPath: string, newPath: string): Promise<void> {
    const edit = new WorkspaceEdit();
    edit.renameFile(Uri.file(oldPath), Uri.file(newPath));
    assert.ok(await workspace.applyEdit(edit), 'rename failed');
  }

  it('moves the history of a file renamed in VS Code to the new path', async () => {
    const { store, hooks } = fixture;
    // History in archives doesn't move in this version: this test moves plain versions.
    await cleanup.setting('storage.archive', 'off', ConfigurationTarget.Global);
    await waitFor(() => workspace.getConfiguration(CONFIG_SECTION).get('storage.archive') === 'off', 'storage.archive off to reach this window', 5000);
    const { oldPath, newPath } = await renamePair(store, 'rename');
    const count = (await versionsOf(store, oldPath)).length;

    await rename(oldPath, newPath);
    await hooks.idle();

    await waitFor(async () => (await versionsOf(store, newPath)).length === count, `${count} versions at the new path`, 5000);
    assert.equal((await versionsOf(store, oldPath)).length, 0, 'versions left at the old path');
  });

  it('leaves the history at the old path when trackRenames is off', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('trackRenames', false);
    const { oldPath, newPath } = await renamePair(store, 'rename-off');
    const count = (await versionsOf(store, oldPath)).length;

    await rename(oldPath, newPath);
    await settle(hooks, 500);

    assert.equal((await versionsOf(store, oldPath)).length, count, 'versions left the old path');
    assert.equal((await versionsOf(store, newPath)).length, 0, 'versions reached the new path');
  });
});
