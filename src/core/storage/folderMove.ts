// Moving storage folders: merging one into another, and removing the folders a delete or a move left empty.
import { randomBytes } from 'node:crypto';
import { META_SUFFIX } from '../../model';
import { confirmPlainCopy } from './durable';
import type { ListedEntryType } from './fileSystem';
import { isInside } from './layout';
import { parseVersionFileName, tempFileName } from './names';
import { sameBytes } from './rules';
import { deleteIfFile } from './safeDelete';
import type { FolderDeps } from './versionFolder';

/** What a merge collects while it runs, and what it never moves. */
export interface MergeContext {
  /**
   * Source paths left where they were because something different was in the way. The merge adds to it, and each one
   * is also named in the log.
   */
  readonly left: string[];
  /** A source path the merge never moves: the `project.json` of a storage root, which names a project and is no history. */
  readonly skip?: string;
  /**
   * Entries of the folder the merge starts in (not of the folders below it) that it never moves. A storage root's archives
   * and the files the archive layer keeps beside them are moved under their own lock, by the archive mover.
   */
  readonly skipTop?: (name: string, type: ListedEntryType) => boolean;
  /**
   * The folder the merge starts in is never renamed as a whole, even when `to` doesn't exist: `to` is created and the
   * entries move one by one. For a root that holds archive files, whose locks belong to other windows.
   */
  readonly entryByEntry?: boolean;
  /**
   * The storage root the merge moves into. A source dropped because the destination holds the same bytes goes only once
   * that copy and the folders up to this root are synced (HK-31). Without it, only the copy's own folder is synced.
   */
  readonly destinationRoot?: string;
}

/** What is known about the destination of a version before it moves, so a folder merge reads each folder only once. */
export interface PairHints {
  /** What is at the version's new name. */
  readonly existing: ListedEntryType | undefined;
  /** What is at its sidecar's new name. */
  readonly existingSidecar: ListedEntryType | undefined;
  /** Whether the version has a sidecar (a file next to it). */
  readonly hasSidecar: boolean;
  /** A folder at the sidecar's new name stops the move even when the version has no sidecar. A file's move asks for it. */
  readonly strictSidecar?: boolean;
}

/** What `moveVersionPair` did: moved the pair, dropped the source because the destination holds the same, or left it. */
export type PairOutcome = 'moved' | 'dropped' | 'left';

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
export async function mergeMove(deps: FolderDeps, from: string, to: string, ctx: MergeContext = { left: [] }): Promise<boolean> {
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
    await fs.rename(from, to, false);
    return true;
  }
  // The adapter's rename deletes what is at `to` first. Through a link that is `from` itself.
  if (await reachesInto(deps, from, to)) {
    deps.log.warn(`Left ${from} where it is: ${to} reaches it through a link, so the history already sits there.`);
    return false;
  }
  let existing = (await fs.stat(to))?.type;
  if (source.type === 'directory' && (await isLinkEntry(deps, from))) {
    await moveLinkedFolder(deps, from, to, existing, ctx);
    return true;
  }
  if (ctx.entryByEntry === true && source.type === 'directory' && existing === undefined) {
    await fs.createDirectory(to);
    existing = 'directory';
  }
  await moveEntry(deps, from, to, source.type, existing, ctx);
  return true;
}

/**
 * Moves one file and never replaces what is at `to`. Returns false, with nothing changed, when something is there: the
 * rename rejects while `to` is taken, and the copy below is not made. When a plain rename fails for another reason (a
 * move to another volume), copies the bytes and deletes the source. The source is deleted last, so a failure at any
 * step leaves it readable.
 */
export async function moveFile(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  const { fs } = deps;
  try {
    await fs.rename(from, to, false);
    return true;
  } catch (renameError) {
    // A listing, not a stat: a stat follows a link, and finds nothing where a link leads out of the storage root.
    if ((await listedAt(deps, to)) !== undefined) {
      return false;
    }
    let data: Uint8Array;
    try {
      data = await fs.readFile(from);
    } catch {
      // Nothing to copy either: the rename's error says why the move failed.
      throw renameError;
    }
    // Something may have arrived while the file was read.
    if ((await listedAt(deps, to)) !== undefined) {
      return false;
    }
    // Staged, so a copy that stops part way never sits at `to` where a retry would read it as an independent version.
    if ((await placeNew(deps, to, data)) === 'taken') {
      return false;
    }
    await fs.deleteFile(from);
    return true;
  }
}

/**
 * Puts `data` at `to` without replacing anything: writes it to a staged name that only this call owns (a temp name, which
 * listings ignore), then renames it into place without overwrite. A failure deletes the staged file and nothing else.
 * Returns 'taken', with nothing changed at `to`, when something is there after the failure; any other failure is
 * rethrown.
 */
export async function placeNew(deps: FolderDeps, to: string, data: Uint8Array): Promise<'placed' | 'taken'> {
  const { fs, path } = deps;
  const staged = path.join(path.dirname(to), tempFileName(path.basename(to), randomBytes(4).toString('hex')));
  try {
    await fs.writeFile(staged, data);
    await fs.rename(staged, to, false);
    return 'placed';
  } catch (error) {
    await deleteIfFile(deps, staged).catch(() => undefined);
    if ((await listedAt(deps, to).catch(() => undefined)) !== undefined) {
      return 'taken';
    }
    throw error;
  }
}

/**
 * Takes back the label copy a move put at `label` (it wrote `written` there) when the version move did not happen.
 *
 * Nothing is deleted by the label's path after a check: another label can replace the file between the check and the
 * delete, and the delete would remove it. So the name is claimed first, by renaming `label` to a staged name that only
 * this call uses, without overwrite. What is at the staged name can no longer be replaced by anyone else, and the check
 * and the delete work on it:
 *
 * - Before the claim, `label` is looked at: when it does not hold `written` (nothing there, a folder, other bytes), it is
 *   not the move's copy and belongs to someone, so it is left in place, with no claim and no warning. This look is only
 *   advisory: a look that fails goes on to the claim, and a swap after the look still ends parked, as below.
 * - Nothing could be claimed (the rename fails): when the label's folder lists nothing at `label`, nothing more happens.
 *   A copy that could not be claimed stays where it is, with a warning.
 * - The claimed file holds `written`: it is the move's own copy, and is deleted under the staged name.
 * - Anything else (another label, a folder, a file that can't be read) is not the move's own copy, and stays parked at
 *   the staged name, with one warning that names both paths. It is not renamed back onto `label`: on the host a
 *   no-overwrite rename checks first and renames after, so putting it back could overwrite a label that arrives in
 *   between. Parking loses nothing, since the entry is still there under a temp name in the same folder.
 *
 * Best effort: the caller is already reporting a failure or a clash.
 */
export async function takeBackLabelCopy(deps: FolderDeps, label: string, written: Uint8Array): Promise<void> {
  const { fs, path } = deps;
  // A label that is not our copy is someone's: leave it be rather than claim it. A look that fails goes on to the claim,
  // which decides.
  if (!(await holdsBytes(deps, label, written).catch(() => true))) {
    return;
  }
  const claimed = path.join(path.dirname(label), tempFileName(path.basename(label), randomBytes(4).toString('hex')));
  try {
    await fs.rename(label, claimed, false);
  } catch {
    // A listing that fails counts as nothing there: the caller already reports the failed move or the clash.
    const stillThere = await listedAt(deps, label).catch(() => undefined);
    if (stillThere !== undefined) {
      deps.log.warn(`Left ${label} where it is: the move could not take back its label copy from there.`);
    }
    return;
  }
  const isOurCopy = await holdsBytes(deps, claimed, written).catch(() => false);
  if (isOurCopy) {
    // A failed delete leaves a temp file that listings ignore; it is never retried by path.
    await fs.deleteFile(claimed).catch(() => undefined);
    return;
  }
  deps.log.warn(`Kept the entry that was at ${label} as ${claimed}: it is not, or could not be read as, the move's own label copy.`);
}

/** Whether the file at `filePath` holds exactly `bytes`. Sizes first, so a file of another size is not read. */
async function holdsBytes(deps: FolderDeps, filePath: string, bytes: Uint8Array): Promise<boolean> {
  const stat = await deps.fs.stat(filePath);
  return stat?.type === 'file' && stat.size === bytes.byteLength && sameBytes(await deps.fs.readFile(filePath), bytes);
}

/**
 * What the listing of its folder says is at `path`, or undefined when nothing is. Unlike a stat it tells a link from
 * what the link points to, and it finds a link that leads out of the storage root.
 */
export async function listedAt(deps: FolderDeps, path: string): Promise<ListedEntryType | undefined> {
  const name = deps.path.basename(path);
  const entries = await deps.fs.readDirectory(deps.path.dirname(path));
  const exact = entries.find(([entry]) => entry === name);
  if (exact !== undefined) {
    return exact[1];
  }
  // On a disk that ignores case, a name that differs only in case is the same entry, and the listing shows it under the
  // case it was made with. A stat tells the two disks apart: it finds the entry only where the names are one.
  const variant = entries.find(([entry]) => entry.toLowerCase() === name.toLowerCase());
  return variant !== undefined && (await deps.fs.stat(path)) !== undefined ? variant[1] : undefined;
}

/**
 * What is at `target`, given the listing of its folder: the listed entry of that name, or else an entry whose name
 * differs only in case, which on a disk that ignores case is the same entry and clashes. An empty listing has nothing
 * to clash with, so it costs no stat.
 */
export async function existingAt(
  deps: FolderDeps,
  listing: ReadonlyMap<string, ListedEntryType>,
  target: string,
): Promise<ListedEntryType | undefined> {
  const listed = listing.get(deps.path.basename(target));
  if (listed !== undefined || listing.size === 0) {
    return listed;
  }
  const stat = await deps.fs.stat(target);
  return stat === undefined ? undefined : stat.type;
}

/**
 * Moves the version file `from` to `to` together with its sidecar, never replacing a version that is there.
 *
 * - Nothing at `to`: the sidecar is copied to its new name first (never replacing a label that is there), so the
 *   version never shows up without its label, then the version moves, then the source sidecar goes. A failed move
 *   takes the copy back and rethrows, so a retry finds the source pair whole. See `takeBackLabelCopy`: it leaves a label
 *   that does not hold the bytes this move wrote where it is, else claims the name by a rename, deletes the claimed file
 *   only when it holds those bytes, and parks any other entry under the temp name with a warning.
 * - A version without a sidecar onto a label with no version: the version stays, the label is someone's.
 * - A version at `to` with the same bytes, and a sidecar with the same bytes (or none on both sides): the source pair
 *   is dropped, the destination already has it.
 * - Any other version at `to`: the source pair stays where it is, with a warning that names both paths, and `from` is
 *   added to `ctx.left`.
 * - A folder or a link where the version or its sidecar would go: the pair stays, as above.
 * - Something arrives at the version's new name after the destination was listed: the move finds it taken, takes its
 *   sidecar copy back (it would label what arrived), and the pair stays, as above. A different label already there when
 *   the rollback looks stays where it is; one that arrives after the look is parked under a temp name with a warning.
 * - `to` is `from` under another case on a case-insensitive disk: renamed, like any rename that only changes case.
 */
export async function moveVersionPair(deps: FolderDeps, from: string, to: string, hints: PairHints, ctx: MergeContext): Promise<PairOutcome> {
  const { fs } = deps;
  if (hints.existing !== undefined && hints.existing !== 'file') {
    return leave(deps, ctx, from, `${to} is a ${describeType(hints.existing)}, not a file.`);
  }
  if ((hints.hasSidecar || hints.strictSidecar === true) && hints.existingSidecar !== undefined && hints.existingSidecar !== 'file') {
    return leave(deps, ctx, from, `${to + META_SUFFIX} is a ${describeType(hints.existingSidecar)}, not a file.`);
  }
  if (from.toLowerCase() === to.toLowerCase()) {
    // The same entry under another case, or (on a disk that tells them apart) two entries that differ in case only:
    // the first is a rename, and the second stays untouched rather than risk deleting one of them.
    if (await isCaseOnlyRename(deps, from, to)) {
      const sidecarMoved = !hints.hasSidecar || (await moveFile(deps, from + META_SUFFIX, to + META_SUFFIX));
      return sidecarMoved && (await moveFile(deps, from, to)) ? 'moved' : leave(deps, ctx, from, `${to} was taken meanwhile.`);
    }
    return 'left';
  }
  if (hints.existing === 'file') {
    if (await sameVersionPair(deps, from, to, hints)) {
      // Found, not written by this move: it may not be on the disk yet, so it is synced before the source goes (HK-31).
      const unconfirmed = await confirmPlainCopy(deps, to, hints.hasSidecar ? to + META_SUFFIX : undefined, rootOf(deps, ctx, to));
      if (unconfirmed !== undefined) {
        return leave(deps, ctx, from, unconfirmed);
      }
      await deleteIfFile(deps, from);
      if (hints.hasSidecar) {
        await deleteIfFile(deps, from + META_SUFFIX);
      }
      return 'dropped';
    }
    return leave(deps, ctx, from, `${to} holds a different version or label with the same name.`);
  }
  if (!hints.hasSidecar) {
    // A label at the new name is not one this move wrote, and moving the version there would hand it that label. It is
    // someone's, so it is never deleted: the version stays.
    if (hints.existingSidecar === 'file') {
      return leave(deps, ctx, from, `${to + META_SUFFIX} is a label of another version, and ${from} has none.`);
    }
    if (!(await moveFile(deps, from, to))) {
      return leave(deps, ctx, from, `${to} was taken meanwhile.`);
    }
    return 'moved';
  }
  const label = await fs.readFile(from + META_SUFFIX);
  if ((await placeNew(deps, to + META_SUFFIX, label)) === 'taken') {
    // Never replaced: it belongs to a version of another history, which arrived after the destination was listed.
    return leave(deps, ctx, from, `${to + META_SUFFIX} was taken meanwhile.`);
  }
  let moved: boolean;
  try {
    moved = await moveFile(deps, from, to);
  } catch (error) {
    // Best effort: the move's error is the one to report. A version at `to` with the source's bytes is this move's own
    // copy (only the delete of the source failed), and keeps the label it came with.
    if (!(await sameFileBytes(deps, from, to).catch(() => false))) {
      await takeBackLabelCopy(deps, to + META_SUFFIX, label);
    }
    throw error;
  }
  if (!moved) {
    // Something else took the version's new name: the label copy would label that, not this version. A label that
    // arrived with it is not our copy and stays.
    await takeBackLabelCopy(deps, to + META_SUFFIX, label);
    return leave(deps, ctx, from, `${to} was taken meanwhile.`);
  }
  await deleteIfFile(deps, from + META_SUFFIX);
  return 'moved';
}

/** The root up to which a copy found at `to` is synced: the merge's destination root, or the copy's own folder without one. */
function rootOf(deps: FolderDeps, ctx: MergeContext, to: string): string {
  return ctx.destinationRoot ?? deps.path.dirname(to);
}

/** Logs that `from` stays where it is and records it in `ctx.left`. */
function leave(deps: FolderDeps, ctx: MergeContext, from: string, why: string): 'left' {
  deps.log.warn(`Left ${from} where it is: ${why}`);
  ctx.left.push(from);
  return 'left';
}

/** Whether the version at `from` and the one at `to` have the same bytes, and the same sidecar bytes or none. */
async function sameVersionPair(deps: FolderDeps, from: string, to: string, hints: PairHints): Promise<boolean> {
  const toHasSidecar = hints.existingSidecar === 'file';
  if (hints.hasSidecar !== toHasSidecar || !(await sameFileBytes(deps, from, to))) {
    return false;
  }
  return !hints.hasSidecar || sameFileBytes(deps, from + META_SUFFIX, to + META_SUFFIX);
}

/** Whether the files at `a` and `b` have the same bytes. Sizes first, so files of different sizes are not read. */
async function sameFileBytes(deps: FolderDeps, a: string, b: string): Promise<boolean> {
  const [statA, statB] = await Promise.all([deps.fs.stat(a), deps.fs.stat(b)]);
  if (statA === undefined || statB === undefined || statA.size !== statB.size) {
    return false;
  }
  return sameBytes(await deps.fs.readFile(a), await deps.fs.readFile(b));
}

/**
 * Whether `to` is `from` under another case: the paths differ only in case, and the disk lists `from`'s name but not
 * `to`'s, so both reach one entry. A file of a case-sensitive disk with a twin of the other case is not.
 */
async function isCaseOnlyRename(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  const { path } = deps;
  const fromNames = await namesIn(deps, path.dirname(from));
  const toNames = path.dirname(to) === path.dirname(from) ? fromNames : await namesIn(deps, path.dirname(to));
  return fromNames.has(path.basename(from)) && !toNames.has(path.basename(to));
}

/** The names of the entries directly in `dir`, as the disk lists them (with their case). */
async function namesIn(deps: FolderDeps, dir: string): Promise<Set<string>> {
  return new Set((await deps.fs.readDirectory(dir)).map(([name]) => name));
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
  return (await listedAt(deps, from)) === 'symlink';
}

/**
 * Moves the contents of the folder that the link `from` points to into `to`, then deletes the link when that emptied
 * it. The adapter's delete removes a link without following it, and the folder the link pointed to stays, empty.
 * Renaming the link would leave it pointing at a folder that nobody looks at, so the history would look empty.
 */
async function moveLinkedFolder(deps: FolderDeps, from: string, to: string, existing: ListedEntryType | undefined, ctx: MergeContext): Promise<void> {
  if (existing !== undefined && existing !== 'directory') {
    deps.log.warn(`Left ${from} where it is: ${to} is a ${describeType(existing)}, not a folder.`);
    ctx.left.push(from);
    return;
  }
  if (existing === undefined) {
    await deps.fs.createDirectory(to);
  }
  await mergeFolder(deps, from, to, ctx);
}

/**
 * Whether `to`, links resolved, is `from` or inside it. When either path exists but can't be resolved (a dangling link,
 * a link loop, a denied lookup), `realPath` rejects and so does this, on purpose: the move stops with that error rather
 * than guess whether it would delete its own source. Callers must not turn it into "nothing to move".
 */
async function reachesInto(deps: FolderDeps, from: string, to: string): Promise<boolean> {
  return isInside(await deps.fs.realPath(to), await deps.fs.realPath(from), deps.path);
}

/**
 * Deletes `dir` and then each parent while it is empty, stopping before `root`. The delete itself refuses a folder
 * that isn't empty, so one that gained an entry since the check (another window saving into it) stays, and the
 * pruning stops there without a word.
 */
export async function removeEmptyFolders(deps: FolderDeps, dir: string, root: string): Promise<void> {
  let current = dir;
  while (current !== root && isInside(current, root, deps.path)) {
    if (!(await isEmptyFolder(deps, current)) || !(await deleteEmptyFolderQuietly(deps, current))) {
      return;
    }
    current = deps.path.dirname(current);
  }
}

/** Deletes the folder at `dir` when it is empty. False when the delete refused it. */
export async function deleteEmptyFolderQuietly(deps: FolderDeps, dir: string): Promise<boolean> {
  try {
    await deps.fs.deleteEmptyFolder(dir);
    return true;
  } catch {
    return false;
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
  const names = await namesIn(deps, path.dirname(from));
  return !(names.has(path.basename(from)) && names.has(path.basename(to)));
}

/**
 * Moves a file, a link or a folder onto `to`, where `existing` is what is there now. Folders merge into a folder. A file
 * onto a file moves only when nothing is there: the same bytes drop the source, different bytes leave it. Any other
 * pairing (a file against a folder, or a link; a link against anything) leaves the source where it is, with a warning:
 * deleting what is at `to` would delete history that is not ours to remove. Nothing moves onto something that arrived
 * after `existing` was read, either: the rename never replaces. Whatever stays is added to `ctx.left`.
 */
async function moveEntry(
  deps: FolderDeps,
  from: string,
  to: string,
  type: ListedEntryType,
  existing: ListedEntryType | undefined,
  ctx: MergeContext,
): Promise<void> {
  const { fs } = deps;
  if (existing !== undefined && existing !== type) {
    deps.log.warn(`Left ${from} where it is: ${to} is a ${describeType(existing)}, not a ${describeType(type)}.`);
    ctx.left.push(from);
    return;
  }
  if (type === 'directory' && existing === 'directory') {
    await mergeFolder(deps, from, to, ctx);
    return;
  }
  if (type === 'file') {
    if (existing === 'file') {
      await moveOntoFile(deps, from, to, ctx);
    } else if (!(await moveFile(deps, from, to))) {
      leave(deps, ctx, from, `${to} was taken meanwhile.`);
    }
    return;
  }
  if (existing !== undefined) {
    // A link onto a link of its own kind: replacing it would delete one of the two. Paths that differ in case only may
    // be one link (parents of another case on a case-insensitive disk).
    if (from.toLowerCase() !== to.toLowerCase()) {
      leave(deps, ctx, from, `${to} is a ${describeType(existing)} already.`);
    }
    return;
  }
  try {
    await fs.rename(from, to, false);
  } catch (error) {
    if (type !== 'directory') {
      // A link that can't be renamed stays, as a clash when something arrived at its new name, and as an error otherwise.
      if ((await listedAt(deps, to)) === undefined) {
        throw error;
      }
      leave(deps, ctx, from, `${to} was taken meanwhile.`);
      return;
    }
    // A folder that can't be renamed (another volume) is created there and filled entry by entry.
    await fs.createDirectory(to);
    await mergeFolder(deps, from, to, ctx);
  }
}

/** A file whose name is taken by another file: dropped when the bytes are the same, left where it is otherwise. */
async function moveOntoFile(deps: FolderDeps, from: string, to: string, ctx: MergeContext): Promise<void> {
  // Paths that differ in case only may be one file (parents of another case on a case-insensitive disk).
  if (from.toLowerCase() === to.toLowerCase()) {
    return;
  }
  if (await sameFileBytes(deps, from, to)) {
    // Found, not written by this move: synced before the source goes (HK-31).
    const unconfirmed = await confirmPlainCopy(deps, to, undefined, rootOf(deps, ctx, to));
    if (unconfirmed !== undefined) {
      leave(deps, ctx, from, unconfirmed);
      return;
    }
    await deleteIfFile(deps, from);
    return;
  }
  leave(deps, ctx, from, `${to} is a different file with the same name.`);
}

/** The words a warning uses for an entry type. */
function describeType(type: ListedEntryType): string {
  return type === 'directory' ? 'folder' : type === 'symlink' ? 'link to a folder' : type === 'fileLink' ? 'link to a file' : 'file';
}

/**
 * Moves every entry of the folder `from` into the folder `to`, then deletes `from` if that left it empty. An entry that
 * stays (see `moveEntry`) is left in `from`. A version moves with its sidecar as one pair (see `moveVersionPair`), so
 * a sidecar is never handled by itself: it stays with its version, and a sidecar whose version is not in the folder is
 * an entry like any other. `ctx.skip` is never moved.
 *
 * `from` may be `to` under another name (parents that differ only in case on a case-insensitive disk): each entry then
 * moves onto itself and stays, so deleting `from` without the emptiness check would delete the history it just merged.
 */
async function mergeFolder(deps: FolderDeps, from: string, to: string, ctx: MergeContext): Promise<void> {
  const { fs, path } = deps;
  // `skipTop` and `entryByEntry` are for the folder the merge starts in. The folders below merge everything, as they are
  // renamed whole when free: a folder that is named like an archive is history of a source folder.
  const { skipTop, entryByEntry: _entryByEntry, ...inner } = ctx;
  const listed = await fs.readDirectory(from);
  const types = new Map(listed);
  const existing = new Map(await fs.readDirectory(to));
  for (const [name, type] of listed) {
    const source = path.join(from, name);
    if (source === ctx.skip || isPairedSidecar(name, types) || skipTop?.(name, type) === true) {
      continue;
    }
    const target = path.join(to, name);
    if (type === 'file' && parseVersionFileName(name) !== undefined) {
      const hints: PairHints = {
        existing: await existingAt(deps, existing, target),
        existingSidecar: await existingAt(deps, existing, target + META_SUFFIX),
        hasSidecar: types.get(name + META_SUFFIX) === 'file',
      };
      await moveVersionPair(deps, source, target, hints, inner);
    } else {
      await moveEntry(deps, source, target, type, await existingAt(deps, existing, target), inner);
    }
  }
  if (await isEmptyFolder(deps, from)) {
    // A refusal means something arrived in `from` meanwhile: it stays, with that.
    await deleteEmptyFolderQuietly(deps, from);
  }
}

/** Whether `name` is the sidecar file of a version file in the same folder, whose entries are `types`. */
function isPairedSidecar(name: string, types: ReadonlyMap<string, ListedEntryType>): boolean {
  if (types.get(name) !== 'file' || !name.endsWith(META_SUFFIX)) {
    return false;
  }
  const versionName = name.slice(0, -META_SUFFIX.length);
  return types.get(versionName) === 'file' && parseVersionFileName(versionName) !== undefined;
}

/** Whether the folder at `dir` lists no entries. */
async function isEmptyFolder(deps: FolderDeps, dir: string): Promise<boolean> {
  return (await deps.fs.readDirectory(dir)).length === 0;
}
