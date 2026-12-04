// The version picked with Select for Compare, and the context key that shows Compare with Selected in menus.
import { commands, type Disposable } from 'vscode';
import { CONTEXT_KEYS } from '../constants';
import type { HistoryStore, Log } from '../contracts';
import type { CompareSelection } from '../commands';
import type { Version } from '../model';
import { errorText } from './errorText';

/** Holds the pick and clears it when that version is deleted. */
export class CompareSelectionState implements CompareSelection, Disposable {
  private picked: Version | undefined;
  private readonly subscription: Disposable;

  constructor(
    private readonly store: HistoryStore,
    private readonly log: Log,
  ) {
    this.setContext(false);
    this.subscription = store.onDidChange(() => {
      void this.dropIfDeleted().catch((error: unknown) => this.log.warn(`Couldn't check the version picked for compare: ${errorText(error)}`));
    });
  }

  get(): Version | undefined {
    return this.picked;
  }

  set(version: Version | undefined): void {
    this.picked = version;
    this.setContext(version !== undefined);
  }

  /**
   * Clears the pick when its version is gone. The store may report one change twice, and the pick may change while
   * the check runs, so this looks at the same version before and after and clears only that one.
   */
  private async dropIfDeleted(): Promise<void> {
    const checked = this.picked;
    if (!checked) {
      return;
    }
    if ((await this.store.versionAt(checked.versionPath)) === undefined && this.picked === checked) {
      this.set(undefined);
    }
  }

  private setContext(value: boolean): void {
    void Promise.resolve(commands.executeCommand('setContext', CONTEXT_KEYS.hasSelectedForCompare, value)).catch((error: unknown) =>
      this.log.warn(`Couldn't set the compare context: ${errorText(error)}`),
    );
  }

  dispose(): void {
    this.subscription.dispose();
  }
}
