// Dates as History Keeper shows them. Intl output varies between runtimes, so only en-GB version times are exact.
import * as assert from 'node:assert/strict';
import { diffTitle, formatRelativeTime, formatVersionTime, resolveLocale } from '../../../src/core/rules/timeFormat';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 29 Nov 2026 at the given local time. */
function nov29(hours: number, minutes: number, seconds: number): number {
  return new Date(2026, 10, 29, hours, minutes, seconds).getTime();
}

describe('resolveLocale', () => {
  it('accepts a valid tag', () => {
    assert.equal(resolveLocale('en-GB'), 'en-GB');
  });

  it('accepts a language without a region', () => {
    assert.equal(resolveLocale('de'), 'de');
  });

  it('gives undefined for an invalid tag', () => {
    assert.equal(resolveLocale('xx-invalid-!!'), undefined);
  });

  it('does not use the fallback for an invalid tag', () => {
    assert.equal(resolveLocale('xx-invalid-!!', 'en-GB'), undefined);
  });

  it('gives the fallback when the locale is empty', () => {
    assert.equal(resolveLocale('', 'en-GB'), 'en-GB');
  });

  it('gives undefined when the locale is empty and there is no fallback', () => {
    assert.equal(resolveLocale(''), undefined);
  });

  it('gives undefined when the locale is empty and the fallback is invalid', () => {
    assert.equal(resolveLocale('', 'xx-invalid-!!'), undefined);
  });
});

describe('formatVersionTime', () => {
  it('gives day, short month and time with seconds in en-GB', () => {
    assert.equal(formatVersionTime(nov29(12, 5, 1), 'en-GB'), '29 Nov 12:05:01');
  });

  it('pads minutes and seconds to two digits', () => {
    assert.match(formatVersionTime(nov29(9, 3, 7), 'en-GB'), /09:03:07$/);
  });

  it('uses the 24-hour clock in en-US', () => {
    const text = formatVersionTime(nov29(12, 5, 1), 'en-US');
    assert.ok(text.includes('12:05:01'), text);
    assert.ok(text.includes('Nov'), text);
    assert.ok(text.includes('29'), text);
    assert.doesNotMatch(text, /AM|PM/i);
  });

  it('shows 13 for one in the afternoon in en-US', () => {
    const text = formatVersionTime(nov29(13, 5, 1), 'en-US');
    assert.ok(text.includes('13:05:01'), text);
  });

  it('shows midnight as 00, not 24', () => {
    const text = formatVersionTime(nov29(0, 5, 1), 'en-US');
    assert.ok(text.includes('00:05:01'), text);
  });

  it('formats with the runtime default when the locale is undefined', () => {
    const text = formatVersionTime(nov29(12, 5, 1), undefined);
    assert.match(text, /12.05.01/);
  });
});

describe('formatRelativeTime', () => {
  const now = nov29(12, 5, 1);

  it('speaks of minutes for 5 minutes ago', () => {
    assert.match(formatRelativeTime(now - 5 * MINUTE, now, 'en'), /minute/);
  });

  it('speaks of hours for 3 hours ago', () => {
    assert.match(formatRelativeTime(now - 3 * HOUR, now, 'en'), /hour/);
  });

  it('speaks of days for 3 days ago', () => {
    assert.match(formatRelativeTime(now - 3 * DAY, now, 'en'), /day/);
  });

  it('gives some text for yesterday', () => {
    assert.match(formatRelativeTime(now - DAY, now, 'en'), /day/);
  });

  it('gives some text for a few seconds ago', () => {
    assert.ok(formatRelativeTime(now - 10_000, now, 'en').length > 0);
  });

  it('gives some text for months ago', () => {
    assert.ok(formatRelativeTime(now - 90 * DAY, now, 'en').length > 0);
  });

  it('uses the locale it was given', () => {
    assert.match(formatRelativeTime(now - 5 * MINUTE, now, 'de'), /Minute/);
  });
});

describe('diffTitle', () => {
  const older = nov29(11, 40, 12);
  const newer = nov29(12, 5, 1);

  it('names the file once when both sides are versions of it', () => {
    const title = diffTitle({ fileName: 'main.ts', time: older }, { fileName: 'main.ts', time: newer }, 'en-GB');
    assert.equal(title, 'main.ts (29 Nov 11:40:12) ↔ (29 Nov 12:05:01)');
  });

  it('calls the current file Current', () => {
    const title = diffTitle({ fileName: 'main.ts', time: older }, { fileName: 'main.ts', current: true }, 'en-GB');
    assert.equal(title, 'main.ts (29 Nov 11:40:12) ↔ Current');
  });

  it('names both files when the sides are different files', () => {
    const title = diffTitle({ fileName: 'a.ts', time: older }, { fileName: 'b.ts', time: newer }, 'en-GB');
    assert.equal(title, 'a.ts (29 Nov 11:40:12) ↔ b.ts (29 Nov 12:05:01)');
  });

  it('keeps a non-ASCII file name as it is', () => {
    const title = diffTitle({ fileName: 'заметки.md', time: older }, { fileName: 'заметки.md', current: true }, 'en-GB');
    assert.equal(title, 'заметки.md (29 Nov 11:40:12) ↔ Current');
  });
});
