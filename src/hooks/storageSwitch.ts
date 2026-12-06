// The storage switch: when `storage.mode` or `storage.folder` changes, ask whether the old history moves along.
import * as nodePath from 'node:path';
import { ProgressLocation, window, workspace, type Disposable } from 'vscode';
import type { HistoryStore, Log, PendingMove, StorageTarget } from '../contracts';
import { sameTarget } from '../core/storage/moveJournal';
import { EXTERNAL_FOLDER } from '../model';
import { affectsSettings } from '../shared/settings';
import { errorText } from './errorText';
import type { HooksUi } from './ui';

/** Typing in the Settings editor changes the value on every key, so the question waits for this long without a change. */
const DEBOUNCE_MS = 1000;

const MOVE = 'Move';
const KEEP_BOTH = 'Keep Both';

/** How many storage roots the unfinished-move question lists before it says how many more. */
const MAX_ROOTS_SHOWN = 3;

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
    // A move that stopped part way, in an earlier session or before a reload, asks again once the window is up.
    if (deps.store.pendingMove() !== undefined) {
      this.schedule();
    }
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
      const decision = await this.askAboutMove();
      if (decision === undefined) {
        return;
      }
      const { next, answer } = decision;
      // A question about a half done move that is dismissed decides nothing: applying the settings would drop the move,
      // and the roots that did not move yet would stay behind. It comes back at the next start or settings change.
      if (answer === undefined && store.pendingMove() !== undefined) {
        return;
      }
      const move = answer === MOVE;
      // The switch to `project` mode may be what creates `.history`, so the ignore question has to know who has none yet.
      if (next.mode === 'project') {
        await this.deps.noteProjectsWithoutHistory();
      }
      const report = await window.withProgress({ location: ProgressLocation.Notification, title: move ? 'Moving history' : 'Switching storage' }, () =>
        store.applyStorageSettings(move, next),
      );
      if (report.left.length > 0) {
        ui.warn(leftText(report.left.length));
      }
    } catch (error) {
      const message = `Couldn't change the storage: ${errorText(error)}${unfinishedText(store.pendingMove())}`;
      log.error(message);
      ui.error(message);
    }
  }

  /**
   * Asks whether the history moves to the place the settings name, and returns that place with the answer (undefined
   * when dismissed). The move goes to the place the answered question named, so the question is asked again when that
   * place changed while it was open. Returns undefined when the settings went back to where the store writes.
   */
  private async askAboutMove(): Promise<{ next: StorageTarget; answer: typeof MOVE | typeof KEEP_BOTH | undefined } | undefined> {
    const { store, ui } = this.deps;
    let next = store.settingsTarget();
    for (;;) {
      const pending = store.pendingMove();
      const answer = await ui.ask(
        pending ? 'Finish moving the history?' : 'Move existing history?',
        true,
        detailFor(store.target, next, pending),
        [MOVE, KEEP_BOTH] as const,
      );
      // The user may have changed the settings back while the question was open.
      if (!store.storageSettingsChanged()) {
        return undefined;
      }
      const now = store.settingsTarget();
      if (sameTarget(now, next)) {
        return { next, answer };
      }
      next = now;
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.subscription.dispose();
  }
}

/** The warning after a move that left entries behind. */
function leftText(count: number): string {
  const entries = count === 1 ? '1 entry stayed' : `${count} entries stayed`;
  return `${entries} at the old place because something different was in the way. The Output channel lists them.`;
}

/** What follows an error when a move stopped part way, or nothing when none is pending. */
function unfinishedText(pending: PendingMove | undefined): string {
  if (pending === undefined) {
    return '';
  }
  const moved = pending.moved.length;
  return ` Moved: ${moved} of ${moved + pending.pending.length} roots. The rest stays where it was, and History Keeper asks again after a reload.`;
}

/** The roots as one line: the first few, then how many more. */
function rootsText(roots: readonly string[]): string {
  if (roots.length === 0) {
    return 'none';
  }
  const shown = roots.slice(0, MAX_ROOTS_SHOWN).join(', ');
  return roots.length > MAX_ROOTS_SHOWN ? `${shown} and ${roots.length - MAX_ROOTS_SHOWN} more` : shown;
}

/**
 * Where the history of files outside every project is now. While a move is pending, the store says where its `_external`
 * sits (`externalAt`: it may be under `previous`, under `next`, or where an earlier move left it), else where the store
 * writes.
 */
function externalPlace(current: StorageTarget, pending: PendingMove | undefined): string {
  return pending?.externalAt ?? nodePath.join(current.folder, EXTERNAL_FOLDER);
}

/**
 * The explanation under the question, naming the resolved places: where new versions go, and when the storage folder
 * changes, where the history of files outside every project is now and where it goes.
 */
function detailFor(current: StorageTarget, next: StorageTarget, pending: PendingMove | undefined): string {
  const where = next.mode === 'project' ? 'the .history folder of each project' : next.folder;
  const parts: string[] = [];
  if (pending) {
    parts.push(`The last move didn't finish. Moved: ${rootsText(pending.moved)}. Still to move: ${rootsText(pending.pending)}.`);
  }
  parts.push(`New versions now go to ${where}.`);
  const from = externalPlace(current, pending);
  const to = nodePath.join(next.folder, EXTERNAL_FOLDER);
  if (from !== to) {
    parts.push(`History of files outside your projects is in ${from} now, and new versions of it go to ${to}.`);
  }
  parts.push(pending ? 'Move finishes the move. Keep Both leaves the rest where it is.' : 'Move takes the old versions along. Keep Both leaves them where they are.');
  return parts.join(' ');
}
