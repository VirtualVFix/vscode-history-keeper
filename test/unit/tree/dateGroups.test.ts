// Date groups of the History view and the times its rows show. Times come from local date parts, never the clock.
import * as assert from 'node:assert/strict';
import { DATE_GROUPS, dateGroupLabel, dateGroupOf, fullTimeText, nextMidnight, versionTimeLabel } from '../../../src/core/tree/dateGroups';
import { local } from './helpers';

// December 2026: Tue 1, Mon 14, Wed 16, Thu 17, Sun 20. November 2026: Sun 1, Mon 2, Sun 29, Mon 30.
/** Thursday 17 December 2026, 15:00: every group can be told apart. */
const THU_DEC_17 = local(2026, 12, 17, 15);

/**
 * Switches the process to Europe/Berlin for the tests of the calling suite and back after them, so DST tests run
 * wherever the machine is. Skips the suite when the switch gives no DST.
 */
function useDstZone(): void {
  const originalZone = process.env['TZ'];

  before(function () {
    process.env['TZ'] = 'Europe/Berlin';
    const springOffset = new Date(2026, 2, 29, 12).getTimezoneOffset();
    const dayBefore = new Date(2026, 2, 28, 12).getTimezoneOffset();
    if (springOffset === dayBefore) {
      this.skip();
    }
  });

  after(() => {
    if (originalZone === undefined) {
      delete process.env['TZ'];
    } else {
      process.env['TZ'] = originalZone;
    }
  });
}

/** The local date parts of `time`: `[year, month (1-based), day, hours, minutes, seconds, ms]`. */
function localParts(time: number): number[] {
  const date = new Date(time);
  return [
    date.getFullYear(),
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
    date.getMilliseconds(),
  ];
}

describe('dateGroupOf', () => {
  describe('on a Thursday mid-month', () => {
    it('puts a version from earlier today in Today', () => {
      assert.equal(dateGroupOf(local(2026, 12, 17, 9, 30), THU_DEC_17), 'today');
    });

    it('puts a version exactly at local midnight in Today', () => {
      assert.equal(dateGroupOf(local(2026, 12, 17, 0, 0, 0), THU_DEC_17), 'today');
    });

    it('puts a version at the same moment as now in Today', () => {
      assert.equal(dateGroupOf(THU_DEC_17, THU_DEC_17), 'today');
    });

    it('puts a version later today in Today', () => {
      assert.equal(dateGroupOf(local(2026, 12, 17, 23, 59, 59), THU_DEC_17), 'today');
    });

    it('puts a version days in the future in Today', () => {
      assert.equal(dateGroupOf(local(2027, 1, 5, 10), THU_DEC_17), 'today');
    });

    it('puts a version one millisecond before midnight in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 12, 16, 23, 59, 59, 999), THU_DEC_17), 'yesterday');
    });

    it('puts a version exactly at the midnight before in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 12, 16, 0, 0, 0), THU_DEC_17), 'yesterday');
    });

    it('puts a version just before yesterday in This week', () => {
      assert.equal(dateGroupOf(local(2026, 12, 15, 23, 59, 59, 999), THU_DEC_17), 'thisWeek');
    });

    it('puts a version exactly at Monday 00:00 in This week', () => {
      assert.equal(dateGroupOf(local(2026, 12, 14, 0, 0, 0), THU_DEC_17), 'thisWeek');
    });

    it('puts a version one millisecond before Monday in This month', () => {
      assert.equal(dateGroupOf(local(2026, 12, 13, 23, 59, 59, 999), THU_DEC_17), 'thisMonth');
    });

    it('puts a version exactly at the 1st 00:00 in This month', () => {
      assert.equal(dateGroupOf(local(2026, 12, 1, 0, 0, 0), THU_DEC_17), 'thisMonth');
    });

    it('puts a version one millisecond before the 1st in Older', () => {
      assert.equal(dateGroupOf(local(2026, 11, 30, 23, 59, 59, 999), THU_DEC_17), 'older');
    });

    it('puts a version from a previous year in Older', () => {
      assert.equal(dateGroupOf(local(2025, 12, 17, 15), THU_DEC_17), 'older');
    });

    it('puts a version at the epoch in Older', () => {
      assert.equal(dateGroupOf(0, THU_DEC_17), 'older');
    });
  });

  describe('on a Monday', () => {
    const MON_DEC_14 = local(2026, 12, 14, 10);

    it('puts a version from Monday morning in Today', () => {
      assert.equal(dateGroupOf(local(2026, 12, 14, 8), MON_DEC_14), 'today');
    });

    it('puts Sunday in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 12, 13, 18), MON_DEC_14), 'yesterday');
    });

    it('puts Saturday of the same month in This month, not This week', () => {
      assert.equal(dateGroupOf(local(2026, 12, 12, 18), MON_DEC_14), 'thisMonth');
    });

    it('puts Saturday of the previous month in Older', () => {
      // Monday 2 November 2026: Sunday is the 1st, Saturday is 31 October.
      assert.equal(dateGroupOf(local(2026, 10, 31, 18), local(2026, 11, 2, 10)), 'older');
    });

    it('puts the 1st that was yesterday in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 11, 1, 18), local(2026, 11, 2, 10)), 'yesterday');
    });
  });

  describe('on a Sunday, the last day of the week', () => {
    const SUN_DEC_20 = local(2026, 12, 20, 12);

    it('puts Saturday in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 12, 19, 12), SUN_DEC_20), 'yesterday');
    });

    it('puts Friday in This week', () => {
      assert.equal(dateGroupOf(local(2026, 12, 18, 12), SUN_DEC_20), 'thisWeek');
    });

    it('puts the Monday six days before in This week', () => {
      assert.equal(dateGroupOf(local(2026, 12, 14, 0, 0, 0), SUN_DEC_20), 'thisWeek');
    });

    it('puts the Sunday a week before in This month', () => {
      assert.equal(dateGroupOf(local(2026, 12, 13, 23, 59, 59), SUN_DEC_20), 'thisMonth');
    });
  });

  describe('at a month boundary', () => {
    // Thursday 1 October 2026: the week began on Monday 28 September.
    const THU_OCT_1 = local(2026, 10, 1, 12);

    it('puts the last day of the previous month in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 9, 30, 12), THU_OCT_1), 'yesterday');
    });

    it('puts days of the previous month in the same week in This week', () => {
      assert.equal(dateGroupOf(local(2026, 9, 29, 12), THU_OCT_1), 'thisWeek');
    });

    it('puts the Monday of the week in the previous month in This week', () => {
      assert.equal(dateGroupOf(local(2026, 9, 28, 0, 0, 0), THU_OCT_1), 'thisWeek');
    });

    it('puts days of the previous month before the week in Older', () => {
      assert.equal(dateGroupOf(local(2026, 9, 27, 23, 59, 59), THU_OCT_1), 'older');
    });

    it('puts the day before the 1st in Yesterday when the 1st is a Tuesday', () => {
      // Tuesday 1 December 2026.
      assert.equal(dateGroupOf(local(2026, 11, 30, 9), local(2026, 12, 1, 9)), 'yesterday');
    });

    it('puts the Sunday before a Monday that was yesterday in Older on the 1st', () => {
      assert.equal(dateGroupOf(local(2026, 11, 29, 9), local(2026, 12, 1, 9)), 'older');
    });

    it('puts the last days of the previous year in the same week in This week', () => {
      // Friday 1 January 2027: the week began on Monday 28 December 2026.
      assert.equal(dateGroupOf(local(2026, 12, 28, 9), local(2027, 1, 1, 10)), 'thisWeek');
    });

    it('puts the day before the week of New Year in Older', () => {
      assert.equal(dateGroupOf(local(2026, 12, 27, 9), local(2027, 1, 1, 10)), 'older');
    });
  });

  describe('on DST transition days', () => {
    useDstZone();

    it('puts a version just after midnight of the 23-hour spring day in Today', () => {
      assert.equal(dateGroupOf(local(2026, 3, 29, 0, 30), local(2026, 3, 29, 12)), 'today');
    });

    it('puts the day before the spring change in Yesterday', () => {
      assert.equal(dateGroupOf(local(2026, 3, 28, 0, 0, 0), local(2026, 3, 29, 12)), 'yesterday');
    });

    it('puts the midnight starting the spring day in Yesterday on the day after', () => {
      assert.equal(dateGroupOf(local(2026, 3, 29, 0, 0, 0), local(2026, 3, 30, 0, 30)), 'yesterday');
    });

    it('puts the evening before the spring day in This month on the day after, not Yesterday', () => {
      // Monday 30 March: Saturday 28 March is two days back, though less than 24 hours lie between the midnights.
      assert.equal(dateGroupOf(local(2026, 3, 28, 23, 30), local(2026, 3, 30, 0, 30)), 'thisMonth');
    });

    it('puts the first hour of the 25-hour autumn day in Yesterday on the day after', () => {
      // Monday 26 October: Sunday 25 October had 25 hours.
      assert.equal(dateGroupOf(local(2026, 10, 25, 0, 30), local(2026, 10, 26, 0, 30)), 'yesterday');
    });

    it('puts the midnight starting the autumn day in Yesterday on the day after', () => {
      assert.equal(dateGroupOf(local(2026, 10, 25, 0, 0, 0), local(2026, 10, 26, 0, 30)), 'yesterday');
    });

    it('puts the day before the autumn day in This month on the day after', () => {
      assert.equal(dateGroupOf(local(2026, 10, 24, 23, 59, 59), local(2026, 10, 26, 0, 30)), 'thisMonth');
    });

    it('puts the first minutes of the autumn day in Today late that evening', () => {
      assert.equal(dateGroupOf(local(2026, 10, 25, 0, 10), local(2026, 10, 25, 23, 30)), 'today');
    });
  });
});

describe('DATE_GROUPS', () => {
  it('lists the groups from newest to oldest', () => {
    assert.deepEqual(DATE_GROUPS, ['today', 'yesterday', 'thisWeek', 'thisMonth', 'older']);
  });
});

describe('dateGroupLabel', () => {
  it('labels Today', () => {
    assert.equal(dateGroupLabel('today'), 'Today');
  });

  it('labels Yesterday', () => {
    assert.equal(dateGroupLabel('yesterday'), 'Yesterday');
  });

  it('labels This week', () => {
    assert.equal(dateGroupLabel('thisWeek'), 'This week');
  });

  it('labels This month', () => {
    assert.equal(dateGroupLabel('thisMonth'), 'This month');
  });

  it('labels Older', () => {
    assert.equal(dateGroupLabel('older'), 'Older');
  });
});

describe('versionTimeLabel', () => {
  it('shows only the time for Today', () => {
    assert.equal(versionTimeLabel(local(2026, 12, 17, 12, 5, 1), THU_DEC_17, 'en-GB'), '12:05:01');
  });

  it('shows only the time for Yesterday, with two-digit hours, minutes and seconds', () => {
    assert.equal(versionTimeLabel(local(2026, 12, 16, 9, 3, 7), THU_DEC_17, 'en-GB'), '09:03:07');
  });

  it('uses the 24-hour clock', () => {
    assert.equal(versionTimeLabel(local(2026, 12, 17, 13, 5, 1), THU_DEC_17, 'en-GB'), '13:05:01');
  });

  it('uses the 24-hour clock in a locale that defaults to 12 hours', () => {
    const text = versionTimeLabel(local(2026, 12, 17, 13, 5, 1), THU_DEC_17, 'en-US');
    assert.ok(text.includes('13:05:01'), text);
    assert.doesNotMatch(text, /AM|PM/i);
  });

  it('shows the weekday and time for This week', () => {
    assert.equal(versionTimeLabel(local(2026, 12, 14, 12, 5, 1), THU_DEC_17, 'en-GB'), 'Mon 12:05:01');
  });

  it('shows the day, month and time for This month', () => {
    assert.equal(versionTimeLabel(local(2026, 12, 3, 12, 5, 1), THU_DEC_17, 'en-GB'), '3 Dec 12:05:01');
  });

  it('shows the day, month and time for an older version of this year', () => {
    assert.equal(versionTimeLabel(local(2026, 11, 29, 12, 5, 1), THU_DEC_17, 'en-GB'), '29 Nov 12:05:01');
  });

  it('shows the year for a version of a previous year', () => {
    const text = versionTimeLabel(local(2025, 11, 29, 12, 5, 1), THU_DEC_17, 'en-GB');
    assert.ok(text.includes('2025'), text);
    assert.ok(text.includes('29'), text);
    assert.ok(text.includes('Nov'), text);
    assert.ok(text.includes('12:05:01'), text);
  });

  it('leaves out the year for an older version of this year', () => {
    const text = versionTimeLabel(local(2026, 1, 2, 12, 5, 1), THU_DEC_17, 'en-GB');
    assert.ok(!text.includes('2026'), text);
  });

  it('shows the weekday for a version of last year that is still this week', () => {
    // Friday 1 January 2027: Monday 28 December 2026 is this week.
    assert.equal(versionTimeLabel(local(2026, 12, 28, 12, 5, 1), local(2027, 1, 1, 10), 'en-GB'), 'Mon 12:05:01');
  });

  it('shows only the time for a version of last year that was yesterday', () => {
    assert.equal(versionTimeLabel(local(2026, 12, 31, 23, 5, 1), local(2027, 1, 1, 10), 'en-GB'), '23:05:01');
  });

  it('shows the year for an older version of last year seen in January', () => {
    const text = versionTimeLabel(local(2026, 12, 27, 12, 5, 1), local(2027, 1, 1, 10), 'en-GB');
    assert.ok(text.includes('2026'), text);
  });

  it('formats with the runtime default when the locale is undefined', () => {
    const text = versionTimeLabel(local(2026, 12, 17, 12, 5, 1), THU_DEC_17, undefined);
    assert.ok(text.length > 0);
    assert.match(text, /05/);
  });
});

describe('fullTimeText', () => {
  it('contains the year', () => {
    assert.ok(fullTimeText(local(2026, 11, 29, 12, 5, 1), 'en-GB').includes('2026'));
  });

  it('contains the time with seconds on the 24-hour clock', () => {
    assert.ok(fullTimeText(local(2026, 11, 29, 13, 5, 1), 'en-GB').includes('13:05:01'));
  });

  it('contains the day of the month', () => {
    assert.match(fullTimeText(local(2026, 11, 29, 12, 5, 1), 'en-GB'), /\b29\b/);
  });

  it('formats with the runtime default when the locale is undefined', () => {
    assert.ok(fullTimeText(local(2026, 11, 29, 12, 5, 1), undefined).includes('2026'));
  });
});

describe('nextMidnight', () => {
  it('gives the next local midnight from noon', () => {
    assert.deepEqual(localParts(nextMidnight(local(2026, 12, 17, 12))), [2026, 12, 18, 0, 0, 0, 0]);
  });

  it('gives the following midnight from exactly midnight, strictly after now', () => {
    const now = local(2026, 12, 17, 0, 0, 0);
    const result = nextMidnight(now);
    assert.ok(result > now);
    assert.deepEqual(localParts(result), [2026, 12, 18, 0, 0, 0, 0]);
  });

  it('gives the midnight one millisecond away from 23:59:59.999', () => {
    const now = local(2026, 12, 17, 23, 59, 59, 999);
    assert.equal(nextMidnight(now), now + 1);
    assert.deepEqual(localParts(nextMidnight(now)), [2026, 12, 18, 0, 0, 0, 0]);
  });

  it('gives the 1st of the next month at the end of a month', () => {
    assert.deepEqual(localParts(nextMidnight(local(2026, 11, 30, 18))), [2026, 12, 1, 0, 0, 0, 0]);
  });

  it('gives 1 March after the end of February', () => {
    assert.deepEqual(localParts(nextMidnight(local(2026, 2, 28, 9))), [2026, 3, 1, 0, 0, 0, 0]);
  });

  it('gives 1 January of the next year on 31 December', () => {
    assert.deepEqual(localParts(nextMidnight(local(2026, 12, 31, 22, 15))), [2027, 1, 1, 0, 0, 0, 0]);
  });

  describe('on DST transition days', () => {
    useDstZone();

    it('gives the next local midnight on the 23-hour spring day, not now plus 24 hours', () => {
      const now = local(2026, 3, 29, 0, 0, 0);
      const result = nextMidnight(now);
      assert.deepEqual(localParts(result), [2026, 3, 30, 0, 0, 0, 0]);
      assert.equal(result - now, 23 * 3_600_000);
    });

    it('gives the next local midnight from noon of the spring day', () => {
      assert.deepEqual(localParts(nextMidnight(local(2026, 3, 29, 12))), [2026, 3, 30, 0, 0, 0, 0]);
    });

    it('gives the next local midnight on the 25-hour autumn day, not now plus 24 hours', () => {
      const now = local(2026, 10, 25, 0, 0, 0);
      const result = nextMidnight(now);
      assert.deepEqual(localParts(result), [2026, 10, 26, 0, 0, 0, 0]);
      assert.equal(result - now, 25 * 3_600_000);
    });

    it('gives the next local midnight from late on the autumn day', () => {
      assert.deepEqual(localParts(nextMidnight(local(2026, 10, 25, 23, 30))), [2026, 10, 26, 0, 0, 0, 0]);
    });

    it('gives the spring day midnight from the evening before it', () => {
      assert.deepEqual(localParts(nextMidnight(local(2026, 3, 28, 22))), [2026, 3, 29, 0, 0, 0, 0]);
    });
  });
});
