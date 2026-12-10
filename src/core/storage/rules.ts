// Save and purge rules, as pure functions over versions.
import type { Version } from '../../model';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the purge rules read from the settings. */
export interface PurgeLimits {
  /** Days. 0 keeps every version. */
  readonly daysLimit: number;
  /** 0 means no limit. */
  readonly maxVersionsPerFile: number;
}

const BYTES_PER_MB = 1024 * 1024;

/** Whether `size` bytes is over `maxFileSizeMB`. 0 (or less) means no limit. The one size rule of every capture path. */
export function exceedsSizeLimit(size: number, maxFileSizeMB: number): boolean {
  return maxFileSizeMB > 0 && size > maxFileSizeMB * BYTES_PER_MB;
}

/** The most bytes `exceedsSizeLimit` allows for `maxFileSizeMB`, or undefined when there is no limit. */
export function sizeLimitBytes(maxFileSizeMB: number): number | undefined {
  return maxFileSizeMB > 0 ? Math.floor(maxFileSizeMB * BYTES_PER_MB) : undefined;
}

/** Whether two byte arrays are equal: sizes first, then bytes. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * The versions of one file the purge deletes. `versions` is every version of that file, in any order. A version is
 * dropped when its `time` is more than `daysLimit` days before `now` (`daysLimit` 0 drops none by age), or when it
 * isn't among the newest `maxVersionsPerFile` (0: no limit; newest by `time`, then by `versionPath`). The version at
 * `keepPath` is never dropped and counts toward the limit. Returned oldest first.
 */
export function selectPurge(versions: readonly Version[], now: number, limits: PurgeLimits, keepPath?: string): Version[] {
  const kept = keepPath === undefined ? undefined : versions.find((v) => v.versionPath === keepPath);
  const others = newestFirst(versions.filter((v) => v !== kept));
  // The kept version holds one of the slots a count limit gives.
  const slots = limits.maxVersionsPerFile > 0 ? Math.max(0, limits.maxVersionsPerFile - (kept === undefined ? 0 : 1)) : Infinity;
  const oldest = limits.daysLimit > 0 ? now - limits.daysLimit * DAY_MS : -Infinity;
  const dropped = others.filter((v, index) => v.time < oldest || index >= slots);
  return dropped.reverse();
}

/** Versions sorted newest first: by `time`, then by `versionPath` descending. Returns a new array. */
export function newestFirst(versions: readonly Version[]): Version[] {
  return [...versions].sort((a, b) => b.time - a.time || (a.versionPath < b.versionPath ? 1 : a.versionPath > b.versionPath ? -1 : 0));
}
