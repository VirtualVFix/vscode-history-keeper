// Reads a source file's state for the History view: its versions from the store and whether it is gone from disk.
import { FileSystemError, Uri, workspace } from 'vscode';
import type { HistoryStore } from '../contracts';
import type { FileState } from '../core/tree/fileList';

/** How many files are read at once after a change that names many. */
const READ_BATCH = 32;

/** The versions of `sourcePath` and whether it is gone from disk, read in parallel. */
export async function readFileState(store: HistoryStore, sourcePath: string): Promise<FileState> {
  const [versions, deleted] = await Promise.all([store.listVersions(sourcePath), isGone(sourcePath)]);
  return { sourcePath, versions, deleted };
}

/** The state of every path in `paths`, in order, read `READ_BATCH` at a time so a big change doesn't open thousands of files at once. */
export async function readFileStates(store: HistoryStore, paths: readonly string[]): Promise<FileState[]> {
  const states: FileState[] = [];
  for (let start = 0; start < paths.length; start += READ_BATCH) {
    const batch = paths.slice(start, start + READ_BATCH);
    states.push(...(await Promise.all(batch.map((sourcePath) => readFileState(store, sourcePath)))));
  }
  return states;
}

/** True when the file is gone from disk. Any other failure counts as present, so a flaky stat never marks a file deleted. */
async function isGone(path: string): Promise<boolean> {
  try {
    await workspace.fs.stat(Uri.file(path));
    return false;
  } catch (error) {
    return error instanceof FileSystemError && error.code === 'FileNotFound';
  }
}
