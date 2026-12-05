// Steps the end-to-end tests share in the multi, single and empty windows: the extension's test hooks and user
// settings that work in any window, what a user does (edits and saves, clicks a row), what an earlier session or a
// coding agent leaves on disk (version files in the classic `<name>_<yyyyMMddHHmmss><ext>` format, written to a temp
// name and renamed), and the checks on disk and on the diff editor. Names and timestamps are computed here from
// `path.parse` and local date parts, not by the extension.
import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { commands, ConfigurationTarget, extensions, Range, Uri, version as vscodeVersion, window, workspace, type TextDocument } from 'vscode';
import { CONFIG_SECTION, EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi, HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import { historyUri } from '../../../src/shared/historyUri';
import type { RowSnapshot, TreeTestHooks } from '../../../src/tree/testHooks';
import { assertSameUri, waitForDiff } from '../commands/helpers';
import { type Cleanup, waitFor } from '../hooks/helpers';

/** The store and the test hooks of sections B and C, in any window. */
export interface WindowEnv {
  readonly store: HistoryStore;
  readonly tree: TreeTestHooks;
  readonly hooks: HooksTestHooks;
}

/** Activates the extension and returns its store with `api.test.tree` and `api.test.hooks`. */
export async function windowEnv(): Promise<WindowEnv> {
  const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  const api = await extension.activate();
  const tree = api.test?.tree as TreeTestHooks | undefined;
  const hooks = api.test?.hooks as HooksTestHooks | undefined;
  assert.ok(tree && typeof tree.rows === 'function', 'api.test.tree is missing');
  assert.ok(hooks && typeof hooks.idle === 'function', 'api.test.hooks is missing');
  return { store: api.store, tree, hooks };
}

/**
 * Sets the user (Global) value of `historyKeeper.<key>`, which works with or without a folder, waits until this window
 * reads it back, and puts the old value back on clean-up.
 */
export async function setUserSetting(cleanup: Cleanup, key: string, value: unknown): Promise<void> {
  const globalValue = (): unknown => workspace.getConfiguration(CONFIG_SECTION).inspect(key)?.globalValue;
  const old = globalValue();
  cleanup.defer(() => workspace.getConfiguration(CONFIG_SECTION).update(key, old, ConfigurationTarget.Global));
  await workspace.getConfiguration(CONFIG_SECTION).update(key, value, ConfigurationTarget.Global);
  await waitFor(() => JSON.stringify(globalValue()) === JSON.stringify(value), `historyKeeper.${key} to reach this window`, 5000);
}

/** A version file found on disk by its name. */
export interface VersionFile {
  readonly path: string;
  /** The 14 digits of the name. */
  readonly timestamp: string;
}

/** `yyyyMMddHHmmss` of `time` from local date parts. */
export function localTimestamp(time: number): string {
  const date = new Date(time);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    pad(date.getFullYear(), 4) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

/** The classic version name of `sourcePath` at `timestamp`: `<name>_<timestamp><ext>`, split like Node's `path.parse`. */
export function classicName(sourcePath: string, timestamp: string): string {
  const { name, ext } = parse(sourcePath);
  return `${name}_${timestamp}${ext}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The version files of `sourcePath` in `versionDir`, by name only, oldest first. Sidecars and other names are skipped. */
export function versionFilesIn(versionDir: string, sourcePath: string): VersionFile[] {
  if (!existsSync(versionDir)) {
    return [];
  }
  const { name, ext } = parse(sourcePath);
  const pattern = new RegExp(`^${escapeRegExp(name)}_(\\d{14})${escapeRegExp(ext)}$`);
  const found: VersionFile[] = [];
  for (const entry of readdirSync(versionDir)) {
    const match = pattern.exec(entry);
    if (match?.[1] !== undefined) {
      found.push({ path: join(versionDir, entry), timestamp: match[1] });
    }
  }
  return found.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * Writes `content` to `path` the way an agent or another program does it: a temp file in the same folder, renamed over
 * `path`. The temp name is no version name, so a watcher that sees it lists nothing.
 */
export function writeByRename(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.hk-tmp-${Math.random().toString(16).slice(2, 10)}`);
  writeFileSync(temp, content);
  renameSync(temp, path);
}

/** Writes a classic version of `sourcePath` made at `time` into `versionDir`, as an earlier session left it. Returns its path. */
export function writeClassicVersion(versionDir: string, sourcePath: string, time: number, content: string): string {
  const path = join(versionDir, classicName(sourcePath, localTimestamp(time)));
  writeByRename(path, content);
  return path;
}

/** Noon, local time, `daysAgo` calendar days before today. */
export function noonDaysAgo(daysAgo: number): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12, 0, 0).getTime();
}

/** Replaces the whole text of `document`, shown in the active editor, without saving it. */
export async function typeOver(document: TextDocument, text: string): Promise<void> {
  const editor = await window.showTextDocument(document);
  const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
  assert.ok(await editor.edit((builder) => builder.replace(whole, text)), `edit of ${document.uri.fsPath} failed`);
}

/** Opens `path` as a text document. */
export function openFile(path: string): Thenable<TextDocument> {
  return workspace.openTextDocument(Uri.file(path));
}

/** Runs what a click on the row runs. */
export async function clickRow(row: RowSnapshot): Promise<void> {
  const command = row.item.command;
  assert.ok(command, 'the row has no click command');
  await commands.executeCommand(command.command, ...(command.arguments ?? []));
}

/** Waits for the diff editor and checks a version on the left and the source file on the right. Returns the tab label. */
export async function expectDiffWithCurrent(versionPath: string, sourcePath: string): Promise<string> {
  const diff = await waitForDiff();
  assertSameUri(diff.original, historyUri(versionPath), 'left side');
  assertSameUri(diff.modified, Uri.file(sourcePath), 'right side');
  return diff.label;
}

/** Waits for the diff editor and checks two versions, `left` on the left. Returns the tab label. */
export async function expectDiffOfVersions(left: string, right: string): Promise<string> {
  const diff = await waitForDiff();
  assertSameUri(diff.original, historyUri(left), 'left side');
  assertSameUri(diff.modified, historyUri(right), 'right side');
  return diff.label;
}

/** A version time as diff titles show it, checked only by shape: day, month, `HH:mm:ss`. */
export const TITLE_TIME = String.raw`\d{1,2} \S+ \d{2}:\d{2}:\d{2}`;

/** Resolves after `ms`. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits until the store reports a file written into the storage root `root`, so later writes there are watched. Writes
 * a canary that is no version name every 500 ms until a change comes, removes it, then waits until changes stop for
 * 600 ms. Allows `timeoutMs`, longer than a watcher start: on VS Code 1.81 the native file watcher can crash (code 11)
 * and restart.
 */
export async function untilStoreWatches(store: HistoryStore, root: string, timeoutMs = 15000): Promise<void> {
  assert.ok(existsSync(root), `the storage root ${root} does not exist`);
  let changes = 0;
  const subscription = store.onDidChange(() => {
    changes += 1;
  });
  const canary = join(root, `hk-e2e-canary-${Math.random().toString(16).slice(2, 10)}.txt`);
  try {
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; changes === 0; attempt++) {
      assert.ok(Date.now() < deadline, `the store reported no file written into ${root} within ${timeoutMs} ms`);
      writeFileSync(canary, `canary ${attempt}\n`);
      for (const retryAt = Date.now() + 500; changes === 0 && Date.now() < retryAt; ) {
        await pause(25);
      }
    }
  } finally {
    rmSync(canary, { force: true });
  }
  try {
    for (let seen = changes, since = Date.now(), end = Date.now() + 4000; Date.now() < end && Date.now() - since < 600; ) {
      await pause(25);
      if (changes !== seen) {
        seen = changes;
        since = Date.now();
      }
    }
  } finally {
    subscription.dispose();
  }
}

/**
 * Runs `write(0)`, then waits up to `waitMs` for `seen`. While it isn't, runs `write(attempt)` again, until `timeoutMs`.
 * On VS Code 1.81 the native file watcher can crash and restart and lose the events of that moment; a new write is a
 * new event, and the behavior under test is the same: a change on disk reaches the extension. Every extra write is
 * logged with `console.warn`, so a run shows when a watcher missed one. Only the 1.81 floor gets the extra writes: on
 * any other build a missed first write fails the test, so a bug that drops the first event can't hide behind a retry.
 */
/** Builds whose native file watcher is known to crash and restart, losing events (seen on 1.81.0). */
const RETRY_ON_WATCHER_LOSS = vscodeVersion.startsWith('1.81.');

export async function writeUntilSeen(
  what: string,
  write: (attempt: number) => void,
  seen: () => Promise<boolean>,
  waitMs = 5000,
  timeoutMs = 20000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      assert.ok(RETRY_ON_WATCHER_LOSS, `${what} not seen within ${waitMs} ms of the first write on VS Code ${vscodeVersion}`);
      console.warn(`e2e: ${what} not seen within ${waitMs} ms, writing again (attempt ${attempt + 1})`);
    }
    write(attempt);
    for (const retryAt = Math.min(Date.now() + waitMs, deadline); Date.now() < retryAt; ) {
      if (await seen()) {
        return;
      }
      await pause(100);
    }
    assert.ok(Date.now() < deadline, `timed out after ${timeoutMs} ms and ${attempt + 1} writes waiting for ${what}`);
  }
}
