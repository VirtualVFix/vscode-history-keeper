// Moving history along with its sources: one file's versions, a source folder's storage folder, or a whole storage root
// when the storage settings change or a project moved.
import { META_SUFFIX, PROJECT_FILE, type FileLocation, type Version } from '../../model';
import {
  deleteEmptyFolderQuietly,
  existingAt,
  mergeMove,
  moveVersionPair,
  reachSameFile,
  removeEmptyFolders,
  type MergeContext,
  type PairHints,
} from './folderMove';
import { versionFileName } from './names';
import type { FolderDeps } from './versionFolder';

/**
 * Moves `versions`, the versions of the file at `from`, to the folder and name of `to`, each with its sidecar, as
 * `moveVersionPair` does: a clash with a different version leaves the source pair where it is, with a warning that
 * names both paths, and the same version at the destination drops the source copy. A version stays where it is too
 * when its new name or its sidecar's new name is a folder or a link, or when the destination is the same file reached
 * through a symbolic link. Then removes the folders left empty. Returns false when `versions` is empty.
 */
export async function moveFileVersions(deps: FolderDeps, versions: readonly Version[], from: FileLocation, to: FileLocation): Promise<boolean> {
  const { fs, path } = deps;
  if (versions.length === 0) {
    return false;
  }
  const ctx: MergeContext = { left: [], destinationRoot: to.storageRoot };
  let warnedAboutLink = false;
  // The listings tell a link from a file; a stat follows the link, and finds nothing where it leads out of the root. A
  // version that arrives later is caught by the move itself, which never replaces.
  const atDestination = new Map(await fs.readDirectory(to.versionDir));
  const atSource = new Map(await fs.readDirectory(from.versionDir));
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
    const hints: PairHints = {
      existing: await existingAt(deps, atDestination, destination),
      existingSidecar: await existingAt(deps, atDestination, destination + META_SUFFIX),
      hasSidecar: atSource.get(path.basename(version.versionPath) + META_SUFFIX) === 'file',
      strictSidecar: true,
    };
    await moveVersionPair(deps, version.versionPath, destination, hints, ctx);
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
  const moved = await mergeMove(deps, fromDir, toDir, { left: [], destinationRoot: to.storageRoot });
  if (moved) {
    await removeEmptyFolders(deps, path.dirname(fromDir), from.storageRoot);
  }
  return moved;
}

/** What `moveStorageRoot` needs to know about the two roots. */
export interface RootMove {
  /** The root to move. */
  readonly from: string;
  /** Where it goes. */
  readonly to: string;
  /** Whether `from` is a folder mode root of a project, which may hold a `project.json` that names the project. */
  readonly hasIdentity: boolean;
  /** Whether `to` is a root that has no `project.json` of its own (project mode), so the one of `from` is not carried over. */
  readonly dropIdentity: boolean;
  /** Collects what stays. */
  readonly ctx: MergeContext;
}

/**
 * Merge-moves a storage root, as `mergeMove` does. The `project.json` of a folder mode root names the project and is
 * no history: it is never merged into a root that exists, and it travels only with a folder rename between two folder
 * mode roots. A `project.json` that is a folder is history and moves like any other entry. Returns false when `from`
 * doesn't exist or is `to`. The caller writes the identity the new root needs, then calls `removeEmptiedRoot`.
 */
export async function moveStorageRoot(deps: FolderDeps, move: RootMove): Promise<boolean> {
  const { fs, path } = deps;
  const { from, to } = move;
  const ctx: MergeContext = { ...move.ctx, destinationRoot: to };
  if (from === to) {
    return false;
  }
  const identity = path.join(from, PROJECT_FILE);
  if (!move.hasIdentity || (await fs.stat(identity))?.type !== 'file') {
    return mergeMove(deps, from, to, ctx);
  }
  const destinationExists = (await fs.stat(to)) !== undefined;
  if (!destinationExists && !move.dropIdentity) {
    // The whole root is renamed, and its `project.json` is the new root's too. When the rename fails and the move goes
    // entry by entry, the identity stays behind: the old root keeps naming the project until `removeEmptiedRoot`.
    return mergeMove(deps, from, to, { ...ctx, skip: identity });
  }
  const atDestination = await fs.stat(path.join(to, PROJECT_FILE));
  if (atDestination !== undefined && atDestination.type !== 'file') {
    deps.log.warn(`Did not move ${identity}: it only names the project, and ${path.join(to, PROJECT_FILE)} is a folder of history.`);
  }
  if (!destinationExists) {
    // Not renamed: the root's own `project.json` would come along, and `to` has no use for it.
    await fs.createDirectory(to);
  }
  return mergeMove(deps, from, to, { ...ctx, skip: identity });
}

/**
 * Deletes a folder mode root that a move emptied: its `project.json` goes when nothing else is left in the root, and
 * then the root itself. A root that still holds anything else stays whole, `project.json` included, so it can be moved
 * again. Returns whether the root is gone.
 */
export async function removeEmptiedRoot(deps: FolderDeps, root: string): Promise<boolean> {
  const { fs, path } = deps;
  const entries = await fs.readDirectory(root);
  const identity = entries.find(([name]) => name === PROJECT_FILE);
  if (entries.length > 1 || (entries.length === 1 && identity?.[1] !== 'file')) {
    return false;
  }
  if (identity !== undefined) {
    await fs.deleteFile(path.join(root, PROJECT_FILE));
  }
  return deleteEmptyFolderQuietly(deps, root);
}
