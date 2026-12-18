// Identity of archived versions: the month a version belongs to, its entry name in the archive, the path through the
// archive that stands for it, and the way back from such a path. Pure string work over the platform's path rules.
import type { PlatformPath } from 'node:path';
import { archiveFileName, leftoverOf, lockPathOf, parseArchiveFileName } from '../archive/names';

/** `YYYY-MM` of a 14-digit version timestamp: the month of the version's own time, not of the day it was written. */
export function monthOf(timestamp: string): string {
  return `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}`;
}

/** The folder `versionDir` is below `storageRoot`, with `/` separators as in an entry name. `''` for the root itself. */
export function entryFolderOf(storageRoot: string, versionDir: string, path: PlatformPath): string {
  return path.relative(storageRoot, versionDir).split(path.sep).join('/');
}

/** The entry name of a file called `fileName` in the entry folder `folder`. */
export function joinEntry(folder: string, fileName: string): string {
  return folder === '' ? fileName : `${folder}/${fileName}`;
}

/** The folder part of an entry name, `''` for an entry at the top of the archive. */
export function entryFolder(entryName: string): string {
  const cut = entryName.lastIndexOf('/');
  return cut < 0 ? '' : entryName.slice(0, cut);
}

/** The file name part of an entry name. */
export function entryFileName(entryName: string): string {
  return entryName.slice(entryName.lastIndexOf('/') + 1);
}

/** An entry folder in the form the layout functions take for a relative folder: the platform's separators. */
export function folderToRelative(folder: string, path: PlatformPath): string {
  return folder.split('/').join(path.sep);
}

/** The path of the archive of `month` and `part` directly in `storageRoot`. */
export function archivePathOf(storageRoot: string, month: string, part: number, path: PlatformPath): string {
  return path.join(storageRoot, archiveFileName(month, part));
}

/**
 * The name of the pseudo archive whose lock is a storage root's size lock: one size trim per root at a time, across
 * windows. The archive itself never exists. It is named like a month's archive, and its month is one no version can have
 * (a version is saved in the year it was made, never in year 0), so the file is never taken for history. The lock is an
 * ordinary archive lock, `history-0000-01.zip.hk-lock`, so version 0.3.0 of the extension reads it as an archive's lock
 * and leaves it alone, and the archive layer keeps it fresh, breaks it when stale and cleans its leftovers as it does for
 * any archive.
 */
export const SIZE_LOCK_ARCHIVE_NAME = 'history-0000-01.zip';

/** The path of the size lock file of `storageRoot`. */
export function sizeLockPath(storageRoot: string, path: PlatformPath): string {
  return lockPathOf(path.join(storageRoot, SIZE_LOCK_ARCHIVE_NAME));
}

/** The path through an archive that stands for the entry `entryName`. */
export function versionPathOfEntry(archivePath: string, entryName: string, path: PlatformPath): string {
  return path.join(archivePath, ...entryName.split('/'));
}

/** A path read back through an archive: where the archive is, the entry in it, and the entry's folder as a relative folder. */
export interface ArchiveSplit {
  readonly archivePath: string;
  readonly entryName: string;
  /** The entry's folder in the platform's separators, `''` at the top of the archive. */
  readonly relativeDir: string;
}

/**
 * Reads `relative` (a path below `storageRoot`) as a path through a month's archive: its first segment is an archive
 * name and something follows it. Undefined for any other path, and for the archive itself.
 */
export function splitArchiveRelative(storageRoot: string, relative: string, path: PlatformPath): ArchiveSplit | undefined {
  const [first, ...rest] = relative.split(path.sep);
  if (first === undefined || rest.length === 0 || parseArchiveFileName(first) === undefined) {
    return undefined;
  }
  return { archivePath: path.join(storageRoot, first), entryName: rest.join('/'), relativeDir: rest.slice(0, -1).join(path.sep) };
}

const ARCHIVE_PREFIX = /^history-\d{4}-\d{2}(?:\.\d+)?\.zip/;

/**
 * Whether a file name directly in a storage root is an archive or one of the files the archive layer keeps next to it:
 * its lock, a staged lock, a temp file or a damaged copy. None of them is a version, and a change in one says nothing
 * until the archive itself is read.
 */
export function isArchiveRelatedName(name: string): boolean {
  const archive = ARCHIVE_PREFIX.exec(name)?.[0];
  if (archive === undefined || parseArchiveFileName(archive) === undefined) {
    return false;
  }
  const rest = name.slice(archive.length);
  return rest === '' || rest === '.hk-lock' || leftoverOf(archive, name) !== undefined;
}
