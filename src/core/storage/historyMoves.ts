// Moving history along with its sources: one file's versions, a source folder's storage folder, or every storage root
// when the storage settings change.
import type { StorageTarget } from '../../contracts';
import { META_SUFFIX, PROJECT_FILE, type FileLocation, type ProjectInfo, type Version } from '../../model';
import { mergeMove, moveFile, reachSameFile, removeEmptyFolders } from './folderMove';
import { externalRoot, projectStorageRoot } from './layout';
import { versionFileName } from './names';
import { writeProjectFileIfMissing } from './projectFile';
import type { FolderDeps } from './versionFolder';

/**
 * Moves `versions`, the versions of the file at `from`, to the folder and name of `to`, each with its sidecar. A moved
 * version wins a name clash, and a clashing version's sidecar is deleted when the moved one has none. That sidecar
 * goes only after the version has moved, so a move that fails leaves the version it would have replaced with its
 * label. A version stays where it is, with a warning, when its new name or its sidecar's new name is a folder, or when
 * the destination is the same file reached through a symbolic link. Then removes the folders left empty. Returns
 * false when `versions` is empty.
 */
export async function moveFileVersions(deps: FolderDeps, versions: readonly Version[], from: FileLocation, to: FileLocation): Promise<boolean> {
  const { fs, path } = deps;
  let warnedAboutLink = false;
  for (const version of versions) {
    const destination = path.join(to.versionDir, versionFileName(to, version.timestamp));
    if (destination === version.versionPath) {
      continue;
    }
    if (await reachSameFile(deps, version.versionPath, destination)) {
      // One warning per file, not one per version.
      if (!warnedAboutLink) {
        deps.log.warn(`Left the versions of ${from.sourcePath} where they are: ${to.sourcePath} reaches the same history through a link.`);
        warnedAboutLink = true;
      }
      continue;
    }
    const existing = await fs.stat(destination);
    if (existing?.type === 'directory') {
      deps.log.warn(`Left ${version.versionPath} where it is: ${destination} is a folder.`);
      continue;
    }
    // The sidecar is moved, or deleted when the version has none: either would take a folder of that name with it.
    if ((await fs.stat(destination + META_SUFFIX))?.type === 'directory') {
      deps.log.warn(`Left ${version.versionPath} where it is: ${destination + META_SUFFIX} is a folder.`);
      continue;
    }
    const hasSidecar = (await fs.stat(version.versionPath + META_SUFFIX)) !== undefined;
    // Without a clash the sidecar goes first, so the version never shows up without it. With one, the version goes
    // first: a sidecar moved onto the destination's would take its label while that version is still there.
    if (hasSidecar && existing === undefined) {
      await moveFile(deps, version.versionPath + META_SUFFIX, destination + META_SUFFIX);
    }
    await moveFile(deps, version.versionPath, destination);
    if (hasSidecar && existing !== undefined) {
      await moveFile(deps, version.versionPath + META_SUFFIX, destination + META_SUFFIX);
    } else if (!hasSidecar) {
      // A version without a sidecar must not take on the label of the version it replaced.
      await fs.delete(destination + META_SUFFIX);
    }
  }
  if (versions.length === 0) {
    return false;
  }
  await removeEmptyFolders(deps, from.versionDir, from.storageRoot);
  return true;
}

/**
 * Merge-moves the storage folder of the source folder at `from` to the one of the source folder at `to`, then removes
 * the folders left empty. Returns false when the source folder had no storage folder.
 */
export async function moveFolderVersions(deps: FolderDeps, from: FileLocation, to: FileLocation): Promise<boolean> {
  const { path } = deps;
  const fromDir = path.join(from.versionDir, path.basename(from.sourcePath));
  const toDir = path.join(to.versionDir, path.basename(to.sourcePath));
  const moved = await mergeMove(deps, fromDir, toDir);
  if (moved) {
    await removeEmptyFolders(deps, path.dirname(fromDir), from.storageRoot);
  }
  return moved;
}

/**
 * Merge-moves each project's storage root from `previous` to `next`, and `_external` when the storage folder changed.
 * A root moved into `folder` mode gets a `project.json`; one moved into `project` mode loses it.
 */
export async function moveStorage(
  deps: FolderDeps,
  projects: readonly ProjectInfo[],
  previous: StorageTarget,
  next: StorageTarget,
): Promise<void> {
  const { fs, path } = deps;
  for (const project of projects) {
    const from = projectStorageRoot(project, previous, path);
    const to = projectStorageRoot(project, next, path);
    if (from === to || !(await mergeMove(deps, from, to))) {
      continue;
    }
    if (next.mode === 'folder') {
      await writeProjectFileIfMissing(fs, path, to, project);
    } else {
      // `project.json` belongs to folder mode only.
      await fs.delete(path.join(to, PROJECT_FILE));
    }
  }
  if (previous.folder !== next.folder) {
    await mergeMove(deps, externalRoot(previous, path), externalRoot(next, path));
  }
}
