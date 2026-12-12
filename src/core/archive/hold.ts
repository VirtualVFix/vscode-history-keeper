// One lock hold on one archive, the writer a task of `Archives.update` gets, and the directory cache both reads and holds
// share. A hold opens the archive by path under the lock, loads its directory (rebuilt when torn), checks before every
// write that the lock and the path are still ours, and after the task that the path still leads to the file it wrote.
import type { Log, RecorderSource } from '../../contracts';
import type { NewEntry } from './format';
import { ArchiveLock } from './lock';
import type { LockWaitLimit } from './lock';
import { splitPath } from './names';
import { ArchiveError } from './ports';
import type { ArchiveErrorKind, ArchiveFiles, ArchiveHandle, ArchiveHost, ArchiveTunables, FileStamp } from './ports';
import { emptyArchive, readArchive, readEntryData } from './reader';
import type { ParsedArchive } from './reader';
import { recoverArchive } from './recovery';
import type { RecoveryReport } from './recovery';
import { detachArchive, readCapsOf } from './writeSupport';
import type { FileState, WriteContext } from './writeSupport';
import { appendEntries, appendResultOf, dropEntries, planAppend, rewriteArchive } from './writer';
import type { AppendResult, OnExisting, RewritePlan } from './writer';

/**
 * A parsed archive with the stamp of the file it was read from. `full`: at or past `maxEntries` or `maxBytes`, or holding
 * records another tool wrote that a rewrite keeps as they are and that can't be appended to in place.
 */
export type ArchiveDirectory = ParsedArchive & { readonly stamp: FileStamp; readonly full: boolean };

/** What a task of `update` works with. Valid only while the task runs. */
export interface ArchiveWriter {
  /** The archive as this hold last saw it: re-read after every write below. */
  readonly directory: ArchiveDirectory;
  /** Throws `unreadable` for a name that isn't in the directory, or an entry that doesn't read. */
  readEntry(name: string): Promise<Uint8Array>;
  /**
   * Writes the items and the new directory in one go. Throws `full` (too many entries or bytes, or a directory a reader
   * would reject), `tooLarge`, `nameTaken` or `badName` before writing anything. An append with nothing to write (an empty list, or `keepIfSame` keeping every item) writes nothing and is never `full`.
   */
  append(items: readonly NewEntry[], onExisting: OnExisting): Promise<AppendResult>;
  /**
   * Removes entries by name, directory first and dead markers after; an archive outside our layout is rewritten instead.
   * Names the archive doesn't hold are ignored, and a drop of only such names (or of none) writes nothing.
   */
  drop(names: readonly string[]): Promise<void>;
  /** Writes a new archive to a temp file and renames it over the old one. */
  rewrite(plan: RewritePlan): Promise<void>;
  /** Deletes the archive file, under the lock. */
  deleteArchive(): Promise<void>;
}

/** How many archives' directories are kept: a full month holds a few MB of parsed records. */
const CACHE_LIMIT = 16;

/** The stamp of a hold that has no file open yet, or whose file it deleted. */
const NO_STAMP: FileStamp = { dev: 0n, ino: 0n, size: 0, mtimeMs: 0, links: 0 };

/** Does nothing: the handler for a rejection that doesn't matter. */
export function noop(): void {
  return undefined;
}

/** A parsed archive as a directory: with the stamp it was read at, and whether it is full under `tunables`. */
export function asDirectory(archive: ParsedArchive, stamp: FileStamp, tunables: ArchiveTunables): ArchiveDirectory {
  const atCapacity = archive.records.length >= tunables.maxEntries || archive.fileSize >= tunables.maxBytes;
  return { ...archive, stamp, full: atCapacity || archive.foreignLayout };
}

/** Same file, same bytes as far as a stamp can tell. */
export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Same inode on the same device, whatever happened to its contents. */
function sameFile(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** A port or Node error as the layer's one error, with the original as its cause. */
function asArchiveError(archivePath: string, error: unknown): ArchiveError {
  if (error instanceof ArchiveError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new ArchiveError('io', archivePath, `File error on ${archivePath}: ${detail}`, error);
}

/** Runs port work and lets only `ArchiveError`s out. */
export async function viaPort<T>(archivePath: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw asArchiveError(archivePath, error);
  }
}

/** Whether `error` is an `ArchiveError` of one of `kinds`. */
export function isKind(error: unknown, ...kinds: ArchiveErrorKind[]): error is ArchiveError {
  return error instanceof ArchiveError && kinds.includes(error.kind);
}

/** Closes a handle, if any, and ignores a failure: the file is done with either way. */
export async function closeQuietly(handle: ArchiveHandle | undefined): Promise<void> {
  await handle?.close().catch(noop);
}

/**
 * Directories of recently used archives, by path. Valid while the file's stamp is the one they were read at. A directory
 * carries its `directoryRegion`, which a lock holder compares with the file before it trusts the entry.
 */
export class DirectoryCache {
  private readonly byPath = new Map<string, ArchiveDirectory>();

  /** The cached directory when its stamp is exactly `stamp`. Enough for a lock-free read, which re-reads on a mismatch. */
  get(path: string, stamp: FileStamp): ArchiveDirectory | undefined {
    const found = this.byPath.get(path);
    if (found === undefined || !sameStamp(found.stamp, stamp)) {
      return undefined;
    }
    // Moved to the end of the map, which keeps it in order of use.
    this.byPath.delete(path);
    this.byPath.set(path, found);
    return found;
  }

  /** Keeps `directory` for `path`, and lets the least recently used go past `CACHE_LIMIT`. */
  set(path: string, directory: ArchiveDirectory): void {
    this.byPath.delete(path);
    this.byPath.set(path, directory);
    for (const oldest of this.byPath.keys()) {
      if (this.byPath.size <= CACHE_LIMIT) {
        break;
      }
      this.byPath.delete(oldest);
    }
  }

  /** Drops what is kept for `path`. */
  forget(path: string): void {
    this.byPath.delete(path);
  }
}

/**
 * Whether the file still holds the directory region `directory` cached, from the directory offset to the end of the file.
 * A same-size write under the same stamp (a file system's mtime is coarser than the time between two writes) can't pass:
 * it can change any record, and the region holds them all with the end record. One read. A directory without a region (it was
 * over the read cap), or one whose region stops short of the end of the file `stamp` describes, is never trusted.
 */
async function directoryUnchanged(handle: ArchiveHandle, directory: ArchiveDirectory, stamp: FileStamp): Promise<boolean> {
  if (directory.directoryRegion === undefined) {
    return false;
  }
  const { offset, bytes } = directory.directoryRegion;
  if (offset + bytes.length !== stamp.size) {
    return false;
  }
  if (bytes.length === 0) {
    // An empty file: the stamp's size 0 already says everything.
    return true;
  }
  const now = await handle.read(offset, bytes.length);
  return now.length === bytes.length && Buffer.compare(now, bytes) === 0;
}

/** What a hold needs from the `Archives` that starts it. */
export interface HoldEnv {
  readonly files: ArchiveFiles;
  readonly host: ArchiveHost;
  readonly log: Log;
  readonly tunables: ArchiveTunables;
  readonly cache: DirectoryCache;
  /** The shared end of every lock wait of the `Archives`, which its owner can bring forward while waits run. */
  readonly lockLimit: LockWaitLimit;
  /** Logs a recovery and tells `onRecovered`. */
  announce(report: RecoveryReport): void;
  /** Told the archive each time a lock another live owner holds makes a hold wait. */
  readonly onLockBusy?: (archivePath: string) => void;
  /** Told how long each lock wait and each archive rewrite took, while metrics are on. */
  readonly metrics?: RecorderSource;
}

/** One lock hold on one archive: the writer a task gets, and the checks around it. */
export class Hold implements ArchiveWriter {
  /** What the hold's recovery found, when the archive was torn. */
  recovery: RecoveryReport | undefined;
  private handle: ArchiveHandle | undefined;
  private current: ArchiveDirectory;
  private live = true;
  /** The archive was missing when this hold opened it, so the empty file it may leave is its own. */
  private createdHere = false;
  /** The folder was synced after the file this hold created got its first bytes (or a rewrite renamed it into place). */
  private nameDurable = false;

  private constructor(
    private readonly env: HoldEnv,
    private readonly archivePath: string,
    private readonly lock: ArchiveLock,
  ) {
    this.current = asDirectory(emptyArchive(), NO_STAMP, env.tunables);
  }

  /** Takes the lock. Throws `lockTimeout` when it can't, by `lockWaitMs` or where the env's `lockLimit` ends. */
  static async begin(env: HoldEnv, archivePath: string): Promise<Hold> {
    const { files, host, tunables, log, lockLimit, onLockBusy } = env;
    const recorder = env.metrics?.();
    const waitStarted = recorder?.now();
    let lock: ArchiveLock;
    try {
      lock = await viaPort(archivePath, () => ArchiveLock.acquire({ files, host, tunables, log, ...(onLockBusy === undefined ? {} : { onLockBusy }) }, archivePath, lockLimit));
    } finally {
      if (recorder !== undefined && waitStarted !== undefined) {
        recorder.lockWaited(recorder.now() - waitStarted);
      }
    }
    return new Hold(env, archivePath, lock);
  }

  get directory(): ArchiveDirectory {
    this.assertLive();
    return this.current;
  }

  /** Opens the archive by path, creating an empty file when it is missing, and loads its directory. */
  async open(): Promise<void> {
    await viaPort(this.archivePath, () => this.openFile());
  }

  async readEntry(name: string): Promise<Uint8Array> {
    this.assertLive();
    const entry = this.current.entries.find((e) => e.name === name);
    const handle = this.handle;
    if (entry === undefined || handle === undefined) {
      throw new ArchiveError('unreadable', this.archivePath, `${name} is not in ${this.archivePath}`);
    }
    return viaPort(this.archivePath, () => readEntryData(handle, this.current, entry, readCapsOf(this.env.tunables)));
  }

  async append(items: readonly NewEntry[], onExisting: OnExisting): Promise<AppendResult> {
    this.assertLive();
    // Planned first: an append that writes nothing needs no rewrite and can't be 'full'.
    const before = this.current;
    const planned = await this.write((ctx) => planAppend(ctx, before, items, onExisting));
    if (planned.toWrite.length === 0) {
      return appendResultOf(planned);
    }
    // A rewrite can't fix an archive whose directory already says so, so it is not run just to find out.
    if (!this.current.foreignLayout) {
      await this.normalize();
    }
    if (!this.current.appendable) {
      throw new ArchiveError(
        'full',
        this.archivePath,
        `${this.archivePath} holds records another tool wrote (a data descriptor or zip64 fields) that can't be appended to in place`,
      );
    }
    // The plan was made against `before`: after a rewrite the records are new ones, so the append plans again.
    const reusable = this.current === before ? planned : undefined;
    await this.detachShared();
    return this.write(async (ctx) => {
      const done = await appendEntries(ctx, this.current, items, onExisting, reusable);
      await this.settle(ctx.handle, done.archive);
      await this.publishName(ctx.handle);
      return done.result;
    });
  }

  async drop(names: readonly string[]): Promise<void> {
    this.assertLive();
    // Names the archive doesn't hold change nothing, whatever its layout.
    if (!this.holdsAnyOf(names)) {
      return;
    }
    // A drop goes through a rewrite when the archive can't take in-place writes: it normalizes what it can and replaces the file.
    if (!this.current.appendable) {
      await this.rewriteWith({ drop: names });
      return;
    }
    await this.detachShared();
    await this.write(async (ctx) => {
      await this.settle(ctx.handle, await dropEntries(ctx, this.current, names));
    });
  }

  async rewrite(plan: RewritePlan): Promise<void> {
    this.assertLive();
    await this.rewriteWith(plan);
  }

  async deleteArchive(): Promise<void> {
    this.assertLive();
    await this.write(async (ctx) => {
      await ctx.beforeWrite();
      await this.env.files.unlink(this.archivePath);
      // The handle is on the unlinked file now. A later write in this task opens a new one.
      this.handle = undefined;
      await closeQuietly(ctx.handle);
      this.current = asDirectory(emptyArchive(), NO_STAMP, this.env.tunables);
      this.env.cache.forget(this.archivePath);
    });
  }

  /** After the task: the path must still lead to the file we wrote, else `moved`. An empty file this hold created is removed. */
  async finish(): Promise<void> {
    await viaPort(this.archivePath, async () => {
      if (this.handle === undefined) {
        return;
      }
      const mine = await this.ownedStamp(this.handle);
      if (mine === undefined) {
        throw new ArchiveError('moved', this.archivePath, `${this.archivePath} leads to another file than the one this update wrote`);
      }
      if (mine.size > 0) {
        this.env.cache.set(this.archivePath, this.current);
      } else if (this.createdHere) {
        await this.removeEmptyFile();
      }
    });
  }

  /** After a failed task: removes the empty file this hold created, and only that one. Never throws. */
  async discardEmptyFile(): Promise<void> {
    try {
      const mine = this.handle === undefined || !this.createdHere ? undefined : await this.ownedStamp(this.handle);
      if (mine?.size === 0) {
        await this.removeEmptyFile();
      }
    } catch (error) {
      this.env.log.debug(`Could not remove the empty file ${this.archivePath}: ${String(error)}`);
    }
  }

  /** Retires the writer, closes the file and releases the lock. Never throws. */
  async end(): Promise<void> {
    this.live = false;
    await closeQuietly(this.handle);
    this.handle = undefined;
    await this.lock.release();
  }

  private holdsAnyOf(names: readonly string[]): boolean {
    const wanted = new Set(names);
    return this.current.records.some((r) => r.name !== undefined && wanted.has(r.name));
  }

  private assertLive(): void {
    if (!this.live) {
      throw new Error('The writer of an update is only valid while its task runs.');
    }
  }

  private async openFile(): Promise<void> {
    // Under the lock, a missing path means opening it creates the file: that one is ours to remove if it stays empty.
    if ((await this.env.files.stamp(this.archivePath)) === undefined) {
      this.createdHere = true;
    }
    const handle = await this.env.files.openWrite(this.archivePath);
    this.handle = handle;
    this.current = await this.loadDirectory(handle);
  }

  /** The directory from the cache when the stamp matches and the file's directory region is the cached one, else from the file; a torn one is rebuilt first. */
  private async loadDirectory(handle: ArchiveHandle): Promise<ArchiveDirectory> {
    const { cache, tunables } = this.env;
    const stamp = await handle.stamp();
    const cached = cache.get(this.archivePath, stamp);
    if (cached !== undefined && (await directoryUnchanged(handle, cached, stamp))) {
      return cached;
    }
    try {
      return asDirectory(await readArchive(handle, readCapsOf(tunables)), stamp, tunables);
    } catch (error) {
      if (!isKind(error, 'broken')) {
        throw error;
      }
      return this.recoverDirectory(handle);
    }
  }

  private async recoverDirectory(opened: ArchiveHandle): Promise<ArchiveDirectory> {
    const { size } = await opened.stamp();
    // A recovery truncates the file in place, so a torn file with another name goes to an inode of its own first.
    const handle = await this.detachedIfShared(opened, { fileSize: size, directoryOffset: 0, appendable: false });
    const { archive, report } = await recoverArchive(this.context(handle));
    this.recovery = report;
    this.env.announce(report);
    return asDirectory(archive, await handle.stamp(), this.env.tunables);
  }

  /**
   * The handle itself when its file has one name; else the file is copied to an inode of its own under the archive's name
   * (see `detachArchive`) and the hold goes on with a new handle on that copy.
   */
  private async detachedIfShared(handle: ArchiveHandle, state: FileState): Promise<ArchiveHandle> {
    if ((await handle.stamp()).links <= 1) {
      return handle;
    }
    await detachArchive(this.context(handle), state);
    this.handle = undefined;
    await closeQuietly(handle);
    const fresh = await this.env.files.openWrite(this.archivePath);
    this.handle = fresh;
    return fresh;
  }

  /** Before an in-place write: an archive whose inode has another name is detached, and the directory takes the new file's stamp. */
  private async detachShared(): Promise<void> {
    const handle = this.handle;
    if (handle === undefined) {
      return;
    }
    const fresh = await viaPort(this.archivePath, () => this.detachedIfShared(handle, this.current));
    if (fresh !== handle) {
      // The bytes are the same, so the parsed directory still describes them.
      this.current = { ...this.current, stamp: await viaPort(this.archivePath, () => fresh.stamp()) };
    }
  }

  /**
   * After the first write into a file this hold created: syncs the archive's folder, so the name is durable before the task
   * goes on (it may claim and delete plain files right after). When that fails the file is removed, so a retry creates and
   * syncs it again, and the error comes out: the task's claim never runs.
   */
  private async publishName(handle: ArchiveHandle): Promise<void> {
    if (!this.createdHere || this.nameDurable) {
      return;
    }
    try {
      await this.env.files.syncFolder(splitPath(this.archivePath).folder);
    } catch (error) {
      await this.removeUnpublished(handle);
      throw error;
    }
    this.nameDurable = true;
  }

  /** Deletes the file this hold created when its name couldn't be made durable. Never throws. */
  private async removeUnpublished(handle: ArchiveHandle): Promise<void> {
    try {
      if ((await this.ownedStamp(handle)) !== undefined) {
        await this.removeEmptyFile();
      }
    } catch (error) {
      this.env.log.debug(`Could not remove the unpublished file ${this.archivePath}: ${String(error)}`);
    }
  }

  private context(handle: ArchiveHandle): WriteContext {
    const { files, host, tunables } = this.env;
    return {
      handle,
      files,
      archivePath: this.archivePath,
      tunables,
      token: () => host.token(),
      beforeWrite: () => this.beforeWrite(handle),
    };
  }

  /** Runs before every write to the archive: the lock is still ours and the path still leads to the open file. */
  private async beforeWrite(handle: ArchiveHandle): Promise<void> {
    await this.lock.assertHeld();
    if ((await this.ownedStamp(handle)) === undefined) {
      throw new ArchiveError('moved', this.archivePath, `${this.archivePath} was replaced while this update held it`);
    }
  }

  /** The handle's stamp when the path still leads to the same file, else undefined. */
  private async ownedStamp(handle: ArchiveHandle): Promise<FileStamp | undefined> {
    const onDisk = await this.env.files.stamp(this.archivePath);
    const mine = await handle.stamp();
    return onDisk !== undefined && sameFile(onDisk, mine) ? mine : undefined;
  }

  private async removeEmptyFile(): Promise<void> {
    await this.env.files.unlink(this.archivePath);
    this.env.cache.forget(this.archivePath);
  }

  /** Runs a write with a context on the open file (reopened when a delete closed it), and lets only `ArchiveError`s out. */
  private write<T>(op: (ctx: WriteContext) => Promise<T>): Promise<T> {
    return viaPort(this.archivePath, async () => {
      if (this.handle === undefined) {
        await this.openFile();
      }
      return op(this.context(this.requireHandle()));
    });
  }

  private requireHandle(): ArchiveHandle {
    if (this.handle === undefined) {
      throw new Error(`${this.archivePath} is not open`);
    }
    return this.handle;
  }

  /** Takes the directory a write left, and the stamp the file has now. */
  private async settle(handle: ArchiveHandle, archive: ParsedArchive): Promise<void> {
    this.current = asDirectory(archive, await handle.stamp(), this.env.tunables);
  }

  /** An archive written by another tool is rewritten into our layout once, before the first write in place. */
  private async normalize(): Promise<void> {
    if (!this.current.appendable) {
      await this.rewriteWith({});
    }
  }

  private async rewriteWith(plan: RewritePlan): Promise<void> {
    await this.write(async (ctx) => {
      const recorder = this.env.metrics?.();
      const started = recorder?.now();
      try {
        await rewriteArchive(ctx, this.current, plan);
      } finally {
        if (recorder !== undefined && started !== undefined) {
          recorder.archiveRewritten(recorder.now() - started);
        }
      }
      // The rewrite synced the folder after its rename.
      this.nameDurable = true;
      // The rename left the open handle on the replaced file.
      this.handle = undefined;
      await closeQuietly(ctx.handle);
      await this.openFile();
    });
  }
}
