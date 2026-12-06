// The read-only `historykeeper:` documents: a version's bytes as text, refreshed when the version changes.
import { EventEmitter, workspace, type Disposable, type TextDocumentContentProvider, type Uri } from 'vscode';
import { HISTORY_SCHEME } from '../constants';
import type { HistoryStore, Log } from '../contracts';
import { displayText } from '../core/rules/encoding';
import { errorText } from '../hooks/errorText';
import { versionPathOf } from '../shared/historyUri';

/** Serves `historykeeper:` URIs from the store. VS Code opens provider documents read-only. */
export class HistoryDocuments implements TextDocumentContentProvider, Disposable {
  private readonly changes = new EventEmitter<Uri>();
  private readonly subscriptions: Disposable[];
  readonly onDidChange = this.changes.event;

  constructor(
    private readonly store: HistoryStore,
    private readonly log: Log,
  ) {
    this.subscriptions = [
      this.changes,
      workspace.registerTextDocumentContentProvider(HISTORY_SCHEME, this),
      store.onDidChange((change) => {
        void this.refresh(change.sourcePaths).catch((error: unknown) => this.log.warn(`Couldn't refresh history documents: ${errorText(error)}`));
      }),
    ];
  }

  /** The text of the version `uri` points to. */
  async provideTextDocumentContent(uri: Uri): Promise<string> {
    const versionPath = versionPathOf(uri);
    const version = versionPath === undefined ? undefined : await this.store.versionAt(versionPath);
    if (!version) {
      throw new Error('This version no longer exists.');
    }
    const bytes = await this.store.readVersion(version);
    // Bytes that aren't lossless in a known encoding still open, with replacement characters: this text is for reading
    // only, and restore decides on its own whether the bytes are safe to write back.
    return displayText(bytes);
  }

  /**
   * Tells VS Code to read again every open history document whose source file is in `sourcePaths`, or all of them when
   * nothing is named. The store may report one write twice, so this must stay harmless when repeated.
   */
  private async refresh(sourcePaths: readonly string[] | undefined): Promise<void> {
    for (const document of workspace.textDocuments) {
      const versionPath = versionPathOf(document.uri);
      if (versionPath === undefined) {
        continue;
      }
      if (sourcePaths === undefined) {
        this.changes.fire(document.uri);
        continue;
      }
      const version = await this.store.versionAt(versionPath);
      // A deleted version has no new text to show: the open document keeps its last content.
      if (version && sourcePaths.includes(version.sourcePath)) {
        this.changes.fire(document.uri);
      }
    }
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}
