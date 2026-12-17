// Shared setup and cleanup for the storage integration tests. Every suite runs `setUpStorage` before each test and
// `cleanupStorage` after it, so each test starts in `project` mode with the fixture's `alpha/.history` as tracked,
// and leaves no setting, file or version behind for the next test or the next test file.
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ConfigurationTarget, extensions, workspace, type Disposable } from 'vscode';
import { CONFIG_SECTION, EXTENSION_ID } from '../../../src/constants';
import type { HistoryChange, HistoryKeeperApi, HistoryStore, SaveOutcome } from '../../../src/contracts';
import { PROJECT_HISTORY_FOLDER, type ProjectInfo, type Version } from '../../../src/model';
import { archivedAt, storeIdleOnce, untilStoreIdle } from './archiveHelpers';

/** What a storage test works with. */
export interface StorageEnv {
  readonly api: HistoryKeeperApi;
  readonly store: HistoryStore;
  readonly alpha: ProjectInfo;
  readonly beta: ProjectInfo;
  /** The fixture's `outside/` folder, next to alpha and beta but in neither. */
  readonly outside: string;
}

/** The tracked fixture's `alpha/.history`, the copy every test restores alpha's history from. */
export const TRACKED_ALPHA_HISTORY = resolve(__dirname, '..', '..', '..', '..', 'test', 'fixtures', 'workspace', 'alpha', PROJECT_HISTORY_FOLDER);

/** Undo steps of the running test, run newest first by `cleanupStorage`. */
const restores: (() => Promise<void>)[] = [];
const listeners: Disposable[] = [];
const trackedPaths = new Set<string>();
const trackedVersions: Version[] = [];

/** The extension's api, activated, with the two fixture folders as projects. */
export async function storageEnv(): Promise<StorageEnv> {
  const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  const api = await extension.activate();
  const folders = workspace.workspaceFolders ?? [];
  const alphaFolder = folders.find((folder) => folder.name === 'alpha');
  const betaFolder = folders.find((folder) => folder.name === 'beta');
  assert.ok(alphaFolder && betaFolder, 'the multi fixture with alpha and beta is not open');
  const alpha: ProjectInfo = { name: 'alpha', root: alphaFolder.uri.fsPath };
  const beta: ProjectInfo = { name: 'beta', root: betaFolder.uri.fsPath };
  return { api, store: api.store, alpha, beta, outside: join(dirname(alpha.root), 'outside') };
}

/**
 * Puts the store in a known state for one test: alpha's `.history` as tracked, `project` mode with an empty
 * `storage.folder`, `daysLimit` 0 so the fixture's old versions are never purged, and the save hooks off
 * (`enabled: never`, `captureExternalChanges: off`) so only the test's own calls write history. The store doesn't read
 * `enabled`, so its methods still work.
 */
export async function setUpStorage(): Promise<StorageEnv> {
  const env = await storageEnv();
  // The migration at activation, or one an earlier test file started, must not take the fresh copy into an archive. The
  // cleanup of the test before already waited for the store, and its restore by difference wrote only what a test
  // changed, so one look usually finds nothing to wait for. Only work found then earns the full wait for late events.
  if (await storeIdleOnce(env.api)) {
    await untilStoreIdle(env.api);
  }
  restoreAlphaHistory(env.alpha.root);
  await setSetting('enabled', 'never');
  await setSetting('captureExternalChanges', 'off');
  await setSetting('daysLimit', 0);
  await setSetting('storage.mode', undefined);
  await setSetting('storage.folder', undefined);
  await env.store.applyStorageSettings(false);
  return env;
}

/**
 * Sets `<section>.<key>` at `target` and waits until this window reads it back. `cleanupStorage` restores the old
 * value. `historyKeeper.storage.folder` is machine-scoped, so the user (Global) settings are the default target.
 */
export async function setSetting(key: string, value: unknown, target = ConfigurationTarget.Global, section = CONFIG_SECTION): Promise<void> {
  const inspected = workspace.getConfiguration(section).inspect(key);
  const previous = target === ConfigurationTarget.Global ? inspected?.globalValue : inspected?.workspaceValue;
  restores.push(() => applySetting(section, key, previous, target));
  await applySetting(section, key, value, target);
}

async function applySetting(section: string, key: string, value: unknown, target: ConfigurationTarget): Promise<void> {
  await workspace.getConfiguration(section).update(key, value, target);
  await waitFor(
    () => {
      const inspected = workspace.getConfiguration(section).inspect(key);
      const current = target === ConfigurationTarget.Global ? inspected?.globalValue : inspected?.workspaceValue;
      return JSON.stringify(current) === JSON.stringify(value);
    },
    5000,
    `setting ${section}.${key} to reach this window`,
  );
}

/**
 * Sets `folder` mode in `folder` and applies it, moving history when `move`. Doesn't check `store.target`, so a
 * setup that uses it never fails a whole suite: each test checks what it needs.
 */
export async function useFolderMode(store: HistoryStore, folder: string, move = false): Promise<void> {
  await setSetting('storage.folder', folder);
  await setSetting('storage.mode', 'folder');
  await store.applyStorageSettings(move);
}

/** Polls `predicate` every 25 ms until it returns true. Fails with `message` after `timeoutMs`. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, message = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      assert.fail(`timed out after ${timeoutMs} ms waiting for ${message}`);
    }
    await delay(25);
  }
}

/** Resolves after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * A new empty folder under the OS temp folder, removed by `cleanupStorage`. Its real path: on macOS the temp folder is
 * behind the `/var` symlink, and these tests are about the store, not about watching through symlinks.
 */
export function tempDir(prefix: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `hk-${prefix}-`)));
  trackedPaths.add(folder);
  return folder;
}

/** Marks a file or folder for removal by `cleanupStorage`. Returns the path. */
export function track(path: string): string {
  trackedPaths.add(path);
  return path;
}

/** A short random suffix for file names, so a test never meets a leftover from an earlier run. */
export function unique(): string {
  return Math.random().toString(16).slice(2, 10);
}

/** Writes a file (creating its folder) and marks it for removal. Returns the path. */
export function writeSource(path: string, content: string | Uint8Array): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  trackedPaths.add(path);
  return path;
}

/**
 * Writes a file the way a coding agent does: a temp file renamed over the target, so a watcher never sees half a
 * file. The temp name is no version name. The target is removed by `cleanupStorage`.
 */
export function writeLikeAgent(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${unique()}.agent-tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
  trackedPaths.add(path);
}

/**
 * The outcome's version, failing when nothing was saved. `cleanupStorage` deletes the version and its sidecar: through
 * the store, and a plain version's files with Node too. A path through an archive file is no file of its own.
 */
export function savedVersion(outcome: SaveOutcome): Version {
  assert.ok(outcome.saved, `expected a saved version, got ${outcome.saved ? '' : outcome.reason}`);
  trackedVersions.push(outcome.version);
  if (archivedAt(outcome.version.versionPath) === undefined) {
    trackedPaths.add(outcome.version.versionPath);
    trackedPaths.add(sidecarPath(outcome.version.versionPath));
  }
  return outcome.version;
}

/**
 * Sets `storage.archive` to `off` until `cleanupStorage`, so new versions are plain files and the sweep leaves plain
 * agent checkpoints alone: for tests of the plain layout on disk.
 */
export async function usePlainFiles(): Promise<void> {
  await setSetting('storage.archive', 'off');
}

/** The sidecar path of a version file. */
export function sidecarPath(versionPath: string): string {
  return `${versionPath}.meta.json`;
}

/** `yyyyMMddHHmmss` of `time` from local date parts, computed here independently of the extension. */
export function timestampOf(time: number): string {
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

/** A time on a whole second, `secondsAgo` seconds before now. Distinct values give distinct timestamps. */
export function wholeSecond(secondsAgo = 0): number {
  return (Math.floor(Date.now() / 1000) - secondsAgo) * 1000;
}

/** First 8 hex characters of the SHA-1 of the root path, computed here independently of the extension. */
export function rootHash(root: string): string {
  return createHash('sha1').update(root, 'utf8').digest('hex').slice(0, 8);
}

/** A project's `folder` mode storage root in `folder`, for roots whose last segment needs no cleaning, like `alpha`. */
export function folderRoot(folder: string, project: ProjectInfo): string {
  return join(folder, `${basename(project.root)}-${rootHash(project.root)}`);
}

/** The `_external` folder that mirrors the absolute folder `dir` (posix: the path without its leading `/`). */
export function externalDir(folder: string, dir: string): string {
  return join(folder, '_external', dir.replace(/^[/\\]+/, ''));
}

/** Every file under `dir`, as paths relative to it with `/`, sorted. Empty when `dir` is missing. */
export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const files: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        files.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  return files.sort();
}

/** The files of the tracked fixture's `alpha/.history`, relative, sorted. */
export function trackedAlphaHistoryFiles(): string[] {
  return filesUnder(TRACKED_ALPHA_HISTORY);
}

/** Whether every file of the tracked fixture's `alpha/.history` is in `dir` with the same bytes. */
export function holdsTrackedAlphaHistory(dir: string): boolean {
  return trackedAlphaHistoryFiles().every((file) => {
    const copy = join(dir, file);
    return existsSync(copy) && readFileSync(copy).equals(readFileSync(join(TRACKED_ALPHA_HISTORY, file)));
  });
}

/** Records every store change from now until `cleanupStorage`. */
export function recordChanges(store: HistoryStore): HistoryChange[] {
  const changes: HistoryChange[] = [];
  listeners.push(store.onDidChange((change) => changes.push(change)));
  return changes;
}

/** Whether a change covers `sourcePath`: it names it, or it has no `sourcePaths` (anything may have changed). */
export function covers(change: HistoryChange, sourcePath: string): boolean {
  return change.sourcePaths === undefined || change.sourcePaths.includes(sourcePath);
}

/**
 * Waits until the store's watcher on the storage root `root` (which must exist) reports changes. VS Code starts file
 * watchers asynchronously with no ready signal, so a write made before the watcher is live is never reported. Writes
 * a canary file that is no version name into the root until a change arrives, removes it, then waits until no change
 * arrives for 600 ms, so leftover canary changes can't pass for the test's own.
 */
export async function untilWatched(store: HistoryStore, root: string): Promise<void> {
  assert.ok(existsSync(root), `the storage root ${root} does not exist, so nothing can be written into it`);
  const changes = recordChanges(store);
  const canary = join(root, `hk-watch-canary-${unique()}.txt`);
  const deadline = Date.now() + 5000;
  try {
    for (let attempt = 0; changes.length === 0; attempt++) {
      if (Date.now() > deadline) {
        assert.fail(`timed out after 5000 ms waiting for the store to report a file written into ${root}`);
      }
      writeFileSync(canary, `canary ${attempt}\n`);
      const retryAt = Date.now() + 500;
      while (changes.length === 0 && Date.now() < retryAt) {
        await delay(25);
      }
    }
  } finally {
    rmSync(canary, { force: true });
  }
  await quiet(changes, 600, 4000);
}

/** Waits until `changes` grows no more for `quietMs`, at most `maxMs`. */
async function quiet(changes: readonly HistoryChange[], quietMs: number, maxMs: number): Promise<void> {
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

/** Waits up to `timeoutMs` for a recorded change that covers `sourcePath`. */
export async function waitForChange(changes: readonly HistoryChange[], sourcePath: string, timeoutMs = 5000): Promise<void> {
  await waitFor(() => changes.some((change) => covers(change, sourcePath)), timeoutMs, `onDidChange for ${sourcePath}`);
}

/**
 * Brings alpha's `.history` back to the tracked fixture's, as every test file expects to find it. Only what differs is
 * touched: files and folders the fixture lacks are removed, missing files and files with other bytes are written, equal
 * files are left alone. A fresh copy of every file made a burst of watcher events per test, and each armed a sweep check.
 */
export function restoreAlphaHistory(alphaRoot: string): void {
  mirrorTree(TRACKED_ALPHA_HISTORY, join(alphaRoot, PROJECT_HISTORY_FOLDER));
}

/** Makes the folder `target` hold what the folder `source` holds, names and bytes, writing only what differs. */
function mirrorTree(source: string, target: string): void {
  const targetStat = lstatSync(target, { throwIfNoEntry: false });
  if (targetStat !== undefined && !targetStat.isDirectory()) {
    rmSync(target, { recursive: true, force: true });
  }
  if (targetStat === undefined || !targetStat.isDirectory()) {
    mkdirSync(target);
  }
  const wanted = new Map(readdirSync(source, { withFileTypes: true }).map((entry) => [entry.name, entry]));
  // A link or an entry of the other kind goes too, so the loop below writes through no link and meets no folder at a file name.
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const want = wanted.get(entry.name);
    const sameKind = want !== undefined && (want.isDirectory() ? entry.isDirectory() : entry.isFile());
    if (!sameKind) {
      rmSync(join(target, entry.name), { recursive: true, force: true });
    }
  }
  for (const entry of wanted.values()) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      mirrorTree(from, to);
      continue;
    }
    const bytes = readFileSync(from);
    if (!existsSync(to) || !readFileSync(to).equals(bytes)) {
      writeFileSync(to, bytes);
    }
  }
}

/**
 * Waits until section B's work is done, its timers that are still counting down included (the storage switch's and the
 * archive-off check's quiet times). Does nothing where the api gives the tests no hooks.
 */
async function hooksIdle(api: HistoryKeeperApi): Promise<void> {
  const hooks = api.test?.hooks as { readonly idle?: unknown } | undefined;
  const idle = hooks?.idle;
  if (typeof idle === 'function') {
    await (idle as () => Promise<unknown>).call(hooks);
  }
}

/**
 * Undoes everything the test did: stops recording changes, deletes the versions it saved, restores the settings
 * newest first and puts the store back on them, removes the files and folders it made and beta's `.history`, and
 * restores alpha's `.history` from the tracked fixture.
 */
export async function cleanupStorage(): Promise<void> {
  const env = await storageEnv();
  try {
    for (const listener of listeners.splice(0)) {
      listener.dispose();
    }
    const versions = trackedVersions.splice(0);
    if (versions.length > 0) {
      await env.store.deleteVersions(versions).catch(() => undefined);
    }
    // Versions a test kept without `savedVersion` (an assertion on the outcome failed first), wherever the store put
    // them.
    for (const path of trackedPaths) {
      if (!env.store.isHistoryPath(path)) {
        await env.store.deleteFileHistory(path).catch(() => 0);
      }
    }
    for (const restore of restores.splice(0).reverse()) {
      await restore();
    }
    await env.store.applyStorageSettings(false);
    // A `storage.mode` or `storage.folder` put back above starts the storage switch's quiet time, and `storage.archive`
    // put back starts the archive-off check's: either would fire in the next test file. The store already writes where
    // the settings say, so the switch finds nothing to ask when it runs.
    await hooksIdle(env.api);
    // `storage.archive` back to `monthly` starts a migration, and a plain agent checkpoint has a sweep timed: both end
    // before alpha's `.history` is put back below.
    await untilStoreIdle(env.api);
  } finally {
    for (const path of trackedPaths) {
      removeQuietly(path);
    }
    trackedPaths.clear();
    // The fixture's beta has no `.history`: whatever is there now, a test made.
    rmSync(join(env.beta.root, PROJECT_HISTORY_FOLDER), { recursive: true, force: true });
    removeEmptyFolders(join(env.alpha.root, 'src'));
    restoreAlphaHistory(env.alpha.root);
  }
}

/**
 * Removes a file or folder if it is there. A path that runs through a file (a version path inside an archive, which
 * the store deleted already) is skipped: Node reports it as ENOTDIR, not as missing.
 */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') {
      throw error;
    }
  }
}

/** Removes `folder` and every folder under it that holds no file. Keeps folders with files. */
function removeEmptyFolders(folder: string): void {
  if (!existsSync(folder)) {
    return;
  }
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyFolders(join(folder, entry.name));
    }
  }
  if (readdirSync(folder).length === 0) {
    rmdirSync(folder);
  }
}
