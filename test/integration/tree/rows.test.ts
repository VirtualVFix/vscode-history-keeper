// What a row shows (kind icon, note, agent source) and what a click on a version row runs.
import * as assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { commands, ThemeIcon, Uri, type TreeItem } from 'vscode';
import { COMMANDS, TREE_ITEM_CONTEXT } from '../../../src/constants';
import { isFileTarget, isVersionTarget } from '../../../src/contracts';
import { KIND_ICONS } from '../../../src/core/tree/rows';
import { PROJECT_HISTORY_FOLDER, VERSION_KINDS, type Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { assertSameUri, waitForActiveEditor, waitForDiff } from '../commands/helpers';
import {
  cleanupTree,
  descriptionText,
  fileRows,
  freshSource,
  localTime,
  runFilter,
  saveAt,
  setUpTree,
  showFile,
  showVersionDocument,
  tooltipText,
  versionRows,
  type TreeEnv,
  type VersionRow,
} from './helpers';

/** The codicon id of a row's `ThemeIcon`, failing when the icon is something else. */
function themeIconId(item: TreeItem): string {
  assert.ok(item.iconPath instanceof ThemeIcon, 'the row icon is not a ThemeIcon');
  return item.iconPath.id;
}

describe('tree: rows', function () {
  this.timeout(30000);
  let env: TreeEnv;
  const mainTs = (): string => join(env.alpha.root, 'src', 'main.ts');
  const oldTs = (): string => join(env.alpha.root, 'src', 'old.ts');
  const oldVersion = (): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', 'old_20261120090000.ts');

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  /** The row of `version` under Current File, with its file shown. */
  async function rowOf(version: Version): Promise<VersionRow> {
    await showFile(env.tree, version.sourcePath);
    const row = versionRows(await env.tree.rows()).find((candidate) => candidate.node.version.versionPath === version.versionPath);
    assert.ok(row, `no row for ${version.versionPath}`);
    return row;
  }

  /** A fresh file with an agent's checkpoint noted `Before split`. */
  async function agentCheckpoint(): Promise<Version> {
    const source = freshSource(env.alpha.root, 'agent');
    return saveAt(env, source, localTime(2026, 11, 26, 11), { kind: 'checkpoint', note: 'Before split', source: 'agent' });
  }

  /** Runs the row's click command with its arguments. */
  async function click(row: VersionRow): Promise<void> {
    const command = row.item.command;
    assert.ok(command, 'the row has no click command');
    await commands.executeCommand(command.command, ...(command.arguments ?? []));
  }

  describe('look', () => {
    it("marks an agent's version with context version.agent", async () => {
      const row = await rowOf(await agentCheckpoint());

      assert.equal(row.item.contextValue, TREE_ITEM_CONTEXT.versionAgent);
    });

    it("shows a version's note in its description", async () => {
      const row = await rowOf(await agentCheckpoint());

      assert.ok(descriptionText(row.item).includes('Before split'), `description: ${descriptionText(row.item)}`);
    });

    it("names the note, the agent and the file in an agent version's tooltip", async () => {
      const version = await agentCheckpoint();
      const row = await rowOf(version);

      const tooltip = tooltipText(row.item);
      assert.ok(tooltip.includes('Before split'), `tooltip without the note: ${tooltip}`);
      assert.ok(/agent/i.test(tooltip), `tooltip without the agent: ${tooltip}`);
      assert.ok(tooltip.includes(basename(version.sourcePath)), `tooltip without the file: ${tooltip}`);
    });

    it('shows a checkpoint with the checkpoint icon', async () => {
      const row = await rowOf(await agentCheckpoint());

      assert.equal(themeIconId(row.item), KIND_ICONS.checkpoint);
    });

    it("gives the user's own save version context version and the save icon", async () => {
      const source = freshSource(env.alpha.root, 'user-save');
      const row = await rowOf(await saveAt(env, source, localTime(2026, 11, 26, 11)));

      assert.equal(row.item.contextValue, TREE_ITEM_CONTEXT.version);
      assert.equal(themeIconId(row.item), KIND_ICONS.save);
    });

    it('shows each version kind with its own icon', async () => {
      const source = freshSource(env.alpha.root, 'kinds');
      const saved = new Map<string, string>();
      for (const [index, kind] of VERSION_KINDS.entries()) {
        const version = await saveAt(env, source, localTime(2026, 11, 26, 9, index), { kind });
        saved.set(version.versionPath, KIND_ICONS[kind]);
      }
      await showFile(env.tree, source);

      const rows = versionRows(await env.tree.rows());
      assert.equal(rows.length, VERSION_KINDS.length);
      for (const row of rows) {
        assert.equal(themeIconId(row.item), saved.get(row.node.version.versionPath), `icon of the ${row.node.version.kind} version`);
      }
    });

    it('gives a version row a VersionTarget element and a file row a FileTarget element', async () => {
      await runFilter(env.tree, COMMANDS.filterAll);

      const rows = await env.tree.rows();
      const version = versionRows(rows)[0];
      const file = fileRows(rows)[0];
      assert.ok(version && file, 'no version or file rows under All');
      assert.ok(isVersionTarget(version.node), 'a version row is not a VersionTarget');
      assert.ok(isFileTarget(file.node), 'a file row is not a FileTarget');
    });
  });

  describe('click', () => {
    it('compares a version row under Current File with the current file, which is on the right', async () => {
      await showFile(env.tree, mainTs());
      const [row] = versionRows(await env.tree.rows());
      assert.ok(row, 'src/main.ts has no version rows');
      assert.equal(row.item.command?.command, COMMANDS.compareToCurrent);

      await click(row);

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(row.node.version.versionPath), 'left side');
      assertSameUri(diff.modified, Uri.file(mainTs()), 'right side');
    });

    it('compares a version row under All with the current file', async () => {
      await runFilter(env.tree, COMMANDS.filterAll);
      const row = versionRows(await env.tree.rows()).find((candidate) => candidate.node.version.sourcePath === mainTs());
      assert.ok(row, 'no version row of src/main.ts under All');

      assert.equal(row.item.command?.command, COMMANDS.compareToCurrent);
    });

    it('opens a version row under Deleted Files instead of comparing it', async () => {
      await runFilter(env.tree, COMMANDS.filterDeletedFiles);
      const row = versionRows(await env.tree.rows()).find((candidate) => candidate.node.version.sourcePath === oldTs());
      assert.ok(row, 'no version row of src/old.ts under Deleted Files');
      assert.equal(row.item.command?.command, COMMANDS.open);

      await click(row);

      await waitForActiveEditor(historyUri(oldVersion()));
    });

    it('opens a version row of a deleted file under Current File instead of comparing it', async () => {
      await showVersionDocument(env.tree, oldVersion(), oldTs());
      const row = versionRows(await env.tree.rows()).find((candidate) => candidate.node.version.versionPath === oldVersion());
      assert.ok(row, 'no version row of src/old.ts under Current File');

      assert.equal(row.node.deleted, true);
      assert.equal(row.item.command?.command, COMMANDS.open);
    });
  });
});
