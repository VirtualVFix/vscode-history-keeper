// The file system port of storage. String paths, so core modules and unit tests stay free of `vscode`.

/** What a path holds. */
export type EntryType = 'file' | 'directory';

/**
 * What a folder listing reports for an entry. `symlink` is a symbolic link to a folder, or a link whose target is
 * missing. A walk must not follow it, because a link back to a parent loops, and moving it moves the link itself.
 * `fileLink` is a symbolic link to a file: it is never a version and never read or moved through, and moving it moves
 * the link itself. `stat` follows links, so it finds nothing at a link whose target is missing.
 */
export type ListedEntryType = EntryType | 'symlink' | 'fileLink';

/** What storage reads from a stat. */
export interface EntryStat {
  readonly type: EntryType;
  /** Bytes. */
  readonly size: number;
  /** Milliseconds since the epoch. */
  readonly mtime: number;
}

/**
 * The file operations storage needs. Paths are absolute. The VS Code adapter uses `workspace.fs`; unit tests use a
 * fake and a Node adapter.
 */
export interface HistoryFileSystem {
  /** Undefined when nothing is at the path. */
  stat(path: string): Promise<EntryStat | undefined>;
  /** The file's bytes. Rejects when it can't be read. */
  readFile(path: string): Promise<Uint8Array>;
  /**
   * The file's first bytes, and never more than `limit` of them, however large the file is or grows. Asking for one byte
   * more than a file should hold tells a file that grew from one that didn't. Rejects when it can't be read.
   */
  readFileUpTo(path: string, limit: number): Promise<Uint8Array>;
  /** Writes the file, replacing it, and creates missing parent folders. */
  writeFile(path: string, data: Uint8Array): Promise<void>;
  /**
   * Moves a file, a link or a folder, and creates missing parent folders of `to`. With `overwrite` (the default) it
   * replaces what is at `to`: the VS Code adapter deletes an existing `to` first, so callers never rename onto a path
   * that reaches `from` through a symbolic link, because the rename would delete its own source (see `realPath`). With
   * `overwrite` false anything at `to` stops the move: it rejects, and nothing changes, except when `to` is `from`
   * under another case. Every move of history passes false, so it never replaces history it didn't list; saving a
   * version passes nothing, because a version of the same second replaces the one there.
   */
  rename(from: string, to: string, overwrite?: boolean): Promise<void>;
  /**
   * Deletes a file, or a link to a file alone (never the file it points to). Rejects at a folder and at a link to a
   * folder, which stay. No error when missing. There is no recursive delete in this port: storage deletes only what it
   * owns, one entry at a time.
   */
  deleteFile(path: string): Promise<void>;
  /**
   * Deletes a folder that holds nothing, or a link to a folder as the link (the folder stays). Rejects at a file, at a
   * link to a file, and at a folder that holds anything, so a folder that gained an entry since it was listed stays.
   * No error when missing.
   */
  deleteEmptyFolder(path: string): Promise<void>;
  /** Names and types of the entries directly in `path`. Empty when the folder doesn't exist. */
  readDirectory(path: string): Promise<readonly (readonly [string, ListedEntryType])[]>;
  /** Creates the folder and its parents. No error when it exists. */
  createDirectory(path: string): Promise<void>;
  /**
   * The path with every symbolic link in it resolved. For a path that doesn't exist yet, its nearest existing parent is
   * resolved and the rest kept. The path itself when every part of it is missing. Rejects with an `UnresolvedPathError`
   * (see `realPath.ts`) when a part exists but can't be resolved: a link loop, a dangling link, a denied lookup.
   */
  realPath(path: string): Promise<string>;
  /**
   * Flushes a file's data to the disk (`fsync`), so a crash after it returns keeps the bytes. Says nothing about the
   * file's name: `syncFolder` of its folder makes the name durable. Rejects when nothing is at the path.
   */
  syncFile(path: string): Promise<void>;
  /**
   * Flushes a folder's entries to the disk, so a name created, renamed or removed in it survives a crash. Does nothing
   * where the platform can't (Windows) and on a file system that refuses to flush a folder (EPERM, EISDIR, EINVAL,
   * EBADF). Any other failure rejects: the caller must then treat the names in the folder as not yet durable.
   */
  syncFolder(path: string): Promise<void>;
  /**
   * Gives the file `existing` a second name, `newPath`, as a hard link: never replaces anything and never goes into a
   * folder or through a link at `newPath`. Rejects with an EEXIST error when anything is at `newPath` (a file, a folder,
   * a link), with the platform's error where hard links aren't supported (EPERM, ENOTSUP, ENOSYS, EXDEV), and creates
   * no parent folder. The one exclusive publication primitive of the port: what is placed is bound to that exact name.
   */
  linkNew(existing: string, newPath: string): Promise<void>;
  /**
   * Creates a new file at `path` with `data` and flushes its bytes (O_CREAT, O_EXCL, O_NOFOLLOW, then `fsync`): rejects
   * with an EEXIST error when anything is at `path`, a link included, and creates no parent folder. For where `linkNew`
   * isn't supported: the name is bound exclusively, but a crash during the write can leave it with part of `data`. When
   * the write or the flush fails, the file is removed while the name still leads to the file this call created, checked
   * and unlinked before its handle is closed, and the call rejects; a create that failed at open removed nothing, and a
   * file that isn't provably the one created stays. A close that alone fails keeps the complete file, and rejects.
   */
  createNew(path: string, data: Uint8Array): Promise<void>;
}
