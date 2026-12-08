// The History view's controller: the filter, the file Current File shows, the history read from the store, and what
// makes the view refresh: store changes, editor and tab changes, a file system watcher for created and deleted files
// (their deleted flags), settings, and the midnight that regroups Today and Yesterday. It builds the rows with
// `buildTree`, hands them to the provider and keeps the description and the context keys.
import { basename, sep } from 'node:path';
import { commands, env as vscodeEnv, window, workspace, type Disposable, type Memento, type TreeView } from 'vscode';
import { CONTEXT_KEYS, STATE_KEYS, VIEW_IDS } from '../constants';
import type { HistoryChange, HistoryStore, Log, VersionSelection } from '../contracts';
import { resolveLocale } from '../core/rules/timeFormat';
import { nextMidnight } from '../core/tree/dateGroups';
import { filterDescription, parseStoredFilter } from '../core/tree/filters';
import { ancestorFolders, ownedFiles, patchProjects } from '../core/tree/fileList';
import { buildTree, type CurrentFile, type ProjectFiles, type TreeModel } from '../core/tree/model';
import type { ShowMoreNode, TreeNode } from '../core/tree/nodes';
import { RefreshQueue } from '../core/tree/refreshQueue';
import type { RowEnv } from '../core/tree/rows';
import { selectedVersions } from '../core/tree/selection';
import type { TreeFilter, Version } from '../model';
import type { ServedVersions } from '../documents/servedVersions';
import { errorText } from '../hooks/errorText';
import { affectsSettings, readSettings } from '../shared/settings';
import { activeFile } from './activeFile';
import { readFileState, readFileStates } from './fileState';
import { HistoryProvider } from './provider';
import { mergeRequests, refreshRequest, type RefreshRequest } from './refreshRequest';
import type { RowSnapshot, TreeViewState } from './testHooks';

/** How long after midnight the groups are drawn again, so the clock has surely passed it. */
const MIDNIGHT_MARGIN_MS = 1000;

/** The longest `setTimeout` delay; a larger one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** The controller of both History views. */
export class HistoryTree implements VersionSelection, Disposable {
  readonly provider: HistoryProvider;
  readonly explorer: TreeView<TreeNode>;
  readonly container: TreeView<TreeNode>;
  private readonly queue: RefreshQueue<RefreshRequest>;
  private readonly disposables: Disposable[] = [];
  private currentFilter: TreeFilter;
  private now: () => number = () => Date.now();
  /** Extra pages shown per source path, from Show More. Cleared when the filter changes. */
  private readonly pages = new Map<string, number>();
  /** Current File: the file shown, kept when it has no versions so a change to it still refreshes. */
  private currentSource: string | undefined;
  /** Whether the active editor stands for `currentSource`. False while the view keeps the file for an untitled, output, git or non-text editor. */
  private activeMatches = false;
  private current: CurrentFile | undefined;
  private projects: readonly ProjectFiles[] = [];
  /** The filter the cached history above was read for. A different filter object means the cache is stale. */
  private loadedFor: TreeFilter | undefined;
  /** The source files the view has history for, as of the last publish. */
  private knownPaths: ReadonlySet<string> = new Set();
  /** The folders above `knownPaths`, to tell a folder event that can't matter from one that might. */
  private knownFolders: ReadonlySet<string> = new Set();
  private model: TreeModel = { roots: [], children: () => [], parent: () => undefined };
  private rowEnv: RowEnv;
  private shown: TreeViewState = { description: undefined, filter: 'currentFile', currentFileHasHistory: false, hasCurrentFile: false, treeEmpty: true };
  /** The clock reading the rows were last built with, to tell when a midnight has passed unseen. */
  private lastNow = 0;
  private midnightTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly workspaceState: Memento,
    private readonly store: HistoryStore,
    private readonly log: Log,
    /** What the history documents were served, so a swept document still stands for its source. */
    private readonly served: ServedVersions,
  ) {
    this.currentFilter = parseStoredFilter(workspaceState.get(STATE_KEYS.treeFilter));
    this.rowEnv = { filter: this.currentFilter, now: this.now(), locale: undefined };
    this.shown = { ...this.shown, filter: this.currentFilter.kind };
    this.queue = new RefreshQueue<RefreshRequest>(
      (request) => this.refresh(request),
      mergeRequests,
      (error) => this.log.error(`History view refresh failed: ${errorText(error)}`),
    );
    this.provider = new HistoryProvider({ model: () => this.model, rowEnv: () => this.rowEnv });
    const options = { treeDataProvider: this.provider, canSelectMany: true, showCollapseAll: true };
    this.explorer = window.createTreeView<TreeNode>(VIEW_IDS.explorer, options);
    this.container = window.createTreeView<TreeNode>(VIEW_IDS.container, options);
    // Create and delete only: the deleted flags follow files restored or removed by anything, not just by VS Code.
    const watcher = workspace.createFileSystemWatcher('**/*', false, true, false);
    this.disposables.push(
      this.provider,
      watcher,
      watcher.onDidCreate((uri) => this.onFileEvent(uri.fsPath)),
      watcher.onDidDelete((uri) => this.onFileEvent(uri.fsPath)),
      this.explorer,
      this.container,
      store.onDidChange((change) => this.onStoreChange(change)),
      window.onDidChangeActiveTextEditor(() => this.onEditorChange()),
      window.onDidChangeActiveNotebookEditor(() => this.onEditorChange()),
      // Closing the last editor may report "no active editor" before its tab is gone, so the tab change decides too.
      window.tabGroups.onDidChangeTabs(() => this.onEditorChange()),
      workspace.onDidChangeConfiguration((event) => {
        if (affectsSettings(event, 'dateLocale', 'treePageSize', 'treeLocation')) {
          void this.queue.push(refreshRequest({ rebuild: true }));
        }
      }),
      // After a sleep across midnight the timer fires late, or the window was hidden: draw the groups again on focus.
      window.onDidChangeWindowState((state) => {
        if (state.focused && this.lastNow !== 0 && nextMidnight(this.lastNow) <= this.now()) {
          void this.queue.push(refreshRequest({ rebuild: true }));
        }
      }),
    );
    // The first tree builds in the background: activation doesn't wait for the disk.
    void this.queue.push(refreshRequest({ full: true }));
  }

  /** The filter in use. */
  filter(): TreeFilter {
    return this.currentFilter;
  }

  /** The description and the context keys `filter`, `currentFileHasHistory`, `hasCurrentFile` and `treeEmpty`, as last set. */
  state(): TreeViewState {
    return this.shown;
  }

  /** Resolves when no refresh is running or waiting. */
  idle(): Promise<void> {
    return this.queue.settled();
  }

  /** The version rows selected in the visible view, in selection order. When neither is visible, the view `tree.location` names. */
  selected(): readonly Version[] {
    const views = readSettings().treeLocation === 'explorer' ? [this.explorer, this.container] : [this.container, this.explorer];
    return selectedVersions(views);
  }

  /** The root rows with the rows under them, once the refreshes are done. */
  async rows(): Promise<RowSnapshot[]> {
    await this.idle();
    return this.provider.snapshot();
  }

  /** Replaces the clock the date groups and labels use; undefined puts `Date.now` back. Resolves after the rows are drawn again. */
  setNow(now: (() => number) | undefined): Promise<void> {
    this.now = now ?? (() => Date.now());
    return this.queue.push(refreshRequest({ rebuild: true }));
  }

  /** Switches the filter, keeps it in workspace state and reads the history again. Resolves after the view shows it. */
  async setFilter(filter: TreeFilter): Promise<void> {
    this.currentFilter = filter;
    this.pages.clear();
    const refreshed = this.queue.push(refreshRequest({ full: true }));
    try {
      await this.workspaceState.update(STATE_KEYS.treeFilter, filter);
    } catch (error) {
      this.log.warn(`Could not keep the History view filter: ${errorText(error)}`);
    }
    await refreshed;
  }

  /** Reads everything again, for writes the store didn't report. */
  refreshAll(): Promise<void> {
    return this.queue.push(refreshRequest({ full: true }));
  }

  /** Shows the next page of `node`'s file. Doesn't read the disk. */
  showMore(node: ShowMoreNode): Promise<void> {
    this.pages.set(node.sourcePath, (this.pages.get(node.sourcePath) ?? 0) + 1);
    return this.queue.push(refreshRequest({ rebuild: true }));
  }

  dispose(): void {
    this.disposed = true;
    this.clearMidnightTimer();
    this.queue.dispose();
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  /** A change without paths reads everything again; one with paths reads only those files. */
  private onStoreChange(change: HistoryChange): void {
    void this.queue.push(change.sourcePaths === undefined ? refreshRequest({ full: true }) : refreshRequest({ paths: change.sourcePaths }));
  }

  /** Only Current File follows the editor. */
  private onEditorChange(): void {
    if (this.currentFilter.kind === 'currentFile') {
      void this.queue.push(refreshRequest({ editor: true }));
    }
  }

  /** A file or folder was created or deleted: read again the files with history at or under it, for their deleted flags. */
  private onFileEvent(changed: string): void {
    // Two Set lookups settle almost every event. Known source paths are never inside a storage root, so no history check.
    if (!this.knownPaths.has(changed) && !this.knownFolders.has(changed)) {
      return;
    }
    const prefix = changed + sep;
    const paths = [...this.knownPaths].filter((path) => path === changed || path.startsWith(prefix));
    if (paths.length > 0) {
      void this.queue.push(refreshRequest({ paths }));
    }
  }

  /** Remembers the source files shown and the folders above them, for `onFileEvent`. */
  private indexKnownPaths(filter: TreeFilter): void {
    if (filter.kind === 'currentFile') {
      const paths = this.currentSource === undefined ? [] : [this.currentSource];
      this.knownPaths = new Set(paths);
      this.knownFolders = ancestorFolders(paths, []);
      return;
    }
    const known = new Set<string>();
    const folders = new Set<string>();
    for (const { project, files } of this.projects) {
      const paths = files.map((file) => file.sourcePath);
      for (const path of paths) {
        known.add(path);
      }
      for (const folder of ancestorFolders(paths, [project.root])) {
        folders.add(folder);
      }
    }
    this.knownPaths = known;
    this.knownFolders = folders;
  }

  /** One queued refresh: reads what `req` needs (everything when the filter changed since the last read), then draws. */
  private async refresh(req: RefreshRequest): Promise<void> {
    const filter = this.currentFilter;
    const full = req.full || this.loadedFor !== filter;
    try {
      const loaded = filter.kind === 'currentFile' ? await this.loadCurrent(req, full) : await this.loadProjects(req, full);
      this.loadedFor = filter;
      if (loaded || req.rebuild) {
        await this.publish(filter);
      }
    } catch (error) {
      // The next refresh starts from the disk again.
      this.loadedFor = undefined;
      throw error;
    }
  }

  /**
   * Follows the active editor, then reads the file Current File shows. A full request or one whose `req.paths` names the
   * shown file always reads (and checks the editor, so `activeMatches` stays right). An editor or tab event reads only
   * when the file or the match changed. False when nothing shown changed.
   */
  private async loadCurrent(req: RefreshRequest, full: boolean): Promise<boolean> {
    const shownFileChanged = this.currentSource !== undefined && req.paths.has(this.currentSource);
    const mustRead = full || shownFileChanged;
    if (!mustRead && !req.editor) {
      return false;
    }
    const editorChanged = await this.followActiveEditor();
    // An editor or tab event that leaves the same file and the same match has nothing new to read or draw, unless the
    // cached history is missing for the file shown or left over from one no longer shown.
    const cacheFitsSource = this.current?.sourcePath === this.currentSource;
    if (!mustRead && !req.rebuild && !editorChanged && cacheFitsSource) {
      return false;
    }
    this.current = this.currentSource === undefined ? undefined : await readFileState(this.store, this.currentSource);
    return true;
  }

  /** Points Current File at the active editor's file. True when the file shown or whether the editor matches it changed. */
  private async followActiveEditor(): Promise<boolean> {
    const before = { source: this.currentSource, matches: this.activeMatches };
    const active = await activeFile(this.store, this.served);
    this.activeMatches = !active.keep;
    if (!active.keep) {
      this.currentSource = active.path;
    }
    return this.currentSource !== before.source || this.activeMatches !== before.matches;
  }

  /** Reads the files with history of every open project, or only the files `req` names. False when nothing was read. */
  private async loadProjects(req: RefreshRequest, full: boolean): Promise<boolean> {
    if (full) {
      this.projects = await Promise.all(
        this.store.projects().map(async (project) => ({
          project,
          files: ownedFiles(project, await this.store.listFiles(project), (path) => this.store.projectFor(path)),
        })),
      );
      return true;
    }
    // A path outside every open project can't be in the list: don't read it.
    const paths = [...req.paths].filter((path) => this.store.projectFor(path) !== undefined);
    if (paths.length === 0) {
      return false;
    }
    const states = await readFileStates(this.store, paths);
    this.projects = patchProjects(this.projects, states, (path) => this.store.projectFor(path));
    return true;
  }

  /** Builds the rows for what was read, hands them to the views and sets the description and context keys. */
  private async publish(filter: TreeFilter): Promise<void> {
    if (this.disposed) {
      return;
    }
    const settings = readSettings();
    const now = this.now();
    this.lastNow = now;
    this.rowEnv = { filter, now, locale: resolveLocale(settings.dateLocale, vscodeEnv.language) };
    const isCurrent = filter.kind === 'currentFile';
    this.indexKnownPaths(filter);
    this.model = buildTree({
      filter,
      now,
      pageSize: settings.treePageSize,
      pages: new Map(this.pages),
      ...(isCurrent && this.current !== undefined ? { current: this.current } : {}),
      projects: isCurrent ? [] : this.projects,
    });
    // `currentFileHasHistory` drives the title action, so it needs the editor to stand for the shown file. `hasCurrentFile`
    // only tells the welcome text a file is shown (with or without versions), the same moment the description names it.
    const description = filterDescription(filter, isCurrent && this.currentSource !== undefined ? basename(this.currentSource) : undefined);
    const currentFileHasHistory = isCurrent && this.activeMatches && this.current !== undefined && this.current.versions.length > 0;
    const hasCurrentFile = isCurrent && this.currentSource !== undefined;
    this.shown = { description, filter: filter.kind, currentFileHasHistory, hasCurrentFile, treeEmpty: this.model.roots.length === 0 };
    for (const view of [this.explorer, this.container]) {
      view.description = description;
    }
    this.provider.refresh();
    this.armMidnightTimer(now);
    await Promise.all([
      commands.executeCommand('setContext', CONTEXT_KEYS.filter, this.shown.filter),
      commands.executeCommand('setContext', CONTEXT_KEYS.currentFileHasHistory, this.shown.currentFileHasHistory),
      commands.executeCommand('setContext', CONTEXT_KEYS.hasCurrentFile, this.shown.hasCurrentFile),
      commands.executeCommand('setContext', CONTEXT_KEYS.treeEmpty, this.shown.treeEmpty),
    ]);
  }

  /** Draws the rows again just after the next midnight, so Today and Yesterday regroup in a window left open. One timer at a time. */
  private armMidnightTimer(now: number): void {
    this.clearMidnightTimer();
    // The wait is measured on the controller's clock, so a test clock that is far from real time doesn't make it fire in a loop.
    const wait = Math.min(nextMidnight(now) - now + MIDNIGHT_MARGIN_MS, MAX_TIMER_MS);
    this.midnightTimer = setTimeout(() => {
      this.midnightTimer = undefined;
      void this.queue.push(refreshRequest({ rebuild: true }));
    }, wait);
  }

  private clearMidnightTimer(): void {
    if (this.midnightTimer !== undefined) {
      clearTimeout(this.midnightTimer);
      this.midnightTimer = undefined;
    }
  }
}
