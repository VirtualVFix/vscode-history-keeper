// End to end, "Restore works and can be undone. A deleted file can be restored. A renamed file keeps its history": the
// user saves in the editor, then restores from a row of the History view, undoes, deletes or renames the file in VS
// Code, and brings a deleted file back from its row under Deleted Files.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { commands, Uri, window, workspace, WorkspaceEdit, type TextDocument } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { stubConfirm, stubPick } from '../commands/helpers';
import { Cleanup, editAndSave, sleep, waitFor } from '../hooks/helpers';
import { track, unique } from '../storage/helpers';
import { fileRows, runFilter, showFile, versionRows, waitForRows, type TreeEnv, type VersionRow } from '../tree/helpers';
import { cleanupE2e, freshFile, setUpE2e } from './helpers';
import { openFile } from './steps';

describe('e2e: restoring', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let env: TreeEnv | undefined;

  afterEach(async () => {
    await cleanupE2e(env, cleanup);
    env = undefined;
  });

  /** A fresh file saved twice in the editor, a second apart, with its three rows under Current File (save, save, original). */
  async function savedTwice(e: TreeEnv, prefix: string): Promise<{ source: string; document: TextDocument; rows: VersionRow[] }> {
    const source = freshFile(e.alpha.root, prefix, '.ts', 'on disk\n');
    await editAndSave(e.hooks, source, 'first save\n');
    // A second later, so the second save gets its own timestamp.
    await sleep(1100);
    await editAndSave(e.hooks, source, 'second save\n');
    const rows = versionRows(await waitForRows(e.tree, (candidate) => versionRows(candidate).length === 3, 'three version rows under Current File'));
    return { source, document: await openFile(source), rows };
  }

  /** The text of a row's version, read through the store: a new version is in the month's archive. */
  async function rowText(e: TreeEnv, row: VersionRow): Promise<string> {
    return new TextDecoder().decode(await e.store.readVersion(row.node.version));
  }

  /** The row of the version holding `text`. */
  async function rowWithText(e: TreeEnv, rows: readonly VersionRow[], text: string): Promise<VersionRow> {
    for (const row of rows) {
      if ((await rowText(e, row)) === text) {
        return row;
      }
    }
    assert.fail(`no row of a version holding ${JSON.stringify(text)}`);
  }

  /** Restores the version holding `text` from its row menu, answering Restore to the question. */
  async function restoreFromRow(e: TreeEnv, rows: readonly VersionRow[], text: string): Promise<void> {
    const row = await rowWithText(e, rows, text);
    stubConfirm(cleanup, e.hooks, true);
    await commands.executeCommand(COMMANDS.restore, row.node);
    await e.hooks.idle();
  }

  describe('Restore Version', () => {
    it('puts the text of the version from the row into the open document and onto the disk', async () => {
      env = await setUpE2e();
      const { source, document, rows } = await savedTwice(env, 'restore');

      await restoreFromRow(env, rows, 'first save\n');

      assert.equal(document.getText(), 'first save\n');
      assert.equal(document.isDirty, false, 'the restored document is left unsaved');
      assert.equal(readFileSync(source, 'utf8'), 'first save\n');
    });

    it('keeps the text from before the restore as a beforeRestore version, shown in the History view', async () => {
      env = await setUpE2e();
      const { rows } = await savedTwice(env, 'restore-safety');

      await restoreFromRow(env, rows, 'first save\n');

      const after = await waitForRows(
        env.tree,
        (candidate) => versionRows(candidate).some((row) => row.node.version.kind === 'beforeRestore'),
        'a beforeRestore row under Current File',
      );
      const safety = versionRows(after).filter((row) => row.node.version.kind === 'beforeRestore');
      assert.equal(safety.length, 1, 'expected one beforeRestore row');
      const [kept] = safety;
      assert.ok(kept);
      assert.equal(await rowText(env, kept), 'second save\n');
    });

    it('brings the text from before the restore back with one undo', async () => {
      env = await setUpE2e();
      const { document, rows } = await savedTwice(env, 'restore-undo');
      await restoreFromRow(env, rows, 'first save\n');
      assert.equal(document.getText(), 'first save\n', 'setup: the restore did not change the document');

      await window.showTextDocument(document);
      await commands.executeCommand('undo');

      await waitFor(() => document.getText() === 'second save\n', 'one undo to bring back the text from before the restore', 4000);
    });
  });

  describe('Restore Deleted File', () => {
    it('recreates the deleted classic fixture file src/old.ts from its row under Deleted Files', async () => {
      env = await setUpE2e();
      const oldTs = join(env.alpha.root, 'src', 'old.ts');
      assert.equal(existsSync(oldTs), false, 'setup: src/old.ts exists, the fixture has it deleted');
      track(oldTs);
      await runFilter(env.tree, COMMANDS.filterDeletedFiles);
      const row = fileRows(await env.tree.rows()).find((candidate) => candidate.node.sourcePath === oldTs);
      assert.ok(row, 'setup: src/old.ts is not under Deleted Files');
      stubPick(cleanup, env.hooks, () => 0);

      await commands.executeCommand(COMMANDS.restoreDeleted, row.node);
      await env.hooks.idle();

      const fixtureVersion = join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', 'old_20261120090000.ts');
      assert.equal(readFileSync(oldTs, 'utf8'), readFileSync(fixtureVersion, 'utf8'));
    });

    it('recreates a file deleted in VS Code from its newest version, picked from its row under Deleted Files', async () => {
      env = await setUpE2e();
      const { source } = await savedTwice(env, 'deleted');
      const edit = new WorkspaceEdit();
      edit.deleteFile(Uri.file(source));
      assert.ok(await workspace.applyEdit(edit), 'setup: the delete failed');
      await runFilter(env.tree, COMMANDS.filterDeletedFiles);
      const rows = await waitForRows(env.tree, (candidate) => fileRows(candidate).some((row) => row.node.sourcePath === source), 'the deleted file under Deleted Files');
      const row = fileRows(rows).find((candidate) => candidate.node.sourcePath === source);
      assert.ok(row);
      // The versions are offered newest first.
      stubPick(cleanup, env.hooks, () => 0);

      await commands.executeCommand(COMMANDS.restoreDeleted, row.node);
      await env.hooks.idle();

      assert.equal(readFileSync(source, 'utf8'), 'second save\n');
    });
  });

  describe('renames', () => {
    it('shows every version of a file renamed in VS Code under its new name in Current File', async () => {
      // History in archives doesn't move in this version: the file keeps plain versions.
      env = await setUpE2e({ trackRenames: true, 'storage.archive': 'off' });
      const { source, rows } = await savedTwice(env, 'rename-from');
      const before = rows.map((row) => row.node.version.timestamp);
      const renamed = track(join(env.alpha.root, 'src', `hk-e2e-rename-to-${unique()}.ts`));
      const edit = new WorkspaceEdit();
      edit.renameFile(Uri.file(source), Uri.file(renamed));

      assert.ok(await workspace.applyEdit(edit), 'the rename failed');
      await env.hooks.idle();
      await showFile(env.tree, renamed);

      const after = await waitForRows(env.tree, (candidate) => versionRows(candidate).length === before.length, `${before.length} version rows of the renamed file`);
      assert.deepEqual(
        versionRows(after).map((row) => row.node.version.timestamp),
        before,
      );
      assert.ok(versionRows(after).every((row) => row.node.version.sourcePath === renamed), 'a row is not of the new name');
      assert.deepEqual(await env.store.listVersions(source), [], 'versions are left under the old name');
    });
  });
});
