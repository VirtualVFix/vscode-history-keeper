// Picks the versions a size trim removes when a project's history is over `storage.maxSizeMB`. Pure: it reads no disk.
import type { TrimOrder, Version } from '../../model';
import { newestFirst } from './rules';

/** A trim brings a project over the limit down to this share of it. */
export const TRIM_TARGET_RATIO = 0.95;

/** A version and the live bytes removing it frees. */
export interface SizedVersion {
  readonly version: Version;
  readonly bytes: number;
}

/** One file's versions, in any order. */
export interface SizedFile {
  readonly sourcePath: string;
  readonly versions: readonly SizedVersion[];
}

/** What a trim removes, in the order it picked them, and whether it stopped short. */
export interface SizeTrimPick {
  readonly drop: readonly Version[];
  readonly freed: number;
  readonly stuck: boolean;
}

/** Orders two strings by code unit, so a pick doesn't depend on the locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Oldest first: by `time`, then by `versionPath`. */
function byOldest(a: SizedVersion, b: SizedVersion): number {
  return a.version.time - b.version.time || compareText(a.version.versionPath, b.version.versionPath);
}

/** The paths a trim may not remove: one path, or a set of them. */
export type KeepPaths = string | ReadonlySet<string>;

/** Whether `versionPath` is one of `keep`. */
export function isKept(keep: KeepPaths | undefined, versionPath: string): boolean {
  return typeof keep === 'string' ? keep === versionPath : keep?.has(versionPath) === true;
}

/** The versions of every file but the ones a trim may not take, as one list. */
function removable(files: readonly SizedFile[], keep: KeepPaths | undefined, protectNewest: boolean): SizedVersion[] {
  const candidates: SizedVersion[] = [];
  for (const file of files) {
    const newest = protectNewest ? newestFirst(file.versions.map((entry) => entry.version))[0] : undefined;
    for (const entry of file.versions) {
      if (!isKept(keep, entry.version.versionPath) && entry.version !== newest) {
        candidates.push(entry);
      }
    }
  }
  return candidates;
}

/** Candidates in the order `order` takes them, except that `oldestFiles` is handled file by file. */
function pickedInOrder(files: readonly SizedFile[], order: TrimOrder, keep: KeepPaths | undefined): SizedVersion[][] {
  if (order === 'oldestVersions') {
    return removable(files, keep, false).sort(byOldest).map((entry) => [entry]);
  }
  if (order === 'newestVersions') {
    return removable(files, keep, true).sort((a, b) => byOldest(b, a)).map((entry) => [entry]);
  }
  // A file goes whole before the next one is touched, so a file with some history left is never half-trimmed. Each file's
  // oldest time is found once, not in every comparison of the sort.
  const oldest = new Map<SizedFile, number>();
  for (const file of files) {
    if (file.versions.length > 0) {
      oldest.set(file, Math.min(...file.versions.map((entry) => entry.version.time)));
    }
  }
  return [...oldest.keys()]
    .sort((a, b) => (oldest.get(a) ?? 0) - (oldest.get(b) ?? 0) || compareText(a.sourcePath, b.sourcePath))
    .map((file) => removable([file], keep, false).sort(byOldest));
}

/** Picks versions to remove until `freeAtLeast` bytes are freed, by `order`, never a path in `keep`. */
export function selectSizeTrim(files: readonly SizedFile[], order: TrimOrder, freeAtLeast: number, keep?: KeepPaths): SizeTrimPick {
  if (freeAtLeast <= 0) {
    return { drop: [], freed: 0, stuck: false };
  }
  const drop: Version[] = [];
  let freed = 0;
  for (const step of pickedInOrder(files, order, keep)) {
    if (freed >= freeAtLeast) {
      break;
    }
    for (const entry of step) {
      drop.push(entry.version);
      freed += entry.bytes;
    }
  }
  return { drop, freed, stuck: freed < freeAtLeast };
}

/** The bytes a project of `totalBytes` must free under `limitBytes`: 0 when at or under the limit (or no limit), else down to the target. */
export function bytesToFree(totalBytes: number, limitBytes: number): number {
  if (limitBytes <= 0 || totalBytes <= limitBytes) {
    return 0;
  }
  return totalBytes - Math.floor(limitBytes * TRIM_TARGET_RATIO);
}
