// A guard around the file system port that keeps storage inside the physical folder of each storage root. A link inside
// a root that leads out of it would send a write, a delete or a read into somebody else's files, so every call on a path
// in a root is checked by real path first. A link at or above a root is a configured alias: the root's own real path is
// the boundary, so it stays allowed. Paths outside every root (source files) pass through.
import type { PlatformPath } from 'node:path';
import type { Log } from '../../contracts';
import type { EntryStat, HistoryFileSystem, ListedEntryType } from './fileSystem';
import { isInside } from './layout';

/** What the guard needs besides the port it wraps. */
export interface BoundaryDeps {
  readonly fs: HistoryFileSystem;
  readonly path: PlatformPath;
  readonly log: Log;
  /** The storage roots in use, as lexical paths. Read once per operation (see `begin`). */
  roots(): readonly string[];
  /** The paths already warned about, when the guard shares them with another (a storage count warns once per session, as the store does). */
  readonly warned?: Set<string>;
}

/** A path that can't be used: the folder or file at fault, the root it is in, and where it really is (undefined when it can't be resolved). */
interface Refusal {
  readonly path: string;
  readonly root: string;
  readonly real: string | undefined;
}

type Action = 'read' | 'write' | 'delete' | 'list' | 'move';

/**
 * The port, with every path in a storage root checked against that root's real path. Refused calls never reach the
 * wrapped port: writes and moves throw, reads throw or find nothing, deletes do nothing, and a folder that escapes lists
 * as empty. Each refused folder or file is logged once per session.
 *
 * Real paths are resolved once per distinct path between two calls of `begin`, which the core makes at the start of
 * every operation: a save lists, reads, writes and purges in one folder and resolves it once.
 */
export class BoundaryFileSystem implements HistoryFileSystem {
  private readonly warned: Set<string>;
  private folderVerdicts = new Map<string, Promise<Refusal | undefined>>();
  private rootPaths = new Map<string, Promise<string>>();
  private rootList: readonly string[] | undefined;
  /** Paths that a listing showed as plain files since `begin`. */
  private plainFiles = new Set<string>();

  constructor(private readonly deps: BoundaryDeps) {
    this.warned = deps.warned ?? new Set();
  }

  /** Starts an operation: forgets what was resolved before, because links may have changed since. */
  begin(): void {
    this.folderVerdicts = new Map();
    this.rootPaths = new Map();
    this.rootList = undefined;
    this.plainFiles = new Set();
  }

  async stat(path: string): Promise<EntryStat | undefined> {
    return (await this.refusal(path, true, 'read')) === undefined ? this.deps.fs.stat(path) : undefined;
  }

  async readFile(path: string): Promise<Uint8Array> {
    await this.assertInside(path, true, 'read');
    return this.deps.fs.readFile(path);
  }

  async readFileUpTo(path: string, limit: number): Promise<Uint8Array> {
    await this.assertInside(path, true, 'read');
    return this.deps.fs.readFileUpTo(path, limit);
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    await this.assertInside(path, true, 'write');
    return this.deps.fs.writeFile(path, data);
  }

  async rename(from: string, to: string, overwrite?: boolean): Promise<void> {
    // A link at either end moves as itself, so only the folders around them count.
    await this.assertInside(from, false, 'move');
    await this.assertInside(to, false, 'move');
    return overwrite === undefined ? this.deps.fs.rename(from, to) : this.deps.fs.rename(from, to, overwrite);
  }

  async deleteFile(path: string): Promise<void> {
    if ((await this.refusal(path, false, 'delete')) === undefined) {
      await this.deps.fs.deleteFile(path);
    }
  }

  async deleteEmptyFolder(path: string): Promise<void> {
    if ((await this.refusal(path, false, 'delete')) === undefined) {
      await this.deps.fs.deleteEmptyFolder(path);
    }
  }

  async readDirectory(path: string): Promise<readonly (readonly [string, ListedEntryType])[]> {
    if ((await this.refusal(path, true, 'list')) !== undefined) {
      return [];
    }
    const entries = await this.deps.fs.readDirectory(path);
    // Nothing in the listing is resolved: a `file` is a real file, and a link to a file or to a folder lists as a link of
    // its own, which is never read, written or followed (a move renames it as itself). So reading a listed file needs
    // only its folder checked, not one real path per file.
    for (const [name, type] of entries) {
      if (type === 'file') {
        this.plainFiles.add(this.deps.path.join(path, name));
      }
    }
    return entries;
  }

  async createDirectory(path: string): Promise<void> {
    await this.assertInside(path, true, 'write');
    return this.deps.fs.createDirectory(path);
  }

  realPath(path: string): Promise<string> {
    return this.deps.fs.realPath(path);
  }

  async syncFile(path: string): Promise<void> {
    await this.assertInside(path, true, 'write');
    return this.deps.fs.syncFile(path);
  }

  async syncFolder(path: string): Promise<void> {
    await this.assertInside(path, true, 'write');
    return this.deps.fs.syncFolder(path);
  }

  async linkNew(existing: string, newPath: string): Promise<void> {
    // Neither end is followed at its last name, so only the folders around them count, as for a rename.
    await this.assertInside(existing, false, 'move');
    await this.assertInside(newPath, false, 'move');
    return this.deps.fs.linkNew(existing, newPath);
  }

  async createNew(path: string, data: Uint8Array): Promise<void> {
    // A link at the name makes the create fail, so only the folders above it count.
    await this.assertInside(path, false, 'write');
    return this.deps.fs.createNew(path, data);
  }

  /** Throws the refusal's text when `path` leaves its root. */
  private async assertInside(path: string, followLeaf: boolean, action: Action): Promise<void> {
    const refusal = await this.refusal(path, followLeaf, action);
    if (refusal !== undefined) {
      throw new Error(refusalText(action, refusal));
    }
  }

  /**
   * Why `path` is refused, or undefined when it may be used. With `followLeaf`, the path itself is resolved, so a link
   * at the end counts; without it only the folders above the path are, because the call acts on a link as itself.
   */
  private async refusal(path: string, followLeaf: boolean, action: Action): Promise<Refusal | undefined> {
    const root = this.rootOf(this.currentRoots(), path);
    if (root === undefined || path === root) {
      return undefined;
    }
    // A file that a listing of this operation showed as a file is no link: only the folders above it count.
    const refusal = await this.folderRefusal(followLeaf && !this.plainFiles.has(path) ? path : this.deps.path.dirname(path), root);
    if (refusal !== undefined && !this.warned.has(refusal.path)) {
      this.warned.add(refusal.path);
      // The messages are literals here, not built by `refusalText`, so the README's Output channel table can be checked
      // against them.
      if (refusal.real === undefined) {
        this.deps.log.warn(`Refused to ${action} ${refusal.path}: it can't be resolved, so it isn't known where it leads.`);
      } else {
        this.deps.log.warn(`Refused to ${action} ${refusal.path}: it resolves to ${refusal.real}, outside the storage root ${refusal.root}.`);
      }
    }
    return refusal;
  }

  /** The roots in use, read once per operation. */
  private currentRoots(): readonly string[] {
    this.rootList ??= this.deps.roots();
    return this.rootList;
  }

  /** The innermost root that holds `path`, or undefined when none does. */
  private rootOf(roots: readonly string[], path: string): string | undefined {
    let best: string | undefined;
    for (const root of roots) {
      if (isInside(path, root, this.deps.path) && (best === undefined || root.length > best.length)) {
        best = root;
      }
    }
    return best;
  }

  /**
   * The first path on the way from `root` to `target` that resolves outside the root's real path. The path above is
   * settled first, so a refused folder is the one reported, and what is inside it is refused without being resolved.
   */
  private folderRefusal(target: string, root: string): Promise<Refusal | undefined> {
    const known = this.folderVerdicts.get(target);
    if (known !== undefined) {
      return known;
    }
    const verdict = this.resolveFolder(target, root);
    this.folderVerdicts.set(target, verdict);
    return verdict;
  }

  private async resolveFolder(target: string, root: string): Promise<Refusal | undefined> {
    if (target === root || !isInside(target, root, this.deps.path)) {
      return undefined;
    }
    const above = await this.folderRefusal(this.deps.path.dirname(target), root);
    if (above !== undefined) {
      return above;
    }
    let real: string;
    try {
      real = await this.deps.fs.realPath(target);
    } catch {
      // Something is at the path but where it leads is unknown (a dangling link, a loop), so a write could land anywhere.
      return { path: target, root, real: undefined };
    }
    let realRoot: string;
    try {
      realRoot = await this.realRoot(root);
    } catch {
      // A root that can't be resolved (a `.history` that is a dangling link) has no boundary to check against.
      return { path: root, root, real: undefined };
    }
    return isInside(real, realRoot, this.deps.path) ? undefined : { path: target, root, real };
  }

  /** The real path of a root, resolved once per operation. A root that doesn't exist yet resolves through its parent. */
  private realRoot(root: string): Promise<string> {
    let real = this.rootPaths.get(root);
    if (real === undefined) {
      real = this.deps.fs.realPath(root);
      this.rootPaths.set(root, real);
    }
    return real;
  }
}

/** The error a refused write, read or move throws. The same words as the warning `refusal` logs. */
function refusalText(action: Action, refusal: Refusal): string {
  if (refusal.real === undefined) {
    return `Refused to ${action} ${refusal.path}: it can't be resolved, so it isn't known where it leads.`;
  }
  return `Refused to ${action} ${refusal.path}: it resolves to ${refusal.real}, outside the storage root ${refusal.root}.`;
}
