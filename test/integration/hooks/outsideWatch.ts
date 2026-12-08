// Helpers of the tests of watched outside files (`historyKeeper.watchOutsideFiles`), in the window with folders and in
// the one without: fresh outside folders, writes the way another program makes them, and the checks that a write landed
// and that its change event arrived, which fail as "setup not reached" so a slow watcher isn't taken for a wrong result.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import { type Cleanup, sleep, versionsOf, versionText, waitFor } from './helpers';

/** How long a write may take to show as a change event once its file is watched: a new watcher can take a while to start. */
const EVENT_TIMEOUT_MS = 8000;

/**
 * How long a tab, setting or folder change may take to reach the watched set: an event, then a rebuild. It took up to
 * about 5 s with four test containers sharing the CPU.
 */
const WATCHED_SET_TIMEOUT_MS = 15000;

/** How long to wait for one event before writing again. */
const RETRY_MS = 1000;

/** Up to a second of quiet time, then the 3 s burst hold, then the write: room for a slow machine. */
export const DISK_VERSION_TIMEOUT_MS = 12000;

/** A write to `path` the way another program makes it. */
export type DiskWrite = (path: string, text: string) => void;

/** Writes `text` over `path` in place with Node. */
export const writeInPlace: DiskWrite = (path, text) => {
  fs.writeFileSync(path, text);
};

/** Writes `text` to a temp file in the folder of `path`, then renames it over `path`, as editors and agents do. */
export const replaceAtomically: DiskWrite = (path, text) => {
  const temp = nodePath.join(nodePath.dirname(path), `.${nodePath.basename(path)}.tmp-${Math.random().toString(16).slice(2, 10)}`);
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, path);
};

/** A new, empty folder `<base>/<name>`, removed with everything in it on clean-up. */
export function freshFolder(cleanup: Cleanup, base: string, name: string): string {
  const folder = nodePath.join(base, name);
  fs.mkdirSync(folder, { recursive: true });
  cleanup.defer(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** Writes once with `write` and checks the file holds `text` afterwards. */
export function writeLanded(path: string, text: string, write: DiskWrite = writeInPlace): void {
  write(path, text);
  const now = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : undefined;
  if (now !== text) {
    assert.fail(`setup not reached: the write to ${path} did not land, the file holds ${JSON.stringify(now)}`);
  }
}

/** Whether section B logged a change on disk of `path` since line `from` of its log. */
export function sawChange(hooks: HooksTestHooks, path: string, from: number): boolean {
  return hooks.logged.slice(from).some((line) => line.startsWith(`Change on disk ${path}:`));
}

/** Fails when section B logged a change on disk of `path` since line `from`: the event should have been dropped first. */
export function assertNoChangeSeen(hooks: HooksTestHooks, path: string, from: number): void {
  const lines = hooks.logged.slice(from).filter((line) => line.startsWith(`Change on disk ${path}:`));
  assert.deepEqual(lines, [], `a change on disk of ${path} was looked at`);
}

/**
 * Writes `text` to `path` with `write` until section B logs the change on disk, writing again each second: a watcher made
 * a moment ago may miss the first write. Fails as "setup not reached" when no event comes in time.
 */
export async function writeUntilSeen(hooks: HooksTestHooks, path: string, text: string, write: DiskWrite = writeInPlace): Promise<void> {
  const from = hooks.logged.length;
  const deadline = Date.now() + EVENT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    writeLanded(path, text, write);
    const retryAt = Math.min(deadline, Date.now() + RETRY_MS);
    while (Date.now() < retryAt) {
      if (sawChange(hooks, path, from)) {
        return;
      }
      await sleep(50);
    }
  }
  assert.fail(`setup not reached: no change on disk of ${path} was logged within ${EVENT_TIMEOUT_MS} ms, though it is watched`);
}

/** Waits until `path` is in the watched set of outside files. */
export async function untilWatched(hooks: HooksTestHooks, path: string, timeoutMs = WATCHED_SET_TIMEOUT_MS): Promise<void> {
  await waitFor(() => hooks.watchedOutsideFiles().includes(path), `${path} to be in the watched set of outside files`, timeoutMs);
}

/** Waits until `path` has left the watched set of outside files. */
export async function untilNotWatched(hooks: HooksTestHooks, path: string, timeoutMs = WATCHED_SET_TIMEOUT_MS): Promise<void> {
  await waitFor(() => !hooks.watchedOutsideFiles().includes(path), `${path} to leave the watched set of outside files`, timeoutMs);
}

/** True once `path` has a `disk` version holding `text`. */
export async function hasDiskVersion(store: HistoryStore, path: string, text: string): Promise<boolean> {
  for (const version of await versionsOf(store, path)) {
    if (version.kind === 'disk' && (await versionText(store, version)) === text) {
      return true;
    }
  }
  return false;
}

/** Waits until `path` has a `disk` version holding `text`. */
export async function waitForDiskVersion(store: HistoryStore, path: string, text: string): Promise<void> {
  await waitFor(() => hasDiskVersion(store, path, text), `a disk version of ${path} with ${JSON.stringify(text)}`, DISK_VERSION_TIMEOUT_MS);
}

/** Whether any version of `path` holds `text`. */
export async function hasVersionWith(store: HistoryStore, path: string, text: string): Promise<boolean> {
  for (const version of await versionsOf(store, path)) {
    if ((await versionText(store, version)) === text) {
      return true;
    }
  }
  return false;
}

/** The recent list as `workspaceState` holds it, checked to be an array of strings. */
export function storedRecent(hooks: HooksTestHooks): readonly string[] {
  const stored = hooks.storedOutsideFiles();
  assert.ok(
    Array.isArray(stored) && stored.every((entry) => typeof entry === 'string'),
    `historyKeeper.outsideFiles in workspaceState is not a list of paths: ${JSON.stringify(stored)}`,
  );
  return stored as readonly string[];
}
