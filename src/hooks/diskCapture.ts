// Changes on disk: files that another program wrote get a `disk` version, once they have been quiet for a second.
import {
  RelativePattern,
  TabInputNotebook,
  TabInputText,
  TabInputTextDiff,
  window,
  workspace,
  type Disposable,
  type FileStat,
  type FileSystemWatcher,
  type Uri,
} from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import { BurstDetector, type ChangeTimes } from '../core/rules/burst';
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
  /** When each path waiting for its quiet time changed last and when that was reported, for the burst check at capture time. */
  private readonly lastChange = new Map<string, ChangeTimes>();
  /** How many captures hold bytes they have read, or are reading them. Each one is independent of later changes. */
  private holding = 0;
  /** The pauses of the captures that hold bytes, so a burst or `dispose` can end them. */
  private readonly pauses = new Set<{ handle: ReturnType<typeof setTimeout>; end: (completed: boolean) => void }>();
  private readonly burst = new BurstDetector();
  /** Set by `dispose`, so a hold that ends then isn't blamed on a burst in the log. */
  private disposed = false;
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
      const arrived = Date.now();
      if (!this.passesRules(path, settings, arrived)) {
        return;
      }
      // During a burst the arrival clock already joins the change to it, so the file isn't looked at and nothing is logged
      // per event: an install can send thousands.
      const duringBurst = this.burst.inBurst(arrived);
      // One look at the file serves the change time and the size limit.
      const stat = duringBurst ? undefined : await statOrUndefined(path);
      // The disk's own time says when the file changed even when its event came late. Never later than the event.
      const changed = isFileStat(stat) && stat.mtime <= arrived ? stat.mtime : arrived;
      const times: ChangeTimes = { changed, arrived };
      if (!duringBurst) {
        this.deps.log.debug(`Change on disk ${path}: ${timesText(times)}.`);
      }
      // Every changed file counts toward a burst, tracked or not: an install touches mostly files without history.
      if (this.burst.record(path, changed, arrived)) {
        this.clearWaiting();
        this.deps.log.debug(`Burst started by ${path}: ${timesText(times)}.`);
        this.deps.log.warn(BURST_LOG_LINE);
        return;
      }
      // A change during a burst keeps it going and keeps nothing.
      if (duringBurst) {
        return;
      }
      if (settings.captureExternalChanges === 'tracked') {
        // A file over the limit is never kept, so its history isn't looked up.
        if (isFileStat(stat) && exceedsSizeLimit(stat.size, settings.maxFileSizeMB)) {
          return;
        }
        if (!(await this.isTracked(path))) {
          return;
        }
      }
      // Another event may have started a burst while this one waited for the version list.
      if (!this.burstIncludes(times, Date.now())) {
        this.lastChange.set(path, times);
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
   * Keeps a `disk` version of `path` once it has been quiet: reads its bytes and takes the time then, holds them until
   * the burst detector's deadline (a rolling burst only shows itself with its 21st file, and a late event can show it
   * later still, long after the first files were quiet), then saves them unless a burst includes the change or they are
   * the newest version's. A later change of the file starts its own capture and leaves this one alone, so two changes a
   * few seconds apart both keep.
   */
  private async capture(path: string): Promise<void> {
    this.holding += 1;
    try {
      const { store } = this.deps;
      const settings = readSettings();
      const now = Date.now();
      const times = this.lastChange.get(path) ?? { changed: now, arrived: now };
      this.lastChange.delete(path);
      // A burst that includes this file's change drops it, even when the file was quiet for a second before.
      if (this.burstIncludes(times, now) || !this.passesRules(path, settings, now)) {
        this.logDecision(path, times, 'dropped before reading');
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
      const { deadline, completed } = await this.holdForBurst(times);
      if (!completed) {
        // A burst clears the holds, `dispose` ends them too.
        this.logDecision(path, times, this.disposed ? 'hold ended (dispose)' : 'dropped by a burst', deadline);
        return;
      }
      const later = Date.now();
      if (this.burstIncludes(times, later)) {
        this.logDecision(path, times, 'dropped by a burst', deadline);
        return;
      }
      if (!this.passesRules(path, readSettings(), later)) {
        this.logDecision(path, times, 'dropped by the rules', deadline);
        return;
      }
      const [newest] = await store.listVersions(path);
      if (newest && (await sameAsVersion(store, newest, content))) {
        return;
      }
      this.logDecision(path, times, 'kept', deadline);
      await store.saveVersion(path, { kind: 'disk', content, time });
    } catch (error) {
      this.deps.log.error(`Couldn't keep a version of the change on disk in ${path}: ${errorText(error)}`);
    } finally {
      this.holding -= 1;
    }
  }

  /** Whether a burst runs at `now` or includes the change at `times`. */
  private burstIncludes(times: ChangeTimes, now: number): boolean {
    return this.burst.inBurst(now) || this.burst.covers(times);
  }

  /**
   * Waits until the burst detector's deadline for the change at `times`. `completed` is false when a burst or `dispose`
   * ended the wait; `deadline` is the last one waited for.
   */
  private async holdForBurst(times: ChangeTimes): Promise<{ deadline: number; completed: boolean }> {
    // A related event that comes while the capture waits moves the deadline, so wait again until it stops moving.
    let deadline = this.burst.holdUntil(times);
    for (;;) {
      if (deadline > Date.now() && !(await this.pause(deadline - Date.now()))) {
        return { deadline, completed: false };
      }
      const moved = this.burst.holdUntil(times);
      if (moved <= deadline) {
        return { deadline, completed: true };
      }
      deadline = moved;
    }
  }

  /** Says at debug level what became of a capture, with the times that decided it. */
  private logDecision(path: string, times: ChangeTimes, outcome: string, deadline?: number): void {
    const until = deadline === undefined ? '' : `, held until ${clock(deadline)}`;
    this.deps.log.debug(`Capture of ${path} ${outcome}: ${timesText(times)}${until}.`);
  }

  dispose(): void {
    this.disposed = true;
    this.quiet.dispose();
    this.endPauses(false);
    this.disposeWatchers();
    this.foldersSubscription.dispose();
  }
}

/** Wall-clock time of day (UTC, to the millisecond) of `ms`, for the debug lines. */
function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 23);
}

/** The two times of a change, for the debug lines. */
function timesText(times: ChangeTimes): string {
  return `changed ${clock(times.changed)}, arrived ${clock(times.arrived)}`;
}

/** What `workspace.fs.stat` says about `path`, or undefined when it can't be read. */
async function statOrUndefined(path: string): Promise<FileStat | undefined> {
  try {
    return await statPath(path);
  } catch {
    return undefined;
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
