// The ignore question: the first time a project gets its `.history`, offer to keep it out of git and search.
import * as path from 'node:path';
import { ConfigurationTarget, FileType, Uri, workspace, type Disposable, type Memento } from 'vscode';
import { STATE_KEYS } from '../constants';
import type { HistoryChange, HistoryStore, Log } from '../contracts';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { HISTORY_EXCLUDE_GLOB, withHistoryIgnored } from '../core/rules/gitignore';
import { PROJECT_HISTORY_FOLDER, type ProjectInfo, type Settings } from '../model';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';
import { isFileNotFound, statPath } from './fsAccess';
import type { HooksUi } from './ui';

const YES = 'Yes';
const NOT_NOW = 'Not Now';
const NEVER = 'Never for This Project';

/** The file the question edits, in the project's root. */
const GITIGNORE = '.gitignore';

/** What the question needs from the rest of section B. */
export interface IgnoreQuestionDeps {
  readonly store: HistoryStore;
  readonly ui: HooksUi;
  readonly log: Log;
  readonly state: Memento;
  readonly expectedWrites: ExpectedWrites;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Test mode: nothing notes projects by itself (at activation, on folder changes), so only the test hooks decide who is asked. */
  readonly inTest: boolean;
}

/**
 * Asks once per project, remembers "Never" and "Yes" in workspace state, and applies "Yes". It watches the store: the
 * first time a project's storage root appears, whatever made it, the question comes.
 */
export class IgnoreQuestion implements Disposable {
  /** Projects asked since the window opened: "Not Now" and a dismissed question only silence the rest of the session. */
  private readonly askedThisSession = new Set<string>();
  /** Roots of projects that had no storage root when last looked at. Their question waits for the root to appear. */
  private readonly withoutStorage = new Set<string>();
  /** Counts `stop()` calls, so a look at the disk that started before one doesn't note anything after it. */
  private generation = 0;
  private readonly subscriptions: Disposable[];

  constructor(private readonly deps: IgnoreQuestionDeps) {
    this.subscriptions = [
      deps.store.onDidChange((change) => {
        // Most changes find nothing noted, so this costs nothing then.
        if (this.withoutStorage.size > 0) {
          void deps.track(this.askForNewStorage(change));
        }
      }),
      workspace.onDidChangeWorkspaceFolders(() => {
        if (!deps.inTest) {
          void deps.track(this.noteProjectsWithoutStorage());
        }
      }),
    ];
    if (!deps.inTest) {
      void deps.track(this.noteProjectsWithoutStorage());
    }
  }

  /** Notes the open projects whose storage root doesn't exist yet. Never throws. */
  async noteProjectsWithoutStorage(): Promise<void> {
    const generation = this.generation;
    try {
      for (const project of this.deps.store.projects()) {
        // `stop()` may have run while the disk was looked at: its forgetting wins.
        if (!(await this.hasStorage(project)) && generation === this.generation) {
          this.withoutStorage.add(project.root);
        }
      }
    } catch (error) {
      this.deps.log.error(`Couldn't look for the history folders of the projects: ${errorText(error)}`);
    }
  }

  /** Forgets the noted projects, so no question comes until they are noted again. For tests. */
  stop(): void {
    this.generation += 1;
    this.withoutStorage.clear();
  }

  /**
   * Asks about each noted project that `change` touches and that now has history: its storage root exists on disk, or
   * the store lists files for it (a store that keeps versions elsewhere, like the stand-in). Never throws.
   */
  private async askForNewStorage(change: HistoryChange): Promise<void> {
    try {
      const { store } = this.deps;
      const settings = readSettings();
      const touched = change.sourcePaths?.map((sourcePath) => store.projectFor(sourcePath)?.root);
      for (const root of [...this.withoutStorage]) {
        const project = store.projects().find((candidate) => candidate.root === root);
        if (project === undefined) {
          this.withoutStorage.delete(root);
          continue;
        }
        if ((touched !== undefined && !touched.includes(root)) || !(await this.hasHistory(project))) {
          continue;
        }
        // Dropped before the question shows. False when a parallel change got here first, which asked already.
        if (this.withoutStorage.delete(root)) {
          // Not awaited: the question can stay open for a long time.
          void this.deps.track(this.ask(project, settings));
        }
      }
    } catch (error) {
      this.deps.log.error(`Couldn't check the history folders of the projects: ${errorText(error)}`);
    }
  }

  /** Whether `project` has a storage root on disk or any file with versions. */
  private async hasHistory(project: ProjectInfo): Promise<boolean> {
    return (await this.hasStorage(project)) || (await this.deps.store.listFiles(project)).length > 0;
  }

  /** Whether the storage root of `project` exists. A folder that can't be looked at counts as missing. */
  private async hasStorage(project: ProjectInfo): Promise<boolean> {
    // The `project` mode root, not `store.locate`: a switch to that mode notes projects before the store writes there.
    return (await statPath(path.join(project.root, PROJECT_HISTORY_FOLDER)).catch(() => undefined)) !== undefined;
  }

  /** Whether the question could still be asked for `project`. */
  private canAsk(project: ProjectInfo, settings: Settings): boolean {
    return (
      settings.suggestIgnore &&
      this.deps.store.target.mode === 'project' &&
      !this.askedThisSession.has(project.root) &&
      !this.remembered(STATE_KEYS.ignoreQuestionNever).includes(project.root) &&
      !this.remembered(STATE_KEYS.ignoreQuestionAsked).includes(project.root)
    );
  }

  /** Asks about `project` unless an answer or an earlier question rules it out. Never throws. */
  async ask(project: ProjectInfo, settings: Settings): Promise<void> {
    if (!this.canAsk(project, settings)) {
      return;
    }
    // Marked before the question shows, so a second change in the meantime doesn't ask again.
    this.askedThisSession.add(project.root);
    try {
      const answer = await this.deps.ui.ask(`Keep .history out of git and search in ${project.name}?`, false, undefined, [YES, NOT_NOW, NEVER] as const);
      if (answer === YES) {
        // Recorded only when `.gitignore` took the rule: a refused edit must not claim the project is protected.
        if (await this.applyYes(project)) {
          await this.remember(STATE_KEYS.ignoreQuestionAsked, project.root);
        }
      } else if (answer === NEVER) {
        await this.remember(STATE_KEYS.ignoreQuestionNever, project.root);
      }
    } catch (error) {
      this.deps.log.error(`The ignore question for ${project.name} failed: ${errorText(error)}`);
    }
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  /** Forgets every answer and the session marks, and notes the projects without a storage root again. For tests. */
  async reset(): Promise<void> {
    this.askedThisSession.clear();
    await this.noteProjectsWithoutStorage();
    await this.deps.state.update(STATE_KEYS.ignoreQuestionNever, undefined);
    await this.deps.state.update(STATE_KEYS.ignoreQuestionAsked, undefined);
  }

  private remembered(key: string): readonly string[] {
    const value = this.deps.state.get<unknown>(key);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  }

  private async remember(key: string, root: string): Promise<void> {
    await this.deps.state.update(key, [...this.remembered(key), root]);
  }

  /**
   * Adds `.history/` to `.gitignore` and the history glob to the folder's search and watcher excludes. A failing step
   * doesn't stop the others. True when the `.gitignore` step worked.
   */
  private async applyYes(project: ProjectInfo): Promise<boolean> {
    let gitignoreUpdated = true;
    try {
      await this.addToGitignore(project);
    } catch (error) {
      gitignoreUpdated = false;
      this.deps.log.error(`Couldn't update .gitignore in ${project.name}: ${errorText(error)}`);
    }
    const folder = workspace.workspaceFolders?.find((candidate) => candidate.uri.fsPath === project.root);
    if (!folder) {
      return gitignoreUpdated;
    }
    for (const [section, key] of [
      ['search', 'exclude'],
      ['files', 'watcherExclude'],
    ] as const) {
      try {
        const config = workspace.getConfiguration(section, folder.uri);
        const current = config.inspect<Record<string, boolean>>(key)?.workspaceFolderValue ?? {};
        await config.update(key, { ...current, [HISTORY_EXCLUDE_GLOB]: true }, ConfigurationTarget.WorkspaceFolder);
      } catch (error) {
        this.deps.log.error(`Couldn't update ${section}.${key} in ${project.name}: ${errorText(error)}`);
      }
    }
    return gitignoreUpdated;
  }

  /**
   * Why the project's `.gitignore` must not be edited, or undefined when it is a regular file or isn't there. Reading and
   * writing follow a link, so a link (to a file outside the project, or to nothing) would be edited at its target.
   */
  private async gitignoreProblem(root: string, file: string): Promise<string | undefined> {
    const stat = await statPath(file);
    if (stat === undefined) {
      // Some hosts report a link to nothing as missing. The folder's listing still shows the link itself.
      const entries = await workspace.fs.readDirectory(Uri.file(root));
      return entries.some(([name]) => name === GITIGNORE) ? 'it is a link to nothing' : undefined;
    }
    if ((stat.type & FileType.SymbolicLink) !== 0) {
      return 'it is a link';
    }
    return (stat.type & FileType.File) === 0 ? 'it is not a file' : undefined;
  }

  private async addToGitignore(project: ProjectInfo): Promise<void> {
    const file = path.join(project.root, GITIGNORE);
    const problem = await this.gitignoreProblem(project.root, file);
    if (problem !== undefined) {
      throw new Error(`${problem}, so it was left alone`);
    }
    const uri = Uri.file(file);
    const existing = await workspace.fs.readFile(uri).then(
      (bytes) => new TextDecoder().decode(bytes),
      (error: unknown) => {
        if (isFileNotFound(error)) {
          return undefined;
        }
        throw error;
      },
    );
    const updated = withHistoryIgnored(existing);
    if (updated === undefined) {
      return;
    }
    this.deps.expectedWrites.expect(file, Date.now());
    await workspace.fs.writeFile(uri, new TextEncoder().encode(updated));
  }
}
