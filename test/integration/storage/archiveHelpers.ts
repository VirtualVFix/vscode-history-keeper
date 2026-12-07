// Monthly archives as the integration tests see them: whether a version path runs through an archive file, the archive's
// entries read straight from disk with the archive layer (not through the store), the version texts of a file on disk in
// both layouts, and the store's log lines.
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
  const storage = api.test?.storage as { readonly logged?: unknown } | undefined;
  const hooks = api.test?.hooks as { readonly logged?: unknown } | undefined;
  const lines = (value: unknown): string[] => (Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string') : []);
  assert.ok(
    storage !== undefined && Array.isArray(storage.logged),
    "api.test.storage.logged is missing: the store's log lines can't be read by the tests",
  );
  return [...lines(storage.logged), ...lines(hooks?.logged)];
}
