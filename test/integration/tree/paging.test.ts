// Paging: `tree.pageSize` versions per file, then a Show More row that shows the next page.
import * as assert from 'node:assert/strict';
import { commands } from 'vscode';
import { COMMANDS, TREE_ITEM_CONTEXT } from '../../../src/constants';
import type { Version } from '../../../src/model';
import type { TreeTestHooks } from '../../../src/tree/testHooks';
import { setSetting } from '../storage/helpers';
import {
  cleanupTree,
  fileRows,
  freshSource,
  labelText,
  rootRows,
  runFilter,
  saveVersions,
  setUpTree,
  showFile,
  showMoreRows,
  versionPaths,
  type ShowMoreRow,
  type TreeEnv,
} from './helpers';

describe('tree: paging', function () {
  this.timeout(30000);
  let env: TreeEnv;
  let source: string;
  /** Newest first. */
  let versions: Version[];

  beforeEach(async () => {
    env = await setUpTree();
    await setSetting('tree.pageSize', 3);
    source = freshSource(env.alpha.root, 'paging');
    versions = await saveVersions(env, source, 7);
  });
  afterEach(cleanupTree);

  const newest = (count: number): string[] => versions.slice(0, count).map((version) => version.versionPath);

  /** The one Show More row of `rows`. */
  function onlyShowMore(rows: Parameters<typeof showMoreRows>[0]): ShowMoreRow {
    const found = showMoreRows(rows);
    assert.equal(found.length, 1, 'expected one Show More row');
    const [row] = found;
    assert.ok(row);
    return row;
  }

  async function showMore(tree: TreeTestHooks): Promise<void> {
    const row = onlyShowMore(await tree.rows());
    await commands.executeCommand(COMMANDS.showMore, row.node);
    await tree.idle();
  }

  it('under Current File shows tree.pageSize versions, newest first, then a Show More row last', async () => {
    const { tree } = env;
    await showFile(tree, source);

    const rows = await tree.rows();
    assert.deepEqual(versionPaths(rows), newest(3));
    const roots = rootRows(rows);
    const last = roots[roots.length - 1];
    assert.ok(last && last.node.kind === 'showMore', 'the last root row is not Show More');
    assert.equal(last.node.sourcePath, source);
    assert.equal(last.node.hidden, 4);
  });

  it('labels the Show More row Show more, with its context, and runs Show More with its node on click', async () => {
    const { tree } = env;
    await showFile(tree, source);

    const row = onlyShowMore(await tree.rows());
    assert.equal(labelText(row.item), 'Show more');
    assert.equal(row.item.contextValue, TREE_ITEM_CONTEXT.showMore);
    assert.equal(row.item.command?.command, COMMANDS.showMore);
    assert.deepEqual(row.item.command?.arguments, [row.node]);
  });

  it('Show More shows the next page and a Show More row again', async () => {
    const { tree } = env;
    await showFile(tree, source);
    await showMore(tree);

    const rows = await tree.rows();
    assert.deepEqual(versionPaths(rows), newest(6));
    assert.equal(onlyShowMore(rows).node.hidden, 1);
  });

  it('Show More on the last page shows every version and no Show More row', async () => {
    const { tree } = env;
    await showFile(tree, source);
    await showMore(tree);
    await showMore(tree);

    const rows = await tree.rows();
    assert.deepEqual(versionPaths(rows), newest(7));
    assert.deepEqual(showMoreRows(rows), []);
  });

  it('under All puts the Show More row last under the file row', async () => {
    const { tree } = env;
    await runFilter(tree, COMMANDS.filterAll);

    const file = fileRows(await tree.rows()).find((row) => row.node.sourcePath === source);
    assert.ok(file, 'no file row for the paged file');
    const children = file.children ?? [];
    assert.deepEqual(versionPaths(children), newest(3));
    const last = children[children.length - 1];
    assert.ok(last && last.node.kind === 'showMore', 'the last row under the file is not Show More');
    assert.equal(last.node.sourcePath, source);
  });

  it('under All, Show More pages only its own file', async () => {
    const { tree } = env;
    const other = freshSource(env.alpha.root, 'paging-other');
    await saveVersions(env, other, 5, 120);
    await runFilter(tree, COMMANDS.filterAll);
    const row = showMoreRows(await tree.rows()).find((candidate) => candidate.node.sourcePath === source);
    assert.ok(row, 'no Show More row for the paged file');
    await commands.executeCommand(COMMANDS.showMore, row.node);
    await tree.idle();

    const files = fileRows(await tree.rows());
    const paged = files.find((candidate) => candidate.node.sourcePath === source);
    const untouched = files.find((candidate) => candidate.node.sourcePath === other);
    assert.ok(paged && untouched);
    assert.equal(versionPaths(paged.children ?? []).length, 6);
    assert.equal(versionPaths(untouched.children ?? []).length, 3);
  });

  it('forgets the extra pages when the filter changes', async () => {
    const { tree } = env;
    await showFile(tree, source);
    await showMore(tree);
    await runFilter(tree, COMMANDS.filterAll);
    await runFilter(tree, COMMANDS.filterCurrentFile);

    assert.deepEqual(versionPaths(await tree.rows()), newest(3));
  });
});
