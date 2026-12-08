// What the writer's operations share: the context they run in, the check against the file before a write, the archive an
// operation leaves behind (computed from the records, not read back), the name rules between entries, and the size of
// the pieces copies move.
import { END_LENGTH, localEntryLength, SIGNATURE, timestampSeconds } from './format';
import type { CentralRecord } from './format';
import { escapeName, foldersAbove, splitPath, tempPathOf } from './names';
import { ArchiveError } from './ports';
import type { ArchiveFiles, ArchiveHandle, ArchiveTunables } from './ports';
import type { ArchiveEntry, ParsedArchive, ReadCaps } from './reader';

/** How many bytes a copy reads, and a rewrite collects before it writes. */
export const COPY_CHUNK = 1024 * 1024;

/** Everything a write needs. */
export interface WriteContext {
  /** Open for writing on `archivePath`. */
  readonly handle: ArchiveHandle;
  readonly files: ArchiveFiles;
  readonly archivePath: string;
  readonly tunables: ArchiveTunables;
  readonly token: () => string;
  /** Called before every write to the archive file. Archives checks its lock here; tests pass a no-op. */
  readonly beforeWrite: () => Promise<void>;
}

/** The dead marker as it sits in the file: the signature of a local header no tool writes, little-endian. */
export const DEAD_MARKER: Uint8Array = (() => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, SIGNATURE.dead, true);
  return bytes;
})();

/** The reader caps that go with the tunables. */
export function readCapsOf(tunables: ArchiveTunables): ReadCaps {
  return {
    maxDirectoryBytes: tunables.readMaxDirectoryBytes,
    maxEntries: tunables.readMaxEntries,
    maxEntryBytes: tunables.readMaxEntryBytes,
  };
}

/**
 * The file as a write expects it. The end record is checked only for an appendable archive: another layout (a comment,
 * zip64) puts it elsewhere or names its directory differently, and there the size alone is checked.
 */
export type FileState = Pick<ParsedArchive, 'fileSize' | 'directoryOffset' | 'appendable'>;

function conflict(ctx: WriteContext, message: string): ArchiveError {
  return new ArchiveError('conflict', ctx.archivePath, message);
}

/** Runs `beforeWrite`, then checks the file is still the one `state` describes. Throws 'conflict' when not. */
export async function guardWrite(ctx: WriteContext, state: FileState): Promise<void> {
  await ctx.beforeWrite();
  const { size } = await ctx.handle.stamp();
  if (size !== state.fileSize) {
    throw conflict(ctx, `The archive has ${size} bytes now, not the ${state.fileSize} it had when it was read`);
  }
  if (state.fileSize === 0 || !state.appendable) {
    return;
  }
  const end = await ctx.handle.read(state.fileSize - END_LENGTH, END_LENGTH);
  const view = new DataView(end.buffer, end.byteOffset, end.byteLength);
  if (end.length !== END_LENGTH || view.getUint32(0, true) !== SIGNATURE.end || view.getUint32(16, true) !== state.directoryOffset) {
    throw conflict(ctx, 'The end of the archive is not the one it had when it was read');
  }
}

/**
 * Throws `full` when a central directory of `directoryBytes` bytes (the records, without the end record) is more than a reader
 * accepts, so the writer never publishes a file its own reader rejects. Called before anything is written.
 */
export function requireDirectoryRoom(ctx: WriteContext, directoryBytes: number): void {
  if (directoryBytes > ctx.tunables.readMaxDirectoryBytes) {
    throw new ArchiveError(
      'full',
      ctx.archivePath,
      `The directory of ${ctx.archivePath} would have ${directoryBytes} bytes, past the ${ctx.tunables.readMaxDirectoryBytes} a reader accepts`,
    );
  }
}

/** Copies the first `size` bytes of the open archive into a new file at `tempPath`, syncs and closes it. The file is deleted when anything fails. */
async function copyToTempFile(ctx: WriteContext, tempPath: string, size: number): Promise<void> {
  const out = await ctx.files.createExclusive(tempPath);
  let closing = false;
  try {
    for (let at = 0; at < size; ) {
      const piece = await ctx.handle.read(at, Math.min(COPY_CHUNK, size - at));
      if (piece.length === 0) {
        throw conflict(ctx, 'The archive got shorter while it was copied');
      }
      await out.write(at, piece);
      at += piece.length;
    }
    await out.sync();
    closing = true;
    await out.close();
  } catch (error) {
    if (!closing) {
      await out.close().catch(() => undefined);
    }
    await ctx.files.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Gives the archive a file of its own: its bytes go to a temp file, which is synced and renamed over the archive's name, and
 * the folder is synced. Another name of the old inode (a hard link an interrupted move left) keeps its bytes, which an in-place
 * write through this name would have changed. `state` is what the archive looks like now. The caller reopens the archive afterwards.
 */
export async function detachArchive(ctx: WriteContext, state: FileState): Promise<void> {
  const tempPath = tempPathOf(ctx.archivePath, ctx.token());
  await copyToTempFile(ctx, tempPath, state.fileSize);
  try {
    await guardWrite(ctx, state);
    await ctx.files.rename(tempPath, ctx.archivePath);
  } catch (error) {
    await ctx.files.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await ctx.files.syncFolder(splitPath(ctx.archivePath).folder);
}

/** Throws when `archive` isn't in our write layout: callers rewrite such an archive first. */
export function requireAppendable(ctx: WriteContext, archive: ParsedArchive): void {
  if (!archive.appendable) {
    throw new Error(`${ctx.archivePath} is not in the layout we write in place; rewrite it first`);
  }
}

/** The entry a reader lists for a record we just wrote: its time as the extended timestamp gives it back. */
function entryOfRecord(record: CentralRecord, name: string): ArchiveEntry {
  return {
    name,
    method: record.method === 0 ? 0 : 8,
    crc32: record.crc32,
    compressedSize: record.compressedSize,
    size: record.size,
    offset: record.offset,
    mtimeMs: timestampSeconds(record.mtimeMs) * 1000,
  };
}

/** What an operation changed in the directory, and where the new directory and end record now sit. */
export interface DirectoryChange {
  readonly removed: readonly CentralRecord[];
  readonly added: readonly CentralRecord[];
  readonly directoryOffset: number;
  /** The directory and the end record together, as written. */
  readonly directory: Uint8Array;
}

/** What the base's lists keep when `removed` goes: the records themselves, the entries of their names, and the skipped ones not named by them. */
function keptAfterRemoval(base: ParsedArchive, removed: readonly CentralRecord[]): Pick<ParsedArchive, 'records' | 'entries' | 'skipped'> {
  const gone = new Set(removed);
  const goneNames = new Set(removed.flatMap((r) => (r.name === undefined ? [] : [r.name])));
  const goneRaw = new Set(removed.map((r) => escapeName(r.rawName)));
  return {
    records: base.records.filter((r) => !gone.has(r)),
    entries: base.entries.filter((e) => !goneNames.has(e.name)),
    skipped: base.skipped.filter((s) => !goneRaw.has(s.rawName)),
  };
}

/** The archive after a change, as a fresh read would give it. Dead markers don't change what a read sees. */
export function archiveAfter(base: ParsedArchive, change: DirectoryChange): ParsedArchive {
  const added = change.added.flatMap((r) => (r.name === undefined ? [] : [entryOfRecord(r, r.name)]));
  // The base's live bytes are the sum of localEntryLength over its records, so only the change is counted.
  let liveBytes = base.liveBytes;
  for (const record of change.removed) {
    liveBytes -= localEntryLength(record);
  }
  for (const record of change.added) {
    liveBytes += localEntryLength(record);
  }
  const unaccounted = change.directoryOffset - base.dataStart - liveBytes;
  // A plain append, the usual case, leaves the base's lists as they are and adds to their ends.
  const kept = change.removed.length === 0 ? undefined : keptAfterRemoval(base, change.removed);
  const records = kept === undefined ? base.records.concat(change.added) : [...kept.records, ...change.added];
  const directoryBytes = change.directory.length;
  const fileSize = change.directoryOffset + directoryBytes;
  return {
    records,
    entries: kept === undefined ? base.entries.concat(added) : [...kept.entries, ...added],
    skipped: kept === undefined ? base.skipped : kept.skipped,
    fileSize,
    dataStart: base.dataStart,
    directoryOffset: change.directoryOffset,
    directorySize: directoryBytes - END_LENGTH,
    // The directory and the end record as encoded run to the end of the file, so they are the region a fresh read would give.
    directoryRegion: { offset: change.directoryOffset, bytes: change.directory },
    appendable: true,
    foreignLayout: false,
    liveBytes,
    deadBytes: Math.max(0, unaccounted),
  };
}

/** Names that coexist in one archive: a name may not be a folder another name sits in, or the other way round. */
export class NameSpace {
  private readonly names = new Set<string>();
  private readonly folders = new Set<string>();

  /** Whether exactly this name is in the space. */
  has(name: string): boolean {
    return this.names.has(name);
  }

  add(name: string): void {
    this.names.add(name);
    for (const folder of foldersAbove(name)) {
      this.folders.add(folder);
    }
  }

  /** Whether `name` is a folder of a name in the space, or one of its folders is a name in it. */
  clashes(name: string): boolean {
    return this.folders.has(name) || foldersAbove(name).some((folder) => this.names.has(folder));
  }
}
