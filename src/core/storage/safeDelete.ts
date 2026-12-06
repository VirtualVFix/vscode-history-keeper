// Deleting only what storage owns. The port has no recursive delete; these helpers add the check that a file is a file.
import type { FolderDeps } from './versionFolder';

/**
 * Deletes the file at `filePath`, after a stat says it is a file. A folder there stays, with a warning: it is not a
 * version or a sidecar, and whatever it holds is not ours. Nothing there is nothing to delete. Returns whether a file
 * was deleted.
 */
export async function deleteIfFile(deps: FolderDeps, filePath: string): Promise<boolean> {
  const stat = await deps.fs.stat(filePath);
  if (stat === undefined) {
    return false;
  }
  if (stat.type !== 'file') {
    deps.log.warn(`Left ${filePath} where it is: it is a folder, not a file.`);
    return false;
  }
  await deps.fs.deleteFile(filePath);
  return true;
}
