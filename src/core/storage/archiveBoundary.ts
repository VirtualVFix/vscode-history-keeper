// The archive port behind the same boundary as the file port (HK-08): an archive, its lock, a staged lock, a temp file or a
// damaged copy must sit directly in a storage root the store allows, and that root's real path must resolve. A link at the
// root is a configured alias, so where it leads is the boundary. A link at an archive's own name is the port's business:
// it never follows a leaf.
import type { PlatformPath } from 'node:path';
import type { Log } from '../../contracts';
import { ArchiveError, type ArchiveFiles, type ArchiveHandle, type FileStamp } from '../archive/ports';
import type { HistoryFileSystem } from './fileSystem';
import { isInside } from './layout';

/** What the guard needs besides the port it wraps. */
export interface ArchiveGuardDeps {
  readonly files: ArchiveFiles;
  /** Resolves the real path of a root. */
  readonly fs: Pick<HistoryFileSystem, 'realPath'>;
  readonly path: PlatformPath;
  readonly log: Log;
  /** The storage roots the file guard allows, as lexical paths. Read on every call. */
  roots(): readonly string[];
  /** The paths already warned about, when the guard shares them with another (a storage count warns once per session, as the store does). */
  readonly warned?: Set<string>;
}

/** How the name of a lock file ends. */
const LOCK_SUFFIX = '.hk-lock';
/** How the name of a staged lock file ends. */
const STALE_SUFFIX = '.hk-stale';

/** Whether `target` is `<lock>.<token>.hk-stale`, with a token that is a name and no path (no separator). */
function isStagedName(target: string, lock: string): boolean {
  if (!target.startsWith(`${lock}.`) || !target.endsWith(STALE_SUFFIX)) {
    return false;
  }
  const token = target.slice(lock.length + 1, target.length - STALE_SUFFIX.length);
  return token.length > 0 && !token.includes('/') && !token.includes('\\');
}

/** What a call does, for the refusal's words: the same ones the file guard uses. */
type Action = 'read' | 'write' | 'delete' | 'list' | 'move';

/**
 * The archive port with every path checked first. A refused call never reaches the wrapped port: it rejects with an
 * `ArchiveError` of kind `io`, and logs the same kind of line as the file guard, once per path.
 */
export class GuardedArchiveFiles implements ArchiveFiles {
  private readonly warned: Set<string>;
  private resolved = new Map<string, Promise<boolean>>();
  /** The lock files this guard created and has not moved aside since: the locks this window holds right now. */
  private readonly heldLocks = new Set<string>();
  /**
   * The staged names of locks being released, until their unlink, each with the lock path it came from: a release that finds
   * another window's lock under our name puts it back there, and that one path is allowed while the staged file is. Undefined
   * once the put-back was tried (done or failed) or the read of the staged file failed, so the lock path is never let through
   * for good.
   */
  private readonly releasing = new Map<string, string | undefined>();

  constructor(private readonly deps: ArchiveGuardDeps) {
    this.warned = deps.warned ?? new Set();
  }

  /** Starts an operation: forgets which roots resolved, because links may have changed since. */
  begin(): void {
    this.resolved = new Map();
  }

  async openRead(path: string): Promise<ArchiveHandle | undefined> {
    await this.allow(path, 'read');
    return this.deps.files.openRead(path);
  }

  async openWrite(path: string): Promise<ArchiveHandle> {
    await this.allow(path, 'write');
    return this.deps.files.openWrite(path);
  }

  async createExclusive(path: string, data?: Uint8Array): Promise<ArchiveHandle> {
    await this.allow(path, 'write');
    const handle = await this.deps.files.createExclusive(path, data);
    if (path.endsWith(LOCK_SUFFIX)) {
      this.heldLocks.add(path);
    }
    return handle;
  }

  async stamp(path: string): Promise<FileStamp | undefined> {
    await this.allow(path, 'read');
    return this.deps.files.stamp(path);
  }

  async readSmall(path: string, max: number): Promise<Uint8Array | undefined> {
    await this.allow(path, 'read');
    try {
      return await this.deps.files.readSmall(path, max);
    } catch (error) {
      // The release can't read the staged file, so it never puts it back: the lock path it came from is not let through.
      if (this.releasing.has(path)) {
        this.releasing.set(path, undefined);
      }
      throw error;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await this.allow(from, 'move');
    await this.allow(to, 'move');
    // A lock of ours moved aside is a release under way (or over, when the move fails): it is no live lock any more, and the
    // staged file stays allowed until its unlink.
    const ours = this.heldLocks.delete(from);
    // A staged name moved back to its lock is over: the file is no longer staged.
    this.releasing.delete(from);
    await this.deps.files.rename(from, to);
    if (ours) {
      this.releasing.set(to, from);
    }
  }

  async link(existing: string, newPath: string): Promise<void> {
    await this.allow(existing, 'move');
    await this.allow(newPath, 'move');
    try {
      await this.deps.files.link(existing, newPath);
    } finally {
      // The put-back is over, done or failed: the lock path is not let through any more. The staged name stays until its unlink.
      if (this.releasing.get(existing) === newPath) {
        this.releasing.set(existing, undefined);
      }
    }
  }

  async unlink(path: string): Promise<void> {
    await this.allow(path, 'delete');
    this.releasing.delete(path);
    return this.deps.files.unlink(path);
  }

  async touch(path: string, timeMs: number): Promise<void> {
    await this.allow(path, 'write');
    return this.deps.files.touch(path, timeMs);
  }

  async list(folder: string): Promise<readonly string[]> {
    await this.allow(folder, 'list', true);
    return this.deps.files.list(folder);
  }

  async syncFolder(folder: string): Promise<void> {
    await this.allow(folder, 'write', true);
    return this.deps.files.syncFolder(folder);
  }

  /** Throws unless `target` sits directly in an allowed root that resolves. With `isFolder`, `target` must be such a root. */
  private async allow(target: string, action: Action, isFolder = false): Promise<void> {
    const { path } = this.deps;
    const parent = isFolder ? target : path.dirname(target);
    // A lock this guard created and that is still held (its folder may have left the allowed roots meanwhile: a project that
    // left the window) can always be touched, read and released where it sits, and nothing else there is allowed by it.
    const root =
      this.deps.roots().find((candidate) => isInside(parent, candidate, path) && isInside(candidate, parent, path)) ?? (!isFolder && this.isLiveLockFile(target) ? parent : undefined);
    if (root === undefined) {
      const outsideText = `Refused to ${action} ${target}: it is not directly in a storage root.`;
      if (!this.warned.has(target)) {
        this.warned.add(target);
        this.deps.log.warn(outsideText);
      }
      throw new ArchiveError('io', target, outsideText);
    }
    if (!(await this.resolves(root))) {
      // The same words as the file guard's line for a path that can't be resolved.
      const unresolvedText = `Refused to ${action} ${root}: it can't be resolved, so it isn't known where it leads.`;
      if (!this.warned.has(root)) {
        this.warned.add(root);
        this.deps.log.warn(unresolvedText);
      }
      throw new ArchiveError('io', target, unresolvedText);
    }
  }

  /**
   * Whether `target` is one of the files of a lock this guard holds right now: the lock file itself, its staged name while it
   * is released (a rename aside, then an unlink), the lock path a staged file of ours may be put back at, or a staged name
   * `<lock>.<token>.hk-stale` the release is about to rename it to: in the lock's own folder, with a token part that holds no
   * separator.
   */
  private isLiveLockFile(target: string): boolean {
    if (this.heldLocks.has(target) || this.releasing.has(target) || [...this.releasing.values()].includes(target)) {
      return true;
    }
    const { path } = this.deps;
    return target.endsWith(STALE_SUFFIX) && [...this.heldLocks].some((lock) => path.dirname(target) === path.dirname(lock) && isStagedName(target, lock));
  }

  /** Whether the root's real path resolves, asked once per operation. A root that doesn't exist yet resolves through its parent. */
  private resolves(root: string): Promise<boolean> {
    let verdict = this.resolved.get(root);
    if (verdict === undefined) {
      verdict = this.deps.fs.realPath(root).then(
        () => true,
        () => false,
      );
      this.resolved.set(root, verdict);
    }
    return verdict;
  }
}
