// The history store's logic over a file system port. The `vscode` store in `src/storage/` wraps it with events and
// watchers. Method docs that match `HistoryStore` in `src/contracts.ts` follow that contract.
import { randomBytes } from 'node:crypto';
import * as nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import type {
  CensusSource,
  ContentIdentity,
  HistoryChange,
  HistoryEligibility,
  Log,
  MoveReport,
  PendingMove,
  RecorderSource,
  SaveOutcome,
  SaveRequest,
  SkipReason,
  StorageTarget,
  StorageTrim,
  UnpackReport,
} from '../../contracts';
import {
  EXTERNAL_FOLDER,
  META_SUFFIX,
  PROJECT_FILE,
  PROJECT_HISTORY_FOLDER,
  type FileHistory,
  type FileLocation,
  type ProjectInfo,
  type Settings,
  type TrimOrder,
  type Version,
  type VersionMeta,
} from '../../model';
import { parseArchiveFileName } from '../archive/names';
import { historyVerdict } from '../rules/historyRules';
import { afterEnd, afterWrite, isPlainRequest, onArrival, sameSourcePath, windowKey, type OpenWindow } from '../rules/versionWindow';
import { ArchiveIntake, batchesOf, INTAKE_CHUNK_SIZE, QUIET_MS, type IntakeKind, type PlainPair } from './archiveIntake';
import { ArchiveMover, fileRenamer, folderRenamer, type EntryFile, type Renamer, type RootBirth } from './archiveMoves';
import { entryFileName, entryFolderOf, isArchiveRelatedName, joinEntry, monthOf, versionPathOfEntry } from './archivePaths';
import {
  ArchiveStore,
  type ArchivedVersion,
  type ArchiveSaveRequest,
  type ArchiveSaveResult,
  type PlainTwin,
  type RemoveMode,
  type SizeLockHold,
  type StoreArchiveDeps,
} from './archiveStore';
import { BoundaryFileSystem } from './boundary';
import { countEligibilityChange } from '../metrics/eligibilityCount';
import { eligibilityOfVerdict } from './eligibility';
import { fileHolds, fileMatchesIdentity } from './fileBytes';
import type { EntryStat, EntryType, HistoryFileSystem, ListedEntryType } from './fileSystem';
import { listedAt, type MergeContext, removeEmptyFolders } from './folderMove';
import { pushAll } from './lists';
import { moveFileVersions, moveFolderVersions, moveStorageRoot, removeEmptiedRoot, type RootMove } from './historyMoves';
import { BYTES_PER_MB, measureRootSizes, plainVersionBytes, plainVersionStats, sumOf, writtenFootprint, type PlainStamp, type PlainStats, type RootSize, type SizeDeps } from './historySize';
import {
  externalRoot,
  externalSourceDir,
  folderRootName,
  isHistoryPath,
  isInside,
  joinRelative,
  locate,
  projectFor,
  projectStorageRoot,
  resolveStorageFolder,
  type RootTargets,
  splitStoragePath,
  storageFolders,
  storageRoots,
  storageTarget,
  targetOfRoot,
} from './layout';
import {
  EXTERNAL_ID,
  extraPlaces,
  markDone,
  markStarted,
  type MoveJournal,
  type MoveJournalPort,
  parseJournal,
  placeOf,
  rootId,
  sameTarget,
} from './moveJournal';
import {
  formatTimestamp,
  parseVersionFileName,
  tempFileName,
  TEMP_SUFFIX,
  versionFileName,
  versionNameOfSidecar,
  type ParsedVersionName,
} from './names';
import { readProjectFile, writeProjectFile } from './projectFile';
import { RootSizes, SIZE_REFRESH_MS } from './rootSizes';
import { exceedsSizeLimit, newestFirst, selectPurge, sizeLimitBytes } from './rules';
import { deleteIfFile } from './safeDelete';
import { MAX_SIDECAR_BYTES, needsSidecar, serializeSidecar } from './sidecar';
import { SizeChecks, type ProtectedSave, type SizeCheck } from './sizeChecks';
import { bytesToFree, isKept, selectSizeTrim, type KeepPaths, type KeepTest, type SizedFile, type SizeTrimPick } from './sizeTrim';
import { buildVersion, readMeta, versionsInEntries, walkVersions, withMeta, type FolderDeps } from './versionFolder';
import { ArchiveUnpacker, emptyTally } from './unpack';
import { foldFolder } from './volume';
import { WriteQueue } from './writeQueue';

/** The settings the store reads. Read again for every operation, so a change applies at once (except the target). */
export type StoreSettings = Pick<
  Settings,
  | 'storageMode'
  | 'storageFolder'
  | 'storageArchive'
  | 'daysLimit'
  | 'maxVersionsPerFile'
  | 'maxFileSizeMB'
  | 'storageMaxSizeMB'
  | 'storageTrimOrder'
  | 'mergeWindow'
  | 'skipUnchanged'
  | 'enabled'
  | 'exclude'
  | 'excludeDotFiles'
  | 'includeDotFiles'
>;

export type { StoreArchiveDeps } from './archiveStore';
export type { VolumeRules } from './volume';

/** What `HistoryCore` works with. */
export interface HistoryCoreDeps {
  readonly fs: HistoryFileSystem;
  /** Path rules of the platform. Default: `node:path`. */
  readonly path?: PlatformPath;
  /** The open projects, in workspace folder order. Read on every call, so folder changes apply at once. */
  projects(): readonly ProjectInfo[];
  /** The current settings. Read on every call. */
  settings(): StoreSettings;
  /** The home folder, for `~` in `storage.folder`. */
  readonly home: string;
  /** The folder used when `storage.folder` is empty or unusable: `<globalStorageUri>/history`. */
  readonly fallbackFolder: string;
  /** Milliseconds since the epoch. Default: `Date.now`. */
  now?(): number;
  /** Starts a timer that calls `fn` after `ms` milliseconds and returns its handle. Default: `setTimeout`. */
  setTimer?(ms: number, fn: () => void): unknown;
  /** Stops a timer `setTimer` started. Default: `clearTimeout`. */
  clearTimer?(handle: unknown): void;
  readonly log: Log;
  /** Called after every change the core makes, before the call that made it resolves. */
  notify(change: HistoryChange): void;
  /** Called after each size trim of a project's history, once the trim is done. */
  trimmed?(trim: StorageTrim): void;
  /**
   * Where a storage move that stopped part way is kept across reloads. Without it the core still tracks the move in
   * memory, and a reload forgets it.
   */
  readonly moveJournal?: MoveJournalPort;
  /** Monthly archives. Without it the store acts as with `storage.archive` `off` and lists no archive. */
  readonly archive?: StoreArchiveDeps;
  /** Where the core reports its work for the metrics page. Without it, or while it gives no recorder, nothing is measured. */
  readonly metrics?: RecorderSource;
}

/** The longest delay `setTimeout` takes; a longer window re-arms its timer when it fires early. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A plain request held until the end of its file's window: what to write, and the file's eligibility when it was held. */
interface HeldRequest {
  /** Its `time` is always set, so the version is named after when the request came in. */
  readonly request: SaveRequest;
  readonly eligibility: HistoryEligibility;
  /** The path as the request spelled it: the write uses it, whatever spelling the window was opened under. */
  readonly sourcePath: string;
}

/**
 * The open window of one file, with the timer that ends it. `serial` tells a timer that was replaced from the current one.
 * Windows are kept under `windowKey` of the path, and `sourcePath` is the spelling that opened this one.
 */
interface FileWindow {
  readonly sourcePath: string;
  readonly state: OpenWindow<HeldRequest>;
  readonly timer: unknown;
  readonly serial: number;
}

/** What the watcher reported for a path in a storage root. */
export type PlainChangeKind = 'create' | 'change' | 'delete';

/** The look the sweep has armed at one folder: its timer, when it is due, and the version files noted in the folder since. */
interface SweepCheck {
  readonly timer: unknown;
  readonly due: number;
  readonly versionPaths: Set<string>;
}

/** The message of a caught value, whatever was thrown. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a size trim removed. */
interface TrimResult {
  readonly removed: number;
  /** The source files of the versions the trim removed. */
  readonly sourcePaths: readonly string[];
}

/** A size trim that removed nothing. */
const NOTHING_TRIMMED: TrimResult = { removed: 0, sourcePaths: [] };

/** What `removeVersions` says: how many versions went, and which archives held a removal back or were full. */
interface RemovalReport {
  readonly removed: number;
  /** An archive was busy (its lock, a clash with another window, a moved file): a later try may work. */
  readonly heldBack: boolean;
  /** The busy archives: the rest of the pass leaves them alone, so a lock is tried once a pass. */
  readonly heldBackArchives: readonly string[];
  /** Archives that can't be rewritten because they are full: their versions stay, and a trim picks others. */
  readonly fullArchives: readonly string[];
  /** Versions that were not there to remove (another window or program got there first): no removal of this call, and no failure. */
  readonly gone: number;
  /** The live bytes the removals really freed: each archive's directory before and after, the stamps of the plain files. */
  readonly freedBytes: number;
  /** The source files of the versions that really went. */
  readonly sourcePaths: readonly string[];
  /** The version paths found changed at delete time (another program wrote there, another window replaced the entry): they stay. */
  readonly changed: readonly string[];
}

/** What a `removeVersions` call has done so far, kept outside it so a failure part way still leaves it known. */
interface RemovalProgress {
  removed: number;
  gone: number;
  freedBytes: number;
  readonly sourcePaths: Set<string>;
  readonly changed: string[];
  readonly dirs: Set<string>;
  readonly heldBackArchives: string[];
  readonly fullArchives: string[];
}

/** The options of `removeVersions`; see there. */
interface RemoveOptions {
  readonly keepPath?: KeepPaths;
  readonly skippedBefore?: number;
  readonly identities?: ListedIdentities;
  readonly foldedRows?: ReadonlySet<string>;
  readonly reportPartial?: boolean;
}

/** What a drop that may fail part way did: the report, and the error that stopped it, when one did. */
interface DropOutcome {
  readonly report: RemovalReport;
  readonly failure?: { readonly error: unknown };
}

/** A removal that failed part way: `report` says what went before the failure, `failure` is the error. */
class PartialRemoval extends Error {
  constructor(
    readonly report: RemovalReport,
    readonly failure: unknown,
  ) {
    super(errorText(failure));
  }
}

/** What the size messages of the log call the history of `project`: its name, or `_external`. */
function historyName(project: ProjectInfo | undefined): string {
  return project?.name ?? EXTERNAL_FOLDER;
}

/** The key the size checks, trim notes and full archives of `project` are kept under: its root, or `_external`. */
function projectKey(project: ProjectInfo | undefined): string {
  return project?.root ?? EXTERNAL_FOLDER;
}

/** The limit and trim order a size verdict was taken under. */
interface SizeSettings {
  readonly limitBytes: number;
  readonly order: TrimOrder;
}

/** What one pass of `takeVersions` did. */
interface TakeResult {
  readonly removed: number;
  /** An archive was busy (its lock, a clash with another window, a moved file) at some point of the pass. */
  readonly heldBack: boolean;
  /** The last pick, whose `stuck` says whether the trim ran out of versions it may take. */
  readonly pick: SizeTrimPick;
  /** The pass stopped short with a version left out only because it is too recent (`RECENT_SAVE_GRACE_MS`). */
  readonly graceHeld: boolean;
  /** What the pass measured first, under the lock: what the project weighed when the trim began. */
  readonly firstSizes: readonly RootSize[];
  /** What the pass measured last, at the end of its last round: what the project weighs now. */
  readonly lastSizes: readonly RootSize[];
  /** The archives the trim removed versions from, the full and busy ones left out: the ones it may compact. */
  readonly touchedArchives: ReadonlySet<string>;
  /** The source files of the versions the trim really removed. */
  readonly sourcePaths: readonly string[];
  /** The error that stopped the pass part way, when a removal failed: what went before it is counted. */
  readonly failure?: { readonly error: unknown };
  /** The live bytes the removals of the pass counted as freed. */
  readonly freedBytes: number;
  /** The measure at the end of the last round failed after a failed removal: `lastSizes` is an older one. */
  readonly lastMeasureFailed: boolean;
  /** The storage moved in a gap and the pass stopped there: its sizes are of the old roots. */
  readonly ended: boolean;
}

/** What `takeVersions` carries from slice to slice of a pass, the fields of `TakeResult` among it. */
interface PassProgress {
  /** The archives left out of this pass: full ones, known or found now, and busy ones. */
  readonly leftOut: Set<string>;
  /** The full archives this pass found, for the info line after it. */
  readonly foundFull: string[];
  /** The archive of every archived version listed in this pass, by version path. */
  readonly archivesOf: Map<string, string>;
  /** Every version a batch asked to remove: their archives are the ones the pass may compact. */
  readonly asked: Version[];
  readonly sourcePaths: Set<string>;
  /** The versions found changed at delete time: left out for the rest of the pass. */
  readonly changedVersions: Set<string>;
  removed: number;
  freedBytes: number;
  heldBack: boolean;
  /** The size lock was lost (taken or broken by another window) and the round stopped. */
  lockLost: boolean;
  /** The pass took the size lock again once, after losing it: a second loss ends it. */
  retaken: boolean;
  lastMeasureFailed: boolean;
  failure: { readonly error: unknown } | undefined;
  pick: SizeTrimPick;
  firstSizes: readonly RootSize[];
  /** The last measure of the pass. */
  sizes: readonly RootSize[];
}

/** A project's versions as a size trim lists them: sized by file, the archive of each archived one, and what to compare at removal. */
interface SizedListing {
  readonly files: SizedFile[];
  readonly archives: Map<string, string>;
  readonly identities: ListedIdentities;
}

/** The setup of one round of a pass: the bytes it sets out to free, the listing it picked from, and the pick in batches. */
interface RoundPlan {
  readonly want: number;
  readonly listed: SizedListing;
  readonly batches: Version[][];
}

/** What the batches of one round did so far. */
interface RoundProgress {
  /** The live bytes the round's batches really freed. */
  freed: number;
  /** Something changed that the next pick sees: a version went or was gone, an archive or a version was left out. */
  progressed: boolean;
}

/** The size lock a trim holds. A pass that loses it takes it again, once, and what is held then is in `current`. */
interface SizeLockRef {
  current: SizeLockHold;
}

/** What a pass checks before each of its slices: that the storage is still the one it began on. */
interface PassGuard {
  readonly project: ProjectInfo | undefined;
  /** `storageEpoch` when the pass began. */
  readonly epoch: number;
  /** The check that set the pass off: it goes stale when the storage moves. None for a Purge. */
  readonly check: SizeCheck | undefined;
  /** The roots the pass works on: the ones its check measured, or the ones its first slice found. */
  roots: readonly string[] | undefined;
}

/** What the first slice of a pass found when it took the size lock: the settings and roots the pass runs on, and the lock. */
interface PassStart {
  readonly settings: StoreSettings;
  readonly limitBytes: number;
  readonly taken: SizeSettings;
  readonly roots: readonly string[];
  readonly lock: SizeLockRef;
}

/** What the first slice of a pass found before the size lock: what `PassStart` holds without the lock, and the measure that said the project is over. */
interface PassPrelude {
  readonly settings: StoreSettings;
  readonly limitBytes: number;
  readonly taken: SizeSettings;
  readonly roots: readonly string[];
  /** The measure before the lock. */
  readonly before: readonly RootSize[];
}

/** A size lock hold that is gone: what a switch leaves a pass in place of the lock it let go of. */
const LOST_HOLD: SizeLockHold = { release: () => Promise.resolve(), held: false };

/** One run of failed forced compactions of a zip: how many, and how the file looked after the last one. */
interface CompactionEpisode {
  readonly failures: number;
  readonly size: number;
  readonly mtime: number;
}

/** What a slice answers when the storage moved since its pass began: it did nothing. */
const PASS_ENDED = Symbol('pass ended');

/** Most plain versions one batch of a size trim removes: a batch is one queued task, so the queue turns over after it. */
const PLAIN_BATCH_SIZE = 200;

/** What a size trim may not take beyond what the saves of this window protect, and how long it waits for the size lock. */
interface TrimOptions {
  /** The version paths of the check that set the trim off. None for a Purge, which has no save to protect. */
  readonly keep?: ReadonlySet<string>;
  /** A background trim tries the size lock once; a Purge waits for it. */
  readonly wait: 'once' | 'wait';
  /** The size check that set the trim off. It goes stale when the storage moves. None for a Purge. */
  readonly check?: SizeCheck;
  /** The storage epoch the caller began on, when it began before the trim was asked for (a Purge). */
  readonly epoch?: number;
}

/** What a listing of a project's versions knows of each version for a batch to compare with the disk before it removes one. */
interface ListedIdentities {
  /** The stamps of the plain files and sidecars, by version path. */
  readonly plain: ReadonlyMap<string, PlainStats>;
  /** The size and CRC-32 of the archived entries, by version path. */
  readonly archived: ReadonlyMap<string, { readonly size: number; readonly crc32: number }>;
  /** The version paths of the archived rows that the listing folded a plain copy into: the only rows whose twin a removal looks for. */
  readonly foldedRows: ReadonlySet<string>;
}

/**
 * A pick grouped by container, each group a batch: one batch for each archive (one lock, one rewrite), and the plain files
 * together in chunks of `PLAIN_BATCH_SIZE`. A batch sits at the earliest pick of its versions (a plain chunk at the earliest
 * of its own, not of all the plain ones), the batches are ordered by that place, and a group keeps the order of its picks.
 */
function batchesByContainer(drop: readonly Version[], archiveOf: (version: Version) => string | undefined): Version[][] {
  const groups = new Map<string, { at: number; versions: Version[] }>();
  const plain: { at: number; version: Version }[] = [];
  drop.forEach((version, at) => {
    const archivePath = archiveOf(version);
    if (archivePath === undefined) {
      plain.push({ at, version });
      return;
    }
    const group = groups.get(archivePath) ?? { at, versions: [] };
    group.versions.push(version);
    groups.set(archivePath, group);
  });
  const placed: { readonly at: number; readonly batch: Version[] }[] = [...groups.values()].map(({ at, versions }) => ({ at, batch: versions }));
  for (let from = 0; from < plain.length; from += PLAIN_BATCH_SIZE) {
    const chunk = plain.slice(from, from + PLAIN_BATCH_SIZE);
    // The chunk's picks are in pick order, so the first is its earliest.
    placed.push({ at: chunk[0]?.at ?? 0, batch: chunk.map(({ version }) => version) });
  }
  return placed.sort((a, b) => a.at - b.at).map(({ batch }) => batch);
}

/** Whether two stamps are the same file as far as a stat tells (both missing counts). */
function sameStamp(a: PlainStamp | undefined, b: PlainStamp | undefined): boolean {
  return a?.size === b?.size && a?.mtime === b?.mtime;
}

/** `items` in chunks of `INTAKE_CHUNK_SIZE`, each one queued task of an intake. */
function chunksOf<T>(items: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / INTAKE_CHUNK_SIZE) }, (_, n) => items.slice(n * INTAKE_CHUNK_SIZE, (n + 1) * INTAKE_CHUNK_SIZE));
}

/** Waits until `ready()` says so, looking again each time `waiters` are woken. */
async function waitUntil(ready: () => boolean, waiters: (() => void)[]): Promise<void> {
  while (!ready()) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
}

/** Wakes every waiter in `waiters` and empties the list. */
function wakeAll(waiters: (() => void)[]): void {
  waiters.splice(0).forEach((wake) => wake());
}

/** The versions of one source file under some storage roots, plain and archived. */
interface FileGroup {
  readonly sourcePath: string;
  readonly plain: Version[];
  readonly archived: ArchivedVersion[];
}

/** The versions of a folder read from names alone, and the names of the sidecars next to them. */
interface NameListing {
  readonly versions: readonly Version[];
  /** The plain ones among `versions`. */
  readonly plain: readonly Version[];
  readonly sidecars: ReadonlySet<string>;
  /** The archived ones among `versions`, by version path. */
  readonly archived: ReadonlyMap<string, ArchivedVersion>;
}

/** Whether a top-level entry of a storage root is an archive file or one the archive layer keeps beside it: the plain merge leaves it to the archive mover. */
function isArchiveFile(name: string, type: ListedEntryType): boolean {
  return type === 'file' && isArchiveRelatedName(name);
}

/** A plain file that `deleteTwin` took by renaming it from `publicPath` to the staged name `staged`. */
interface ClaimedFile {
  readonly staged: string;
  readonly publicPath: string;
}

/** The archived versions a rename moves, as either the file's or the folder's: the rename reports the two kinds apart. */
interface ArchivedSelection {
  readonly kind: 'file' | 'folder';
  readonly renamer: Renamer;
}

/**
 * What makes two archived entries at two places of a root one entry: the name in its archive, the size and the CRC-32, and
 * what its sidecar says (kind, whole note and source), so the same bytes with other labels stay two versions.
 */
function archivedKey(found: ArchivedVersion): string {
  const { kind, note, noteDigest, source } = found.version;
  return [found.entryName, found.entry.size, found.entry.crc32, kind, note ?? '', noteDigest ?? '', source ?? ''].join('\0');
}

/** The source path of a parsed version name when it names the file at `loc`, else undefined. */
function sourceOfParsed(loc: FileLocation, parsed: ParsedVersionName): string | undefined {
  return parsed.name === loc.name && parsed.ext === loc.ext ? loc.sourcePath : undefined;
}

/**
 * Whether a rename failed because something is at the target: Node's `EEXIST`, VS Code's `FileSystemError` code
 * (`EntryExists`, `FileExists`), or a message that says the target exists. The port has no error type of its own.
 */
function isExistsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (typeof code === 'string' && /^(EEXIST|EntryExists|FileExists)$/.test(code)) || (typeof message === 'string' && /already exists/i.test(message));
}

/** A folder mode storage root that belongs to no open project, with the project its `project.json` names. */
export interface OrphanRoot {
  readonly root: string;
  readonly project: ProjectInfo;
}

/**
 * The history store without `vscode`: layout, saving, listing, purge, moves, storage switches and relocate. Writes run
 * one at a time, so a save and a move of the same file can't interleave.
 */
export class HistoryCore {
  private readonly path: PlatformPath;
  /** The port behind the boundary guard: every path in a storage root is checked by real path. */
  private readonly fs: HistoryFileSystem;
  private readonly boundary: BoundaryFileSystem;
  /** The paths the file guards warned about, the store's and every count's: a refused path warns once per session. */
  private readonly boundaryWarned = new Set<string>();
  /** The monthly archives, when the host gave the core a port for them. */
  private readonly archiveStore: ArchiveStore | undefined;
  private readonly folderDeps: FolderDeps;
  /** Moves archived history along with its files, when archives are on. */
  private readonly mover: ArchiveMover | undefined;
  /** The root a running relocate moves out of: the archive guard allows its archives while it runs. */
  private relocating: readonly string[] = [];
  private readonly queue = new WriteQueue();
  /** The size of each storage root as this window knows it, so a save lists a project in full only when it has to. */
  private readonly rootSizes = new RootSizes(() => this.now());
  /** The size check pending for each project (`project.root`, or `_external`): a save while one is pending joins it. */
  private readonly sizeChecks = new SizeChecks();
  /** The archives a size trim found full, per project key, as they looked then: a trim leaves them alone until they change. */
  private readonly fullArchives = new Map<string, Map<string, { readonly size: number; readonly mtime: number }>>();
  /**
   * The reason (by `projectKey`) of the last line about a trim that was held back (the size lock, busy archives, versions of
   * the last minute): one line per reason in an episode, until a pass takes something or finds the project under the limit.
   */
  private readonly busyNoted = new Map<string, string>();
  /** The zips whose forced compaction after a size trim failed, by project (`projectKey`): the next eligible pass or a Purge compacts them. */
  private readonly compactionsOwed = new Map<string, Set<string>>();
  /** How often each owed zip failed its forced compaction in a row, by project and zip: the log warns once per episode. */
  private readonly compactionFailures = new Map<string, Map<string, CompactionEpisode>>();
  /** The size pass running for each project (`projectKey`): a trim asked for meanwhile waits for it. */
  private readonly passes = new Map<string, Promise<void>>();
  /** The size lock hold of the pass running for each project (`projectKey`), so a switch can let go of it before it moves anything. */
  private readonly passLocks = new Map<string, SizeLockRef>();
  /** Counts the storage switches, moves and relocates: a pass that began before one of them ends at its next slice. */
  private storageEpoch = 0;
  /** Whether the debug line about a drain or a dispose was written since the last drain began. */
  private drainNoted = false;
  /** The version window of each source file that has one open, by `windowKey` of its path. A file that isn't here is idle. */
  private readonly windows = new Map<string, FileWindow>();
  private windowSerial = 0;
  /** Set by `dispose`: no window opens any more, and every plain request is written at once. */
  private disposed = false;
  /** Moves plain pairs into archives (migration and sweep), when archives are on. */
  private readonly intake: ArchiveIntake | undefined;
  /** The sweep check armed for each folder with plain files that changed on disk, by folder. Cleared on `dispose`. */
  private readonly sweepChecks = new Map<string, SweepCheck>();
  /** The migrations asked for so far, one after the other: a second ask waits for the first instead of walking the same roots. */
  private migration: Promise<void> = Promise.resolve();
  /** How many migrations, sweeps, sweep checks, folder looks and Unpacks run now, or wait for the one before them. See `whenIdle`. */
  private activeWork = 0;
  /** The folders whose look is queued and has not started, so a create event for one of them or below adds no look. */
  private readonly pendingLooks = new Set<string>();
  /** What `whenIdle` calls wait on: woken whenever work ends or a sweep check goes. */
  private idleWaiters: (() => void)[] = [];
  /** How many `flushHeld` calls are running: no migration batch starts meanwhile, so the drain waits for at most one batch. */
  private flushing = 0;
  /** How many intake passes (`intakeRoots`) are running, and who waits for one to end. A `flushHeld` waits for them, see there. */
  private intakeRuns = 0;
  private intakeEnded: (() => void)[] = [];
  private readonly warnedFolders = new Set<string>();
  /** Storage roots whose `project.json` a folder of history blocks, warned about once each. */
  private readonly warnedIdentities = new Set<string>();
  private currentTarget: StorageTarget;
  /** The storage move that stopped part way, if one did. While it is set, each root sits where `placeOf` says. */
  private journal: MoveJournal | undefined;
  /** Where each root sits now, in the form the layout functions take. */
  private readonly targets = (project: ProjectInfo | undefined): StorageTarget => this.targetOf(project);

  /**
   * Every place where roots hold history, in the form the layout functions take: `targets` first, then one function per
   * extra place (see `extraPlaces`) that some root has. The `n`th of those gives each root its `n`th extra place, or where
   * it sits when it has fewer. A root in the journal's `started` holds history at `next` too, and a root left over from
   * an earlier move at its `leftover` places, so reads go through all of them. Only `targets` without a pending move.
   */
  private targetsByPlace(): RootTargets[] {
    const journal = this.journal;
    if (journal === undefined) {
      return [this.targets];
    }
    const ids = new Set([...journal.started, ...Object.keys(journal.leftover)]);
    const count = Math.max(0, ...[...ids].map((id) => extraPlaces(journal, id).length));
    const extra = Array.from({ length: count }, (_, n) => (project: ProjectInfo | undefined) => extraPlaces(journal, rootId(project))[n] ?? this.targetOf(project));
    return [this.targets, ...extra];
  }

  /**
   * `read` over every place where roots hold history, without repeats. With one place it is `read(targets)` as is, so
   * without a pending move the answer is the layout function's own.
   */
  private acrossPlaces<T>(read: (targets: RootTargets) => readonly T[]): readonly T[] {
    const found = read(this.targets);
    const others = this.targetsByPlace().slice(1);
    return others.length === 0 ? found : [...new Set([...found, ...others.flatMap(read)])];
  }

  constructor(private readonly deps: HistoryCoreDeps) {
    this.path = deps.path ?? nodePath;
    this.boundary = new BoundaryFileSystem({ fs: deps.fs, path: this.path, log: deps.log, roots: () => this.authorizedRoots(), warned: this.boundaryWarned });
    this.fs = this.boundary;
    this.folderDeps = { fs: this.fs, path: this.path, log: deps.log };
    this.archiveStore =
      deps.archive === undefined
        ? undefined
        : new ArchiveStore({ config: deps.archive, fs: this.fs, rawFs: deps.fs, path: this.path, log: deps.log, roots: () => this.authorizedRoots() });
    this.mover = this.archiveStore === undefined ? undefined : new ArchiveMover(this.archiveStore.moveKit(), this.folderDeps);
    this.intake =
      this.archiveStore === undefined
        ? undefined
        : new ArchiveIntake({
            fs: this.fs,
            path: this.path,
            log: deps.log,
            store: this.archiveStore,
            now: () => this.now(),
            stopped: () => this.disposed || this.flushing > 0,
          });
    // A move that did not finish decides where the roots are: the settings may already name the place it was going to.
    this.journal = parseJournal(deps.moveJournal?.read(), this.path);
    this.currentTarget = this.journal?.previous ?? this.targetFromSettings();
  }

  /**
   * The mode and folder the store writes to now. Read from the settings at construction, then set only by
   * `applyStorageSettings`. While a move is pending it is where the move started: roots that already moved sit at
   * `pendingMove().next`.
   */
  get target(): StorageTarget {
    return this.currentTarget;
  }

  /** The target the settings ask for now, with a warning logged once per unusable `storage.folder` value. */
  targetFromSettings(): StorageTarget {
    const settings = this.deps.settings();
    const resolved = resolveStorageFolder(settings.storageFolder, this.deps.home, this.deps.fallbackFolder, this.path);
    if (resolved.warning !== undefined && !this.warnedFolders.has(settings.storageFolder)) {
      this.warnedFolders.add(settings.storageFolder);
      this.deps.log.warn(resolved.warning);
    }
    return storageTarget(settings.storageMode, resolved.folder);
  }

  projects(): readonly ProjectInfo[] {
    return this.deps.projects();
  }

  projectFor(filePath: string): ProjectInfo | undefined {
    return projectFor(this.projects(), filePath, this.path);
  }

  locate(sourcePath: string): FileLocation {
    return locate(sourcePath, this.projects(), this.targets, this.path);
  }

  isHistoryPath(filePath: string): boolean {
    return isHistoryPath(filePath, this.projects(), this.targets, this.path) || this.journalFolders().some((folder) => isInside(filePath, folder, this.path));
  }

  /**
   * The storage roots in use, as `storageRoots` in `layout.ts` gives them: each where it sits now. A root whose move
   * has begun is listed at both places, so the store watches both and the boundary guard allows both.
   */
  storageRoots(): readonly string[] {
    return this.acrossPlaces((targets) => storageRoots(this.projects(), targets, this.path));
  }

  /** The storage folders the roots in use sit in now, without repeats. All places of a root that holds more history. */
  storageFolders(): readonly string[] {
    return this.acrossPlaces((targets) => storageFolders(this.projects(), targets));
  }

  /**
   * What a change on disk at `changedPath` means for listeners: the source file of a version or sidecar, `{}` for any
   * other path in a storage root (a folder, an unknown file), or undefined to ignore it (temp files, `project.json`,
   * paths outside every storage root).
   */
  changeFor(changedPath: string): HistoryChange | undefined {
    if (this.storageRoots().includes(changedPath)) {
      return {};
    }
    const split = this.splitStorage(changedPath);
    if (split === undefined || split.fileName.endsWith(TEMP_SUFFIX)) {
      return undefined;
    }
    if (split.fileName === PROJECT_FILE && this.path.dirname(changedPath) === split.storageRoot) {
      return undefined;
    }
    // An archive says what changed in it only once it is read (`archiveChangeFor`); its lock and leftover files say nothing.
    if (this.path.dirname(changedPath) === split.storageRoot && isArchiveRelatedName(split.fileName)) {
      return undefined;
    }
    const versionName = versionNameOfSidecar(split.fileName) ?? split.fileName;
    const parsed = parseVersionFileName(versionName);
    // A path a watcher reports is on the disk, so a folder named like an archive is a folder of plain history.
    return parsed === undefined ? {} : { sourcePaths: [this.path.join(split.plainSourceDir ?? split.sourceDir, parsed.name + parsed.ext)] };
  }

  /**
   * What a change on disk at `changedPath` means for listeners when it is a month's archive directly in a storage root:
   * the source files whose versions the archive gained or lost since the store last looked, read from its directory.
   * Undefined for any other path, and when nothing listed changed (the store's own write, seen again). The first event of an
   * archive that was listed but never answered is a change without `sourcePaths`: the whole view refreshes.
   */
  async archiveChangeFor(changedPath: string): Promise<HistoryChange | undefined> {
    const split = this.splitStorage(changedPath);
    if (
      this.archiveStore === undefined ||
      split === undefined ||
      split.archive !== undefined ||
      this.path.dirname(changedPath) !== split.storageRoot ||
      parseArchiveFileName(split.fileName) === undefined
    ) {
      return undefined;
    }
    this.beginOperation();
    const changed = await this.archiveStore.changedEntries(changedPath);
    if (changed === 'all') {
      // An archive a view may already show, with nothing to compare its first event to: any of its rows may be gone.
      return {};
    }
    const sourcePaths = new Set<string>();
    for (const entryName of changed ?? []) {
      const fileName = entryFileName(entryName);
      const parsed = parseVersionFileName(versionNameOfSidecar(fileName) ?? fileName);
      if (parsed === undefined) {
        continue;
      }
      const entrySplit = this.splitStorage(versionPathOfEntry(changedPath, entryName, this.path));
      if (entrySplit !== undefined) {
        sourcePaths.add(this.path.join(entrySplit.sourceDir, parsed.name + parsed.ext));
      }
    }
    return sourcePaths.size === 0 ? undefined : { sourcePaths: [...sourcePaths] };
  }

  async versionAt(versionPath: string): Promise<Version | undefined> {
    this.beginOperation();
    const split = this.splitStorage(versionPath);
    const parsed = split === undefined ? undefined : parseVersionFileName(split.fileName);
    if (split === undefined || parsed === undefined) {
      return undefined;
    }
    const sourcePath = this.path.join(split.sourceDir, parsed.name + parsed.ext);
    if (split.archive !== undefined && this.archiveStore !== undefined) {
      const type = await listedAt(this.folderDeps, split.archive.archivePath);
      // A folder at the archive's name is a source folder called so: its versions are plain files.
      if (type !== 'directory') {
        return type === 'file' ? this.archiveStore.versionAt(split.archive.archivePath, split.archive.entryName, sourcePath) : undefined;
      }
    }
    // The folder's listing, not a stat: a stat follows a link, and a version-named link to a file is no version.
    if ((await listedAt(this.folderDeps, versionPath)) !== 'file') {
      return undefined;
    }
    const sidecar = versionPath + META_SUFFIX;
    const meta = (await this.fs.stat(sidecar)) === undefined ? { kind: 'save' as const } : await readMeta(this.folderDeps, sidecar);
    // Here the disk has a plain file: a folder named like an archive is the history of a source folder of that name.
    return buildVersion(this.path.join(split.plainSourceDir ?? split.sourceDir, parsed.name + parsed.ext), versionPath, parsed, meta);
  }

  async listVersions(sourcePath: string): Promise<readonly Version[]> {
    this.beginOperation();
    // A project's root has no folder of its own in the storage root: its versions would be looked up outside it.
    return this.isProjectRoot(sourcePath) ? [] : this.versionsOf(this.locate(sourcePath));
  }

  async saveVersion(sourcePath: string, request: SaveRequest): Promise<SaveOutcome> {
    // The window decides inside the queue too, so a request, a timer's end and a move never see each other half done.
    return this.runQueued(() => this.saveInWindow(sourcePath, request));
  }

  /** Writes every held request now and leaves every file idle. Resolves when the writes are done; a failed write is logged. */
  async flushHeld(): Promise<void> {
    // The drain must not wait behind a long migration: batches that haven't started yet don't, and the one running ends
    // when it does (`dispose` follows and cuts its lock waits short).
    this.flushing += 1;
    this.drainNoted = false;
    // A size check never extends the drain: the measure stops at its next step and the trim is not queued.
    this.sizeChecks.cancelAll('stopping');
    try {
      await this.runQueued(() => this.flushWindows());
      // A pass that was running when the drain came in goes on to queue its next batch behind the flush: the guard stays up
      // until it has seen it and ended, or the flush would be over and that batch would start.
      await waitUntil(() => this.intakeRuns === 0, this.intakeEnded);
    } finally {
      this.flushing -= 1;
    }
  }

  /** Whether a request is held until the end of its file's window. */
  isHolding(): boolean {
    return [...this.windows.values()].some((window) => window.state.held !== undefined);
  }

  /**
   * Stops the window timers and opens no window from now on: a plain request is written at once, after the held request
   * of its file. Held requests are kept, not dropped: VS Code disposes the store right after `deactivate` started its
   * `flushHeld`, and a flush that is queued or comes later still writes them.
   */
  dispose(): void {
    this.disposed = true;
    this.sizeChecks.cancelAll('stopping');
    // What is written from now on is within the shutdown budget: archive writes wait only briefly for a lock.
    this.archiveStore?.beginShutdown();
    this.sweepChecks.forEach((check) => this.clearTimer(check.timer));
    this.sweepChecks.clear();
    this.wakeIdleWaiters();
    for (const [key, window] of [...this.windows]) {
      this.clearTimer(window.timer);
      if (window.state.held === undefined) {
        this.windows.delete(key);
      }
    }
  }

  async readVersion(version: Version): Promise<Uint8Array> {
    this.beginOperation();
    const archive = this.splitStorage(version.versionPath)?.archive;
    if (archive !== undefined && this.archiveStore !== undefined) {
      // A stat follows the link a guard looks through: an archive name that leads out of its root is refused here, and a
      // folder at the name holds plain versions.
      const stat = await this.fs.stat(archive.archivePath);
      if (stat?.type === 'file') {
        return this.archiveStore.readEntry(archive.archivePath, archive.entryName);
      }
      if (stat === undefined) {
        throw new Error(`Can't read ${version.versionPath}: there is no archive at ${archive.archivePath}.`);
      }
    }
    return this.fs.readFile(version.versionPath);
  }

  async deleteVersions(versions: readonly Version[]): Promise<void> {
    await this.runQueued(async () => {
      // The selection may be old, or not ours: what the caller passes is checked again against the disk's layout. A
      // version is deleted only when it sits in a storage root, its name is a version name, that name belongs to the
      // source file the version says, and (in `removeVersions`) it is a file now.
      const owned = versions.filter((version) => this.isOwnVersion(version));
      try {
        await this.removeVersions(owned, true, 'erase', { skippedBefore: versions.length - owned.length });
      } finally {
        // Also when a delete stopped part way: what it rewrote already moved the archive's baseline, so no watcher event
        // would tell the view about it.
        this.deps.notify({ sourcePaths: [...new Set(owned.map((version) => version.sourcePath))] });
      }
    });
  }

  async deleteFileHistory(sourcePath: string): Promise<number> {
    if (this.isProjectRoot(sourcePath)) {
      return 0;
    }
    return this.runQueued(async () => {
      // A held version of this file is part of its history: it goes first, so it is deleted with the rest.
      await this.flushWindows((windowPath) => sameSourcePath(windowPath, sourcePath, this.path));
      const versions = await this.versionsOf(this.locate(sourcePath));
      if (versions.length === 0) {
        return 0;
      }
      try {
        // What was really removed: an archive that may not be written keeps its versions.
        return (await this.removeVersions(versions)).removed;
      } finally {
        // Also when the delete stopped part way, as in `deleteVersions`.
        this.deps.notify({ sourcePaths: [sourcePath] });
      }
    });
  }

  async listFiles(project: ProjectInfo): Promise<readonly FileHistory[]> {
    this.beginOperation();
    // A root whose move has begun is read at both places, and a file with versions in both lists them together. Archived
    // versions join the plain ones of their file: where the volume folds case or Unicode, the folders of one file may be
    // spelled differently, and the row takes the spelling of its newest version.
    const roots = this.rootsOf(project).map((root) => ({ root, sourceDirOf: (relativeDir: string): string => joinRelative(project.root, relativeDir, this.path) }));
    const groups = await this.versionGroups(roots, true);
    const files = await Promise.all(
      groups.map(async (group): Promise<FileHistory> => {
        const found = await this.shownVersions(group.plain, group.archived);
        const sourcePath = found[0]?.sourcePath ?? group.sourcePath;
        return {
          sourcePath,
          project,
          versions: found.map((version) => (version.sourcePath === sourcePath ? version : { ...version, sourcePath })),
          deleted: (await this.fs.stat(sourcePath)) === undefined,
        };
      }),
    );
    return files.sort((a, b) => (b.versions[0]?.time ?? 0) - (a.versions[0]?.time ?? 0) || (a.sourcePath < b.sourcePath ? -1 : 1));
  }

  /**
   * The versions under `roots`, plain and archived, grouped by the source file they belong to: where a volume folds case
   * or Unicode, one file's folders may be spelled differently in different versions, and they share a group. Each group
   * holds the spelling it met first. With `withMeta` the archived versions carry the kind, note and source of their
   * sidecar entries.
   */
  private async versionGroups(roots: readonly { root: string; sourceDirOf: (relativeDir: string) => string }[], withMeta: boolean): Promise<FileGroup[]> {
    const groups = new Map<string, FileGroup>();
    const store = this.archiveStore;
    // The archived entries of the roots read so far: a root at two places holds an entry at both after a stopped move.
    const seen = new Set<string>();
    for (const { root, sourceDirOf } of roots) {
      const rules = store === undefined ? undefined : await store.rulesOf(root);
      const groupOf = (sourcePath: string): FileGroup => {
        const key = rules === undefined ? sourcePath : `${foldFolder(this.path.dirname(sourcePath), rules)}\0${this.path.basename(sourcePath)}`;
        const group = groups.get(key) ?? { sourcePath, plain: [], archived: [] };
        groups.set(key, group);
        return group;
      };
      for (const [sourcePath, versions] of await walkVersions(this.folderDeps, root, sourceDirOf)) {
        // Pushed one by one: a file's versions can outnumber what a call takes as arguments.
        const group = groupOf(sourcePath);
        for (const version of versions) {
          group.plain.push(version);
        }
      }
      const here = store === undefined ? [] : await store.versionsIn(root, sourceDirOf, withMeta);
      for (const archived of here.filter((found) => !seen.has(archivedKey(found)))) {
        groupOf(archived.version.sourcePath).archived.push(archived);
      }
      here.forEach((found) => seen.add(archivedKey(found)));
    }
    return [...groups.values()];
  }

  async purge(): Promise<number> {
    // The age and count step is one queued task; the size part is a pass per project, in slices (see `trimProject`).
    let epoch = this.storageEpoch;
    let deleted = await this.runQueued(async () => {
      epoch = this.storageEpoch;
      const limits = this.deps.settings();
      const now = this.now();
      let aged = 0;
      for (const root of this.rootsWithSources()) {
        // Names alone decide, and archived versions are dropped archive by archive, so a month whose every entry expired
        // is deleted as a file.
        const dropped: Version[] = [];
        // The rows the listing folded a plain copy into: the removal looks for the twin of those rows only.
        const foldedRows = new Set<string>();
        for (const group of await this.versionGroups([root], false)) {
          const shown = await this.shownVersions(group.plain, group.archived);
          this.foldedCopiesOf(group, shown).forEach((_, row) => foldedRows.add(row));
          pushAll(dropped, selectPurge(shown, now, limits));
        }
        if (dropped.length > 0) {
          // Counts what was removed: an archive that is locked, or may not be written, keeps its versions.
          const { report, failure } = await this.dropReportingFailure(dropped, { foldedRows });
          aged += report.removed;
          if (failure !== undefined) {
            // What went before the failure is counted, the failure is logged, and Purge goes on with the other roots and the
            // size limit: one folder that can't be written is not a reason to leave the rest of the limits alone.
            this.deps.log.warn(`Couldn't remove old versions from ${root.root}: ${errorText(failure.error)}`);
          }
        }
      }
      return aged;
    });
    // After the age and count limits, so the trim only takes what those left; each project and `_external` on its own. A pass
    // that finds the storage moved since the step above ends at once, and so does each one after it.
    for (const project of [...this.projects(), undefined]) {
      // Purge has no save to protect, so only the recent-save grace keeps a version from it; it waits for another window's trim.
      deleted += (await this.trimProject(project, { wait: 'wait', epoch })).removed;
    }
    if (deleted > 0) {
      this.deps.notify({});
    }
    return deleted;
  }

  // The storage limit: sizes from directories and stats alone, then a trim that goes through `removeVersions`.

  /**
   * What the history of `project` (`_external` for undefined) weighs, over every root it sits in. `liveBytes` counts each
   * zip less its dead bytes plus each plain version file and its sidecar, which is what the folder holds after a
   * compaction; `diskBytes` counts each zip whole. Nothing else in a root counts. Reads no entry and no sidecar.
   */
  async measureProject(project: ProjectInfo | undefined): Promise<{ readonly liveBytes: number; readonly diskBytes: number }> {
    this.beginOperation();
    const sizes = await this.measureRoots(this.rootsOf(project));
    return { liveBytes: sumOf(sizes, 'live'), diskBytes: sumOf(sizes, 'disk') };
  }

  /** What a size measure reads through. */
  private sizeDeps(): SizeDeps {
    return { fs: this.fs, path: this.path, archiveStore: this.archiveStore };
  }

  /** The size of each of `roots`, in the write queue or in a call that nothing stops. */
  private async measureRoots(roots: readonly string[]): Promise<RootSize[]> {
    // Without a stop check the measure always ends with sizes.
    return (await measureRootSizes(this.sizeDeps(), roots)) ?? [];
  }

  /**
   * After a save: adds the net bytes it left (what it wrote less what retention removed) to the size this window knows of
   * its root, and sets off a size check when that size calls for a pass (see `RootSizes.needsPass`). Nothing here waits:
   * a save never waits for the size work. A save while a check is pending joins it, so the version it wrote stays too.
   * Nothing is scheduled with no limit, while the store drains or after it is disposed: the next window's save checks.
   */
  private noteSaved(loc: FileLocation, writtenPath: string, netBytes: number, timestamp: string): void {
    const { storageMaxSizeMB, storageTrimOrder } = this.deps.settings();
    // What the root weighs doesn't depend on the limit: saves made with no limit count too, for the day it comes back.
    this.rootSizes.added(loc.storageRoot, netBytes);
    if (!(storageMaxSizeMB > 0)) {
      return;
    }
    // Before the early return: a trim queued before a drain still runs, and it must keep what a save of the drain wrote.
    const key = projectKey(loc.project);
    // The save is kept by what it is (its file and second), not where it sits: a rename or an intake moves the version. The
    // pair (folded source, second) is enough to name it: a file has at most one version per second, plus its plain twin (the
    // copy of the same version that an archive holds too), and a twin is the same save.
    const saved: ProtectedSave = { source: loc.sourcePath, timestamp };
    const joined = this.sizeChecks.join(key, writtenPath, loc.storageRoot, netBytes, saved);
    if (this.disposed || this.flushing > 0) {
      // Once per drain, not once per held write it lands.
      if (!this.drainNoted) {
        this.drainNoted = true;
        this.deps.log.debug(`Size check for ${historyName(loc.project)} not set off: the store is ${this.disposed ? 'disposed' : 'draining'}.`);
      }
      return;
    }
    const roots = this.rootsOf(loc.project);
    // A zip that owes a compaction asks for a pass once the retry time has passed, though the live bytes fit the limit.
    const compactionDue = this.owesCompaction(key) && !this.rootSizes.isHeldBack(roots);
    if (!joined && (this.rootSizes.needsPass(roots, storageMaxSizeMB * BYTES_PER_MB, storageTrimOrder) || compactionDue)) {
      const check = this.sizeChecks.start(key, writtenPath, saved);
      // Counted by `whenIdle` from here on. `runSizeCheck` catches everything, so nothing is left to handle.
      void this.tracked(() => this.runSizeCheck(key, loc.project, check));
    }
  }

  /** The limit and trim order now, as a size verdict is stamped with them. */
  private sizeSettings(): SizeSettings {
    const { storageMaxSizeMB, storageTrimOrder } = this.deps.settings();
    return { limitBytes: storageMaxSizeMB * BYTES_PER_MB, order: storageTrimOrder };
  }

  /**
   * One size check: measures the project outside the write queue (it only reads, so a save or a capture queued meanwhile
   * doesn't wait for it), and only a project over the limit queues a trim. Ends without a trim, and without recording
   * anything, when the check was called off. A failure is logged and puts the roots in back-off, never thrown.
   */
  private async runSizeCheck(key: string, project: ProjectInfo | undefined, check: SizeCheck): Promise<void> {
    const name = historyName(project);
    let taken = this.sizeSettings();
    /** The file guard of this scan: what it reads, and what a failure of it looks at. */
    let scanFs: HistoryFileSystem | undefined;
    try {
      // One turn of the event loop first, on purpose: the measure starts in the background, after whatever the save's caller
      // does next, and not as part of the save's own run of disk calls.
      await new Promise<void>((resolve) => setImmediate(resolve));
      taken = this.sizeSettings();
      const roots = this.rootsOf(project);
      if (check.cancelled) {
        this.deps.log.debug(`Size check for ${name} ended before it began: it was called off.`);
        return;
      }
      if (!(taken.limitBytes > 0)) {
        this.deps.log.debug(`Size check for ${name} ended before it began: there is no limit now.`);
        return;
      }
      if (this.splitByStoppedMove(project, roots)) {
        return;
      }
      // The trim this check queues runs only against the roots it measured.
      this.sizeChecks.measured(check, roots);
      // The scan only reads, and reads through guards of its own: it never begins the store's guards (that would clear the
      // decisions of an operation running in the write queue), and no other scan shares them.
      scanFs = new BoundaryFileSystem({ fs: this.deps.fs, path: this.path, log: this.deps.log, roots: () => this.authorizedRoots(), warned: this.boundaryWarned });
      const sizer = this.archiveStore?.sizeScan(scanFs, check);
      const gone: string[] = [];
      const sizes = await measureRootSizes({ fs: scanFs, path: this.path, archiveStore: sizer }, roots, () => check.cancelled, (folder) => gone.push(folder));
      if (sizes === undefined || check.cancelled) {
        this.deps.log.debug(`Size check for ${name} ended part way: it was called off, and records nothing.`);
        return;
      }
      if (gone.length > 0) {
        await this.reportVanished(project, roots, gone, scanFs);
      }
      // A save that joined after the measure listed its folder may have written there unseen: when what it left takes the project
      // over the limit, the trim (which measures again in the queue) decides, instead of this measure recording "under".
      const unseen = Math.max(0, [...check.joinedBytes.values()].reduce((sum, bytes) => sum + bytes, 0));
      // A zip the scan couldn't read counts nothing here: the sizes are a floor, and the queued trim, which reads in the write
      // queue and may repair, decides. A zip that owes a compaction asks for the trim too.
      const incomplete = sizer?.incomplete === true;
      const compactionOwed = this.owesCompaction(key) && sumOf(sizes, 'disk') > taken.limitBytes;
      if (!incomplete && !compactionOwed && bytesToFree(sumOf(sizes, 'live') + unseen, taken.limitBytes) === 0) {
        this.recordSizes(sizes, false, taken);
        this.busyNoted.delete(key);
        // The measure may have listed a folder before a save that joined it wrote there: what those saves left is added back.
        for (const [root, bytes] of check.joinedBytes) {
          this.rootSizes.added(root, bytes);
        }
        return;
      }
      await this.trimQueued(project, check);
    } catch (error) {
      if (check.cancelled) {
        // The measure was read against roots that have since moved or been drained: its failure says nothing of the new ones.
        this.deps.log.debug(`Size check for ${name} failed after it was called off, and says nothing more: ${errorText(error)}`);
        return;
      }
      await this.reportFailedCheck(project, error, scanFs);
      this.rootSizes.backOff(this.rootsOf(project), taken.limitBytes, taken.order);
    } finally {
      this.sizeChecks.finish(key, check);
    }
  }

  /** Logs a size measure that failed: a warning, unless a root of the project is gone, which is a debug line. */
  private async reportFailedCheck(project: ProjectInfo | undefined, error: unknown, scanFs?: HistoryFileSystem): Promise<void> {
    const name = historyName(project);
    if (await this.anyRootGone(this.rootsOf(project), scanFs)) {
      // Something deleted the history under the measure (a cleanup, the user): nothing is left to measure, nothing is wrong.
      this.deps.log.debug(`Didn't check the size of the history of ${name}: its storage is gone (${errorText(error)}).`);
      return;
    }
    this.deps.log.warn(`Couldn't check the size of the history of ${name}: ${errorText(error)}`);
  }

  /**
   * Says, at debug level, that folders went away while the size measure walked `roots`: the whole root (a cleanup, the
   * user), or a folder under it (a prune by another save). Both are counted as empty, and neither is a failure.
   */
  private async reportVanished(project: ProjectInfo | undefined, roots: readonly string[], gone: readonly string[], scanFs: HistoryFileSystem): Promise<void> {
    const name = historyName(project);
    if (await this.anyRootGone(roots, scanFs)) {
      this.deps.log.debug(`Didn't check the size of the history of ${name}: its storage is gone.`);
    } else {
      this.deps.log.debug(`Measured the size of the history of ${name} with ${gone.length} folder(s) gone under it, counted as empty.`);
    }
  }

  /** Whether the folder of one of `roots` no longer exists. A root that can't be looked at counts as there. */
  private async anyRootGone(roots: readonly string[], listing: HistoryFileSystem = this.fs): Promise<boolean> {
    try {
      for (const root of roots) {
        if ((await listing.stat(root)) === undefined) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  /**
   * The trim of a size check: it follows a pass already running for the project (a save made in a gap of that pass sets off
   * a check of its own, and this is where it waits), then runs its own pass, and the view hears of what went.
   */
  private async trimQueued(project: ProjectInfo | undefined, check: SizeCheck): Promise<void> {
    // The keep set is the check's own, not a copy: a save that joins the check during a long pass is kept by it too.
    const { removed, sourcePaths } = await this.trimProject(project, { keep: check.keep, wait: 'once', check });
    if (removed > 0) {
      // The trim removes versions of files the save never touched, and a drop from an archive leaves no watcher event.
      this.deps.notify({ sourcePaths });
    }
  }

  /** Whether the storage a pass began on is still the one it works on: the checks of a slice start from here. */
  private passEnded(pass: PassGuard): boolean {
    // A disposed core takes no further batch: the pass ends at its next slice and its `finally` lets go of the size lock.
    if (this.disposed || this.storageEpoch !== pass.epoch || pass.check?.stale === true) {
      return true;
    }
    // A project that left the window drops its root from the roots the guards allow: no further batch can reach it.
    if (pass.project !== undefined && !this.projects().some((open) => open.root === pass.project?.root)) {
      return true;
    }
    // The roots moved without a call that marks checks: the pass would measure and trim a place its measure never looked at.
    const now = this.rootsOf(pass.project);
    return pass.roots !== undefined && (pass.roots.length !== now.length || pass.roots.some((root, at) => root !== now[at]));
  }

  /**
   * One slice of a size pass as its own task of the write queue, so what is queued meanwhile gets its turn between slices.
   * Ends with `PASS_ENDED`, doing nothing, when the storage moved since the pass began.
   */
  private slice<T>(pass: PassGuard, task: () => Promise<T>): Promise<T | typeof PASS_ENDED> {
    return this.runQueued(async () => (this.passEnded(pass) ? PASS_ENDED : task()));
  }

  /** Marks every check in flight stale and the passes in the queue ended: the storage is being moved or switched. */
  private storageMoved(): void {
    this.storageEpoch += 1;
    this.sizeChecks.cancelAll('storageMoved');
  }

  /**
   * Whether `roots` of `project` are more than one, logged when they are: a project whose storage move stopped part way
   * has the same zips at both places, which a measure would count twice and a trim would over-delete from. It is left
   * alone until the move ends or is dropped.
   */
  private splitByStoppedMove(project: ProjectInfo | undefined, roots: readonly string[]): boolean {
    if (roots.length <= 1) {
      return false;
    }
    this.deps.log.debug(`Didn't check the size of the history of ${historyName(project)}: a storage move stopped part way, and it sits at ${roots.length} places.`);
    // The next saves don't ask again, so the line comes once, not with every save, until SIZE_REFRESH_MS passes.
    const { limitBytes, order } = this.sizeSettings();
    this.rootSizes.backOff(roots, limitBytes, order);
    return true;
  }

  /**
   * Trims the history of `project` (`_external` for undefined) to `storage.maxSizeMB`, in the order of `storage.trimOrder`,
   * never a version the saves of this window protect (`options.keep`, and every save a check in flight stands for) and never
   * one younger than `RECENT_SAVE_GRACE_MS`. A project at or under the limit costs a measure and nothing else. Over it, the
   * trim holds the root's size lock, so one window trims a root at a time. Versions go through `removeVersions` like those
   * of retention; when the dead bytes of a zip it touched keep the folder over the limit on disk, the zip is compacted at
   * once. A failure is logged, puts the project's roots in back-off and removes nothing more: the save or purge that asked
   * for the trim is not failed by it.
   *
   * The pass is not one task of the write queue: each of its steps is a queued task of its own (see `slice`), so a save or
   * a switch queued meanwhile runs in the next gap. Only one pass runs for a project in this window: a trim asked for while
   * one runs waits for it and then runs its own, so a window never tries its own size lock against itself.
   */
  private async trimProject(project: ProjectInfo | undefined, options: TrimOptions): Promise<TrimResult> {
    const key = projectKey(project);
    for (let running = this.passes.get(key); running !== undefined; running = this.passes.get(key)) {
      await running;
    }
    // No await between the last look at the registry and the entry: two trims never both find it free.
    const pass = this.trimPass(project, options, options.epoch ?? this.storageEpoch);
    const registered = pass.then(
      () => undefined,
      () => undefined,
    );
    this.passes.set(key, registered);
    try {
      return await pass;
    } finally {
      if (this.passes.get(key) === registered) {
        this.passes.delete(key);
      }
    }
  }

  /** The pass of `trimProject`: its first slice, the batches under the size lock, the compaction and the verdict. */
  private async trimPass(project: ProjectInfo | undefined, options: TrimOptions, epoch: number): Promise<TrimResult> {
    const guard: PassGuard = { project, epoch, check: options.check, roots: options.check?.measuredRoots };
    let lock: SizeLockRef | undefined;
    try {
      const prelude = await this.slice(guard, () => this.startPass(guard));
      if (prelude === PASS_ENDED) {
        if (options.check !== undefined) {
          this.deps.log.debug(`Size trim for ${historyName(project)} dropped: the storage moved after the check was set off.`);
        }
        return NOTHING_TRIMMED;
      }
      if ('result' in prelude) {
        return prelude.result;
      }
      const held = await this.takeSizeLock(guard, prelude, options.wait);
      if (held === PASS_ENDED || held === undefined) {
        return NOTHING_TRIMMED;
      }
      lock = held;
      const { settings, limitBytes, taken, roots } = prelude;
      return await this.trimUnderLock(guard, { settings, limitBytes, taken, roots, lock: held }, options);
    } catch (error) {
      this.deps.log.warn(`Couldn't trim the history of ${historyName(project)}: ${errorText(error)}`);
      const { limitBytes, order } = this.sizeSettings();
      this.rootSizes.backOff(this.rootsOf(project), limitBytes, order);
      return NOTHING_TRIMMED;
    } finally {
      // The lock is held across the slices and let go when the pass ends, whatever ended it. What is released is the one it
      // holds then: the pass may have had to take the lock again (see `takeVersions`), or a switch may have let go of it.
      if (lock !== undefined) {
        if (this.passLocks.get(projectKey(project)) === lock) {
          this.passLocks.delete(projectKey(project));
        }
        await lock.current.release();
      }
    }
  }

  /**
   * The first slice of a pass: the roots, the measure before the lock, and the size lock itself. Nothing is taken for a
   * project at or under its limit.
   */
  private async startPass(guard: PassGuard): Promise<{ readonly result: TrimResult } | PassPrelude> {
    const { project, check } = guard;
    const key = projectKey(project);
    if (check !== undefined) {
      // A save after this point sets off a check of its own, which follows this pass.
      this.sizeChecks.settle(key, check);
    }
    const settings = this.deps.settings();
    const limitBytes = settings.storageMaxSizeMB * BYTES_PER_MB;
    if (!(limitBytes > 0)) {
      return { result: NOTHING_TRIMMED };
    }
    // The roots are found again here, inside the queue, so the trim never measures one root and trims another.
    const roots = this.rootsOf(project);
    guard.roots ??= roots;
    if (this.splitByStoppedMove(project, roots)) {
      return { result: NOTHING_TRIMMED };
    }
    const before = await this.measureRoots(roots);
    const needed = bytesToFree(sumOf(before, 'live'), limitBytes);
    const taken: SizeSettings = { limitBytes, order: settings.storageTrimOrder };
    // Live bytes fit, but a zip that owes a compaction keeps the disk over the limit: the pass goes on to compact it.
    const compactionOwed = this.owesCompaction(key) && sumOf(before, 'disk') > limitBytes;
    if (needed === 0 && !compactionOwed) {
      this.recordSizes(before, false, taken);
      this.busyNoted.delete(key);
      this.clearOwed(key);
      this.deps.log.debug(`Size trim for ${historyName(project)} found nothing to take: the project is at or under the limit.`);
      return { result: NOTHING_TRIMMED };
    }
    // Only a project over the limit takes the lock (next, in slices of its own), and the trim measures again under it:
    // another window may have trimmed the root since the measure above.
    return { settings, limitBytes, taken, roots, before };
  }

  /**
   * Takes the size lock of the root of `project` for a trim, holding the write queue only while it tries. A background trim
   * (`once`) tries one time. A Purge (`wait`) tries one time in a slice, and while another window holds the lock it waits
   * outside the queue, on the archive clock, and tries again in a new slice, until the lock wait has run out in all: a save
   * queued meanwhile gets its turn between two tries. The hold is kept in `passLocks` from the slice that took it, so a
   * switch that runs in the next gap can let go of it. Undefined when another window still holds it at the end: the pass is
   * recorded as not stuck and held back like one that met a busy archive (a retry after `HELD_BACK_RETRY_MS`, one info line
   * per episode); a Purge says in the log that it left the size limit for the other window. Without an archive store there
   * is no lock, and the trim runs on its own. `PASS_ENDED` when the storage moved meanwhile.
   */
  private async takeSizeLock(guard: PassGuard, prelude: PassPrelude, wait: 'once' | 'wait'): Promise<SizeLockRef | undefined | typeof PASS_ENDED> {
    const { project } = guard;
    const { roots, before, taken } = prelude;
    const waiting = wait === 'wait' ? this.archiveStore?.sizeLockWait() : undefined;
    for (;;) {
      const lock = await this.slice(guard, () => this.tryLock(project, roots, wait));
      if (lock === PASS_ENDED || lock !== 'busy') {
        return lock;
      }
      if (waiting === undefined || waiting.expired()) {
        break;
      }
      await waiting.pause();
    }
    this.recordSizes(before, false, taken);
    if (wait === 'wait') {
      this.deps.log.info(`Purge left the size limit of the history of ${historyName(project)} alone: another window is trimming it. Run Purge again in a little while.`);
    } else {
      this.holdBackPass(project, roots, 'another window is trimming the same history (it holds the size lock)');
    }
    return undefined;
  }

  /** One try of the size lock of the first of `roots`, in a slice: the hold, registered for its project, or `busy`. */
  private async tryLock(project: ProjectInfo | undefined, roots: readonly string[], wait: 'once' | 'wait'): Promise<SizeLockRef | 'busy'> {
    const root = roots[0];
    let hold: SizeLockHold = { release: () => Promise.resolve(), held: true };
    if (this.archiveStore !== undefined && root !== undefined) {
      const lock = await this.archiveStore.lockSize(root, wait === 'wait' ? 'try' : 'once');
      if (lock === 'busy') {
        return 'busy';
      }
      hold = lock;
    }
    // Registered before the slice ends, so no task queued behind it can run while the hold is not yet known.
    const ref: SizeLockRef = { current: hold };
    this.passLocks.set(projectKey(project), ref);
    return ref;
  }

  /**
   * Lets go of the size lock of every running pass, before a switch, a move or a Relocate moves anything: the mover keeps a
   * root that holds a lock file (it is named like an archive's lock, and a root with such a file is never removed), and the
   * pass's own release would come after the root was dealt with. Each hold is replaced by one that is gone, so the pass's
   * next slice, which ends at once because the storage moved, has nothing to retake, and its release does nothing.
   */
  private async releasePassLocks(): Promise<void> {
    for (const ref of [...this.passLocks.values()]) {
      const held = ref.current;
      ref.current = LOST_HOLD;
      await held.release();
    }
  }

  /**
   * A size trim that took nothing for a reason that clears by itself: no pass is asked for until `HELD_BACK_RETRY_MS` has
   * passed, and the log says so once per episode, not with every save after the retry.
   */
  private holdBackPass(project: ProjectInfo | undefined, roots: readonly string[], why: string): void {
    this.rootSizes.holdBack(roots);
    const key = projectKey(project);
    // One line per reason: a pass held back for another reason in the same episode says so again.
    if (this.busyNoted.get(key) !== why) {
      this.busyNoted.set(key, why);
      this.deps.log.info(`The size trim of the history of ${historyName(project)} removed nothing: ${why}. It tries again in a little while.`);
    }
  }

  /** The trim of `trimPass` once it holds the size lock: batch by batch, then the compaction and the verdict. */
  private async trimUnderLock(guard: PassGuard, start: PassStart, options: TrimOptions): Promise<TrimResult> {
    const { project } = guard;
    const { settings, limitBytes, taken, roots } = start;
    const key = projectKey(project);
    const name = historyName(project);
    const taking = await this.takeVersions(guard, start, options);
    const { removed, pick, failure } = taking;
    if (taking.ended) {
      return this.reportEnded(project, taking, limitBytes, settings);
    }
    // What the pass measured last. A compaction takes back dead bytes, which the live bytes never counted, so it changes no
    // live figure and the pass measures nothing more after it.
    const after: readonly RootSize[] = taking.lastSizes;
    // Zips whose forced compaction failed in an earlier pass still owe it: their live bytes fit, their bytes on disk don't.
    const owed = this.compactionsOwed.get(key) ?? new Set<string>();
    if ((removed > 0 || owed.size > 0) && sumOf(after, 'disk') > limitBytes) {
      // Dead bytes of the zips the trim touched still count on disk: take them back now, not at the next compaction.
      const compacting = await this.compactNow(guard, key, new Set([...taking.touchedArchives, ...owed]));
      if (compacting.ended) {
        return this.reportEnded(project, taking, limitBytes, settings);
      }
      this.setOwed(key, compacting.owed);
    } else {
      this.clearOwed(key);
    }
    // A pass that ends over the limit for any reason (nothing left to take, an untrusted folder, a failure) waits before the
    // next. Not one that took nothing because an archive was busy, or only because the versions left are too recent to take:
    // that clears by itself, so the next try comes soon.
    const liveAfter = sumOf(after, 'live');
    const over = liveAfter > limitBytes;
    const graceHeld = taking.graceHeld && over;
    // Not stuck while a busy archive was left out: the versions in it may be enough, and it clears by itself.
    const stuck = pick.stuck && over && !graceHeld && !taking.heldBack;
    const heldBack = removed === 0 && taking.heldBack;
    this.recordSizes(after, over && !heldBack && !graceHeld, taken);
    if (removed > 0 || !over) {
      this.busyNoted.delete(key);
    }
    if (heldBack) {
      this.holdBackPass(project, roots, 'the archives holding its versions are busy (locked by another window)');
    } else if (graceHeld && removed === 0) {
      this.holdBackPass(project, roots, 'the versions it could take were saved in the last minute');
    } else if (graceHeld || this.owesCompaction(key)) {
      // A compaction that failed clears by itself, like a busy archive: the next pass after the retry time tries it again.
      // One that failed twice in a row waits as long as a failed pass does, so it is not tried with every save.
      this.rootSizes.holdBack(roots, !graceHeld && this.compactionFailedTwice(key) ? SIZE_REFRESH_MS : undefined);
    }
    if (failure !== undefined) {
      // The same line as a trim that failed before it began: what went before the failure is reported by the trim's own line.
      this.deps.log.warn(`Couldn't trim the history of ${name}: ${errorText(failure.error)}`);
      this.rootSizes.backOff(roots, limitBytes, taken.order);
    }
    if (over && removed > 0 && !stuck && !graceHeld && !heldBack && failure === undefined) {
      // Whatever the reason (a rewrite that took more room than counted, a version that came in during the pass), it is told as it is.
      this.deps.log.info(`The history of ${name} is ${liveAfter - limitBytes} bytes over its limit after the size trim.`);
    }
    if (removed === 0 && !stuck) {
      if (!heldBack && failure === undefined) {
        if (bytesToFree(sumOf(taking.firstSizes, 'live'), limitBytes) === 0) {
          // Another window trimmed the root between the measure before the lock and the one under it.
          this.deps.log.debug(`Size trim for ${name} found nothing to take: the project is at or under the limit.`);
        } else {
          this.deps.log.debug(`Size trim for ${name} removed nothing and isn't stuck: the removal was refused or left in place.`);
        }
      }
      return NOTHING_TRIMMED;
    }
    // The bytes reported are what this trim freed, from its first measure under the lock.
    this.reportTrim({ project, removed, bytes: this.bytesFreedBy(taking), limitBytes, stuck }, settings);
    return { removed, sourcePaths: taking.sourcePaths };
  }

  /**
   * What a pass that the storage moved under (in a gap, or before its compaction) tells: only what it removed before. What
   * it measured and knows is of the old roots, so nothing is recorded and no verdict is taken.
   */
  private reportEnded(project: ProjectInfo | undefined, taking: TakeResult, limitBytes: number, settings: StoreSettings): TrimResult {
    if (taking.removed === 0) {
      return NOTHING_TRIMMED;
    }
    this.reportTrim({ project, removed: taking.removed, bytes: this.bytesFreedBy(taking), limitBytes, stuck: false }, settings);
    return { removed: taking.removed, sourcePaths: taking.sourcePaths };
  }

  /**
   * The live bytes a pass freed: its first measure under the lock less its last. When the last measure failed, the bytes the
   * removals counted themselves stand in for it, so a failure part way still reports what went.
   */
  private bytesFreedBy(taking: TakeResult): number {
    return taking.lastMeasureFailed ? taking.freedBytes : Math.max(0, sumOf(taking.firstSizes, 'live') - sumOf(taking.lastSizes, 'live'));
  }

  /** Remembers which zips of the project `key` still owe a compaction, or that none does. */
  private setOwed(key: string, archivePaths: ReadonlySet<string>): void {
    if (archivePaths.size === 0) {
      this.clearOwed(key);
    } else {
      this.compactionsOwed.set(key, new Set(archivePaths));
      // An episode of failures belongs to a zip that is still owed.
      const episodes = this.compactionFailures.get(key);
      [...(episodes?.keys() ?? [])].filter((archivePath) => !archivePaths.has(archivePath)).forEach((archivePath) => episodes?.delete(archivePath));
    }
  }

  /** Forgets the zips owing a compaction, and how often each failed, for the project `key`, or for every project. */
  private clearOwed(key?: string): void {
    if (key === undefined) {
      this.compactionsOwed.clear();
      this.compactionFailures.clear();
    } else {
      this.compactionsOwed.delete(key);
      this.compactionFailures.delete(key);
    }
  }

  /** Whether a zip of the project `key` owes a compaction: its forced compaction after a size trim failed. */
  private owesCompaction(key: string): boolean {
    return (this.compactionsOwed.get(key)?.size ?? 0) > 0;
  }

  /** Whether a zip of the project `key` failed its forced compaction twice in a row, the second time on the same file. */
  private compactionFailedTwice(key: string): boolean {
    return [...(this.compactionFailures.get(key)?.values() ?? [])].some((episode) => episode.failures >= 2);
  }

  /**
   * Takes versions off the project under the size lock, in rounds, until the target is reached or nothing is left to pick.
   * A round is one fresh measure and one pick. The pick is committed grouped by container (one removal for each archive,
   * the plain files in chunks of `PLAIN_BATCH_SIZE`), the containers in the order of their earliest pick, and a version is
   * removed only while it is still the one listed (see `removeVersions`). Before each batch the pass checks, from what the
   * measure said and what the earlier batches really freed, whether the target is reached, and stops there. A new round
   * (a fresh measure and a fresh pick) follows only when a batch came back short (an archive that is full or busy, entries
   * gone or changed) or when the measure at the end of the round is still over. A full archive can't be rewritten: its
   * versions are left out of the next pick. The same goes for an archive another window holds locked: its lock is tried
   * once a pass, and so is a version found changed at delete time. A lost size lock ends the round at once: the pass takes
   * the lock again, once, and goes on from a fresh measure, or ends held back when another window holds it (a second loss
   * ends it held back at once). A removal that fails part way ends the pass, with what went before counted.
   * Each step is a slice, a queued task of its own (`slice`): the setup of a round (`planRound`), every batch (`removeBatch`),
   * the end of a round (`endRound`) and each forced compaction. The size lock is held across them. A pass that finds the storage moved at a slice ends there.
   * A full archive is remembered per project by its path, size and mtime, so later passes leave it out up front, without a
   * lock, until it changes. One info line, after the pass, names each full archive found in it.
   */
  private async takeVersions(guard: PassGuard, start: PassStart, options: TrimOptions): Promise<TakeResult> {
    const { project } = guard;
    const pass: PassProgress = {
      leftOut: new Set(),
      foundFull: [],
      archivesOf: new Map(),
      asked: [],
      sourcePaths: new Set(),
      changedVersions: new Set(),
      removed: 0,
      freedBytes: 0,
      heldBack: false,
      lockLost: false,
      retaken: false,
      lastMeasureFailed: false,
      failure: undefined,
      pick: { drop: [], freed: 0, stuck: false },
      firstSizes: [],
      sizes: [],
    };
    // The gaps of a pass. The pass is a series of queued tasks (slices: the start with the lock, the setup of a round with its
    // measure and pick, each batch, the end of a round, each forced compaction), and what is queued meanwhile runs between
    // two of them. What that lets happen, and why each case is safe:
    //  (a) A save or a capture writes a version, or a retention removes some, while the pass holds its pick. The removal
    //      checks every version against the listing it was picked from (`identities`) and leaves out what changed, so a pick
    //      never deletes a file that is not the one it listed. A version a save wrote after the listing is not in the pick,
    //      and a save in flight is kept by name and second (`keepTestOf`), also in the rounds after it.
    //  (b) The size lock is held across the gaps and released when the pass ends, whatever ended it. Its heartbeat keeps it
    //      alive between slices (a gap may be long), and every batch looks at `held` first: a lost lock ends the round at
    //      once, and the pass takes the lock again once (a second loss ends the pass held back).
    //  (c) A storage switch, move or relocate that runs in a gap changes the roots. Every slice first asks whether the
    //      storage is the one the pass began on (the storage epoch, the check's own stale mark, the roots it measured). When
    //      it is not, the pass ends there: it takes no more batches, compacts nothing, records no size, and releases the lock
    //      it holds on the old root. A Purge starts no further pass after that either. A core that is disposed ends a pass the
    //      same way. The switch or relocate itself lets go of the pass's lock before it moves anything (`releasePassLocks`),
    //      not only at the pass's next slice: the mover keeps a root that holds a lock file (it looks like an archive's lock),
    //      so a lock released after the move would leave the old folder behind. The pass is left holding a lock that is gone,
    //      which its next slice (ended at once) never retakes. A project that leaves the window ends its pass the same way; the
    //      archive guard keeps allowing the files of a lock this window still holds (`GuardedArchiveFiles`), so that lock
    //      can be released where it sits even though the root is no longer among the allowed ones.
    //  (d) A save made in a gap sets off a size check of its own, in this same window. Its trim does not try the size lock
    //      against its own window: a window runs one pass per project, and a trim asked for while one runs waits for it
    //      (`trimProject`), then measures, and takes the lock only if the project is still over. It never holds back, and it
    //      never says "busy".
    //  (e) The drift left over is the same between batches as between rounds (HK-80): retention takes no size lock. Count
    //      and age retention of a save in this window, another window's count retention, and Purge's own age and count step
    //      may remove versions during the pass: a measure can be a little ahead of them, so the pass may take a little more
    //      than it needed, at most what they removed. The accounted stop counts what the pass's own batches freed, never what
    //      happens in a gap, and the measure at the end of each round corrects the rest.
    // Why one pass can run next to other windows (HK-80). The size lock keeps every other size trim off the root, and each
    // round starts from a measure taken under it, so a second window's trim never deletes the version this one needs to keep:
    // what it sees is what is left after this pass's own removals. Grouping the pick by container changes the order the
    // versions go in, not which ones go, with one qualification: a pick can stop early (the accounted stop), and then the
    // versions that stay are the ones of the containers placed last, so an older version can stay in a later container while
    // a newer one in an earlier container went. The one drift left is retention, which takes no size lock: see (e).
    let ended = false;
    for (let round = 0; ; round++) {
      const plan = await this.slice(guard, () => this.planRound(project, start, options, pass, round));
      if (plan === PASS_ENDED) {
        ended = true;
        break;
      }
      if (plan === undefined || plan.batches.length === 0) {
        break;
      }
      const progress: RoundProgress = { freed: 0, progressed: false };
      for (const batch of plan.batches) {
        // The accounted recheck: what the round measured, less what its batches really freed, is at the target when they
        // freed what the round set out to (`want` is the measure less the target).
        if (progress.freed >= plan.want) {
          break;
        }
        const step = await this.slice(guard, () => this.removeBatch(project, start, options, pass, plan.listed, batch, progress));
        if (step === PASS_ENDED) {
          ended = true;
          break;
        }
        if (step === 'lost') {
          pass.lockLost = true;
          break;
        }
        if (step === 'short') {
          break;
        }
      }
      if (ended) {
        break;
      }
      const relocked = await this.slice(guard, () => this.endRound(start, pass));
      if (relocked === PASS_ENDED) {
        ended = true;
        break;
      }
      if (pass.failure !== undefined || pass.lockLost || !(progress.progressed || relocked)) {
        break;
      }
    }
    this.logPassEnd(project, pass);
    return {
      removed: pass.removed,
      heldBack: pass.heldBack,
      pick: pass.pick,
      graceHeld: pass.pick.graceHeld === true,
      firstSizes: pass.firstSizes,
      lastSizes: pass.sizes,
      freedBytes: pass.freedBytes,
      lastMeasureFailed: pass.lastMeasureFailed,
      ended,
      touchedArchives: this.archivesOfVersions(pass.asked, pass.archivesOf, pass.leftOut),
      sourcePaths: [...pass.sourcePaths],
      ...(pass.failure === undefined ? {} : { failure: pass.failure }),
    };
  }

  /**
   * The setup of a round of `takeVersions`, one slice: the measure (the first round's, under the lock; later rounds use the
   * one the round before ended with), a fresh listing and a fresh pick, grouped into batches. Undefined when the project is
   * at or under the target.
   */
  private async planRound(project: ProjectInfo | undefined, start: PassStart, options: TrimOptions, pass: PassProgress, round: number): Promise<RoundPlan | undefined> {
    const { roots, settings, limitBytes } = start;
    if (round === 0) {
      pass.firstSizes = await this.measureRoots(roots);
      pass.sizes = pass.firstSizes;
    }
    const want = bytesToFree(sumOf(pass.sizes, 'live'), limitBytes);
    if (want === 0) {
      return undefined;
    }
    const listed = await this.sizedFilesOf(project, roots);
    listed.archives.forEach((archivePath, versionPath) => pass.archivesOf.set(versionPath, archivePath));
    if (round === 0) {
      (await this.knownFullArchives(projectKey(project), new Set(listed.archives.values()))).forEach((archivePath) => pass.leftOut.add(archivePath));
    }
    const keep = await this.keepTestOf(roots, options.keep, listed.archives, pass.leftOut, pass.changedVersions);
    pass.pick = selectSizeTrim(listed.files, settings.storageTrimOrder, want, keep, this.now());
    return { want, listed, batches: batchesByContainer(pass.pick.drop, (version) => listed.archives.get(version.versionPath)) };
  }

  /**
   * One batch of `takeVersions`, one slice: removes `batch` while the pass holds the size lock and counts what went. Says
   * whether the lock was lost (nothing ran), the batch came back short (a failure, or a version that didn't go), or whole.
   */
  private async removeBatch(
    project: ProjectInfo | undefined,
    start: PassStart,
    options: TrimOptions,
    pass: PassProgress,
    listed: SizedListing,
    batch: readonly Version[],
    progress: RoundProgress,
  ): Promise<'lost' | 'short' | 'whole'> {
    // No batch runs without the lock: a lost one ends the round, and the pass takes the lock again at its end.
    if (!start.lock.current.held) {
      return 'lost';
    }
    const { report: result, failure } = await this.dropReportingFailure(batch, {
      ...(options.keep === undefined ? {} : { keepPath: options.keep }),
      identities: listed.identities,
    });
    if (failure !== undefined) {
      pass.failure = failure;
    }
    pass.removed += result.removed;
    progress.freed += result.freedBytes;
    pass.freedBytes += result.freedBytes;
    pass.heldBack = pass.heldBack || result.heldBack;
    pushAll(pass.asked, batch);
    for (const sourcePath of result.sourcePaths) {
      pass.sourcePaths.add(sourcePath);
    }
    // A busy archive is left out for the rest of the pass, the compaction after it included: its lock is tried once.
    const leaving = [...result.heldBackArchives, ...result.fullArchives].filter((archivePath) => !pass.leftOut.has(archivePath));
    for (const archivePath of result.fullArchives.filter((found) => !pass.leftOut.has(found))) {
      pass.foundFull.push(archivePath);
      await this.rememberFull(projectKey(project), archivePath);
    }
    leaving.forEach((archivePath) => pass.leftOut.add(archivePath));
    // A version found changed at delete time (a plain file another program wrote, an entry another window replaced) is left
    // out for the rest of the pass, as a busy archive's versions are: a new round never picks it again.
    result.changed.forEach((versionPath) => pass.changedVersions.add(versionPath));
    // A version that was already gone is progress too: the next pick no longer lists it.
    progress.progressed ||= result.removed > 0 || result.gone > 0 || leaving.length > 0 || result.changed.length > 0;
    return pass.failure !== undefined || result.removed < batch.length ? 'short' : 'whole';
  }

  /**
   * The end of a round of `takeVersions`, one slice. A lost size lock is tried once more, as at the start (a stale lock is
   * still broken): taken, the pass goes on from a fresh measure and pick; held by another window, or lost a second time, the
   * pass ends held back. Then the round's closing measure. True when the lock was taken again.
   */
  private async endRound(start: PassStart, pass: PassProgress): Promise<boolean> {
    const { roots, lock } = start;
    let relocked = false;
    if (pass.lockLost && pass.failure === undefined) {
      if (pass.retaken) {
        pass.heldBack = true;
      } else {
        pass.retaken = true;
        relocked = await this.retakeSizeLock(lock, roots);
        pass.lockLost = !relocked;
        pass.heldBack ||= pass.lockLost;
      }
    }
    try {
      pass.sizes = await this.measureRoots(roots);
      pass.lastMeasureFailed = false;
    } catch (error) {
      if (pass.failure === undefined) {
        throw error;
      }
      // The pass already failed: one more measure, and when that fails too the last good one stands, with what the removals
      // counted for the bytes. The failure is what is told.
      try {
        pass.sizes = await this.measureRoots(roots);
        pass.lastMeasureFailed = false;
      } catch {
        pass.lastMeasureFailed = true;
      }
    }
    return relocked;
  }

  /** The info lines after a pass of `takeVersions`: a size lock lost for good, and each full archive it found. */
  private logPassEnd(project: ProjectInfo | undefined, pass: PassProgress): void {
    const name = historyName(project);
    if (pass.lockLost) {
      this.deps.log.info(`The size trim of the history of ${name} stopped: another window took over its size lock.`);
    }
    for (const archivePath of pass.foundFull) {
      if (pass.removed > 0) {
        this.deps.log.info(`The size trim of the history of ${name} left the full archive ${archivePath} alone and took versions from the rest.`);
      } else {
        this.deps.log.info(`The size trim of the history of ${name} left the full archive ${archivePath} alone, and nothing else could be taken.`);
      }
    }
  }

  /**
   * What a size trim may not take, as a test of a listed version: the paths its check keeps, every save a check in flight
   * protects (by its file and second, wherever the version sits now), and the versions of the archives left out. A Purge has
   * no paths and no saves to protect.
   */
  private async keepTestOf(
    roots: readonly string[],
    paths: ReadonlySet<string> | undefined,
    archivesOf: ReadonlyMap<string, string>,
    leftOut: ReadonlySet<string>,
    changed: ReadonlySet<string>,
  ): Promise<KeepTest> {
    const saves = paths === undefined ? [] : this.sizeChecks.protectedSaves();
    const root = roots[0];
    const keyOf = this.archiveStore === undefined || root === undefined ? (source: string): string => source : await this.archiveStore.sourceKeyOf(root);
    const protectedSaves = new Set(saves.map((save) => `${keyOf(save.source)}\0${save.timestamp}`));
    return (version) =>
      paths?.has(version.versionPath) === true ||
      changed.has(version.versionPath) ||
      leftOut.has(archivesOf.get(version.versionPath) ?? '') ||
      protectedSaves.has(`${keyOf(version.sourcePath)}\0${version.timestamp}`);
  }

  /**
   * Takes the size lock again after the pass lost it: releases the lost hold (it removes nothing that isn't its own) and
   * tries `lockSize` once. True when it holds the lock now; false when another window does, and then nothing more runs.
   */
  private async retakeSizeLock(lock: SizeLockRef, roots: readonly string[]): Promise<boolean> {
    await lock.current.release();
    const root = roots[0];
    const next = this.archiveStore === undefined || root === undefined ? 'busy' : await this.archiveStore.lockSize(root, 'once');
    if (next === 'busy') {
      lock.current = { release: () => Promise.resolve(), held: false };
      return false;
    }
    lock.current = next;
    return true;
  }

  /**
   * The archives of `candidates` that this window knows to be full for the project `key` and that look as they did when
   * they were found full (same size and mtime). One that changed, is gone, is no longer among `candidates` (the archives
   * of this pass) or can't be looked at is forgotten: the trim tries it again.
   */
  private async knownFullArchives(key: string, candidates: ReadonlySet<string>): Promise<string[]> {
    const known = this.fullArchives.get(key);
    const still: string[] = [];
    for (const [archivePath, seen] of [...(known ?? [])]) {
      if (!candidates.has(archivePath)) {
        known?.delete(archivePath);
        continue;
      }
      // A stat that fails says nothing of the archive: it counts as changed.
      const stat = await this.statIfPossible(archivePath);
      if (stat !== undefined && stat.size === seen.size && stat.mtime === seen.mtime) {
        still.push(archivePath);
      } else {
        known?.delete(archivePath);
      }
    }
    return still;
  }

  /** Remembers that `archivePath` was full for the project `key` as it looks now. One that can't be looked at isn't remembered. */
  private async rememberFull(key: string, archivePath: string): Promise<void> {
    const stat = await this.statIfPossible(archivePath);
    if (stat === undefined) {
      return;
    }
    const known = this.fullArchives.get(key) ?? new Map<string, { size: number; mtime: number }>();
    known.set(archivePath, { size: stat.size, mtime: stat.mtime });
    this.fullArchives.set(key, known);
  }

  /** The stat of `filePath`, or undefined when nothing is there or the stat fails. */
  private async statIfPossible(filePath: string): Promise<EntryStat | undefined> {
    try {
      return await this.fs.stat(filePath);
    } catch {
      return undefined;
    }
  }

  /** The archives that hold `versions`, less `skip`: the ones a trim touched and may compact. */
  private archivesOfVersions(versions: readonly Version[], archivesOf: ReadonlyMap<string, string>, skip: ReadonlySet<string>): Set<string> {
    return new Set(versions.flatMap((version) => archivesOf.get(version.versionPath) ?? []).filter((archivePath) => !skip.has(archivePath)));
  }

  /** Remembers what was measured of each root, for the next save's decision, under the limit and order of the pass. */
  private recordSizes(sizes: readonly RootSize[], stuck: boolean, taken: SizeSettings): void {
    for (const { root, live } of sizes) {
      this.rootSizes.measured(root, live, stuck, taken.limitBytes, taken.order);
    }
  }

  /**
   * Compacts each of `archivePaths` whatever its dead bytes, one after the other, each in a slice of its own (compacting a very
   * large zip is one slice). A failure is logged. Gives the zips that still owe the compaction (the ones that failed, and that
   * are still there), and whether the storage moved meanwhile and the rest was left.
   */
  private async compactNow(guard: PassGuard, key: string, archivePaths: ReadonlySet<string>): Promise<{ readonly owed: Set<string>; readonly ended: boolean }> {
    const store = this.archiveStore;
    const owed = new Set<string>();
    if (store === undefined) {
      return { owed, ended: false };
    }
    for (const archivePath of archivePaths) {
      const step = await this.slice(guard, async () => {
        // A rewrite can be long: once the store is disposed the rest wait for the next window.
        if (this.disposed) {
          return 'disposed' as const;
        }
        if (!(await this.compactOne(store, key, archivePath))) {
          owed.add(archivePath);
        }
        return 'done' as const;
      });
      if (step === PASS_ENDED) {
        return { owed, ended: true };
      }
      if (step === 'disposed') {
        break;
      }
    }
    return { owed, ended: false };
  }

  /**
   * One forced compaction of `archivePath`. A failure is a warning the first time in an episode (the zip failing again and
   * again as it is) and a debug line after, so a zip that can't be compacted doesn't fill the log. An episode ends when the
   * zip compacts, changes or goes. False when the zip still owes the compaction: it failed and is still there.
   */
  private async compactOne(store: ArchiveStore, key: string, archivePath: string): Promise<boolean> {
    const episodes = this.compactionFailures.get(key) ?? new Map<string, CompactionEpisode>();
    this.compactionFailures.set(key, episodes);
    const earlier = episodes.get(archivePath);
    if (earlier !== undefined) {
      const stat = await this.statIfPossible(archivePath);
      if (stat === undefined || stat.size !== earlier.size || stat.mtime !== earlier.mtime) {
        episodes.delete(archivePath);
      }
    }
    try {
      await store.compact(archivePath, { force: true });
      episodes.delete(archivePath);
      return true;
    } catch (error) {
      const failures = (episodes.get(archivePath)?.failures ?? 0) + 1;
      if (failures === 1) {
        this.deps.log.warn(`Couldn't compact ${archivePath}: ${errorText(error)}`);
      } else {
        this.deps.log.debug(`Couldn't compact ${archivePath} again (failure ${failures}): ${errorText(error)}`);
      }
      const stat = await this.statIfPossible(archivePath);
      if (stat === undefined) {
        episodes.delete(archivePath);
        return true;
      }
      episodes.set(archivePath, { failures, size: stat.size, mtime: stat.mtime });
      return false;
    }
  }

  /** Logs one trim, a warning when it is stuck, and tells the host. */
  private reportTrim(trim: StorageTrim, settings: StoreSettings): void {
    const name = historyName(trim.project);
    const limit = `${settings.storageMaxSizeMB} MB`;
    if (trim.removed > 0) {
      this.deps.log.info(
        `Trimmed the history of ${name} to ${limit}: removed ${trim.removed} version(s), ${(trim.bytes / BYTES_PER_MB).toFixed(1)} MB, ${settings.storageTrimOrder} first.`,
      );
    }
    if (trim.stuck) {
      this.deps.log.warn(`The history of ${name} is over ${limit}, and only versions the trim keeps are left.`);
    }
    this.deps.trimmed?.(trim);
  }

  /**
   * The versions of `project` as the user sees them, grouped by file, each with the live bytes removing it frees: an
   * archived version's entry and its sidecar entry as they sit in the zip, a plain version's file and sidecar. `archives`
   * maps the path of each archived version to its archive.
   */
  private async sizedFilesOf(project: ProjectInfo | undefined, roots: readonly string[]): Promise<SizedListing> {
    const sourceDirOf = (relativeDir: string): string => (project === undefined ? externalSourceDir(relativeDir, this.path) : joinRelative(project.root, relativeDir, this.path));
    // Names alone decide, as in purge: no sidecar of an archived version is read.
    const groups = await this.versionGroups(
      roots.map((root) => ({ root, sourceDirOf })),
      false,
    );
    const archived = groups.flatMap((group) => group.archived);
    const footprints = this.archiveStore === undefined ? new Map<string, number>() : await this.archiveStore.localFootprints(archived);
    const shownByFile: { group: FileGroup; shown: Version[] }[] = [];
    for (const group of groups) {
      shownByFile.push({ group, shown: await this.shownVersions(group.plain, group.archived) });
    }
    // The plain versions are stat'ed together, in batches, across every file.
    const plainPaths = shownByFile.flatMap(({ shown }) => shown.filter((version) => !footprints.has(version.versionPath)).map((version) => version.versionPath));
    const stats = await plainVersionStats(this.fs, plainPaths);
    const plain = new Map<string, PlainStats>();
    plainPaths.forEach((versionPath, index) => {
      const found = stats[index];
      if (found !== undefined) {
        plain.set(versionPath, found);
      }
    });
    // A plain copy folded into an archived row goes with it, so its bytes (file and sidecar) count for the row.
    const foldedAll = new Map<string, string[]>();
    for (const { group, shown } of shownByFile) {
      this.foldedCopiesOf(group, shown).forEach((copies, row) => foldedAll.set(row, copies));
    }
    const folded = new Map([...foldedAll].filter(([row]) => footprints.has(row)));
    const foldedPaths = [...folded.values()].flat();
    const foldedStats = await plainVersionStats(this.fs, foldedPaths);
    const foldedBytes = new Map(foldedPaths.map((versionPath, index) => [versionPath, foldedStats[index]?.bytes ?? 0] as const));
    const rowBytes = (version: Version): number => {
      const own = footprints.get(version.versionPath);
      if (own === undefined) {
        return plain.get(version.versionPath)?.bytes ?? 0;
      }
      return own + (folded.get(version.versionPath) ?? []).reduce((sum, copy) => sum + (foldedBytes.get(copy) ?? 0), 0);
    };
    const files: SizedFile[] = shownByFile.map(({ group, shown }) => ({
      sourcePath: group.sourcePath,
      versions: shown.map((version) => ({ version, bytes: rowBytes(version) })),
    }));
    return {
      files,
      archives: new Map(archived.map((found) => [found.version.versionPath, found.archivePath])),
      identities: {
        plain,
        archived: new Map(archived.map((found) => [found.version.versionPath, { size: found.entry.size, crc32: found.entry.crc32 }])),
        foldedRows: new Set(foldedAll.keys()),
      },
    };
  }

  /**
   * The plain copies of `group` that the listing folded into an archived row (`shown` is the merged list): the copy paths by
   * the version path of their row. A removal looks for the twin of a row only when it is here, so it never looks at the twin
   * path of a row that has no copy, and a copy made after the listing is not one it knows.
   */
  private foldedCopiesOf(group: FileGroup, shown: readonly Version[]): Map<string, string[]> {
    const folded = new Map<string, string[]>();
    if (group.archived.length === 0) {
      return folded;
    }
    const shownPaths = new Set(shown.map((version) => version.versionPath));
    const rowOfName = new Map(group.archived.map((found) => [entryFileName(found.entryName), found.version.versionPath] as const));
    for (const copy of group.plain.filter((version) => !shownPaths.has(version.versionPath))) {
      const row = rowOfName.get(this.path.basename(copy.versionPath));
      if (row !== undefined) {
        folded.set(row, [...(folded.get(row) ?? []), copy.versionPath]);
      }
    }
    return folded;
  }

  async moveHistory(oldPath: string, newPath: string): Promise<void> {
    const unmovable = (candidate: string): boolean => this.isHistoryPath(candidate) || this.isProjectRoot(candidate);
    if (oldPath === newPath || unmovable(oldPath) || unmovable(newPath)) {
      return;
    }
    await this.runQueued(async () => {
      // A held version belongs to the old name: it is written there first, and moves with the rest. The files that the move
      // overwrites (at the new name, or under a new folder name) are flushed too, so their held versions land before the
      // moved history is merged in. Files elsewhere stay held.
      await this.flushWindows((windowPath) => isInside(windowPath, oldPath, this.path) || isInside(windowPath, newPath, this.path));
      // What is at the new path says whether a file or a folder moved. With nothing there, try both.
      const type = (await this.fs.stat(newPath))?.type;
      // History in archives that this window may not change can't move, and moving only the plain part would split it between two names.
      if (await this.holdsUntrustedArchives(oldPath, newPath, type)) {
        this.deps.log.warn(
          `Didn't move the history of ${oldPath}: History Keeper doesn't change archives in a workspace you haven't trusted. Every version stays where it was.`,
        );
        return;
      }
      let folderMoved = false;
      let fileMoved = false;
      // While a root is split between two places, its history sits in each of them: every place moves to the same place
      // under the new name, so a rename never leaves part of the history under the old name.
      const seen = new Set<string>();
      let failure: { readonly error: unknown } | undefined;
      /** The first place's root: its volume decides how the paths of saves are compared. */
      let fromRoot: string | undefined;
      for (const targets of this.targetsByPlace()) {
        const from = locate(oldPath, this.projects(), targets, this.path);
        const to = locate(newPath, this.projects(), targets, this.path);
        const key = `${from.versionDir}\n${to.versionDir}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        fromRoot ??= from.storageRoot;
        // What moved here so far: kept outside the `try`, so a failure part way still leaves what moved before it known.
        const here = { folder: false, file: false };
        try {
          // Whether the destination root is new is decided before anything writes to it: the plain moves below create it.
          const birth = this.mover === undefined ? undefined : await this.mover.birthOf(to.storageRoot);
          if (this.mover !== undefined && birth?.pending === true && from.storageRoot !== to.storageRoot && (await this.holdsPlainHistory(from, type))) {
            // A plain move removes its source by renaming it into the root: the root's name is durable before the first one goes.
            await this.mover.createRoot(to.storageRoot, birth);
          }
          here.folder = type !== 'file' && (await moveFolderVersions(this.folderDeps, from, to));
          here.file = type !== 'directory' && (await moveFileVersions(this.folderDeps, await this.plainVersionsAt(from), from, to));
          // The plain versions moved first: they are the ones a rename can't lose, and the archived ones take their locks one by one.
          await this.moveArchivedHistory(oldPath, newPath, type, from, to, here, birth);
        } catch (error) {
          // A place that fails must not keep the others from moving: the history would sit under two names. The first
          // failure is thrown once they are done.
          failure ??= { error };
        }
        try {
          // A root that this move creates in a project without history yet must say whose it is, or Relocate Project can't
          // find it after the project moves. Decided by this place's own mode: while a root is split (a paused move between
          // folder and project mode), the mode of the place the root sits at now says nothing about this one.
          if (
            (here.folder || here.file) &&
            to.project !== undefined &&
            targetOfRoot(targets, to.project).mode === 'folder' &&
            (await this.fs.stat(to.storageRoot)) !== undefined
          ) {
            await this.ensureIdentity(to.storageRoot, to.project, false);
          }
        } catch (error) {
          failure ??= { error };
        }
        folderMoved ||= here.folder;
        fileMoved ||= here.file;
      }
      if (folderMoved || fileMoved) {
        // The saves a size check protects are those of the files that moved: they follow the rename to their new names.
        // Folded by the rules of the volume the history sits on, like the groups of a listing: a rename event may spell the
        // path in another case than the save did, and it is still the same file.
        const rules = fromRoot === undefined || this.archiveStore === undefined ? undefined : await this.archiveStore.rulesOf(fromRoot);
        const fold = (somePath: string): string => (rules === undefined ? somePath : foldFolder(somePath, rules));
        const { sep } = this.path;
        const oldFolded = fold(oldPath);
        const oldParts = oldPath.split(sep).length;
        this.sizeChecks.remapSaves((source) => {
          const folded = fold(source);
          if (folded !== oldFolded && !folded.startsWith(oldFolded + sep)) {
            return undefined;
          }
          // The rest of the path keeps the spelling the save had.
          const rest = source.split(sep).slice(oldParts).join(sep);
          return rest === '' ? newPath : joinRelative(newPath, rest, this.path);
        });
      }
      if (folderMoved) {
        this.deps.notify({});
      } else if (fileMoved) {
        this.deps.notify({ sourcePaths: [oldPath, newPath] });
      }
      if (failure !== undefined) {
        throw failure.error;
      }
    });
  }

  // Plain versions into archives: the walks and batches are in `archiveIntake.ts`; this is the queueing around them.

  /**
   * Moves the plain versions of every storage root this window may write as archives into their months' archives, root
   * by root, in batches that are each a task of the write queue, so saves run between them. Does nothing while
   * `storage.archive` is `off`. An agent checkpoint that is not quiet yet is left to the sweep, which is timed for it here.
   * Asked again while it runs, it starts after the run in progress.
   */
  migrate(): Promise<void> {
    const previous = this.migration;
    const run = this.tracked(async () => {
      await previous;
      await this.intakeRoots('all');
    });
    this.migration = run.catch(() => undefined);
    return run;
  }

  /** See `HistoryStore.sweep`. */
  async sweep(): Promise<void> {
    await this.sweepInspected();
  }

  /**
   * The full sweep, as `sweep`, that also says whether it looked at a root: true when at least one root passed `mayIntake`
   * and its intake ran. With archives off, or no root writable, nothing was inspected and the metrics don't count a sweep.
   */
  sweepInspected(): Promise<boolean> {
    return this.tracked(() => this.intakeRoots('agent'));
  }

  /**
   * Resolves once no migration (running or chained), sweep, sweep check (running or armed) or Unpack is left, and again
   * for any that started meanwhile. For the integration tests: the activation and the setting changes start a migration in
   * the background, which would otherwise race their setup and cleanup. After `dispose` no check stays armed, and the work
   * that runs stops at its next step. Resolves true when something was running or armed at the call, so a caller can skip
   * a second round when the core was idle already.
   */
  async whenIdle(): Promise<boolean> {
    const foundWork = this.activeWork > 0 || this.sweepChecks.size > 0;
    await waitUntil(() => this.activeWork === 0 && this.sweepChecks.size === 0, this.idleWaiters);
    return foundWork;
  }

  /**
   * Test-hook support, called only by the storage test hook `idle()`: starts every armed sweep check now instead of at its
   * timer. A check is only a look, so this changes no outcome: a pair that isn't an agent's is skipped, and an agent pair
   * that isn't quiet yet is timed again for the rest of its quiet time. Users' timers and quiet times are untouched.
   */
  runSweepChecksForTests(): void {
    // Same path as the timer: a pair that isn't quiet yet is re-armed by `sweepFolder` with its remaining wait.
    for (const [dir, check] of [...this.sweepChecks]) {
      this.clearTimer(check.timer);
      this.runSweepCheck(dir);
    }
  }

  /** Runs `work` and counts it as running for `whenIdle`, from this call on. */
  private async tracked<T>(work: () => Promise<T>): Promise<T> {
    this.activeWork += 1;
    try {
      return await work();
    } finally {
      this.activeWork -= 1;
      this.wakeIdleWaiters();
    }
  }

  /** Tells the `whenIdle` calls that something ended: each looks again whether the core is idle now. */
  private wakeIdleWaiters(): void {
    wakeAll(this.idleWaiters);
  }

  /**
   * Tells the sweep that a path in a storage root changed on disk. The folder gets one look `QUIET_MS` after its last
   * change (events of one folder share that look): an agent checkpoint that has been quiet since is moved into its month's
   * archive then, any other plain pair is left for the next migration. A path where no file is by then (a delete event, as
   * for the files an intake claimed) is only a stat.
   *
   * The create event of a folder gets a look of its own (`queueFolderLook`): on Linux the watcher can report only the
   * folder, and no event for the files written into it right after, so the checkpoints in it would wait for the next
   * window start. `kind` is what the watcher reported; without it the event is a change, which a folder never gets a look for.
   * A folder deleted and created again within one watcher batch can arrive as a change, which gets no look: an accepted gap,
   * as it is rare and a change event of a path that is no version stays a no-op by design.
   */
  notePlainChange(changedPath: string, kind: PlainChangeKind = 'change'): void {
    if (this.archiveStore === undefined || this.disposed) {
      return;
    }
    // A storage root made with the folders and checkpoints in it (`mkdir -p`) is a new folder too, though it has no split.
    if (kind === 'create' && this.storageRoots().includes(changedPath)) {
      if (this.mayIntake(changedPath)) {
        this.queueFolderLook(changedPath, changedPath);
      }
      return;
    }
    const split = this.splitStorage(changedPath);
    // A path through an archive name is a source folder called so: the migration leaves those folders plain.
    if (split === undefined || split.archive !== undefined || split.fileName.endsWith(TEMP_SUFFIX)) {
      return;
    }
    const versionName = versionNameOfSidecar(split.fileName) ?? split.fileName;
    if (parseVersionFileName(versionName) !== undefined) {
      if (this.mayIntake(split.storageRoot)) {
        this.armSweep(this.path.join(this.path.dirname(changedPath), versionName), QUIET_MS, true);
      }
      return;
    }
    // An archive and the files the archive layer keeps beside it are never a folder of versions. "Directly in the root" is
    // decided by the relative path, which the platform compares as it compares paths (without case on Windows).
    const inRoot = entryFolderOf(split.storageRoot, this.path.dirname(changedPath), this.path) === '';
    const isArchiveSibling = inRoot && isArchiveRelatedName(split.fileName);
    if (kind === 'create' && !isArchiveSibling && this.mayIntake(split.storageRoot)) {
      this.queueFolderLook(changedPath, split.storageRoot);
    }
  }

  /**
   * Has the folder at `folder` looked at once, a tick from now. A create event for a folder or anything under one whose look
   * is queued adds none: the look lists everything below it, so a burst of events for a moved tree costs one listing of each
   * folder. A look that has started is not waited for, so a folder created anew after it gets its own. The look is counted
   * as running from here on, so `whenIdle` waits for it, and a failure is only logged.
   */
  private queueFolderLook(folder: string, root: string): void {
    if ([...this.pendingLooks].some((pending) => isInside(folder, pending, this.path))) {
      return;
    }
    // The look of `folder` covers the queued looks of the folders under it.
    for (const pending of [...this.pendingLooks]) {
      if (isInside(pending, folder, this.path)) {
        this.pendingLooks.delete(pending);
      }
    }
    this.pendingLooks.add(folder);
    const noted = this.now();
    this.tracked(() => this.lookAtNewFolder(folder, root, noted)).catch((error: unknown) => {
      this.deps.log.warn(`Couldn't look at ${folder} for plain versions: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * The look at a new folder, which the watcher may have reported without the files written into it: arms a sweep check for
   * every version in it and below it, as an event of each would have. It only reads, so it is not a task of the write
   * queue and never holds up a save. Does nothing once the store is disposed, archives are off or the root may not be written.
   * `noted` is when the create event came in: the quiet time of the versions found counts from it, as for an event of their own.
   */
  private async lookAtNewFolder(folder: string, root: string, noted: number): Promise<void> {
    // A tick first, so the events a watcher reports together are all queued before the look reads the folder.
    await Promise.resolve();
    // Gone from the queue: the look of a folder above it took this one in.
    const intake = this.intake;
    if (!this.pendingLooks.delete(folder) || intake === undefined || !this.mayIntake(root)) {
      return;
    }
    this.beginOperation();
    if ((await this.fs.stat(folder))?.type !== 'directory' || !this.mayIntake(root)) {
      return;
    }
    const versionPaths = await intake.versionPathsUnder(root, folder);
    if (!this.mayIntake(root)) {
      return;
    }
    // The sweep judges the files' own times when it runs, so a look that came late does not push the sweep later than the
    // event would have.
    const delay = Math.max(0, noted + QUIET_MS - this.now());
    versionPaths.forEach((versionPath) => this.noteForSweep(versionPath, delay));
  }

  /**
   * Has the sweep look at the version at `versionPath` in `delay` ms, unless its folder has a check armed already: the path
   * then only joins that check, which is never moved. A file's own event sets its check by that file's time, and a look that
   * found the file later must not bring the check earlier than 2 s after that event.
   */
  private noteForSweep(versionPath: string, delay: number): void {
    const armed = this.sweepChecks.get(this.path.dirname(versionPath));
    if (armed === undefined) {
      this.armSweep(versionPath, delay, false);
    } else {
      armed.versionPaths.add(versionPath);
    }
  }

  /**
   * The archived version that the plain version file at `versionPath` became when an intake moved it: the entry of that
   * name in the archives of that version's month, in the same storage root, and with `expected` only one with that size
   * and CRC-32. Whether or not the plain file is still there.
   */
  async versionMovedFrom(versionPath: string, expected?: ContentIdentity): Promise<Version | undefined> {
    this.beginOperation();
    const plain = this.plainVersionAt(versionPath);
    if (this.archiveStore === undefined || plain === undefined) {
      return undefined;
    }
    return this.archiveStore.versionOfEntry(plain.storageRoot, plain.month, plain.entryName, plain.sourcePath, expected);
  }

  /**
   * What the plain version file at `versionPath` is in its storage root: the root, its source file, and where an intake puts
   * it. Undefined when it isn't a version file, or sits under a folder named like an archive (a source folder's history,
   * which stays plain).
   */
  private plainVersionAt(versionPath: string): { storageRoot: string; sourcePath: string; month: string; entryName: string } | undefined {
    const split = this.splitStorage(versionPath);
    const parsed = split === undefined ? undefined : parseVersionFileName(split.fileName);
    if (split === undefined || parsed === undefined || split.archive !== undefined) {
      return undefined;
    }
    return {
      storageRoot: split.storageRoot,
      sourcePath: this.path.join(split.sourceDir, parsed.name + parsed.ext),
      month: monthOf(parsed.timestamp),
      entryName: joinEntry(entryFolderOf(split.storageRoot, this.path.dirname(versionPath), this.path), split.fileName),
    };
  }

  /**
   * Whether an intake may write archives in `root` now: archives are on, the root may be written, the store isn't shutting
   * down, and no `flushHeld` drain is waiting for the write queue.
   */
  private mayIntake(root: string): boolean {
    return !this.disposed && this.flushing === 0 && this.archiveStore?.writable(root) === true && this.deps.settings().storageArchive === 'monthly';
  }

  /**
   * One pass of `kind` over every root of this window, a root at a time. A root that fails is logged and the others go on.
   * True when at least one root was taken in hand (it passed `mayIntake` and its intake started), failed or not.
   */
  private async intakeRoots(kind: IntakeKind): Promise<boolean> {
    this.intakeRuns += 1;
    let inspected = false;
    try {
      for (const root of this.archiveRoots()) {
        if (!this.mayIntake(root)) {
          continue;
        }
        inspected = true;
        try {
          await this.intakeRoot(root, kind);
        } catch (error) {
          this.deps.log.warn(`Couldn't move plain versions in ${root} into archives: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return inspected;
    } finally {
      this.intakeRuns -= 1;
      wakeAll(this.intakeEnded);
    }
  }

  /**
   * Runs `task` as one task of the write queue, unless the store shut down, archives went off or the root may not be
   * written by the time it is its turn: then it doesn't run and the answer is undefined.
   */
  private async runIntakeTask<T>(root: string, task: () => Promise<T>): Promise<{ readonly value: T } | undefined> {
    return this.runQueued(async () => (this.mayIntake(root) ? { value: await task() } : undefined));
  }

  /**
   * Takes the pairs of one root: the walk first (it only reads, so it isn't queued), then the leftovers, the batches and the
   * pruning, each chunk one task of the write queue. Stops at the first task that doesn't run (the store shut down), and
   * says what moved up to there.
   */
  private async intakeRoot(root: string, kind: IntakeKind): Promise<void> {
    const intake = this.intake;
    if (intake === undefined) {
      return;
    }
    this.beginOperation();
    const plan = await intake.collect(root, kind);
    for (const { versionPath, waitMs } of plan.waiting) {
      this.armSweep(versionPath, waitMs, false);
    }
    const leftoversDone = await this.runChunks(root, plan.leftovers, (chunk) => intake.removeLeftovers(root, chunk));
    // The versions have other paths now: what shows them reads them again.
    const done = leftoversDone ? await this.runBatches(root, plan.batches, () => this.deps.notify({})) : { moved: 0, stayed: 0, complete: false };
    if (done.complete) {
      await this.pruneFolders(root, plan.folders);
    }
    this.logIntake(root, kind, done.moved, done.stayed);
  }

  /** Runs `batches` of `root`, each one task of the write queue. `onMoved` gets the version paths each batch moved. */
  private async runBatches(
    root: string,
    batches: readonly (readonly PlainPair[])[],
    onMoved: (moved: readonly string[]) => void,
  ): Promise<{ moved: number; stayed: number; complete: boolean }> {
    const intake = this.intake;
    let moved = 0;
    let stayed = 0;
    for (const batch of batches) {
      const ran = intake === undefined ? undefined : await this.runIntakeTask(root, () => intake.runBatch(root, batch));
      if (ran === undefined) {
        return { moved, stayed, complete: false };
      }
      moved += ran.value.moved.length;
      stayed += ran.value.stayed;
      if (ran.value.moved.length > 0) {
        onMoved(ran.value.moved);
      }
    }
    return { moved, stayed, complete: true };
  }

  /** Deletes the empty ones of `folders` (and the parents they empty) in `root`, a chunk of folders per queued task, deepest first. */
  private async pruneFolders(root: string, folders: readonly string[]): Promise<void> {
    const intake = this.intake;
    if (intake !== undefined) {
      await this.runChunks(root, [...folders].sort((a, b) => b.length - a.length), (chunk) => intake.prune(root, chunk));
    }
  }

  /** Runs `step` over `items` of `root`, a chunk per queued intake task. False when a task didn't run (the intake stopped): the rest is left. */
  private async runChunks<T>(root: string, items: readonly T[], step: (chunk: readonly T[]) => Promise<void>): Promise<boolean> {
    for (const chunk of chunksOf(items)) {
      if ((await this.runIntakeTask(root, () => step(chunk))) === undefined) {
        return false;
      }
    }
    return true;
  }

  /** Sums up a pass over `root`: a migration in the info log, a sweep (which runs often) in the debug log. */
  private logIntake(root: string, kind: IntakeKind, moved: number, stayed: number): void {
    if (moved > 0) {
      const text = `Moved ${moved} plain versions in ${root} into archives.`;
      if (kind === 'all') {
        this.deps.log.info(text);
      } else {
        this.deps.log.debug(text);
      }
    }
    if (stayed > 0 && kind === 'all') {
      this.deps.log.info(`${stayed} plain versions in ${root} stayed plain.`);
    }
  }

  /**
   * Has the folder of `versionPath` looked at for the sweep in `delay` ms. The pairs of a folder share one look: with
   * `restart` (a change in the folder) the look is `delay` from now whatever was armed; without it (a pair that is not quiet
   * yet) an earlier look stays. None after `dispose`.
   */
  private armSweep(versionPath: string, delay: number, restart: boolean): void {
    if (this.disposed) {
      return;
    }
    const dir = this.path.dirname(versionPath);
    const earlier = this.sweepChecks.get(dir);
    const due = this.now() + delay;
    if (earlier !== undefined && !restart && earlier.due <= due) {
      earlier.versionPaths.add(versionPath);
      return;
    }
    if (earlier !== undefined) {
      this.clearTimer(earlier.timer);
    }
    const versionPaths = earlier?.versionPaths ?? new Set<string>();
    versionPaths.add(versionPath);
    const fire = (): void => this.runSweepCheck(dir);
    this.sweepChecks.set(dir, { timer: this.deps.setTimer === undefined ? setTimeout(fire, delay) : this.deps.setTimer(delay, fire), due, versionPaths });
  }

  /** The timer of a sweep check ran: the look at its folder starts, counted as running before the check leaves `sweepChecks`. */
  private runSweepCheck(dir: string): void {
    const check = this.sweepChecks.get(dir);
    if (check === undefined) {
      return;
    }
    this.sweepChecks.delete(dir);
    this.tracked(() => this.timedSweep(() => this.sweepFolder(dir, [...check.versionPaths]))).catch((error: unknown) => {
      this.deps.log.warn(`Couldn't move ${dir} into archives: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * The sweep of the pairs noted in one folder. The look is not a task of the write queue, so a burst of events never holds
   * up a save: a stat of each noted file (a delete event leaves nothing to look at), one listing of the folder, and only the
   * agent pairs that are quiet queue a batch. A pair that is not quiet yet is timed again.
   */
  private async sweepFolder(dir: string, versionPaths: readonly string[]): Promise<boolean> {
    const intake = this.intake;
    const [first] = versionPaths;
    const root = first === undefined ? undefined : this.plainVersionAt(first)?.storageRoot;
    if (intake === undefined || root === undefined || !this.mayIntake(root)) {
      return false;
    }
    this.beginOperation();
    const present: string[] = [];
    for (const versionPath of versionPaths) {
      if ((await this.fs.stat(versionPath))?.type === 'file') {
        present.push(versionPath);
      } else {
        intake.forgetGone(versionPath);
      }
    }
    if (present.length === 0 || !this.mayIntake(root)) {
      return false;
    }
    const { take, waiting } = await intake.checkFolder(root, dir, present);
    for (const { versionPath, waitMs } of waiting) {
      this.armSweep(versionPath, waitMs, false);
    }
    const done = await this.runBatches(root, batchesOf(take), (moved) => {
      this.deps.notify({ sourcePaths: [...new Set(moved.flatMap((versionPath) => this.plainVersionAt(versionPath)?.sourcePath ?? []))] });
    });
    if (done.complete && take.length > 0) {
      await this.pruneFolders(root, [dir]);
    }
    return true;
  }

  /** See `HistoryStore.holdsArchives`. */
  async holdsArchives(): Promise<boolean> {
    const store = this.archiveStore;
    if (store === undefined) {
      return false;
    }
    // Read only, and an untrusted root counts: its archives are shown, so they are worth a question.
    return this.runQueued(async () => {
      for (const root of this.archiveRoots()) {
        if ((await store.archivesIn(root)).length > 0) {
          return true;
        }
      }
      return false;
    });
  }

  /** See `HistoryStore.unpackArchives`. */
  unpack(): Promise<UnpackReport> {
    return this.tracked(() => this.unpackAll());
  }

  /** The Unpack itself, counted as running by `unpack` for `whenIdle`. */
  private async unpackAll(): Promise<UnpackReport> {
    if (this.archiveStore === undefined) {
      return { extracted: 0, left: [] };
    }
    const unpacker = new ArchiveUnpacker(this.archiveStore.moveKit(), this.folderDeps, () => this.disposed);
    const tally = emptyTally();
    // An archive is one task of the queue, so saves interleave with a long unpack. Dispose ends all three loops.
    for (const root of this.archiveRoots()) {
      if (this.disposed) {
        break;
      }
      const archives = await this.runQueued(() => unpacker.archivesIn(root));
      if (archives.length > 0 && !unpacker.mayChange(root)) {
        unpacker.warnUntrusted(root);
        continue;
      }
      for (const archivePath of archives) {
        if (this.disposed) {
          break;
        }
        await this.runQueued(() => unpacker.unpackArchive(root, archivePath, tally));
      }
    }
    if (tally.extracted > 0) {
      this.deps.notify({});
    }
    return { extracted: tally.extracted, left: tally.left };
  }

  /** The storage roots in use, each once, whose archives Unpack and the `off` question look at. */
  private archiveRoots(): Set<string> {
    return new Set(this.rootsWithSources().map((entry) => entry.root));
  }

  /**
   * The archived versions of the file or folder at `oldPath` as one place of its root holds them, as renamers for a move to
   * `newPath`. `type` is what is at the new path: a file or a folder moved, or undefined, when both are looked for.
   */
  private async archivedSelections(
    oldPath: string,
    newPath: string,
    type: EntryType | undefined,
    from: FileLocation,
    to: FileLocation,
    store: ArchiveStore,
  ): Promise<ArchivedSelection[]> {
    const rules = await store.rulesOf(from.storageRoot);
    const selections: ArchivedSelection[] = [];
    if (type !== 'directory') {
      const source: EntryFile = { folder: entryFolderOf(from.storageRoot, from.versionDir, this.path), name: from.name, ext: from.ext };
      const target: EntryFile = { folder: entryFolderOf(to.storageRoot, to.versionDir, this.path), name: to.name, ext: to.ext };
      selections.push({ kind: 'file', renamer: fileRenamer(source, target, rules) });
    }
    if (type !== 'file') {
      const source = entryFolderOf(from.storageRoot, this.path.join(from.versionDir, this.path.basename(oldPath)), this.path);
      const target = entryFolderOf(to.storageRoot, this.path.join(to.versionDir, this.path.basename(newPath)), this.path);
      selections.push({ kind: 'folder', renamer: folderRenamer(source, target, rules) });
    }
    return selections;
  }

  /**
   * Whether an archive of a root this window may not change (an untrusted workspace's `.history`), in any place the roots of
   * `oldPath` sit in, holds history of the file or folder at `oldPath`. The rename then moves nothing, so the history is
   * never split between two names.
   */
  private async holdsUntrustedArchives(oldPath: string, newPath: string, type: EntryType | undefined): Promise<boolean> {
    const { archiveStore: store, mover } = this;
    if (store === undefined || mover === undefined) {
      return false;
    }
    const seen = new Set<string>();
    for (const targets of this.targetsByPlace()) {
      const from = locate(oldPath, this.projects(), targets, this.path);
      const to = locate(newPath, this.projects(), targets, this.path);
      if (seen.has(from.versionDir) || mover.mayChange(from.storageRoot)) {
        continue;
      }
      seen.add(from.versionDir);
      for (const { renamer } of await this.archivedSelections(oldPath, newPath, type, from, to, store)) {
        if (await mover.holds(from.storageRoot, renamer)) {
          return true;
        }
      }
    }
    return false;
  }

  /** Whether the place `from` holds plain history that a rename of the file or folder moves: versions of the file, or the folder's own storage folder. */
  private async holdsPlainHistory(from: FileLocation, type: EntryType | undefined): Promise<boolean> {
    if (type !== 'directory' && (await this.plainVersionsAt(from)).length > 0) {
      return true;
    }
    return type !== 'file' && (await this.fs.stat(this.path.join(from.versionDir, this.path.basename(from.sourcePath)))) !== undefined;
  }

  /**
   * Moves the archived versions of the file or folder at `oldPath` that one place of its root holds: renamed in their
   * archives when the new path is in the same storage root, else into the other root's archives, or into plain files where
   * that root takes no archives (`storage.archive` off, or a root this window may not write). Records which kinds moved in
   * `moved` as it goes, so a failure part way still says what moved before it. `birth` says whether the destination root
   * was missing before the rename began.
   */
  private async moveArchivedHistory(
    oldPath: string,
    newPath: string,
    type: EntryType | undefined,
    from: FileLocation,
    to: FileLocation,
    moved: { folder: boolean; file: boolean },
    birth: RootBirth | undefined,
  ): Promise<void> {
    const { archiveStore: store, mover } = this;
    if (store === undefined || mover === undefined || birth === undefined) {
      return;
    }
    const takesArchives = this.deps.settings().storageArchive === 'monthly' && mover.mayChange(to.storageRoot);
    for (const { kind, renamer } of await this.archivedSelections(oldPath, newPath, type, from, to, store)) {
      const count =
        from.storageRoot === to.storageRoot
          ? await mover.renameWithin(from.storageRoot, renamer)
          : await mover.moveAcross(from.storageRoot, to.storageRoot, renamer, takesArchives, birth);
      moved[kind] ||= count > 0;
    }
  }

  /**
   * `moveStorageRoot`, then the archive files of the old root: the plain merge leaves them (and the files the archive layer
   * keeps beside them) alone, and the archive mover moves each under its own lock. A root that holds archive files is never
   * renamed as a whole: its archives would change folders without their locks, and another window's lock file with them.
   */
  private async moveRoot(move: RootMove): Promise<boolean> {
    const { mover } = this;
    if (mover === undefined) {
      return moveStorageRoot(this.folderDeps, move);
    }
    const holdsArchiveFiles = (await this.fs.readDirectory(move.from)).some(([name, type]) => isArchiveFile(name, type));
    // Whether `to` is new is decided before the plain merge creates it (it does, entry by entry, while archives follow).
    const birth = await mover.birthOf(move.to);
    if (holdsArchiveFiles && birth.pending && move.from !== move.to && !isInside(move.to, move.from, this.path)) {
      // The plain entries leave `from` by rename, and the archives after them: the root's name is durable before the first goes.
      await mover.createRoot(move.to, birth);
    }
    const moved = await moveStorageRoot(this.folderDeps, { ...move, ctx: { ...move.ctx, skipTop: isArchiveFile, entryByEntry: holdsArchiveFiles } });
    await mover.moveArchiveFiles(move.from, move.to, move.ctx.left, birth);
    return moved;
  }

  /**
   * Refuses a move of roots when one of them holds archives that this window may not change (an untrusted workspace): moving
   * only the plain part would split the history between two places. Logs each such root and throws for the first, before
   * anything has changed. `moves` are the roots that would move, from where to where.
   */
  private async refuseUnwritableArchives(moves: readonly { from: string; to: string }[]): Promise<void> {
    const { mover } = this;
    if (mover === undefined) {
      return;
    }
    // Listed through the raw port: the destination is part of what the guard allows only once the move is recorded.
    const holdsArchives = async (root: string): Promise<boolean> =>
      (await this.deps.fs.readDirectory(root)).some(([name, type]) => type === 'file' && parseArchiveFileName(name) !== undefined);
    // A root that may not be written is refused when it holds archives, and a destination too when a source that holds
    // archives moves into it: the archives would stay behind while the move is marked done.
    const roots = new Set<string>();
    for (const { from, to } of moves) {
      if (await holdsArchives(from)) {
        roots.add(from);
        roots.add(to);
      } else if (await holdsArchives(to)) {
        roots.add(to);
      }
    }
    const refused: string[] = [];
    for (const root of roots) {
      if (!mover.mayChange(root)) {
        refused.push(root);
        this.deps.log.warn(`Didn't move the history in ${root}: History Keeper doesn't change archives in a workspace you haven't trusted. Every version stays where it was.`);
      }
    }
    const [first] = refused;
    if (first !== undefined) {
      throw new Error(`Didn't move the history in ${first}: History Keeper doesn't change archives in a workspace you haven't trusted. Every version stays where it was.`);
    }
  }

  storageSettingsChanged(): boolean {
    return this.journal !== undefined || !sameTarget(this.targetFromSettings(), this.currentTarget);
  }

  pendingMove(): PendingMove | undefined {
    const journal = this.journal;
    if (journal === undefined) {
      return undefined;
    }
    const moved: string[] = [];
    const pending: string[] = [];
    for (const { id, project } of this.rootPlan()) {
      // Each root by where it sits now, so the question names real places: an earlier move may have left one elsewhere.
      (journal.done.includes(id) ? moved : pending).push(this.rootPath(project, placeOf(journal, id)));
    }
    const externalAt = this.rootPath(undefined, placeOf(journal, EXTERNAL_ID));
    return { previous: journal.previous, next: journal.next, moved, pending, externalAt };
  }

  async applyStorageSettings(move: boolean, to?: StorageTarget): Promise<MoveReport> {
    return this.runQueued(async () => {
      // A size check made before the switch measured the roots as they were: it ends without a trim, and so does a pass that
      // is between two slices. The size lock such a pass holds in the old root goes before anything moves.
      this.storageMoved();
      await this.releasePassLocks();
      // Held versions land where the history is now, before it moves or the target changes.
      await this.flushWindows();
      const destination = to ?? this.targetFromSettings();
      const left: string[] = [];
      try {
        if (move) {
          await this.moveRoots(destination, { left });
        }
        // Without a move, what has not moved stays where it is, and a half done move is dropped.
        this.currentTarget = destination;
        await this.forgetJournal();
      } finally {
        // The held versions written above may have set off a check on the old roots.
        this.storageMoved();
        // The move put history into roots this window had measured (a move back to an earlier target), and out of others: every
        // size known from before it is stale. This also clears the stuck and back-off verdicts.
        this.rootSizes.forgetAll();
        this.fullArchives.clear();
        this.clearOwed();
        // A move that stopped part way changed where roots sit all the same.
        this.deps.notify({});
      }
      return { left };
    });
  }

  /**
   * Moves each root of this window from where it sits now to `destination`, and records the roots done so far, so a
   * failure leaves a journal that a reload or a retry picks up. Roots that sit at `destination` already count as done.
   * What clashes with something different at the destination stays and goes into `ctx.left`.
   */
  private async moveRoots(destination: StorageTarget, ctx: MergeContext): Promise<void> {
    const previous = this.journal?.previous ?? this.currentTarget;
    // Roots of projects closed since the pending move began move with the rest: the journal is the only place that
    // knows where they are, and the new journal would forget it once the move is done.
    const closed = this.closedJournalRoots();
    const closedIds = new Set(closed.map(({ id }) => id));
    const plan = [...this.rootPlan(), ...closed];
    // Where each root holds history now, where it sits first: a pending move may have put roots at `next`, and a root
    // that it began to move holds history at `next` too. All of it moves to `destination`, the place where it sits first.
    const sources = new Map(plan.map(({ id, project }) => [id, this.placesOf(project)]));
    await this.refuseUnwritableArchives(
      plan.flatMap(({ id, project }) =>
        (sources.get(id) ?? []).map((place) => ({ from: this.rootPath(project, place), to: this.rootPath(project, destination) })).filter(({ from, to }) => from !== to),
      ),
    );
    // What the new journal says about them: where each root sits (`elsewhere`), what is left to read at the other places
    // (`leftover`), and the roots that already hold history at `destination` (`started`: a stopped move of the same
    // destination left them in two places).
    const elsewhere: Record<string, StorageTarget> = {};
    const leftover: Record<string, StorageTarget[]> = {};
    const started: string[] = [];
    for (const [id, [place, ...others]] of sources) {
      if (place !== undefined && !sameTarget(place, previous)) {
        elsewhere[id] = place;
      }
      if (others.some((other) => sameTarget(other, destination))) {
        started.push(id);
      }
      const rest = others.filter((other) => !sameTarget(other, destination));
      if (rest.length > 0) {
        leftover[id] = rest;
      }
    }
    // Each journal is kept in memory only once the port has it: a write that fails throws before the move goes on, and
    // `this.journal` stays the last state that reached the port, which is what a reload would find.
    let journal: MoveJournal = { previous, next: destination, done: [], started, elsewhere, leftover };
    await this.recordJournal(journal);
    // The destination is part of what the guard allows from now on.
    this.beginOperation();
    for (const { id, project } of plan) {
      let begun = false;
      for (const place of sources.get(id) ?? []) {
        const from = this.rootPath(project, place);
        const to = this.rootPath(project, destination);
        const hasIdentity = project !== undefined && place.mode === 'folder';
        if (project !== undefined && closedIds.has(id) && destination.mode === 'project' && from !== to && (await this.isOrphanedByMissingFolder(project, from))) {
          // Moving there would create the project's folder again. The root stays in the storage folder, where Relocate Project
          // finds it once the storage mode is `folder` again.
          this.deps.log.warn(`Left the history of ${project.root} in ${from}: the project folder is gone, so it has no .history to move to.`);
          continue;
        }
        if (!begun) {
          // The root's history may sit at two places from its first entry on, so that is written before it moves anything.
          begun = true;
          journal = markStarted(journal, id);
          await this.recordJournal(journal);
        }
        const moved = await this.moveRoot({ from, to, hasIdentity, dropIdentity: destination.mode === 'project', ctx });
        if (moved && project !== undefined && destination.mode === 'folder') {
          await this.ensureIdentity(to, project, false);
        }
        if (moved && hasIdentity) {
          await removeEmptiedRoot(this.folderDeps, from);
        }
      }
      journal = markDone(journal, id);
      await this.recordJournal(journal);
    }
  }

  /** Whether the root at `root` holds history of a project whose folder is gone, so it has no `.history` to move to. */
  private async isOrphanedByMissingFolder(project: ProjectInfo, root: string): Promise<boolean> {
    return (await this.fs.stat(project.root)) === undefined && (await this.fs.stat(root)) !== undefined;
  }

  /** Each root of this window, in `storageRoots()` order: the projects' roots, then `_external`. */
  private rootPlan(): { id: string; project: ProjectInfo | undefined }[] {
    return [...this.projects().map((project) => ({ id: rootId(project), project })), { id: rootId(undefined), project: undefined }];
  }

  /**
   * The roots the pending move knows of that belong to projects not open now: a project closed while the move was
   * pending, whose root may already sit at another place than `previous`. Each project is rebuilt from its id, the
   * project's root path, which is all the storage layout needs.
   */
  private closedJournalRoots(): { id: string; project: ProjectInfo }[] {
    const journal = this.journal;
    if (journal === undefined) {
      return [];
    }
    const open = new Set(this.rootPlan().map(({ id }) => id));
    // A root that began to move holds history at more than one place, so it is as much the journal's to move as a done one.
    const known = [...journal.done, ...journal.started, ...Object.keys(journal.elsewhere), ...Object.keys(journal.leftover)];
    const closed = new Set(known.filter((id) => !open.has(id)));
    return [...closed].map((id) => ({ id, project: { name: this.path.basename(id), root: id } }));
  }

  /** The storage root of `project` (`_external` for undefined) under `target`. */
  private rootPath(project: ProjectInfo | undefined, target: StorageTarget): string {
    return project === undefined ? externalRoot(target, this.path) : projectStorageRoot(project, target, this.path);
  }

  /** The storage root of `project` (`_external` for undefined) where it sits now. */
  private currentRoot(project: ProjectInfo | undefined): string {
    return this.rootPath(project, this.targetOf(project));
  }

  /** Whether `project` has a root that sits in folder mode now, the kind that keeps a `project.json`. */
  private hasFolderRoot(project: ProjectInfo | undefined): project is ProjectInfo {
    return project !== undefined && this.targetOf(project).mode === 'folder';
  }

  /** Where the root of `project` (`_external` for undefined) sits now. */
  private targetOf(project: ProjectInfo | undefined): StorageTarget {
    return this.journal === undefined ? this.currentTarget : placeOf(this.journal, rootId(project));
  }

  /** The storage folders a pending move involves, for the guard and for `isHistoryPath`. Empty without one. */
  private journalFolders(): readonly string[] {
    const journal = this.journal;
    if (journal === undefined) {
      return [];
    }
    return [journal.previous.folder, journal.next.folder, ...this.otherPlaces(journal).map((place) => place.folder)];
  }

  /**
   * Each root of the move, in each place the pending move puts or finds it: under `previous`, `next`, every `elsewhere`
   * target and every `leftover` one. The innermost root decides what the guard allows, so a destination root that is a
   * link is a configured alias, as `<project>/.history` is, and not a way out of the storage folder.
   */
  private journalRoots(): readonly string[] {
    const journal = this.journal;
    if (journal === undefined) {
      return [];
    }
    const places = [journal.previous, journal.next, ...this.otherPlaces(journal)];
    const projects = [...this.rootPlan().map(({ project }) => project), ...this.closedJournalRoots().map(({ project }) => project)];
    return projects.flatMap((project) => places.map((place) => this.rootPath(project, place)));
  }

  /** The places of `journal` besides `previous` and `next`: where roots sit (`elsewhere`) and what they left behind. */
  private otherPlaces(journal: MoveJournal): readonly StorageTarget[] {
    return [...Object.values(journal.elsewhere), ...Object.values(journal.leftover).flat()];
  }

  /**
   * Hands `journal` to the port and, once it is kept, makes it the journal in memory. A port that fails throws and
   * leaves the journal in memory as the last one that reached the port: that is what a reload would find, so reads
   * answer the same before and after it. A move calls this before it changes anything the journal has to describe.
   */
  private async recordJournal(journal: MoveJournal): Promise<void> {
    await this.deps.moveJournal?.write(journal);
    this.journal = journal;
  }

  /** Forgets the journal, in memory and in the port. A port that fails is logged, not fatal: the move is over. */
  private async forgetJournal(): Promise<void> {
    this.journal = undefined;
    // A project whose move stopped part way was left alone (backed off): once the move ends it is looked at again.
    this.rootSizes.clearStuck();
    this.fullArchives.clear();
    this.clearOwed();
    try {
      await this.deps.moveJournal?.write(undefined);
    } catch (error) {
      // The same line as before: the README's Output channel table documents it.
      this.deps.log.warn(`Couldn't record the storage move: ${error instanceof Error ? error.message : String(error)}. A reload before it finishes would lose track of it.`);
    }
  }

  async orphanRoots(): Promise<readonly OrphanRoot[]> {
    if (this.currentTarget.mode !== 'folder') {
      return [];
    }
    this.beginOperation();
    const orphans: OrphanRoot[] = [];
    for (const [name, type] of await this.fs.readDirectory(this.currentTarget.folder)) {
      const orphan = type === 'directory' ? await this.orphanRootAt(this.path.join(this.currentTarget.folder, name), type) : undefined;
      if (orphan !== undefined) {
        orphans.push(orphan);
      }
    }
    return orphans;
  }

  async relocate(oldRoot: string, project: ProjectInfo): Promise<MoveReport> {
    return this.runQueued(async () => {
      this.storageMoved();
      await this.releasePassLocks();
      await this.flushWindows();
      if ((await this.orphanRootAt(oldRoot)) === undefined) {
        throw new Error(
          `Can't relocate ${oldRoot}: it is not the root of a project that is closed, directly in the storage folder ${this.currentTarget.folder} (folder mode).`,
        );
      }
      const newRoot = this.currentRoot(project);
      const left: string[] = [];
      let failure: { readonly error: unknown } | undefined;
      if (oldRoot !== newRoot) {
        await this.refuseUnwritableArchives([{ from: oldRoot, to: newRoot }]);
        this.relocating = [oldRoot];
        try {
          // The old `project.json` is not history: it is never merged, and the new root's names the project.
          let moved = false;
          try {
            moved = await this.moveRoot({ from: oldRoot, to: newRoot, hasIdentity: true, dropIdentity: false, ctx: { left } });
          } catch (error) {
            // A move that stopped (an archive another window holds locked) still moved what came before it.
            failure = { error };
          }
          if (moved || (failure !== undefined && (await this.fs.stat(newRoot)) !== undefined)) {
            await this.ensureIdentity(newRoot, project, true);
          }
          if (moved) {
            // Only once everything else moved: a root that keeps its `project.json` is still listed, for a retry.
            await removeEmptiedRoot(this.folderDeps, oldRoot);
          }
        } finally {
          this.relocating = [];
          this.storageMoved();
          // History came into the new root and left the old one: neither size from before is right any more.
          this.rootSizes.forget([oldRoot, newRoot]);
          this.deps.notify({});
        }
      } else {
        this.deps.notify({});
      }
      if (failure !== undefined) {
        throw failure.error;
      }
      return { left };
    });
  }

  /**
   * The orphan at `root`, or undefined when it isn't one. What `orphanRoots` lists and `relocate` accepts: a folder
   * mode root directly in the storage folder, listed there as a folder (not a link), not `_external`, not the storage
   * root of an open project, named like the root its `project.json` gives (`folderRootName`, an absolute path), with a
   * readable `project.json` that names a project that isn't open. Any other folder there is not ours to move. `listedAs`
   * is what the storage folder's listing says about `root`, when the caller has it.
   */
  private async orphanRootAt(root: string, listedAs?: ListedEntryType): Promise<OrphanRoot | undefined> {
    const { mode, folder } = this.currentTarget;
    const name = this.path.basename(root);
    if (mode !== 'folder' || this.path.dirname(root) !== folder || name === EXTERNAL_FOLDER) {
      return undefined;
    }
    if ((listedAs ?? (await listedAt(this.folderDeps, root))) !== 'directory') {
      return undefined;
    }
    const open = this.projects();
    if (open.some((project) => this.currentRoot(project) === root)) {
      return undefined;
    }
    const project = await readProjectFile(this.fs, this.path, root);
    if (project === undefined || !this.path.isAbsolute(project.root) || name !== folderRootName(project.root, this.path)) {
      return undefined;
    }
    return open.some((candidate) => candidate.root === project.root) ? undefined : { root, project };
  }

  /**
   * Makes sure `<root>/project.json` names `project`: writes it when missing, or always with `replace`. A folder there
   * (history of a source folder called `project.json`) is left alone with a warning, once per root, because the
   * storage folder can't tell whose it is any more.
   */
  private async ensureIdentity(root: string, project: ProjectInfo, replace: boolean): Promise<void> {
    const file = this.path.join(root, PROJECT_FILE);
    const stat = await this.fs.stat(file);
    if (stat !== undefined && stat.type !== 'file') {
      if (!this.warnedIdentities.has(root)) {
        this.warnedIdentities.add(root);
        this.deps.log.warn(
          `${file} is a folder of your project's history, so the storage folder has no project.json. Relocate Project can't find this history after the project moves.`,
        );
      }
      return;
    }
    if (stat === undefined || replace) {
      await writeProjectFile(this.fs, this.path, root, project);
    }
  }

  private isProjectRoot(candidate: string): boolean {
    return this.projects().some((project) => project.root === candidate);
  }

  /** A path in a storage root split into its source folder and name, in either place of a root whose move has begun. */
  private splitStorage(filePath: string): ReturnType<typeof splitStoragePath> {
    for (const targets of this.targetsByPlace()) {
      const split = splitStoragePath(filePath, this.projects(), targets, this.path);
      if (split !== undefined) {
        return split;
      }
    }
    return undefined;
  }

  /**
   * Every place where the root of `project` (`_external` for undefined) may hold history now, without repeats: where it
   * sits, then its extra places (see `extraPlaces`).
   */
  private placesOf(project: ProjectInfo | undefined): StorageTarget[] {
    const places = [this.targetOf(project), ...extraPlaces(this.journal, rootId(project))];
    return places.filter((place, index) => places.findIndex((other) => sameTarget(other, place)) === index);
  }

  /**
   * Every storage root of `project` (`_external` for undefined) that may hold history now, one per path of `placesOf`.
   * One root when places are the same folder, as in `project` mode with another folder.
   */
  private rootsOf(project: ProjectInfo | undefined): string[] {
    return [...new Set(this.placesOf(project).map((place) => this.rootPath(project, place)))];
  }

  /** Starts an operation: both boundary guards forget the real paths they resolved, because links may have changed since. */
  private beginOperation(): void {
    this.boundary.begin();
    this.archiveStore?.begin();
  }

  /** Runs `task` after the queued ones, with a fresh set of resolved real paths for the boundary guard. */
  private runQueued<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.run(() => {
      this.beginOperation();
      return task();
    });
  }

  /**
   * The roots the boundary guard holds paths to: the storage roots in use, each where it sits now, the `.history` folder
   * of every open project in either mode, and the storage folder, which holds the roots of closed projects that a
   * relocate touches. A pending move adds the folders it moves between and each root's place in them, so the destination
   * of a move is allowed, a root that is a link included. The root a relocate is moving is one too while it runs: its
   * archives sit directly in it, which is where the archive guard looks.
   */
  private authorizedRoots(): readonly string[] {
    const historyFolders = this.projects().map((project) => this.path.join(project.root, PROJECT_HISTORY_FOLDER));
    return [...new Set([...this.storageRoots(), ...historyFolders, this.currentTarget.folder, ...this.journalFolders(), ...this.journalRoots(), ...this.relocating])];
  }

  /**
   * Whether `version` is, by its paths alone, a version of its own source file in a storage root: its name parses, and
   * its folder and name lead back to `version.sourcePath`, as `versionAt` finds them.
   */
  private isOwnVersion(version: Version): boolean {
    return this.readsAsSource(version, 'either');
  }

  /**
   * Whether the path of `version` leads back to `version.sourcePath` under the reading `form` names: through an archive
   * file (`archive`), as plain folders (`plain`; a folder named like an archive is one), or either, when the disk isn't
   * known. The folder of a row may be spelled as the volume folds it, as `listFiles` gives it: the entry says `Src`, the
   * source file says `src`.
   */
  private readsAsSource(version: Version, form: 'archive' | 'plain' | 'either'): boolean {
    const split = this.splitStorage(version.versionPath);
    const parsed = split === undefined ? undefined : parseVersionFileName(split.fileName);
    if (split === undefined || parsed === undefined) {
      return false;
    }
    const plainDir = split.plainSourceDir ?? split.sourceDir;
    const dirs = form === 'archive' ? [split.sourceDir] : form === 'plain' ? [plainDir] : [split.sourceDir, plainDir];
    return dirs.some((dir) => {
      const sourcePath = this.path.join(dir, parsed.name + parsed.ext);
      // Without case on Windows, as a window's key and `isInside` compare: a path may be spelled `c:` or `C:` by its source.
      return sameSourcePath(sourcePath, version.sourcePath, this.path) || this.archiveStore?.sameSource(split.storageRoot, sourcePath, version.sourcePath) === true;
    });
  }

  // Saving

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Whether `sourcePath` gets history under the settings now. The store uses it to count a request answered `eligibilityChanged` under the setting that blocks the file. */
  currentEligibility(sourcePath: string): HistoryEligibility {
    return this.eligibilityOf(sourcePath, this.deps.settings());
  }

  /** Whether `sourcePath` gets history under `settings` now, by the same inputs the hooks' `historyBlock` uses. */
  private eligibilityOf(sourcePath: string, settings: StoreSettings): HistoryEligibility {
    return eligibilityOfVerdict(
      historyVerdict({
        path: sourcePath,
        enabled: settings.enabled,
        exclude: settings.exclude,
        excludeDotFiles: settings.excludeDotFiles,
        includeDotFiles: settings.includeDotFiles,
        projectRoot: this.projectFor(sourcePath)?.root,
        isHistoryPath: this.isHistoryPath(sourcePath),
        pathApi: this.path,
      }),
    );
  }

  // The version window. Every method here runs inside the write queue.

  private clearTimer(handle: unknown): void {
    if (this.deps.clearTimer !== undefined) {
      this.deps.clearTimer(handle);
    } else {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    }
  }

  /** Starts the timer that ends `sourcePath`'s window with `serial` at `end`. */
  private startTimer(sourcePath: string, end: number, serial: number): unknown {
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, end - this.now()));
    const fire = (): void => {
      this.runQueued(() => this.endWindow(sourcePath, serial, true)).catch((error: unknown) => {
        this.deps.log.error(`Couldn't end the version window of ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    return this.deps.setTimer === undefined ? setTimeout(fire, delay) : this.deps.setTimer(delay, fire);
  }

  /**
   * Opens a window for `sourcePath` ending at `end`, with nothing held, in place of the one it had. `lastWritten` is the
   * raw request time of the version that opens it. None after `dispose`.
   */
  private openWindow(sourcePath: string, end: number, lastWritten: number | undefined): void {
    if (this.disposed) {
      return;
    }
    this.closeWindow(sourcePath);
    const serial = (this.windowSerial += 1);
    const state: OpenWindow<HeldRequest> = { open: true, end, ...(lastWritten === undefined ? {} : { lastWritten }) };
    this.windows.set(this.keyOf(sourcePath), { sourcePath, state, timer: this.startTimer(sourcePath, end, serial), serial });
  }

  /** The key `sourcePath`'s window, timer and held request are kept under: one for every spelling of the same file. */
  private keyOf(sourcePath: string): string {
    return windowKey(sourcePath, this.path);
  }

  /** Makes `sourcePath` idle: its timer is stopped and its held request, if any, is dropped. */
  private closeWindow(sourcePath: string): void {
    const key = this.keyOf(sourcePath);
    const window = this.windows.get(key);
    if (window !== undefined) {
      this.clearTimer(window.timer);
      this.windows.delete(key);
    }
  }

  /**
   * Handles a request in front of the write path. An idle file writes at once. In an open window a plain request is held
   * (the last one wins) and the answer is `deferred`; anything else writes the held request first, and a request that
   * comes at or after the end first runs the end it is late for.
   */
  private async saveInWindow(sourcePath: string, request: SaveRequest): Promise<SaveOutcome> {
    const plain = isPlainRequest(request);
    for (;;) {
      const window = this.windows.get(this.keyOf(sourcePath));
      if (window === undefined) {
        return this.writeNow(sourcePath, request, plain, undefined);
      }
      if (this.disposed) {
        // Nothing is held any more, as with a window of 0 seconds: the held request of the file goes first.
        return this.writeNow(sourcePath, request, plain, window.state.held);
      }
      const settings = this.deps.settings();
      const now = this.now();
      const held: HeldRequest = { request: { ...request, time: request.time ?? now }, eligibility: this.eligibilityOf(sourcePath, settings), sourcePath };
      const step = onArrival(window.state, held, plain, now, settings.mergeWindow, held.request.time);
      if (step.action === 'endFirst') {
        await this.endWindow(sourcePath, window.serial, false);
      } else if (step.action === 'write') {
        return this.writeNow(sourcePath, request, plain, step.flush);
      } else {
        // A request that could not be written anyway is answered now, as it would be outside a window.
        const rejected = this.rejection(sourcePath, request, settings);
        if (rejected !== undefined) {
          return { saved: false, reason: rejected };
        }
        this.windows.set(this.keyOf(sourcePath), { ...window, state: step.state });
        return { saved: false, reason: 'deferred' };
      }
    }
  }

  /** Writes `flush` (the held request) and then `request`, leaving the file idle or in the window the request opens. */
  private async writeNow(sourcePath: string, request: SaveRequest, plain: boolean, flush: HeldRequest | undefined): Promise<SaveOutcome> {
    await this.writeHeldAndClose(sourcePath, flush);
    // The raw time, kept for the window: the version's own time is floored to the second.
    const madeAt = request.time ?? this.now();
    const outcome = await this.measuredSave(sourcePath, { ...request, time: madeAt });
    // Window ends are anchored to the whole second of the version's name, and a version whose window is over by now (a
    // disk capture that arrives late) opens none: the time it stands for has passed.
    const next = afterWrite(plain, outcome.saved ? outcome.version.time : undefined, this.now(), this.deps.settings().mergeWindow);
    if (next.open) {
      this.openWindow(sourcePath, next.end, madeAt);
    }
    return outcome;
  }

  /**
   * Writes a held request through the normal save, under its own time and with the eligibility it had when it was held,
   * so a change of `enabled`, `exclude` or the dot rule (`excludeDotFiles`, `includeDotFiles`) since keeps it out. Never
   * throws: the failure is logged, as it was nobody's call that asked for this write. Returns whether a version was
   * written.
   */
  private async writeHeld(held: HeldRequest): Promise<boolean> {
    // The spelling of the request that is held, not the one that opened the window.
    const { sourcePath } = held;
    try {
      const outcome = await this.measuredSave(sourcePath, { ...held.request, eligibility: held.eligibility }, true);
      if (!outcome.saved && outcome.reason === 'eligibilityChanged') {
        this.deps.log.debug(`Dropped the held version of ${sourcePath}: its eligibility for history changed while it was held.`);
      }
      return outcome.saved;
    } catch (error) {
      this.deps.log.error(`Couldn't write the held version of ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * The end of the window with `serial` on `sourcePath`: writes the held request, if any, and opens the next window from
   * this end when it was written. `byTimer` is a timer's call, which a window that was replaced or closed since must not
   * act on, and which is ignored when it comes early (a timer can fire a millisecond short, or a window can be longer
   * than a timer holds).
   */
  private async endWindow(sourcePath: string, serial: number, byTimer: boolean): Promise<void> {
    const window = this.windows.get(this.keyOf(sourcePath));
    if (window === undefined || window.serial !== serial) {
      return;
    }
    // After `dispose` no timer starts, and the held request is written whenever this runs.
    if (byTimer && !this.disposed && this.now() < window.state.end) {
      this.windows.set(this.keyOf(sourcePath), { ...window, timer: this.startTimer(sourcePath, window.state.end, serial) });
      return;
    }
    const wrote = await this.writeHeldAndClose(sourcePath, window.state.held);
    const next = afterEnd(window.state, wrote, this.deps.settings().mergeWindow);
    if (next.open) {
      this.openWindow(sourcePath, next.end, window.state.held?.request.time);
    }
  }

  /**
   * Writes the held request of every file with a window whose path `include` accepts (all by default), in the order the
   * windows opened, and leaves those files idle. The windows of other files stay as they are.
   */
  private async flushWindows(include: (sourcePath: string) => boolean = () => true): Promise<void> {
    for (const window of [...this.windows.values()]) {
      if (include(window.sourcePath)) {
        await this.writeHeldAndClose(window.sourcePath, window.state.held);
      }
    }
  }

  /**
   * Writes `held`, if there is one, and then makes `sourcePath` idle. In that order, so the window still stands during
   * the write and `isHolding` stays true until the version is on disk. Returns whether a version was written.
   */
  private async writeHeldAndClose(sourcePath: string, held: HeldRequest | undefined): Promise<boolean> {
    const wrote = held === undefined ? false : await this.writeHeld(held);
    this.closeWindow(sourcePath);
    return wrote;
  }

  /**
   * The reason `request` can't be saved whatever the file holds, from what is known without reading it. What the caller
   * was told when it asked the user is checked again here, inside the queue, because the save waited behind other
   * writes. A project's root is a folder, so it reports `missing` like any folder: it has no versions, and `locate`
   * would put them into the project itself or straight into the storage folder. A storage move that ran first took the
   * folder away: keep nothing (`moved`). A change of `enabled`, `exclude` or the dot rule (`excludeDotFiles`,
   * `includeDotFiles`) gave the file another eligibility: keep nothing (`eligibilityChanged`). In both cases the caller
   * asks again about the new state. They run before the source is read, so they win over `missing` and `tooLarge` and
   * cost no read, and `moved` wins over `eligibilityChanged`. `enabled`, `exclude` and the dot-rule settings are live
   * settings: this check is the last point before the save starts reading the source, and a setting changed after it
   * applies to the next save.
   */
  private rejection(sourcePath: string, request: SaveRequest, settings: StoreSettings): SkipReason | undefined {
    if (this.isHistoryPath(sourcePath)) {
      return 'insideStorage';
    }
    if (this.isProjectRoot(sourcePath)) {
      return 'missing';
    }
    if (request.versionDir !== undefined && this.locate(sourcePath).versionDir !== request.versionDir) {
      return 'moved';
    }
    if (request.eligibility !== undefined && request.eligibility !== this.eligibilityOf(sourcePath, settings)) {
      return 'eligibilityChanged';
    }
    return undefined;
  }

  /**
   * Writes a version. With `isHeld` (a request that waited for its window's end) a version of the same second that is
   * not plain, such as a checkpoint, an original, a note or an agent's version, is never replaced: nothing is written and
   * the debug log names that version. A request that was made at once keeps the same second rule it always had.
   * `observer`, given only by the measuring, hears what the outcome alone doesn't say: the bytes persisted, and a held
   * write that kept a marked version. It never changes what is read, written or returned.
   */
  private async save(sourcePath: string, request: SaveRequest, isHeld = false, observer?: SaveObserver): Promise<SaveOutcome> {
    const settings = this.deps.settings();
    const rejected = this.rejection(sourcePath, request, settings);
    if (rejected !== undefined) {
      return { saved: false, reason: rejected };
    }
    // `loc` holds until the write, because only a queued move changes it.
    const loc = this.locate(sourcePath);
    const content = await this.contentToSave(sourcePath, request, settings.maxFileSizeMB);
    if (typeof content === 'string') {
      return { saved: false, reason: content };
    }
    // The length of what is persisted, known here without a look at the disk once the version is written.
    observer?.persisted(content.byteLength);

    const time = Math.floor((request.time ?? this.now()) / 1000) * 1000;
    const timestamp = formatTimestamp(time);
    const versionName = versionFileName(loc, timestamp);
    const versionPath = this.path.join(loc.versionDir, versionName);
    // Names and times are all that retention and the same-second check need, so a file with a thousand sidecars is not
    // read a thousand times per save. A sidecar is read only for the version this save may replace.
    const listing = await this.versionNamesOf(loc);
    const existing = listing.versions;
    const newest = existing[0];
    const force = request.force === true;
    // A change seen on disk is skipped when it equals the newest version whatever `skipUnchanged` says: the file did
    // not change, and the capture has no other way to tell.
    if ((settings.skipUnchanged || request.kind === 'disk') && !force && newest !== undefined && (await this.sameAsVersion(listing, newest, content))) {
      // Nothing is written, but the next save still enforces the limits: the file's count retention keeps the newest, and a
      // size check is set off by what retention freed, so a store from before the limits comes under them.
      const { removed, freed } = await this.retainAfterSave(loc, settings, newest.versionPath);
      this.noteSaved(loc, newest.versionPath, -freed, newest.timestamp);
      if (removed > 0) {
        this.deps.notify({ sourcePaths: [sourcePath] });
      }
      return { saved: false, reason: 'unchanged' };
    }

    const note = request.note?.trim();
    const meta: VersionMeta = {
      kind: request.kind,
      ...(note === undefined || note === '' ? {} : { note }),
      ...(request.source === undefined ? {} : { source: request.source }),
    };
    // The versions of this second: a plain file at `versionPath`, and an archived entry of this very name in any part of
    // the month. An entry in another spelling of the folder is its own version, as a plain file in it would be.
    const entryName = joinEntry(entryFolderOf(loc.storageRoot, loc.versionDir, this.path), versionName);
    const sameSecond = await Promise.all(
      existing
        .filter((version) => version.timestamp === timestamp && (listing.archived.get(version.versionPath)?.entryName === entryName || version.versionPath === versionPath))
        .map((version) => this.withSidecar(listing, version)),
    );
    const notPlain = sameSecond.find((version) => !isPlainRequest(version));
    if (isHeld && notPlain !== undefined) {
      return this.skippedHeld(sourcePath, notPlain.versionPath, observer);
    }

    // A held save looks again under the archive's lock: another window may have committed a checkpoint of this second since
    // the listing above, and a refusal there is no reason for a plain file.
    const saved = await this.saveToArchive(settings, { sourcePath, storageRoot: loc.storageRoot, entryName, timestamp, time, content, refuseProtected: isHeld }, meta);
    if (saved.outcome === 'refused') {
      return this.skippedHeld(sourcePath, saved.versionPath, observer);
    }
    const archivePath = saved.outcome === 'archived' ? saved.archivePath : undefined;
    let writtenPath = versionPath;
    // What the root really grew by: the archive says what it gained; a plain write less the plain version of this second it
    // overwrites (its file and its sidecar), which is looked at before the write.
    let grew = saved.outcome === 'archived' ? saved.addedLiveBytes : writtenFootprint(content, meta, undefined);
    if (archivePath === undefined) {
      if (settings.storageMaxSizeMB > 0 && sameSecond.some((version) => version.versionPath === versionPath)) {
        grew -= (await plainVersionBytes(this.fs, [versionPath]))[0] ?? 0;
      }
      await this.writeVersionFiles(loc.versionDir, versionName, content, meta);
    } else {
      writtenPath = versionPathOfEntry(archivePath, entryName, this.path);
      // A plain version of this second (kept plain by an earlier fallback) is replaced too.
      if (sameSecond.some((version) => version.versionPath === versionPath)) {
        await this.deleteWithSidecar(versionPath);
      }
    }
    if (this.hasFolderRoot(loc.project)) {
      await this.ensureIdentity(loc.storageRoot, loc.project, false);
    }

    // What a write replaced: the archived version when the new one is archived (the archive replaces it), else only the
    // plain file, which a plain write overwrites.
    const replacedPool = archivePath === undefined ? sameSecond.filter((version) => version.versionPath === versionPath) : sameSecond;
    const replaced = replacedPool.find((version) => listing.archived.has(version.versionPath)) ?? replacedPool[0];
    const written = buildVersion(sourcePath, writtenPath, { name: loc.name, ext: loc.ext, timestamp, time }, meta);
    const version = archivePath === undefined ? written : { ...written, size: content.byteLength };
    const { removed, freed } = await this.retainAfterSave(loc, settings, writtenPath);
    // The size check, if one is due, runs after this save returns and never holds it up. What it is told is what the
    // root really grew by: the version written less the ones retention removed with it.
    this.noteSaved(loc, writtenPath, grew - freed, timestamp);
    this.deps.notify({ sourcePaths: [sourcePath] });
    return { saved: true, version, ...(replaced === undefined ? {} : { replaced }), purged: removed };
  }

  /**
   * The count and age retention of the file at `loc` after a save, which keeps `keepPath` (the version just written, or for an
   * unchanged save the newest). Retention counts the list the user sees. Returns how many versions really went (an archive
   * that can't be reached keeps its versions, and the save is done all the same) and the bytes that freed from the root.
   * What retention frees is looked at before it deletes, and only while a size limit is on and the root has a known size to
   * take it off (the first measure of a root counts what is left). When retention kept some of what it meant to drop, it
   * isn't known which, so none are taken off: the estimate errs over, never under.
   */
  private async retainAfterSave(loc: FileLocation, settings: StoreSettings, keepPath: string): Promise<{ readonly removed: number; readonly freed: number }> {
    const after = await this.versionNamesOf(loc);
    const counted = await this.shownVersions(after.plain, [...after.archived.values()]);
    // The version kept stays even when it is a plain copy folded into an archived row that goes (`keepPath`).
    const dropped = selectPurge(counted, this.now(), settings, keepPath);
    const freeable = dropped.length > 0 && settings.storageMaxSizeMB > 0 && this.rootSizes.knows(loc.storageRoot) ? await this.retentionBytes(dropped, after.archived) : 0;
    const { removed } = await this.removeVersions(dropped, false, 'drop', { keepPath });
    return { removed, freed: removed === dropped.length ? freeable : 0 };
  }

  /**
   * The bytes removing `dropped` frees from the root: an archived version's entry and its sidecar entry as they sit in the
   * zip, a plain version's file and sidecar. 0 when they can't be found out: the size check is only an estimate, and a save
   * never fails over it.
   */
  private async retentionBytes(dropped: readonly Version[], archived: ReadonlyMap<string, ArchivedVersion>): Promise<number> {
    try {
      const inZips = dropped.flatMap((version) => archived.get(version.versionPath) ?? []);
      const zipped = this.archiveStore === undefined || inZips.length === 0 ? new Map<string, number>() : await this.archiveStore.localFootprints(inZips);
      const plain = await plainVersionBytes(
        this.fs,
        dropped.filter((version) => !archived.has(version.versionPath)).map((version) => version.versionPath),
      );
      return [...zipped.values(), ...plain].reduce((sum, bytes) => sum + bytes, 0);
    } catch (error) {
      this.deps.log.debug(`Couldn't tell what retention frees: ${errorText(error)}`);
      return 0;
    }
  }

  /**
   * The answer to a held save that found a version of its second that is not plain: nothing is written, and the debug log
   * names that version. The reason is only read as "nothing written" by `writeHeld`, the one caller that asks for this.
   * The bytes may well differ, so the metrics recorder hears `keptMarked` through `observer`, not `unchanged`.
   */
  private skippedHeld(sourcePath: string, versionPath: string, observer: SaveObserver | undefined): SaveOutcome {
    this.deps.log.debug(`Skipped the held version of ${sourcePath}: ${versionPath} is not a plain version and the held one would have replaced it.`);
    observer?.keptMarked();
    return { saved: false, reason: 'unchanged' };
  }

  /**
   * Puts a version into its month's archive when archives are on and the root may be written as an archive. Says where it
   * went, that it is to be written as a plain file, or that a held save was refused for a version that is not plain.
   */
  private async saveToArchive(settings: StoreSettings, request: Omit<ArchiveSaveRequest, 'sidecar'>, meta: VersionMeta): Promise<ArchiveSaveResult> {
    if (this.archiveStore === undefined || settings.storageArchive !== 'monthly') {
      return { outcome: 'plain' };
    }
    return this.archiveStore.save({ ...request, sidecar: needsSidecar(meta.kind, meta.note, meta.source) ? serializeSidecar(meta) : undefined });
  }

  /**
   * The bytes to save: `request.content`, else the source file's. The size limit is checked against the stat before
   * reading, so a file that is too large is never read, and one that grows past it after the stat is read no further than
   * one byte past the limit.
   */
  private async contentToSave(sourcePath: string, request: SaveRequest, maxFileSizeMB: number): Promise<Uint8Array | 'missing' | 'tooLarge'> {
    const tooLarge = (size: number): boolean => exceedsSizeLimit(size, maxFileSizeMB);
    let content = request.content;
    if (content === undefined) {
      const stat = await this.fs.stat(sourcePath);
      if (stat === undefined || stat.type !== 'file') {
        return 'missing';
      }
      if (tooLarge(stat.size)) {
        return 'tooLarge';
      }
      const limit = sizeLimitBytes(maxFileSizeMB);
      content = limit === undefined ? await this.fs.readFile(sourcePath) : await this.fs.readFileUpTo(sourcePath, limit + 1);
    }
    return tooLarge(content.byteLength) ? 'tooLarge' : content;
  }

  /**
   * Writes a version and its sidecar. The sidecar comes first, so the version never shows up without it. A failed
   * write leaves no label behind (see `restoreSidecar`). A version that needs no sidecar clears any sidecar at its
   * name once it is in place.
   */
  private async writeVersionFiles(dir: string, versionName: string, content: Uint8Array, meta: VersionMeta): Promise<void> {
    const versionPath = this.path.join(dir, versionName);
    const sidecarPath = versionPath + META_SUFFIX;
    // The adapter's rename deletes what is at the version's name first, folders with all they hold. A folder is no
    // version of ours to replace.
    if ((await this.fs.stat(versionPath))?.type === 'directory') {
      throw new Error(`Can't save ${versionPath}: a folder is at that path.`);
    }
    if (!needsSidecar(meta.kind, meta.note, meta.source)) {
      try {
        await this.writeThenRename(dir, versionName, content);
      } catch (error) {
        // Best effort: the write's error is the one to report.
        await this.dropOrphanSidecar(versionPath).catch(() => undefined);
        throw error;
      }
      // A sidecar at this name (a replaced same-second version's, or one a failed save left) would label this version.
      await deleteIfFile(this.folderDeps, sidecarPath);
      return;
    }
    // A sidecar over the limit is no label (it reads as `save`), so none is put back for it, and it is read no further.
    const previousSidecar =
      (await this.fs.stat(sidecarPath)) === undefined
        ? undefined
        : await this.fs
            .readFileUpTo(sidecarPath, MAX_SIDECAR_BYTES + 1)
            .then((bytes) => (bytes.byteLength > MAX_SIDECAR_BYTES ? undefined : bytes))
            .catch(() => undefined);
    try {
      await this.fs.writeFile(sidecarPath, new TextEncoder().encode(serializeSidecar(meta)));
      await this.writeThenRename(dir, versionName, content);
    } catch (error) {
      // Best effort again.
      await this.restoreSidecar(versionPath, previousSidecar).catch(() => undefined);
      throw error;
    }
  }

  /**
   * After a failed write, puts `previous` back as the sidecar when the version it labelled is still there, and deletes
   * the sidecar otherwise. The adapter's rename deletes an existing version before it moves the new one in, so a failed
   * rename can leave the old version gone, and its sidecar would label nothing.
   */
  private async restoreSidecar(versionPath: string, previous: Uint8Array | undefined): Promise<void> {
    const sidecarPath = versionPath + META_SUFFIX;
    const versionKept = (await this.fs.stat(versionPath).catch(() => undefined)) !== undefined;
    if (previous !== undefined && versionKept) {
      await this.fs.writeFile(sidecarPath, previous);
    } else {
      await deleteIfFile(this.folderDeps, sidecarPath);
    }
  }

  /** Deletes the sidecar of a version file that no longer exists. */
  private async dropOrphanSidecar(versionPath: string): Promise<void> {
    if ((await this.fs.stat(versionPath)) === undefined) {
      await deleteIfFile(this.folderDeps, versionPath + META_SUFFIX);
    }
  }

  /** Writes a temp file next to the final one and renames it, so a reader never sees half a version. */
  private async writeThenRename(dir: string, versionName: string, content: Uint8Array): Promise<void> {
    const versionPath = this.path.join(dir, versionName);
    const tempPath = this.path.join(dir, tempFileName(versionName, randomBytes(4).toString('hex')));
    try {
      await this.fs.writeFile(tempPath, content);
      await this.renameOntoVersion(tempPath, versionPath);
    } catch (error) {
      await this.fs.deleteFile(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Renames the temp file to the version's name without letting the adapter delete what is there: its overwrite would
   * take a folder that appeared since the check in `writeVersionFiles`, with everything in it. A file at the name is the
   * version of the same second, which this save replaces: `deleteFile` removes only a file and rejects a folder, so a
   * folder that arrives between the two steps stays and the save fails.
   */
  private async renameOntoVersion(tempPath: string, versionPath: string): Promise<void> {
    try {
      await this.fs.rename(tempPath, versionPath, false);
    } catch (error) {
      // Only a refusal because something is there says a version of the same second is. Any other failure leaves that
      // version alone, as the save that failed before this one did.
      if (!isExistsError(error) || (await this.fs.stat(versionPath))?.type !== 'file') {
        throw error;
      }
      await this.fs.deleteFile(versionPath);
      await this.fs.rename(tempPath, versionPath, false);
    }
  }

  /**
   * Whether `content` equals the bytes of `version`. Sizes first, so a different size reads nothing; an archived version
   * is compared by the size and CRC-32 its archive's directory holds before its bytes are read.
   */
  private async sameAsVersion(listing: NameListing, version: Version, content: Uint8Array): Promise<boolean> {
    const archived = listing.archived.get(version.versionPath);
    if (archived !== undefined) {
      return this.archiveStore !== undefined && this.archiveStore.sameBytes(archived, content);
    }
    return fileHolds(this.fs, version.versionPath, content);
  }

  // Listing and deleting. These never queue, so queued methods can call them.

  /**
   * The versions of the file at `loc`, newest first. For a root that holds history at more than one place (see
   * `extraPlaces`), the versions at every place, merged: the same plain name in two places is listed twice, because both
   * are real versions. An archived entry that an earlier place holds as well (same name, size, CRC-32 and labels) is listed
   * once, as the earlier place's: a move that stopped after it published an archive and before it removed the source leaves
   * it at both.
   */
  private async versionsOf(loc: FileLocation): Promise<Version[]> {
    const locations = this.placesOfFile(loc);
    if (locations.length === 1) {
      return this.versionsAt(loc);
    }
    const found: Version[] = [];
    const seen = new Set<string>();
    for (const place of locations) {
      const archived = this.archiveStore === undefined ? [] : await this.archiveStore.versionsOf(place, true);
      const twins = new Set(archived.filter((entry) => seen.has(archivedKey(entry))).map((entry) => entry.version.versionPath));
      archived.forEach((entry) => seen.add(archivedKey(entry)));
      const shown = await this.shownVersions(await this.plainVersionsAt(place), archived);
      pushAll(
        found,
        shown.filter((version) => !twins.has(version.versionPath)),
      );
    }
    return newestFirst(found);
  }

  /** The locations of the file at `loc` in every place its root holds history now: `loc` first, each folder once. */
  private placesOfFile(loc: FileLocation): FileLocation[] {
    const dirs = new Set([loc.versionDir]);
    const locations = [loc];
    for (const targets of this.targetsByPlace().slice(1)) {
      const other = locate(loc.sourcePath, this.projects(), targets, this.path);
      if (!dirs.has(other.versionDir)) {
        dirs.add(other.versionDir);
        locations.push(other);
      }
    }
    return locations;
  }

  /**
   * The archived entries at the other places of a started move that are the same version as one of `versions` (archived
   * ones, by their paths): what deleting a version must remove too, or the twin shows again as the version's own row.
   */
  private async twinsAtOtherPlaces(store: ArchiveStore, versions: readonly Version[]): Promise<ArchivedVersion[]> {
    const twins: ArchivedVersion[] = [];
    for (const sourcePath of new Set(versions.map((version) => version.sourcePath))) {
      const all: ArchivedVersion[] = [];
      for (const place of this.placesOfFile(this.locate(sourcePath))) {
        pushAll(all, await store.versionsOf(place, true));
      }
      for (const version of versions.filter((candidate) => candidate.sourcePath === sourcePath)) {
        const shown = all.find((found) => found.version.versionPath === version.versionPath);
        if (shown !== undefined) {
          pushAll(
            twins,
            all.filter((found) => found.version.versionPath !== version.versionPath && archivedKey(found) === archivedKey(shown)),
          );
        }
      }
    }
    return twins;
  }

  /** The versions of the file at `loc`, plain and archived, newest first. */
  private async versionsAt(loc: FileLocation): Promise<Version[]> {
    const plain = await this.plainVersionsAt(loc);
    const archived = this.archiveStore === undefined ? [] : await this.archiveStore.versionsOf(loc, true);
    return this.shownVersions(plain, archived);
  }

  /**
   * The list the user sees for one file, newest first: its plain and archived versions, where a plain copy of an archived
   * version's bytes stands for the archived one.
   */
  private async shownVersions(plain: readonly Version[], archived: readonly ArchivedVersion[]): Promise<Version[]> {
    return this.archiveStore === undefined ? newestFirst(plain) : this.archiveStore.mergeWithPlain(plain, archived);
  }

  /** The plain versions of the file at `loc` in its own folder, newest first. */
  private async plainVersionsAt(loc: FileLocation): Promise<Version[]> {
    const entries = await this.fs.readDirectory(loc.versionDir);
    const versions = await versionsInEntries(this.folderDeps, loc.versionDir, entries, (parsed) => sourceOfParsed(loc, parsed));
    return newestFirst(versions);
  }

  /**
   * The versions of the file at `loc`, newest first, from the file names alone: no sidecar is read, so every version
   * has kind `save` and no note. Enough for retention and the same-second check, which read only names and times.
   * `sidecars` holds the sidecar names in the folder, for `withSidecar`. Archived versions are listed from the
   * directories of the archives, and a plain version and an archived one of the same name are two entries.
   */
  private async versionNamesOf(loc: FileLocation): Promise<NameListing> {
    const entries = await this.fs.readDirectory(loc.versionDir);
    const plain = await versionsInEntries(this.folderDeps, loc.versionDir, entries, (parsed) => sourceOfParsed(loc, parsed), false);
    const archived = this.archiveStore === undefined ? [] : await this.archiveStore.versionsOf(loc, false);
    return {
      versions: newestFirst([...plain, ...archived.map((found) => found.version)]),
      plain,
      sidecars: new Set(entries.map(([name]) => name).filter((name) => name.endsWith(META_SUFFIX))),
      archived: new Map(archived.map((found) => [found.version.versionPath, found])),
    };
  }

  /** `version` from a name-only listing, with the kind and note of its sidecar when it has one. One sidecar read. */
  private async withSidecar(listing: NameListing, version: Version): Promise<Version> {
    const archived = listing.archived.get(version.versionPath);
    if (archived !== undefined) {
      return this.archiveStore === undefined ? version : this.archiveStore.withMeta(archived);
    }
    const sidecarName = this.path.basename(version.versionPath) + META_SUFFIX;
    return listing.sidecars.has(sidecarName) ? withMeta(version, await readMeta(this.folderDeps, version.versionPath + META_SUFFIX)) : version;
  }

  /**
   * The archive that holds `version`, when its path runs through an archive file (a folder called like one holds plain
   * versions, and so does a path that doesn't run through an archive name: undefined). `gone` when the path runs through
   * an archive name and nothing is there: the archive was deleted since the version was listed, and so was the version.
   */
  private async archiveOf(version: Version, listed: Map<string, Promise<ListedEntryType | undefined>>): Promise<{ archivePath: string; entryName: string } | 'gone' | undefined> {
    const archive = this.splitStorage(version.versionPath)?.archive;
    if (archive === undefined) {
      return undefined;
    }
    let type = listed.get(archive.archivePath);
    if (type === undefined) {
      type = listedAt(this.folderDeps, archive.archivePath);
      listed.set(archive.archivePath, type);
    }
    const found = await type;
    return found === 'file' ? archive : found === undefined ? 'gone' : undefined;
  }

  /**
   * Starts a compaction of an archive that a drop left past the thresholds, behind what the write queue holds now, and
   * doesn't wait for it: the operation that dropped is done when its own writes are. None starts after `dispose`. A
   * failure is logged.
   */
  private queueCompaction(store: ArchiveStore, archivePath: string): void {
    if (this.disposed) {
      return;
    }
    this.queue
      .run(async () => {
        if (!this.disposed) {
          this.beginOperation();
          await store.compact(archivePath);
        }
      })
      .catch((error: unknown) => {
        this.deps.log.warn(`Couldn't compact ${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  /**
   * Deletes versions and their sidecars, then (with `pruneFolders`) the folders that became empty. Archived versions are
   * removed from their archives by `mode`; a plain copy of the bytes of an archived version that goes is removed with it.
   * Once the store is disposed a `drop` leaves archived versions alone: retention can wait for the next window. A version
   * whose path doesn't lead back to its source file as the disk reads it (through an archive file, or as folders when a
   * folder has an archive's name) is skipped, and counted with `skippedBefore` in one warning. `keepPath`, one path or a set,
   * names plain files that stay even when one is the copy of an archived version that goes. Returns how many versions really went (not
   * their sidecars, and not what an archive that can't be written or reached kept).
   */
  private async removeVersions(
    versions: readonly Version[],
    pruneFolders = true,
    mode: RemoveMode = 'erase',
    options: RemoveOptions = {},
  ): Promise<RemovalReport> {
    const progress: RemovalProgress = { removed: 0, gone: 0, freedBytes: 0, sourcePaths: new Set(), changed: [], dirs: new Set(), heldBackArchives: [], fullArchives: [] };
    const reportOf = (): RemovalReport => ({
      removed: progress.removed,
      heldBack: progress.heldBackArchives.length > 0,
      heldBackArchives: progress.heldBackArchives,
      fullArchives: progress.fullArchives,
      gone: progress.gone,
      freedBytes: progress.freedBytes,
      sourcePaths: [...progress.sourcePaths],
      changed: progress.changed,
    });
    try {
      await this.removeInto(progress, versions, mode, options);
    } catch (error) {
      if (options.reportPartial !== true) {
        throw error;
      }
      // What went before the failure stays counted: the folders it emptied are pruned as far as they can be, quietly.
      if (pruneFolders) {
        await this.pruneEmptyFolders(progress.dirs).catch(() => undefined);
      }
      throw new PartialRemoval(reportOf(), error);
    }
    if (pruneFolders) {
      await this.pruneEmptyFolders(progress.dirs);
    }
    return reportOf();
  }

  /**
   * `removeVersions` in `drop` mode for a Purge or a size trim: a failure part way doesn't throw, it comes back with what
   * went before it, so the caller counts that and goes on or stops as it sees fit.
   */
  private async dropReportingFailure(versions: readonly Version[], options: Omit<RemoveOptions, 'reportPartial'>): Promise<DropOutcome> {
    try {
      return { report: await this.removeVersions(versions, true, 'drop', { ...options, reportPartial: true }) };
    } catch (error) {
      if (!(error instanceof PartialRemoval)) {
        throw error;
      }
      return { report: error.report, failure: { error: error.failure } };
    }
  }

  /** Removes the folders of `dirs` that became empty, up to their storage root. */
  private async pruneEmptyFolders(dirs: ReadonlySet<string>): Promise<void> {
    for (const dir of dirs) {
      const root = this.splitStorage(dir)?.storageRoot;
      if (root !== undefined) {
        await removeEmptyFolders(this.folderDeps, dir, root);
      }
    }
  }

  /** The work of `removeVersions`: records in `progress` what it did as it goes, and throws on a failure. */
  private async removeInto(
    progress: RemovalProgress,
    versions: readonly Version[],
    mode: RemoveMode,
    { keepPath, skippedBefore = 0, identities, foldedRows: givenRows }: RemoveOptions,
  ): Promise<void> {
    const { dirs, heldBackArchives, fullArchives } = progress;
    // With a listing's fold, the twin of a row is looked for only where the listing found a copy: a look is a stat behind the
    // boundary guard, and a copy that appeared after the listing is no twin to it, so it stays. Without one (a delete, a
    // retention), every row's twin path is looked at.
    const foldedRows = givenRows ?? identities?.foldedRows;
    /** The entries to remove only while they still have the size and CRC-32 they were listed with, by archive and entry name. */
    const listedEntries = new Map<string, Map<string, { size: number; crc32: number }>>();
    const store = this.archiveStore;
    const archived = new Map<string, Set<string>>();
    /** The version behind each entry to remove, by archive and entry name: the source of one that really went. */
    const versionOfEntry = new Map<string, Map<string, Version>>();
    /** The archived versions that go, for the entries of the same version at the other places of a started move. */
    const archivedGoing: Version[] = [];
    /** The plain copies to delete with an entry, by archive and entry name, once that entry is really gone. */
    const twins = new Map<string, Map<string, PlainTwin>>();
    const listedTypes = new Map<string, Promise<ListedEntryType | undefined>>();
    let skipped = skippedBefore;
    for (const version of versions) {
      const archive = store === undefined ? undefined : await this.archiveOf(version, listedTypes);
      if (archive === 'gone') {
        // Nothing is left to remove, and nothing to tell: another window's delete or purge got there first.
        progress.gone += 1;
        continue;
      }
      // The disk has decided whether this path runs through an archive file; the claimed source file must agree.
      if (!this.readsAsSource(version, archive === undefined ? 'plain' : 'archive')) {
        skipped += 1;
        continue;
      }
      if (store === undefined || archive === undefined) {
        const seen = identities?.plain.get(version.versionPath);
        // A version a listing stamped goes only while it still looks as it did (a size trim); the rest are deleted by name.
        const went = seen === undefined ? ((await this.deleteWithSidecar(version.versionPath)) ? 'removed' : 'changed') : await this.deleteIfUnchanged(version.versionPath, seen);
        if (went === 'removed') {
          progress.removed += 1;
          progress.freedBytes += seen?.bytes ?? 0;
          progress.sourcePaths.add(version.sourcePath);
        } else if (went === 'gone') {
          progress.gone += 1;
        } else if (seen !== undefined) {
          progress.changed.push(version.versionPath);
        }
        dirs.add(this.path.dirname(version.versionPath));
        continue;
      }
      if (mode === 'drop' && this.disposed) {
        continue;
      }
      archived.set(archive.archivePath, (archived.get(archive.archivePath) ?? new Set<string>()).add(archive.entryName));
      versionOfEntry.set(archive.archivePath, (versionOfEntry.get(archive.archivePath) ?? new Map<string, Version>()).set(archive.entryName, version));
      const seenEntry = identities?.archived.get(version.versionPath);
      if (seenEntry !== undefined) {
        listedEntries.set(archive.archivePath, (listedEntries.get(archive.archivePath) ?? new Map()).set(archive.entryName, seenEntry));
      }
      archivedGoing.push(version);
      // The row of an archived version stands for a plain copy of the same version (bytes and label), which must go with
      // it. Looked for before the entry is gone, since its bytes are what the copy is compared with.
      const twin = foldedRows === undefined || foldedRows.has(version.versionPath) ? await store.plainTwinOf(archive.archivePath, archive.entryName) : undefined;
      if (twin !== undefined && !isKept(keepPath, twin.path)) {
        twins.set(archive.archivePath, (twins.get(archive.archivePath) ?? new Map<string, PlainTwin>()).set(archive.entryName, twin));
      }
    }
    if (skipped > 0) {
      this.deps.log.warn(`Skipped ${skipped} version(s) that are not versions of their file in a storage folder.`);
    }
    // The same version at another place of a started move (an archive published there that the source still holds) goes
    // too, or it would show again as the version's own row. It is not a version of its own: it adds nothing to the count.
    // Only while it still holds what was listed: the check is made under the archive's lock.
    const twinEntries = new Map<string, Map<string, { size: number; crc32: number }>>();
    if (store !== undefined && archivedGoing.length > 0 && this.targetsByPlace().length > 1) {
      for (const found of await this.twinsAtOtherPlaces(store, archivedGoing)) {
        if (archived.get(found.archivePath)?.has(found.entryName) !== true) {
          const names = twinEntries.get(found.archivePath) ?? new Map<string, { size: number; crc32: number }>();
          twinEntries.set(found.archivePath, names.set(found.entryName, { size: found.entry.size, crc32: found.entry.crc32 }));
        }
      }
    }
    // Only an archived version fills `archived`: without a store it is empty.
    if (store !== undefined) {
      for (const archivePath of new Set([...archived.keys(), ...twinEntries.keys()])) {
        const listed = archived.get(archivePath) ?? new Set<string>();
        const twinNames = twinEntries.get(archivePath);
        const expected = new Map([...(listedEntries.get(archivePath) ?? []), ...(twinNames ?? [])]);
        const result = await store.removeEntries(archivePath, [...listed, ...(twinNames?.keys() ?? [])], mode, expected.size === 0 ? undefined : expected);
        progress.removed += Math.min(result.removed, listed.size);
        progress.freedBytes += result.freedLiveBytes ?? 0;
        for (const entryName of result.removedNames) {
          const gone = versionOfEntry.get(archivePath)?.get(entryName);
          if (gone !== undefined) {
            progress.sourcePaths.add(gone.sourcePath);
          }
        }
        for (const entryName of result.changedNames ?? []) {
          const stays = versionOfEntry.get(archivePath)?.get(entryName);
          if (stays !== undefined && listedEntries.get(archivePath)?.has(entryName) === true) {
            progress.changed.push(stays.versionPath);
          }
        }
        // An entry another window removed first is gone, as a plain file another program removed first is: progress for a pass.
        for (const entryName of result.goneNames ?? []) {
          if (versionOfEntry.get(archivePath)?.has(entryName) === true) {
            progress.gone += 1;
          }
        }
        if (result.heldBack === true) {
          heldBackArchives.push(archivePath);
        }
        if (result.full === true) {
          fullArchives.push(archivePath);
        }
        if (result.compact) {
          this.queueCompaction(store, archivePath);
        }
        // A copy stays while its archived version does (the row it stands for is still listed), and when it is not the copy
        // that was looked at any more. Only entries this removal took out count: another window may have removed one first.
        for (const entryName of result.removedNames) {
          const twin = twins.get(archivePath)?.get(entryName);
          if (twin !== undefined && (await this.deleteTwin(twin))) {
            dirs.add(this.path.dirname(twin.path));
            // The copy's bytes left the project with the entry: the accounted recheck of a size trim counts them.
            progress.freedBytes += twin.data.size + (twin.sidecar?.size ?? 0);
          }
        }
      }
    }
  }

  /**
   * Deletes a version file and its sidecar, each only when a stat says it is a file. A folder at the version's path
   * stays with the sidecar next to it (the name is not a version at all), and a folder at the sidecar's path stays too.
   * Returns false for that folder, true otherwise.
   */
  private async deleteWithSidecar(versionPath: string): Promise<boolean> {
    const stat = await this.fs.stat(versionPath);
    if (stat?.type === 'directory') {
      this.deps.log.warn(`Left ${versionPath} where it is: it is a folder, not a file.`);
      return false;
    }
    if (stat !== undefined) {
      await this.fs.deleteFile(versionPath);
    }
    await deleteIfFile(this.folderDeps, versionPath + META_SUFFIX);
    return true;
  }

  /**
   * Deletes a plain version and its sidecar only while they still look as a listing stamped them (size and mtime of each).
   * Another program may have written a new file at the name since: the files are claimed by a rename without overwrite to
   * staged names, the stamps are compared on the staged files, and a pair that changed is put back under its names. A
   * stamp can't tell a replacement of the same size and mtime from the file it replaced. Says whether the version went, was
   * not there any more (another program removed it first: no removal of this call), or changed and stays.
   */
  private async deleteIfUnchanged(versionPath: string, seen: PlainStats): Promise<'removed' | 'gone' | 'changed'> {
    const claimed: ClaimedFile[] = [];
    try {
      const pair = await this.claimWithSidecar(versionPath, claimed);
      if (pair === undefined) {
        return (await this.statIfPossible(versionPath)) === undefined ? 'gone' : 'changed';
      }
      const stampOfStaged = async (file: ClaimedFile | undefined): Promise<PlainStamp | undefined> => {
        const stat = file === undefined ? undefined : await this.statIfPossible(file.staged);
        return stat === undefined ? undefined : { size: stat.size, mtime: stat.mtime };
      };
      if (!sameStamp(await stampOfStaged(pair.version), seen.file) || !sameStamp(await stampOfStaged(pair.sidecar), seen.sidecar)) {
        return 'changed';
      }
      await this.deleteClaimed(claimed);
      return 'removed';
    } finally {
      for (const file of claimed) {
        await this.giveBack(file, 'a size trim was going to delete it');
      }
    }
  }

  /**
   * Deletes the plain copy of an archived version that went, and its sidecar, only while the pair still has the identity it
   * had when it was looked at. Nothing is deleted by its public name after a check, since another writer can replace the
   * file between the check and the delete: each file is claimed first, by a rename without overwrite to a staged name
   * only this call uses, and the check and the delete work on the staged files. A pair that changed is put back; a name
   * that was taken meanwhile keeps the staged file where it is, with a warning. Returns whether the copy was deleted.
   */
  private async deleteTwin(twin: PlainTwin): Promise<boolean> {
    const claimed: ClaimedFile[] = [];
    try {
      const pair = await this.claimWithSidecar(twin.path, claimed);
      if (pair === undefined) {
        return false;
      }
      const { version, sidecar } = pair;
      const sidecarUnchanged =
        sidecar === undefined ? twin.sidecar === undefined : twin.sidecar !== undefined && (await this.hasIdentity(sidecar.staged, twin.sidecar));
      if (!sidecarUnchanged || !(await this.hasIdentity(version.staged, twin.data))) {
        return false;
      }
      await this.deleteClaimed(claimed);
      return true;
    } finally {
      for (const file of claimed) {
        await this.giveBack(file, 'the archived version it copied was deleted');
      }
    }
  }

  /**
   * Claims the version file at `versionPath` and then its sidecar, when there is one, adding each to `claimed` as soon as it
   * is taken, so the caller gives back what was taken whatever happens next. Undefined when the version file can't be taken.
   */
  private async claimWithSidecar(versionPath: string, claimed: ClaimedFile[]): Promise<{ readonly version: ClaimedFile; readonly sidecar: ClaimedFile | undefined } | undefined> {
    const version = await this.claimFile(versionPath);
    if (version === undefined) {
      return undefined;
    }
    claimed.push(version);
    const sidecar = await this.claimFile(versionPath + META_SUFFIX);
    if (sidecar !== undefined) {
      claimed.push(sidecar);
    }
    return { version, sidecar };
  }

  /** Deletes the staged files of `claimed` and empties it, so nothing is given back. */
  private async deleteClaimed(claimed: ClaimedFile[]): Promise<void> {
    for (const file of claimed.splice(0)) {
      // A failed delete leaves a temp file that listings ignore.
      await this.fs.deleteFile(file.staged).catch((error: unknown) => {
        this.deps.log.debug(`Couldn't delete ${file.staged}: ${errorText(error)}`);
      });
    }
  }

  /** Renames the file at `publicPath`, when it is a file, to a staged name, without overwrite. Undefined when there is none to take. */
  private async claimFile(publicPath: string): Promise<ClaimedFile | undefined> {
    if ((await this.fs.stat(publicPath))?.type !== 'file') {
      return undefined;
    }
    const staged = this.path.join(this.path.dirname(publicPath), tempFileName(this.path.basename(publicPath), randomBytes(4).toString('hex')));
    try {
      await this.fs.rename(publicPath, staged, false);
    } catch (error) {
      if ((await listedAt(this.folderDeps, publicPath).catch(() => undefined)) === undefined) {
        return undefined;
      }
      throw error;
    }
    return { staged, publicPath };
  }

  /** Whether the file at `filePath` has the size and CRC-32 of `identity`; false when it can't be read. */
  private async hasIdentity(filePath: string, identity: ContentIdentity): Promise<boolean> {
    try {
      return await fileMatchesIdentity(this.fs, filePath, identity);
    } catch {
      return false;
    }
  }

  /**
   * Puts a claimed file back at its public name, without overwrite. Where the name was taken meanwhile, or the rename
   * fails, the file stays at its staged name and the log says so: it is never renamed over what arrived.
   */
  private async giveBack(file: ClaimedFile, reason: string): Promise<void> {
    try {
      await this.fs.rename(file.staged, file.publicPath, false);
    } catch {
      this.deps.log.warn(`Kept ${file.staged}: ${file.publicPath} changed while ${reason}, and it could not be put back.`);
    }
  }

  /** Each storage root in use with the way back from its folders to source folders, in `storageRoots()` order. */
  private rootsWithSources(): { root: string; sourceDirOf: (relativeDir: string) => string }[] {
    const projectRoots = this.projects().flatMap((project) =>
      this.rootsOf(project).map((root) => ({ root, sourceDirOf: (relativeDir: string) => joinRelative(project.root, relativeDir, this.path) })),
    );
    const external = this.rootsOf(undefined).map((root) => ({ root, sourceDirOf: (relativeDir: string) => externalSourceDir(relativeDir, this.path) }));
    return [...projectRoots, ...external];
  }

  // Metrics

  /**
   * `save`, reported to the metrics recorder while there is one: a written version (and, for a held write, a skip), or a
   * failure that is thrown again. A request's own skips are reported by the store that answers it, so nothing counts
   * twice. Measuring changes nothing about what is saved or returned.
   */
  private measuredSave(sourcePath: string, request: SaveRequest, isHeld = false): Promise<SaveOutcome> {
    const recorder = this.deps.metrics?.();
    // Off: the save's own promise, with no extra turn of the event loop.
    return recorder === undefined ? this.save(sourcePath, request, isHeld) : this.recordSave(recorder, sourcePath, request, isHeld);
  }

  /** `save` with its duration and outcome reported to `recorder`. */
  private async recordSave(recorder: Recorder, sourcePath: string, request: SaveRequest, isHeld: boolean): Promise<SaveOutcome> {
    const started = recorder.now();
    // What the save itself saw: the length of the content it persisted, so no stat runs inside the write queue.
    let bytes = 0;
    let keptMarked = false;
    const observer: SaveObserver = {
      persisted: (length) => {
        bytes = length;
      },
      keptMarked: () => {
        keptMarked = true;
      },
    };
    let outcome: SaveOutcome;
    try {
      outcome = await this.save(sourcePath, request, isHeld, observer);
    } catch (error) {
      recorder.saveFailed(isHeld);
      throw error;
    }
    const ms = recorder.now() - started;
    if (outcome.saved) {
      const { version } = outcome;
      recorder.versionWritten({ kind: version.kind, held: isHeld, archived: version.size !== undefined, ms, bytes, purged: outcome.purged });
    } else if (isHeld) {
      if (keptMarked) {
        recorder.saveSkipped('keptMarked', true);
      } else if (outcome.reason === 'eligibilityChanged') {
        countEligibilityChange(recorder, this.currentEligibility(sourcePath), true);
      } else {
        recorder.saveSkipped(outcome.reason, true);
      }
    }
    return outcome;
  }

  /**
   * Runs a sweep check and, when there is a recorder, reports its duration if the check got as far as looking at its
   * folder (`work` answers true): a check that found nothing to do is not a sweep. Off, it is `work`'s own promise.
   */
  private timedSweep(work: () => Promise<boolean>): Promise<boolean> {
    const recorder = this.deps.metrics?.();
    return recorder === undefined ? work() : this.recordSweep(recorder, work);
  }

  private async recordSweep(recorder: Recorder, work: () => Promise<boolean>): Promise<boolean> {
    const started = recorder.now();
    const looked = await work();
    if (looked) {
      recorder.sweepRan(recorder.now() - started);
    }
    return looked;
  }

  /**
   * The read-only door of the storage count: each `open` gives a port for one count, with the open projects and
   * `_external` with every place their roots hold history now, a directory reader and stat behind a boundary guard of its
   * own, the archives each root holds, and the folder rules of each root's volume. A port never writes, runs outside the
   * write queue, and makes its boundary decisions fresh: it never uses or `begin`s the guards of the store's operations,
   * and the store never sees what it resolved.
   */
  censusSource(): CensusSource {
    return {
      open: (cancel) => {
        const listing = new BoundaryFileSystem({ fs: this.deps.fs, path: this.path, log: this.deps.log, roots: () => this.authorizedRoots(), warned: this.boundaryWarned });
        const archiveIndexes = this.archiveStore?.censusArchives(listing, cancel);
        return {
          owners: () => [
            ...this.projects().map((project) => ({ name: project.name, roots: this.rootsOf(project) })),
            { name: EXTERNAL_FOLDER, roots: this.rootsOf(undefined) },
          ],
          readDirectory: (folder) => listing.readDirectory(folder),
          stat: (entryPath) => listing.stat(entryPath),
          archiveIndexes: (root) => archiveIndexes?.(root) ?? NO_ARCHIVES,
          folderKey: async (root) => {
            const rules = await this.archiveStore?.rulesOf(root);
            return rules === undefined ? (folder) => folder : (folder) => foldFolder(folder, rules);
          },
        };
      },
    };
  }
}

/** The recorder a `RecorderSource` gives while metrics are on. */
type Recorder = NonNullable<ReturnType<RecorderSource>>;

/** What a save tells the measuring beyond its outcome: only `recordSave` passes one. */
interface SaveObserver {
  /** The length of the content the save persists. */
  persisted(bytes: number): void;
  /** A held write kept a version of its second that is not plain, and wrote nothing. */
  keptMarked(): void;
}

/** The archives of a store that has none. */
const NO_ARCHIVES: AsyncIterable<never> = {
  [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }),
};
