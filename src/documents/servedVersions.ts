// HK-48: what a `historykeeper:` document was served, and the version a document stands for. No `vscode` import.
import type { ContentIdentity, HistoryStore } from '../contracts';
import type { Version } from '../model';
import { mayServeMoved, signatureOf } from './servedBytes';

/** How many documents' served bytes are remembered. */
const MAX_SERVED = 500;

/** Why a version is looked up for a document: to serve its text, or to run a command on it. */
export type DocumentPurpose = 'serve' | 'command';

/** The size and CRC-32 of the bytes last served per `historykeeper:` URI, for the newest `MAX_SERVED` URIs. */
export class ServedVersions {
  /** Oldest first: a `Map` keeps insertion order, and a URI served again is inserted again. */
  private readonly served = new Map<string, ContentIdentity>();

  /** Remembers the identity of `bytes` as served for `uri`, and drops the oldest URI beyond the limit. */
  remember(uri: string, bytes: Uint8Array): void {
    this.served.delete(uri);
    this.served.set(uri, signatureOf(bytes));
    for (const oldest of this.served.keys()) {
      if (this.served.size <= MAX_SERVED) {
        break;
      }
      this.served.delete(oldest);
    }
  }

  /** The identity of the bytes served for `uri` last, or undefined when none were served or the URI was dropped. */
  servedFor(uri: string): ContentIdentity | undefined {
    return this.served.get(uri);
  }
}

/**
 * The version a document stands for: the one at its path, else the archived version that plain file became (the sweep
 * or migration moved it). The provider serves what is at the path, and takes the moved one on trust while it served
 * nothing for the document yet, as for an editor restored after a reload. A command takes a version only when it holds
 * the bytes the document showed, so a different same-name revision is never taken for it: not one in the archive, and
 * not a new version that took the old path after the sweep.
 */
export async function versionOfDocument(
  store: Pick<HistoryStore, 'versionAt' | 'versionMovedFrom' | 'readVersion'>,
  served: ServedVersions,
  uri: string,
  versionPath: string,
  purpose: DocumentPurpose,
): Promise<Version | undefined> {
  const expected = served.servedFor(uri);
  const version = await store.versionAt(versionPath);
  if (version !== undefined && (purpose === 'serve' || expected === undefined || (await holds(store, version, expected)))) {
    return version;
  }
  if (expected === undefined && purpose === 'command') {
    return undefined;
  }
  const moved = await store.versionMovedFrom(versionPath, expected);
  if (moved === undefined || purpose === 'serve' || expected === undefined) {
    return moved;
  }
  // A store that doesn't look at `expected` may hand back another revision of the name: a command checks the bytes itself.
  return (await holds(store, moved, expected)) ? moved : undefined;
}

/** Whether `version` holds the bytes `expected` describes. */
async function holds(store: Pick<HistoryStore, 'readVersion'>, version: Version, expected: ContentIdentity): Promise<boolean> {
  return mayServeMoved(expected, signatureOf(await store.readVersion(version)));
}
