// Watches files outside the workspace folders: the ones open in a tab and the ones that got a version in this window.
// The folder watchers of disk capture only see files inside the folders, so these get one small watcher per parent folder.
import * as nodePath from 'node:path';
import { RelativePattern, Uri, window, workspace, type Disposable, type FileSystemWatcher, type Memento } from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import {
  addRecent,
  checksGoneFiles,
  dropGone,
  folderKey,
  groupByFolder,
  isOutside,
  isWatchedEvent,
  OUTSIDE_FILES_KEY,
  outsideWatchOn,
  parseRecent,
  type RebuildCause,
} from '../core/rules/outsideFiles';
import { settingKey } from '../core/settings';
import type { Settings } from '../model';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';
import { statPath } from './fsAccess';
import { historyAllowed } from './historyAllowed';
import { openTabPaths } from './openTabs';

/** What the watching of outside files needs from the rest of section B. */
export interface OutsideWatchDeps {
  readonly store: HistoryStore;
  readonly log: Log;
  /** Holds the recent list. */
  readonly state: Memento;
  /** Gets the change of a file of the watched set. */
  onChange(uri: Uri): void;
  /** Files that were in the watched set and left it (watching turned off, tab closed, rules changed). Their pending captures must stop. */
  onWithdrawn(paths: readonly string[]): void;
  /** Makes `idle()` wait for `work`, and nothing else: a rebuild only looks at files, it writes no history. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Makes `idle()` wait for `work`, and shutdown too: the write of the recent list. */
  trackPersistence<T>(work: Promise<T>): Promise<T>;
}

/** The settings whose change can move a file in or out of the watched set. */
const WATCH_SETTINGS = ['watchOutsideFiles', 'captureExternalChanges', 'enabled', 'exclude', 'excludeDotFiles', 'includeDotFiles'] as const;

/** The watched set of outside files, the recent list behind it and the watchers on its folders. */
export class OutsideWatch implements Disposable {
  /** Outside files that got a version in this window or an earlier one, newest first. Mirrors `workspaceState`. */
  private recent: string[];
  /** The outside files watched now. */
  private watched: readonly string[] = [];
  /** One watcher per parent folder of the watched set, by `folderKey` of the folder. */
  private readonly watchers = new Map<string, FileSystemWatcher>();
  private readonly subscriptions: Disposable[];
  /** A rebuild is running, so a request for another one only asks it to go round again. */
  private rebuilding = false;
  private rebuildAgain = false;
  /** Some request since the last round looks for gone files of the recent list. */
  private checkGone = false;
  private disposed = false;

  constructor(private readonly deps: OutsideWatchDeps) {
    this.recent = parseRecent(deps.state.get(OUTSIDE_FILES_KEY));
    this.subscriptions = [
      window.tabGroups.onDidChangeTabs(() => this.rebuild('tabs')),
      // A file that is now inside a folder leaves the set, and one that left a folder joins it.
      workspace.onDidChangeWorkspaceFolders(() => this.rebuild('folders')),
      workspace.onDidChangeConfiguration((event) => {
        if (WATCH_SETTINGS.some((field) => event.affectsConfiguration(settingKey(field)))) {
          this.rebuild('settings');
        }
      }),
    ];
    this.rebuild('startup');
  }

  /** The outside files watched now. Empty while watching is off. */
  watchedFiles(): readonly string[] {
    return [...this.watched];
  }

  /**
   * Whether a change of `path` may still be captured as far as the watched set goes: a file inside a workspace folder
   * always, an outside one only while it is in the watched set and watching is on (the set is rebuilt a moment after a
   * setting changes, so the setting is read too).
   */
  isMember(path: string, settings: Settings): boolean {
    if (!isOutside(path, workspaceRoots(), nodePath)) {
      return true;
    }
    return outsideWatchOn(settings) && isWatchedEvent(path, this.watched, nodePath);
  }

  /** The recent list as `workspaceState` holds it, for tests. */
  storedList(): unknown {
    return this.deps.state.get(OUTSIDE_FILES_KEY);
  }

  /** A version of `path` was kept: an outside file joins the front of the recent list and is watched from then on. */
  noteVersion(path: string): void {
    if (this.disposed || !isOutside(path, workspaceRoots(), nodePath)) {
      return;
    }
    const next = addRecent(this.recent, path);
    if (next.length === this.recent.length && next.every((entry, index) => entry === this.recent[index])) {
      return;
    }
    this.recent = next;
    this.persist();
    this.rebuild('listChanged');
  }

  /** Writes the recent list to `workspaceState`. A failure is logged. Shutdown waits for it. */
  private persist(): void {
    const write = Promise.resolve(this.deps.state.update(OUTSIDE_FILES_KEY, [...this.recent])).catch((error: unknown) => {
      this.deps.log.error(`Couldn't store the list of outside files: ${errorText(error)}`);
    });
    void this.deps.trackPersistence(write);
  }

  /**
   * Asks for the watched set and the watchers to be made again. Requests that come while one runs are folded into one
   * more round. A rebuild only looks at files, so `idle()` waits for it but shutdown doesn't.
   */
  private rebuild(cause: RebuildCause): void {
    if (this.disposed) {
      return;
    }
    this.rebuildAgain = true;
    this.checkGone ||= checksGoneFiles(cause);
    if (this.rebuilding) {
      return;
    }
    this.rebuilding = true;
    void this.deps.track(this.rebuildRounds());
  }

  /** Runs rebuilds until nobody asks for another. Never rejects: a failed round is logged. */
  private async rebuildRounds(): Promise<void> {
    try {
      while (this.rebuildAgain && !this.disposed) {
        this.rebuildAgain = false;
        try {
          await this.rebuildOnce();
        } catch (error) {
          this.deps.log.error(`Couldn't update the watched outside files: ${errorText(error)}`);
        }
      }
    } finally {
      this.rebuilding = false;
    }
  }

  private async rebuildOnce(): Promise<void> {
    const lookForGone = this.checkGone;
    this.checkGone = false;
    if (lookForGone) {
      await this.dropGoneFiles();
    }
    if (this.disposed) {
      return;
    }
    // The settings, folders and tabs are read after the stats, which take a while, and nothing awaits from here on.
    const settings = readSettings();
    const roots = workspaceRoots();
    const members = outsideWatchOn(settings)
      ? [...new Set([...openTabPaths(), ...this.recent])].filter(
          (path) => isOutside(path, roots, nodePath) && historyAllowed(this.deps.store, path, settings),
        )
      : [];
    const withdrawn = this.watched.filter((path) => !isWatchedEvent(path, members, nodePath));
    this.watched = members;
    this.syncWatchers(groupByFolder(members, nodePath));
    if (withdrawn.length > 0) {
      this.deps.onWithdrawn(withdrawn);
    }
  }

  /**
   * Takes the paths whose file is gone off the recent list and stores the shorter list. The stat is async, so it is done
   * first; a path that joined the list meanwhile has not been looked at and stays.
   */
  private async dropGoneFiles(): Promise<void> {
    // All at once: a list of 100 paths on a slow disk or a network share would take that many round trips one by one.
    // A file that can't be looked at is not taken for gone.
    const looked = await Promise.all(this.recent.map(async (path) => ({ path, exists: await statPath(path).then((stat) => stat !== undefined, () => true) })));
    const gone = new Set(looked.filter(({ exists }) => !exists).map(({ path }) => path));
    const kept = dropGone(this.recent, (path) => !gone.has(path));
    // Disposed while the stats ran: the list is no longer ours to store.
    if (this.disposed) {
      return;
    }
    if (kept.length !== this.recent.length) {
      this.recent = kept;
      this.persist();
    }
  }

  /** Keeps the watchers of folders that are still in `groups`, disposes the others and creates the missing ones. */
  private syncWatchers(groups: ReadonlyMap<string, readonly string[]>): void {
    const wanted = new Set([...groups.keys()].map((folder) => folderKey(folder, nodePath)));
    for (const [key, watcher] of [...this.watchers]) {
      if (!wanted.has(key)) {
        watcher.dispose();
        this.watchers.delete(key);
      }
    }
    for (const folder of groups.keys()) {
      const key = folderKey(folder, nodePath);
      if (this.watchers.has(key)) {
        continue;
      }
      // Not recursive and without delete events: only the files of the set matter, and only when they change.
      const watcher = workspace.createFileSystemWatcher(new RelativePattern(Uri.file(folder), '*'), false, false, true);
      const onEvent = (uri: Uri): void => {
        // The watcher sees every file of the folder; the rest is dropped here, before any rule or burst count.
        if (uri.scheme === 'file' && isWatchedEvent(uri.fsPath, this.watched, nodePath)) {
          this.deps.onChange(uri);
        }
      };
      watcher.onDidCreate(onEvent);
      watcher.onDidChange(onEvent);
      this.watchers.set(key, watcher);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const watcher of this.watchers.values()) {
      watcher.dispose();
    }
    this.watchers.clear();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

/** The paths of the workspace folders open now. */
function workspaceRoots(): string[] {
  return (workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}
