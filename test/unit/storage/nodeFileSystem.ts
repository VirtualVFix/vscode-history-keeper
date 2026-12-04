// A `HistoryFileSystem` over Node's `fs`, for running `HistoryCore` on a real folder in unit tests. Test helper only:
// the extension itself goes through `workspace.fs`.
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { EntryStat, HistoryFileSystem, ListedEntryType } from '../../../src/core/storage/fileSystem';
import { resolveRealPath } from '../../../src/core/storage/realPath';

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

  async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, data);
  }

  async rename(from: string, to: string): Promise<void> {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    // As the VS Code adapter does: an existing target is deleted first, unless the paths differ only in case.
    if (from.toLowerCase() !== to.toLowerCase() && (await this.stat(to)) !== undefined) {
      await this.delete(to);
    }
    await fsp.rename(from, to);
  }

  async delete(targetPath: string): Promise<void> {
    await fsp.rm(targetPath, { recursive: true, force: true });
  }

  async readDirectory(folderPath: string): Promise<readonly (readonly [string, ListedEntryType])[]> {
    try {
      const entries = await fsp.readdir(folderPath, { withFileTypes: true });
      return await Promise.all(
        entries.map(async (entry): Promise<readonly [string, ListedEntryType]> => {
          if (entry.isSymbolicLink()) {
            const target = await this.stat(path.join(folderPath, entry.name)).catch(() => undefined);
            // A link whose target is missing lists as a link, as in the VS Code adapter.
            return [entry.name, target === undefined || target.type === 'directory' ? 'symlink' : 'file'];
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

  async realPath(target: string): Promise<string> {
    return resolveRealPath(target, path, (p) => fsp.realpath(p));
  }
}
