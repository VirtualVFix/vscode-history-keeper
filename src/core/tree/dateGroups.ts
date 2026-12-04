// Date groups and the times rows show. Midnights come from local date parts, so DST days don't shift them.
import type { DateGroup } from './nodes';

/** Every date group, in the order the view lists them. */
export const DATE_GROUPS: readonly DateGroup[] = ['today', 'yesterday', 'thisWeek', 'thisMonth', 'older'];

/**
 * The group of a version made at `time`, seen at `now`. Today from local midnight (future times too), Yesterday from
 * the midnight before, This week from Monday 00:00, This month from the 1st 00:00, else Older. A time exactly at a
 * boundary belongs to the newer group. The first group that fits wins, so on the 1st of a month the days of this week
 * before it are This week.
 */
export function dateGroupOf(time: number, now: number): DateGroup {
  const today = new Date(now);
  const year = today.getFullYear();
  const month = today.getMonth();
  const day = today.getDate();
  // Midnights come from date parts rather than 24-hour steps, so a 23 or 25 hour DST day doesn't shift them.
  if (time >= new Date(year, month, day).getTime()) {
    return 'today';
  }
  if (time >= new Date(year, month, day - 1).getTime()) {
    return 'yesterday';
  }
  const daysSinceMonday = (today.getDay() + 6) % 7;
  if (time >= new Date(year, month, day - daysSinceMonday).getTime()) {
    return 'thisWeek';
  }
  return time >= new Date(year, month, 1).getTime() ? 'thisMonth' : 'older';
}

const GROUP_LABELS: Readonly<Record<DateGroup, string>> = {
  today: 'Today',
  yesterday: 'Yesterday',
  thisWeek: 'This week',
  thisMonth: 'This month',
  older: 'Older',
};

/** The group's row label: `Today`, `Yesterday`, `This week`, `This month`, `Older`. */
export function dateGroupLabel(group: DateGroup): string {
  return GROUP_LABELS[group];
}

/** The formatters of one locale. Building an Intl formatter is slow, and a big view formats thousands of times. */
interface Formatters {
  readonly clock: Intl.DateTimeFormat;
  readonly weekday: Intl.DateTimeFormat;
  readonly dayMonth: Intl.DateTimeFormat;
  readonly dayMonthYear: Intl.DateTimeFormat;
  readonly full: Intl.DateTimeFormat;
}

const formattersByLocale = new Map<string, Formatters>();

/** The cached formatters for `locale`. */
function formattersFor(locale: string | undefined): Formatters {
  const key = locale ?? '';
  let formatters = formattersByLocale.get(key);
  if (formatters === undefined) {
    formatters = {
      clock: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }),
      weekday: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
      dayMonth: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }),
      dayMonthYear: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
      full: new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'medium', hourCycle: 'h23' }),
    };
    formattersByLocale.set(key, formatters);
  }
  return formatters;
}

/**
 * A version row's label: the time only (`12:05:01`) for Today and Yesterday, the weekday and time (`Mon 12:05:01`) for
 * This week, the day, month and time (`29 Nov 12:05:01`) for older ones of this year, and the year too before that.
 * Formatted for `locale` (undefined: the runtime default), with a 24-hour clock.
 */
export function versionTimeLabel(time: number, now: number, locale: string | undefined): string {
  const formatters = formattersFor(locale);
  const date = new Date(time);
  const clock = formatters.clock.format(date);
  const group = dateGroupOf(time, now);
  if (group === 'today' || group === 'yesterday') {
    return clock;
  }
  if (group === 'thisWeek') {
    return `${formatters.weekday.format(date)} ${clock}`;
  }
  // Two formatters, because a combined one puts a locale-specific comma or "at" between date and time.
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const day = (sameYear ? formatters.dayMonth : formatters.dayMonthYear).format(date);
  return `${day} ${clock}`;
}

/** The full date and time for a tooltip: Intl's full date style and a 24-hour time with seconds, like `Sunday 29 November 2026 at 12:05:01` in `en-GB`. */
export function fullTimeText(time: number, locale: string | undefined): string {
  return formattersFor(locale).full.format(new Date(time));
}

/** The next local midnight after `now`, in ms since the epoch: when Today becomes Yesterday and the groups must be drawn again. */
export function nextMidnight(now: number): number {
  const date = new Date(now);
  // Date parts rather than +24 hours, so a 23 or 25 hour DST day ends at its own midnight.
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}
