// Helpers for the lock, Archives, cleanup and process tests: a recording log, a small zip builder that doesn't use the
// code under test, a port wrapper with before and after hooks per process, deferred promises and turn counting.
// Not a test file.
import * as assert from 'node:assert/strict';
import type { Log } from '../../../src/contracts';
import { ARCHIVE_TUNABLES, ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveErrorKind, ArchiveFiles, ArchiveHandle, ArchiveTunables, FileStamp } from '../../../src/core/archive/ports';

/** A log that keeps every line, by level. */
export class RecordingLog implements Log {
  readonly debugs: string[] = [];
  readonly infos: string[] = [];
  readonly warnings: string[] = [];
  readonly errors: string[] = [];

  debug(message: string): void {
    this.debugs.push(message);
  }

  info(message: string): void {
    this.infos.push(message);
  }

  warn(message: string): void {
    this.warnings.push(message);
  }

  error(message: string): void {
    this.errors.push(message);
  }

  /** How many lines a user could see in the channel: info, warning and error, not debug. */
  get visibleLines(): number {
    return this.infos.length + this.warnings.length + this.errors.length;
  }
}

/** Small timings for tests on a fake clock. */
export const SMALL_TUNABLES: ArchiveTunables = {
  ...ARCHIVE_TUNABLES,
  lockWaitMs: 1000,
  lockPollMs: 10,
  heartbeatMs: 100,
  staleMs: 500,
  brokenRetryMs: 50,
  conflictRetries: 2,
  tempKeepMs: 1000,
  damagedKeepMs: 5000,
  cleanupEveryMs: 10000,
};

/** UTF-8 bytes of a string. */
export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** A string from UTF-8 bytes. */
export function textOf(bytes: Uint8Array | undefined): string {
  return bytes === undefined ? '<missing>' : new TextDecoder().decode(bytes);
}

/** An `assert.rejects` check that the error is an `ArchiveError` of this kind. */
export function archiveError(kind: ArchiveErrorKind): (error: unknown) => true {
  return (error: unknown) => {
    assert.ok(error instanceof ArchiveError, `expected ArchiveError '${kind}', got ${String(error)}`);
    assert.equal(error.kind, kind, `expected ArchiveError '${kind}', got '${error.kind}': ${error.message}`);
    return true;
  };
}

/** Yields to the event loop `count` times, so pending promises and fake processes move on. */
export async function turns(count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Yields until `condition` holds; fails after `maxTurns` turns with `what` in the message. */
export async function until(condition: () => boolean, what: string, maxTurns = 5000): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (condition()) {
      return;
    }
    await turns(1);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A promise with its resolve function, for holding a step of the code under test. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  readonly settled: boolean;
}

/** A new pending deferred. */
export function deferred<T = void>(): Deferred<T> {
  let resolveIt: (value: T) => void = () => undefined;
  let settled = false;
  const promise = new Promise<T>((resolve) => {
    resolveIt = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      settled = true;
      resolveIt(value);
    },
    get settled() {
      return settled;
    },
  };
}

/** Whether a promise has settled, recorded as it happens. */
export function track<T>(promise: Promise<T>): { readonly promise: Promise<T>; readonly done: () => boolean } {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return { promise, done: () => done };
}

// A zip builder of our own, so the fixtures don't depend on the writer under test. Stored entries only, UTF-8 flag,
// Unix made-by, no extra fields: an archive the reader counts as appendable, unless a comment is given.

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of the bytes, unsigned. */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) {
    c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** One entry for `zipBytes`. */
export interface ZipItem {
  readonly name: string;
  readonly data: Uint8Array | string;
}

/** Options for `zipBytes`. */
export interface ZipOptions {
  /** An end-record comment. It makes the archive foreign: readable, but outside our write subset. */
  readonly comment?: string;
}

/** Where the parts of a built zip are. */
export interface ZipLayout {
  readonly bytes: Uint8Array;
  /** Offset of each entry's local header, in item order. */
  readonly offsets: readonly number[];
  readonly directoryOffset: number;
}

const DOS_TIME = (10 << 11) | (30 << 5);
const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 7;

/** Builds a stored zip of the items and tells where its parts are. */
export function zipLayout(items: readonly ZipItem[], options: ZipOptions = {}): ZipLayout {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  const offsets: number[] = [];
  let offset = 0;
  for (const item of items) {
    const name = utf8(item.name);
    const data = typeof item.data === 'string' ? utf8(item.data) : item.data;
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length + data.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, 0x0800, true);
    l.setUint16(8, 0, true);
    l.setUint16(10, DOS_TIME, true);
    l.setUint16(12, DOS_DATE, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, data.length, true);
    l.setUint16(26, name.length, true);
    l.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const central = new Uint8Array(46 + name.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 0x031e, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, DOS_TIME, true);
    c.setUint16(14, DOS_DATE, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(38, (0o100644 << 16) >>> 0, true);
    c.setUint32(42, offset, true);
    central.set(name, 46);
    offsets.push(offset);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const directoryOffset = offset;
  const directorySize = centrals.reduce((sum, part) => sum + part.length, 0);
  const comment = utf8(options.comment ?? '');
  const end = new Uint8Array(22 + comment.length);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, items.length, true);
  e.setUint16(10, items.length, true);
  e.setUint32(12, directorySize, true);
  e.setUint32(16, directoryOffset, true);
  e.setUint16(20, comment.length, true);
  end.set(comment, 22);
  return { bytes: concat([...locals, ...centrals, end]), offsets, directoryOffset };
}

/** A stored zip of the items. */
export function zipBytes(items: readonly ZipItem[], options: ZipOptions = {}): Uint8Array {
  return zipLayout(items, options).bytes;
}

/** The items' local entries and the first bytes of their directory, without an end record: a torn append. */
export function tornZipBytes(items: readonly ZipItem[]): Uint8Array {
  const layout = zipLayout(items);
  return layout.bytes.slice(0, layout.directoryOffset + 10);
}

/** The bytes of several arrays, one after the other. */
export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The operations `HookedFiles` reports: the port's methods and the handle's (`fstat` for `handle.stamp`). */
export type HookedOp = keyof ArchiveFiles | 'fstat' | 'read' | 'write' | 'truncate' | 'sync' | 'close';

/** A hook on one operation. `path` is the operation's first path (`from` for a rename, `existing` for a link). */
export type OpHook = (op: HookedOp, path: string) => void | Promise<void>;

/**
 * A port that passes every call on to another port, with hooks before and after each one. Several wrappers around one
 * shared port act as several processes on one disk, and the hooks tell which process made a call. `after` runs only
 * when the call succeeded. `mapStamp` changes the stamps the code under test sees, the handle's too.
 */
export class HookedFiles implements ArchiveFiles {
  before: OpHook | undefined;
  after: OpHook | undefined;
  mapStamp: ((stamp: FileStamp) => FileStamp) | undefined;

  constructor(private readonly inner: ArchiveFiles) {}

  async openRead(path: string): Promise<ArchiveHandle | undefined> {
    const handle = await this.run('openRead', path, () => this.inner.openRead(path));
    return handle === undefined ? undefined : this.wrap(handle);
  }

  async openWrite(path: string): Promise<ArchiveHandle> {
    return this.wrap(await this.run('openWrite', path, () => this.inner.openWrite(path)));
  }

  async createExclusive(path: string, data?: Uint8Array): Promise<ArchiveHandle> {
    return this.wrap(await this.run('createExclusive', path, () => this.inner.createExclusive(path, data)));
  }

  async stamp(path: string): Promise<FileStamp | undefined> {
    const stamp = await this.run('stamp', path, () => this.inner.stamp(path));
    return stamp === undefined ? undefined : this.mapped(stamp);
  }

  readSmall(path: string, max: number): Promise<Uint8Array | undefined> {
    return this.run('readSmall', path, () => this.inner.readSmall(path, max));
  }

  rename(from: string, to: string): Promise<void> {
    return this.run('rename', from, () => this.inner.rename(from, to));
  }

  link(existing: string, newPath: string): Promise<void> {
    return this.run('link', existing, () => this.inner.link(existing, newPath));
  }

  unlink(path: string): Promise<void> {
    return this.run('unlink', path, () => this.inner.unlink(path));
  }

  touch(path: string, timeMs: number): Promise<void> {
    return this.run('touch', path, () => this.inner.touch(path, timeMs));
  }

  list(folder: string): Promise<readonly string[]> {
    return this.run('list', folder, () => this.inner.list(folder));
  }

  syncFolder(folder: string): Promise<void> {
    return this.run('syncFolder', folder, () => this.inner.syncFolder(folder));
  }

  private mapped(stamp: FileStamp): FileStamp {
    return this.mapStamp === undefined ? stamp : this.mapStamp(stamp);
  }

  private async run<T>(op: HookedOp, path: string, call: () => Promise<T>): Promise<T> {
    if (this.before !== undefined) {
      await this.before(op, path);
    }
    const result = await call();
    if (this.after !== undefined) {
      await this.after(op, path);
    }
    return result;
  }

  private wrap(handle: ArchiveHandle): ArchiveHandle {
    const path = handle.path;
    return {
      path,
      stamp: async () => this.mapped(await this.run('fstat', path, () => handle.stamp())),
      read: (position, length) => this.run('read', path, () => handle.read(position, length)),
      write: (position, data) => this.run('write', path, () => handle.write(position, data)),
      truncate: (length) => this.run('truncate', path, () => handle.truncate(length)),
      sync: () => this.run('sync', path, () => handle.sync()),
      close: () => this.run('close', path, () => handle.close()),
    };
  }
}
