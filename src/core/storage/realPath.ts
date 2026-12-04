// Resolving symbolic links in a path, for the adapters of the file system port that sit on Node's `fs`.
import type { PlatformPath } from 'node:path';

/**
 * The real path of `target` through `realpath` (Node's `fs.promises.realpath`). When the path doesn't exist, the
 * nearest parent that does is resolved and the missing names are appended, so a new path under a link still shows where
 * it would land. Returns `target` when nothing in it can be resolved.
 */
export async function resolveRealPath(target: string, path: PlatformPath, realpath: (path: string) => Promise<string>): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return target;
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}
