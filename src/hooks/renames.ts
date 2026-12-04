// Renames in VS Code: the history of a renamed or moved file follows it.
import { workspace, type Disposable, type Uri } from 'vscode';
import type { HistoryStore, Log } from '../contracts';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import { readSettings } from '../shared/settings';
import { errorText } from './errorText';

/** What rename handling needs from the rest of section B. */
export interface RenamesDeps {
  readonly store: HistoryStore;
  readonly log: Log;
  readonly expectedWrites: ExpectedWrites;
  /** Makes `idle()` wait for `work`. */
  track<T>(work: Promise<T>): Promise<T>;
}

/** Listens to `onWillRenameFiles` and `onDidRenameFiles` and calls `store.moveHistory` for `file:` URIs. */
export class Renames implements Disposable {
  private readonly subscriptions: Disposable[];

  constructor(private readonly deps: RenamesDeps) {
    this.subscriptions = [
      // The new path (and everything under a renamed folder) is written by the rename, not by another program, so the disk watcher must not take it for a change.
      workspace.onWillRenameFiles((event) => {
        for (const file of event.files) {
          if (file.newUri.scheme === 'file') {
            this.deps.expectedWrites.expectUnder(file.newUri.fsPath, Date.now());
          }
        }
      }),
      workspace.onDidRenameFiles((event) => {
        const moves = event.files.filter((file) => isFile(file.oldUri) && isFile(file.newUri));
        if (moves.length === 0) {
          return;
        }
        const trackRenames = readSettings().trackRenames;
        for (const file of moves) {
          this.deps.expectedWrites.expectUnder(file.newUri.fsPath, Date.now());
        }
        if (trackRenames) {
          void this.deps.track(this.moveAll(moves.map((file) => [file.oldUri.fsPath, file.newUri.fsPath] as const)));
        }
      }),
    ];
  }

  /** Moves the history one rename after the other, so a rename inside a renamed folder sees the earlier move. */
  private async moveAll(moves: readonly (readonly [string, string])[]): Promise<void> {
    for (const [oldPath, newPath] of moves) {
      try {
        await this.deps.store.moveHistory(oldPath, newPath);
      } catch (error) {
        this.deps.log.error(`Couldn't move the history of ${oldPath} to ${newPath}: ${errorText(error)}`);
      }
    }
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

function isFile(uri: Uri): boolean {
  return uri.scheme === 'file';
}
