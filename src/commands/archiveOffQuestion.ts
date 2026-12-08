// The `off` question: when `storage.archive` goes from `monthly` to `off` and this window's history holds archives, ask
// once whether to unpack them. Dismissing keeps them, and they are read as before.
import { workspace, type Disposable } from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import { errorText } from '../hooks/errorText';
import type { HooksUi } from '../hooks/ui';
import type { ArchiveMode } from '../model';
import { affectsSettings, readSettings } from '../shared/settings';
import { SETTING_CHANGED_TEXT, UNPACK_QUESTION, unpackWithProgress, type ArchiveOffNotice } from './unpack';

/** Typing in the Settings editor changes the value on every key, so the question waits for this long without a change. */
const DEBOUNCE_MS = 1000;

const UNPACK = 'Unpack';
const KEEP_ARCHIVES = 'Keep Archives';

/** What the question says under `UNPACK_QUESTION`. */
const QUESTION_DETAIL =
  'New versions are saved as plain files now. Unpack writes the versions in archives back as plain files. ' +
  'Keep Archives leaves them as they are, and they stay in the History view.';

/** What the question needs from the rest of the extension. */
export interface ArchiveOffQuestionDeps {
  readonly store: HistoryStore;
  readonly ui: HooksUi;
  readonly log: Log;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Makes shutdown wait for a write the user confirmed. */
  persist<T>(work: Promise<T>): Promise<T>;
}

/** Watches `storage.archive` and asks about unpacking when archives go off. */
export class ArchiveOffQuestion implements Disposable, ArchiveOffNotice {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The questions run one after the other. */
  private queue: Promise<void> = Promise.resolve();
  /** The questions waiting in `queue` or open now. */
  private queued = 0;
  /** The value of the setting the last change was compared with: a question comes only for a move from `monthly` to `off`. */
  private known: ArchiveMode = readSettings().storageArchive;
  private readonly subscription: Disposable;
  private disposed = false;

  constructor(private readonly deps: ArchiveOffQuestionDeps) {
    this.subscription = workspace.onDidChangeConfiguration((event) => {
      if (affectsSettings(event, 'storageArchive')) {
        this.schedule();
      }
    });
  }

  /** Whether the debounce is counting down or a question is open. */
  isBusy(): boolean {
    return this.timer !== undefined || this.queued > 0;
  }

  /** The command turned archives off itself and unpacks: no question for that change. */
  settle(): void {
    this.known = readSettings().storageArchive;
  }

  /** Starts the quiet time over; when it ends, queues a look at the setting behind any question still open. */
  private schedule(): void {
    if (this.disposed) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.queued += 1;
      this.queue = this.queue.then(() => this.run()).finally(() => {
        this.queued -= 1;
      });
      void this.deps.track(this.queue);
    }, DEBOUNCE_MS);
  }

  /** Looks at the setting again after the quiet time, asks if it went from `monthly` to `off`, and unpacks on Unpack. Never throws. */
  private async run(): Promise<void> {
    const { store, ui, log } = this.deps;
    // A run that was queued before dispose finds the question closed.
    if (this.disposed) {
      return;
    }
    const before = this.known;
    this.known = readSettings().storageArchive;
    if (before !== 'monthly' || this.known !== 'off') {
      return;
    }
    try {
      // The look takes a while, and dispose may come meanwhile: no question for a window that is closing.
      if (!(await store.holdsArchives()) || this.disposed) {
        return;
      }
      // The look takes a while too: the question is about archives being off, so it asks only while they still are.
      if (!this.stillOff()) {
        return;
      }
      const answer = await ui.ask(UNPACK_QUESTION, true, QUESTION_DETAIL, [UNPACK, KEEP_ARCHIVES] as const);
      // The setting may have gone back to monthly while the question was open: those are not the terms the user saw.
      if (answer === UNPACK && !this.disposed) {
        if (this.stillOff()) {
          await this.deps.persist(unpackWithProgress({ store, ui }));
        } else {
          ui.info(SETTING_CHANGED_TEXT);
        }
      }
    } catch (error) {
      const message = `Couldn't unpack archives: ${errorText(error)}`;
      log.error(message);
      ui.error(message);
    }
  }

  /** Whether `storage.archive` is `off` now, read fresh. */
  private stillOff(): boolean {
    return readSettings().storageArchive === 'off';
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.subscription.dispose();
  }
}
