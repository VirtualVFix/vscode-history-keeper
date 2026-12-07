// The read-only `historykeeper:` documents: a version's bytes as text, refreshed when the version changes.
import { EventEmitter, workspace, type Disposable, type TextDocumentContentProvider, type Uri } from 'vscode';
import { HISTORY_SCHEME } from '../constants';
import type { HistoryStore, Log } from '../contracts';
import { displayText } from '../core/rules/encoding';
import { errorText } from '../hooks/errorText';
import { versionPathOf } from '../shared/historyUri';
import { mayServeMoved, signatureOf, type BytesSignature } from './servedBytes';

/** How many documents' served bytes are remembered. */
const MAX_SERVED = 500;

/** Serves `historykeeper:` URIs from the store. VS Code opens provider documents read-only. */
export class HistoryDocuments implements TextDocumentContentProvider, Disposable {
  private readonly changes = new EventEmitter<Uri>();
  /** What each document was last served, by URI. */
  private readonly served = new Map<string, BytesSignature>();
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
    const bytes = versionPath === undefined ? undefined : await this.bytesAt(uri, versionPath);
    if (bytes === undefined) {
      throw new Error('This version no longer exists.');
    }
    this.remember(uri, bytes);
    // Bytes that aren't lossless in a known encoding still open, with replacement characters: this text is for reading
    // only, and restore decides on its own whether the bytes are safe to write back.
    return displayText(bytes);
  }

  /** The bytes of the version at `versionPath`, or of the archived version it became since; undefined when neither is there. */
  private async bytesAt(uri: Uri, versionPath: string): Promise<Uint8Array | undefined> {
    const version = await this.store.versionAt(versionPath);
    return version ? this.store.readVersion(version) : this.bytesOfMovedVersion(uri, versionPath);
  }

  /**
   * The bytes of the archived version that the plain file at `versionPath` became, when an editor still holds its URI
   * (the sweep or migration moved the file into an archive). Only when they are what this document showed before, or
   * when it showed nothing yet (an editor restored after a reload): another version is never shown in its place.
   */
  private async bytesOfMovedVersion(uri: Uri, versionPath: string): Promise<Uint8Array | undefined> {
    const moved = await this.store.versionMovedFrom(versionPath);
    if (!moved) {
      return undefined;
    }
    const bytes = await this.store.readVersion(moved);
    return mayServeMoved(this.served.get(uri.toString()), signatureOf(bytes)) ? bytes : undefined;
  }

  /** Remembers the size and CRC-32 of the bytes served for `uri`, for `bytesOfMovedVersion`. Only the last `MAX_SERVED` URIs are kept. */
  private remember(uri: Uri, bytes: Uint8Array): void {
    const key = uri.toString();
    this.served.delete(key);
    this.served.set(key, signatureOf(bytes));
    for (const oldest of this.served.keys()) {
      if (this.served.size <= MAX_SERVED) {
        break;
      }
      this.served.delete(oldest);
    }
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
