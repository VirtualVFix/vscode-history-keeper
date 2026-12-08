// End to end, "The tree works in both locations, with every filter, the date groups and paging", and the second half
// of "an existing .history in the classic format shows up in the tree": the classic fixture `alpha/.history`, saves
// made in the editor and versions left by an earlier session, seen through the History view in the Explorer and in
// its own container.
import * as assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { commands, type TreeView } from 'vscode';
import { COMMANDS, VIEW_IDS } from '../../../src/constants';
import type { TreeNode } from '../../../src/core/tree/nodes';
import { PROJECT_HISTORY_FOLDER, type TreeLocation } from '../../../src/model';
import type { TreeTestHooks } from '../../../src/tree/testHooks';
import { Cleanup, editAndSave } from '../hooks/helpers';
import { delay, setSetting, TRACKED_ALPHA_HISTORY } from '../storage/helpers';
import {
  answerPattern,
  fileRows,
  isGroupRow,
  labelText,
  rootRows,
  runFilter,
  showFile,
  showMoreRows,
  versionPaths,
  versionRows,
  waitForRows,
  type TreeEnv,
} from '../tree/helpers';
import { cleanupE2e, freshFile, setUpE2e } from './helpers';
import { clickRow, noonDaysAgo, writeClassicVersion } from './steps';

/** Every version file of the tracked fixture's `alpha/.history`, relative with the platform separator. README files are no versions. */
function fixtureVersionFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/_\d{14}/.test(entry.name)) {
        found.push(relative(TRACKED_ALPHA_HISTORY, full));
      }
    }
  };
  walk(TRACKED_ALPHA_HISTORY);
  return found.sort();
}

/** Runs `<viewId>.focus` until `view` is visible. The command may not exist yet right after `tree.location` changes. */
async function focusView(view: TreeView<TreeNode>, viewId: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!view.visible) {
    assert.ok(Date.now() < deadline, `the view ${viewId} did not become visible`);
    await commands.executeCommand(`${viewId}.focus`).then(
      () => undefined,
      () => undefined,
    );
    if (!view.visible) {
      await delay(100);
    }
  }
}

/** Sets `tree.location` and shows that location's view. Returns the view. */
async function useLocation(tree: TreeTestHooks, location: TreeLocation): Promise<TreeView<TreeNode>> {
  await setSetting('tree.location', location);
  if (location === 'explorer') {
    await commands.executeCommand('workbench.view.explorer');
    await focusView(tree.views.explorer, VIEW_IDS.explorer);
    return tree.views.explorer;
  }
  await focusView(tree.views.container, VIEW_IDS.container);
  return tree.views.container;
}

describe('e2e: the History view', function () {
  this.timeout(40000);
  const cleanup = new Cleanup();
  let env: TreeEnv | undefined;

  afterEach(async () => {
    try {
      // The Explorer comes back first, while the test's files still exist: shown after the cleanup deleted a file it was
      // still revealing, VS Code 1.81's Explorer throws "Data tree node not found".
      await commands.executeCommand('workbench.view.explorer');
    } finally {
      try {
        await cleanupE2e(env, cleanup);
      } finally {
        env = undefined;
      }
    }
  });

  const alphaFile = (e: TreeEnv, ...segments: string[]): string => join(e.alpha.root, ...segments);

  describe('the classic fixture .history', () => {
    it('shows a version row under All for every version file of the classic fixture alpha/.history', async () => {
      env = await setUpE2e();
      await runFilter(env.tree, COMMANDS.filterAll);

      const shown = versionPaths(await env.tree.rows());
      const alphaHistory = join(env.alpha.root, PROJECT_HISTORY_FOLDER);
      const expected = fixtureVersionFiles().map((file) => join(alphaHistory, file));
      assert.ok(expected.length >= 8, `setup: the fixture has ${expected.length} versions`);
      assert.deepEqual(
        expected.filter((path) => !shown.includes(path)).map((path) => relative(alphaHistory, path).split(sep).join('/')),
        [],
      );
    });

    it('shows the two classic versions of src/main.ts under Current File, newest first', async () => {
      env = await setUpE2e();

      await showFile(env.tree, alphaFile(env, 'src', 'main.ts'));

      const history = alphaFile(env, PROJECT_HISTORY_FOLDER, 'src');
      assert.deepEqual(versionPaths(await env.tree.rows()), [join(history, 'main_20261121100000.ts'), join(history, 'main_20261120090000.ts')]);
    });
  });

  for (const location of ['explorer', 'historyKeeper'] as const) {
    describe(`filters with tree.location ${location}`, () => {
      it(`shows the active file's versions under Current File in the ${location} view`, async () => {
        env = await setUpE2e();
        const view = await useLocation(env.tree, location);
        const mainTs = alphaFile(env, 'src', 'main.ts');

        await showFile(env.tree, mainTs);
        await runFilter(env.tree, COMMANDS.filterCurrentFile);

        assert.equal(view.visible, true);
        assert.equal(view.description, 'main.ts');
        const rows = versionRows(await env.tree.rows());
        assert.equal(rows.length, 2);
        assert.ok(rows.every((row) => row.node.version.sourcePath === mainTs), 'a row of another file is shown');
      });

      it(`shows a file row for files of both projects under All Files in the ${location} view`, async () => {
        env = await setUpE2e();
        const view = await useLocation(env.tree, location);
        const betaFile = freshFile(env.beta.root, `all-${location}`, '.ts', 'beta on disk\n');
        await editAndSave(env.hooks, betaFile, 'beta saved\n');

        await runFilter(env.tree, COMMANDS.filterAll);

        assert.equal(view.visible, true);
        assert.equal(view.description, 'All files');
        const sources = fileRows(await waitForRows(env.tree, (rows) => fileRows(rows).some((row) => row.node.sourcePath === betaFile), 'the beta file row')).map(
          (row) => row.node.sourcePath,
        );
        assert.ok(sources.includes(alphaFile(env, 'src', 'main.ts')), 'alpha src/main.ts is missing');
        assert.ok(sources.includes(betaFile), 'the saved beta file is missing');
      });

      it(`shows only the files matching the pattern under Specific File in the ${location} view`, async () => {
        env = await setUpE2e();
        const view = await useLocation(env.tree, location);
        answerPattern(env.tree, 'jest.config');

        await runFilter(env.tree, COMMANDS.filterSpecificFile);

        assert.equal(view.visible, true);
        assert.equal(view.description, 'Files matching jest.config');
        assert.deepEqual(
          fileRows(await env.tree.rows()).map((row) => row.node.sourcePath),
          [alphaFile(env, 'src', 'jest.config.js')],
        );
      });

      it(`shows the deleted src/old.ts and not src/main.ts under Deleted Files in the ${location} view`, async () => {
        env = await setUpE2e();
        const view = await useLocation(env.tree, location);

        await runFilter(env.tree, COMMANDS.filterDeletedFiles);

        assert.equal(view.visible, true);
        assert.equal(view.description, 'Deleted files');
        const sources = fileRows(await env.tree.rows()).map((row) => row.node.sourcePath);
        assert.ok(sources.includes(alphaFile(env, 'src', 'old.ts')), 'src/old.ts is missing');
        assert.ok(!sources.includes(alphaFile(env, 'src', 'main.ts')), 'src/main.ts is listed');
      });
    });
  }

  describe('date groups', () => {
    it('puts a save made now under Today, a version from yesterday noon under Yesterday and one from two years ago under Older', async () => {
      env = await setUpE2e();
      const source = freshFile(env.alpha.root, 'groups', '.ts', 'on disk\n');
      const history = alphaFile(env, PROJECT_HISTORY_FOLDER, 'src');
      const older = writeClassicVersion(history, source, noonDaysAgo(730), 'two years ago\n');
      const yesterday = writeClassicVersion(history, source, noonDaysAgo(1), 'yesterday\n');

      await editAndSave(env.hooks, source, 'saved now\n');
      await showFile(env.tree, source);

      const rows = await waitForRows(env.tree, (candidate) => versionRows(candidate).length === 3, 'three version rows');
      const saved = versionRows(rows).find((row) => row.node.version.kind === 'save' && row.node.version.versionPath !== older && row.node.version.versionPath !== yesterday);
      assert.ok(saved, 'no row for the save made now');
      const groups = rootRows(rows)
        .filter(isGroupRow)
        .map((row) => [row.node.group, labelText(row.item), versionPaths([row])]);
      assert.deepEqual(groups, [
        ['today', 'Today', [saved.node.version.versionPath]],
        ['yesterday', 'Yesterday', [yesterday]],
        ['older', 'Older', [older]],
      ]);
    });
  });

  describe('paging', () => {
    /** A fresh file with five classic versions, one a minute, the newest a minute ago. Newest first. */
    function fileWithFiveVersions(e: TreeEnv): { source: string; versions: string[] } {
      const source = freshFile(e.alpha.root, 'paging', '.ts', 'on disk\n');
      const history = alphaFile(e, PROJECT_HISTORY_FOLDER, 'src');
      const now = Math.floor(Date.now() / 1000) * 1000;
      const versions = [1, 2, 3, 4, 5].map((minutes) => writeClassicVersion(history, source, now - minutes * 60_000, `${minutes} min ago\n`));
      return { source, versions };
    }

    it('shows tree.pageSize versions, then a Show more row last', async () => {
      env = await setUpE2e({ 'tree.pageSize': 3 });
      const { source, versions } = fileWithFiveVersions(env);

      await showFile(env.tree, source);

      const rows = await env.tree.rows();
      assert.deepEqual(versionPaths(rows), versions.slice(0, 3));
      const roots = rootRows(rows);
      const last = roots[roots.length - 1];
      assert.ok(last && last.node.kind === 'showMore', 'the last row is not Show more');
      assert.equal(labelText(last.item), 'Show more');
    });

    it('shows the remaining versions and no Show more row after a click on Show more', async () => {
      env = await setUpE2e({ 'tree.pageSize': 3 });
      const { source, versions } = fileWithFiveVersions(env);
      await showFile(env.tree, source);
      const [showMore] = showMoreRows(await env.tree.rows());
      assert.ok(showMore, 'setup: no Show more row');

      await clickRow(showMore);
      await env.tree.idle();

      const rows = await env.tree.rows();
      assert.deepEqual(versionPaths(rows), versions);
      assert.deepEqual(showMoreRows(rows), []);
    });
  });
});
