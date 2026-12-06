// Changes on disk: files that another program wrote get a `disk` version, once they have been quiet for a second.
import {
  RelativePattern,
  TabInputNotebook,
  TabInputText,
  TabInputTextDiff,
  window,
  workspace,
  type Disposable,
  type FileSystemWatcher,
  type Uri,
} from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import { BurstDetector, DEFAULT_BURST } from '../core/rules/burst';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { QuietTimer } from '../core/rules/quietTimer';
import { exceedsSizeLimit, sameBytes } from '../core/storage/rules';
import type { Settings, Version } from '../model';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';
import { isFileStat, readBytes, statPath } from './fsAccess';
import { historyAllowed } from './historyAllowed';

/** How long a file must stay unchanged before its change is captured. */
const QUIET_MS = 1000;

/** What the log says once when a burst starts. */
export const BURST_LOG_LINE = 'Skipped a burst of changes on disk: more than 20 files changed within 3 s.';

/** What disk capture needs from the rest of section B. */
export interface DiskCaptureDeps {
  readonly store: HistoryStore;
  readonly log: Log;
  readonly expectedWrites: ExpectedWrites;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
}

/** One watcher per workspace folder, and the quiet timer and burst detector behind them. */
export class DiskCapture implements Disposable {
  /** The first wait: no change of the path for `QUIET_MS`. Then its bytes are read and held for the burst window. */
  private readonly quiet = new QuietTimer<string>(QUIET_MS, (path) => {
    void this.deps.track(this.capture(path));
  });
  /** When each path waiting for its quiet time changed last, for the burst check at capture time. */
  private readonly lastChange = new Map<string, number>();
  /** How many captures hold bytes they have read, or are reading them. Each one is independent of later changes. */
  private holding = 0;
  /** The pauses of the captures that hold bytes, so a burst or `dispose` can end them. */
  private readonly pauses = new Set<{ handle: ReturnType<typeof setTimeout>; end: (completed: boolean) => void }>();
  private readonly burst = new BurstDetector();
  private watchers: FileSystemWatcher[] = [];
  private readonly foldersSubscription: Disposable;

  constructor(private readonly deps: DiskCaptureDeps) {
    this.rebuildWatchers();
    this.foldersSubscription = workspace.onDidChangeWorkspaceFolders(() => this.rebuildWatchers());
  }

  /** Whether a change is waiting for its quiet time, or a capture holds bytes until its burst window closes. */
  isPending(): boolean {
    return this.quiet.pending() > 0 || this.holding > 0;
  }

  /** One watcher on every file of each folder. Files outside the folders are not watched. */
  private rebuildWatchers(): void {
    this.disposeWatchers();
    for (const folder of workspace.workspaceFolders ?? []) {
      const watcher = workspace.createFileSystemWatcher(new RelativePattern(folder, '**/*'), false, false, true);
      const onEvent = (uri: Uri): void => {
        void this.deps.track(this.onChange(uri));
      };
      watcher.onDidCreate(onEvent);
      watcher.onDidChange(onEvent);
      this.watchers.push(watcher);
    }
  }

  private disposeWatchers(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers = [];
  }

  /** Decides whether a watcher event is worth a timer. Never throws. */
  private async onChange(uri: Uri): Promise<void> {
    try {
      if (uri.scheme !== 'file') {
        return;
      }
      const path = uri.fsPath;
      const settings = readSettings();
      const now = Date.now();
      if (!this.passesRules(path, settings, now)) {
        return;
      }
      // Every changed file counts toward a burst, tracked or not: an install touches mostly files without history.
      const duringBurst = this.burst.inBurst(now);
      if (this.burst.record(path, now)) {
        this.clearWaiting();
        this.deps.log.warn(BURST_LOG_LINE);
        return;
      }
      // A change during a burst keeps it going and keeps nothing.
      if (duringBurst) {
        return;
      }
      if (settings.captureExternalChanges === 'tracked') {
        // A file over the limit is never kept, so its history isn't looked up.
        const stat = await statPath(path);
        if (isFileStat(stat) && exceedsSizeLimit(stat.size, settings.maxFileSizeMB)) {
          return;
        }
        if (!(await this.isTracked(path))) {
          return;
        }
      }
      // Another event may have started a burst while this one waited for the version list.
      if (!this.burst.inBurst(Date.now())) {
        this.lastChange.set(path, now);
        this.quiet.touch(path);
      }
    } catch (error) {
      this.deps.log.error(`Couldn't look at a change on disk: ${errorText(error)}`);
    }
  }

  /** Forgets every change that waits, and ends the holds: a burst keeps none of them. */
  private clearWaiting(): void {
    this.quiet.clear();
    this.lastChange.clear();
    this.endPauses(false);
  }

  /** Ends every pause of a capture that holds bytes. `completed` tells whether its time was up. */
  private endPauses(completed: boolean): void {
    for (const pause of [...this.pauses]) {
      clearTimeout(pause.handle);
      this.pauses.delete(pause);
      pause.end(completed);
    }
  }

  /** Waits `ms`. Resolves true when the time is up, false when a burst or `dispose` ended the wait. */
  private pause(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const pause = {
        handle: setTimeout(() => {
          this.pauses.delete(pause);
          resolve(true);
        }, ms),
        end: resolve,
      };
      this.pauses.add(pause);
    });
  }

  /** Capture is on, no save of ours explains the change, and the rules allow history for the file. */
  private passesRules(path: string, settings: Settings, now: number): boolean {
    return (
      settings.captureExternalChanges !== 'off' &&
      !this.deps.expectedWrites.explains(path, now) &&
      historyAllowed(this.deps.store, path, settings)
    );
  }

  /** The file has versions, or is open in a tab. */
  private async isTracked(path: string): Promise<boolean> {
    return isOpenInTab(path) || (await this.deps.store.listVersions(path)).length > 0;
  }

  /**
   * Keeps a `disk` version of `path` once it has been quiet: reads its bytes and takes the time then, holds them until a
   * burst window has passed since the change (a rolling burst only shows itself with its 21st file, long after the
   * first ones were quiet), then saves them unless a burst started since or they are the newest version's. A later
   * change of the file starts its own capture and leaves this one alone, so two changes a few seconds apart both keep.
   */
  private async capture(path: string): Promise<void> {
    this.holding += 1;
    try {
      const { store } = this.deps;
      const settings = readSettings();
      const now = Date.now();
      const changedAt = this.lastChange.get(path) ?? now;
      this.lastChange.delete(path);
      // A burst that started after this file's last change includes it, even when the file was quiet for a second before.
      if (this.burst.inBurst(now) || this.burst.startedSince(changedAt) || !this.passesRules(path, settings, now)) {
        return;
      }
      const stat = await statPath(path);
      // A created folder fires the same event as a created file.
      if (!isFileStat(stat) || exceedsSizeLimit(stat.size, settings.maxFileSizeMB)) {
        return;
      }
      const content = await readBytes(path);
      const time = Date.now();
      // The file may have grown between the stat and the read.
      if (exceedsSizeLimit(content.byteLength, settings.maxFileSizeMB)) {
        return;
      }
      if (!(await this.pause(changedAt + DEFAULT_BURST.windowMs - time))) {
        return;
      }
      const later = Date.now();
      if (this.burst.inBurst(later) || this.burst.startedSince(changedAt) || !this.passesRules(path, readSettings(), later)) {
        return;
      }
      const [newest] = await store.listVersions(path);
      if (newest && (await sameAsVersion(store, newest, content))) {
        return;
      }
      await store.saveVersion(path, { kind: 'disk', content, time });
    } catch (error) {
      this.deps.log.error(`Couldn't keep a version of the change on disk in ${path}: ${errorText(error)}`);
    } finally {
      this.holding -= 1;
    }
  }

  dispose(): void {
    this.quiet.dispose();
    this.endPauses(false);
    this.disposeWatchers();
    this.foldersSubscription.dispose();
  }
}

/** Whether `version` holds exactly `content`. A different size on disk settles it without reading the version. */
async function sameAsVersion(store: HistoryStore, version: Version, content: Uint8Array): Promise<boolean> {
  const stat = await statPath(version.versionPath);
  if (isFileStat(stat) && stat.size !== content.byteLength) {
    return false;
  }
  return sameBytes(content, await store.readVersion(version));
}

/** Whether a tab shows `path` as text, as one side of a diff, or as a notebook. */
function isOpenInTab(path: string): boolean {
  return window.tabGroups.all.some((group) =>
    group.tabs.some((tab) => {
      const input = tab.input;
      if (input instanceof TabInputText || input instanceof TabInputNotebook) {
        return input.uri.fsPath === path;
      }
      if (input instanceof TabInputTextDiff) {
        return input.original.fsPath === path || input.modified.fsPath === path;
      }
      return false;
    }),
  );
}
