// Monthly archives as the integration tests see them: whether a version path runs through an archive file, the archive's
// entries read straight from disk with the archive layer (not through the store), the version texts of a file on disk in
// both layouts, the store's log lines, and the wait for the store's work in the background.
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, parse, relative, sep } from 'node:path';
import type { HistoryKeeperApi, HistoryStore, Log } from '../../../src/contracts';
import { Archives } from '../../../src/core/archive/archives';
import { archiveFileName, parseArchiveFileName } from '../../../src/core/archive/names';
import { META_SUFFIX, type Version } from '../../../src/model';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';

/** Where a version path runs through a month's archive: the archive file and the entry's name in it, with `/`. */
export interface ArchivedAt {
  readonly archivePath: string;
  readonly entryName: string;
}

const silentLog: Log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/**
 * The archive `versionPath` runs through, or undefined for a plain path: the first segment named like a month's archive
 * (`history-2026-12.zip`, `history-2026-12.2.zip`) that is a file on disk. A folder of that name is plain history.
 */
export function archivedAt(versionPath: string): ArchivedAt | undefined {
  const parts = versionPath.split(sep);
  for (let index = 1; index < parts.length - 1; index++) {
    if (parseArchiveFileName(parts[index] ?? '') === undefined) {
      continue;
    }
    const archivePath = parts.slice(0, index + 1).join(sep);
    if (isFile(archivePath)) {
      return { archivePath, entryName: parts.slice(index + 1).join('/') };
    }
  }
  return undefined;
}

/** The archive `version` runs through, failing with `what` when it is a plain version. */
export function assertArchived(version: Version, what = 'the version'): ArchivedAt {
  const archived = archivedAt(version.versionPath);
  assert.ok(archived, `${what} is not in a month's archive: ${version.versionPath}`);
  return archived;
}

/** `YYYY-MM` of a 14-digit version timestamp. */
export function monthOf(timestamp: string): string {
  return `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}`;
}

/**
 * The path of a version kept in the month's archive of `storageRoot`: `<root>/history-YYYY-MM.zip/<version folder
 * relative to the root>/<name>_<timestamp><ext>`, built here from `path.parse` of the source, not by the extension.
 */
export function archivedVersionPath(storageRoot: string, versionDir: string, sourcePath: string, timestamp: string): string {
  const { name, ext } = parse(sourcePath);
  const folder = relative(storageRoot, versionDir);
  return join(storageRoot, archiveFileName(monthOf(timestamp)), ...(folder === '' ? [] : folder.split(sep)), `${name}_${timestamp}${ext}`);
}

/**
 * The folder a version belongs to: its version folder for an archived version (the path with the archive segment taken
 * out), the folder it sits in for a plain one.
 */
export function versionFolderOf(versionPath: string): string {
  const archived = archivedAt(versionPath);
  if (archived === undefined) {
    return dirname(versionPath);
  }
  return dirname(join(dirname(archived.archivePath), ...archived.entryName.split('/')));
}

/** A reader of the archives on disk, apart from the store's own. The tests only read with it: it never locks or writes. */
export function archiveReader(): Archives {
  return new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: silentLog });
}

/** The archive files directly in `root`, as paths, sorted. Empty when `root` is missing. */
export function archiveFilesIn(root: string): string[] {
  if (!existsSync(root)) {
    return [];
  }
  return readdirSync(root)
    .filter((name) => parseArchiveFileName(name) !== undefined && isFile(join(root, name)))
    .map((name) => join(root, name))
    .sort();
}

/** The names of the live entries of the archive at `archivePath`, sorted. Empty when it is missing. */
export async function entryNamesIn(archivePath: string): Promise<string[]> {
  const directory = await archiveReader().read(archivePath);
  return (directory?.entries ?? []).map((entry) => entry.name).sort();
}

/** Whether the raw bytes of the file at `path` hold `bytes` anywhere. False when the file is missing. */
export function rawFileHolds(path: string, bytes: Uint8Array): boolean {
  return existsSync(path) && readFileSync(path).includes(Buffer.from(bytes));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The texts of every version of `sourcePath` on disk, read with Node and the archive layer, not through the store: the
 * plain version files in its version folder and the entries of that folder in every archive of its storage root.
 * Sidecars are left out. Only `store.locate` is asked, for the two folders.
 */
export async function versionTextsOnDisk(store: HistoryStore, sourcePath: string): Promise<string[]> {
  const { storageRoot, versionDir } = store.locate(sourcePath);
  const { name, ext } = parse(sourcePath);
  const versionName = new RegExp(`^${escapeRegExp(name)}_\\d{14}${escapeRegExp(ext)}$`);
  const texts: string[] = [];
  if (existsSync(versionDir)) {
    for (const file of readdirSync(versionDir)) {
      if (versionName.test(file) && isFile(join(versionDir, file))) {
        texts.push(readFileSync(join(versionDir, file), 'utf8'));
      }
    }
  }
  const folder = relative(storageRoot, versionDir).split(sep).join('/');
  const reader = archiveReader();
  for (const archivePath of archiveFilesIn(storageRoot)) {
    const directory = await reader.read(archivePath);
    for (const entry of directory?.entries ?? []) {
      const cut = entry.name.lastIndexOf('/');
      const entryFolder = cut < 0 ? '' : entry.name.slice(0, cut);
      const entryFile = entry.name.slice(cut + 1);
      if (entryFolder === folder && versionName.test(entryFile) && !entryFile.endsWith(META_SUFFIX)) {
        texts.push(new TextDecoder().decode(await reader.readEntry(archivePath, entry.name)));
      }
    }
  }
  return texts;
}

/**
 * The lines the store wrote to the log since activation, from `api.test.storage.logged`, followed by section B's from
 * `api.test.hooks.logged`. Fails when the storage section gives the tests no `logged` list, since the store's own
 * warnings can't be seen otherwise.
 */
export function storeLogLines(api: HistoryKeeperApi): string[] {
  const { storage, hooks } = logLists(api);
  return [...storage, ...hooks];
}

/** Where `storeLogLines` stood at one moment: the length of each of the two lists it joins. */
export interface LogMark {
  readonly storage: number;
  readonly hooks: number;
}

/**
 * Marks the current end of the store's and section B's log lists, for `storeLogLinesSince`. One length of the joined
 * list can't serve as a mark: a store line logged later lands before the hooks lines, so slicing by it would miss it.
 */
export function logMark(api: HistoryKeeperApi): LogMark {
  const { storage, hooks } = logLists(api);
  return { storage: storage.length, hooks: hooks.length };
}

/** The store's lines logged after `mark`, followed by section B's lines logged after it. */
export function storeLogLinesSince(api: HistoryKeeperApi, mark: LogMark): string[] {
  const { storage, hooks } = logLists(api);
  return [...storage.slice(mark.storage), ...hooks.slice(mark.hooks)];
}

/** The two log lists apart, failing when the storage section gives the tests no `logged` list. */
function logLists(api: HistoryKeeperApi): { readonly storage: string[]; readonly hooks: string[] } {
  const storage = api.test?.storage as { readonly logged?: unknown } | undefined;
  const hooks = api.test?.hooks as { readonly logged?: unknown } | undefined;
  const lines = (value: unknown): string[] => (Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string') : []);
  assert.ok(
    storage !== undefined && Array.isArray(storage.logged),
    "api.test.storage.logged is missing: the store's log lines can't be read by the tests",
  );
  return { storage: lines(storage.logged), hooks: lines(hooks?.logged) };
}

/**
 * The archive of each lock wait since activation, from `api.test.storage.lockWaits`: one entry each time the store found
 * an archive's lock held by another live process and paused before it tried again. Fails when the storage section gives
 * the tests no `lockWaits` list.
 */
export function lockWaits(api: HistoryKeeperApi): string[] {
  const storage = api.test?.storage as { readonly lockWaits?: unknown } | undefined;
  assert.ok(storage !== undefined && Array.isArray(storage.lockWaits), "api.test.storage.lockWaits is missing: the store's lock waits can't be seen by the tests");
  return storage.lockWaits.filter((path): path is string => typeof path === 'string');
}

/** How long `untilStoreIdle` gives the file watcher to report changes that already happened. */
const WATCHER_EVENT_MS = 300;

/**
 * Waits for the store's work in the background, `api.test.storage.idle()`: the migration of plain versions into archives
 * (at activation, and each time `storage.archive` goes back to `monthly`), the sweep of agent checkpoints (running or
 * timed) and Unpack. A test that puts alpha's `.history` back from the tracked fixture waits for it first, so a migration
 * still running can't take the fresh copy's versions into an archive. Fails when the storage section gives the tests no
 * `idle`, since that wait can't be done otherwise.
 *
 * `idle()` only knows the work that has started. The file watcher reports a change some time after it happened, and the
 * sweep check it arms is new work. So the helper first gives pending events time to arrive, then waits for `idle()`. When
 * that round found work, it waits once more and asks `idle()` again, for events that the work itself caused (its claims
 * and writes). A first round that found the store idle already caused no events, so the second is skipped.
 */
export async function untilStoreIdle(api: HistoryKeeperApi): Promise<void> {
  const eventsArrive = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, WATCHER_EVENT_MS));
  await eventsArrive();
  if (await storeIdleOnce(api)) {
    await eventsArrive();
    await storeIdleOnce(api);
  }
}

/**
 * One call of the storage test hook `idle()`, with no wait for watcher events: it starts the armed sweep checks, waits
 * for the store's work, and says whether it found any (true) or the store was idle already (false). Fails when the
 * storage section gives the tests no `idle`.
 */
export async function storeIdleOnce(api: HistoryKeeperApi): Promise<boolean> {
  const storage = api.test?.storage as { readonly idle?: unknown } | undefined;
  const idle = storage?.idle;
  assert.ok(
    typeof idle === 'function',
    "api.test.storage.idle is missing: the tests can't wait for the store's migration and sweep to finish before they put alpha's .history back",
  );
  // Anything but true counts as idle: only a hook that says it found work earns the second round.
  return (await (idle as () => Promise<unknown>).call(storage)) === true;
}
