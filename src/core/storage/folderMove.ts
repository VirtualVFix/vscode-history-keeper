// Moving storage folders: merging one into another, and removing the folders a delete or a move left empty.
import { META_SUFFIX } from '../../model';
import type { ListedEntryType } from './fileSystem';
import { isInside } from './layout';
import { parseVersionFileName } from './names';
import type { FolderDeps } from './versionFolder';

/**
 * Moves the folder `from` to `to` without losing history on either side. Returns false when `from` doesn't exist or
 * nothing was to move.
 *
 * - `to` doesn't exist: the folder is renamed.
 * - `to` exists: the entries move one by one and folders merge, as `mergeFolder` describes.
 * - `to` is `from` under another case (a rename on a case-insensitive disk): renamed, never merged.
 * - `to` is `from`, or inside it, by path or by real path through a link: nothing moves. The adapter's rename would
 *   delete the source. The link case logs one warning.
 * - `from` is itself a link to a folder: its contents move and the link is deleted once empty, because renaming a
 *   link would point it somewhere else. Links inside `from` are never followed, they move as entries.
 */
export async function mergeMove(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  const { fs, path } = deps;
  const source = await fs.stat(from);
  if (source === undefined) {
    return false;
  }
  // A folder can't move into itself, and a move onto itself is nothing to do.
  if (from === to || isInside(to, from, path)) {
    return false;
  }
  if (await isCaseRename(deps, from, to)) {
    // On a case-insensitive disk `to` already "exists": it is `from`. A merge would move each entry onto itself and
    // keep the old case, so only a rename changes it.
    await fs.rename(from, to);
    return true;
  }
  // The adapter's rename deletes what is at `to` first. Through a link that is `from` itself.
  if (await reachesInto(deps, from, to)) {
    deps.log.warn(`Left ${from} where it is: ${to} reaches it through a link, so the history already sits there.`);
    return false;
  }
  const existing = (await fs.stat(to))?.type;
  if (source.type === 'directory' && (await isLinkEntry(deps, from))) {
    await moveLinkedFolder(deps, from, to, existing);
    return true;
  }
  await moveEntry(deps, from, to, source.type, existing);
  return true;
}

/**
 * Moves one file, replacing what is at `to`. When a plain rename fails (a move to another volume), copies the bytes
 * and deletes the source.
 */
export async function moveFile(deps: FolderDeps, from: string, to: string): Promise<void> {
  const { fs } = deps;
  try {
    await fs.rename(from, to);
  } catch (renameError) {
    let data: Uint8Array;
    try {
      data = await fs.readFile(from);
    } catch {
      // Nothing to copy either: the rename's error says why the move failed.
      throw renameError;
    }
    await fs.writeFile(to, data);
    await fs.delete(from);
  }
}

/**
 * Whether two paths with the same file name are one file under different folder paths, because a symbolic link joins
 * the folders. The adapter's rename deletes what is at the target first, so moving such a file would delete it.
 * Paths that differ only in case are not this: they are a case rename, which keeps the file.
 */
export async function reachSameFile(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  if (from === to || deps.path.basename(from).toLowerCase() !== deps.path.basename(to).toLowerCase() || from.toLowerCase() === to.toLowerCase()) {
    return false;
  }
  return reachesInto(deps, from, to);
}

/**
 * Whether `from` is itself a symbolic link, going by how its parent lists it. The link's real path can't tell, because
 * it differs from the path on a case-insensitive disk too.
 */
async function isLinkEntry(deps: FolderDeps, from: string): Promise<boolean> {
  const { fs, path } = deps;
  const name = path.basename(from);
  return (await fs.readDirectory(path.dirname(from))).some(([entry, type]) => entry === name && type === 'symlink');
}

/**
 * Moves the contents of the folder that the link `from` points to into `to`, then deletes the link when that emptied
 * it. The adapter's delete removes a link without following it, and the folder the link pointed to stays, empty.
 * Renaming the link would leave it pointing at a folder that nobody looks at, so the history would look empty.
 */
async function moveLinkedFolder(deps: FolderDeps, from: string, to: string, existing: ListedEntryType | undefined): Promise<void> {
  if (existing !== undefined && existing !== 'directory') {
    deps.log.warn(`Left ${from} where it is: ${to} is a ${describeType(existing)}, not a folder.`);
    return;
  }
  if (existing === undefined) {
    await deps.fs.createDirectory(to);
  }
  await mergeFolder(deps, from, to);
}

/** Whether `to`, links resolved, is `from` or inside it. */
async function reachesInto(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  return isInside(await deps.fs.realPath(to), await deps.fs.realPath(from), deps.path);
}

/** Deletes `dir` and then each parent while it is empty, stopping before `root`. */
export async function removeEmptyFolders(deps: FolderDeps, dir: string, root: string): Promise<void> {
  let current = dir;
  while (current !== root && isInside(current, root, deps.path)) {
    if (!(await isEmptyFolder(deps, current))) {
      return;
    }
    await deps.fs.delete(current);
    current = deps.path.dirname(current);
  }
}

/**
 * Whether `to` is `from` under another case: the paths differ only in case, and the disk still holds the entry under
 * `from`'s case only, so both names reach the same entry. Two entries that differ only in case (a case-sensitive
 * disk) are different, and so are paths whose parents differ in case, which merge safely as they are.
 */
async function isCaseRename(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  const { fs, path } = deps;
  if (from.toLowerCase() !== to.toLowerCase() || path.dirname(from) !== path.dirname(to)) {
    return false;
  }
  if ((await fs.stat(to)) === undefined) {
    return true;
  }
  const names = new Set((await fs.readDirectory(path.dirname(from))).map(([name]) => name));
  return !(names.has(path.basename(from)) && names.has(path.basename(to)));
}

/**
 * Moves a file, a link or a folder onto `to`, where `existing` is what is there now. Folders merge into a folder, and a
 * file or a link replaces one of its own kind. Any other pairing (a file against a folder, or a link) leaves the
 * source where it is, with a warning: deleting what is at `to` would delete history that is not ours to remove.
 * Returns false when the entry was left where it is.
 */
async function moveEntry(
  deps: FolderDeps,
  from: string,
  to: string,
  type: ListedEntryType,
  existing: ListedEntryType | undefined,
): Promise<boolean> {
  const { fs } = deps;
  if (existing !== undefined && existing !== type) {
    deps.log.warn(`Left ${from} where it is: ${to} is a ${describeType(existing)}, not a ${describeType(type)}.`);
    return false;
  }
  if (type === 'directory' && existing === 'directory') {
    await mergeFolder(deps, from, to);
    return true;
  }
  if (type === 'file') {
    await moveFile(deps, from, to);
    return true;
  }
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (type === 'symlink') {
      throw error;
    }
    // A folder that can't be renamed (another volume) is created there and filled entry by entry.
    await fs.createDirectory(to);
    await mergeFolder(deps, from, to);
  }
  return true;
}

function describeType(type: ListedEntryType): string {
  return type === 'directory' ? 'folder' : type === 'symlink' ? 'link to a folder' : 'file';
}

/**
 * Moves every entry of the folder `from` into the folder `to`, then deletes `from` if that left it empty. The moved
 * entry wins a name clash. An entry that stays (see `moveEntry`) is left in `from`, and a sidecar stays with its
 * version: sidecars are handled after their versions, and a version stays too when a folder is at its sidecar's new
 * name. A moved version without a sidecar removes the sidecar of the version it replaced, but only once it has moved,
 * so a failed move leaves the surviving version its label. A folder at that name is not a label and is kept.
 *
 * `from` may be `to` under another name (parents that differ only in case on a case-insensitive disk): each entry then
 * moves onto itself and stays, so deleting `from` without the emptiness check would delete the history it just merged.
 */
async function mergeFolder(deps: FolderDeps, from: string, to: string): Promise<void> {
  const { fs, path } = deps;
  const listed = await fs.readDirectory(from);
  const names = new Set(listed.map(([name]) => name));
  const existing = new Map(await fs.readDirectory(to));
  // A sidecar follows its version: it is handled after the version, and stays when the version stays.
  const isSidecar = ([name]: readonly [string, ListedEntryType]): boolean => isSidecarOf(name, names);
  const entries = [...listed.filter((entry) => !isSidecar(entry)), ...listed.filter(isSidecar)];
  const stayed = new Set<string>();
  for (const [name, type] of entries) {
    if (stayed.has(name)) {
      continue;
    }
    const target = path.join(to, name);
    const isVersion = type === 'file' && parseVersionFileName(name) !== undefined;
    const sidecarThere = existing.get(name + META_SUFFIX);
    // A version whose sidecar can't follow it (a folder is at the sidecar's new name) stays, so it keeps its label.
    if (isVersion && names.has(name + META_SUFFIX) && sidecarThere !== undefined && sidecarThere !== 'file') {
      deps.log.warn(`Left ${path.join(from, name)} where it is: ${target + META_SUFFIX} is a ${describeType(sidecarThere)}, not a file.`);
      stayed.add(name + META_SUFFIX);
      continue;
    }
    const moved = await moveEntry(deps, path.join(from, name), target, type, existing.get(name));
    if (isVersion && !moved) {
      stayed.add(name + META_SUFFIX);
    }
    // A version that comes without a sidecar must not keep the label of the version it replaced. The old sidecar goes
    // only now: had the move failed, the surviving version would have lost its label. A folder of that name is not a
    // label, and stays.
    if (isVersion && moved && !names.has(name + META_SUFFIX) && sidecarThere === 'file' && !(await fs.stat(path.join(from, name)))) {
      await fs.delete(target + META_SUFFIX);
    }
  }
  if (await isEmptyFolder(deps, from)) {
    await fs.delete(from);
  }
}

/** Whether `name` is the sidecar of a version file that is in the same folder, whose names are `names`. */
function isSidecarOf(name: string, names: ReadonlySet<string>): boolean {
  return name.endsWith(META_SUFFIX) && names.has(name.slice(0, -META_SUFFIX.length)) && parseVersionFileName(name.slice(0, -META_SUFFIX.length)) !== undefined;
}

async function isEmptyFolder(deps: FolderDeps, dir: string): Promise<boolean> {
  return (await deps.fs.readDirectory(dir)).length === 0;
}
