// The file system port of storage. String paths, so core modules and unit tests stay free of `vscode`.

/** What a path holds. */
export type EntryType = 'file' | 'directory';

/**
 * What a folder listing reports for an entry. `symlink` is a symbolic link to a folder, or a link whose target is
 * missing. A walk must not follow it, because a link back to a parent loops, and moving it moves the link itself.
 * Links to files list as `file`. `stat` follows links, so it finds nothing at a link whose target is missing.
 */
export type ListedEntryType = EntryType | 'symlink';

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
  /** Writes the file, replacing it, and creates missing parent folders. */
  writeFile(path: string, data: Uint8Array): Promise<void>;
  /**
   * Moves a file or folder, replacing what is at `to`, and creates missing parent folders of `to`. The VS Code
   * adapter deletes an existing `to` first, so callers never rename onto a path that reaches `from` through a
   * symbolic link: the rename would delete its own source. See `realPath`.
   */
  rename(from: string, to: string): Promise<void>;
  /**
   * Deletes a file, or a folder with everything in it. A link goes alone, not what it points to. No error when
   * missing.
   */
  delete(path: string): Promise<void>;
  /** Names and types of the entries directly in `path`. Empty when the folder doesn't exist. */
  readDirectory(path: string): Promise<readonly (readonly [string, ListedEntryType])[]>;
  /** Creates the folder and its parents. No error when it exists. */
  createDirectory(path: string): Promise<void>;
  /**
   * The path with every symbolic link in it resolved. For a path that doesn't exist yet, its nearest existing parent is
   * resolved and the rest kept. The path itself when nothing can be resolved.
   */
  realPath(path: string): Promise<string>;
}
