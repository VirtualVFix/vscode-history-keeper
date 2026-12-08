// What makes the History view refresh: a change the store reports (its own saves, an agent writing into a storage
// root, a moved history), a file deleted or brought back in or outside VS Code, and the Refresh command for writes
// nothing reported, which first sweeps quiet agent checkpoints into their month's archive.
import * as assert from 'node:assert/strict';
import { existsSync, renameSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { commands, Uri, workspace, WorkspaceEdit, type QuickPickItem } from 'vscode';
import { COMMANDS, TREE_ITEM_CONTEXT } from '../../../src/constants';
import { META_SUFFIX, PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { archivedAt, entryNamesIn } from '../storage/archiveHelpers';
import { allGone, archivedPathOf, dateFiles, writeAgentCheckpoint } from '../storage/intakeHelpers';
import {
  folderRoot,
  recordChanges,
  sidecarPath,
  tempDir,
  timestampOf,
  track,
  unique,
  untilWatched,
  useFolderMode,
  waitForChange,
  wholeSecond,
  writeLikeAgent,
  writeSource,
} from '../storage/helpers';
import {
  cleanupTree,
  fileRows,
  freshSource,
  freshSourceSeen,
  rowIds,
  runFilter,
  saveAt,
  saveVersions,
  setUpTree,
  showFile,
  untilQuiet,
  versionPaths,
  versionRows,
  waitForRows,
  type TreeEnv,
} from './helpers';

describe('tree: refresh', function () {
  // Up to 5 s for the watcher to start, then up to 10 s for the row.
  this.timeout(30000);
  let env: TreeEnv;
  const mainTs = (): string => join(env.alpha.root, 'src', 'main.ts');

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  describe('without Refresh', () => {
    it("shows an agent's checkpoint written into a folder mode storage root while src/main.ts is shown", async () => {
      const { tree } = env;
      const folder = tempDir('tree-agent');
      await useFolderMode(env.store, folder);
      // The first version makes the storage root, so its watcher has something to watch.
      await saveAt(env, mainTs(), wholeSecond(60));
      await showFile(tree, mainTs());
      const root = folderRoot(folder, env.alpha);
      await untilWatched(env.store, root);

      const timestamp = timestampOf(wholeSecond());
      const versionPath = join(root, 'src', `main_${timestamp}.ts`);
      writeLikeAgent(versionPath, `agent ${unique()}\n`);
      writeLikeAgent(sidecarPath(versionPath), JSON.stringify({ kind: 'checkpoint', note: 'agent wrote this', source: 'agent' }));

      // Once both files are quiet for 2 s the sweep moves the checkpoint into the month's archive: the row may show it
      // at its plain path or at its path in the archive.
      await waitForRows(
        tree,
        (rows) =>
          versionRows(rows).some(
            (row) =>
              [versionPath, archivedPathOf(root, versionPath)].includes(row.node.version.versionPath) &&
              row.node.version.timestamp === timestamp &&
              row.node.version.kind === 'checkpoint' &&
              row.node.version.note === 'agent wrote this' &&
              row.item.contextValue === TREE_ITEM_CONTEXT.versionAgent,
          ),
        `the agent's checkpoint ${versionPath} with its sidecar`,
        10000,
      );
    });

    it('shows a version saved through the store for the file Current File shows', async () => {
      const { tree } = env;
      const source = freshSource(env.alpha.root, 'current-save');
      const [first] = await saveVersions(env, source, 1, 120);
      await showFile(tree, source);
      const second = await saveAt(env, source, wholeSecond(60));

      assert.ok(first);
      await waitForRows(
        tree,
        (rows) => JSON.stringify(versionPaths(rows)) === JSON.stringify([second.versionPath, first.versionPath]),
        'the new version above the first one',
      );
    });

    it('shows a new file saved through the store under All', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);
      await tree.rows();
      const source = freshSource(env.beta.root, 'all-save');
      await saveAt(env, source, wholeSecond(60));

      await waitForRows(tree, (rows) => fileRows(rows).some((row) => row.node.sourcePath === source), 'the new file row under All');
    });

    it('does not duplicate rows when the store reports one save twice', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);
      const changes = recordChanges(env.store);
      const source = freshSource(env.alpha.root, 'double');
      const version = await saveAt(env, source, wholeSecond(60));
      await waitForChange(changes, source);
      // The store reports its own write at once and again when its watcher sees it.
      await untilQuiet(changes);

      const rows = await tree.rows();
      const ids = rowIds(rows);
      assert.equal(new Set(ids).size, ids.length, `duplicate row ids: ${ids.filter((id, index) => ids.indexOf(id) !== index).join(', ')}`);
      assert.equal(fileRows(rows).filter((row) => row.node.sourcePath === source).length, 1);
      assert.equal(versionPaths(rows).filter((path) => path === version.versionPath).length, 1);
    });

    it('marks a file deleted in VS Code as deleted under All', async () => {
      const { tree } = env;
      const source = await freshSourceSeen(env.alpha.root, 'deleted');
      await saveAt(env, source, wholeSecond(60));
      await runFilter(tree, COMMANDS.filterAll);
      await waitForRows(tree, (rows) => fileRows(rows).some((row) => row.node.sourcePath === source && !row.node.deleted), 'the file row');

      const edit = new WorkspaceEdit();
      edit.deleteFile(Uri.file(source));
      assert.ok(await workspace.applyEdit(edit), 'the delete failed');

      await waitForRows(tree, (rows) => fileRows(rows).some((row) => row.node.sourcePath === source && row.node.deleted), 'the file row marked deleted');
    });

    it('marks a file deleted with node fs, outside VS Code, as deleted under All', async () => {
      const { tree } = env;
      const source = await freshSourceSeen(env.alpha.root, 'deleted-fs');
      await saveAt(env, source, wholeSecond(60));
      await runFilter(tree, COMMANDS.filterAll);
      await waitForRows(tree, (rows) => fileRows(rows).some((row) => row.node.sourcePath === source && !row.node.deleted), 'the file row');

      unlinkSync(source);

      await waitForRows(
        tree,
        (rows) => fileRows(rows).some((row) => row.node.sourcePath === source && row.node.deleted),
        'the file row marked deleted after node fs removed the file',
        10000,
      );
    });

    it('drops src/old.ts from Deleted Files when Restore Deleted File brings it back from its row', async () => {
      const { tree } = env;
      const oldTs = join(env.alpha.root, 'src', 'old.ts');
      assert.ok(!existsSync(oldTs), 'setup: src/old.ts exists, the fixture has it deleted');
      await runFilter(tree, COMMANDS.filterDeletedFiles);
      const row = fileRows(await tree.rows()).find((candidate) => candidate.node.sourcePath === oldTs);
      assert.ok(row, 'setup: src/old.ts is not under Deleted Files');
      track(oldTs);
      const ui = env.hooks.ui;
      const realPick = ui.pick;
      // Restore Deleted File asks which version to bring back: take the first one offered.
      ui.pick = <T extends QuickPickItem>(items: readonly T[]): Thenable<T | undefined> => Promise.resolve(items[0]);
      try {
        await commands.executeCommand(COMMANDS.restoreDeleted, row.node);
      } finally {
        ui.pick = realPick;
      }
      assert.ok(existsSync(oldTs), 'setup: Restore Deleted File did not write src/old.ts');

      await waitForRows(
        tree,
        (rows) => !fileRows(rows).some((candidate) => candidate.node.sourcePath === oldTs),
        'src/old.ts to leave Deleted Files after it was restored',
        10000,
      );
    });

    it('moves the rows under All to the new name when a renamed file has its history moved', async () => {
      const { tree } = env;
      const oldPath = freshSource(env.alpha.root, 'rename-from');
      await saveAt(env, oldPath, wholeSecond(60));
      await runFilter(tree, COMMANDS.filterAll);
      await waitForRows(tree, (rows) => fileRows(rows).some((row) => row.node.sourcePath === oldPath), 'the file row under its old name');
      const newPath = track(join(env.alpha.root, 'src', `hk-tree-rename-to-${unique()}.ts`));

      renameSync(oldPath, newPath);
      await env.store.moveHistory(oldPath, newPath);

      await waitForRows(
        tree,
        (rows) => {
          const sources = fileRows(rows).map((row) => row.node.sourcePath);
          return sources.includes(newPath) && !sources.includes(oldPath);
        },
        'the file row under the new name and none under the old one',
      );
    });
  });

  describe('Refresh command', () => {
    it('shows a version of src/main.ts written into alpha/.history with node fs', async () => {
      const { tree } = env;
      await showFile(tree, mainTs());
      const versionPath = join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', `main_${timestampOf(wholeSecond())}.ts`);
      writeSource(versionPath, `written by fs ${unique()}\n`);

      await commands.executeCommand(COMMANDS.refresh);

      assert.ok(versionPaths(await tree.rows()).includes(versionPath), `${versionPath} is not listed after Refresh`);
    });

    it('shows under All a file whose only version was written into alpha/.history with node fs', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);
      const name = `hk-tree-ghost-${unique()}`;
      const source = join(env.alpha.root, 'src', `${name}.ts`);
      writeSource(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', `${name}_${timestampOf(wholeSecond())}.ts`), 'ghost\n');

      await commands.executeCommand(COMMANDS.refresh);

      const file = fileRows(await tree.rows()).find((row) => row.node.sourcePath === source);
      assert.ok(file, `${source} is not listed after Refresh`);
      assert.equal(file.node.deleted, true);
    });

    it("moves a quiet agent checkpoint no watcher reported into its month's archive before it refreshes, and shows it from there", async () => {
      const { tree } = env;
      const source = freshSource(env.alpha.root, 'refresh-sweep');
      const historyRoot = join(env.alpha.root, PROJECT_HISTORY_FOLDER);
      // The store writes to another folder while the agent writes, so no watcher of alpha/.history sees the files and
      // nothing but Refresh can sweep them.
      const before = { ...env.store.target };
      await env.store.applyStorageSettings(false, { mode: 'folder', folder: tempDir('refresh-sweep') });
      const versionPath = join(historyRoot, 'src', `${basename(source, '.ts')}_${timestampOf(wholeSecond(30))}.ts`);
      const written = writeAgentCheckpoint(versionPath, `agent ${unique()}\n`, 'Before the refresh');
      written.forEach((path) => track(path));
      // Quiet for longer than 2 s already.
      dateFiles(written, -10);
      await env.store.applyStorageSettings(false, before);
      await showFile(tree, source);
      assert.ok(existsSync(versionPath), 'setup: the checkpoint left its plain file before Refresh');

      await commands.executeCommand(COMMANDS.refresh);

      assert.ok(allGone(written), `the plain checkpoint is still there after Refresh: ${written.filter((path) => existsSync(path)).join(', ')}`);
      const archived = archivedPathOf(historyRoot, versionPath);
      const archive = archivedAt(archived);
      assert.ok(archive, `no month's archive at ${archived}`);
      assert.deepEqual(
        (await entryNamesIn(archive.archivePath)).filter((name) => name.startsWith(archive.entryName)),
        [archive.entryName, `${archive.entryName}${META_SUFFIX}`],
      );
      // No second refresh: the rows Refresh left behind show the version at its path in the archive.
      const rows = versionRows(await tree.rows());
      assert.deepEqual(
        rows.map((row) => ({ versionPath: row.node.version.versionPath, kind: row.node.version.kind, source: row.node.version.source })),
        [{ versionPath: archived, kind: 'checkpoint', source: 'agent' }],
      );
    });
  });
});
