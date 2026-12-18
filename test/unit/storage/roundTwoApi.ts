// The names audit round 2 adds to the storage code, looked up at run time so the tests compile before they exist: the
// recent-save grace of the size trim and the name of the size lock. A missing name fails the test that uses it, with the
// name in the message. Once the names exist, these lookups can become plain imports. Not a test file.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { TrimOrder } from '../../../src/model';
import * as archivePaths from '../../../src/core/storage/archivePaths';
import * as sizeTrim from '../../../src/core/storage/sizeTrim';
import type { KeepPaths, SizedFile, SizeTrimPick } from '../../../src/core/storage/sizeTrim';

/** The export `name` of `module`, or a failed assertion naming it. */
function exported(module: object, name: string, where: string): unknown {
  const value: unknown = (module as Record<string, unknown>)[name];
  assert.ok(value !== undefined, `${where} exports no ${name} yet`);
  return value;
}

/** Whether `value` can be called. */
function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function';
}

/** `RECENT_SAVE_GRACE_MS` of `src/core/storage/sizeTrim.ts`: a size trim never takes a version this young. */
export function recentSaveGraceMs(): number {
  const value = exported(sizeTrim, 'RECENT_SAVE_GRACE_MS', 'src/core/storage/sizeTrim.ts');
  assert.equal(typeof value, 'number', 'RECENT_SAVE_GRACE_MS is not a number');
  return Number(value);
}

/** What `selectSizeTrim` gives with the trim's clock: also whether it stopped short only because of versions in the grace. */
export interface GracePick extends SizeTrimPick {
  readonly graceHeld?: boolean;
}

/** `selectSizeTrim` as round 2 extends it: a fifth argument, the trim's clock (`now`, in ms). */
type SelectWithClock = (files: readonly SizedFile[], order: TrimOrder, freeAtLeast: number, keep?: KeepPaths, now?: number) => GracePick;

/** `selectSizeTrim(files, order, freeAtLeast, undefined, now)`. */
export function selectWithClock(files: readonly SizedFile[], order: TrimOrder, freeAtLeast: number, now: number): GracePick {
  const select: SelectWithClock = sizeTrim.selectSizeTrim;
  return select(files, order, freeAtLeast, undefined, now);
}

/** `SIZE_LOCK_ARCHIVE_NAME` of `src/core/storage/archivePaths.ts`: the pseudo archive whose lock is a root's size lock. */
export function sizeLockArchiveName(): string {
  const value = exported(archivePaths, 'SIZE_LOCK_ARCHIVE_NAME', 'src/core/storage/archivePaths.ts');
  assert.equal(typeof value, 'string', 'SIZE_LOCK_ARCHIVE_NAME is not a string');
  return String(value);
}

/** `sizeLockPath(storageRoot, path.posix)` of `src/core/storage/archivePaths.ts`: the size lock file of a storage root. */
export function sizeLockPath(storageRoot: string): string {
  const helper = exported(archivePaths, 'sizeLockPath', 'src/core/storage/archivePaths.ts');
  assert.ok(isCallable(helper), 'sizeLockPath is not a function');
  const lockPath = helper(storageRoot, path.posix);
  assert.equal(typeof lockPath, 'string', 'sizeLockPath gave no path');
  return String(lockPath);
}
