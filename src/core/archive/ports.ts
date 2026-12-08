// The ports of the archive layer: the file operations it needs, the process and clock it runs in, its error and its
// tunables. Core archive modules use only these, never `node:fs`, so unit tests run them on an in-memory fake. The Node
// adapter is `src/storage/archiveFiles.ts`.

/** Identity and size of a file on disk, for the directory cache and the inode check after a write. */
export interface FileStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  /** Bytes. */
  readonly size: number;
  /** Milliseconds since the epoch. */
  readonly mtimeMs: number;
  /**
   * How many names the file has (`nlink`). More than one means another name shares these bytes, so an in-place change
   * through this name would change the other one too.
   */
  readonly links: number;
}

/** One open file. The archive layer opens one by path for each lock hold and never reuses it across holds. */
export interface ArchiveHandle {
  readonly path: string;
  /** `fstat` of the open file. */
  stamp(): Promise<FileStamp>;
  /** Up to `length` bytes from `position`. Shorter only at the end of the file. */
  read(position: number, length: number): Promise<Uint8Array>;
  /** Writes all of `data` at `position`, growing the file when needed. */
  write(position: number, data: Uint8Array): Promise<void>;
  truncate(length: number): Promise<void>;
  /** `fsync`. */
  sync(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Every file operation of the archive layer. Paths are absolute. A link at the end of a path is never followed: opens
 * refuse it, `stamp` describes the link itself. Errors other than the ones named here reject as `ArchiveError` `io`.
 */
export interface ArchiveFiles {
  /** Opens for reading. Undefined when nothing is at the path. */
  openRead(path: string): Promise<ArchiveHandle | undefined>;
  /** Opens for reading and writing, creating an empty file when nothing is there. */
  openWrite(path: string): Promise<ArchiveHandle>;
  /** Creates a new file with `data` and opens it for reading and writing. Rejects with `ArchiveError` `exists` when the name is taken. */
  createExclusive(path: string, data?: Uint8Array): Promise<ArchiveHandle>;
  /** `lstat`. Undefined when nothing is at the path. */
  stamp(path: string): Promise<FileStamp | undefined>;
  /** The whole file when it has at most `max` bytes, its first `max` bytes otherwise. Undefined when missing. */
  readSmall(path: string, max: number): Promise<Uint8Array | undefined>;
  /** Renames, replacing what is at `to`. */
  rename(from: string, to: string): Promise<void>;
  /** A second name for a file. Never overwrites: rejects with `ArchiveError` `exists` when `newPath` is taken. */
  link(existing: string, newPath: string): Promise<void>;
  /** Deletes a file. No error when it is missing. */
  unlink(path: string): Promise<void>;
  /** Sets the file's modification time. */
  touch(path: string, timeMs: number): Promise<void>;
  /** Names of the entries directly in `folder`. Empty when it doesn't exist. */
  list(folder: string): Promise<readonly string[]>;
  /** Flushes a folder's entries after a rename. Does nothing where the platform can't (Windows). */
  syncFolder(folder: string): Promise<void>;
}

/** A timer the host started. */
export interface HostTimer {
  dispose(): void;
}

/** The process, clock and timers the archive layer runs with, so tests can use a fake clock and fake processes. */
export interface ArchiveHost {
  readonly pid: number;
  readonly host: string;
  /** Whether a process with this PID runs on this host. */
  isAlive(pid: number): boolean;
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Calls `tick` every `ms` until disposed. Never keeps the process alive on its own. */
  every(ms: number, tick: () => void): HostTimer;
  /** A fresh random token: 16 lowercase hex characters. */
  token(): string;
}

/** Why an archive operation failed. The doc comment of each method that throws says which kinds it throws and when. */
export type ArchiveErrorKind =
  | 'lockTimeout'
  | 'conflict'
  | 'moved'
  | 'full'
  | 'tooLarge'
  | 'nameTaken'
  | 'badName'
  | 'broken'
  | 'unreadable'
  | 'nested'
  | 'exists'
  | 'io';

/** The one error the archive layer throws. Node errors are wrapped as `io`, with the original as `cause`. */
export class ArchiveError extends Error {
  readonly kind: ArchiveErrorKind;
  /** The archive (or lock, temp or entry's archive) the error is about. */
  readonly archivePath: string;

  constructor(kind: ArchiveErrorKind, archivePath: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ArchiveError';
    this.kind = kind;
    this.archivePath = archivePath;
  }
}

/** Limits and timings of the archive layer. Tests pass smaller values to `Archives`. */
export interface ArchiveTunables {
  /** How long `update` waits for an archive's lock. */
  readonly lockWaitMs: number;
  /** Pause between two tries for a lock; a random part up to the same again is added. */
  readonly lockPollMs: number;
  /** How often a holder touches its lock file. */
  readonly heartbeatMs: number;
  /** A lock without a heartbeat for this long is stale. */
  readonly staleMs: number;
  /** Writer capacity: an append that would pass this many entries throws `full`. */
  readonly maxEntries: number;
  /** Writer capacity: an append that would make the file larger throws `full`. */
  readonly maxBytes: number;
  /** The largest single entry the writer takes; larger throws `tooLarge`. */
  readonly maxEntryBytes: number;
  /** Reader cap on the central directory's size. */
  readonly readMaxDirectoryBytes: number;
  /** Reader cap on the number of directory records. */
  readonly readMaxEntries: number;
  /** Reader cap on one entry's inflated size, on top of the size its record claims. */
  readonly readMaxEntryBytes: number;
  /** How many times `update` reruns its task after a `conflict` or `moved`. */
  readonly conflictRetries: number;
  /** Pause before a read's one lock-free re-read of a broken directory. */
  readonly brokenRetryMs: number;
  /** Age after which a lock holder deletes a damaged copy of its archive. */
  readonly damagedKeepMs: number;
  /** Age after which a lock holder deletes a temp file of its archive. */
  readonly tempKeepMs: number;
  /** How often, per archive, a lock holder looks for leftovers. */
  readonly cleanupEveryMs: number;
  /** Compaction is due when dead bytes pass this share of the file... */
  readonly compactDeadRatio: number;
  /** ...and this many bytes. */
  readonly compactDeadBytes: number;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const HOUR = 60 * 60 * 1000;

/** The defaults, as the proposal and the manager's calls set them. */
export const ARCHIVE_TUNABLES: ArchiveTunables = {
  lockWaitMs: 5000,
  lockPollMs: 25,
  heartbeatMs: 2000,
  staleMs: 15000,
  maxEntries: 30000,
  maxBytes: 2 * GiB,
  maxEntryBytes: 2 * GiB - 1,
  readMaxDirectoryBytes: 64 * MiB,
  readMaxEntries: 1000000,
  readMaxEntryBytes: 2 * GiB - 1,
  conflictRetries: 2,
  brokenRetryMs: 100,
  damagedKeepMs: 7 * 24 * HOUR,
  tempKeepMs: HOUR,
  cleanupEveryMs: HOUR,
  compactDeadRatio: 0.25,
  compactDeadBytes: MiB,
};
