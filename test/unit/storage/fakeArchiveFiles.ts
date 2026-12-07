// An `ArchiveFiles` port over a `FakeFileSystem`, so the store's archives and its plain files live on one fake disk:
// what the archive layer writes shows in the fake's `readDirectory`, `stat` and `readFile`, and what a test or the store
// writes there shows through the port. Not a test file.
//
// Inodes: the bridge gives each file it sees a stable `ino`. A file that is created, or renamed over, gets a new one; a
// rename keeps the moved file's. A handle keeps its inode, so after a rename over its path or a delete it reads and
// writes a detached copy, as an open file on disk does. A change made through the fake (not the port) counts as a write
// in place: same `ino`, new mtime. `link` makes a copy with the same `ino` (only lock put-back uses it). mtimes come from
// the archive host's clock and never repeat, so two writes in one fake millisecond keep their stamps apart, as the Node
// port's microsecond mtimes do.
import * as path from 'node:path';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveFiles, ArchiveHandle, FileStamp } from '../../../src/core/archive/ports';
import type { FakeClock } from '../archive/memoryFiles';
import type { FakeFileSystem } from './fakeFileSystem';

/** The port's and the handles' operations, as the call record names them. `fstat` is a handle's `stamp`. */
export type ArchiveOp =
  | 'openRead'
  | 'openWrite'
  | 'createExclusive'
  | 'stamp'
  | 'readSmall'
  | 'rename'
  | 'link'
  | 'unlink'
  | 'touch'
  | 'list'
  | 'syncFolder'
  | 'read'
  | 'write'
  | 'truncate'
  | 'sync'
  | 'fstat'
  | 'close';

/** One recorded call. Handle calls carry the path the handle was opened with; `read` and `write` their span. */
export interface ArchiveCall {
  readonly op: ArchiveOp;
  readonly path: string;
  /** Set for `rename` and `link`: the new name. */
  readonly to?: string;
  readonly position?: number;
  /** Bytes asked for (a read) or given (a write). */
  readonly length?: number;
}

/** Operations that change a file or a name. */
export const ARCHIVE_WRITE_OPS: readonly ArchiveOp[] = ['openWrite', 'createExclusive', 'rename', 'link', 'unlink', 'touch', 'write', 'truncate'];

/** A file as the bridge knows it. `at` is the path it sits at, undefined once it was deleted or renamed over. */
interface Inode {
  readonly ino: bigint;
  mtimeMs: number;
  /** The bytes; while `at` is set, the same array the fake disk holds. */
  data: Uint8Array;
  at: string | undefined;
}

function errnoError(code: string, op: string, filePath: string): Error {
  return Object.assign(new Error(`${code}: ${op} ${filePath}`), { code });
}

function ioError(code: string, op: string, filePath: string): ArchiveError {
  return new ArchiveError('io', filePath, `${code}: ${op} ${filePath}`, errnoError(code, op, filePath));
}

/** The archive port of the storage tests, on the same files as a `FakeFileSystem`. Posix paths. */
export class FakeArchiveFiles implements ArchiveFiles {
  /** Every call, in order. */
  readonly calls: ArchiveCall[] = [];
  /** Runs before every operation, after it is recorded. A test can change the disk here, or wait. */
  before: ((call: ArchiveCall) => void | Promise<void>) | undefined;
  /** How many handles are open now. */
  openHandles = 0;
  private readonly inodes = new Map<string, Inode>();
  /** Inode numbers of folders and links, which `stamp` describes too. */
  private readonly otherInodes = new Map<string, bigint>();
  private readonly failures: { readonly op: ArchiveOp; readonly path: string | undefined; readonly error: Error }[] = [];
  private nextIno = 100n;
  private lastMtime = 0;

  constructor(
    readonly fs: FakeFileSystem,
    private readonly clock: FakeClock,
  ) {}

  // Test helpers.

  /** The recorded calls of these operations, in order. */
  callsOf(...ops: ArchiveOp[]): ArchiveCall[] {
    return this.calls.filter((call) => ops.includes(call.op));
  }

  /** The recorded calls that change something at `filePath` (as source or as new name). */
  writesTo(filePath: string): ArchiveCall[] {
    return this.callsOf(...ARCHIVE_WRITE_OPS).filter((call) => call.path === filePath || call.to === filePath);
  }

  /** The recorded calls that change an archive or a file next to it named after it: its lock, temp, staged or damaged files. */
  writesAround(archivePath: string): ArchiveCall[] {
    const near = (p: string | undefined): boolean => p !== undefined && p.startsWith(archivePath);
    return this.callsOf(...ARCHIVE_WRITE_OPS).filter((call) => near(call.path) || near(call.to));
  }

  /** The recorded handle reads of `filePath`. */
  readsOf(filePath: string): ArchiveCall[] {
    return this.callsOf('read').filter((call) => call.path === filePath);
  }

  /** Forgets the record, so a test can look at what one step did. */
  clearCalls(): void {
    this.calls.length = 0;
  }

  /** Makes the next call of `op` (on `filePath`, when given) reject with `error`, by default an `ArchiveError` `io` (EIO). */
  failNext(op: ArchiveOp, filePath?: string, error?: Error): void {
    this.failures.push({ op, path: filePath, error: error ?? ioError('EIO', `injected ${op}`, filePath ?? '') });
  }

  /** The `ino` the port gives the file at `filePath` now, or undefined when no file is there. */
  inoOf(filePath: string): bigint | undefined {
    return this.inodeAt(filePath)?.ino;
  }

  /** Sets the mtime the port reports for the file at `filePath`, as another program's `utimes` would. */
  setMtime(filePath: string, mtimeMs: number): void {
    const inode = this.inodeAt(filePath);
    if (inode !== undefined) {
      inode.mtimeMs = mtimeMs;
    }
  }

  // The port.

  async openRead(filePath: string): Promise<ArchiveHandle | undefined> {
    await this.enter({ op: 'openRead', path: filePath });
    this.refuseNonFile(filePath, 'openRead');
    const inode = this.inodeAt(filePath);
    return inode === undefined ? undefined : this.handle(filePath, inode, false);
  }

  async openWrite(filePath: string): Promise<ArchiveHandle> {
    await this.enter({ op: 'openWrite', path: filePath });
    this.refuseNonFile(filePath, 'openWrite');
    let inode = this.inodeAt(filePath);
    if (inode === undefined) {
      this.requireParent(filePath, 'openWrite');
      this.fs.placeBytes(filePath, new Uint8Array(0));
      inode = this.mustInode(filePath);
    }
    return this.handle(filePath, inode, true);
  }

  async createExclusive(filePath: string, data?: Uint8Array): Promise<ArchiveHandle> {
    await this.enter({ op: 'createExclusive', path: filePath });
    if (this.fs.leafKind(filePath) !== undefined) {
      throw new ArchiveError('exists', filePath, `${filePath} exists.`);
    }
    this.requireParent(filePath, 'createExclusive');
    this.fs.placeBytes(filePath, Uint8Array.from(data ?? new Uint8Array(0)));
    return this.handle(filePath, this.mustInode(filePath), true);
  }

  async stamp(filePath: string): Promise<FileStamp | undefined> {
    await this.enter({ op: 'stamp', path: filePath });
    const kind = this.fs.leafKind(filePath);
    if (kind === 'file') {
      return this.stampOf(this.mustInode(filePath));
    }
    if (kind === undefined) {
      return undefined;
    }
    const key = `${kind}:${this.fs.identityOf(filePath)}`;
    const ino = this.otherInodes.get(key) ?? this.newIno();
    this.otherInodes.set(key, ino);
    return { dev: 1n, ino, size: 0, mtimeMs: this.clock.time };
  }

  async readSmall(filePath: string, max: number): Promise<Uint8Array | undefined> {
    await this.enter({ op: 'readSmall', path: filePath });
    this.refuseNonFile(filePath, 'readSmall');
    return this.inodeAt(filePath)?.data.slice(0, max);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.enter({ op: 'rename', path: from, to });
    const kind = this.fs.leafKind(from);
    if (kind === undefined) {
      throw ioError('ENOENT', 'rename', from);
    }
    if (kind !== 'file') {
      throw ioError('EINVAL', 'rename (the fake renames files only)', from);
    }
    if (this.fs.identityOf(from) === this.fs.identityOf(to)) {
      return;
    }
    if (this.fs.leafKind(to) === 'folder') {
      throw ioError('EISDIR', 'rename', to);
    }
    this.requireParent(to, 'rename');
    const moving = this.mustInode(from);
    this.detach(to);
    this.fs.removeLeaf(to);
    this.fs.removeLeaf(from);
    this.inodes.delete(this.fs.identityOf(from));
    this.fs.placeBytes(to, moving.data);
    moving.at = to;
    this.inodes.set(this.fs.identityOf(to), moving);
  }

  async link(existing: string, newPath: string): Promise<void> {
    await this.enter({ op: 'link', path: existing, to: newPath });
    if (this.fs.leafKind(existing) !== 'file') {
      throw ioError('ENOENT', 'link', existing);
    }
    if (this.fs.leafKind(newPath) !== undefined) {
      throw new ArchiveError('exists', newPath, `${newPath} exists.`);
    }
    this.requireParent(newPath, 'link');
    const source = this.mustInode(existing);
    const copy = Uint8Array.from(source.data);
    this.fs.placeBytes(newPath, copy);
    this.inodes.set(this.fs.identityOf(newPath), { ino: source.ino, mtimeMs: source.mtimeMs, data: copy, at: newPath });
  }

  async unlink(filePath: string): Promise<void> {
    await this.enter({ op: 'unlink', path: filePath });
    const kind = this.fs.leafKind(filePath);
    if (kind === 'folder') {
      throw ioError('EISDIR', 'unlink', filePath);
    }
    this.detach(filePath);
    this.fs.removeLeaf(filePath);
  }

  async touch(filePath: string, timeMs: number): Promise<void> {
    await this.enter({ op: 'touch', path: filePath });
    const kind = this.fs.leafKind(filePath);
    if (kind === undefined) {
      throw ioError('ENOENT', 'touch', filePath);
    }
    const inode = this.inodeAt(filePath);
    if (inode !== undefined) {
      inode.mtimeMs = timeMs;
    }
  }

  async list(folder: string): Promise<readonly string[]> {
    await this.enter({ op: 'list', path: folder });
    return this.fs.namesIn(folder);
  }

  async syncFolder(folder: string): Promise<void> {
    await this.enter({ op: 'syncFolder', path: folder });
  }

  // Internals.

  private newIno(): bigint {
    this.nextIno += 1n;
    return this.nextIno;
  }

  /** The host clock's time, or a little past the last mtime given out, so no two changes share an mtime. */
  private nextMtime(): number {
    // 1/64 ms is exact in a double at today's epoch milliseconds.
    this.lastMtime = Math.max(this.clock.time, this.lastMtime + 1 / 64);
    return this.lastMtime;
  }

  private stampOf(inode: Inode): FileStamp {
    return { dev: 1n, ino: inode.ino, size: inode.data.length, mtimeMs: inode.mtimeMs };
  }

  /**
   * The inode of the file at `filePath`, brought up to date with the fake disk: a new one for a file the bridge hasn't
   * seen there, a new mtime for one changed through the fake. Undefined when no file is there (a known inode is detached).
   */
  private inodeAt(filePath: string): Inode | undefined {
    const key = this.fs.identityOf(filePath);
    const known = this.inodes.get(key);
    const data = this.fs.peekBytes(filePath);
    if (data === undefined) {
      if (known !== undefined) {
        known.at = undefined;
        this.inodes.delete(key);
      }
      return undefined;
    }
    if (known === undefined) {
      const inode: Inode = { ino: this.newIno(), mtimeMs: this.nextMtime(), data, at: filePath };
      this.inodes.set(key, inode);
      return inode;
    }
    if (known.data !== data) {
      known.data = data;
      known.mtimeMs = this.nextMtime();
    }
    return known;
  }

  private mustInode(filePath: string): Inode {
    const inode = this.inodeAt(filePath);
    if (inode === undefined) {
      throw ioError('ENOENT', 'open', filePath);
    }
    return inode;
  }

  /** Forgets the file at `filePath`: a handle open on it keeps a detached copy. */
  private detach(filePath: string): void {
    const inode = this.inodeAt(filePath);
    if (inode !== undefined) {
      inode.at = undefined;
      this.inodes.delete(this.fs.identityOf(filePath));
    }
  }

  /** Whether `inode` is still the file at its path; brings its bytes up to date when it is. */
  private isLive(inode: Inode): boolean {
    return inode.at !== undefined && this.inodeAt(inode.at) === inode;
  }

  /** Opens refuse a link at the end of the path (O_NOFOLLOW gives ELOOP) and a folder (EISDIR). */
  private refuseNonFile(filePath: string, op: string): void {
    const kind = this.fs.leafKind(filePath);
    if (kind === 'link') {
      throw ioError('ELOOP', op, filePath);
    }
    if (kind === 'folder') {
      throw ioError('EISDIR', op, filePath);
    }
  }

  /** A missing parent folder fails a create, as ENOENT does. */
  private requireParent(filePath: string, op: string): void {
    if (!this.fs.isFolder(path.posix.dirname(filePath))) {
      throw ioError('ENOENT', op, filePath);
    }
  }

  private async enter(call: ArchiveCall): Promise<void> {
    this.calls.push(call);
    if (this.before !== undefined) {
      await this.before(call);
    }
    const index = this.failures.findIndex((failure) => failure.op === call.op && (failure.path === undefined || failure.path === call.path));
    if (index >= 0) {
      const [failure] = this.failures.splice(index, 1);
      if (failure !== undefined) {
        throw failure.error;
      }
    }
  }

  /** New bytes for `inode`: on the fake disk too while it is the file at its path. */
  private store(inode: Inode, data: Uint8Array): void {
    const live = this.isLive(inode);
    inode.data = data;
    inode.mtimeMs = this.nextMtime();
    if (live && inode.at !== undefined) {
      this.fs.placeBytes(inode.at, data);
    }
  }

  private handle(filePath: string, inode: Inode, writable: boolean): ArchiveHandle {
    this.openHandles += 1;
    let closed = false;
    const check = (op: string, needsWrite: boolean): void => {
      if (closed) {
        throw ioError('EBADF', `${op} on a closed handle of`, filePath);
      }
      if (needsWrite && !writable) {
        throw ioError('EBADF', `${op} on a read-only handle of`, filePath);
      }
    };
    return {
      path: filePath,
      stamp: async () => {
        await this.enter({ op: 'fstat', path: filePath });
        check('fstat', false);
        this.isLive(inode);
        return this.stampOf(inode);
      },
      read: async (position, length) => {
        await this.enter({ op: 'read', path: filePath, position, length });
        check('read', false);
        this.isLive(inode);
        return inode.data.slice(position, position + length);
      },
      write: async (position, data) => {
        await this.enter({ op: 'write', path: filePath, position, length: data.length });
        check('write', true);
        this.isLive(inode);
        const next = new Uint8Array(Math.max(inode.data.length, position + data.length));
        next.set(inode.data);
        next.set(data, position);
        this.store(inode, next);
      },
      truncate: async (length) => {
        await this.enter({ op: 'truncate', path: filePath, length });
        check('truncate', true);
        this.isLive(inode);
        const next = new Uint8Array(length);
        next.set(inode.data.subarray(0, Math.min(length, inode.data.length)));
        this.store(inode, next);
      },
      sync: async () => {
        await this.enter({ op: 'sync', path: filePath });
        check('sync', false);
      },
      close: async () => {
        await this.enter({ op: 'close', path: filePath });
        if (!closed) {
          closed = true;
          this.openHandles -= 1;
        }
      },
    };
  }
}
