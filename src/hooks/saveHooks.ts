// Save hooks: keep the original before the first save and a version after each save, for text files and notebooks.
import * as fs from 'node:fs/promises';
import { workspace, type Disposable, type TextEdit, type Uri } from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { historyVerdict } from '../core/rules/historyRules';
import type { Settings } from '../model';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';
import type { IgnoreQuestion } from './ignoreQuestion';

/** How long a restore's own save stays unrecorded after `save()` returns: its save event can arrive a moment later. */
const UNRECORDED_GRACE_MS = 300;

/** What the save hooks need from the rest of section B. */
export interface SaveHooksDeps {
  readonly store: HistoryStore;
  readonly log: Log;
  readonly expectedWrites: ExpectedWrites;
  readonly ignoreQuestion: IgnoreQuestion;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
}

/** What a will-save step learned for the did-save step of the same save. */
interface PendingSave {
  /** The project's storage root existed before this save, so the save didn't create it. */
  readonly existedBefore: boolean;
  originalKept: boolean;
}

/** Listens to saves of `file:` documents and keeps their history. Never rejects a save. */
export class SaveHooks implements Disposable {
  /** The save work of each path, so saves of one path run one after another. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, PendingSave>();
  /** Paths whose saves aren't recorded, counted in case a restore overlaps another. */
  private readonly unrecorded = new Map<string, number>();
  private readonly subscriptions: Disposable[];

  constructor(private readonly deps: SaveHooksDeps) {
    this.subscriptions = [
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

  /** Marks the write and queues the original. Undefined for a document the hooks don't handle. */
  private willSave(uri: Uri): Promise<void> | undefined {
    const path = filePath(uri);
    if (path === undefined) {
      return undefined;
    }
    this.deps.expectedWrites.expect(path, Date.now());
    return this.deps.track(this.enqueue(path, 'keep the original', () => this.keepOriginal(path)));
  }

  /** Marks the write and queues the version. */
  private didSave(uri: Uri): void {
    const path = filePath(uri);
    if (path === undefined) {
      return;
    }
    this.deps.expectedWrites.expect(path, Date.now());
    void this.deps.track(this.enqueue(path, 'keep a version', () => this.keepVersion(path)));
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

  private wants(path: string, settings: Settings): boolean {
    const { store } = this.deps;
    return (
      !this.unrecorded.has(path) &&
      historyVerdict({
        path,
        enabled: settings.enabled,
        exclude: settings.exclude,
        projectRoot: store.projectFor(path)?.root,
        isHistoryPath: store.isHistoryPath(path),
      }) === 'keep'
    );
  }

  /** Before VS Code writes: keeps what is on disk as the original when the file has no versions yet. */
  private async keepOriginal(path: string): Promise<void> {
    const { store, ignoreQuestion } = this.deps;
    const settings = readSettings();
    if (!this.wants(path, settings)) {
      return;
    }
    const project = store.projectFor(path);
    // Looked at before the original is written, because the original may be what creates the folder.
    const existedBefore = project && ignoreQuestion.canAsk(project, settings) ? await exists(store.locate(path).storageRoot) : true;
    const state: PendingSave = { existedBefore, originalKept: false };
    this.pending.set(path, state);
    if (!settings.saveOriginal) {
      return;
    }
    const stat = await fs.stat(path).catch(() => undefined);
    if (!stat?.isFile() || (await store.listVersions(path)).length > 0) {
      return;
    }
    const content = await fs.readFile(path);
    // One second older than the file's own time, so the original always sorts before the save that follows.
    const outcome = await store.saveVersion(path, { kind: 'original', content, time: Math.floor(stat.mtimeMs) - 1000 });
    state.originalKept = outcome.saved;
  }

  /** After VS Code wrote: keeps the saved file as a version, then maybe asks the ignore question. */
  private async keepVersion(path: string): Promise<void> {
    const { store, log, ignoreQuestion } = this.deps;
    const settings = readSettings();
    const state = this.pending.get(path);
    this.pending.delete(path);
    if (!this.wants(path, settings)) {
      return;
    }
    const outcome = await store.saveVersion(path, { kind: 'save' });
    if (!outcome.saved && outcome.reason === 'tooLarge') {
      log.info(`${path} is bigger than the size limit, so no version was kept.`);
    }
    const project = store.projectFor(path);
    if (project && state && !state.existedBefore && (outcome.saved || state.originalKept)) {
      // Not awaited: the question can stay open for a long time and must not hold up the next save.
      void this.deps.track(ignoreQuestion.ask(project, settings));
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

async function exists(path: string): Promise<boolean> {
  return fs.access(path).then(
    () => true,
    () => false,
  );
}
