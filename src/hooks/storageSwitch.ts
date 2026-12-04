// The storage switch: when `storage.mode` or `storage.folder` changes, ask whether the old history moves along.
import { ProgressLocation, window, workspace, type Disposable } from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import type { Settings } from '../model';
import { affectsSettings, readSettings } from '../shared/settings';
import { errorText } from './errorText';
import type { HooksUi } from './ui';

/** Typing in the Settings editor changes the value on every key, so the question waits for this long without a change. */
const DEBOUNCE_MS = 1000;

const MOVE = 'Move';
const KEEP_BOTH = 'Keep Both';

/** What the storage switch needs from the rest of section B. */
export interface StorageSwitchDeps {
  readonly store: HistoryStore;
  readonly ui: HooksUi;
  readonly log: Log;
  /** Notes the projects without a `.history`, so the ignore question comes when the switch creates it. Does nothing in test mode. */
  noteProjectsWithoutHistory(): Promise<void>;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
}

/** Watches the storage settings and runs one question at a time. */
export class StorageSwitch implements Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The questions run one after the other, each looking at the settings again when its turn comes. */
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private readonly subscription: Disposable;

  constructor(private readonly deps: StorageSwitchDeps) {
    this.subscription = workspace.onDidChangeConfiguration((event) => {
      if (affectsSettings(event, 'storageMode', 'storageFolder')) {
        this.schedule();
      }
    });
  }

  /** Whether the debounce is counting down or a question or switch is running. */
  isBusy(): boolean {
    return this.timer !== undefined || this.queued > 0;
  }

  private schedule(): void {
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

  /** Asks if the settings still differ from where the store writes, then applies them. Never throws. */
  private async run(): Promise<void> {
    const { store, ui, log } = this.deps;
    try {
      if (!store.storageSettingsChanged()) {
        return;
      }
      const answer = await ui.ask('Move existing history?', true, detailFor(readSettings()), [MOVE, KEEP_BOTH] as const);
      // The user may have changed the settings back while the question was open.
      if (!store.storageSettingsChanged()) {
        return;
      }
      const move = answer === MOVE;
      // The switch to `project` mode may be what creates `.history`, so the ignore question has to know who has none yet.
      if (readSettings().storageMode === 'project') {
        await this.deps.noteProjectsWithoutHistory();
      }
      await window.withProgress({ location: ProgressLocation.Notification, title: move ? 'Moving history' : 'Switching storage' }, () =>
        store.applyStorageSettings(move),
      );
    } catch (error) {
      const message = `Couldn't change the storage: ${errorText(error)}`;
      log.error(message);
      ui.error(message);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.subscription.dispose();
  }
}

/** The explanation under the question, naming where new versions go. */
function detailFor(settings: Settings): string {
  const where =
    settings.storageMode === 'project'
      ? 'the .history folder of each project'
      : settings.storageFolder === ''
        ? "the extension's storage folder"
        : settings.storageFolder;
  return `New versions now go to ${where}. Move takes the old versions along. Keep Both leaves them where they are.`;
}
