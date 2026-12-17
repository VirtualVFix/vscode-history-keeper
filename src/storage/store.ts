// The `HistoryStore` of the extension: `HistoryCore` over `workspace.fs`, plus the change event and the file watchers.
import { homedir } from 'node:os';
import * as path from 'node:path';
import { EventEmitter, RelativePattern, Uri, workspace, type Disposable, type Event, type ExtensionContext, type Uri as UriType } from 'vscode';
import type {
  CensusSource,
  ContentIdentity,
  HistoryChange,
  HistoryStore,
  Log,
  MetricsRecorder,
  MoveReport,
  PendingMove,
  RecorderSource,
  SaveOutcome,
  SaveRequest,
  StorageTarget,
  StorageTrim,
  UnpackReport,
} from '../contracts';
import { countEligibilityChange } from '../core/metrics/eligibilityCount';
import { ChangeBatcher } from '../core/storage/changeBatcher';
import { HistoryCore, type OrphanRoot, type PlainChangeKind } from '../core/storage/historyCore';
import { isInside, withoutTrailingSeparator } from '../core/storage/layout';
import { STATE_KEYS } from '../constants';
import { DEFAULT_STORAGE_SUBFOLDER, PROJECT_HISTORY_FOLDER, type FileHistory, type FileLocation, type ProjectInfo, type Version } from '../model';
import { affectsSettings, readSettings } from '../shared/settings';
import { NodeArchiveFiles, nodeArchiveHost } from './archiveFiles';
import { createVscodeFileSystem } from './vscodeFileSystem';

/** How long watcher events collect before one change fires. */
const WATCH_DEBOUNCE_MS = 200;

/** A storage root and the real path of where it sits, for events that report the real path of a symbolic link. */
interface RootAlias {
  readonly root: string;
  readonly real: string;
}

/** The workspace folders that live on disk, as projects. */
function currentProjects(): ProjectInfo[] {
  return (workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => ({ name: folder.name, root: withoutTrailingSeparator(folder.uri.fsPath, path) }));
}

/**
 * The history store: every operation goes to `HistoryCore`, whose own changes reach `onDidChange` at once. This class
 * adds the file watchers on every storage root, so versions written by another program fire it too, debounced. The
 * methods that pass straight through are documented on `HistoryStore`.
 */
export class VscodeHistoryStore implements HistoryStore {
  private readonly emitter = new EventEmitter<HistoryChange>();
  private readonly trimEmitter = new EventEmitter<StorageTrim>();
  private readonly batcher = new ChangeBatcher(WATCH_DEBOUNCE_MS, (change) => this.emitter.fire(change));
  private readonly fs = createVscodeFileSystem();
  private readonly core: HistoryCore;
  private readonly listeners: Disposable[] = [];
  private watchers: Disposable[] = [];
  /** Storage roots that sit behind a symbolic link, for watcher events that report the real path. */
  private aliases: RootAlias[] = [];
  /** Counts watcher rebuilds, so a rebuild that was overtaken (or came after `dispose`) stops before it watches. */
  private generation = 0;
  private disposed = false;

  readonly onDidChange: Event<HistoryChange> = this.emitter.event;
  readonly onDidTrim: Event<StorageTrim> = this.trimEmitter.event;

  /**
   * `onLockBusy`, given only in test mode, hears each wait on an archive lock another live process holds. `metrics` gives
   * the recorder while metrics are on, and undefined while off.
   */
  constructor(
    context: ExtensionContext,
    private readonly log: Log,
    onLockBusy?: (archivePath: string) => void,
    private readonly metrics: RecorderSource = () => undefined,
  ) {
    this.core = new HistoryCore({
      fs: this.fs,
      projects: currentProjects,
      settings: readSettings,
      home: homedir(),
      fallbackFolder: path.join(context.globalStorageUri.fsPath, DEFAULT_STORAGE_SUBFOLDER),
      log,
      archive: {
        files: new NodeArchiveFiles(),
        host: nodeArchiveHost(),
        // A project's own `.history` is a folder the repository can fill: until the workspace is trusted its archives are
        // read, never repaired or written.
        mayWriteArchives: (root) => workspace.isTrusted || !currentProjects().some((project) => root === path.join(project.root, PROJECT_HISTORY_FOLDER)),
        ...(onLockBusy === undefined ? {} : { onLockBusy }),
        metrics,
      },
      metrics,
      notify: (change) => this.emitter.fire(change),
      trimmed: (trim) => this.trimEmitter.fire(trim),
      // A storage move that stops part way survives a reload in the workspace state.
      moveJournal: {
        read: () => context.workspaceState.get<unknown>(STATE_KEYS.pendingStorageMove),
        write: (value) => Promise.resolve(context.workspaceState.update(STATE_KEYS.pendingStorageMove, value)),
      },
    });
    this.listeners.push(
      workspace.onDidChangeWorkspaceFolders(() => {
        void this.rebuildWatchers().then(() => this.emitter.fire({}));
      }),
      // Archives of a project's own `.history` may be written once the workspace is trusted.
      workspace.onDidGrantWorkspaceTrust(() => this.startMigration()),
      workspace.onDidChangeConfiguration((event) => {
        if (affectsSettings(event, 'storageArchive') && readSettings().storageArchive === 'monthly') {
          this.startMigration();
        }
      }),
    );
    void this.rebuildWatchers();
    this.startMigration();
  }

  /**
   * Moves the plain versions of every root into archives, in the background. Each batch is a task of the core's write queue
   * that waits for nothing else, so a save or the shutdown drain waits for the batch in progress at most. The core ends it
   * at `dispose`. A failure is logged and ends only this run.
   */
  private startMigration(): void {
    if (this.disposed) {
      return;
    }
    this.core.migrate().catch((error: unknown) => {
      this.log.warn(`Couldn't move plain versions into archives: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  get target(): StorageTarget {
    return this.core.target;
  }

  projects(): readonly ProjectInfo[] {
    return this.core.projects();
  }

  projectFor(filePath: string): ProjectInfo | undefined {
    return this.core.projectFor(filePath);
  }

  locate(sourcePath: string): FileLocation {
    return this.core.locate(sourcePath);
  }

  isHistoryPath(filePath: string): boolean {
    return this.core.isHistoryPath(filePath);
  }

  versionAt(versionPath: string): Promise<Version | undefined> {
    return this.core.versionAt(versionPath);
  }

  listVersions(sourcePath: string): Promise<readonly Version[]> {
    return this.core.listVersions(sourcePath);
  }

  saveVersion(sourcePath: string, request: SaveRequest): Promise<SaveOutcome> {
    const answer = this.core.saveVersion(sourcePath, request);
    const recorder = this.metrics();
    // Off: the core's own promise, with no extra turn of the event loop.
    if (recorder === undefined) {
      return answer;
    }
    // The writes the core makes report themselves; this reports what the request itself was answered.
    return answer.then((outcome) => {
      if (outcome.saved) {
        return outcome;
      }
      if (outcome.reason === 'eligibilityChanged') {
        // Counted under the setting that blocks the file now, as the hooks count a block they see themselves.
        countEligibilityChange(recorder, this.core.currentEligibility(sourcePath), false);
      } else {
        recorder.saveSkipped(outcome.reason, false);
      }
      return outcome;
    });
  }

  flushHeld(): Promise<void> {
    return this.core.flushHeld();
  }

  isHolding(): boolean {
    return this.core.isHolding();
  }

  readVersion(version: Version): Promise<Uint8Array> {
    return this.core.readVersion(version);
  }

  deleteVersions(versions: readonly Version[]): Promise<void> {
    return this.core.deleteVersions(versions);
  }

  deleteFileHistory(sourcePath: string): Promise<number> {
    return this.core.deleteFileHistory(sourcePath);
  }

  listFiles(project: ProjectInfo): Promise<readonly FileHistory[]> {
    return this.core.listFiles(project);
  }

  purge(): Promise<number> {
    return this.timed(() => this.core.purge(), (recorder, ms, deleted) => recorder.purgeRan(ms, deleted));
  }

  moveHistory(oldPath: string, newPath: string): Promise<void> {
    return this.core.moveHistory(oldPath, newPath);
  }

  storageSettingsChanged(): boolean {
    return this.core.storageSettingsChanged();
  }

  settingsTarget(): StorageTarget {
    return this.core.targetFromSettings();
  }

  pendingMove(): PendingMove | undefined {
    return this.core.pendingMove();
  }

  async applyStorageSettings(move: boolean, to?: StorageTarget): Promise<MoveReport> {
    try {
      return await this.core.applyStorageSettings(move, to);
    } finally {
      // Roots sit in other places after a move, and after one that stopped part way too.
      await this.rebuildWatchers();
    }
  }

  orphanRoots(): Promise<readonly OrphanRoot[]> {
    return this.core.orphanRoots();
  }

  relocate(oldRoot: string, project: ProjectInfo): Promise<MoveReport> {
    return this.core.relocate(oldRoot, project);
  }

  sweep(): Promise<void> {
    // Off: the core's own promise, with no clock read and no wrapper of the store's.
    if (this.metrics() === undefined) {
      return this.core.sweep();
    }
    // A sweep that skipped every root (archives off) is no sample: its duration would be the time of doing nothing.
    return this.timed(
      () => this.core.sweepInspected(),
      (recorder, ms, inspected) => {
        if (inspected) {
          recorder.sweepRan(ms);
        }
      },
    ).then(() => undefined);
  }

  /** Opens the read-only port each storage count walks. */
  censusSource(): CensusSource {
    return this.core.censusSource();
  }

  /** `work`'s promise, its duration passed to `report` once it resolves while metrics are on. Off: `work`'s own promise, unwrapped. */
  private timed<T>(work: () => Promise<T>, report: (recorder: MetricsRecorder, ms: number, result: T) => void): Promise<T> {
    const recorder = this.metrics();
    if (recorder === undefined) {
      return work();
    }
    const started = recorder.now();
    return work().then((result) => {
      report(recorder, recorder.now() - started, result);
      return result;
    });
  }

  versionMovedFrom(versionPath: string, expected?: ContentIdentity): Promise<Version | undefined> {
    return this.core.versionMovedFrom(versionPath, expected);
  }

  /** Resolves when no migration, intake, sweep or unpack is running or waiting. For the integration tests, through the test hooks only. */
  whenIdle(): Promise<boolean> {
    return this.core.whenIdle();
  }

  /** Test-hook support, called only by the storage test hook `idle()`: see `HistoryCore.runSweepChecksForTests`. */
  runSweepChecksForTests(): void {
    this.core.runSweepChecksForTests();
  }

  unpackArchives(): Promise<UnpackReport> {
    return this.core.unpack();
  }

  holdsArchives(): Promise<boolean> {
    return this.core.holdsArchives();
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.core.dispose();
    this.listeners.splice(0).forEach((listener) => listener.dispose());
    this.disposeWatchers();
    this.batcher.dispose();
    this.emitter.dispose();
    this.trimEmitter.dispose();
  }

  private disposeWatchers(): void {
    this.watchers.splice(0).forEach((watcher) => watcher.dispose());
  }

  /**
   * Watches every storage root in use, replacing the watchers of the roots in use before. Runs again when the
   * workspace folders change and after `applyStorageSettings`, because both change the roots.
   */
  private async rebuildWatchers(): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    const roots = this.core.storageRoots();
    const aliases = await this.resolveAliases(roots);
    // A watcher needs an existing base folder to start on, so the storage folders come first: a move that stopped part
    // way has roots in two of them.
    for (const folder of this.core.storageFolders()) {
      await this.fs.createDirectory(folder).catch(() => undefined);
    }
    if (generation !== this.generation || this.disposed) {
      return;
    }
    this.disposeWatchers();
    this.aliases = aliases;
    for (const root of roots) {
      const pattern = new RelativePattern(Uri.file(path.dirname(root)), `${path.basename(root)}/**`);
      const watcher = workspace.createFileSystemWatcher(pattern);
      this.watchers.push(
        watcher,
        watcher.onDidCreate((uri) => this.handleFileEvent(uri, 'create')),
        watcher.onDidChange((uri) => this.handleFileEvent(uri, 'change')),
        watcher.onDidDelete((uri) => this.handleFileEvent(uri, 'delete')),
      );
    }
  }

  /**
   * The roots that sit behind a symbolic link, with their real paths. A root that can't be resolved (a dangling link, a
   * loop) has no alias and doesn't stop the others: the storage guard refuses it and logs that.
   */
  private async resolveAliases(roots: readonly string[]): Promise<RootAlias[]> {
    const resolved = await Promise.all(
      roots.map(async (root) => ({ root, real: await this.fs.realPath(root).catch(() => root) })),
    );
    return resolved.filter(({ root, real }) => real !== root);
  }

  /**
   * Handles one watcher event: tells the core's sweep about the path and queues the change for listeners. `kind` is passed
   * on because on Linux the create event of a new folder can be the only event for the files written into it right after,
   * so the core looks into a created folder for the versions an agent wrote there.
   */
  private handleFileEvent(uri: UriType, kind: PlainChangeKind): void {
    if (uri.scheme !== 'file') {
      return;
    }
    // A plain version or sidecar that an agent wrote is swept into its archive once it is quiet.
    this.core.notePlainChange(this.rootPathOf(uri.fsPath) ?? uri.fsPath, kind);
    const change = this.core.changeFor(uri.fsPath) ?? this.changeForRealPath(uri.fsPath);
    if (change !== undefined) {
      this.batcher.add(change);
      return;
    }
    // A month's archive says what changed in it only when it is read, so the answer comes later.
    void this.addArchiveChange(uri.fsPath);
  }

  /** Adds what changed in the archive at `changedPath`, if it is one, to the batch. A failed read is only logged. */
  private async addArchiveChange(changedPath: string): Promise<void> {
    try {
      const change = await this.core.archiveChangeFor(changedPath);
      const aliased = this.rootPathOf(changedPath);
      const found = change ?? (aliased === undefined ? undefined : await this.core.archiveChangeFor(aliased));
      if (found !== undefined && !this.disposed) {
        this.batcher.add(found);
      }
    } catch (error) {
      this.log.debug(`Couldn't read what changed in ${changedPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Maps a path under the real path of a storage root back to the root's own path, for events from behind a symbolic
   * link: a watcher may report the real path.
   */
  private changeForRealPath(changedPath: string): HistoryChange | undefined {
    const mapped = this.rootPathOf(changedPath);
    return mapped === undefined ? undefined : this.core.changeFor(mapped);
  }

  /** The path under the storage root's own path that `changedPath`, under the root's real path, stands for. */
  private rootPathOf(changedPath: string): string | undefined {
    for (const { root, real } of this.aliases) {
      if (isInside(changedPath, real, path)) {
        return path.join(root, path.relative(real, changedPath));
      }
    }
    return undefined;
  }
}
