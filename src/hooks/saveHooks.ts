// Save hooks: keep the original before the first save and a version after each save, for text files and notebooks.
import { workspace, type Disposable, type TextEdit, type Uri } from 'vscode';
import type { HistoryStore, Log, MetricsRecorder, RecorderSource } from '../contracts';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { exceedsSizeLimit } from '../core/storage/rules';
import type { Settings } from '../model';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';
import { isFileStat, readBytes, statPath } from './fsAccess';
import { historyAllowed, historyBlock } from './historyAllowed';

/** How long a restore's own save stays unrecorded after `save()` returns: its save event can arrive a moment later. */
const UNRECORDED_GRACE_MS = 300;

/** What the save hooks need from the rest of section B. */
export interface SaveHooksDeps {
  readonly store: HistoryStore;
  readonly log: Log;
  readonly expectedWrites: ExpectedWrites;
  /** Told when a version of a path was kept, so an outside file gets watched. */
  noteOutsideVersion(path: string): void;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Where saves the hooks stopped are reported for the metrics page. */
  readonly metrics?: RecorderSource;
}

/** What is on disk just before VS Code writes a file: the bytes and the file's modification time (ms). */
interface DiskSnapshot {
  readonly content: Uint8Array;
  readonly mtime: number;
}

/** What a save left on disk, taken when its event arrived: the bytes and the time of that event. */
interface SavedRevision {
  readonly content: Uint8Array;
  readonly time: number;
  /** The file's modification time (ms) and size from the stat before the read. */
  readonly mtime: number;
  readonly size: number;
  /** Whether a stat after the read gave the same modification time and size: the file didn't change during the read. */
  readonly stable: boolean;
}

/** A save event of a path that is not kept yet: its number and its read of the file. */
interface PendingRevision {
  readonly sequence: number;
  readonly revision: Promise<SavedRevision | undefined>;
}

/** Listens to saves of `file:` documents and keeps their history. Never rejects a save. */
export class SaveHooks implements Disposable {
  /** The save work of each path, so saves of one path run one after another. */
  private readonly queues = new Map<string, Promise<void>>();
  /** Paths known to have a version, so their saves skip the look at the disk. Emptied when the store reports a change. */
  private readonly hasVersions = new Set<string>();
  /** Paths whose saves aren't recorded, counted in case a restore overlaps another. */
  private readonly unrecorded = new Map<string, number>();
  /** Counts save events as they arrive, so a job can tell which saves of its path came later. */
  private saveCount = 0;
  /** The save events of each path whose version isn't settled yet, in the order they came. */
  private readonly pendingRevisions = new Map<string, PendingRevision[]>();
  private readonly subscriptions: Disposable[];

  constructor(private readonly deps: SaveHooksDeps) {
    this.subscriptions = [
      // A delete or a purge can empty the history of a file, so a changed path is looked at again.
      deps.store.onDidChange((change) => {
        if (change.sourcePaths === undefined) {
          this.hasVersions.clear();
        } else {
          void deps.track(this.recheck(change.sourcePaths));
        }
      }),
      workspace.onWillSaveTextDocument((event) => {
        const work = this.willSave(event.document.uri);
        if (work) {
          event.waitUntil(work.then((): TextEdit[] => []));
        }
      }),
      workspace.onDidSaveTextDocument((document) => {
        this.didSave(document.uri);
      }),
      workspace.onWillSaveNotebookDocument((event) => {
        const work = this.willSave(event.notebook.uri);
        if (work) {
          event.waitUntil(work);
        }
      }),
      workspace.onDidSaveNotebookDocument((notebook) => {
        this.didSave(notebook.uri);
      }),
    ];
  }

  /**
   * Runs `save` while saves of `path` keep no version, and a moment after. A restore saves the document it just
   * replaced, and that save must not replace the safety version written a second earlier.
   */
  async saveUnrecorded(path: string, save: () => Thenable<boolean>): Promise<boolean> {
    this.unrecorded.set(path, (this.unrecorded.get(path) ?? 0) + 1);
    this.deps.expectedWrites.expect(path, Date.now());
    try {
      return await save();
    } finally {
      void this.deps.track(
        new Promise<void>((resolve) => {
          setTimeout(() => {
            const left = (this.unrecorded.get(path) ?? 1) - 1;
            if (left > 0) {
              this.unrecorded.set(path, left);
            } else {
              this.unrecorded.delete(path);
            }
            resolve();
          }, UNRECORDED_GRACE_MS);
        }),
      );
    }
  }

  /**
   * Marks the write, reads what is on disk, and queues the original. The returned promise covers only the read: VS Code
   * gives a will-save listener 1.5 s and drops it after a few timeouts, so it must not wait for the queue.
   * Undefined for a document the hooks don't handle.
   */
  private willSave(uri: Uri): Promise<void> | undefined {
    const path = filePath(uri);
    if (path === undefined) {
      return undefined;
    }
    this.deps.expectedWrites.expect(path, Date.now());
    const snapshot = this.deps.track(this.snapshotBeforeSave(path));
    void this.deps.track(
      this.enqueue(path, 'keep the original', async () => {
        await this.keepOriginal(path, await snapshot);
      }),
    );
    return snapshot.then(() => undefined);
  }

  /**
   * Marks the write and queues the version. The bytes and the time are taken now, not when the queue gets to the job: a
   * slow store would otherwise keep a later save's bytes under this save's name, or none at all.
   */
  private didSave(uri: Uri): void {
    const path = filePath(uri);
    if (path === undefined) {
      return;
    }
    this.deps.expectedWrites.expect(path, Date.now());
    // The number is taken here, in the event, before any await: it orders the saves of a path as they happened.
    this.saveCount += 1;
    const sequence = this.saveCount;
    // The recorder is taken once with the number: a save that began before metrics went off must not count into the
    // session that starts after, and the recorder of the earlier session does nothing once it is off.
    const recorder = this.deps.metrics?.();
    const revision = this.deps.track(this.readSavedRevision(path, recorder));
    const pending = this.pendingRevisions.get(path) ?? [];
    pending.push({ sequence, revision });
    this.pendingRevisions.set(path, pending);
    void this.deps.track(
      this.enqueue(path, 'keep a version', async () => {
        try {
          await this.keepVersion(path, await revision, sequence, recorder);
        } finally {
          this.settle(path, sequence);
        }
      }),
    );
  }

  /** The unsettled save events of `path` that came after the one numbered `sequence`. */
  private savesAfter(path: string, sequence: number): PendingRevision[] {
    return (this.pendingRevisions.get(path) ?? []).filter((pending) => pending.sequence > sequence);
  }

  /** Forgets the save events of `path` up to `sequence`: their versions are settled. */
  private settle(path: string, sequence: number): void {
    const rest = this.savesAfter(path, sequence);
    if (rest.length > 0) {
      this.pendingRevisions.set(path, rest);
    } else {
      this.pendingRevisions.delete(path);
    }
  }

  /**
   * Whether the bytes of `revision` are the bytes of its own save. Not when the file changed during the read, and not
   * when a later save of the path was already on disk before the read: that save's own read shows the same stat.
   */
  private async ownsItsBytes(path: string, sequence: number, revision: SavedRevision): Promise<boolean> {
    if (!revision.stable) {
      return false;
    }
    for (const pending of this.savesAfter(path, sequence)) {
      const laterRevision = await pending.revision;
      if (laterRevision !== undefined && laterRevision.mtime === revision.mtime && laterRevision.size === revision.size) {
        return false;
      }
    }
    return true;
  }

  /**
   * Reads what the save just wrote, as bytes (an encoded file keeps its encoding), and notes the time. Undefined when
   * no version is wanted, the file is gone or it is over the size limit. Never rejects. Skips are counted on `recorder`,
   * the one the save event took, however long the reads take.
   */
  private async readSavedRevision(path: string, recorder: MetricsRecorder | undefined): Promise<SavedRevision | undefined> {
    const time = Date.now();
    const settings = readSettings();
    // `wants` split in two, so a save the rules stopped is counted: this method runs once per save.
    if (this.unrecorded.has(path)) {
      return undefined;
    }
    const block = historyBlock(this.deps.store, path, settings);
    if (block !== undefined) {
      recorder?.saveBlocked(block);
      return undefined;
    }
    try {
      const stat = await statPath(path);
      if (!isFileStat(stat)) {
        // The file is gone (or is a folder) by the time the hook looks: the save kept nothing.
        recorder?.saveSkipped('missing', false);
        return undefined;
      }
      if (exceedsSizeLimit(stat.size, settings.maxFileSizeMB)) {
        this.deps.log.info(`${path} is bigger than the size limit, so no version was kept.`);
        recorder?.saveSkipped('tooLarge', false);
        return undefined;
      }
      const content = await readBytes(path);
      // A second stat shows whether a later write landed between the first stat and the end of the read.
      const after = await statPath(path);
      const stable = after !== undefined && after.mtime === stat.mtime && after.size === stat.size;
      return { content, time, mtime: stat.mtime, size: stat.size, stable };
    } catch (error) {
      // Counted once, as an error logged (the log reports `error` calls to the recorder): it is no skip and no failed write.
      this.deps.log.error(`Couldn't read ${path} after the save: ${errorText(error)}`);
      return undefined;
    }
  }

  /** Chains `job` after the earlier work of `path`. The returned promise never rejects: a failure is logged. */
  private enqueue(path: string, action: string, job: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(path) ?? Promise.resolve();
    const next = previous.then(job).catch((error: unknown) => {
      this.deps.log.error(`Couldn't ${action} of ${path}: ${errorText(error)}`);
    });
    this.queues.set(path, next);
    void next.then(() => {
      if (this.queues.get(path) === next) {
        this.queues.delete(path);
      }
    });
    return next;
  }

  /** Whether a save of `path` should be recorded: not a restore's own save, and the rules allow history. */
  private wants(path: string, settings: Settings): boolean {
    return !this.unrecorded.has(path) && historyAllowed(this.deps.store, path, settings);
  }

  /**
   * Forgets that `paths` have versions, then asks the store and remembers the ones that still do. The store may report a
   * change late (debounced), after a save has added its path, and the look makes up for that. Never rejects.
   */
  private async recheck(paths: readonly string[]): Promise<void> {
    for (const sourcePath of paths) {
      this.hasVersions.delete(sourcePath);
    }
    for (const sourcePath of paths) {
      try {
        if ((await this.deps.store.listVersions(sourcePath)).length > 0) {
          this.hasVersions.add(sourcePath);
        }
      } catch (error) {
        this.deps.log.error(`Couldn't look at the versions of ${sourcePath}: ${errorText(error)}`);
      }
    }
  }

  /**
   * The part of keeping the original that can't wait until VS Code has written: what is on disk now. Undefined when
   * no original is wanted or possible: the file is known to have versions, is missing, or is over the size limit.
   * Never rejects.
   */
  private async snapshotBeforeSave(path: string): Promise<DiskSnapshot | undefined> {
    const settings = readSettings();
    if (!settings.saveOriginal || this.hasVersions.has(path) || !this.wants(path, settings)) {
      return undefined;
    }
    try {
      const stat = await statPath(path);
      if (!isFileStat(stat) || exceedsSizeLimit(stat.size, settings.maxFileSizeMB)) {
        return undefined;
      }
      return { content: await readBytes(path), mtime: stat.mtime };
    } catch (error) {
      this.deps.log.error(`Couldn't read ${path} before the save: ${errorText(error)}`);
      return undefined;
    }
  }

  /** Keeps `snapshot` as the original unless the file got a version meanwhile. Runs on the path's queue. */
  private async keepOriginal(path: string, snapshot: DiskSnapshot | undefined): Promise<void> {
    const { store } = this.deps;
    if (snapshot === undefined || !this.wants(path, readSettings())) {
      return;
    }
    if ((await store.listVersions(path)).length > 0) {
      this.hasVersions.add(path);
      return;
    }
    // One second older than the file's own time, so the original always sorts before the save that follows.
    // The verdict `wants` just gave: the store drops the request if a setting changed while it waited in a queue.
    const outcome = await store.saveVersion(path, {
      kind: 'original',
      content: snapshot.content,
      time: snapshot.mtime - 1000,
      eligibility: 'allowed',
    });
    if (outcome.saved) {
      this.hasVersions.add(path);
      this.deps.noteOutsideVersion(path);
    }
  }

  /** After VS Code wrote: keeps the saved file as a version. Skips are counted on `recorder`, the one the save event took. */
  private async keepVersion(path: string, revision: SavedRevision | undefined, sequence: number, recorder: MetricsRecorder | undefined): Promise<void> {
    const { store, log } = this.deps;
    // Gone, blocked or unwanted at the read: that was reported there, and a restore's own save is never reported.
    if (revision === undefined || this.unrecorded.has(path)) {
      return;
    }
    // The rules may have changed while this job waited its turn: the save is counted under the setting that blocks it now.
    const block = historyBlock(store, path, readSettings());
    if (block !== undefined) {
      recorder?.saveBlocked(block);
      return;
    }
    // Bytes of a later save under this save's time would be a version that never was on disk, so it is dropped.
    if (!(await this.ownsItsBytes(path, sequence, revision))) {
      // Counted as superseded whether a later save or some other write changed the file before it was read.
      recorder?.saveSkipped('superseded', false);
      // Without a later save pending, the file was changed by something else while it was read.
      if (this.savesAfter(path, sequence).length > 0) {
        log.info(`Kept no version for an earlier save of ${path}: a later save changed the file before its bytes were read.`);
      } else {
        log.info(`Kept no version for a save of ${path}: the file changed again before its bytes were read.`);
      }
      return;
    }
    const outcome = await store.saveVersion(path, { kind: 'save', content: revision.content, time: revision.time, eligibility: 'allowed' });
    // A deferred save is held for the end of the window, which only opens after a version of the file: it has history.
    if (outcome.saved || outcome.reason === 'unchanged' || outcome.reason === 'deferred') {
      this.hasVersions.add(path);
      // Only a version the store wrote or holds counts: an unchanged save kept nothing new.
      if (outcome.saved || outcome.reason === 'deferred') {
        this.deps.noteOutsideVersion(path);
      }
    } else if (outcome.reason === 'tooLarge') {
      log.info(`${path} is bigger than the size limit, so no version was kept.`);
    }
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

/** The path of a `file:` URI, or undefined for any other scheme. */
function filePath(uri: Uri): string | undefined {
  return uri.scheme === 'file' ? uri.fsPath : undefined;
}
