// Where the History view shows (`tree.location`), and selecting two version rows for Compare Selected.
import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import { commands, Uri, workspace, type TreeView } from 'vscode';
import { CONFIG_SECTION, COMMANDS, VIEW_IDS } from '../../../src/constants';
import type { TreeNode } from '../../../src/core/tree/nodes';
import type { HooksUi } from '../../../src/hooks/ui';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import type { TreeTestHooks } from '../../../src/tree/testHooks';
import { assertSameUri, waitForDiff } from '../commands/helpers';
import { activeDiff } from '../hooks/helpers';
import { delay, setSetting, waitFor } from '../storage/helpers';
import { cleanupTree, fixNow, freshSource, localTime, saveAt, setUpTree, showFile, versionRows, type TreeEnv, type VersionRow } from './helpers';

/** Runs `<viewId>.focus` until `view` is visible. The command may not exist yet right after `tree.location` changes. */
async function focusView(view: TreeView<TreeNode>, viewId: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!view.visible) {
    if (Date.now() > deadline) {
      assert.fail(`the view ${viewId} did not become visible`);
    }
    await commands.executeCommand(`${viewId}.focus`).then(
      () => undefined,
      () => undefined,
    );
    if (!view.visible) {
      await delay(100);
    }
  }
}

/**
 * Tries `<viewId>.focus` for `ms` milliseconds and fails as soon as `view` is visible. Used for the view that the
 * current `tree.location` hides.
 */
async function expectHidden(view: TreeView<TreeNode>, viewId: string, ms = 1500): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await commands.executeCommand(`${viewId}.focus`).then(
      () => undefined,
      () => undefined,
    );
    await delay(100);
    assert.equal(view.visible, false, `the view ${viewId} is visible`);
  }
}

/** Sets `tree.location` to `explorer` (restored after the test) and shows the Explorer view. */
async function showExplorerView(tree: TreeTestHooks): Promise<void> {
  await setSetting('tree.location', 'explorer');
  await commands.executeCommand('workbench.view.explorer');
  await focusView(tree.views.explorer, VIEW_IDS.explorer);
}

/**
 * Sets `tree.location` to `location`, any value but `explorer`, or clears it for the default when `location` is
 * undefined (restored after the test either way), and shows the container view.
 */
async function useContainer(tree: TreeTestHooks, location: string | undefined): Promise<void> {
  await setSetting('tree.location', location);
  await focusView(tree.views.container, VIEW_IDS.container);
}

/** Fails when `tree.location` has a user, workspace or folder value in this window, so the default applies. */
function assertTreeLocationUnset(folders: readonly string[]): void {
  const where = (scope: string, value: unknown): string => `tree.location has a ${scope} value: ${JSON.stringify(value)}`;
  const inspected = workspace.getConfiguration(CONFIG_SECTION).inspect('tree.location');
  assert.equal(inspected?.globalValue, undefined, where('user', inspected?.globalValue));
  assert.equal(inspected?.workspaceValue, undefined, where('workspace', inspected?.workspaceValue));
  for (const folder of folders) {
    const inFolder = workspace.getConfiguration(CONFIG_SECTION, Uri.file(folder)).inspect('tree.location');
    assert.equal(inFolder?.workspaceFolderValue, undefined, where(`folder ${folder}`, inFolder?.workspaceFolderValue));
  }
}

/** The versions of the views' selection, in selection order. */
function selectedVersions(view: TreeView<TreeNode>): string[] {
  return view.selection.flatMap((node) => (node.kind === 'version' ? [node.version.versionPath] : []));
}

describe('tree: locations and selection', function () {
  this.timeout(30000);
  let env: TreeEnv;

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(async () => {
    try {
      await cleanupTree();
    } finally {
      await commands.executeCommand('workbench.view.explorer');
    }
  });

  /** A fresh file with two versions on 26 Nov, both Today at the fixed clock, shown under Current File. */
  async function fileWithTwoVersions(): Promise<{ newer: Version; older: Version; rows: VersionRow[] }> {
    const source = freshSource(env.alpha.root, 'select');
    const older = await saveAt(env, source, localTime(2026, 11, 26, 11));
    const newer = await saveAt(env, source, localTime(2026, 11, 26, 12));
    await fixNow(env.tree, localTime(2026, 11, 26, 15));
    await showFile(env.tree, source);
    const rows = versionRows(await env.tree.rows());
    assert.deepEqual(
      rows.map((row) => row.node.version.versionPath),
      [newer.versionPath, older.versionPath],
    );
    return { newer, older, rows };
  }

  /** Reveals `row` in `view` with select and focus, and waits until it is the view's only selected row. */
  async function selectRow(view: TreeView<TreeNode>, row: VersionRow): Promise<void> {
    await view.reveal(row.node, { select: true, focus: true });
    await waitFor(
      () => view.selection.length === 1 && selectedVersions(view).includes(row.node.version.versionPath),
      5000,
      'the row to be selected',
    );
  }

  /** The version paths `selected()` gives. */
  const selectedPaths = (tree: TreeTestHooks): string[] => tree.selected().map((version) => version.versionPath);

  describe('tree.location', () => {
    it('with no tree.location set shows the History view in its own container', async () => {
      const { tree } = env;
      assertTreeLocationUnset([env.alpha.root, env.beta.root]);

      await focusView(tree.views.container, VIEW_IDS.container);

      assert.equal(tree.views.container.visible, true);
    });

    it('with no tree.location set does not show the History view in the Explorer', async () => {
      const { tree } = env;
      assertTreeLocationUnset([env.alpha.root, env.beta.root]);

      await commands.executeCommand('workbench.view.explorer');

      await expectHidden(tree.views.explorer, VIEW_IDS.explorer);
    });

    it('with explorer shows the History view in the Explorer', async () => {
      const { tree } = env;
      await showExplorerView(tree);

      assert.equal(tree.views.explorer.visible, true);
    });

    it('with explorer does not show the History view in its own container', async () => {
      const { tree } = env;
      await showExplorerView(tree);

      await expectHidden(tree.views.container, VIEW_IDS.container);
    });

    it('with an unknown tree.location value shows the History view in its own container', async () => {
      const { tree } = env;
      await useContainer(tree, 'sidebar');

      assert.equal(tree.views.container.visible, true);
    });

    it('with an unknown tree.location value does not show the History view in the Explorer', async () => {
      const { tree } = env;
      await useContainer(tree, 'sidebar');

      await commands.executeCommand('workbench.view.explorer');

      await expectHidden(tree.views.explorer, VIEW_IDS.explorer);
    });

    it('with historyKeeper shows the view in its own container and not in the Explorer', async () => {
      const { tree } = env;
      await useContainer(tree, 'historyKeeper');

      assert.equal(tree.views.container.visible, true);
      await commands.executeCommand('workbench.view.explorer');
      await waitFor(() => !tree.views.explorer.visible, 5000, 'the Explorer to stop showing the History view');
    });

    it('with historyKeeper shows the same rows in the container view: a version row there can be revealed and selected', async () => {
      const { tree } = env;
      await showFile(tree, join(env.alpha.root, 'src', 'main.ts'));
      await useContainer(tree, 'historyKeeper');
      const [first] = versionRows(await tree.rows());
      assert.ok(first, 'src/main.ts has no version rows');

      await tree.views.container.reveal(first.node, { select: true, focus: false });
      await waitFor(() => selectedVersions(tree.views.container).includes(first.node.version.versionPath), 5000, 'the row to be selected in the container view');
    });

    it('gives the container view the same description as the Explorer view', async () => {
      const { tree } = env;
      await showFile(tree, join(env.alpha.root, 'src', 'main.ts'));
      await useContainer(tree, undefined);

      assert.equal(tree.views.container.description, 'main.ts');
      assert.equal(tree.views.explorer.description, 'main.ts');
    });
  });

  describe('selection', () => {
    it('gives the version row selected in the Explorer view as the selection', async () => {
      const { tree } = env;
      const { newer, rows } = await fileWithTwoVersions();
      await showExplorerView(tree);
      const [first] = rows;
      assert.ok(first);
      await selectRow(tree.views.explorer, first);

      assert.deepEqual(selectedPaths(tree), [newer.versionPath]);
    });

    it('gives the version row selected in the container view as the selection, not the one left selected in the Explorer view', async () => {
      const { tree } = env;
      const { older, rows } = await fileWithTwoVersions();
      const [first, second] = rows;
      assert.ok(first && second);
      await showExplorerView(tree);
      await selectRow(tree.views.explorer, first);
      await useContainer(tree, undefined);
      await selectRow(tree.views.container, second);

      assert.deepEqual(selectedPaths(tree), [older.versionPath]);
    });

    it('Compare Selected from a row menu with two selected version rows compares them, older on the left', async () => {
      const { newer, older, rows } = await fileWithTwoVersions();
      const [first, second] = rows;
      assert.ok(first && second);

      await commands.executeCommand(COMMANDS.compareSelected, first.node, [first.node, second.node]);

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, historyUri(newer.versionPath), 'right side');
    });

    it('Compare Selected from the palette with one selected version row opens no diff and asks for two', async () => {
      const { tree, hooks } = env;
      hooks.overrideSelection(undefined);
      const { rows } = await fileWithTwoVersions();
      await showExplorerView(tree);
      const [first] = rows;
      assert.ok(first);
      await selectRow(tree.views.explorer, first);
      const ui = hooks.ui as { -readonly [K in keyof HooksUi]: HooksUi[K] };
      const originalInfo = ui.info;
      const infos: string[] = [];
      ui.info = (message: string) => {
        infos.push(message);
      };
      try {
        await commands.executeCommand(COMMANDS.compareSelected);
      } finally {
        ui.info = originalInfo;
      }

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.deepEqual(infos, ['Select two versions to compare.']);
    });
  });
});
