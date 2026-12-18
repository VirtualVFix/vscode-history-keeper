// Shared builders for the storage unit tests: projects, local times, versions, and a `HistoryCore` over the fake disk.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { HistoryChange, RecorderSource, StorageTrim } from '../../../src/contracts';
import { Archives, type ArchiveDirectory } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import { HistoryCore, type StoreArchiveDeps, type StoreSettings, type VolumeRules } from '../../../src/core/storage/historyCore';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import { DEFAULT_SETTINGS, type ProjectInfo, type Version, type VersionKind } from '../../../src/model';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { FakeClock, FakeHost } from '../archive/memoryFiles';
import { FakeArchiveFiles, type ArchiveCall } from './fakeArchiveFiles';
import { FakeFileSystem, RecordingLog, type FsCall } from './fakeFileSystem';
import { FakeTimers } from './fakeTimers';

export { utf8 } from './fakeFileSystem';

/** The first open project of the harness. */
export const ALPHA: ProjectInfo = { name: 'alpha', root: '/w/alpha' };
/** The second open project of the harness. */
export const BETA: ProjectInfo = { name: 'beta', root: '/w/beta' };

// Computed once with
// node -e "console.log(require('crypto').createHash('sha1').update(INPUT, 'utf8').digest('hex').slice(0, 8))"
/** `rootHash('/w/alpha')`. */
export const ALPHA_HASH = 'afcf74e2';
/** `rootHash('/w/beta')`. */
export const BETA_HASH = '64277688';

/** The home folder the harness gives the core, for `~` in `storage.folder`. */
export const HOME = '/home/u';
/** What `<globalStorageUri>/history` stands for in the tests. */
export const FALLBACK = '/gs/history';
/** A storage folder set by the user. */
export const DATA = '/data';

/** One second, in milliseconds. */
export const SECOND = 1000;
/** One day, in milliseconds. */
export const DAY = 24 * 60 * 60 * SECOND;

/** Milliseconds of a local date and time. Month is 1-12. Built from local parts, so tests don't depend on the zone. */
export function localTime(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

/** The 14-digit timestamp of these local parts, written out without going through the code under test. */
export function stamp(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${String(year).padStart(4, '0')}${two(month)}${two(day)}${two(hour)}${two(minute)}${two(second)}`;
}

/** The fixed "now" of the core tests: 2026-12-04 12:00:00 local time. */
export const NOW = localTime(2026, 12, 4, 12, 0, 0);
export const NOW_STAMP = '20261204120000';

/** A version for the pure rule tests. */
export function version(versionPath: string, time: number, kind: VersionKind = 'save', note?: string): Version {
  return {
    sourcePath: '/w/alpha/src/main.ts',
    versionPath,
    timestamp: '00000000000000',
    time,
    kind,
    ...(note === undefined ? {} : { note }),
  };
}

/** The settings `HistoryCore` reads, from the defaults. */
export function defaultStoreSettings(): StoreSettings {
  const {
    storageMode,
    storageFolder,
    storageArchive,
    daysLimit,
    maxVersionsPerFile,
    maxFileSizeMB,
    mergeWindow,
    skipUnchanged,
    enabled,
    exclude,
    excludeDotFiles,
    includeDotFiles,
    storageMaxSizeMB,
    storageTrimOrder,
  } = DEFAULT_SETTINGS;
  return {
    storageMode,
    storageFolder,
    storageArchive,
    daysLimit,
    maxVersionsPerFile,
    maxFileSizeMB,
    mergeWindow,
    skipUnchanged,
    enabled,
    exclude,
    excludeDotFiles,
    includeDotFiles,
    storageMaxSizeMB,
    storageTrimOrder,
  };
}

/** A `HistoryCore` over the fake disk, with everything it reads kept in fields a test can change between calls. */
export interface Harness {
  readonly core: HistoryCore;
  readonly fs: FakeFileSystem;
  readonly log: RecordingLog;
  /** Every change the core reported, in order. */
  readonly changes: HistoryChange[];
  /** Every size trim the core reported through `trimmed`, in order. */
  readonly trims: StorageTrim[];
  /** Read by the core on every call. */
  settings: StoreSettings;
  /** Read by the core on every call. */
  projects: ProjectInfo[];
  /** What the core's clock returns. */
  now: number;
  /** The core's timers. Only `timers.advanceTo` runs them, so a version window ends only when a test says so. */
  readonly timers: FakeTimers;
  /** The archive side, when the harness was built with `archive`. */
  readonly archive?: ArchiveKit;
}

/** A harness built with `archive`: the store keeps versions in monthly archives on the same fake disk. */
export interface ArchiveHarness extends Harness {
  readonly archive: ArchiveKit;
}

/** The PID of the store's own fake process. */
export const STORE_PID = 4242;
/** The PID of the "second window": another process on the same host, alive. */
export const OTHER_PID = 5151;
/** The host name both fake processes run on. */
export const ARCHIVE_HOST = 'test-host';

/**
 * Archive timings for the storage tests, on the archive host's fake clock: a lock waits 200 ms, so a lock timeout costs
 * no real time, and a lock without a heartbeat goes stale only after 5 s, so a live lock never looks stale in one test.
 */
export const HARNESS_ARCHIVE_TUNABLES: Partial<ArchiveTunables> = {
  lockWaitMs: 200,
  lockPollMs: 10,
  heartbeatMs: 100,
  staleMs: 5000,
  brokenRetryMs: 10,
  conflictRetries: 2,
};

/** What a test may set of the store's archive deps. Everything left out has a default. */
export interface ArchiveOptions {
  /** Merged over `HARNESS_ARCHIVE_TUNABLES`. */
  readonly tunables?: Partial<ArchiveTunables>;
  /** Default: every root may be written. `ArchiveKit.mayWrite` can change it later. */
  readonly mayWriteArchives?: (storageRoot: string) => boolean;
  /** Default: neither case nor Unicode folds. `'probe'` leaves it out, so the store probes the volume itself. */
  readonly volumeOf?: ((storageRoot: string) => Promise<VolumeRules>) | 'probe';
  /**
   * Makes this store another window next to the store of `peer`, on the same disk: the same archive clock, process
   * `PEER_PID` with tokens of its own, and each process sees the other alive. Default: the harness's own store process.
   */
  readonly peer?: ArchiveKit;
}

/** The PID of a second store built with `ArchiveOptions.peer`: a third process on the same host, alive. */
export const PEER_PID = 6161;

/**
 * The archive side of a harness: the port bridge over the harness's fake disk, the store's fake process, the archive
 * clock, and helpers to look into archives the way another program would (through a separate reader, so the bridge's
 * call record holds only the store's own calls and the second window's).
 */
export class ArchiveKit {
  /** The store's archive port; also the port of `otherWindow()`. */
  readonly files: FakeArchiveFiles;
  /** The clock of the archive layer: lock waits, heartbeats and stale judgments. Separate from the store's `now`. */
  readonly clock: FakeClock;
  /** The store's fake process: PID `STORE_PID`, sees `OTHER_PID` alive. */
  readonly host: FakeHost;
  /** The tunables the store got. */
  readonly tunables: Partial<ArchiveTunables>;
  /** Read by the store on every call, through `mayWriteArchives`. */
  mayWrite: (storageRoot: string) => boolean;
  private second: Archives | undefined;
  private readonly reader: Archives;

  constructor(
    private readonly fs: FakeFileSystem,
    options: ArchiveOptions,
  ) {
    this.clock = options.peer?.clock ?? new FakeClock();
    this.files = new FakeArchiveFiles(fs, this.clock);
    this.host =
      options.peer === undefined
        ? new FakeHost(this.clock, STORE_PID, ARCHIVE_HOST, new Set([OTHER_PID, PEER_PID]), 'a')
        : new FakeHost(this.clock, PEER_PID, ARCHIVE_HOST, new Set([STORE_PID, OTHER_PID]), 'e');
    this.tunables = { ...HARNESS_ARCHIVE_TUNABLES, ...options.tunables };
    this.mayWrite = options.mayWriteArchives ?? (() => true);
    // A reader with its own port: what it reads stays out of `files.calls`.
    this.reader = new Archives({
      files: new FakeArchiveFiles(fs, this.clock),
      host: new FakeHost(this.clock, 9999, ARCHIVE_HOST, new Set([STORE_PID, OTHER_PID]), 'c'),
      log: new RecordingLog(),
      tunables: this.tunables,
    });
  }

  /** The `archive` deps the store gets. */
  deps(options: ArchiveOptions): StoreArchiveDeps {
    const volumeOf = options.volumeOf ?? (async (): Promise<VolumeRules> => ({ foldsCase: false, foldsUnicode: false }));
    return {
      files: this.files,
      host: this.host,
      tunables: this.tunables,
      mayWriteArchives: (storageRoot) => this.mayWrite(storageRoot),
      ...(volumeOf === 'probe' ? {} : { volumeOf }),
    };
  }

  /**
   * An independent `Archives` on the same files, as another VS Code window: PID `OTHER_PID` on the same host, the same
   * clock and tunables, its own log. The same instance on every call.
   */
  otherWindow(): Archives {
    this.second ??= new Archives({
      files: this.files,
      host: new FakeHost(this.clock, OTHER_PID, ARCHIVE_HOST, new Set([STORE_PID]), 'b'),
      log: new RecordingLog(),
      tunables: this.tunables,
    });
    return this.second;
  }

  /** The archive's directory as a lock-free reader sees it, or undefined when there is no archive. */
  async directory(archivePath: string): Promise<ArchiveDirectory | undefined> {
    return this.reader.read(archivePath);
  }

  /** The names of the archive's live entries in directory order, or undefined when there is no archive. */
  async names(archivePath: string): Promise<string[] | undefined> {
    return (await this.directory(archivePath))?.entries.map((entry) => entry.name);
  }

  /** The bytes of one entry. */
  async bytes(archivePath: string, entryName: string): Promise<Uint8Array> {
    return this.reader.readEntry(archivePath, entryName);
  }

  /** The text of one entry. */
  async text(archivePath: string, entryName: string): Promise<string> {
    return new TextDecoder().decode(await this.bytes(archivePath, entryName));
  }

  /** Writes an archive of these entries (stored, built by the tests' own zip builder) at `archivePath`, as another program would. */
  plant(archivePath: string, items: readonly ZipItem[]): void {
    this.fs.writeOutside(archivePath, zipBytes(items));
  }

  /** Writes the lock file of a live process on this host (`OTHER_PID`) next to `archivePath`, fresh by the archive clock. */
  plantLock(archivePath: string): void {
    const owner = { pid: OTHER_PID, host: ARCHIVE_HOST, token: '00000000000000bb', time: this.clock.time };
    this.fs.writeOutside(lockPathOf(archivePath), JSON.stringify(owner));
  }

  /**
   * The recorded reads of an entry of `archivePath`: reads of a local header, at an entry's offset with the header's
   * length for its name. Directory and end record reads don't count. `directory` is the archive as it was when the reads
   * happened.
   */
  entryReads(archivePath: string, directory: ArchiveDirectory): ArchiveCall[] {
    const headers = new Set(directory.entries.map((entry) => `${entry.offset}:${30 + Buffer.byteLength(entry.name, 'utf8')}`));
    return this.files.readsOf(archivePath).filter((call) => headers.has(`${call.position ?? -1}:${call.length ?? -1}`));
  }
}

/** What `harness` starts with. */
export interface HarnessOptions {
  readonly settings?: Partial<StoreSettings>;
  readonly projects?: readonly ProjectInfo[];
  readonly now?: number;
  /** A disk seeded before the core is built. */
  readonly fs?: FakeFileSystem;
  /** Where the core keeps the record of a storage move that stopped part way. Omitted: only in memory. */
  readonly moveJournal?: MoveJournalPort;
  /**
   * Monthly archives on the same fake disk: `true` for the defaults, or the settings to change. Omitted: the core gets no
   * `archive` deps and works as before archives.
   */
  readonly archive?: true | ArchiveOptions;
  /** Where the core reports its work for the metrics page. Omitted: the core gets no source and measures nothing. */
  readonly metrics?: RecorderSource;
}

/**
 * Builds a `HistoryCore` with posix paths, home `/home/u`, fallback folder `/gs/history`, projects alpha and beta,
 * the default settings with `mergeWindow` 0 (every save is written at once, as the tests written before the version
 * window expect; a window test sets its own), fake timers and the clock at `NOW`. With `archive`, the core also gets
 * archive deps on a port over the same disk (see `ArchiveKit`). Call it inside a test, not in a hook, so each test fails
 * on its own.
 */
export function harness(options: HarnessOptions & { readonly archive: true | ArchiveOptions }): ArchiveHarness;
export function harness(options?: HarnessOptions): Harness;
export function harness(options: HarnessOptions = {}): Harness {
  const fs = options.fs ?? new FakeFileSystem();
  const log = new RecordingLog();
  const changes: HistoryChange[] = [];
  const trims: StorageTrim[] = [];
  const state = {
    settings: { ...defaultStoreSettings(), mergeWindow: 0, ...options.settings },
    projects: [...(options.projects ?? [ALPHA, BETA])],
    now: options.now ?? NOW,
  };
  const timers = new FakeTimers(state);
  const archiveOptions = options.archive === true ? {} : options.archive;
  const archive = archiveOptions === undefined ? undefined : new ArchiveKit(fs, archiveOptions);
  const core = new HistoryCore({
    fs,
    path: path.posix,
    projects: () => state.projects,
    settings: () => state.settings,
    home: HOME,
    fallbackFolder: FALLBACK,
    now: () => state.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log,
    notify: (change) => changes.push(change),
    trimmed: (trim) => trims.push(trim),
    ...(options.moveJournal === undefined ? {} : { moveJournal: options.moveJournal }),
    ...(archive === undefined || archiveOptions === undefined ? {} : { archive: archive.deps(archiveOptions) }),
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
  });
  return Object.assign(state, { core, fs, log, changes, trims, timers }, archive === undefined ? {} : { archive });
}

/** The successful outcome of a save, or a failed assertion. */
export function savedVersion(outcome: Awaited<ReturnType<HistoryCore['saveVersion']>>): Extract<typeof outcome, { saved: true }> {
  assert.ok(outcome.saved, `expected a saved version, got ${outcome.saved ? '' : outcome.reason}`);
  return outcome;
}

/** A value without its undefined fields, for deep comparisons that treat an absent field and an undefined one alike. */
export function plain<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** The sidecar text for these fields. */
export function sidecarText(meta: Record<string, unknown>): string {
  return JSON.stringify(meta, null, 2) + '\n';
}

/** The paths of these versions, in order. */
export function pathsOf(versions: readonly Version[]): string[] {
  return versions.map((v) => v.versionPath);
}

/**
 * Accepts the staged write of a move's copy fallback for `destination`: `<name>.<unique>.hk-tmp` in the same folder. The
 * copy lands there before it is renamed into place, so failing this write fails the copy with nothing at `destination`.
 * The unique part has no dots, so a staged sidecar (`<name>.meta.json.<unique>.hk-tmp`) doesn't match.
 */
export function isStagedCopyOf(destination: string): (call: FsCall) => boolean {
  const folder = path.posix.dirname(destination);
  const escaped = path.posix.basename(destination).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stagedName = new RegExp(`^${escaped}\\.[A-Za-z0-9-]+${TEMP_SUFFIX.replace(/\./g, '\\.')}$`);
  return (call) => path.posix.dirname(call.path) === folder && stagedName.test(path.posix.basename(call.path));
}
