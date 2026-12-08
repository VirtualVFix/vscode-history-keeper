// Version file names: `<name>_<yyyyMMddHHmmss><ext>`, the `.history` folder format.
import { META_SUFFIX } from '../../model';
import { entryFileName } from './archivePaths';

/** A file name split like Node's `path.parse`: the extension starts at the last dot, unless it starts the name. */
export interface NameParts {
  readonly name: string;
  /** With its dot, or `''`. */
  readonly ext: string;
}

/** A version file name, read back. */
export interface ParsedVersionName extends NameParts {
  /** 14 digits, `yyyyMMddHHmmss`. */
  readonly timestamp: string;
  /** The timestamp read as local time, milliseconds since the epoch. */
  readonly time: number;
}

const VERSION_NAME = /^(.+)_(\d{14})(\.[^.]*)?$/;

/** `yyyyMMddHHmmss` of `time` from local date parts. Milliseconds are dropped. */
export function formatTimestamp(time: number): string {
  const date = new Date(time);
  const two = (n: number): string => String(n).padStart(2, '0');
  return (
    String(date.getFullYear()).padStart(4, '0') +
    two(date.getMonth() + 1) +
    two(date.getDate()) +
    two(date.getHours()) +
    two(date.getMinutes()) +
    two(date.getSeconds())
  );
}

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * The time of a 14-digit timestamp read as local time, or undefined when it isn't 14 digits or a part is out of range
 * (month 1-12, day 1 to the length of the month, hour 0-23, minute and second 0-59).
 */
export function parseTimestamp(timestamp: string): number | undefined {
  if (!/^\d{14}$/.test(timestamp)) {
    return undefined;
  }
  const year = Number(timestamp.slice(0, 4));
  const month = Number(timestamp.slice(4, 6));
  const day = Number(timestamp.slice(6, 8));
  const hour = Number(timestamp.slice(8, 10));
  const minute = Number(timestamp.slice(10, 12));
  const second = Number(timestamp.slice(12, 14));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  // `setFullYear` first: the `Date` constructor reads years 0-99 as 1900-1999.
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, 0);
  return date.getTime();
}

/** Splits a file name (no folder) like `path.parse`: `a.test.ts` is `a.test` + `.ts`, `.env` is `.env` + `''`. */
export function splitName(fileName: string): NameParts {
  const dot = fileName.lastIndexOf('.');
  // A dot at index 0 starts a dotfile name, and `.`/`..` have no extension either, as in `path.parse`.
  if (dot <= 0 || fileName === '..') {
    return { name: fileName, ext: '' };
  }
  return { name: fileName.slice(0, dot), ext: fileName.slice(dot) };
}

/** `<name>_<timestamp><ext>`. */
export function versionFileName(parts: NameParts, timestamp: string): string {
  return `${parts.name}_${timestamp}${parts.ext}`;
}

/**
 * Reads a version file name back, or undefined when it isn't one: no `_` plus 14 valid digits, or the name and
 * extension it gives don't split back the same way (`a.b_<ts>` is not a version, since `a.b` would be saved as
 * `a_<ts>.b`). Sidecars and temp files are not versions.
 */
export function parseVersionFileName(fileName: string): ParsedVersionName | undefined {
  const match = VERSION_NAME.exec(fileName);
  const name = match?.[1];
  const timestamp = match?.[2];
  if (name === undefined || timestamp === undefined) {
    return undefined;
  }
  const ext = match?.[3] ?? '';
  const time = parseTimestamp(timestamp);
  if (time === undefined) {
    return undefined;
  }
  const parts = splitName(name + ext);
  return parts.name === name && parts.ext === ext ? { name, ext, timestamp, time } : undefined;
}

/** The sidecar of a version file: `<version file name>.meta.json`. */
export function sidecarFileName(versionFileName: string): string {
  return versionFileName + META_SUFFIX;
}

/** The version file name a sidecar belongs to, or undefined when `fileName` isn't the sidecar of a version name. */
export function versionNameOfSidecar(fileName: string): string | undefined {
  if (!fileName.endsWith(META_SUFFIX)) {
    return undefined;
  }
  const versionName = fileName.slice(0, -META_SUFFIX.length);
  return parseVersionFileName(versionName) === undefined ? undefined : versionName;
}

/**
 * The entries of an archive that are sidecars of versions it no longer holds, which label nothing and don't keep the archive
 * alive. Only a last path segment that is a version name plus `.meta.json` counts (HK-62): any other record that happens to
 * end in `.meta.json` belongs to something else, keeps its bytes, and keeps the archive. `leaving` are the names about to go.
 */
export function orphanSidecarNames(liveNames: Iterable<string>, leaving: ReadonlySet<string>): string[] {
  const live = new Set(liveNames);
  return [...live].filter(
    (name) => !leaving.has(name) && versionNameOfSidecar(entryFileName(name)) !== undefined && !live.has(name.slice(0, -META_SUFFIX.length)),
  );
}

/** Suffix of the temp files `saveVersion` writes before renaming them to the version name. */
export const TEMP_SUFFIX = '.hk-tmp';

/** A temp file name for a version file name: never a version name, a sidecar or a `.meta.json`. */
export function tempFileName(versionFileName: string, unique: string): string {
  // Only letters, digits and `-`: an `_<14 digits>` in `unique` would make the temp name read as a version name.
  return `${versionFileName}.${unique.replace(/[^A-Za-z0-9-]/g, '-')}${TEMP_SUFFIX}`;
}
