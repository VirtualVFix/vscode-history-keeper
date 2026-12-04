// The ignore question: the first time a project gets its `.history`, offer to keep it out of git and search.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ConfigurationTarget, workspace, type Memento } from 'vscode';
import { STATE_KEYS } from '../constants';
import type { HistoryStore, Log } from '../contracts';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { HISTORY_EXCLUDE_GLOB, withHistoryIgnored } from '../core/rules/gitignore';
import type { ProjectInfo, Settings } from '../model';
import { errorText } from './errorText';
import type { HooksUi } from './ui';

const YES = 'Yes';
const NOT_NOW = 'Not Now';
const NEVER = 'Never for This Project';

/** What the question needs from the rest of section B. */
export interface IgnoreQuestionDeps {
  readonly store: HistoryStore;
  readonly ui: HooksUi;
  readonly log: Log;
  readonly state: Memento;
  readonly expectedWrites: ExpectedWrites;
}

/** Asks once per project, remembers "Never" and "Yes" in workspace state, and applies "Yes". */
export class IgnoreQuestion {
  /** Projects asked since the window opened: "Not Now" and a dismissed question only silence the rest of the session. */
  private readonly askedThisSession = new Set<string>();

  constructor(private readonly deps: IgnoreQuestionDeps) {}

  /** Whether the question could still be asked for `project`. Cheap, so a save can check before it looks at the disk. */
  canAsk(project: ProjectInfo, settings: Settings): boolean {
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
    // Marked before the question shows, so a second save in the meantime doesn't ask again.
    this.askedThisSession.add(project.root);
    try {
      const answer = await this.deps.ui.ask(`Keep .history out of git and search in ${project.name}?`, false, undefined, [YES, NOT_NOW, NEVER] as const);
      if (answer === YES) {
        await this.remember(STATE_KEYS.ignoreQuestionAsked, project.root);
        await this.applyYes(project);
      } else if (answer === NEVER) {
        await this.remember(STATE_KEYS.ignoreQuestionNever, project.root);
      }
    } catch (error) {
      this.deps.log.error(`The ignore question for ${project.name} failed: ${errorText(error)}`);
    }
  }

  /** Forgets every answer and the session marks. For tests. */
  async reset(): Promise<void> {
    this.askedThisSession.clear();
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

  /** Adds `.history/` to `.gitignore` and the history glob to the folder's search and watcher excludes. A failing step doesn't stop the others. */
  private async applyYes(project: ProjectInfo): Promise<void> {
    try {
      await this.addToGitignore(project);
    } catch (error) {
      this.deps.log.error(`Couldn't update .gitignore in ${project.name}: ${errorText(error)}`);
    }
    const folder = workspace.workspaceFolders?.find((candidate) => candidate.uri.fsPath === project.root);
    if (!folder) {
      return;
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
  }

  private async addToGitignore(project: ProjectInfo): Promise<void> {
    const file = path.join(project.root, '.gitignore');
    const existing = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    });
    const updated = withHistoryIgnored(existing);
    if (updated === undefined) {
      return;
    }
    this.deps.expectedWrites.expect(file, Date.now());
    await fs.writeFile(file, updated);
  }
}
