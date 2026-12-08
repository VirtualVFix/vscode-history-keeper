// An in-memory archive file port and a fake host for the archive unit tests. Not a test file.
//
// Files are inodes shared by name: `link` gives one inode two names, `rename` moves the name, and a handle keeps its
// inode, so a handle opened before another writer's rename keeps writing into the old, unlinked inode, as on disk.
// Every write, truncate and sync is recorded in `journal`, which the crash tests replay byte by byte. `before` runs
// ahead of every operation, so a test can act in the gap between two steps of the code under test (a host gap).
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveFiles, ArchiveHandle, ArchiveHost, FileStamp, HostTimer } from '../../../src/core/archive/ports';

/** A file's contents and identity. */
interface Inode {
  readonly ino: bigint;
  data: Uint8Array;
  mtimeMs: number;
  /** Set for a symbolic link: its target. */
  link?: string;
}

/** The operations `before` and `failNext` name. */
export type MemoryOp =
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
  | 'fstat';

/** Where a handle's read or write lands: `before` gets it for those two operations. */
export interface MemorySpan {
  readonly position: number;
  /** Bytes asked for (a read) or given (a write). */
  readonly length: number;
}

/** One recorded change to a file's bytes. `path` is the name the handle was opened with. */
export type JournalEntry =
  | { readonly kind: 'write'; readonly path: string; readonly ino: bigint; readonly position: number; readonly data: Uint8Array }
  | { readonly kind: 'truncate'; readonly path: string; readonly ino: bigint; readonly length: number }
  | { readonly kind: 'sync'; readonly path: string; readonly ino: bigint };

/** A clock shared by every fake host of a test, so several fake processes agree on the time. */
export class FakeClock {
  private timers: { at: number; every: number; tick: () => void; live: boolean }[] = [];

  constructor(public time = Date.UTC(2026, 11, 7, 10, 30, 0)) {}

  /** Moves the clock forward and fires the timers that come due, in order. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      this.time = Math.max(this.time, due.at);
      due.at += due.every;
      due.tick();
    }
    this.time = end;
  }

  /** A repeating timer on this clock. */
  every(ms: number, tick: () => void): HostTimer {
    const timer = { at: this.time + ms, every: ms, tick, live: true };
    this.timers.push(timer);
    return {
      dispose: () => {
        timer.live = false;
        this.timers = this.timers.filter((t) => t !== timer);
      },
    };
  }

  /** Timers not yet disposed. */
  get liveTimers(): number {
    return this.timers.filter((t) => t.live).length;
  }
}

/** A fake process: its PID, host name, the processes it sees alive, and a clock that `sleep` advances. */
export class FakeHost implements ArchiveHost {
  private tokens = 0;

  constructor(
    readonly clock: FakeClock,
    readonly pid = 4242,
    readonly host = 'test-host',
    /** PIDs that count as running on this host. The host's own PID is always alive. */
    readonly alive = new Set<number>(),
    /** Prefix of this host's tokens, so two fake processes never make the same one. */
    private readonly tokenPrefix = 'a',
  ) {}

  isAlive(pid: number): boolean {
    return pid === this.pid || this.alive.has(pid);
  }

  now(): number {
    return this.clock.time;
  }

  /** Advances the shared clock, then yields to other promises so fake processes interleave. */
  async sleep(ms: number): Promise<void> {
    this.clock.advance(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  every(ms: number, tick: () => void): HostTimer {
    return this.clock.every(ms, tick);
  }

  token(): string {
    this.tokens += 1;
    return (this.tokenPrefix + this.tokens.toString(16)).padStart(16, '0').slice(-16);
  }
}

function errnoError(code: string, op: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${op} ${path}`), { code });
}

/** The in-memory port. Paths are plain strings; `/` separates folders. */
export class MemoryArchiveFiles implements ArchiveFiles {
  private readonly names = new Map<string, Inode>();
  private nextIno = 1n;
  private failures: { op: MemoryOp; path: string | undefined; error: Error }[] = [];
  /** Every write, truncate and sync, in order. */
  readonly journal: JournalEntry[] = [];
  /** Runs before every operation, with its name and path, and for a handle's read or write its span. A test can change files here. */
  before: ((op: MemoryOp, path: string, span?: MemorySpan) => void | Promise<void>) | undefined;
  /** How many handles are open now. */
  openHandles = 0;

  constructor(private readonly clock: FakeClock = new FakeClock()) {}

  // Test helpers.

  /** Puts a file with these bytes at `path`, replacing what is there. */
  put(path: string, data: Uint8Array, mtimeMs = this.clock.time): void {
    this.names.set(path, { ino: this.newIno(), data: Uint8Array.from(data), mtimeMs });
  }

  /** A copy of the bytes at `path`, or undefined when missing. */
  get(path: string): Uint8Array | undefined {
    const inode = this.names.get(path);
    return inode === undefined ? undefined : Uint8Array.from(inode.data);
  }

  /** Whether a name exists. */
  has(path: string): boolean {
    return this.names.has(path);
  }

  /** Every name, sorted. */
  paths(): string[] {
    return [...this.names.keys()].sort();
  }

  /** Makes `path` a symbolic link to `target`. */
  symlink(path: string, target: string): void {
    this.names.set(path, { ino: this.newIno(), data: new Uint8Array(0), mtimeMs: this.clock.time, link: target });
  }

  /** Sets a file's modification time. */
  setMtime(path: string, mtimeMs: number): void {
    const inode = this.names.get(path);
    if (inode !== undefined) {
      inode.mtimeMs = mtimeMs;
    }
  }

  /** The next call of `op` (on `path`, when given) rejects with `error`. */
  failNext(op: MemoryOp, error: Error, path?: string): void {
    this.failures.push({ op, path, error });
  }

  // The port.

  async openRead(path: string): Promise<ArchiveHandle | undefined> {
    await this.enter('openRead', path);
    const inode = this.names.get(path);
    if (inode === undefined) {
      return undefined;
    }
    this.refuseLink(inode, 'openRead', path);
    return this.handle(path, inode, false);
  }

  async openWrite(path: string): Promise<ArchiveHandle> {
    await this.enter('openWrite', path);
    let inode = this.names.get(path);
    if (inode === undefined) {
      inode = { ino: this.newIno(), data: new Uint8Array(0), mtimeMs: this.clock.time };
      this.names.set(path, inode);
    }
    this.refuseLink(inode, 'openWrite', path);
    return this.handle(path, inode, true);
  }

  async createExclusive(path: string, data?: Uint8Array): Promise<ArchiveHandle> {
    await this.enter('createExclusive', path);
    if (this.names.has(path)) {
      throw new ArchiveError('exists', path, `${path} exists.`);
    }
    const inode: Inode = { ino: this.newIno(), data: Uint8Array.from(data ?? new Uint8Array(0)), mtimeMs: this.clock.time };
    this.names.set(path, inode);
    return this.handle(path, inode, true);
  }

  async stamp(path: string): Promise<FileStamp | undefined> {
    await this.enter('stamp', path);
    const inode = this.names.get(path);
    return inode === undefined ? undefined : this.stampOf(inode);
  }

  async readSmall(path: string, max: number): Promise<Uint8Array | undefined> {
    await this.enter('readSmall', path);
    const inode = this.names.get(path);
    return inode === undefined ? undefined : inode.data.slice(0, max);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.enter('rename', from);
    const inode = this.names.get(from);
    if (inode === undefined) {
      throw new ArchiveError('io', from, `${from} is missing.`, errnoError('ENOENT', 'rename', from));
    }
    this.names.delete(from);
    this.names.set(to, inode);
  }

  async link(existing: string, newPath: string): Promise<void> {
    await this.enter('link', existing);
    const inode = this.names.get(existing);
    if (inode === undefined) {
      throw new ArchiveError('io', existing, `${existing} is missing.`, errnoError('ENOENT', 'link', existing));
    }
    if (this.names.has(newPath)) {
      throw new ArchiveError('exists', newPath, `${newPath} exists.`);
    }
    this.names.set(newPath, inode);
  }

  async unlink(path: string): Promise<void> {
    await this.enter('unlink', path);
    this.names.delete(path);
  }

  async touch(path: string, timeMs: number): Promise<void> {
    await this.enter('touch', path);
    const inode = this.names.get(path);
    if (inode === undefined) {
      throw new ArchiveError('io', path, `${path} is missing.`, errnoError('ENOENT', 'touch', path));
    }
    inode.mtimeMs = timeMs;
  }

  async list(folder: string): Promise<readonly string[]> {
    await this.enter('list', folder);
    const prefix = folder.endsWith('/') ? folder : `${folder}/`;
    const out = new Set<string>();
    for (const name of this.names.keys()) {
      if (name.startsWith(prefix)) {
        out.add(name.slice(prefix.length).split('/')[0] ?? '');
      }
    }
    return [...out].filter((n) => n !== '').sort();
  }

  async syncFolder(folder: string): Promise<void> {
    await this.enter('syncFolder', folder);
  }

  // Internals.

  private newIno(): bigint {
    this.nextIno += 1n;
    return this.nextIno;
  }

  private stampOf(inode: Inode): FileStamp {
    // The names that lead to this inode now; a handle on an unlinked inode reports none, as fstat does.
    const links = [...this.names.values()].filter((other) => other === inode).length;
    return { dev: 1n, ino: inode.ino, size: inode.data.length, mtimeMs: inode.mtimeMs, links };
  }

  private refuseLink(inode: Inode, op: MemoryOp, path: string): void {
    if (inode.link !== undefined) {
      throw new ArchiveError('io', path, `${path} is a link.`, errnoError('ELOOP', op, path));
    }
  }

  private async enter(op: MemoryOp, path: string, span?: MemorySpan): Promise<void> {
    if (this.before !== undefined) {
      await this.before(op, path, span);
    }
    const index = this.failures.findIndex((f) => f.op === op && (f.path === undefined || f.path === path));
    if (index >= 0) {
      const [failure] = this.failures.splice(index, 1);
      if (failure !== undefined) {
        throw failure.error;
      }
    }
  }

  private handle(path: string, inode: Inode, writable: boolean): ArchiveHandle {
    this.openHandles += 1;
    let closed = false;
    const assertOpen = (op: MemoryOp): void => {
      if (closed) {
        throw new ArchiveError('io', path, `${op} on a closed handle of ${path}.`, errnoError('EBADF', op, path));
      }
    };
    const assertWritable = (op: MemoryOp): void => {
      if (!writable) {
        throw new ArchiveError('io', path, `${op} on a read-only handle of ${path}.`, errnoError('EBADF', op, path));
      }
    };
    return {
      path,
      stamp: async () => {
        await this.enter('fstat', path);
        assertOpen('fstat');
        return this.stampOf(inode);
      },
      read: async (position, length) => {
        await this.enter('read', path, { position, length });
        assertOpen('read');
        return inode.data.slice(position, position + length);
      },
      write: async (position, data) => {
        await this.enter('write', path, { position, length: data.length });
        assertOpen('write');
        assertWritable('write');
        const end = position + data.length;
        if (end > inode.data.length) {
          const grown = new Uint8Array(end);
          grown.set(inode.data);
          inode.data = grown;
        }
        inode.data.set(data, position);
        inode.mtimeMs = this.clock.time;
        this.journal.push({ kind: 'write', path, ino: inode.ino, position, data: Uint8Array.from(data) });
      },
      truncate: async (length) => {
        await this.enter('truncate', path);
        assertOpen('truncate');
        assertWritable('truncate');
        const next = new Uint8Array(length);
        next.set(inode.data.subarray(0, Math.min(length, inode.data.length)));
        inode.data = next;
        inode.mtimeMs = this.clock.time;
        this.journal.push({ kind: 'truncate', path, ino: inode.ino, length });
      },
      sync: async () => {
        await this.enter('sync', path);
        assertOpen('sync');
        this.journal.push({ kind: 'sync', path, ino: inode.ino });
      },
      close: async () => {
        if (!closed) {
          closed = true;
          this.openHandles -= 1;
        }
      },
    };
  }
}

/**
 * The bytes a file would hold after a crash: `before`, then the journal's changes to inode `ino` applied in order, the
 * last write cut after `bytes` of its bytes. Changes past that point are lost. `bytes` counts written bytes across the
 * whole journal, and a truncate counts as one more step after the bytes before it: with exactly those bytes it hasn't
 * happened yet, with one more it has. So `0` to `crashSteps(...)` covers every crash point, and
 * `Infinity` gives the finished state.
 */
export function crashState(before: Uint8Array, journal: readonly JournalEntry[], ino: bigint, bytes: number): Uint8Array {
  let data = Uint8Array.from(before);
  let budget = bytes;
  for (const entry of journal) {
    if (entry.ino !== ino || entry.kind === 'sync') {
      continue;
    }
    if (entry.kind === 'truncate') {
      if (budget <= 0) {
        break;
      }
      budget -= 1;
      const next = new Uint8Array(entry.length);
      next.set(data.subarray(0, Math.min(entry.length, data.length)));
      data = next;
      continue;
    }
    const take = Math.min(entry.data.length, Math.max(0, budget));
    const end = entry.position + take;
    if (end > data.length) {
      const grown = new Uint8Array(end);
      grown.set(data);
      data = grown;
    }
    data.set(entry.data.subarray(0, take), entry.position);
    budget -= entry.data.length;
    if (budget < 0) {
      break;
    }
  }
  return data;
}

/** Crash steps in the journal for inode `ino`: its written bytes plus one per truncate, the upper bound for `crashState`. */
export function crashSteps(journal: readonly JournalEntry[], ino: bigint): number {
  return journal.reduce((sum, e) => sum + (e.ino !== ino ? 0 : e.kind === 'write' ? e.data.length : e.kind === 'truncate' ? 1 : 0), 0);
}
