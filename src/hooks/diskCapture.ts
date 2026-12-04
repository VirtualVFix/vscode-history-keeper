// Changes on disk: files that another program wrote get a `disk` version, once they have been quiet for a second.
import * as fs from 'node:fs/promises';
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
import { BurstDetector } from '../core/rules/burst';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { historyVerdict } from '../core/rules/historyRules';
import { QuietTimer } from '../core/rules/quietTimer';
import type { Settings } from '../model';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';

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
  private readonly quiet = new QuietTimer<string>(QUIET_MS, (path) => {
    void this.deps.track(this.capture(path));
  });
  private readonly burst = new BurstDetector();
  private watchers: FileSystemWatcher[] = [];
  private readonly foldersSubscription: Disposable;

  constructor(private readonly deps: DiskCaptureDeps) {
    this.rebuildWatchers();
    this.foldersSubscription = workspace.onDidChangeWorkspaceFolders(() => this.rebuildWatchers());
  }

  /** Whether a change is waiting for its quiet time. */
  isPending(): boolean {
    return this.quiet.pending() > 0;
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
      if (this.burst.inBurst(now)) {
        // A change during a burst keeps it going and keeps nothing.
        this.burst.record(path, now);
        return;
      }
      if (settings.captureExternalChanges === 'tracked' && !(await this.isTracked(path))) {
        return;
      }
      if (this.burst.record(path, Date.now())) {
        this.quiet.clear();
        this.deps.log.warn(BURST_LOG_LINE);
        return;
      }
      // Another event may have started a burst while this one waited for the version list.
      if (!this.burst.inBurst(Date.now())) {
        this.quiet.touch(path);
      }
    } catch (error) {
      this.deps.log.error(`Couldn't look at a change on disk: ${errorText(error)}`);
    }
  }

  /** Capture is on, no save of ours explains the change, and the rules allow history for the file. */
  private passesRules(path: string, settings: Settings, now: number): boolean {
    const { store, expectedWrites } = this.deps;
    return (
      settings.captureExternalChanges !== 'off' &&
      !expectedWrites.explains(path, now) &&
      historyVerdict({
        path,
        enabled: settings.enabled,
        exclude: settings.exclude,
        projectRoot: store.projectFor(path)?.root,
        isHistoryPath: store.isHistoryPath(path),
      }) === 'keep'
    );
  }

  /** The file has versions, or is open in a tab. */
  private async isTracked(path: string): Promise<boolean> {
    return isOpenInTab(path) || (await this.deps.store.listVersions(path)).length > 0;
  }

  /** Keeps a `disk` version of `path` after its quiet time, unless a burst runs or the bytes are the newest version's. */
  private async capture(path: string): Promise<void> {
    try {
      const { store } = this.deps;
      const settings = readSettings();
      const now = Date.now();
      if (this.burst.inBurst(now) || !this.passesRules(path, settings, now)) {
        return;
      }
      const stat = await fs.stat(path).catch(() => undefined);
      // A created folder fires the same event as a created file.
      if (!stat?.isFile()) {
        return;
      }
      const content = await fs.readFile(path);
      const [newest] = await store.listVersions(path);
      if (newest && Buffer.from(content).equals(Buffer.from(await store.readVersion(newest)))) {
        return;
      }
      await store.saveVersion(path, { kind: 'disk', content });
    } catch (error) {
      this.deps.log.error(`Couldn't keep a version of the change on disk in ${path}: ${errorText(error)}`);
    }
  }

  dispose(): void {
    this.quiet.dispose();
    this.disposeWatchers();
    this.foldersSubscription.dispose();
  }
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
