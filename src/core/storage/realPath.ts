// Resolving symbolic links in a path, for the adapters of the file system port that sit on Node's `fs`.
import type { PlatformPath } from 'node:path';

/** Thrown when a part of a path exists but its real path can't be told: a link loop, a dangling link, a denied lookup. */
export class UnresolvedPathError extends Error {
  /** The path, or the part of it, that can't be resolved. */
  readonly unresolvedPath: string;

  constructor(unresolvedPath: string, cause?: unknown) {
    super(`The real path of ${unresolvedPath} can't be resolved.`, { cause });
    this.name = 'UnresolvedPathError';
    this.unresolvedPath = unresolvedPath;
  }
}

/** Whether `error` says there is nothing at the path, or that a part of it is no folder. */
function isMissingName(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** What the probe (Node's `fs.promises.lstat`) says about an entry: only whether it is a symbolic link. */
export interface EntryProbe {
  isSymbolicLink(): boolean;
}

/**
 * What the probe says of `current`: a symbolic link, a plain entry, or nothing there (a missing name). Any other failure
 * of the probe, like a denied lookup, leaves the entry unknown and throws.
 */
async function probeEntry(current: string, lstat: (path: string) => Promise<EntryProbe>): Promise<'link' | 'plain' | 'missing'> {
  try {
    return (await lstat(current)).isSymbolicLink() ? 'link' : 'plain';
  } catch (error) {
    if (isMissingName(error)) {
      return 'missing';
    }
    throw new UnresolvedPathError(current, error);
  }
}

/**
 * The real path of the link at `current` that the first `realpath` missed with a missing name. It is looked up once more,
 * in case the link appeared between the two calls; a link that still doesn't resolve is dangling and throws.
 */
async function resolveLink(current: string, realpath: (path: string) => Promise<string>): Promise<string> {
  try {
    return await realpath(current);
  } catch (error) {
    throw new UnresolvedPathError(current, error);
  }
}

/**
 * The real path of `target` through `realpath` (Node's `fs.promises.realpath`). When the path doesn't exist, the
 * nearest parent that does is resolved and the missing names are appended, so a new path under a link still shows where
 * it would land. Returns `target` when every part of it is genuinely missing, even the root.
 *
 * A part that exists but can't be resolved is no missing name: where the new path would land is unknown, so this throws
 * an `UnresolvedPathError`. With `lstat` (Node's `fs.promises.lstat`, which doesn't follow a link at the end) only a link
 * that doesn't resolve counts: a dangling link, or a loop. The real path of an entry that is no link is its parent's real
 * path plus its name, whatever made `realpath` fail on it (a folder another save creates or prunes between the two calls,
 * a denied lookup of the entry itself), so it falls through to the parent like a missing name. A probe that fails with
 * anything but a missing name leaves the entry unknown and throws. Without `lstat` a dangling link can't be told from a
 * missing name, and any failure but a missing name throws.
 */
export async function resolveRealPath(
  target: string,
  path: PlatformPath,
  realpath: (path: string) => Promise<string>,
  lstat?: (path: string) => Promise<EntryProbe>,
): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing);
    } catch (error) {
      if (lstat === undefined) {
        if (!isMissingName(error)) {
          throw new UnresolvedPathError(current, error);
        }
      } else if ((await probeEntry(current, lstat)) === 'link') {
        // A link that doesn't resolve: dangling, a loop or denied. Only a missing name may be a link that just appeared.
        if (!isMissingName(error)) {
          throw new UnresolvedPathError(current, error);
        }
        return path.join(await resolveLink(current, realpath), ...missing);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return target;
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}
