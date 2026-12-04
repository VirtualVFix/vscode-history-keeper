// File access of the hooks, all through `workspace.fs` so it works on any file system VS Code can reach.
import { FileSystemError, FileType, Uri, workspace, type FileStat } from 'vscode';

/** Whether `error` says the file or folder is not there. */
export function isFileNotFound(error: unknown): boolean {
  return error instanceof FileSystemError && (error.code === 'FileNotFound' || /FileNotFound|EntryNotFound/.test(error.name));
}

/** What `workspace.fs.stat` says about `path`, or undefined when it doesn't exist. Other errors are thrown. */
export async function statPath(path: string): Promise<FileStat | undefined> {
  try {
    return await workspace.fs.stat(Uri.file(path));
  } catch (error) {
    if (isFileNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Whether `stat` is a file (a link to a file counts). */
export function isFileStat(stat: FileStat | undefined): stat is FileStat {
  return stat !== undefined && (stat.type & FileType.File) !== 0;
}

/** The bytes of the file at `path`. */
export function readBytes(path: string): Thenable<Uint8Array> {
  return workspace.fs.readFile(Uri.file(path));
}
