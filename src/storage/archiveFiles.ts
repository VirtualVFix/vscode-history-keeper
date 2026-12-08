// The archive port on `node:fs`, and the Node process as the archive host. This is the only place the archive layer
// touches the disk, so the rest of it runs on an in-memory fake in unit tests.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import { ArchiveError } from '../core/archive/ports';
import type { ArchiveFiles, ArchiveHandle, ArchiveHost, FileStamp } from '../core/archive/ports';

const FILE_MODE = 0o644;
const HAS_NOFOLLOW = process.platform !== 'win32';
/** Refuses a link at the end of the path. Windows has no such flag, so `openChecked` checks by hand there. */
const NOFOLLOW = HAS_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0;
const READ = fs.constants.O_RDONLY | NOFOLLOW;
const WRITE = fs.constants.O_RDWR | fs.constants.O_CREAT | NOFOLLOW;
const CREATE_NEW = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

/** A Node error as an `ArchiveError`: `exists` for EEXIST, `io` for the rest, the original kept as the cause. */
function archiveErrorOf(error: unknown, path: string, action: string): ArchiveError {
  if (error instanceof ArchiveError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  if (errorCode(error) === 'EEXIST') {
    return new ArchiveError('exists', path, `${path} exists.`, error);
  }
  return new ArchiveError('io', path, `Could not ${action} ${path}: ${detail}`, error);
}

/** Runs a file operation and reports a failure as an `ArchiveError`. */
async function wrapped<T>(path: string, action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw archiveErrorOf(error, path, action);
  }
}

/** The stamp of stats taken with `{ bigint: true }`: microsecond mtime keeps two writes in one millisecond apart. */
function stampOf(stats: BigIntStats): FileStamp {
  return { dev: stats.dev, ino: stats.ino, size: Number(stats.size), mtimeMs: Number(stats.mtimeNs / 1000n) / 1000, links: Number(stats.nlink) };
}

function linkError(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${path} is a link or changed while it was opened.`), { code: 'ELOOP' });
}

/** Opens `path` without following a link at its end. */
async function openChecked(path: string, flags: number): Promise<fsp.FileHandle> {
  if (HAS_NOFOLLOW) {
    return fsp.open(path, flags, FILE_MODE);
  }
  // Windows: look first, open, then check the handle is the file that was looked at.
  const before = await fsp.lstat(path, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (before?.isSymbolicLink() === true) {
    throw linkError(path);
  }
  const file = await fsp.open(path, flags, FILE_MODE);
  // A path that was missing may have become a link before the open: look again and compare with the handle.
  let reference = before;
  if (reference === undefined) {
    try {
      reference = await fsp.lstat(path, { bigint: true });
    } catch (error) {
      await file.close().catch(() => undefined);
      // Only a path that vanished again counts as changed; any other failure is a file error, not a verdict on the file.
      throw errorCode(error) === 'ENOENT' ? linkError(path) : archiveErrorOf(error, path, 'check');
    }
  }
  let opened: BigIntStats;
  try {
    opened = await file.stat({ bigint: true });
  } catch (error) {
    // A close error must not replace this one.
    await file.close().catch(() => undefined);
    throw error;
  }
  if (reference.isSymbolicLink() || opened.dev !== reference.dev || opened.ino !== reference.ino) {
    await file.close().catch(() => undefined);
    throw linkError(path);
  }
  return file;
}

/**
 * Reads up to `length` bytes at `position`, going on after short reads, so a result is short only at the end of the file.
 * The result is a plain Uint8Array that owns a buffer of exactly its length: a pooled Buffer, or a view into a larger one,
 * would stay alive (and shared) for as long as a caller keeps a raw name or an entry's data.
 */
async function readFully(file: fsp.FileHandle, position: number, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(bytes, filled, length - filled, position + filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  // `slice` copies, so a read cut short by the end of the file doesn't keep the larger buffer.
  return filled === length ? bytes : bytes.slice(0, filled);
}

/** Writes all of `data` at `position`. */
async function writeFully(file: fsp.FileHandle, position: number, data: Uint8Array): Promise<void> {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await file.write(data, written, data.length - written, position + written);
    written += bytesWritten;
  }
}

/** An open file as an `ArchiveHandle`. */
function handleOf(path: string, file: fsp.FileHandle): ArchiveHandle {
  return {
    path,
    stamp: () => wrapped(path, 'stat', async () => stampOf(await file.stat({ bigint: true }))),
    read: (position, length) => wrapped(path, 'read', () => readFully(file, position, length)),
    write: (position, data) => wrapped(path, 'write', () => writeFully(file, position, data)),
    truncate: (length) => wrapped(path, 'truncate', () => file.truncate(length)),
    sync: () => wrapped(path, 'sync', () => file.sync()),
    close: () => wrapped(path, 'close', () => file.close()),
  };
}

/** The archive port on `node:fs`. Links at the end of a path are never followed. */
export class NodeArchiveFiles implements ArchiveFiles {
  async openRead(path: string): Promise<ArchiveHandle | undefined> {
    return wrapped(path, 'open', async () => {
      try {
        return handleOf(path, await openChecked(path, READ));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return undefined;
        }
        throw error;
      }
    });
  }

  openWrite(path: string): Promise<ArchiveHandle> {
    return wrapped(path, 'open', async () => handleOf(path, await openChecked(path, WRITE)));
  }

  createExclusive(path: string, data?: Uint8Array): Promise<ArchiveHandle> {
    return wrapped(path, 'create', async () => {
      const file = await openChecked(path, CREATE_NEW);
      try {
        if (data !== undefined && data.length > 0) {
          await writeFully(file, 0, data);
        }
      } catch (error) {
        // A half-made file would hold the name against every later try.
        await file.close().catch(() => undefined);
        await fsp.unlink(path).catch(() => undefined);
        throw error;
      }
      return handleOf(path, file);
    });
  }

  stamp(path: string): Promise<FileStamp | undefined> {
    return wrapped(path, 'stat', async () => {
      try {
        return stampOf(await fsp.lstat(path, { bigint: true }));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return undefined;
        }
        throw error;
      }
    });
  }

  readSmall(path: string, max: number): Promise<Uint8Array | undefined> {
    return wrapped(path, 'read', async () => {
      const file = await openChecked(path, READ).catch((error: unknown) => {
        if (errorCode(error) === 'ENOENT') {
          return undefined;
        }
        throw error;
      });
      if (file === undefined) {
        return undefined;
      }
      try {
        return await readFully(file, 0, max);
      } finally {
        await file.close();
      }
    });
  }

  rename(from: string, to: string): Promise<void> {
    return wrapped(from, 'rename', () => fsp.rename(from, to));
  }

  link(existing: string, newPath: string): Promise<void> {
    // The error is about the name that was to be made: that is the one that exists.
    return wrapped(newPath, 'link', () => fsp.link(existing, newPath));
  }

  unlink(path: string): Promise<void> {
    return wrapped(path, 'delete', async () => {
      try {
        await fsp.unlink(path);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          throw error;
        }
      }
    });
  }

  touch(path: string, timeMs: number): Promise<void> {
    // lutimes: a link at the lock's name is touched itself, never its target.
    const seconds = timeMs / 1000;
    return wrapped(path, 'touch', () => fsp.lutimes(path, seconds, seconds));
  }

  list(folder: string): Promise<readonly string[]> {
    return wrapped(folder, 'list', async () => {
      try {
        return await fsp.readdir(folder);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return [];
        }
        throw error;
      }
    });
  }

  syncFolder(folder: string): Promise<void> {
    if (process.platform === 'win32') {
      return Promise.resolve();
    }
    return wrapped(folder, 'sync', async () => {
      try {
        const file = await fsp.open(folder, fs.constants.O_RDONLY);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        // Some file systems can't flush a folder; the rename itself is done, so this is not a failure.
        const code = errorCode(error);
        if (code !== 'EPERM' && code !== 'EISDIR' && code !== 'EINVAL' && code !== 'EBADF') {
          throw error;
        }
      }
    });
  }
}

/** The Node process as the archive host: its PID and host name, real time and timers, random tokens. */
export function nodeArchiveHost(): ArchiveHost {
  return {
    pid: process.pid,
    host: os.hostname(),
    isAlive: (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) {
        return false;
      }
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        // EPERM: it runs, under another user. ESRCH, or anything else: not there.
        return errorCode(error) === 'EPERM';
      }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      timer.unref();
      return { dispose: () => clearInterval(timer) };
    },
    token: () => randomBytes(8).toString('hex'),
  };
}
