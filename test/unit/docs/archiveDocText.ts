// What the README and the agents guide say about monthly archives, tied to the code: the archive names come from
// `src/core/archive/names.ts` and the numbers from `ARCHIVE_TUNABLES`, so the text can't drift from what the writer
// does. Also the check that a shell script changes no archive. No `vscode` import.
import { archiveFileName, parseArchiveFileName, stagedLockPath } from '../../../src/core/archive/names';
import { ARCHIVE_TUNABLES } from '../../../src/core/archive/ports';
import { QUIET_MS } from '../../../src/core/storage/archiveIntake';

const SAMPLE_MONTH = '2026-12';
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The suffix of a lock moved aside while it is judged or broken, as the code names it: `.hk-stale`. */
export const STALE_LOCK_SUFFIX = /\.[^.]+$/.exec(stagedLockPath(archiveFileName(SAMPLE_MONTH), '0123456789abcdef'))?.[0] ?? '';

/** How long a lock goes without a heartbeat before it counts as stale, as the README writes it: `15 seconds`. */
export function staleLockText(): string {
  const seconds = ARCHIVE_TUNABLES.staleMs / 1000;
  if (!Number.isInteger(seconds)) {
    throw new Error(`staleMs is ${ARCHIVE_TUNABLES.staleMs}, not a whole number of seconds: the README test needs another unit`);
  }
  return `${seconds} seconds`;
}

/** How long a plain pair must stay unchanged before the sweep takes it, as the docs write it: `2 seconds`. */
export function quietText(): string {
  const seconds = QUIET_MS / 1000;
  if (!Number.isInteger(seconds)) {
    throw new Error(`QUIET_MS is ${QUIET_MS}, not a whole number of seconds: the doc tests need another unit`);
  }
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

/** The age at which a lock holder deletes an archive's temp file, as the README writes it: `an hour`. */
export function tempKeepText(): string {
  const hours = ARCHIVE_TUNABLES.tempKeepMs / HOUR_MS;
  if (!Number.isInteger(hours)) {
    throw new Error(`tempKeepMs is ${ARCHIVE_TUNABLES.tempKeepMs}, not a whole number of hours: the README test needs another unit`);
  }
  return hours === 1 ? 'an hour' : `${hours} hours`;
}

/** The share of dead bytes that makes an archive due for compaction, as the README writes it: `a quarter`. */
export function compactRatioText(): string {
  const words = new Map<number, string>([
    [0.25, 'a quarter'],
    [0.5, 'half'],
    [0.75, 'three quarters'],
  ]);
  const text = words.get(ARCHIVE_TUNABLES.compactDeadRatio);
  if (text === undefined) {
    throw new Error(`compactDeadRatio is ${ARCHIVE_TUNABLES.compactDeadRatio}, which has no word here: the README test needs one`);
  }
  return text;
}

/** The dead bytes an archive needs at least before it is compacted, as the README writes it: `1 MB`. */
export function compactBytesText(): string {
  const mib = ARCHIVE_TUNABLES.compactDeadBytes / MIB;
  if (!Number.isInteger(mib)) {
    throw new Error(`compactDeadBytes is ${ARCHIVE_TUNABLES.compactDeadBytes}, not a whole number of MiB: the README test needs another unit`);
  }
  return `${mib} MB`;
}

/** A month's archive as the docs write its name: `history-YYYY-MM.zip`, built from the code's own name. */
export const ARCHIVE_NAME_PATTERN = archiveFileName(SAMPLE_MONTH).replace(SAMPLE_MONTH, 'YYYY-MM');

/** A later part of a month as the docs write its name: `history-YYYY-MM.N.zip`, built from the code's part 2. */
export const ARCHIVE_PART_PATTERN = archiveFileName(SAMPLE_MONTH, 2).replace(SAMPLE_MONTH, 'YYYY-MM').replace('.2.zip', '.N.zip');

/** The most entries one archive part takes, as the README writes it: `30,000`. */
export function entryLimitText(): string {
  return ARCHIVE_TUNABLES.maxEntries.toLocaleString('en-US');
}

/** The largest archive part, as the README writes it: `2 GB`. Throws when the limit isn't a whole number of GiB. */
export function sizeLimitText(): string {
  const gib = ARCHIVE_TUNABLES.maxBytes / GIB;
  if (!Number.isInteger(gib)) {
    throw new Error(`maxBytes is ${ARCHIVE_TUNABLES.maxBytes}, not a whole number of GiB: the README test needs another unit`);
  }
  return `${gib} GB`;
}

/** How long the copy of a damaged archive is kept, as the README writes it: `7 days`. */
export function damagedKeepText(): string {
  const days = ARCHIVE_TUNABLES.damagedKeepMs / DAY_MS;
  if (!Number.isInteger(days)) {
    throw new Error(`damagedKeepMs is ${ARCHIVE_TUNABLES.damagedKeepMs}, not a whole number of days: the README test needs another unit`);
  }
  return `${days} days`;
}

/** Every concrete archive file name in `text`, like `history-2026-12.2.zip`, that the code would not read as an archive. */
export function unreadableArchiveNames(text: string): string[] {
  const names = [...text.matchAll(/\bhistory-\d{4}-\d{2}(?:\.\d+)?\.zip\b/g)].map((match) => match[0]);
  return names.filter((name) => parseArchiveFileName(name) === undefined);
}

/** `zipgrep`, which starts one `unzip` per entry and is far too slow on a month's archive. */
const ZIPGREP = /\bzipgrep\b/;

/**
 * `zip` run with an option that changes an archive in place: `-d` (delete), `-u` (update), `-m` (move into), alone or
 * among other letters (`-qd`), after other options, or as `--delete`, `--update` or `--move`. `unzip`, `"$zip"`,
 * `${zip}`, `zip_names` and a name ending in `.zip` don't count.
 */
const ZIP_CHANGE = /(?<![\w$.{-])zip(?:[^\S\n]+-[A-Za-z0-9]+)*?[^\S\n]+-(?:[A-Za-z]*[dum][A-Za-z]*|-(?:delete|update|move))(?![\w-])/;

/** The lines of a shell script that run `zipgrep` or change an archive with `zip -d`, `-u` or `-m`. */
export function archiveChangingLines(script: string): string[] {
  return script.split('\n').filter((line) => ZIPGREP.test(line) || ZIP_CHANGE.test(line));
}
