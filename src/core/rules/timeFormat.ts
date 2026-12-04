// Dates as History Keeper shows them: version times, relative times and diff titles.

/** `locale` when the runtime accepts it, else undefined (the runtime default). Empty gives `fallback` the same check. */
export function resolveLocale(locale: string, fallback?: string): string | undefined {
  const tag = locale === '' ? fallback : locale;
  if (tag === undefined || tag === '') {
    return undefined;
  }
  try {
    // The constructor throws a RangeError for a tag that is not well formed.
    return new Intl.Locale(tag).baseName === '' ? undefined : tag;
  } catch {
    return undefined;
  }
}

/** Day, short month and 24-hour time with seconds, like `29 Nov 12:05:01` in `en-GB`. */
export function formatVersionTime(time: number, locale: string | undefined): string {
  const date = new Date(time);
  // Two formatters, because a combined one puts a locale-specific comma or "at" between date and time.
  const day = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(date);
  const clock = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  return `${day} ${clock}`;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/** The largest unit that fits `ms`, for the relative time formatter. */
function unitFor(ms: number): { readonly unit: Intl.RelativeTimeFormatUnit; readonly size: number } {
  if (ms >= YEAR) {
    return { unit: 'year', size: YEAR };
  }
  if (ms >= MONTH) {
    return { unit: 'month', size: MONTH };
  }
  if (ms >= DAY) {
    return { unit: 'day', size: DAY };
  }
  if (ms >= HOUR) {
    return { unit: 'hour', size: HOUR };
  }
  if (ms >= MINUTE) {
    return { unit: 'minute', size: MINUTE };
  }
  return { unit: 'second', size: SECOND };
}

/** How long ago `time` was at `now`, like `5 minutes ago` or `yesterday`. */
export function formatRelativeTime(time: number, now: number, locale: string | undefined): string {
  const diff = time - now;
  const { unit, size } = unitFor(Math.abs(diff));
  // Truncate, so 5 min 50 s reads as 5 minutes, not 6.
  const value = Math.trunc(diff / size);
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(value === 0 ? 0 : value, unit);
}

/** One side of a diff: a version at `time`, or the current file. `sourcePath` tells whether two sides are the same file. */
export type DiffSide =
  | { readonly fileName: string; readonly sourcePath: string; readonly time: number }
  | { readonly fileName: string; readonly sourcePath: string; readonly current: true };

/**
 * The diff editor's title. Same file (by path): `main.ts (29 Nov 11:40:12) ↔ (29 Nov 12:05:01)`, or
 * `main.ts (29 Nov 11:40:12) ↔ Current`. Two files: `a.ts (29 Nov 11:40:12) ↔ b.ts (29 Nov 12:05:01)`, and a
 * current side shows only its file name: `a.ts (29 Nov 11:40:12) ↔ b.ts`.
 */
export function diffTitle(left: DiffSide, right: DiffSide, locale: string | undefined): string {
  const timeText = (side: DiffSide): string => ('current' in side ? 'Current' : `(${formatVersionTime(side.time, locale)})`);
  if (left.sourcePath === right.sourcePath) {
    return `${left.fileName} ${timeText(left)} ↔ ${timeText(right)}`;
  }
  const sideText = (side: DiffSide): string => ('current' in side ? side.fileName : `${side.fileName} ${timeText(side)}`);
  return `${sideText(left)} ↔ ${sideText(right)}`;
}
