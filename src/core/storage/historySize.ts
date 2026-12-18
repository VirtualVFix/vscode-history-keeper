// What a project's history weighs, for `storage.maxSizeMB`: from folder listings, stats and zip directories alone, so a
// measure reads no entry and no sidecar. No `vscode` import.
import type { PlatformPath } from 'node:path';
import { META_SUFFIX, type VersionMeta } from '../../model';
import type { ArchiveStore } from './archiveStore';
import type { HistoryFileSystem, ListedEntryType } from './fileSystem';
import { parseVersionFileName } from './names';
import { needsSidecar, serializeSidecar } from './sidecar';

/** `storage.maxSizeMB` counts megabytes of 1024 x 1024 bytes, as `maxFileSizeMB` does. */
export const BYTES_PER_MB = 1024 * 1024;

/** How many folder levels below a storage root a size measure reads, as many as a listing of versions does. */
const MEASURE_DEPTH = 64;

/** Stats started together: a folder of thousands of versions doesn't start thousands of them at once. */
const STAT_BATCH = 32;

/** What an archived version adds to its archive beyond its data: a local header and a central record, without the name. */
const ARCHIVE_ENTRY_OVERHEAD = 94;

/** The size of one storage root: live bytes (what a compaction leaves) and bytes on disk. */
export interface RootSize {
  readonly root: string;
  readonly live: number;
  readonly disk: number;
}

/** What a measure reads through. Without an archive store a root's zips count nothing. */
export interface SizeDeps {
  readonly fs: HistoryFileSystem;
  readonly path: PlatformPath;
  readonly archiveStore: Pick<ArchiveStore, 'sizeOfArchives'> | undefined;
}

/** The sum of one size of `sizes`. */
export function sumOf(sizes: readonly RootSize[], which: 'live' | 'disk'): number {
  return sizes.reduce((sum, size) => sum + size[which], 0);
}

/** Says that the measure should stop: asked before each folder, each batch of stats and each zip. */
export type StopCheck = () => boolean;

/**
 * The size of each of `roots`: its plain version files and their sidecars, plus its zips. Undefined when `stopped` says so
 * at one of its steps: the measure ends there, with no size to trust. A folder that is gone when it is listed (ENOENT,
 * ENOTDIR) counts as empty and is passed to `onGone`.
 */
export async function measureRootSizes(
  deps: SizeDeps,
  roots: readonly string[],
  stopped: StopCheck = () => false,
  onGone: (folder: string) => void = () => undefined,
): Promise<RootSize[] | undefined> {
  const sizes: RootSize[] = [];
  for (const root of roots) {
    const plain = await plainBytesUnder(deps, root, stopped, onGone);
    if (plain === undefined || stopped()) {
      return undefined;
    }
    const zips = deps.archiveStore === undefined ? { live: 0, disk: 0 } : await deps.archiveStore.sizeOfArchives(root, stopped);
    if (zips === undefined) {
      return undefined;
    }
    sizes.push({ root, live: plain + zips.live, disk: plain + zips.disk });
  }
  return sizes;
}

/** Whether `error` says the folder is no more there, or no more a folder: another save pruned it, or a cleanup took it. */
function isGoneFolder(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/**
 * The entries of `folder`; none for a folder that is gone (`onGone` hears of it). A walk that began before a prune or a
 * cleanup finds such folders, and they weigh nothing. Any other failure is the caller's.
 */
async function listFolder(deps: SizeDeps, folder: string, onGone: (folder: string) => void): Promise<readonly (readonly [string, ListedEntryType])[]> {
  try {
    return await deps.fs.readDirectory(folder);
  } catch (error) {
    if (!isGoneFolder(error)) {
      throw error;
    }
    onGone(folder);
    return [];
  }
}

/** The bytes of the plain version files under `root` and of their sidecars, folder by folder. Undefined once `stopped`. */
async function plainBytesUnder(deps: SizeDeps, root: string, stopped: StopCheck, onGone: (folder: string) => void): Promise<number | undefined> {
  let total = 0;
  const pending = [{ dir: root, depth: 0 }];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    if (stopped()) {
      return undefined;
    }
    const { dir, depth } = folder;
    const entries = await listFolder(deps, dir, onGone);
    const names = new Set(entries.map(([name]) => name));
    const files: string[] = [];
    for (const [name, type] of entries) {
      if (type === 'directory') {
        if (depth < MEASURE_DEPTH) {
          pending.push({ dir: deps.path.join(dir, name), depth: depth + 1 });
        }
      } else if (type === 'file' && parseVersionFileName(name) !== undefined) {
        files.push(deps.path.join(dir, name));
        if (names.has(name + META_SUFFIX)) {
          files.push(deps.path.join(dir, name + META_SUFFIX));
        }
      }
    }
    const bytes = await bytesOfFiles(deps.fs, files, stopped);
    if (bytes === undefined) {
      return undefined;
    }
    total += bytes;
  }
  return total;
}

/** The summed sizes of `filePaths`, `STAT_BATCH` stats at a time. Undefined once `stopped`. */
async function bytesOfFiles(fs: HistoryFileSystem, filePaths: readonly string[], stopped: StopCheck): Promise<number | undefined> {
  let total = 0;
  for (let at = 0; at < filePaths.length; at += STAT_BATCH) {
    if (stopped()) {
      return undefined;
    }
    const sizes = await Promise.all(filePaths.slice(at, at + STAT_BATCH).map((filePath) => fileBytes(fs, filePath)));
    total += sizes.reduce((sum, bytes) => sum + bytes, 0);
  }
  return total;
}

/** The size of the file at `filePath`, 0 for anything else. */
async function fileBytes(fs: HistoryFileSystem, filePath: string): Promise<number> {
  const stat = await fs.stat(filePath);
  return stat?.type === 'file' ? stat.size : 0;
}

/** What a stat said of a file: its size and mtime, which tell a later look whether another program replaced it. */
export interface PlainStamp {
  readonly size: number;
  readonly mtime: number;
}

/** A plain version as a listing found it: the bytes removing it frees, and the stamps of its file and its sidecar (none when missing). */
export interface PlainStats {
  readonly bytes: number;
  readonly file: PlainStamp | undefined;
  readonly sidecar: PlainStamp | undefined;
}

/** The stamp of the file at `filePath`, undefined for anything else. */
async function stampOf(fs: HistoryFileSystem, filePath: string): Promise<PlainStamp | undefined> {
  const stat = await fs.stat(filePath);
  return stat?.type === 'file' ? { size: stat.size, mtime: stat.mtime } : undefined;
}

/** What the plain versions at `versionPaths` weigh and how their files looked, `STAT_BATCH` versions at a time. */
export async function plainVersionStats(fs: HistoryFileSystem, versionPaths: readonly string[]): Promise<PlainStats[]> {
  const stats: PlainStats[] = [];
  for (let at = 0; at < versionPaths.length; at += STAT_BATCH) {
    const batch = versionPaths.slice(at, at + STAT_BATCH);
    stats.push(
      ...(await Promise.all(
        batch.map(async (versionPath): Promise<PlainStats> => {
          const file = await stampOf(fs, versionPath);
          const sidecar = await stampOf(fs, versionPath + META_SUFFIX);
          return { bytes: (file?.size ?? 0) + (sidecar?.size ?? 0), file, sidecar };
        }),
      )),
    );
  }
  return stats;
}

/** The bytes removing the plain versions at `versionPaths` frees, each its file and its sidecar, `STAT_BATCH` versions at a time. */
export async function plainVersionBytes(fs: HistoryFileSystem, versionPaths: readonly string[]): Promise<number[]> {
  return (await plainVersionStats(fs, versionPaths)).map((stats) => stats.bytes);
}

/**
 * What a save adds to its storage root: the content, the sidecar when there is one, and for an archived version
 * (`entryName` given) the headers and names of its entries. A little over the truth, never under, so a root's known size
 * never lags behind the disk.
 */
export function writtenFootprint(content: Uint8Array, meta: VersionMeta, entryName: string | undefined): number {
  const sidecar = needsSidecar(meta.kind, meta.note, meta.source) ? Buffer.byteLength(serializeSidecar(meta), 'utf8') : 0;
  if (entryName === undefined) {
    return content.byteLength + sidecar;
  }
  const entries = sidecar > 0 ? 2 : 1;
  // Each entry's name is written twice, in its local header and its central record; the sidecar's name is a little longer.
  const headers = entries * (ARCHIVE_ENTRY_OVERHEAD + 2 * (Buffer.byteLength(entryName, 'utf8') + META_SUFFIX.length));
  return content.byteLength + sidecar + headers;
}
