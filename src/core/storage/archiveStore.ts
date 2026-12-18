// The one place the store calls the archive layer: which archives a root holds, the versions in them, one save, and what
// leaves them. It wraps the layer's port in the boundary guard, finds the rules of each volume once, and keeps the
// baselines that tell a watcher event what changed in an archive since the store last looked.
import type { PlatformPath } from 'node:path';
import type { CensusArchive, CensusCancel, ContentIdentity, Log, RecorderSource } from '../../contracts';
import { META_SUFFIX, type FileLocation, type Version, type VersionMeta } from '../../model';
import { Archives, needsCompaction, type ArchiveDirectory, type ArchiveEntry, type ArchiveWriter, type NewEntry } from '../archive/archives';
import { crc32 } from '../archive/crc32';
import { CENTRAL_HEADER_LENGTH, LOCAL_EXTRA_LENGTH, LOCAL_HEADER_LENGTH } from '../archive/format';
import { parseArchiveFileName } from '../archive/names';
import { ARCHIVE_TUNABLES, ArchiveError, type ArchiveFiles, type ArchiveHandle, type ArchiveHost, type ArchiveTunables, type FileStamp } from '../archive/ports';
import { exceedsReadLimits } from '../archive/reader';
import { readCapsOf } from '../archive/writeSupport';
import { isPlainRequest } from '../rules/versionWindow';
import { GuardedArchiveFiles } from './archiveBoundary';
import { EntryReader } from './archiveEntryReader';
import { indexOf, type ArchiveIndex, type IndexedVersion } from './archiveIndex';
import { contentIdentityOf } from './contentIdentity';
import { syncArchiveUpToRoot } from './durable';
import { archivePathOf, entryFileName, entryFolderOf, folderToRelative, monthOf, SIZE_LOCK_ARCHIVE_NAME, versionPathOfEntry } from './archivePaths';
import { readMeasured } from './fileBytes';
import { maxOf } from './lists';
import type { HistoryFileSystem } from './fileSystem';
import { orphanSidecarNames } from './names';
import { buildVersion } from './versionFolder';
import { newestFirst, sameBytes } from './rules';
import { MAX_SIDECAR_BYTES, parseSidecar, sameMeta, serializeSidecar, sidecarEntryTooLarge } from './sidecar';
import { foldFolder, VolumeCache, type VolumeRules } from './volume';

/** What the store needs to keep versions in monthly archives. Without it the store reads and writes plain versions only. */
export interface StoreArchiveDeps {
  /** The archive file port (`node:fs` in the extension). The store puts it behind its boundary guard. */
  readonly files: ArchiveFiles;
  readonly host: ArchiveHost;
  /** Overrides of the archive layer's limits and timings, for tests. */
  readonly tunables?: Partial<ArchiveTunables>;
  /** Called with the archive each time another live process's lock makes a write wait. Set only in test mode. */
  readonly onLockBusy?: (archivePath: string) => void;
  /** Where lock waits and archive rewrites are reported for the metrics page. */
  readonly metrics?: RecorderSource;
  /**
   * Whether the store may write archives in `storageRoot`: append to them, repair a damaged one, rewrite one. False for
   * an open project's `.history` while the workspace isn't trusted: new versions there stay plain files, and archives are
   * read without repair. Read on every call.
   */
  mayWriteArchives(storageRoot: string): boolean;
  /** How the volume of `storageRoot` compares names. Default: a case probe through the file port, Unicode folded on macOS. */
  volumeOf?(storageRoot: string): Promise<VolumeRules>;
}

/** What `ArchiveStore` is built from. */
export interface ArchiveStoreDeps {
  readonly config: StoreArchiveDeps;
  /** The file port behind the file guard: listings, stats and folders in a storage root. */
  readonly fs: HistoryFileSystem;
  /** The file port itself: real paths of roots and the volume probe, which look at paths the guard has no root for. */
  readonly rawFs: HistoryFileSystem;
  readonly path: PlatformPath;
  readonly log: Log;
  /** The storage roots the file guard allows. */
  roots(): readonly string[];
}

/** An archive file in a storage root. */
export interface ArchiveRef {
  readonly archivePath: string;
  readonly month: string;
  readonly part: number;
}

/** What a storage root holds that is named like an archive. */
export interface RootLayout {
  /** Archive files, oldest month first, then by part. */
  readonly archives: readonly ArchiveRef[];
  /** Names of folders called like an archive: history of a source folder with such a name, which stays plain. */
  readonly folders: ReadonlySet<string>;
}

/** An archived version, with where it is in its archive. */
export interface ArchivedVersion {
  readonly version: Version;
  readonly archivePath: string;
  readonly entryName: string;
  readonly entry: ArchiveEntry;
  /** The archive's own entry list, for sidecars. */
  readonly index: ArchiveIndex;
  readonly indexed: IndexedVersion;
}

/** One version to put into an archive. */
export interface ArchiveSaveRequest {
  readonly sourcePath: string;
  readonly storageRoot: string;
  /** The version's entry name: its folder below the root, then its file name. */
  readonly entryName: string;
  /** The version's 14-digit timestamp, which names its month. */
  readonly timestamp: string;
  readonly time: number;
  readonly content: Uint8Array;
  /** The sidecar text, when the version needs one. */
  readonly sidecar: string | undefined;
  /**
   * A write that waited for the end of its version window: it replaces a plain version of the same second, never a version
   * that is not plain (a checkpoint, an original, a note, an agent's). Decided under the archive's lock, in this archive and
   * in the month's other parts, because another window may have committed one since the caller looked.
   */
  readonly refuseProtected?: boolean;
}

/**
 * What `save` did: put the version into `archivePath`, left it to the caller as a plain file, or refused it because the
 * same second already holds the version at `versionPath` that is not plain (only for a `refuseProtected` request).
 */
export type ArchiveSaveResult =
  | { readonly outcome: 'archived'; readonly archivePath: string; readonly addedLiveBytes: number }
  | { readonly outcome: 'plain' }
  | { readonly outcome: 'refused'; readonly versionPath: string };

/** Thrown inside the task of a held save that found a version of its second that is not plain: nothing is written, and it is no archive failure. */
class ProtectedVersionFound extends Error {
  constructor(readonly versionPath: string) {
    super(`${versionPath} is not a plain version`);
    this.name = 'ProtectedVersionFound';
  }
}

/** How the entries of an archive that a drop or delete removes are removed: marked dead, or rewritten out of the file. */
export type RemoveMode = 'drop' | 'erase';

/** What a write under the lock did: the directory after it, the names it changed, and whether dead bytes now call for a compaction. */
interface WriteDone {
  readonly entries: readonly ArchiveEntry[];
  readonly touched: readonly string[];
  readonly compact: boolean;
  /** The live bytes the archive gained by the write (a replaced entry's bytes taken off), when the write says. */
  readonly addedLiveBytes?: number;
  /** The live bytes the archive lost by the write, from its directory before and after (the whole archive when its file went). */
  readonly freedLiveBytes?: number;
}

/**
 * What `removeEntries` did: how many versions (not their sidecar entries) left the archive, which ones by entry name, and
 * whether a compaction is due. Only entries this call removed are named: one that another window removed first is not.
 */
export interface Removal {
  readonly removed: number;
  readonly removedNames: readonly string[];
  /** Entries named in `expected` that stayed because they no longer have the size and CRC-32 they were listed with. */
  readonly changedNames?: readonly string[];
  /** Entries named in the call that the archive no longer held under the lock: another window removed them first. */
  readonly goneNames?: readonly string[];
  readonly compact: boolean;
  /** The live bytes the archive lost, from its directory before and after the removal. 0 when nothing was removed. */
  readonly freedLiveBytes?: number;
  /** A `drop` that the archive's lock, a clash with another window or a moved file held back: it clears by itself. */
  readonly heldBack?: boolean;
  /** A `drop` that a full archive refused: it can't be rewritten, and tries again won't change that. */
  readonly full?: boolean;
}

/** `WriteDone` of a removal, with the version entries it removed. */
interface RemoveDone extends WriteDone {
  readonly removedNames: readonly string[];
  /** The entries that stayed because they changed since the caller listed them. */
  readonly changedNames?: readonly string[];
  /** The entries asked for that the archive no longer held. */
  readonly goneNames?: readonly string[];
}

/** What a background size scan sizes archives with: see `ArchiveStore.sizeScan`. */
export interface ScanSizer {
  /** The sizes of the archives of `storageRoot`, undefined once `stopped` says so. An archive it couldn't read counts nothing and sets `incomplete`. */
  sizeOfArchives(storageRoot: string, stopped: () => boolean): Promise<{ readonly live: number; readonly disk: number } | undefined>;
  /** Whether an archive the scan met couldn't be read: the sizes it gave are a floor, not a measure. */
  readonly incomplete: boolean;
}

/** The size lock of a storage root, while a size trim holds it. */
export interface SizeLockHold {
  release(): Promise<void>;
  /** False once the heartbeat found the lock gone or taken by another window: nothing may be removed under it any more. */
  readonly held: boolean;
}

/** A wait for the size lock between tries: see `ArchiveStore.sizeLockWait`. */
export interface SizeLockWait {
  /** Whether the lock wait has run out (or the store is shutting down). */
  expired(): boolean;
  /** Sleeps until the next try. */
  pause(): Promise<void>;
}

/** A save that leaves the version to the caller as a plain file. */
const PLAIN_RESULT: ArchiveSaveResult = { outcome: 'plain' };

/** A removal that did nothing. */
const NOTHING_REMOVED: Removal = { removed: 0, removedNames: [], compact: false };

/** What a removal gives when the archive was busy: nothing removed, and a later try may work. */
const HELD_BACK: Removal = { ...NOTHING_REMOVED, heldBack: true };

/** What a removal gives when the archive is full: nothing removed. */
const REFUSED_AS_FULL: Removal = { ...NOTHING_REMOVED, full: true };

/**
 * The plain copy of an archived version, as the store looked at it: where it is, and the size and CRC-32 of its bytes and
 * of its sidecar (none when it has none). The copy is deleted only while it still has this identity.
 */
export interface PlainTwin {
  readonly path: string;
  readonly data: ContentIdentity;
  readonly sidecar: ContentIdentity | undefined;
}

/** What `changedEntries` says: the names that changed, or `all` when the archive was shown with no baseline and anything may have changed. */
export type EntryChanges = readonly string[] | 'all';

/** One plain version, with its sidecar when it has one, to put into an archive: the bytes as they were read from disk. */
export interface PairEntry {
  /** The version's entry name. Its sidecar's is this plus `.meta.json`. */
  readonly name: string;
  readonly data: Uint8Array;
  readonly sidecar: Uint8Array | undefined;
  readonly mtimeMs: number;
}

/**
 * What `appendPairs` did with one pair: `appended` (written now, into `archivePath`), `same` (the archives held this very
 * version and sidecar already), `differs` (the name is taken by other bytes, so the pair stays plain) or `kept` (the
 * archive couldn't be written; said in the log).
 */
export type PairResult = { readonly outcome: 'appended'; readonly archivePath: string } | { readonly outcome: 'same' | 'differs' | 'kept' };

/** An entry this pass wrote, as the pass saw it: removed again only while the archive still holds exactly this. */
export interface AppendedEntry {
  readonly name: string;
  readonly size: number;
  readonly crc32: number;
}

/** A pair that an archive holds now, in the hold that is running: written by this call (`appended`), or found there with these bytes. */
export interface HeldPair {
  readonly pair: PairEntry;
  readonly appended: boolean;
}

/**
 * What an intake does for pairs an archive holds, while it still holds the archive's lock: claims their plain files. It
 * answers with the entries to take out of the archive again, which only an appended pair whose version file was gone at its
 * claim has (Rule 13: an agent deleted its checkpoint meanwhile). The entries leave in the same hold, in one rewrite.
 */
export type PairClaimer = (held: readonly HeldPair[]) => Promise<readonly AppendedEntry[]>;

/** What `appendPairs` calls back: the claims, and whether the intake has to stop (the store shuts down). */
export interface IntakeControl {
  readonly claim: PairClaimer;
  stopped(): boolean;
}

/** What `appendPairsUnder` did: `WriteDone`, the result of each pair, and the pairs the archive holds now, still to be claimed. */
interface PairsDone extends WriteDone {
  readonly outcomes: ReadonlyMap<string, 'appended' | 'same' | 'differs'>;
  readonly held: readonly HeldPair[];
}

/**
 * What the reruns of one `update` share. The task runs again after a conflict, and by then the archive holds what an earlier
 * run appended (`same`), so the names written and the pairs already claimed are remembered here, not found again.
 */
interface IntakeMemory {
  readonly appended: Set<string>;
  readonly claimed: Set<string>;
}

/** The entries of an archive directory by name. */
function entriesByName(entries: readonly ArchiveEntry[]): Map<string, ArchiveEntry> {
  return new Map(entries.map((entry) => [entry.name, entry]));
}

/** The bytes `entry` takes in the file: its local header, name, extra field and data, and its central record. */
function localLength(entry: ArchiveEntry): number {
  const nameLength = Buffer.byteLength(entry.name, 'utf8');
  return LOCAL_HEADER_LENGTH + nameLength + LOCAL_EXTRA_LENGTH + entry.compressedSize + CENTRAL_HEADER_LENGTH + nameLength + LOCAL_EXTRA_LENGTH;
}

/** Records each of `pairs` as `kept`: it stays plain. */
function markKept(results: Map<string, PairResult>, pairs: readonly PairEntry[]): void {
  pairs.forEach((pair) => results.set(pair.name, { outcome: 'kept' }));
}

/** The most parts of one month a save tries before it keeps a plain version. */
const MAX_PARTS_TRIED = 64;

/**
 * How long an archive write waits for a lock once the store is shutting down, counted from `beginShutdown`. The shutdown
 * drain gives the whole store 4 s (`SHUTDOWN_BUDGET_MS` in `src/core/rules/shutdown.ts`), and the default wait of 5 s would
 * outlast it: a lock that is still held then ends in a plain version, which a later window can move into the archive.
 */
const SHUTDOWN_LOCK_WAIT_MS = 500;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The entries of a directory by name with a mark that changes when their bytes do. */
function signaturesOf(entries: readonly ArchiveEntry[]): Map<string, string> {
  return new Map(entries.map((entry) => [entry.name, `${entry.crc32}:${entry.size}`]));
}

/** What a storage count's archive port and retry wait throw once the count is cancelled: no archive read starts after it. */
class CensusCancelled extends Error {
  constructor() {
    super('The storage count was cancelled');
    this.name = 'CensusCancelled';
  }
}

/**
 * `files` with every call refused once `cancel` is set, so a cancelled count starts no read, whatever layer asks for it.
 * The handles its calls return are stopped the same way, except `close`: a handle that was opened is always released.
 */
function stoppedBy(files: ArchiveFiles, cancel: CensusCancel): ArchiveFiles {
  const guarded = <Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>): ((...args: Args) => Promise<Result>) => {
    return (...args) => (cancel.cancelled ? Promise.reject(new CensusCancelled()) : call(...args));
  };
  const handleOf = (handle: ArchiveHandle): ArchiveHandle => ({
    path: handle.path,
    stamp: guarded(() => handle.stamp()),
    read: guarded((position: number, length: number) => handle.read(position, length)),
    write: guarded((position: number, data: Uint8Array) => handle.write(position, data)),
    truncate: guarded((length: number) => handle.truncate(length)),
    sync: guarded(() => handle.sync()),
    close: () => handle.close(),
  });
  const opened = async (open: Promise<ArchiveHandle>): Promise<ArchiveHandle> => handleOf(await open);
  return {
    openRead: guarded(async (path: string) => {
      const handle = await files.openRead(path);
      return handle === undefined ? undefined : handleOf(handle);
    }),
    openWrite: guarded((path: string) => opened(files.openWrite(path))),
    createExclusive: guarded((path: string, data?: Uint8Array) => opened(files.createExclusive(path, data))),
    stamp: guarded((path: string) => files.stamp(path)),
    readSmall: guarded((path: string, max: number) => files.readSmall(path, max)),
    rename: guarded((from: string, to: string) => files.rename(from, to)),
    link: guarded((existing: string, newPath: string) => files.link(existing, newPath)),
    unlink: guarded((path: string) => files.unlink(path)),
    touch: guarded((path: string, timeMs: number) => files.touch(path, timeMs)),
    list: guarded((folder: string) => files.list(folder)),
    syncFolder: guarded((folder: string) => files.syncFolder(folder)),
  };
}

/** The archives of the store's storage roots, read and written through the archive layer. */
export class ArchiveStore {
  private readonly guard: GuardedArchiveFiles;
  /** The paths the archive guards warned about, the store's and every count's: a refused path warns once per session. */
  private readonly guardWarned = new Set<string>();
  private readonly archives: Archives;
  private shuttingDown = false;
  /** The archives whose lock timed out after `beginShutdown`: no more waits on them in the drain. */
  private readonly lockedInDrain = new Set<string>();
  private readonly volumes: VolumeCache;
  /** The archive layer's limits as this store runs them: the defaults and the overrides of the host. */
  private readonly tunables: ArchiveTunables;
  /** What each archive held when the store last looked, for `changedEntries`. */
  private readonly baselines = new Map<string, Map<string, string>>();
  private readonly warned = new Set<string>();
  /** The stamp of each archive that is damaged beyond a rebuild, so it isn't tried again until the file changes. */
  private readonly unrebuildable = new Map<string, string>();
  /** The archives a listing has read: an event for one of them with no baseline may hide a change the view still shows. */
  private readonly shown = new Set<string>();

  constructor(private readonly deps: ArchiveStoreDeps) {
    const { config } = deps;
    this.tunables = { ...ARCHIVE_TUNABLES, ...config.tunables };
    this.guard = new GuardedArchiveFiles({ files: config.files, fs: deps.rawFs, path: deps.path, log: deps.log, roots: deps.roots, warned: this.guardWarned });
    this.archives = new Archives({
      files: this.guard,
      host: config.host,
      log: deps.log,
      ...(config.tunables === undefined ? {} : { tunables: config.tunables }),
      ...(config.onLockBusy === undefined ? {} : { onLockBusy: config.onLockBusy }),
      ...(config.metrics === undefined ? {} : { metrics: config.metrics }),
    });
    this.volumes = new VolumeCache({ fs: deps.rawFs, path: deps.path, ...(config.volumeOf === undefined ? {} : { volumeOf: config.volumeOf }) });
  }

  /** Starts an operation: the guard forgets which roots resolved. */
  begin(): void {
    this.guard.begin();
  }

  /**
   * Every lock wait, the ones already running and the ones to come, now ends within `SHUTDOWN_LOCK_WAIT_MS`, so the store
   * ends within the shutdown budget. A write that is waiting when the store shuts down is the common case: a separate
   * archive layer with a short wait would only have served the writes that start afterwards.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
    this.archives.limitLockWaits(SHUTDOWN_LOCK_WAIT_MS);
  }

  /** Whether archives in `storageRoot` may be written. */
  private mayWrite(storageRoot: string): boolean {
    return this.deps.config.mayWriteArchives(storageRoot);
  }

  /**
   * Takes the size lock of `storageRoot`: the lock of the pseudo archive `SIZE_LOCK_ARCHIVE_NAME`, held by the one size trim
   * that runs on the root at a time, across windows. With `once` it is tried one time (a stale lock is still broken); with
   * `wait` it is waited for up to the lock wait; with `try` it is tried one time, a stale one broken as in a wait, for a
   * caller that waits between its tries (see `sizeLockWait`). `busy` when another window holds it.
   */
  async lockSize(storageRoot: string, wait: 'once' | 'wait' | 'try'): Promise<SizeLockHold | 'busy'> {
    try {
      // The same call whether or not this window may write archives in the root. There is one lock format, so a trusted
      // and an untrusted window on one folder respect each other's trim. `lockOnly` opens and writes no archive, only the
      // lock file and the leftovers of the pseudo archive. A lock file with malformed content reads as busy or as stale by
      // the normal rules of `ArchiveLock` (its age on the archive clock), and never throws.
      return await this.archives.lockOnly(this.deps.path.join(storageRoot, SIZE_LOCK_ARCHIVE_NAME), wait);
    } catch (error) {
      if (error instanceof ArchiveError && error.kind === 'lockTimeout') {
        return 'busy';
      }
      throw error;
    }
  }

  /**
   * A wait for the size lock that the caller runs itself, one try (`lockSize` with `try`) at a time, so it can leave the write
   * queue between tries. It lasts the lock wait in all, from now, on the archive clock, and ends at once when the store shuts
   * down. `pause` sleeps as long as the lock layer does between two tries.
   */
  sizeLockWait(): SizeLockWait {
    const { host } = this.deps.config;
    const end = host.now() + this.tunables.lockWaitMs;
    const poll = this.tunables.lockPollMs;
    return {
      expired: () => this.shuttingDown || host.now() >= end,
      pause: () => host.sleep(poll + Math.random() * poll),
    };
  }

  /** The rules of the volume of `storageRoot`. */
  rulesOf(storageRoot: string): Promise<VolumeRules> {
    return this.volumes.rulesOf(storageRoot);
  }

  /** Whether `a` and `b` are one source path on the volume of `storageRoot`: folders as the volume folds them, file names exact. */
  sameSource(storageRoot: string, a: string, b: string): boolean {
    const rules = this.volumes.known(storageRoot);
    const { path } = this.deps;
    return rules !== undefined && path.basename(a) === path.basename(b) && foldFolder(path.dirname(a), rules) === foldFolder(path.dirname(b), rules);
  }

  /**
   * How the volume of `storageRoot` tells source files apart: a function that gives one key to every spelling of a source
   * path (folders folded as the volume folds them, the file name exact), as the groups of a listing are keyed.
   */
  async sourceKeyOf(storageRoot: string): Promise<(sourcePath: string) => string> {
    const rules = await this.volumes.rulesOf(storageRoot);
    const { path } = this.deps;
    return (sourcePath) => `${foldFolder(path.dirname(sourcePath), rules)}\0${path.basename(sourcePath)}`;
  }

  // Reading

  /** The archive files of `storageRoot` and the folders there that are named like one. */
  private async layoutOf(storageRoot: string, listing: HistoryFileSystem = this.deps.fs): Promise<RootLayout> {
    const archives: ArchiveRef[] = [];
    const folders = new Set<string>();
    for (const [name, type] of await listing.readDirectory(storageRoot)) {
      const parsed = parseArchiveFileName(name);
      if (parsed === undefined) {
        continue;
      }
      if (type === 'file') {
        archives.push({ archivePath: this.deps.path.join(storageRoot, name), ...parsed });
      } else if (type === 'directory') {
        folders.add(name);
      }
    }
    archives.sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : a.part - b.part));
    return { archives, folders };
  }

  /** The archive files directly in `storageRoot`, oldest month first, then by part. */
  async archivesIn(storageRoot: string): Promise<readonly ArchiveRef[]> {
    return (await this.layoutOf(storageRoot)).archives;
  }

  /**
   * The archives of one storage count: `archiveIndexes(root)` lists the archives directly in a root, one at a time, with
   * each directory's own entry array. Everything is the count's own, so it shares no decision with the store's
   * operations: a new archive guard (its refusals are logged once per session through the store's shared set), a new
   * read-only `Archives` with its own directory cache and no metrics, and `listing` to find the archives of a root. Each
   * directory is read lock-free, never rebuilt or recovered. An archive whose read failed is yielded as `damaged` (its
   * directory was read and is broken) or `unreadable` (the file couldn't be read, or the guard refused it). One that went
   * missing since the listing is left out. A root that can't be listed rejects. Once `cancel` is set the generator ends
   * without a further read: the guard and the retry wait of the host both stop at it.
   */
  censusArchives(listing: HistoryFileSystem, cancel: CensusCancel): (storageRoot: string) => AsyncGenerator<CensusArchive> {
    const reader = this.readOnlyReader(cancel);
    return (storageRoot) => this.censusIndexes(reader, listing, cancel, storageRoot);
  }

  /**
   * What a background size scan reads archives through: the same private, read-only reader as a count has (an archive guard
   * of its own, a directory cache of its own, no lock, no recovery, no write), and `listing` to find the archives of a root.
   * An archive that can't be read (damaged, unreadable, refused by the guard) makes the scan `incomplete`: its size is
   * unknown, not zero, and the trim queued behind the scan reads it in the write queue, where it may be repaired.
   */
  sizeScan(listing: HistoryFileSystem, cancel: CensusCancel): ScanSizer {
    const reader = this.readOnlyReader(cancel);
    let incomplete = false;
    return {
      get incomplete() {
        return incomplete;
      },
      sizeOfArchives: async (storageRoot, stopped) => {
        let live = 0;
        let disk = 0;
        for (const { archivePath } of (await this.layoutOf(storageRoot, listing)).archives) {
          if (stopped()) {
            return undefined;
          }
          try {
            const directory = await reader.read(archivePath);
            if (directory !== undefined) {
              live += directory.fileSize - directory.deadBytes;
              disk += directory.fileSize;
            }
          } catch {
            // A cancel surfaces as any error of the port or the retry wait: it ends the scan without a size.
            if (stopped()) {
              return undefined;
            }
            incomplete = true;
          }
        }
        return { live, disk };
      },
    };
  }

  /**
   * A reader that shares no decision with the store's operations: a new archive guard (its refusals are logged once per
   * session through the store's shared set) and a new read-only `Archives` with its own directory cache and no metrics.
   * Once `cancel` is set it reads nothing further: the guard and the retry wait of the host both stop at it.
   */
  private readOnlyReader(cancel: CensusCancel): Archives {
    const { config, rawFs, path, log } = this.deps;
    const guard = new GuardedArchiveFiles({ files: config.files, fs: rawFs, path, log, roots: this.deps.roots, warned: this.guardWarned });
    const host: ArchiveHost = {
      pid: config.host.pid,
      host: config.host.host,
      isAlive: (pid) => config.host.isAlive(pid),
      now: () => config.host.now(),
      every: (ms, tick) => config.host.every(ms, tick),
      token: () => config.host.token(),
      sleep: async (ms) => {
        await config.host.sleep(ms);
        if (cancel.cancelled) {
          throw new CensusCancelled();
        }
      },
    };
    return new Archives({ files: stoppedBy(guard, cancel), host, log, ...(config.tunables === undefined ? {} : { tunables: config.tunables }) });
  }

  /** The archives of `storageRoot` as one count reads them with `reader`: see `censusArchives`. */
  private async *censusIndexes(reader: Archives, listing: HistoryFileSystem, cancel: CensusCancel, storageRoot: string): AsyncGenerator<CensusArchive> {
    const { archives } = await this.layoutOf(storageRoot, listing);
    for (const { archivePath } of archives) {
      if (cancel.cancelled) {
        return;
      }
      let found: CensusArchive | undefined;
      try {
        const directory = await reader.read(archivePath);
        found = directory === undefined ? undefined : { archivePath, entries: directory.entries };
      } catch (error) {
        // A cancel surfaces as any error of the port or the retry wait: it ends the count's listing quietly.
        if (cancel.cancelled) {
          return;
        }
        // A refusal of the guard is an `io` error too: nothing says the zip itself is broken. A directory over the read caps
        // is `broken` to the store, but it may be a whole zip we only won't take in.
        const damaged = error instanceof ArchiveError && error.kind !== 'io' && !exceedsReadLimits(error);
        found = { archivePath, problem: damaged ? 'damaged' : 'unreadable' };
      }
      if (found !== undefined) {
        yield found;
      }
    }
  }

  /**
   * The directory of an archive, or undefined when it is missing or its versions can't be listed. A damaged archive is
   * rebuilt first where the store may write it; where it may not, or when the rebuild fails, it isn't listed, with one
   * warning per archive.
   */
  private async directoryOf(archivePath: string): Promise<ArchiveDirectory | undefined> {
    const found = await this.readDirectory(archivePath);
    return found === 'unreadable' ? undefined : found;
  }

  /**
   * The index of each archive of `storageRoot` that can be listed, oldest first, read one archive at a time so a caller
   * that stops early reads no further.
   */
  private async *indexesIn(
    storageRoot: string,
    rules: VolumeRules,
  ): AsyncGenerator<{ archivePath: string; index: ArchiveIndex; directory: ArchiveDirectory }> {
    for (const { archivePath } of await this.archivesIn(storageRoot)) {
      const directory = await this.directoryOf(archivePath);
      if (directory !== undefined) {
        yield { archivePath, index: indexOf(directory, rules), directory };
      }
    }
  }

  /**
   * `directoryOf`, telling a missing archive (undefined) from one whose versions can't be listed. An archive read here is
   * remembered as `shown`.
   */
  private async readDirectory(archivePath: string): Promise<ArchiveDirectory | undefined | 'unreadable'> {
    const found = await this.readOrRebuild(archivePath);
    if (typeof found === 'object') {
      this.shown.add(archivePath);
    }
    return found;
  }

  /** The directory of `archivePath` as the archive layer reads it, a broken archive rebuilt first (see `rebuilt`). */
  private async readOrRebuild(archivePath: string): Promise<ArchiveDirectory | undefined | 'unreadable'> {
    try {
      return await this.archives.read(archivePath);
    } catch (error) {
      if (!(error instanceof ArchiveError)) {
        throw error;
      }
      if (error.kind !== 'broken') {
        this.warnOnce(`read ${archivePath}`, () => this.deps.log.warn(`Couldn't read ${archivePath}: ${error.message}`));
        return 'unreadable';
      }
      return (await this.rebuilt(archivePath)) ?? 'unreadable';
    }
  }

  /**
   * A broken archive read again after a rebuild, where the store may write it. Undefined, with a warning, when that fails
   * or isn't allowed. Only a verdict about the file is remembered (it is `broken` or `unreadable` after the rebuild's own
   * look, or the rebuilt directory is `full`: more than a reader accepts, which depends on the bytes alone and costs a lock
   * and a scan of every local header to find out): a lock another window held or a file error is gone later, so the next
   * read tries again. A `full` can only come from the rebuild here, never from an append, which this method doesn't run.
   */
  private async rebuilt(archivePath: string): Promise<ArchiveDirectory | undefined> {
    const root = this.deps.path.dirname(archivePath);
    const stamp = await this.stampKey(archivePath);
    if (this.mayWrite(root)) {
      if (this.unrebuildable.get(archivePath) !== stamp) {
        try {
          await this.archives.recover(archivePath);
          return await this.archives.read(archivePath);
        } catch (error) {
          if (error instanceof ArchiveError && (error.kind === 'broken' || error.kind === 'unreadable' || error.kind === 'full')) {
            this.unrebuildable.set(archivePath, stamp);
          }
          this.deps.log.debug(`Couldn't rebuild ${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      this.warnOnce(`listed ${archivePath}`, () => this.deps.log.warn(`Didn't list the versions in ${archivePath}: it is damaged and couldn't be rebuilt.`));
    } else {
      this.warnOnce(`listed ${archivePath}`, () =>
        this.deps.log.warn(`Didn't list the versions in ${archivePath}: it is damaged, and History Keeper doesn't repair files in a workspace you haven't trusted.`),
      );
    }
    return undefined;
  }

  /** Whether a rebuild of `archivePath` failed and the file hasn't changed since. */
  private async stillUnrebuildable(archivePath: string): Promise<boolean> {
    const failedAt = this.unrebuildable.get(archivePath);
    return failedAt !== undefined && failedAt === (await this.stampKey(archivePath));
  }

  /** A mark of the file at `archivePath` that changes when the file does. */
  private async stampKey(archivePath: string): Promise<string> {
    try {
      const stamp = await this.guard.stamp(archivePath);
      return stamp === undefined ? 'missing' : `${stamp.ino}:${stamp.size}:${stamp.mtimeMs}`;
    } catch {
      return 'unknown';
    }
  }

  /** `entry` as a version of `sourcePath`, with the meta of its sidecar entry when `meta` is given. */
  private archivedVersion(sourcePath: string, ref: { archivePath: string; index: ArchiveIndex; indexed: IndexedVersion }, meta: VersionMeta | undefined): ArchivedVersion {
    const { entry, parsed } = ref.indexed;
    const versionPath = versionPathOfEntry(ref.archivePath, entry.name, this.deps.path);
    return {
      version: { ...buildVersion(sourcePath, versionPath, parsed, meta ?? { kind: 'save' }), size: entry.size },
      archivePath: ref.archivePath,
      entryName: entry.name,
      entry,
      index: ref.index,
      indexed: ref.indexed,
    };
  }

  /** Reads the sidecar of `archived` and gives its version with the kind, note and source in it. */
  async withMeta(archived: ArchivedVersion): Promise<Version> {
    const meta = await this.metaOf(archived);
    return this.archivedVersion(archived.version.sourcePath, archived, meta).version;
  }

  /** The meta of `archived`, with its sidecar entry read through `read` (the archive layer's own read when none is given). */
  private metaOf(archived: { archivePath: string; index: ArchiveIndex; indexed: IndexedVersion }, read = this.layerRead(archived.archivePath)): Promise<VersionMeta> {
    const label = versionPathOfEntry(archived.archivePath, archived.indexed.entry.name, this.deps.path);
    return archived.index.metaOf(archived.indexed, label, read, this.deps.log);
  }

  /** The archive layer's read of one entry of `archivePath`: it opens and stamps the file for each entry. */
  private layerRead(archivePath: string): (entry: ArchiveEntry) => Promise<Uint8Array> {
    return (entry) => this.archives.readEntry(archivePath, entry.name);
  }

  /**
   * One reader for all the sidecars of one archive in one listing: one open and one stamp check, not one per label. The
   * size, CRC-32 and header checks of each entry stay.
   */
  private readerFor(archivePath: string, directory: ArchiveDirectory): EntryReader {
    return new EntryReader({
      files: this.guard,
      archivePath,
      directory,
      caps: readCapsOf(this.tunables),
      fallback: this.layerRead(archivePath),
    });
  }

  /**
   * The archived versions of the file at `loc`, from every archive of its root. Folders compare as the volume compares
   * them, file names exactly. With `withMeta` each carries the kind, note and source of its sidecar entry; without, only
   * names are read and every version is a plain save.
   */
  async versionsOf(loc: FileLocation, withMeta: boolean): Promise<ArchivedVersion[]> {
    const { path } = this.deps;
    const rules = await this.rulesOf(loc.storageRoot);
    const key = foldFolder(entryFolderOf(loc.storageRoot, loc.versionDir, path), rules);
    const found: ArchivedVersion[] = [];
    for await (const { archivePath, index, directory } of this.indexesIn(loc.storageRoot, rules)) {
      const reader = this.readerFor(archivePath, directory);
      try {
        for (const indexed of index.inFolder(key)) {
          if (indexed.parsed.name === loc.name && indexed.parsed.ext === loc.ext) {
            const ref = { archivePath, index, indexed };
            found.push(this.archivedVersion(loc.sourcePath, ref, withMeta ? await this.metaOf(ref, (entry) => reader.read(entry)) : undefined));
          }
        }
      } finally {
        await reader.close();
      }
    }
    return found;
  }

  /**
   * Every archived version in the archives of `storageRoot`, each as a version of the file its entry names. `sourceDirOf`
   * maps an entry's folder, as a relative folder, to the source folder it stands for. Names only without `withMeta`, as in
   * `versionsOf`.
   */
  async versionsIn(storageRoot: string, sourceDirOf: (relativeDir: string) => string, withMeta = true): Promise<ArchivedVersion[]> {
    const { path } = this.deps;
    const rules = await this.rulesOf(storageRoot);
    const found: ArchivedVersion[] = [];
    for await (const { archivePath, index, directory } of this.indexesIn(storageRoot, rules)) {
      // One reader for the archive's labels: the project listing reads thousands of them.
      const reader = this.readerFor(archivePath, directory);
      try {
        for (const indexed of index.versions) {
          const ref = { archivePath, index, indexed };
          const sourcePath = path.join(sourceDirOf(folderToRelative(indexed.folder, path)), indexed.parsed.name + indexed.parsed.ext);
          found.push(this.archivedVersion(sourcePath, ref, withMeta ? await this.metaOf(ref, (entry) => reader.read(entry)) : undefined));
        }
      } finally {
        await reader.close();
      }
    }
    return found;
  }

  /**
   * Whether the archives of `storageRoot` hold a version entry in the entry folder `folder` or below it, where folders
   * compare as the volume compares them. `folder` has `/` separators.
   */
  async holdsVersionsUnder(storageRoot: string, folder: string): Promise<boolean> {
    const rules = await this.rulesOf(storageRoot);
    const key = foldFolder(folder, rules);
    for await (const { index } of this.indexesIn(storageRoot, rules)) {
      const under = index.versions.some((indexed) => {
        const folded = foldFolder(indexed.folder, rules);
        return folded === key || folded.startsWith(`${key}/`);
      });
      if (under) {
        return true;
      }
    }
    return false;
  }

  /** The version at `entryName` of the archive, as a version of `sourcePath`, with its kind, note, source and size. */
  async versionAt(archivePath: string, entryName: string, sourcePath: string): Promise<Version | undefined> {
    const directory = await this.directoryOf(archivePath);
    if (directory === undefined) {
      return undefined;
    }
    const index = indexOf(directory, await this.rulesOf(this.deps.path.dirname(archivePath)));
    const indexed = index.named(entryName);
    if (indexed === undefined) {
      return undefined;
    }
    const ref = { archivePath, index, indexed };
    return this.archivedVersion(sourcePath, ref, await this.metaOf(ref)).version;
  }

  /** The bytes of an entry. */
  readEntry(archivePath: string, entryName: string): Promise<Uint8Array> {
    return this.archives.readEntry(archivePath, entryName);
  }

  /**
   * Whether `content` equals the bytes of `archived`: size first, then the CRC-32 against the directory, and only when
   * both match a read of the entry and a byte compare. An entry that can't be read is not equal.
   */
  sameBytes(archived: ArchivedVersion, content: Uint8Array): Promise<boolean> {
    return this.entryHasBytes(archived.archivePath, archived.entry, content);
  }

  /** `sameBytes` for the entry called `entryName` of the archive as its directory holds it now. False for an entry it doesn't hold. */
  private async hasBytes(archivePath: string, entryName: string, content: Uint8Array): Promise<boolean> {
    const entry = (await this.directoryOf(archivePath))?.entries.find((candidate) => candidate.name === entryName);
    return entry !== undefined && this.entryHasBytes(archivePath, entry, content);
  }

  private entryHasBytes(archivePath: string, entry: ArchiveEntry, content: Uint8Array): Promise<boolean> {
    return this.readHasBytes((name) => this.readEntry(archivePath, name), entry, content);
  }

  // Plain copies of archived versions

  /**
   * `plain` and `archived` as one list, newest first, without the plain versions that an archived entry of the same file
   * name already stands for: the same size, CRC-32 and bytes, and the same label (kind, whole note and source), as when a pair
   * was moved into an archive and the plain files are still there. Other bytes or another label under the same name are
   * another version, and stay.
   */
  async mergeWithPlain(plain: readonly Version[], archived: readonly ArchivedVersion[]): Promise<Version[]> {
    const kept: Version[] = [];
    for (const version of plain) {
      const name = this.deps.path.basename(version.versionPath);
      const sameName = archived.filter((found) => entryFileName(found.entryName) === name);
      if (sameName.length === 0 || !(await this.hasTwin(version, sameName))) {
        kept.push(version);
      }
    }
    return newestFirst([...kept, ...archived.map((found) => found.version)]);
  }

  /**
   * Whether one of `archived` holds the bytes and the label of the plain `version`. Reads the plain file only when a size
   * and a label match. A plain sidecar that is no file or is too large to read is no label to compare, as in `plainTwinOf`:
   * the pair is its own row, so a delete of the archived row, which keeps that pair, doesn't leave it hidden.
   */
  private async hasTwin(version: Version, archived: readonly ArchivedVersion[]): Promise<boolean> {
    const { fs } = this.deps;
    const stat = await fs.stat(version.versionPath);
    if (stat === undefined) {
      return false;
    }
    // A listing that read names alone gives an archived row no label: an entry with a sidecar is read here, and only when its
    // size matches the plain file's, so a labeled checkpoint held twice is one version whichever way it was listed.
    const sized = archived.filter((entry) => entry.entry.size === stat.size);
    if (sized.length === 0) {
      return false;
    }
    // The plain side is read the same way, from its sidecar file: a listing of names alone gives the plain version no label either.
    const sidecar = await fs.stat(version.versionPath + META_SUFFIX);
    if (sidecar !== undefined && (sidecar.type !== 'file' || sidecar.size > MAX_SIDECAR_BYTES)) {
      return false;
    }
    const plainMeta: VersionMeta | undefined = sidecar === undefined ? { kind: 'save' } : (await this.plainLabelOf(version.versionPath))?.meta;
    if (plainMeta === undefined) {
      return false;
    }
    const candidates: ArchivedVersion[] = [];
    for (const found of sized) {
      const labeled = found.indexed.hasSidecar ? await this.withMeta(found) : found.version;
      if (sameMeta(labeled, plainMeta)) {
        candidates.push(found);
      }
    }
    if (candidates.length === 0) {
      return false;
    }
    let bytes: Uint8Array | undefined;
    try {
      // A file that changed size since the stat is no copy of a candidate.
      bytes = await readMeasured(fs, version.versionPath, stat.size);
    } catch {
      return false;
    }
    if (bytes === undefined) {
      return false;
    }
    for (const found of candidates) {
      if (await this.sameBytes(found, bytes)) {
        return true;
      }
    }
    return false;
  }

  /**
   * The plain version file that is the same version as the archived entry, under the same name in the folder the entry
   * names: the copy a listing folds into the archived row. The same version means the same bytes and the same label (kind,
   * note and source, as the sidecars parse). Undefined when there is none, when its bytes or its label differ, when its
   * sidecar is too large to be read, or when the archive may not be changed (the row then stays, and so does its copy).
   * What was looked at comes back as an identity, so the copy is deleted only while it still has it.
   */
  async plainTwinOf(archivePath: string, entryName: string): Promise<PlainTwin | undefined> {
    const { fs, path } = this.deps;
    const storageRoot = path.dirname(archivePath);
    if (!this.mayWrite(storageRoot)) {
      return undefined;
    }
    const twin = versionPathOfEntry(storageRoot, entryName, path);
    const stat = await fs.stat(twin);
    if (stat?.type !== 'file') {
      return undefined;
    }
    try {
      // A file that changed size since the stat is not the copy that was looked at.
      const data = await readMeasured(fs, twin, stat.size);
      if (data === undefined) {
        return undefined;
      }
      const archivedMeta = (await this.hasBytes(archivePath, entryName, data)) ? await this.archivedMetaOf(archivePath, entryName) : undefined;
      const label = archivedMeta === undefined ? undefined : await this.plainLabelOf(twin);
      if (archivedMeta === undefined || label === undefined || !sameMeta(archivedMeta, label.meta)) {
        return undefined;
      }
      return { path: twin, data: contentIdentityOf(data), sidecar: label.identity };
    } catch {
      return undefined;
    }
  }

  /** The label of the archived version at `entryName`, undefined when the archive doesn't hold it. */
  private async archivedMetaOf(archivePath: string, entryName: string): Promise<VersionMeta | undefined> {
    const directory = await this.directoryOf(archivePath);
    if (directory === undefined) {
      return undefined;
    }
    const index = indexOf(directory, await this.rulesOf(this.deps.path.dirname(archivePath)));
    const indexed = index.named(entryName);
    return indexed === undefined ? undefined : this.metaOf({ archivePath, index, indexed });
  }

  /**
   * The label of the plain version file `versionPath`, and the identity of its sidecar file (none when it has none). A
   * sidecar that doesn't parse says `save`, as in a listing. Undefined for a sidecar that is no file or is too large to read.
   */
  private async plainLabelOf(versionPath: string): Promise<{ meta: VersionMeta; identity: ContentIdentity | undefined } | undefined> {
    const { fs } = this.deps;
    const sidecarPath = versionPath + META_SUFFIX;
    const stat = await fs.stat(sidecarPath);
    if (stat === undefined) {
      return { meta: { kind: 'save' }, identity: undefined };
    }
    if (stat.type !== 'file' || stat.size > MAX_SIDECAR_BYTES) {
      return undefined;
    }
    // A file that grew since the stat is read no further than one byte past the limit.
    const bytes = await fs.readFileUpTo(sidecarPath, MAX_SIDECAR_BYTES + 1);
    if (bytes.byteLength > MAX_SIDECAR_BYTES) {
      return undefined;
    }
    const parsed = parseSidecar(decoder.decode(bytes));
    return { meta: parsed.ok ? parsed.meta : { kind: 'save' }, identity: contentIdentityOf(bytes) };
  }

  // Changes

  /**
   * The names of the entries of `archivePath` that were added, removed or changed since the last call for it, and the new
   * look becomes the baseline. Only this call sets a baseline: a listing doesn't, because a change that came in between a
   * listing and the watcher's event would then go unreported. An archive with no baseline counts every entry it holds as
   * added, and one that a listing read before (so a view may show its versions) answers `all` once: what the view shows
   * of it is unknown, and a removal can't be named from an empty baseline. That look becomes the baseline, so the next
   * event is compared with it. Undefined when nothing changed or the archive can't be read.
   */
  async changedEntries(archivePath: string): Promise<EntryChanges | undefined> {
    const known = this.baselines.get(archivePath);
    const shownBefore = known === undefined && this.shown.has(archivePath);
    const before = known ?? new Map<string, string>();
    const directory = await this.readDirectory(archivePath);
    if (directory === 'unreadable') {
      return undefined;
    }
    const now = signaturesOf(directory?.entries ?? []);
    this.baselines.set(archivePath, now);
    if (shownBefore) {
      return 'all';
    }
    const changed = [...new Set([...before.keys(), ...now.keys()])].filter((name) => before.get(name) !== now.get(name));
    return changed.length === 0 ? undefined : changed;
  }

  // Writing

  /**
   * Appends a version, and its sidecar entry when it has one, to its month's archive in one write. Says `archived` with the
   * path of the archive, or `plain` when the version stays a plain file: the root may not be written as an archive, the
   * month's archive name is a folder of history, or the archive layer couldn't write (each logged once, except the first).
   * A `refuseProtected` request that finds a version of its second that is not plain, in this archive or another part of
   * the month, under the lock, is `refused`: nothing is written, and the caller doesn't fall back to a plain file. A clash
   * with a folder inside the archive rejects.
   */
  async save(request: ArchiveSaveRequest): Promise<ArchiveSaveResult> {
    const { storageRoot } = request;
    if (!this.mayWrite(storageRoot)) {
      return PLAIN_RESULT;
    }
    const month = monthOf(request.timestamp);
    const layout = await this.layoutOf(storageRoot);
    const ofMonth = layout.archives.filter((ref) => ref.month === month);
    let part = maxOf(1, ofMonth.map((ref) => ref.part));
    for (let tried = 0; tried < MAX_PARTS_TRIED; tried += 1) {
      const archivePath = archivePathOf(storageRoot, month, part, this.deps.path);
      if (layout.folders.has(this.deps.path.basename(archivePath))) {
        this.warnOnce(`folder ${archivePath}`, () => this.deps.log.warn(`${archivePath} is a folder of history, so ${month} stays in plain files.`));
        return PLAIN_RESULT;
      }
      if (await this.stillUnrebuildable(archivePath)) {
        this.keptPlain(request.sourcePath, archivePath, 'broken');
        return PLAIN_RESULT;
      }
      // An archive whose lock timed out in the drain stays plain for the rest of it: each wait costs part of the budget.
      if (this.shuttingDown && this.lockedInDrain.has(archivePath)) {
        this.keptPlain(request.sourcePath, archivePath, 'lockTimeout');
        return PLAIN_RESULT;
      }
      let done: WriteDone;
      try {
        await this.ensureRoot(storageRoot);
        done = await this.archives.update(archivePath, (writer) => this.append(writer, request, archivePath, ofMonth));
        this.advanceBaseline(archivePath, done.entries, done.touched);
      } catch (error) {
        if (error instanceof ProtectedVersionFound) {
          return { outcome: 'refused', versionPath: error.versionPath };
        }
        if (!(error instanceof ArchiveError) || error.kind === 'nameTaken') {
          throw error;
        }
        if (error.kind === 'full') {
          part += 1;
          continue;
        }
        if (this.shuttingDown && error.kind === 'lockTimeout') {
          this.lockedInDrain.add(archivePath);
        }
        this.keptPlain(request.sourcePath, archivePath, error.kind);
        return PLAIN_RESULT;
      }
      await this.dropFromOtherParts(ofMonth, archivePath, request.entryName, request.refuseProtected === true);
      return { outcome: 'archived', archivePath, addedLiveBytes: done.addedLiveBytes ?? 0 };
    }
    this.keptPlain(request.sourcePath, archivePathOf(storageRoot, month, part, this.deps.path), 'full');
    return PLAIN_RESULT;
  }

  /**
   * The task of a save: the version, and its sidecar or a plain save's sidecar over a labeled one it replaces. A held save
   * first looks, under the lock, for a version of its second that is not plain (`ProtectedVersionFound`).
   */
  private async append(writer: ArchiveWriter, request: ArchiveSaveRequest, archivePath: string, ofMonth: readonly ArchiveRef[]): Promise<WriteDone> {
    const { entryName, time, content } = request;
    const sidecarName = entryName + META_SUFFIX;
    if (request.refuseProtected === true) {
      await this.refuseProtectedSecond(writer, request, archivePath, ofMonth);
    }
    const items: NewEntry[] = [{ name: entryName, data: content, mtimeMs: time }];
    if (request.sidecar !== undefined) {
      items.push({ name: sidecarName, data: encoder.encode(request.sidecar), mtimeMs: time });
    } else if (writer.directory.entries.some((entry) => entry.name === sidecarName)) {
      // The replaced version's label must not stay on the new one, and a replace in one write can't also delete it.
      items.push({ name: sidecarName, data: encoder.encode(serializeSidecar({ kind: 'save' })), mtimeMs: time });
    }
    const liveBefore = writer.directory.fileSize - writer.directory.deadBytes;
    await writer.append(items, 'replace');
    const liveAfter = writer.directory.fileSize - writer.directory.deadBytes;
    return { entries: writer.directory.entries, touched: items.map((item) => item.name), compact: false, addedLiveBytes: liveAfter - liveBefore };
  }

  /**
   * Throws `ProtectedVersionFound` when this archive, held by `writer`, or another part of the month holds a version at the
   * save's entry name whose sidecar says it is not plain, or can't be read. The other parts are read without a lock: a
   * checkpoint that is committed there from now on is not refused, and `dropFromOtherParts` leaves it where it is.
   */
  private async refuseProtectedSecond(writer: ArchiveWriter, request: ArchiveSaveRequest, archivePath: string, ofMonth: readonly ArchiveRef[]): Promise<void> {
    const { entryName } = request;
    const here = await this.protectedIn(archivePath, writer.directory.entries, entryName, (name) => writer.readEntry(name));
    if (here !== undefined) {
      throw new ProtectedVersionFound(here);
    }
    for (const part of ofMonth.filter((ref) => ref.archivePath !== archivePath)) {
      let directory: ArchiveDirectory | undefined;
      try {
        directory = await this.archives.read(part.archivePath);
      } catch (error) {
        if (!(error instanceof ArchiveError)) {
          throw error;
        }
        // A part that can't be read lists no version, so it holds none that a held save could replace.
        continue;
      }
      const found = directory === undefined ? undefined : await this.protectedIn(part.archivePath, directory.entries, entryName, (name) => this.archives.readEntry(part.archivePath, name));
      if (found !== undefined) {
        throw new ProtectedVersionFound(found);
      }
    }
  }

  /**
   * The path of the version at `entryName` in `entries` when it has a sidecar entry that says it is not plain, or whose
   * label the archive layer couldn't read: whether that version may be replaced is then not known, so it is kept as if it
   * were protected (HK-33). Undefined for a version with no sidecar entry or a plain one.
   */
  private async protectedIn(
    archivePath: string,
    entries: readonly ArchiveEntry[],
    entryName: string,
    read: (name: string) => Promise<Uint8Array>,
  ): Promise<string | undefined> {
    const sidecarName = entryName + META_SUFFIX;
    const sidecar = entries.find((entry) => entry.name === sidecarName);
    if (sidecar === undefined || !entries.some((entry) => entry.name === entryName)) {
      return undefined;
    }
    const label = await this.labelOfSidecarEntry(sidecar, read);
    const versionPath = versionPathOfEntry(archivePath, entryName, this.deps.path);
    if (label === 'unreadable') {
      this.deps.log.debug(`Kept ${versionPath}: its label couldn't be read, so a held save of that second may not replace it.`);
      return versionPath;
    }
    return isPlainRequest(label) ? undefined : versionPath;
  }

  /**
   * The label a sidecar entry gives: `save` for one that is too large or doesn't parse, as in a listing, and `unreadable`
   * for one the archive layer couldn't read, which is no answer to whether the version may be replaced.
   */
  private async labelOfSidecarEntry(sidecar: ArchiveEntry, read: (name: string) => Promise<Uint8Array>): Promise<VersionMeta | 'unreadable'> {
    if (sidecarEntryTooLarge(sidecar)) {
      return { kind: 'save' };
    }
    try {
      const parsed = parseSidecar(decoder.decode(await read(sidecar.name)));
      return parsed.ok ? parsed.meta : { kind: 'save' };
    } catch (error) {
      if (error instanceof ArchiveError) {
        return 'unreadable';
      }
      throw error;
    }
  }

  /**
   * Moves the baseline of `archivePath` by what the store's own write changed, the `touched` names, and nothing else: a
   * change another window made since the last diff must still show in the next one. With no baseline yet nothing is set,
   * so the first diff names every entry.
   */
  private advanceBaseline(archivePath: string, after: readonly ArchiveEntry[], touched: readonly string[]): void {
    const baseline = this.baselines.get(archivePath);
    if (baseline === undefined) {
      return;
    }
    const now = signaturesOf(after);
    for (const name of touched) {
      const signature = now.get(name);
      if (signature === undefined) {
        baseline.delete(name);
      } else {
        baseline.set(name, signature);
      }
    }
  }

  /**
   * A same-second version in an older part of the month is replaced by the new one in the latest part: it goes from there.
   * For a held save (`keepProtected`) the look at the older parts before the write took none of their locks, so each part
   * is checked again under its own lock: a version that isn't plain there, or whose label can't be read, stays.
   */
  private async dropFromOtherParts(ofMonth: readonly ArchiveRef[], written: string, entryName: string, keepProtected: boolean): Promise<void> {
    for (const { archivePath } of ofMonth) {
      if (archivePath === written) {
        continue;
      }
      try {
        const directory = await this.directoryOf(archivePath);
        if (directory?.entries.some((entry) => entry.name === entryName) !== true) {
          continue;
        }
        if (keepProtected) {
          await this.dropUnlessProtected(archivePath, entryName);
        } else {
          await this.removeEntries(archivePath, [entryName], 'drop');
        }
      } catch (error) {
        // The new version is written; a copy left in the older part is the same second's and shows as a second row.
        this.deps.log.debug(`Couldn't remove the replaced version from ${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * Drops `entryName` from `archivePath` in `drop` mode, unless the archive, as its lock holder sees it, labels that
   * version as not plain or can't read its label. Such a version stays next to the held save's, as a row of its own.
   */
  private async dropUnlessProtected(archivePath: string, entryName: string): Promise<void> {
    const done = await this.archives.update(archivePath, async (writer): Promise<RemoveDone> => {
      const entries = writer.directory.entries;
      const sidecar = entries.find((entry) => entry.name === entryName + META_SUFFIX);
      const label = sidecar === undefined ? undefined : await this.labelOfSidecarEntry(sidecar, (name) => writer.readEntry(name));
      if (label === 'unreadable' || (label !== undefined && !isPlainRequest(label))) {
        this.deps.log.debug(`Left ${entryName} in ${archivePath}: ${label === 'unreadable' ? "its label couldn't be read" : 'it is not a plain save'}.`);
        return { entries, touched: [], compact: false, removedNames: [] };
      }
      return this.removeUnderLock(writer, [entryName], 'drop');
    });
    this.advanceBaseline(archivePath, done.entries, done.touched);
  }

  /** Makes the storage root, which the archive port doesn't. */
  private async ensureRoot(storageRoot: string): Promise<void> {
    if ((await this.deps.fs.stat(storageRoot)) === undefined) {
      await this.deps.fs.createDirectory(storageRoot);
    }
  }

  /**
   * Removes versions from an archive, each with its sidecar entry, by the names in the archive now (the lock is held, so a
   * second window's change since the listing is seen). The archive file goes when nothing else is left in it. In `drop`
   * mode the bytes stay in the file as dead entries; in `erase` mode the file is rewritten without them. Where the root
   * may not be written, nothing happens. A `drop` (retention, purge, an older part's copy) never fails its caller over the
   * archive layer: an archive it can't reach keeps its versions until a later drop, with a line in the log. An entry named
   * in `expected` is removed only while it still has that size and CRC-32 (looked at under the lock): one that was
   * replaced since the caller listed it stays.
   */
  async removeEntries(
    archivePath: string,
    entryNames: readonly string[],
    mode: RemoveMode,
    expected?: ReadonlyMap<string, { readonly size: number; readonly crc32: number }>,
  ): Promise<Removal> {
    if (!this.mayWrite(this.deps.path.dirname(archivePath))) {
      // A user's delete must not pass silently; what retention and purge leave in place is not worth a line.
      if (mode === 'erase') {
        this.deps.log.warn(`Didn't delete ${entryNames.length} archived version(s) in ${archivePath}: History Keeper doesn't change archives in a workspace you haven't trusted.`);
      } else {
        this.deps.log.debug(`Left ${entryNames.length} versions in ${archivePath}: archives there are not written.`);
      }
      return NOTHING_REMOVED;
    }
    try {
      const done = await this.archives.update(archivePath, (writer) => this.removeUnderLock(writer, entryNames, mode, expected));
      this.advanceBaseline(archivePath, done.entries, done.touched);
      return {
        removed: done.removedNames.length,
        removedNames: done.removedNames,
        changedNames: done.changedNames ?? [],
        goneNames: done.goneNames ?? [],
        compact: done.compact,
        freedLiveBytes: done.freedLiveBytes ?? 0,
      };
    } catch (error) {
      if (mode === 'erase' || !(error instanceof ArchiveError)) {
        throw error;
      }
      this.leftForLater(archivePath, error);
      if (error.kind === 'full') {
        return REFUSED_AS_FULL;
      }
      const clearsByItself = error.kind === 'lockTimeout' || error.kind === 'conflict' || error.kind === 'moved';
      return clearsByItself ? HELD_BACK : NOTHING_REMOVED;
    }
  }

  /** The task of a removal: what to drop is decided by the entries the archive holds now. */
  private async removeUnderLock(
    writer: ArchiveWriter,
    entryNames: readonly string[],
    mode: RemoveMode,
    expected?: ReadonlyMap<string, { readonly size: number; readonly crc32: number }>,
  ): Promise<RemoveDone> {
    const live = new Set(writer.directory.entries.map((entry) => entry.name));
    const entryOf = new Map(writer.directory.entries.map((entry) => [entry.name, entry] as const));
    const unchanged = (name: string): boolean => {
      const wanted = expected?.get(name);
      const now = entryOf.get(name);
      return wanted === undefined || (now !== undefined && now.size === wanted.size && now.crc32 === wanted.crc32);
    };
    const asked = [...new Set(entryNames)].filter((name) => live.has(name));
    const versions = asked.filter((name) => unchanged(name));
    const changedNames = asked.filter((name) => !unchanged(name));
    // Another window got to these first: they are not a failure, and they count as progress for a size trim.
    const goneNames = [...new Set(entryNames)].filter((name) => !live.has(name));
    const names = versions.flatMap((name) => [name, name + META_SUFFIX]).filter((name) => live.has(name));
    if (names.length === 0) {
      return { entries: writer.directory.entries, touched: [], compact: false, removedNames: [], changedNames, goneNames };
    }
    // Sidecar entries of versions that are gone label nothing: they don't keep an archive alive, and go with it.
    const leaving = new Set(names);
    const orphans = orphanSidecarNames(live, leaving);
    // Records the layer can't read, and foreign records (a `.meta.json` that is no version's sidecar), stay in the file, so
    // only an archive with nothing but our entries is deleted.
    const liveBefore = writer.directory.fileSize - writer.directory.deadBytes;
    if (names.length + orphans.length === writer.directory.records.length) {
      await writer.deleteArchive();
      return { entries: [], touched: [...names, ...orphans], compact: false, removedNames: versions, changedNames, goneNames, freedLiveBytes: liveBefore };
    }
    if (mode === 'drop') {
      await writer.drop(names);
    } else {
      await writer.rewrite({ drop: names });
    }
    const liveAfter = writer.directory.fileSize - writer.directory.deadBytes;
    return {
      entries: writer.directory.entries,
      touched: names,
      compact: needsCompaction(writer.directory, this.tunables),
      removedNames: versions,
      changedNames,
      goneNames,
      freedLiveBytes: Math.max(0, liveBefore - liveAfter),
    };
  }

  /**
   * Says once per archive and kind that a drop could not reach an archive. A lock, a clash with another window or a
   * moved file clears by itself, so the next save tries again and the line is for debugging; a file the layer can't write
   * or read is the user's to know about.
   */
  private leftForLater(archivePath: string, error: ArchiveError): void {
    const retries = error.kind === 'lockTimeout' || error.kind === 'conflict' || error.kind === 'moved';
    this.warnOnce(`left ${archivePath} ${error.kind}`, () => {
      if (retries) {
        this.deps.log.debug(`Left old versions in ${archivePath} for the next save (${error.kind}): ${error.message}`);
      } else {
        this.deps.log.warn(`Couldn't remove old versions from ${archivePath}: ${error.message}`);
      }
    });
  }

  /**
   * Rewrites the archive without its dead bytes when they still pass the thresholds, as the lock holder finds it. With
   * `force` it rewrites whenever there are dead bytes: a size trim needs the space back at once.
   */
  async compact(archivePath: string, options: { readonly force?: boolean } = {}): Promise<void> {
    if (!this.mayWrite(this.deps.path.dirname(archivePath))) {
      return;
    }
    await this.archives.update(archivePath, async (writer) => {
      const due = options.force === true ? writer.directory.deadBytes > 0 : needsCompaction(writer.directory, this.tunables);
      if (due) {
        await writer.rewrite({});
      }
    });
  }

  // Sizes

  /**
   * What the archives of `storageRoot` hold, from their directories alone: `live` is each file's size less its dead bytes
   * (what a compaction would leave), `disk` the file sizes. An archive that can't be listed counts nothing. Undefined when
   * `stopped` says so before an archive's directory is read: the measure was cancelled.
   */
  async sizeOfArchives(storageRoot: string, stopped: () => boolean = () => false): Promise<{ readonly live: number; readonly disk: number } | undefined> {
    let live = 0;
    let disk = 0;
    for (const { archivePath } of await this.archivesIn(storageRoot)) {
      if (stopped()) {
        return undefined;
      }
      const directory = await this.directoryOf(archivePath);
      if (directory !== undefined) {
        live += directory.fileSize - directory.deadBytes;
        disk += directory.fileSize;
      }
    }
    return { live, disk };
  }

  /**
   * The bytes removing each of `versions` frees from its archive: the entry as it sits in the file (local header, name,
   * extra and data) and its central record, and the same for its sidecar entry, by version path: what a compaction gets
   * back. Only directories are read.
   */
  async localFootprints(versions: readonly ArchivedVersion[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const entriesOf = new Map<string, Map<string, ArchiveEntry>>();
    for (const found of versions) {
      let byName = entriesOf.get(found.archivePath);
      if (byName === undefined) {
        const directory = await this.directoryOf(found.archivePath);
        byName = entriesByName(directory?.entries ?? []);
        entriesOf.set(found.archivePath, byName);
      }
      const sidecar = found.indexed.hasSidecar ? byName.get(found.entryName + META_SUFFIX) : undefined;
      sizes.set(found.version.versionPath, localLength(found.entry) + (sidecar === undefined ? 0 : localLength(sidecar)));
    }
    return sizes;
  }

  // Intake of plain versions

  /** Whether this window may write archives in `storageRoot`. */
  writable(storageRoot: string): boolean {
    return this.mayWrite(storageRoot);
  }

  /**
   * Puts plain pairs of one month into that month's archives, in one write when they fit: the latest part first, the next
   * part when it is full. A pair whose name an archive of the month holds already is not written: the same version and
   * sidecar bytes are `same`, any other `differs`. A batch the archive layer can't take (a lock that times out, an
   * unreadable file) is `kept`, with one warning per archive and reason; a name the archive refuses (a folder where the
   * entry would go) keeps only that pair. The plain files are claimed through `control.claim` while the lock of the archive
   * that holds the pairs is still held, so no other window can claim or replace them between the write and the claim.
   * Nothing runs after `control.stopped()` says so: the pairs left stay plain.
   */
  async appendPairs(storageRoot: string, month: string, pairs: readonly PairEntry[], control: IntakeControl): Promise<Map<string, PairResult>> {
    const results = new Map<string, PairResult>();
    if (!this.mayWrite(storageRoot) || control.stopped()) {
      markKept(results, pairs);
      return results;
    }
    const layout = await this.layoutOf(storageRoot);
    const ofMonth = layout.archives.filter((ref) => ref.month === month);
    const todo = await this.settleInHeldParts(storageRoot, ofMonth, pairs, results, control);
    let part = maxOf(1, ofMonth.map((ref) => ref.part));
    // Batches still to write, in order: the whole `todo` first, and the halves of a batch that no empty part holds.
    const batches: PairEntry[][] = todo.length === 0 ? [] : [todo];
    for (let tried = 0; tried < MAX_PARTS_TRIED && batches.length > 0 && !control.stopped(); tried += 1) {
      const batch = batches.shift();
      if (batch === undefined) {
        break;
      }
      const archivePath = archivePathOf(storageRoot, month, part, this.deps.path);
      if (layout.folders.has(this.deps.path.basename(archivePath))) {
        this.warnOnce(`folder ${archivePath}`, () => this.deps.log.warn(`${archivePath} is a folder of history, so ${month} stays in plain files.`));
        break;
      }
      if (await this.stillUnrebuildable(archivePath)) {
        this.keptBatch(archivePath, 'broken', batch.length);
        break;
      }
      try {
        await this.ensureRoot(storageRoot);
        // The claims run in the step after the write landed: a write the path check refuses claims nothing.
        const memory: IntakeMemory = { appended: new Set(), claimed: new Set() };
        const done = await this.archives.update(
          archivePath,
          (writer) => this.appendPairsUnder(writer, batch),
          (written, writer) => this.claimLanded(storageRoot, archivePath, writer, written, control, memory),
        );
        this.advanceBaseline(archivePath, done.entries, done.touched);
        for (const [name, outcome] of done.outcomes) {
          results.set(name, outcome === 'appended' ? { outcome, archivePath } : { outcome });
        }
      } catch (error) {
        if (!(error instanceof ArchiveError)) {
          throw error;
        }
        if (error.kind === 'full') {
          batches.unshift(...(await this.afterFull(archivePath, batch)));
          // A batch that went back whole goes to the next part; halves of it start in this one, which may hold the first.
          part += batches[0]?.length === batch.length ? 1 : 0;
          continue;
        }
        if (batch.length > 1 && (error.kind === 'nameTaken' || error.kind === 'badName' || error.kind === 'tooLarge')) {
          // The archive says no to one name in the batch, before it wrote anything: the others go one by one.
          for (const pair of batch) {
            for (const [name, result] of await this.appendPairs(storageRoot, month, [pair], control)) {
              results.set(name, result);
            }
          }
          continue;
        }
        this.keptBatch(archivePath, error.kind, batch.length);
        break;
      }
    }
    markKept(results, todo.filter((pair) => !results.has(pair.name)));
    return results;
  }

  /**
   * What is written next after `archivePath` answered `full` for `batch`: the batch again when the part holds entries
   * (the next part may hold it whole), its two halves when the part is empty or missing, since then no part can hold it
   * whole and the next one would answer `full` too. One pair stays one pair: the next part, or kept plain at the end.
   */
  private async afterFull(archivePath: string, batch: readonly PairEntry[]): Promise<PairEntry[][]> {
    const emptyPart = batch.length > 1 && ((await this.directoryOf(archivePath))?.records.length ?? 0) === 0;
    if (!emptyPart) {
      return [[...batch]];
    }
    const half = Math.ceil(batch.length / 2);
    return [batch.slice(0, half), batch.slice(half)];
  }

  /** Says once per archive and reason that `count` plain versions couldn't go into it and stay plain. */
  private keptBatch(archivePath: string, kind: string, count: number): void {
    this.warnOnce(`batch ${archivePath} ${kind}`, () => this.deps.log.warn(`Kept ${count} plain versions: couldn't write to ${archivePath} (${kind}).`));
  }

  /**
   * Sets the result of each pair that some archive of the month holds already (looked at without the lock) and returns the
   * pairs that are left to write. A pair an archive holds with these very bytes is claimed under that archive's lock, after
   * the lock holder has looked again, so the claim is made under the lock of the part that holds it.
   */
  private async settleInHeldParts(
    storageRoot: string,
    ofMonth: readonly ArchiveRef[],
    pairs: readonly PairEntry[],
    results: Map<string, PairResult>,
    control: IntakeControl,
  ): Promise<PairEntry[]> {
    let todo = [...pairs];
    for (const { archivePath } of ofMonth) {
      const directory = todo.length === 0 ? undefined : await this.directoryOf(archivePath);
      if (directory === undefined) {
        continue;
      }
      const byName = entriesByName(directory.entries);
      const open: PairEntry[] = [];
      const same: PairEntry[] = [];
      for (const pair of todo) {
        const state = await this.pairState(byName, (name) => this.archives.readEntry(archivePath, name), pair);
        if (state === 'free') {
          open.push(pair);
        } else if (state === 'same') {
          same.push(pair);
        } else {
          results.set(pair.name, { outcome: state });
        }
      }
      todo = open;
      if (same.length > 0) {
        await this.claimHeld(storageRoot, archivePath, same, results, control);
      }
    }
    return todo;
  }

  /**
   * Claims the plain files of `pairs` under the lock of `archivePath`, which held them with these bytes when it was last
   * looked at. This hold wrote none of them, and the archive may be visible without being durable (an earlier hold was cut
   * short before its folder sync, or that sync failed and so did the removal of its file), so the archive is made durable
   * first, up to `storageRoot` (HK-31). When that fails, nothing is claimed and the pairs are kept.
   */
  private async claimHeld(
    storageRoot: string,
    archivePath: string,
    pairs: readonly PairEntry[],
    results: Map<string, PairResult>,
    control: IntakeControl,
  ): Promise<void> {
    if (control.stopped()) {
      markKept(results, pairs);
      return;
    }
    try {
      await this.archives.update(
        archivePath,
        async (writer) => {
          const byName = entriesByName(writer.directory.entries);
          const confirmed: HeldPair[] = [];
          for (const pair of pairs) {
            // Decided again with the lock: another window may have changed the archive since the look without it.
            const state = await this.pairState(byName, (name) => writer.readEntry(name), pair);
            results.set(pair.name, { outcome: state === 'free' ? 'kept' : state });
            if (state === 'same') {
              confirmed.push({ pair, appended: false });
            }
          }
          return confirmed;
        },
        // This hold wrote nothing, but the path check still runs first: a swapped archive may not hold the pairs any more.
        async (confirmed) => {
          if (confirmed.length > 0 && !control.stopped()) {
            await syncArchiveUpToRoot(this.deps, archivePath, storageRoot);
            await control.claim(confirmed);
          }
          return confirmed;
        },
      );
    } catch (error) {
      if (!(error instanceof ArchiveError)) {
        throw error;
      }
      markKept(results, pairs);
      this.keptBatch(archivePath, error.kind, pairs.length);
    }
  }

  /**
   * The step after an append landed (the archive layer checked that the path leads to the file written): the plain files of
   * the pairs the archive holds are claimed, still under the lock, and the entries of pairs whose version file was gone leave
   * again in one rewrite. A pair the archive held before this call (`same`) is not removed, unless an earlier run of this step
   * found it written by the write that landed. Pairs a run of this step claimed already are not claimed again.
   *
   * Before the claims the archive is made durable up to `storageRoot` (HK-31). The archive layer syncs the folder only for a
   * file its hold created, and this one may have existed with a name nobody confirmed; whether this hold created it isn't
   * known here, so the folders are synced every time, one sync per batch. The file's own flush is skipped when this run
   * appended, since that write flushed it. A failed sync claims nothing: the update fails and the batch stays plain.
   */
  private async claimLanded(
    storageRoot: string,
    archivePath: string,
    writer: ArchiveWriter,
    written: PairsDone,
    control: IntakeControl,
    memory: IntakeMemory,
  ): Promise<PairsDone> {
    // Recorded here, after the path check: only a write that landed is ours. A run whose write was refused leaves nothing in
    // the memory, so an entry another window wrote at the same name before the rerun is never taken for this pass's own.
    written.held.filter(({ appended }) => appended).forEach(({ pair }) => memory.appended.add(pair.name));
    const held = written.held
      .filter(({ pair }) => !memory.claimed.has(pair.name))
      .map(({ pair, appended }): HeldPair => ({ pair, appended: appended || memory.appended.has(pair.name) }));
    if (held.length === 0 || control.stopped()) {
      return written;
    }
    await syncArchiveUpToRoot(this.deps, archivePath, storageRoot, written.touched.length > 0);
    const gone = await control.claim(held);
    const goneNames = new Set(gone.map((entry) => entry.name));
    held.filter(({ pair }) => !goneNames.has(pair.name)).forEach(({ pair }) => memory.claimed.add(pair.name));
    const dropped = await this.dropEntries(writer, gone);
    return dropped.length === 0 ? written : { ...written, entries: writer.directory.entries, touched: [...written.touched, ...dropped] };
  }

  /**
   * The task of an append: each pair whose name is free goes in, in one write; the rest is judged by what the archive holds
   * now. The pairs the archive holds are answered for the claims that follow in `claimLanded`.
   */
  private async appendPairsUnder(writer: ArchiveWriter, pairs: readonly PairEntry[]): Promise<PairsDone> {
    const byName = entriesByName(writer.directory.entries);
    const outcomes = new Map<string, 'appended' | 'same' | 'differs'>();
    const items: NewEntry[] = [];
    const fresh: string[] = [];
    for (const pair of pairs) {
      const state = await this.pairState(byName, (name) => writer.readEntry(name), pair);
      if (state !== 'free') {
        outcomes.set(pair.name, state);
        continue;
      }
      items.push({ name: pair.name, data: pair.data, mtimeMs: pair.mtimeMs });
      if (pair.sidecar !== undefined) {
        items.push({ name: pair.name + META_SUFFIX, data: pair.sidecar, mtimeMs: pair.mtimeMs });
      }
      fresh.push(pair.name);
    }
    // `fail`: a name that appeared since the check is somebody's, and the write stops before it writes anything.
    await writer.append(items, 'fail');
    fresh.forEach((name) => outcomes.set(name, 'appended'));
    const held = pairs.flatMap((pair): HeldPair[] => {
      const outcome = outcomes.get(pair.name);
      return outcome === 'appended' || outcome === 'same' ? [{ pair, appended: outcome === 'appended' }] : [];
    });
    return { entries: writer.directory.entries, touched: items.map((item) => item.name), compact: false, outcomes, held };
  }

  /**
   * Takes `entries` out of the archive in one rewrite (or deletes the archive when they are all it holds), each only while
   * its size and CRC-32 are still what the caller wrote. Returns the names that left.
   */
  private async dropEntries(writer: ArchiveWriter, entries: readonly AppendedEntry[]): Promise<string[]> {
    const live = entriesByName(writer.directory.entries);
    const names = entries
      .filter((wanted) => {
        const entry = live.get(wanted.name);
        return entry !== undefined && entry.size === wanted.size && entry.crc32 === wanted.crc32;
      })
      .map((wanted) => wanted.name);
    if (names.length === 0) {
      return [];
    }
    if (names.length === writer.directory.records.length) {
      await writer.deleteArchive();
    } else {
      await writer.rewrite({ drop: names });
    }
    return names;
  }

  /**
   * Whether the archive holds nothing at the pair's names (`free`), exactly the pair (`same`: the version's bytes, and the
   * sidecar's bytes or no sidecar on both sides), or something else (`differs`, also for a sidecar entry without a version).
   */
  private async pairState(
    byName: ReadonlyMap<string, ArchiveEntry>,
    read: (name: string) => Promise<Uint8Array>,
    pair: PairEntry,
  ): Promise<'free' | 'same' | 'differs'> {
    const versionEntry = byName.get(pair.name);
    const sidecarEntry = byName.get(pair.name + META_SUFFIX);
    if (versionEntry === undefined && sidecarEntry === undefined) {
      return 'free';
    }
    if (versionEntry === undefined || !(await this.readHasBytes(read, versionEntry, pair.data))) {
      return 'differs';
    }
    if (pair.sidecar === undefined) {
      return sidecarEntry === undefined ? 'same' : 'differs';
    }
    return sidecarEntry !== undefined && (await this.readHasBytes(read, sidecarEntry, pair.sidecar)) ? 'same' : 'differs';
  }

  /**
   * Whether `entry`, read through `read` (the reader of a write in progress, or of the archive without a lock), holds
   * exactly `content`: size and CRC-32 first, so most entries are not read. An entry that can't be read doesn't.
   */
  private async readHasBytes(read: (name: string) => Promise<Uint8Array>, entry: ArchiveEntry, content: Uint8Array): Promise<boolean> {
    if (entry.size !== content.byteLength || entry.crc32 !== crc32(content)) {
      return false;
    }
    try {
      return sameBytes(await read(entry.name), content);
    } catch (error) {
      if (error instanceof ArchiveError) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Runs `act` under the lock of the archive part of `month` in `storageRoot` that holds an entry called `entryName` with
   * exactly the bytes `content`, after the archive layer checked the path and the lock holder looked at the entry again.
   * Claims only run under that lock, so a plain file that equals the entry and is no pair's claim in progress is a leftover.
   * The archive is made durable up to `storageRoot` before `act` runs (HK-31), since nothing of this call wrote it; a failed
   * sync rejects with an `io` archive error and `act` doesn't run. True when `act` ran. A part that can't be locked is an
   * error of the archive layer, as in `appendPairs`.
   */
  async actOnHeldEntry(storageRoot: string, month: string, entryName: string, content: Uint8Array, act: () => Promise<void>): Promise<boolean> {
    for (const { archivePath } of await this.archivesOfMonth(storageRoot, month)) {
      if (!(await this.hasBytes(archivePath, entryName, content))) {
        continue;
      }
      const ran = await this.archives.update(
        archivePath,
        async (writer) => {
          const entry = entriesByName(writer.directory.entries).get(entryName);
          return entry !== undefined && (await this.readHasBytes((name) => writer.readEntry(name), entry, content));
        },
        async (holds) => {
          if (holds) {
            await syncArchiveUpToRoot(this.deps, archivePath, storageRoot);
            await act();
          }
          return holds;
        },
      );
      if (ran) {
        return true;
      }
    }
    return false;
  }

  /**
   * The version at `entryName` in the first archive of `month` in `storageRoot` that holds it, as a version of `sourcePath`.
   * With `expected`, the first that holds it with that size and CRC-32: another part's entry of the name is another revision.
   */
  async versionOfEntry(storageRoot: string, month: string, entryName: string, sourcePath: string, expected?: ContentIdentity): Promise<Version | undefined> {
    const matches = (entry: ArchiveEntry): boolean =>
      entry.name === entryName && (expected === undefined || (entry.size === expected.size && entry.crc32 === expected.crc32));
    for (const { archivePath } of await this.archivesOfMonth(storageRoot, month)) {
      if ((await this.directoryOf(archivePath))?.entries.some(matches) === true) {
        return this.versionAt(archivePath, entryName, sourcePath);
      }
    }
    return undefined;
  }

  /** The archives of `month` in `storageRoot`, by part. */
  private async archivesOfMonth(storageRoot: string, month: string): Promise<ArchiveRef[]> {
    return (await this.layoutOf(storageRoot)).archives.filter((ref) => ref.month === month);
  }

  // Moves

  /** What the movers (`archiveMoves.ts`) work with: this store's one archive layer and guarded port, so every lock they take is a lock of the store. */
  moveKit(): MoveKit {
    return {
      archives: this.archives,
      files: this.guard,
      token: () => this.deps.config.host.token(),
      mayWrite: (storageRoot) => this.mayWrite(storageRoot),
      rulesOf: (storageRoot) => this.rulesOf(storageRoot),
      layoutOf: (storageRoot) => this.layoutOf(storageRoot),
      directoryOf: (archivePath) => this.directoryOf(archivePath),
      // The raw port: a storage root's own stamp is a look at a folder the guard has no root above.
      folderStamp: (folder) => this.deps.config.files.stamp(folder),
      syncFolderAbove: (root) => this.deps.config.files.syncFolder(this.deps.path.dirname(root)),
    };
  }

  // Warnings

  private warnOnce(key: string, warn: () => void): void {
    if (!this.warned.has(key)) {
      this.warned.add(key);
      warn();
    }
  }

  /** Says once per archive and kind that a version was kept as a plain file. */
  private keptPlain(sourcePath: string, archivePath: string, kind: string): void {
    this.warnOnce(`kept ${archivePath} ${kind}`, () => this.deps.log.warn(`Kept a plain version of ${sourcePath}: couldn't write to ${archivePath} (${kind}).`));
  }
}

/** What the movers get from the store: its archive layer, its guarded file port, and what it knows of roots and archives. */
export interface MoveKit {
  /** The store's one archive layer: its lock waits and its queue are the store's. */
  readonly archives: Archives;
  /** The archive port behind the boundary guard. */
  readonly files: ArchiveFiles;
  /** A fresh random token, for staged names. */
  token(): string;
  /** Whether archives in `storageRoot` may be written. */
  mayWrite(storageRoot: string): boolean;
  /** How the volume of `storageRoot` compares names, so entry folders match as the files they stand for. */
  rulesOf(storageRoot: string): Promise<VolumeRules>;
  /** The archive files at the top of `storageRoot`, and the folders there named like one. */
  layoutOf(storageRoot: string): Promise<RootLayout>;
  /** The directory of an archive, read without a lock; undefined when it is missing or can't be listed. */
  directoryOf(archivePath: string): Promise<ArchiveDirectory | undefined>;
  /**
   * The device, inode and so on of `folder`, undefined when there is none. The port's stamp doesn't follow a link at the
   * end of the path, so pass a real path. Two folders with one device and a nonzero inode are one folder.
   */
  folderStamp(folder: string): Promise<FileStamp | undefined>;
  /**
   * Flushes the entries of the folder that holds `root`, so a storage root that an operation created keeps its own name
   * across a crash. The raw port, for the same reason as `folderStamp`: the guard has no root above a storage root.
   */
  syncFolderAbove(root: string): Promise<void>;
}
