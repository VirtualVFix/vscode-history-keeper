// Plain files that a conversion places before it removes what they came from (HK-31), the syncs that make a copy found
// at the destination durable before its source goes (HK-31), and the exclusive publication of a plain file at its exact
// name (HK-01). Nothing here imports `vscode`.
import { randomBytes } from 'node:crypto';
import type { PlatformPath } from 'node:path';
import { ArchiveError } from '../archive/ports';
import { isInside } from './layout';
import { tempFileName } from './names';
import { sameBytes } from './rules';
import { deleteIfFile } from './safeDelete';
import type { FolderDeps } from './versionFolder';

/** Errors of a hard link that mean the volume has no hard links, so the file is created at its name instead. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'ENOSYS']);

/** The errno code of a Node error, or of the error it wraps (a port error keeps the Node error as its `cause`). */
export function errnoOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return 'cause' in error ? errnoOf(error.cause) : undefined;
}

/** `from` and each folder above it up to `root`, `root` included, deepest first. Only `root` when `from` is not inside it. */
function folderChain(path: PlatformPath, from: string, root: string): string[] {
  const chain: string[] = [];
  let current = from;
  while (current !== root && isInside(current, root, path)) {
    chain.push(current);
    current = path.dirname(current);
  }
  chain.push(root);
  return chain;
}

/** Adds to `folders` the folder that holds `filePath` and each folder above it up to `root`, for `syncFolders`. */
export function addFoldersUpToRoot(folders: Set<string>, path: PlatformPath, filePath: string, root: string): void {
  for (const folder of folderChain(path, path.dirname(filePath), root)) {
    folders.add(folder);
  }
}

/** Flushes the bytes of the plain version at `versionPath`, then those of its sidecar at `sidecarPath` when it has one. */
export async function syncPlainPair(deps: FolderDeps, versionPath: string, sidecarPath: string | undefined): Promise<void> {
  await deps.fs.syncFile(versionPath);
  if (sidecarPath !== undefined) {
    await deps.fs.syncFile(sidecarPath);
  }
}

/**
 * Syncs each of `folders` once, the deepest first, so a name made in a new folder is durable before the folder's own name is.
 * The first failure rejects and the folders after it are not synced: the caller keeps what it would have removed.
 */
export async function syncFolders(deps: FolderDeps, folders: Iterable<string>): Promise<void> {
  const depth = (folder: string): number => folder.split(deps.path.sep).length;
  for (const folder of [...new Set(folders)].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1))) {
    await deps.fs.syncFolder(folder);
  }
}

/**
 * Runs a flush of the plain file port. Its Node error becomes an `io` archive error that names `flushedPath`, so a step
 * that can't flush keeps what it would have removed and says so, like one that can't write an archive, instead of failing
 * as a bug.
 */
export async function flushed(flushedPath: string, flush: () => Promise<void>): Promise<void> {
  try {
    await flush();
  } catch (error) {
    if (error instanceof ArchiveError) {
      throw error;
    }
    throw new ArchiveError('io', flushedPath, `Couldn't flush ${flushedPath}: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

/**
 * `syncFolders`, with a failure named after the folder it came from (Node's error carries no path) as an `io` archive
 * error. The first failure stops the rest: the caller keeps what it would have removed.
 */
export async function syncFoldersNamed(deps: FolderDeps, folders: Iterable<string>): Promise<void> {
  const depth = (folder: string): number => folder.split(deps.path.sep).length;
  for (const folder of [...new Set(folders)].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1))) {
    await flushed(folder, () => deps.fs.syncFolder(folder));
  }
}

/**
 * Makes the archive at `archivePath` durable before anything is claimed or deleted because it holds a copy that this hold
 * may not have written (HK-31): its bytes, then its folder and each folder above it up to `root`. A copy can be visible
 * and still not on the disk: an earlier hold may have been cut short before its folder sync, or that sync failed and so
 * did the removal of its file. `bytesSynced` skips the file's flush when the caller's own write just flushed it. A
 * failure rejects with an `io` archive error and nothing after it runs.
 */
export async function syncArchiveUpToRoot(deps: FolderDeps, archivePath: string, root: string, bytesSynced = false): Promise<void> {
  if (!bytesSynced) {
    await flushed(archivePath, () => deps.fs.syncFile(archivePath));
  }
  const folders = new Set<string>();
  addFoldersUpToRoot(folders, deps.path, archivePath, root);
  await syncFoldersNamed(deps, folders);
}

/**
 * Makes the plain copy at `filePath` (and the label at `sidecarPath`, when given) durable before a source is deleted
 * because the copy holds the same bytes (HK-31): the files' bytes, then their folder and each folder above it up to
 * `root`. Undefined when that worked; else why the source stays, for the move's "Left ... where it is" line.
 */
export async function confirmPlainCopy(deps: FolderDeps, filePath: string, sidecarPath: string | undefined, root: string): Promise<string | undefined> {
  try {
    await syncPlainPair(deps, filePath, sidecarPath);
    const folders = new Set<string>();
    addFoldersUpToRoot(folders, deps.path, filePath, root);
    await syncFolders(deps, folders);
    return undefined;
  } catch (error) {
    return `${filePath} holds the same bytes, but it couldn't be flushed to disk (${error instanceof Error ? error.message : String(error)}).`;
  }
}

/**
 * Puts `data` at `to` only where nothing is, bound to that exact name: writes it to a staged name that only this call owns,
 * flushes it, and gives it the name `to` with a hard link, which fails when anything (a file, a folder, a link) is there and
 * never goes into a folder. Where the volume has no hard links (EPERM, ENOTSUP, ENOSYS), `to` is created exclusively with the
 * bytes instead and flushed; when that create or flush fails, the file this call created is deleted again (when it is still
 * ours), so only a crash leaves a partial file at `to`. The staged name is deleted either way. Returns 'taken', with nothing
 * changed at `to`, when something is there; any other failure is rethrown. Unlike `placeNew`, there is no gap between a
 * check and the publish.
 */
export async function publishNew(deps: FolderDeps, to: string, data: Uint8Array): Promise<'placed' | 'taken'> {
  const { fs, path } = deps;
  const staged = path.join(path.dirname(to), tempFileName(path.basename(to), randomBytes(4).toString('hex')));
  try {
    await fs.writeFile(staged, data);
    await fs.syncFile(staged);
    return await bindName(deps, staged, to, data);
  } finally {
    await deleteIfFile(deps, staged).catch(() => undefined);
  }
}

/** Gives the flushed file at `staged` the name `to`, by a link or, where there are none, by an exclusive create. */
async function bindName(deps: FolderDeps, staged: string, to: string, data: Uint8Array): Promise<'placed' | 'taken'> {
  const { fs } = deps;
  try {
    await fs.linkNew(staged, to);
    return 'placed';
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'EEXIST') {
      return 'taken';
    }
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) {
      throw error;
    }
  }
  try {
    await fs.createNew(to, data);
  } catch (error) {
    if (errnoOf(error) === 'EEXIST') {
      return 'taken';
    }
    await removeIfOurs(deps, to, data);
    throw error;
  }
  try {
    await fs.syncFile(to);
  } catch (error) {
    await removeIfOurs(deps, to, data);
    throw error;
  }
  return 'placed';
}

/**
 * Deletes the file at `to` after a failed exclusive create or flush, so no partial or unflushed file stays at the final name
 * (the next Unpack would see another version there and refuse). Only a file that is still ours goes: its bytes are `data` or
 * the start of it. Anything else, or a file that can't be read or deleted, stays, with a debug line. Never rejects, so the
 * error that got us here is the one the caller sees.
 */
async function removeIfOurs(deps: FolderDeps, to: string, data: Uint8Array): Promise<void> {
  const { fs, log } = deps;
  try {
    const found = await fs.readFile(to);
    if (found.byteLength > data.byteLength || !sameBytes(found, data.subarray(0, found.byteLength))) {
      log.debug(`Left ${to} where it is: it is not the file a failed write of it created.`);
      return;
    }
    await fs.deleteFile(to);
  } catch (error) {
    // A create that failed at open made nothing: there is no file to remove, and nothing to say.
    const code = errnoOf(error);
    if (code === 'ENOENT' || code === 'FileNotFound') {
      return;
    }
    log.debug(`Left ${to} where it is: it could not be checked or deleted after a failed write (${error instanceof Error ? error.message : String(error)}).`);
  }
}
