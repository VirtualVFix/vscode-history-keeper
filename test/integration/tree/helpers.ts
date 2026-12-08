// Shared setup and lookups of the History view's integration tests. Every suite runs `setUpTree` before each test and
// `cleanupTree` after it: storage as `setUpStorage` leaves it, no editor open, the Current File filter, the real clock,
// the real Specific File prompt and B's real selection.
import * as assert from 'node:assert/strict';
import { basename, dirname, join } from 'node:path';
import { commands, MarkdownString, RelativePattern, Uri, window, workspace, type TreeItem } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryChange, SaveRequest } from '../../../src/contracts';
import type { TreeNode } from '../../../src/core/tree/nodes';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import type { RowSnapshot, TreeTestHooks, TreeUi } from '../../../src/tree/testHooks';
import { closeAllEditors } from '../hooks/helpers';
import { cleanupStorage, delay, savedVersion, setUpStorage, storageEnv, unique, waitFor, writeSource, type StorageEnv } from '../storage/helpers';

/** What a tree test works with. `tree` and `hooks` fail the test that reads them when the section isn't there. */
export interface TreeEnv extends StorageEnv {
  /** `api.test.tree`. */
  readonly tree: TreeTestHooks;
  /** `api.test.hooks`, for B's selection override. */
  readonly hooks: HooksTestHooks;
}

/**
 * The real `askPattern`, taken once from the first `setUpTree`: a later setup could find a replacement a failed test
 * left behind. `setUpTree` and `cleanupTree` both put it back.
 */
let originalAskPattern: TreeUi['askPattern'] | undefined;

function treeHooksOf(env: StorageEnv): TreeTestHooks | undefined {
  const tree = env.api.test?.tree as TreeTestHooks | undefined;
  return tree !== undefined && typeof tree.rows === 'function' && typeof tree.idle === 'function' ? tree : undefined;
}

function hooksOf(env: StorageEnv): HooksTestHooks | undefined {
  const hooks = env.api.test?.hooks as HooksTestHooks | undefined;
  return hooks !== undefined && typeof hooks.overrideSelection === 'function' ? hooks : undefined;
}

/**
 * `setUpStorage`, then no editor open, the Current File filter, a full refresh, and the view showing no file. When
 * `api.test.tree` is missing, only the storage part runs, so each test fails on its own when it reads `env.tree`.
 */
export async function setUpTree(): Promise<TreeEnv> {
  const storage = await setUpStorage();
  await closeAllEditors();
  const tree = treeHooksOf(storage);
  if (tree !== undefined) {
    originalAskPattern ??= tree.ui.askPattern;
    tree.ui.askPattern = originalAskPattern;
    await tree.setNow(undefined);
    await commands.executeCommand(COMMANDS.filterCurrentFile);
    await commands.executeCommand(COMMANDS.refresh);
    await waitFor(() => tree.state().description === undefined, 5000, 'the History view to show no file after closing every editor');
    await tree.idle();
  }
  hooksOf(storage)?.overrideSelection(undefined);
  return {
    ...storage,
    get tree(): TreeTestHooks {
      assert.ok(tree, 'api.test.tree is missing: the History view is not set up');
      return tree;
    },
    get hooks(): HooksTestHooks {
      const hooks = hooksOf(storage);
      assert.ok(hooks, 'api.test.hooks is missing');
      return hooks;
    },
  };
}

/** Puts back the editors, prompt, clock, filter and selection, then runs `cleanupStorage`. */
export async function cleanupTree(): Promise<void> {
  try {
    const storage = await storageEnv();
    const tree = treeHooksOf(storage);
    try {
      await closeAllEditors();
    } finally {
      if (tree !== undefined && originalAskPattern !== undefined) {
        tree.ui.askPattern = originalAskPattern;
      }
    }
    if (tree !== undefined) {
      await tree.setNow(undefined);
      await commands.executeCommand(COMMANDS.filterCurrentFile);
      await tree.idle();
    }
    hooksOf(storage)?.overrideSelection(undefined);
  } finally {
    await cleanupStorage();
  }
}

/** Replaces `askPattern` with one that answers `answer` and records the `current` value it got. `cleanupTree` puts it back. */
export function answerPattern(tree: TreeTestHooks, answer: string | undefined): string[] {
  const asked: string[] = [];
  tree.ui.askPattern = (current: string) => {
    asked.push(current);
    return Promise.resolve(answer);
  };
  return asked;
}

/**
 * Every row of `rows`, depth first, each once. Takes `rows()` either as the roots with their children or as a flat
 * list that also sets `children`: a snapshot that is some row's child is not taken again as a root.
 */
export function flatRows(rows: readonly RowSnapshot[]): RowSnapshot[] {
  const nested = new Set<RowSnapshot>();
  const collect = (row: RowSnapshot): void => {
    for (const child of row.children ?? []) {
      nested.add(child);
      collect(child);
    }
  };
  rows.forEach(collect);
  const flat: RowSnapshot[] = [];
  const walk = (row: RowSnapshot): void => {
    flat.push(row);
    (row.children ?? []).forEach(walk);
  };
  rows.filter((row) => !nested.has(row)).forEach(walk);
  return flat;
}

/** The top-level rows of `rows()`. */
export function rootRows(rows: readonly RowSnapshot[]): RowSnapshot[] {
  const nested = new Set(flatRows(rows).flatMap((row) => [...(row.children ?? [])]));
  return rows.filter((row) => !nested.has(row));
}

/** A version row's snapshot. */
export type VersionRow = RowSnapshot & { readonly node: Extract<TreeNode, { kind: 'version' }> };
/** A file row's snapshot. */
export type FileRow = RowSnapshot & { readonly node: Extract<TreeNode, { kind: 'file' }> };
/** A Show More row's snapshot. */
export type ShowMoreRow = RowSnapshot & { readonly node: Extract<TreeNode, { kind: 'showMore' }> };
/** A group row's snapshot. */
export type GroupRow = RowSnapshot & { readonly node: Extract<TreeNode, { kind: 'group' }> };
/** A project row's snapshot. */
export type ProjectRow = RowSnapshot & { readonly node: Extract<TreeNode, { kind: 'project' }> };

/** Every version row, depth first. */
export function versionRows(rows: readonly RowSnapshot[]): VersionRow[] {
  return flatRows(rows).filter((row): row is VersionRow => row.node.kind === 'version');
}

/** Every file row, depth first. */
export function fileRows(rows: readonly RowSnapshot[]): FileRow[] {
  return flatRows(rows).filter((row): row is FileRow => row.node.kind === 'file');
}

/** Every Show More row, depth first. */
export function showMoreRows(rows: readonly RowSnapshot[]): ShowMoreRow[] {
  return flatRows(rows).filter((row): row is ShowMoreRow => row.node.kind === 'showMore');
}

/** Whether a row is a group row. */
export function isGroupRow(row: RowSnapshot): row is GroupRow {
  return row.node.kind === 'group';
}

/** Whether a row is a project row. */
export function isProjectRow(row: RowSnapshot): row is ProjectRow {
  return row.node.kind === 'project';
}

/** The version rows of `sourcePath`, depth first. */
export function versionRowsOf(rows: readonly RowSnapshot[], sourcePath: string): VersionRow[] {
  return versionRows(rows).filter((row) => row.node.version.sourcePath === sourcePath);
}

/** The version paths of the version rows, depth first. */
export function versionPaths(rows: readonly RowSnapshot[]): string[] {
  return versionRows(rows).map((row) => row.node.version.versionPath);
}

/** The row's label as text. */
export function labelText(item: TreeItem): string {
  const label = item.label;
  return typeof label === 'string' ? label : (label?.label ?? '');
}

/** The row's tooltip as text. */
export function tooltipText(item: TreeItem): string {
  const tooltip = item.tooltip;
  return tooltip instanceof MarkdownString ? tooltip.value : (tooltip ?? '');
}

/** The row's description as text. */
export function descriptionText(item: TreeItem): string {
  return typeof item.description === 'string' ? item.description : '';
}

/** Every row's `TreeItem.id`, depth first. */
export function rowIds(rows: readonly RowSnapshot[]): string[] {
  return flatRows(rows).map((row) => row.item.id ?? '');
}

/** Polls `rows()` every 100 ms until `predicate` holds and returns those rows. Fails with `what` after `timeoutMs`. */
export async function waitForRows(
  tree: TreeTestHooks,
  predicate: (rows: readonly RowSnapshot[]) => boolean,
  what: string,
  timeoutMs = 5000,
): Promise<RowSnapshot[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await tree.rows();
    if (predicate(rows)) {
      return rows;
    }
    if (Date.now() > deadline) {
      assert.fail(`timed out after ${timeoutMs} ms waiting for ${what}; rows: ${describeRows(rows)}`);
    }
    await delay(100);
  }
}

/** The rows as one line per row, indented by depth, for failure messages. */
export function describeRows(rows: readonly RowSnapshot[]): string {
  const lines: string[] = [];
  const walk = (row: RowSnapshot, depth: number): void => {
    lines.push(`${'  '.repeat(depth)}${row.node.kind} ${labelText(row.item)} ${descriptionText(row.item)}`.trimEnd());
    for (const child of row.children ?? []) {
      walk(child, depth + 1);
    }
  };
  rootRows(rows).forEach((row) => walk(row, 0));
  return lines.length === 0 ? '(none)' : `\n${lines.join('\n')}`;
}

/** Opens `path` in the active editor and waits until Current File shows it (the description names it) and is idle. */
export async function showFile(tree: TreeTestHooks, path: string): Promise<void> {
  const document = await workspace.openTextDocument(Uri.file(path));
  await window.showTextDocument(document);
  await waitForDescription(tree, basename(path));
}

/** Opens the `historykeeper:` document of `versionPath`, and waits until Current File names `sourcePath` and is idle. */
export async function showVersionDocument(tree: TreeTestHooks, versionPath: string, sourcePath: string): Promise<void> {
  const document = await workspace.openTextDocument(historyUri(versionPath));
  await window.showTextDocument(document);
  await waitForDescription(tree, basename(sourcePath));
}

/** Waits until the view's description is `description`, then until the tree is idle. */
export async function waitForDescription(tree: TreeTestHooks, description: string | undefined): Promise<void> {
  await waitFor(
    () => tree.state().description === description,
    5000,
    `the History view description to become ${String(description)} (it is ${String(tree.state().description)})`,
  );
  await tree.idle();
}

/** Runs a filter command and waits until the tree is idle. */
export async function runFilter(tree: TreeTestHooks, command: string): Promise<void> {
  await commands.executeCommand(command);
  await tree.idle();
}

/** Milliseconds since the epoch of a local date and time. `month` is 1 for January. */
export function localTime(year: number, month: number, day: number, hours = 0, minutes = 0, seconds = 0): number {
  return new Date(year, month - 1, day, hours, minutes, seconds).getTime();
}

/** Fixes the tree's clock at `time`. `cleanupTree` puts the real one back. */
export function fixNow(tree: TreeTestHooks, time: number): Promise<void> {
  return tree.setNow(() => time);
}

/** A new file `src/hk-tree-<prefix>-<random>.ts` in the project at `root`, removed with its history after the test. */
export function freshSource(root: string, prefix: string): string {
  return writeSource(join(root, 'src', `hk-tree-${prefix}-${unique()}.ts`), `// ${prefix}\n`);
}

/**
 * `freshSource`, returned only once VS Code's file watcher reported the file's creation. For tests that delete the file
 * soon after: a create and a delete that reach the watcher in one batch cancel out, so the History view would never hear
 * of the delete. A file that existed for a while, as in real use, can't meet that.
 */
export async function freshSourceSeen(root: string, prefix: string): Promise<string> {
  const path = join(root, 'src', `hk-tree-${prefix}-${unique()}.ts`);
  const watcher = workspace.createFileSystemWatcher(new RelativePattern(Uri.file(dirname(path)), basename(path)), false, true, true);
  try {
    const seen = new Promise<void>((resolve) => watcher.onDidCreate(() => resolve()));
    writeSource(path, `// ${prefix}\n`);
    const timedOut = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000));
    assert.notEqual(await Promise.race([seen, timedOut]), 'timeout', `timed out after 5000 ms waiting for the watcher to report ${path}`);
    return path;
  } finally {
    watcher.dispose();
  }
}

/** Saves a forced version of `sourcePath` made at `time`, removed after the test. */
export async function saveAt(env: StorageEnv, sourcePath: string, time: number, request: Partial<SaveRequest> = {}): Promise<Version> {
  const content = new TextEncoder().encode(`version at ${time} ${unique()}\n`);
  return savedVersion(await env.store.saveVersion(sourcePath, { kind: 'save', content, time, force: true, ...request }));
}

/** Saves `count` forced versions of `sourcePath`, one second apart, the newest `endsAgoSeconds` before now. Newest first. */
export async function saveVersions(env: StorageEnv, sourcePath: string, count: number, endsAgoSeconds = 60): Promise<Version[]> {
  const newest = (Math.floor(Date.now() / 1000) - endsAgoSeconds) * 1000;
  const versions: Version[] = [];
  for (let index = 0; index < count; index++) {
    versions.push(await saveAt(env, sourcePath, newest - index * 1000));
  }
  return versions;
}

/** Waits until `changes` grows no more for `quietMs`, at most `maxMs`. */
export async function untilQuiet(changes: readonly HistoryChange[], quietMs = 600, maxMs = 4000): Promise<void> {
  const deadline = Date.now() + maxMs;
  let count = changes.length;
  let since = Date.now();
  while (Date.now() < deadline && Date.now() - since < quietMs) {
    await delay(25);
    if (changes.length !== count) {
      count = changes.length;
      since = Date.now();
    }
  }
}
