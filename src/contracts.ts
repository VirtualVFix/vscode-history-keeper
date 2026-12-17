// Interfaces between the sections. Storage (A) implements `HistoryStore`; Hooks and commands (B) and the Tree view (C) use it.
// Every doc comment here is part of the contract. Changes go through the manager.
import type { Disposable, Event, ExtensionContext } from 'vscode';
import type { HistoryFileSystem } from './core/storage/fileSystem';
import type { ServedVersions } from './documents/servedVersions';
import type { FileHistory, FileLocation, ProjectInfo, StorageMode, Version, VersionKind, VersionSource } from './model';

/** Where sections write warnings: the "History Keeper" output channel. A `LogOutputChannel` fits. */
export interface Log {
  /** Detail for diagnosing timing and ordering: shown in the channel at debug level, not a user-facing message. */
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** What changed in the history. Listeners refresh only what they show of these. */
export interface HistoryChange {
  /** Source files whose versions changed. Undefined when anything may have changed: a storage switch, a purge, a folder change. */
  readonly sourcePaths?: readonly string[];
}

/** What one size trim of a project's history did. */
export interface StorageTrim {
  /** The project whose history was trimmed, or undefined for `_external`. */
  readonly project: ProjectInfo | undefined;
  /** How many versions the trim removed. */
  readonly removed: number;
  /** Live bytes the trim freed. */
  readonly bytes: number;
  /** `storage.maxSizeMB` in bytes when the trim ran. */
  readonly limitBytes: number;
  /** True when the trim stopped over the limit because only versions it may not remove were left. */
  readonly stuck: boolean;
}

/** Where the store writes: the storage mode and the storage folder, absolute with `~` expanded. */
export interface StorageTarget {
  readonly mode: StorageMode;
  /** The effective storage folder: `storage.folder` expanded, or `<globalStorageUri>/history` when it's empty. */
  readonly folder: string;
}

/** What `saveVersion` keeps. */
export interface SaveRequest {
  readonly kind: VersionKind;
  /** The bytes to keep. Omitted: the source file as it is on disk now. */
  readonly content?: Uint8Array;
  /** One line, stored in the sidecar. */
  readonly note?: string;
  readonly source?: VersionSource;
  /** Milliseconds since the epoch for the name. Omitted: now. An `original` passes the file's modification time minus 1 s. */
  readonly time?: number;
  /** Keep it at once even when `skipUnchanged` would not or `mergeWindow` would hold it back: safety versions and checkpoints. */
  readonly force?: boolean;
  /**
   * The version folder the user was told the version goes to. When the file's version folder is another one at write
   * time (a storage move ran first), nothing is kept and the reason is `moved`.
   */
  readonly versionDir?: string;
  /**
   * Whether the file got history when the user was asked, or when an automatic request (an original, a save, a disk
   * capture) was allowed, by `enabled`, `exclude`, the dot rule (`excludeDotFiles`, `includeDotFiles`) and the storage
   * roots. When the file's eligibility is another one at write time (a setting changed while the save waited in a
   * queue), nothing is kept and the reason is `eligibilityChanged`. Checked with `versionDir`, before the source is
   * read, before a request is held for its merge window, and again when a held request is written. Checkpoints pass
   * none.
   */
  readonly eligibility?: HistoryEligibility;
}

/**
 * Whether a file gets history: `allowed`, or the setting that keeps it from getting any (`exclude`, `excludeDotFiles`,
 * `enabled`), or `storage` for a path inside a storage root.
 */
export type HistoryEligibility = 'allowed' | 'exclude' | 'excludeDotFiles' | 'enabled' | 'storage';

/** Why `saveVersion` kept nothing. */
export type SkipReason =
  /** The content equals the newest version and `skipUnchanged` is on. */
  | 'unchanged'
  /** Bigger than `maxFileSizeMB`. */
  | 'tooLarge'
  /** No content given and the source file doesn't exist. */
  | 'missing'
  /** The source is inside a storage root. */
  | 'insideStorage'
  /** `versionDir` was given and the file's version folder is another one now. */
  | 'moved'
  /** `eligibility` was given and the file's eligibility is another one now. */
  | 'eligibilityChanged'
  /** Held until the end of `mergeWindow`, then written. */
  | 'deferred';

/**
 * Why a save kept nothing, as the metrics page counts it: the store's answers, and two decisions that never reach one.
 * `superseded`: the hooks dropped a save whose bytes changed on disk before they were read, by a later save or another write.
 * `keptMarked`: a held write found a version of its second that is not a plain save (a checkpoint, a note, an original, a
 * copy kept before a restore, an agent's version) and kept it.
 */
export type MetricsSkipReason = SkipReason | 'superseded' | 'keptMarked';

/** Where the store and the hooks report their work for the metrics page. Exists only while `historyKeeper.metrics.enabled` is on. */
export interface MetricsRecorder {
  /** Monotonic milliseconds (`performance.now`), for the durations reported below. */
  now(): number;
  /** A version was written, by a request or by a held request at the end of its window. `bytes` is the version's size. */
  versionWritten(event: { kind: VersionKind; held: boolean; archived: boolean; ms: number; bytes: number; purged: number }): void;
  /** A save kept nothing: `deferred` for a request held for its window, `held` for a held request whose write kept nothing. */
  saveSkipped(reason: MetricsSkipReason, held: boolean): void;
  /** The hooks stopped a save before it reached the store. */
  saveBlocked(block: Exclude<HistoryEligibility, 'allowed'>): void;
  /** A version write threw. */
  saveFailed(held: boolean): void;
  /** Time spent waiting for an archive's lock. */
  lockWaited(ms: number): void;
  /** Time spent rewriting an archive. */
  archiveRewritten(ms: number): void;
  /** A purge ran and deleted `deleted` versions. */
  purgeRan(ms: number, deleted: number): void;
  /** A sweep ran. */
  sweepRan(ms: number): void;
  /** A line was logged at error level. */
  errorLogged(): void;
}

/** The recorder while metrics are on, undefined while off. Call sites ask each time and do nothing, not even read the clock, on undefined. */
export type RecorderSource = () => MetricsRecorder | undefined;

/** What `saveVersion` did. */
export type SaveOutcome =
  | {
      readonly saved: true;
      readonly version: Version;
      /** The version this one replaced: the one with the same timestamp. */
      readonly replaced?: Version;
      /** How many old versions of this file the purge after the save deleted. */
      readonly purged: number;
    }
  | { readonly saved: false; readonly reason: SkipReason };

/** What tells one version's bytes from another's: their size and CRC-32. */
export interface ContentIdentity {
  /** Bytes. */
  readonly size: number;
  /** CRC-32 of the bytes, unsigned. */
  readonly crc32: number;
}

/** What a storage move or a relocate left at its old place. */
export interface MoveReport {
  /**
   * Paths left where they were because something different was in the way at the new place (another version with the
   * same name, a folder against a file). Each is also named in the log. Empty when everything moved.
   */
  readonly left: readonly string[];
}

/** What History: Unpack Archives did. */
export interface UnpackReport {
  /** How many versions became plain version files. */
  readonly extracted: number;
  /**
   * Archived versions that stayed in their archive because something different was at their plain path, as paths
   * through the archive. Each is also named in the log. Empty when every archive was unpacked.
   */
  readonly left: readonly string[];
}

/** A storage move that stopped part way, kept across reloads until it finishes or the user keeps both. */
export interface PendingMove {
  /** Where the move started. */
  readonly previous: StorageTarget;
  /** Where it was going. */
  readonly next: StorageTarget;
  /** Storage roots that already sit under `next`, as their paths there. */
  readonly moved: readonly string[];
  /** Storage roots still to move, as their paths where they sit now (under `previous`, or where an earlier move left them). */
  readonly pending: readonly string[];
  /** Where `_external` sits now. */
  readonly externalAt: string;
}

/**
 * The history of this window's files, on disk. Every method reads or writes files, so they're all async.
 * Paths are absolute, as `Uri.fsPath` gives them.
 */
export interface HistoryStore extends Disposable {
  /**
   * Fires after the store changed versions, and when versions or sidecars change on disk in a storage root the store uses
   * (a coding agent writing a checkpoint, another window), debounced.
   */
  readonly onDidChange: Event<HistoryChange>;
  /** Fires after each size trim of a project's history, from a save or from `purge`. */
  readonly onDidTrim: Event<StorageTrim>;
  /** The mode and folder the store writes to now. It changes only through `applyStorageSettings`. */
  readonly target: StorageTarget;
  /** The folders of this window, in workspace folder order. Empty in a window without folders. */
  projects(): readonly ProjectInfo[];
  /** The open project whose root is the longest one that contains `path`, or undefined for a file outside every folder. */
  projectFor(path: string): ProjectInfo | undefined;
  /** Where the versions of `sourcePath` live under `target`. */
  locate(sourcePath: string): FileLocation;
  /** True for a path inside a storage root the store uses: `.history` folders and the storage folder. Never saved. */
  isHistoryPath(path: string): boolean;
  /** The version a file in a storage root holds, with its sidecar read, or undefined when its name isn't a version name. */
  versionAt(versionPath: string): Promise<Version | undefined>;
  /** The versions of `sourcePath`, newest first. Reads only that file's version folder. */
  listVersions(sourcePath: string): Promise<readonly Version[]>;
  /**
   * Keeps a version of `sourcePath`: checks the size and `skipUnchanged` (unless `force`; a `disk` request is also
   * skipped when equal to the newest version), replaces a version with the same timestamp, writes a temp file then
   * renames it, writes the sidecar when needed, then purges this file's old versions by `daysLimit` and
   * `maxVersionsPerFile`, never the one just written. A plain `save` or `disk` request (no note, no `source`, not
   * `force`) inside an open `mergeWindow` is held instead and answered `deferred`: the last one held is written at the
   * window's end. Doesn't check `enabled`, `exclude` or the dot rule: callers do.
   */
  saveVersion(sourcePath: string, request: SaveRequest): Promise<SaveOutcome>;
  /** Writes every request held for the end of its window now. A failed write is logged by the store, not thrown. */
  flushHeld(): Promise<void>;
  /** True while any request is held for the end of its window. */
  isHolding(): boolean;
  /** The bytes of a version. */
  readVersion(version: Version): Promise<Uint8Array>;
  /** Deletes versions and their sidecars. Missing ones are skipped. */
  deleteVersions(versions: readonly Version[]): Promise<void>;
  /** Deletes every version of `sourcePath`. Returns how many it deleted. */
  deleteFileHistory(sourcePath: string): Promise<number>;
  /** The files with history in an open project, newest change first, each with its versions. `deleted` for files gone from disk. */
  listFiles(project: ProjectInfo): Promise<readonly FileHistory[]>;
  /**
   * Runs `daysLimit` and `maxVersionsPerFile` over the open projects' history and `_external`, and trims each of them to
   * `storage.maxSizeMB`. Returns how many versions it deleted, the trim's included.
   */
  purge(): Promise<number>;
  /** Moves the history of a renamed or moved file or folder, between projects and `_external` too. */
  moveHistory(oldPath: string, newPath: string): Promise<void>;
  /** True when `historyKeeper.storage.*` no longer match `target`, or a storage move is pending. */
  storageSettingsChanged(): boolean;
  /** The target `historyKeeper.storage.*` resolve to now, which `applyStorageSettings` would switch to. */
  settingsTarget(): StorageTarget;
  /** The storage move that stopped part way, or undefined. While one is pending, each root is read where it sits now. */
  pendingMove(): PendingMove | undefined;
  /**
   * Starts writing at `to` (default: where the settings say now). With `move`, first moves the history of this window's
   * projects and of `_external` from where each sits now to `to`, merging folders: an entry that clashes with a
   * different one stays where it was and is reported in `left`. A move that fails part way stays pending across
   * reloads, and the next call resumes it. Without `move`, a pending move is dropped and its roots stay where they
   * are. Fires one change.
   */
  applyStorageSettings(move: boolean, to?: StorageTarget): Promise<MoveReport>;
  /**
   * `folder` mode storage roots whose `project.json` names no open project, for Relocate Project: folders directly in
   * the storage folder whose name is the name and hash of the absolute root their `project.json` gives. Empty in
   * `project` mode.
   */
  orphanRoots(): Promise<readonly { readonly root: string; readonly project: ProjectInfo }[]>;
  /**
   * Merges a `folder` mode orphan root into `project`'s storage root and writes that root's `project.json`. Entries
   * that clash stay in the old root, reported in `left`, and the old root keeps its `project.json` so it can be
   * relocated again once they are sorted out.
   */
  relocate(oldRoot: string, project: ProjectInfo): Promise<MoveReport>;
  /**
   * Moves the agent checkpoints that are still plain version files (sidecar `"source": "agent"`, both files quiet for
   * 2 s) into their month's archive, in every storage root this window may write as archives. Does nothing while
   * `storage.archive` is `off`. A checkpoint whose name the archive holds with other bytes stays plain, with a warning.
   */
  sweep(): Promise<void>;
  /**
   * The archived version that a plain version file at `versionPath` became when the sweep or migration moved it into its
   * month's archive: the entry of that name in that month's archives of the same storage root. With `expected`, only an
   * entry with that size and CRC-32 counts, in whichever part of the month holds it, so a different revision of the same
   * name is never taken for the moved one. Undefined when there is none.
   */
  versionMovedFrom(versionPath: string, expected?: ContentIdentity): Promise<Version | undefined>;
  /**
   * Turns every archive in the storage roots of this window that may be written back into plain version files, never
   * replacing a file that is there: such a version stays in its archive and is reported in `left`. Each archive is then
   * rewritten without what was extracted, or deleted when nothing is left. Fires one change.
   */
  unpackArchives(): Promise<UnpackReport>;
  /**
   * Whether any storage root of this window holds a month's archive, in every place a root holds history now (both
   * places of a root whose move has begun).
   */
  holdsArchives(): Promise<boolean>;
}

/** One open project, or `_external`, with every place its root holds history now (both places while a storage move is pending). */
export interface CensusOwner {
  /** The project's name, or `_external`. */
  readonly name: string;
  readonly roots: readonly string[];
}

/**
 * One archive as the storage count reads it: its entries (the directory's own list, not a copy), or why they can't be
 * counted. `damaged`: the directory was read and is broken, so the zip needs repair. `unreadable`: it couldn't be read at
 * all (no permission, a failing disk, a refused path), which says nothing about the zip itself.
 */
export type CensusArchive =
  | { readonly archivePath: string; readonly problem?: undefined; readonly entries: readonly { readonly name: string }[] }
  | { readonly archivePath: string; readonly problem: 'damaged' | 'unreadable' };

/** Set `cancelled` to stop a storage count: no read of the census port starts after it. */
export interface CensusCancel {
  readonly cancelled: boolean;
}

/**
 * What one storage count may use: read-only, so counting never changes what is stored. Each port has its own boundary
 * decisions, made fresh for its count and never shared with the store's operations.
 */
export interface CensusPort {
  /** Every open project and `_external`, with the roots that hold their history now. */
  owners(): readonly CensusOwner[];
  /** Names and types of the entries directly in `path`, through this count's own boundary guard. */
  readDirectory: HistoryFileSystem['readDirectory'];
  /** What is at `path`, or undefined. */
  stat: HistoryFileSystem['stat'];
  /**
   * The archives directly in `root`, one at a time. Never writes or repairs; a refused path is logged once per session,
   * as the store's own reads log it. Rejects when `root` can't be listed;
   * stops, with no further read, once the count's cancel is set.
   */
  archiveIndexes(root: string): AsyncIterable<CensusArchive>;
  /** How the volume of `root` names one source folder: the key two spellings of the same folder share. */
  folderKey(root: string): Promise<(folder: string) => string>;
}

/** Opens a census port for one storage count. */
export interface CensusSource {
  open(cancel: CensusCancel): CensusPort;
}

/** The History view's selection, which Compare Selected reads when it runs from the palette. */
export interface VersionSelection {
  /** The version rows selected in the visible History view, in selection order. Empty when none. */
  selected(): readonly Version[];
}

/** What a version row passes to a command. */
export interface VersionTarget {
  readonly kind: 'version';
  readonly version: Version;
}

/** What a file row passes to a command. */
export interface FileTarget {
  readonly kind: 'file';
  readonly sourcePath: string;
  /** True when the source file is gone from disk. */
  readonly deleted: boolean;
}

/** Whether a command argument is a version row. */
export function isVersionTarget(arg: unknown): arg is VersionTarget {
  if (!isRecord(arg) || arg['kind'] !== 'version') {
    return false;
  }
  const version = arg['version'];
  return isRecord(version) && typeof version['versionPath'] === 'string' && typeof version['sourcePath'] === 'string';
}

/** Whether a command argument is a file row. */
export function isFileTarget(arg: unknown): arg is FileTarget {
  return isRecord(arg) && arg['kind'] === 'file' && typeof arg['sourcePath'] === 'string' && typeof arg['deleted'] === 'boolean';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** What a section's activate function returns. `testHooks` reaches the integration tests only in test mode. */
export interface SectionActivation {
  readonly testHooks?: unknown;
}

/** What the storage section's activate function returns. */
export interface StorageActivation extends SectionActivation {
  readonly store: HistoryStore;
  /** Opens the read-only port each storage count walks. */
  readonly census: CensusSource;
}

/** What the tree section's activate function returns. */
export interface TreeActivation extends SectionActivation {
  readonly selection: VersionSelection;
}

/** `activateStorage` in `src/storage/index.ts`. */
export type ActivateStorage = (context: ExtensionContext, log: Log, metrics: RecorderSource) => StorageActivation;
/** `activateTree` in `src/tree/index.ts`. */
export type ActivateTree = (context: ExtensionContext, store: HistoryStore, log: Log, served: ServedVersions) => TreeActivation;
/** `activateHooks` in `src/hooks/index.ts`. */
export type ActivateHooks = (
  context: ExtensionContext,
  store: HistoryStore,
  selection: VersionSelection,
  log: Log,
  served: ServedVersions,
  metrics: RecorderSource,
) => SectionActivation;

/** What `activate` returns. Integration tests get it from `extensions.getExtension(EXTENSION_ID).exports`. */
export interface HistoryKeeperApi {
  readonly store: HistoryStore;
  /** Only when `context.extensionMode` is `Test`. Each section reads its own field and casts it to its own hooks type. */
  readonly test?: {
    readonly storage?: unknown;
    readonly hooks?: unknown;
    readonly tree?: unknown;
    readonly metrics?: unknown;
  };
}
