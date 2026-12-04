// `HistoryFileSystem` over `workspace.fs`, so reading and writing work on local and remote file systems alike. Only
// `realPath` needs a local path: `workspace.fs` can't resolve links.
import { promises as nodeFs } from 'node:fs';
import * as nodePath from 'node:path';
import { FileSystemError, FileType, Uri, workspace } from 'vscode';
import type { EntryStat, HistoryFileSystem } from '../core/storage/fileSystem';
import { listedEntryType, statEntryType } from '../core/storage/fileTypes';
import { resolveRealPath } from '../core/storage/realPath';

/** Error codes that mean "there is nothing at this path". */
const MISSING_CODES = new Set(['FileNotFound', 'FileNotADirectory', 'ENOENT', 'ENOTDIR']);

/** Whether an error from `workspace.fs` means the path doesn't exist. */
function isMissing(error: unknown): boolean {
  if (error instanceof FileSystemError && MISSING_CODES.has(error.code)) {
    return true;
  }
  // Some providers throw a plain error whose name or message carries the code.
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /EntryNotFound|FileNotFound|FileNotADirectory|ENOENT|ENOTDIR/.test(text);
}

/** The port of storage over `workspace.fs` and `Uri.file`. */
export function createVscodeFileSystem(): HistoryFileSystem {
  const fs = workspace.fs;
  const parentOf = (path: string): Uri => Uri.joinPath(Uri.file(path), '..');
  return {
    async stat(path): Promise<EntryStat | undefined> {
      try {
        const stat = await fs.stat(Uri.file(path));
        const type = statEntryType(stat.type, FileType);
        // A link whose target is missing is nothing, as for a stat on disk.
        return type === undefined ? undefined : { type, size: stat.size, mtime: stat.mtime };
      } catch (error) {
        if (isMissing(error)) {
          return undefined;
        }
        throw error;
      }
    },
    readFile(path) {
      return Promise.resolve(fs.readFile(Uri.file(path)));
    },
    async writeFile(path, data) {
      await fs.createDirectory(parentOf(path));
      await fs.writeFile(Uri.file(path), data);
    },
    async rename(from, to) {
      await fs.createDirectory(parentOf(to));
      // `overwrite` deletes an existing `to` first. Callers guard against a `to` that reaches `from` through a link.
      await fs.rename(Uri.file(from), Uri.file(to), { overwrite: true });
    },
    async delete(path) {
      try {
        await fs.delete(Uri.file(path), { recursive: true });
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
      }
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
    realPath(path) {
      // Storage folders are local paths, and `workspace.fs` has no way to resolve links.
      return resolveRealPath(path, nodePath, (target) => nodeFs.realpath(target));
    },
  };
}
