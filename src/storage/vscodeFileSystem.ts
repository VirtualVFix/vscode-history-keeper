// `HistoryFileSystem` over `workspace.fs`, so reading and writing work on local and remote file systems alike. Only
// `realPath` needs a local path: `workspace.fs` can't resolve links.
import { constants, promises as nodeFs } from 'node:fs';
import * as nodePath from 'node:path';
import { FileSystemError, FileType, Uri, workspace, type FileStat } from 'vscode';
import type { EntryStat, HistoryFileSystem } from '../core/storage/fileSystem';
import { listedEntryType, statEntryType } from '../core/storage/fileTypes';
import { resolveRealPath } from '../core/storage/realPath';
import { readUpTo } from './localFiles';

/** Error codes that mean "there is nothing at this path". */
const MISSING_CODES = new Set(['FileNotFound', 'FileNotADirectory', 'ENOENT', 'ENOTDIR']);

/** Creates a file only where nothing is, a link at the name included. Windows has no O_NOFOLLOW, and O_EXCL never follows a link there either. */
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

/** Error codes of a file system that can't flush a folder: the names are as durable as it makes them. */
const FOLDER_SYNC_UNSUPPORTED = new Set(['EPERM', 'EISDIR', 'EINVAL', 'EBADF']);

/** Whether an error from `workspace.fs` means the path doesn't exist. */
function isMissing(error: unknown): boolean {
  if (error instanceof FileSystemError && MISSING_CODES.has(error.code)) {
    return true;
  }
  // Some providers throw a plain error whose name or message carries the code.
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /EntryNotFound|FileNotFound|FileNotADirectory|ENOENT|ENOTDIR/.test(text);
}

/** Opens `path` for reading, flushes it to the disk (`fsync`) and closes it: for a file and a folder alike. */
async function syncPath(path: string): Promise<void> {
  const handle = await nodeFs.open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The port of storage over `workspace.fs` and `Uri.file`. */
export function createVscodeFileSystem(): HistoryFileSystem {
  const fs = workspace.fs;
  const parentOf = (path: string): Uri => Uri.joinPath(Uri.file(path), '..');
  /** The raw stat, with the link bit, or undefined when nothing is at the path. */
  const statOrUndefined = async (path: string): Promise<FileStat | undefined> => {
    try {
      return await fs.stat(Uri.file(path));
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
  };
  /** Deletes one entry, never what is inside it: a folder that holds anything makes it reject. No error when missing. */
  const deleteEntry = async (path: string): Promise<void> => {
    try {
      await fs.delete(Uri.file(path), { recursive: false, useTrash: false });
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  };
  return {
    async stat(path): Promise<EntryStat | undefined> {
      const stat = await statOrUndefined(path);
      if (stat === undefined) {
        return undefined;
      }
      const type = statEntryType(stat.type, FileType);
      // A link whose target is missing is nothing, as for a stat on disk.
      return type === undefined ? undefined : { type, size: stat.size, mtime: stat.mtime };
    },
    readFile(path) {
      return Promise.resolve(fs.readFile(Uri.file(path)));
    },
    // `workspace.fs` reads a file whole; a bounded read needs a handle.
    readFileUpTo(path, limit) {
      return readUpTo(path, limit);
    },
    async writeFile(path, data) {
      await fs.createDirectory(parentOf(path));
      await fs.writeFile(Uri.file(path), data);
    },
    async rename(from, to, overwrite = true) {
      await fs.createDirectory(parentOf(to));
      // With `overwrite` an existing `to` is deleted first: callers guard against a `to` that reaches `from` through a
      // link. Without it, anything at `to` makes the rename reject.
      await fs.rename(Uri.file(from), Uri.file(to), { overwrite });
    },
    async deleteFile(path) {
      const stat = await statOrUndefined(path);
      if (stat === undefined) {
        return;
      }
      // A folder is never ours to delete here. The stat follows links, so a link to a folder is refused too.
      if (statEntryType(stat.type, FileType) === 'directory') {
        throw new Error(`EISDIR: is a folder: ${path}`);
      }
      await deleteEntry(path);
    },
    async deleteEmptyFolder(path) {
      const stat = await statOrUndefined(path);
      if (stat === undefined) {
        return;
      }
      // A file, and a link to a file, are not ours to delete here. A link whose target is missing has no type but the
      // link bit, and goes as the link.
      const type = statEntryType(stat.type, FileType);
      if (type === 'file' || (type === undefined && (stat.type & FileType.SymbolicLink) === 0)) {
        throw new Error(`ENOTDIR: not a folder: ${path}`);
      }
      if ((stat.type & FileType.SymbolicLink) !== 0) {
        // `workspace.fs.delete` looks through a link to count what the folder holds, and refuses a link to a folder that
        // holds anything. The link is all that goes, so it is unlinked directly (storage paths are local).
        try {
          await nodeFs.unlink(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        }
        return;
      }
      // Removes an empty folder, and fails on a folder that holds anything.
      await deleteEntry(path);
    },
    async readDirectory(path) {
      try {
        const entries = await fs.readDirectory(Uri.file(path));
        return entries.map(([name, type]) => [name, listedEntryType(type, FileType)] as const);
      } catch (error) {
        if (isMissing(error)) {
          return [];
        }
        throw error;
      }
    },
    async createDirectory(path) {
      await fs.createDirectory(Uri.file(path));
    },
    // `workspace.fs` has neither fsync nor hard links. Storage paths are local (see `realPath`), so these use `node:fs`.
    syncFile(path) {
      return syncPath(path);
    },
    async syncFolder(path) {
      if (process.platform === 'win32') {
        return;
      }
      try {
        await syncPath(path);
      } catch (error) {
        // Some file systems can't flush a folder; that is not a failure of the names in it.
        if (!FOLDER_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) {
          throw error;
        }
      }
    },
    linkNew(existing, newPath) {
      // link(2) never replaces `newPath` and never follows or enters what is there: anything at the name is EEXIST.
      return nodeFs.link(existing, newPath);
    },
    async createNew(path, data) {
      const file = await nodeFs.open(path, CREATE_NEW, 0o644);
      try {
        await file.writeFile(data);
      } finally {
        await file.close();
      }
    },
    realPath(path) {
      // Storage folders are local paths, and `workspace.fs` has no way to resolve links.
      // `lstat` lets a dangling link tell itself from a missing name, so it isn't taken for a place to create things.
      return resolveRealPath(
        path,
        nodePath,
        (target) => nodeFs.realpath(target),
        (target) => nodeFs.lstat(target),
      );
    },
  };
}
