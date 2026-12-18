// The names audit round 2 adds to the storage code, in the short forms its tests use: the recent-save grace of the size
// trim and the name of the size lock. Not a test file.
import * as path from 'node:path';
import type { TrimOrder } from '../../../src/model';
import { SIZE_LOCK_ARCHIVE_NAME, sizeLockPath as sizeLockPathIn } from '../../../src/core/storage/archivePaths';
import { RECENT_SAVE_GRACE_MS, selectSizeTrim } from '../../../src/core/storage/sizeTrim';
import type { SizedFile, SizeTrimPick } from '../../../src/core/storage/sizeTrim';

/** `RECENT_SAVE_GRACE_MS` of `src/core/storage/sizeTrim.ts`: a size trim never takes a version this young. */
export function recentSaveGraceMs(): number {
  return RECENT_SAVE_GRACE_MS;
}

/** `selectSizeTrim(files, order, freeAtLeast, undefined, now)`: the pick with the trim's clock, so `graceHeld` is set. */
export function selectWithClock(files: readonly SizedFile[], order: TrimOrder, freeAtLeast: number, now: number): SizeTrimPick {
  return selectSizeTrim(files, order, freeAtLeast, undefined, now);
}

/** `SIZE_LOCK_ARCHIVE_NAME` of `src/core/storage/archivePaths.ts`: the pseudo archive whose lock is a root's size lock. */
export function sizeLockArchiveName(): string {
  return SIZE_LOCK_ARCHIVE_NAME;
}

/** `sizeLockPath(storageRoot, path.posix)` of `src/core/storage/archivePaths.ts`: the size lock file of a storage root. */
export function sizeLockPath(storageRoot: string): string {
  return sizeLockPathIn(storageRoot, path.posix);
}
