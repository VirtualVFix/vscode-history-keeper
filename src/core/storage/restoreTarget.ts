// Which version Restore writes: the one the user was asked about, or a copy of the very same bytes, or nothing.
// Restore reads the picked version before its question and keeps only its identity (path, size and CRC-32). After the
// answer the version may have moved (a sweep or a storage move) or been replaced by another revision of the same name.
// A candidate counts only when the bytes read from it match the identity, and those bytes are what gets written.
import type { ContentIdentity } from '../../contracts';
import { crc32 } from '../archive/crc32';

/** What Restore knows of the picked version: where it was, and the size and CRC-32 of its bytes. */
export interface PickedIdentity extends ContentIdentity {
  /** The `versionPath` the user picked the version from. */
  readonly versionPath: string;
}

/** A version that holds the picked bytes, with those bytes as they were read for the check. */
export interface ResolvedRestore<V> {
  readonly version: V;
  readonly bytes: Uint8Array;
}

/** One way to find candidates, tried only when the earlier ways found no match. */
export type CandidateStep<V> = () => Promise<readonly V[]>;

/** The identity of the version at `versionPath` that holds `bytes`. */
export function identityOf(versionPath: string, bytes: Uint8Array): PickedIdentity {
  return { versionPath, size: bytes.byteLength, crc32: crc32(bytes) };
}

/** Whether `bytes` have the size and CRC-32 of `identity`. */
export function matchesIdentity(bytes: Uint8Array, identity: ContentIdentity): boolean {
  return bytes.byteLength === identity.size && crc32(bytes) === identity.crc32;
}

/**
 * The first candidate, in the order of the `steps` and of each step's list, whose bytes match `identity`. A version is
 * read once, whatever the number of steps that name it. A candidate that can't be read is skipped: it is gone, and
 * nothing is written in its place. Undefined when none matches: Restore then writes nothing.
 */
export async function resolveRestoreTarget<V extends { readonly versionPath: string }>(
  identity: PickedIdentity,
  steps: readonly CandidateStep<V>[],
  read: (version: V) => Promise<Uint8Array>,
): Promise<ResolvedRestore<V> | undefined> {
  const tried = new Set<string>();
  for (const step of steps) {
    for (const version of await step()) {
      if (tried.has(version.versionPath)) {
        continue;
      }
      tried.add(version.versionPath);
      const bytes = await readOrUndefined(version, read);
      if (bytes !== undefined && matchesIdentity(bytes, identity)) {
        return { version, bytes };
      }
    }
  }
  return undefined;
}

/** The bytes of `version`, or undefined when they can't be read. */
async function readOrUndefined<V>(version: V, read: (version: V) => Promise<Uint8Array>): Promise<Uint8Array | undefined> {
  try {
    return await read(version);
  } catch {
    return undefined;
  }
}
