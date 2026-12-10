// A `HistoryFileSystem` over Node's `fs`, for running `HistoryCore` on a real folder in unit tests. Test helper only:
// the extension itself goes through `workspace.fs`.
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { EntryStat, HistoryFileSystem, ListedEntryType } from '../../../src/core/storage/fileSystem';
import { resolveRealPath } from '../../../src/core/storage/realPath';
import { readUpTo } from '../../../src/storage/localFiles';

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** The port over `node:fs/promises`. */
export class NodeFileSystem implements HistoryFileSystem {
  async stat(filePath: string): Promise<EntryStat | undefined> {
    try {
      const stat = await fsp.stat(filePath);
      return { type: stat.isDirectory() ? 'directory' : 'file', size: stat.size, mtime: stat.mtimeMs };
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async readFile(filePath: string): Promise<Uint8Array> {
    return new Uint8Array(await fsp.readFile(filePath));
  }

  readFileUpTo(filePath: string, limit: number): Promise<Uint8Array> {
    return readUpTo(filePath, limit);
  }

  async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, data);
  }

  async rename(from: string, to: string, overwrite = true): Promise<void> {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    if (!overwrite) {
      // As the VS Code adapter does: anything at the target stops the move, unless it is the source under another case.
      const existing = await fsp.lstat(to).catch(() => undefined);
      if (existing !== undefined && !(await this.isSameEntry(from, existing))) {
        throw Object.assign(new Error(`EEXIST: something is already at ${to}`), { code: 'EEXIST' });
      }
    } else if (from.toLowerCase() !== to.toLowerCase() && (await this.stat(to)) !== undefined) {
      // As the VS Code adapter does: an existing target is deleted first, unless the paths differ only in case.
      await this.deleteEntry(to);
    }
    await fsp.rename(from, to);
  }

  /** Whether `other` (an lstat) is the entry at `from`: one entry reached under two spellings of its name. */
  private async isSameEntry(from: string, other: { readonly dev: number; readonly ino: number }): Promise<boolean> {
    const own = await fsp.lstat(from).catch(() => undefined);
    return own !== undefined && own.dev === other.dev && own.ino === other.ino;
  }

  /** Deletes what is at `target` the way the VS Code adapter's rename does before it moves: a folder goes with its contents. */
  private async deleteEntry(target: string): Promise<void> {
    await fsp.rm(target, { recursive: true, force: true });
  }

  /** What is at the path as a listing of its folder would say, or undefined when nothing is there (not even a link). */
  private async listedAs(targetPath: string): Promise<ListedEntryType | undefined> {
    const own = await fsp.lstat(targetPath).catch((error: unknown) => (isNotFound(error) ? undefined : Promise.reject(error)));
    if (own === undefined) {
      return undefined;
    }
    if (!own.isSymbolicLink()) {
      return own.isDirectory() ? 'directory' : 'file';
    }
    // A link whose target is missing lists as a link to a folder, as in the VS Code adapter.
    const target = await this.stat(targetPath);
    return target === undefined || target.type === 'directory' ? 'symlink' : 'fileLink';
  }

  async deleteFile(targetPath: string): Promise<void> {
    const found = await this.listedAs(targetPath);
    if (found === 'directory' || found === 'symlink') {
      throw Object.assign(new Error(`EISDIR: is a folder: ${targetPath}`), { code: 'EISDIR' });
    }
    if (found !== undefined) {
      await fsp.unlink(targetPath);
    }
  }

  async deleteEmptyFolder(targetPath: string): Promise<void> {
    const found = await this.listedAs(targetPath);
    if (found === 'file' || found === 'fileLink') {
      throw Object.assign(new Error(`ENOTDIR: not a folder: ${targetPath}`), { code: 'ENOTDIR' });
    }
    // A link to a folder (or to nothing) is deleted as the link, as `workspace.fs.delete` does.
    if (found === 'symlink') {
      await fsp.unlink(targetPath);
    } else if (found === 'directory') {
      await fsp.rmdir(targetPath);
    }
  }

  async readDirectory(folderPath: string): Promise<readonly (readonly [string, ListedEntryType])[]> {
    try {
      const entries = await fsp.readdir(folderPath, { withFileTypes: true });
      return await Promise.all(
        entries.map(async (entry): Promise<readonly [string, ListedEntryType]> => {
          if (entry.isSymbolicLink()) {
            const target = await this.stat(path.join(folderPath, entry.name)).catch(() => undefined);
            // A link whose target is missing lists as a link to a folder, as in the VS Code adapter.
            return [entry.name, target === undefined || target.type === 'directory' ? 'symlink' : 'fileLink'];
          }
          return [entry.name, entry.isDirectory() ? 'directory' : 'file'];
        }),
      );
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
  }

  async createDirectory(folderPath: string): Promise<void> {
    await fsp.mkdir(folderPath, { recursive: true });
  }

  async syncFile(filePath: string): Promise<void> {
    const file = await fsp.open(filePath, 'r');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async syncFolder(folderPath: string): Promise<void> {
    if (process.platform === 'win32') {
      return;
    }
    try {
      const folder = await fsp.open(folderPath, 'r');
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    } catch (error) {
      // As the VS Code adapter: a file system that can't flush a folder is not a failure.
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (!['EPERM', 'EISDIR', 'EINVAL', 'EBADF'].includes(code)) {
        throw error;
      }
    }
  }

  async linkNew(existing: string, newPath: string): Promise<void> {
    await fsp.link(existing, newPath);
  }

  async createNew(filePath: string, data: Uint8Array): Promise<void> {
    // 'wx' is O_CREAT | O_EXCL: a link at the name counts as taken and is never followed.
    await fsp.writeFile(filePath, data, { flag: 'wx' });
  }

  async realPath(target: string): Promise<string> {
    return resolveRealPath(
      target,
      path,
      (p) => fsp.realpath(p),
      (p) => fsp.lstat(p),
    );
  }
}
