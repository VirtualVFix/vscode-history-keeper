// BurstDetector spots more than 20 distinct files changed within 3 s, by when they changed or when their events came,
// and keeps the burst until 3 s without a change.
import * as assert from 'node:assert/strict';
import { BurstDetector, DEFAULT_BURST } from '../../../src/core/rules/burst';

/** Records `count` distinct paths `/p/<prefix><i>.ts`, `stepMs` apart from `start`, and returns what `record` gave. */
function recordMany(detector: BurstDetector, count: number, start: number, stepMs: number, prefix = 'f'): boolean[] {
  const results: boolean[] = [];
  for (let i = 0; i < count; i++) {
    results.push(detector.record(`/p/${prefix}${i}.ts`, start + i * stepMs));
  }
  return results;
}

/** A change that was reported the moment it happened. */
function at(time: number): { changed: number; arrived: number } {
  return { changed: time, arrived: time };
}

describe('BurstDetector', () => {
  it('defaults to more than 20 files within 3 s', () => {
    assert.deepEqual(DEFAULT_BURST, { limit: 20, windowMs: 3000 });
  });

  it('is not in a burst before any change', () => {
    assert.equal(new BurstDetector().inBurst(0), false);
  });

  it('does not start a burst for 20 distinct files within 3 s', () => {
    const detector = new BurstDetector();
    const results = recordMany(detector, 20, 1000, 50);
    assert.deepEqual(results, new Array<boolean>(20).fill(false));
    assert.equal(detector.inBurst(2000), false);
  });

  it('starts a burst with the 21st distinct file within 3 s', () => {
    const detector = new BurstDetector();
    recordMany(detector, 20, 1000, 50);
    assert.equal(detector.record('/p/twenty-first.ts', 2000), true);
    assert.equal(detector.inBurst(2000), true);
  });

  it('returns true only for the change that starts the burst', () => {
    const detector = new BurstDetector();
    const results = recordMany(detector, 30, 1000, 50);
    assert.deepEqual(
      results.map((started, i) => (started ? i : -1)).filter((i) => i >= 0),
      [20],
    );
  });

  it('counts the same path changed many times as one file', () => {
    const detector = new BurstDetector();
    for (let i = 0; i < 50; i++) {
      assert.equal(detector.record('/p/same.ts', 1000 + i * 10), false);
    }
    assert.equal(detector.inBurst(1500), false);
  });

  it('counts 20 distinct files plus repeats of them as 20', () => {
    const detector = new BurstDetector();
    recordMany(detector, 20, 1000, 10);
    const repeats = recordMany(detector, 20, 1300, 10);
    assert.deepEqual(repeats, new Array<boolean>(20).fill(false));
    assert.equal(detector.inBurst(1600), false);
  });

  it('never starts a burst when changes are spread over more than 3 s', () => {
    const detector = new BurstDetector();
    const results = recordMany(detector, 100, 1000, 160);
    assert.ok(results.every((started) => !started));
    assert.equal(detector.inBurst(1000 + 99 * 160), false);
  });

  it('stays in the burst while changes keep coming', () => {
    const detector = new BurstDetector();
    recordMany(detector, 21, 1000, 10);
    let now = 1200;
    for (let i = 0; i < 6; i++) {
      now += 2000;
      assert.equal(detector.record(`/p/later${i}.ts`, now), false);
      assert.equal(detector.inBurst(now + 2900), true);
    }
  });

  it('stays in the burst while one path keeps changing', () => {
    const detector = new BurstDetector();
    recordMany(detector, 21, 1000, 10);
    for (let now = 3000; now <= 15_000; now += 2000) {
      detector.record('/p/busy.ts', now);
    }
    assert.equal(detector.inBurst(17_900), true);
  });

  it('ends the burst 3 s after the last change', () => {
    const detector = new BurstDetector();
    recordMany(detector, 21, 1000, 10);
    const last = 1000 + 20 * 10;
    assert.equal(detector.inBurst(last + 2999), true);
    assert.equal(detector.inBurst(last + 3001), false);
  });

  it('starts a new burst after the last one ended', () => {
    const detector = new BurstDetector();
    recordMany(detector, 21, 1000, 10);
    const later = 20_000;
    assert.equal(detector.inBurst(later), false);
    const results = recordMany(detector, 21, later, 10);
    assert.equal(results[20], true);
    assert.equal(results.filter((started) => started).length, 1);
  });

  it('uses the limit and window it was given', () => {
    const detector = new BurstDetector({ limit: 2, windowMs: 100 });
    assert.equal(detector.record('/p/a.ts', 0), false);
    assert.equal(detector.record('/p/b.ts', 10), false);
    assert.equal(detector.record('/p/c.ts', 20), true);
    assert.equal(detector.inBurst(119), true);
    assert.equal(detector.inBurst(121), false);
  });

  describe('which clock identifies the burst (HK-17)', () => {
    it('HK-17: starts a burst with the 21st file when the change times come out of order', () => {
      const detector = new BurstDetector();
      // Change times 1000 to 3000 in a scrambled order, events 400 ms apart: no 3 s window of arrivals holds 21 files.
      const results: boolean[] = [];
      for (let i = 0; i < 21; i++) {
        results.push(detector.record(`/p/scrambled${i}.ts`, 1000 + ((i * 8) % 21) * 100, 1000 + i * 400));
      }
      assert.deepEqual(
        results.map((started, i) => (started ? i : -1)).filter((i) => i >= 0),
        [20],
      );
    });

    it('HK-17: counts a late change that falls between earlier ones by its change time', () => {
      const detector = new BurstDetector();
      // Twenty files changed 100 ms apart, then the 21st reported late but changed in the middle of them.
      for (let i = 0; i < 20; i++) {
        assert.equal(detector.record(`/p/early${i}.ts`, 1000 + i * 100, 1000 + i * 100), false);
      }
      assert.equal(detector.record('/p/middle.ts', 1950, 9000), true);
    });

    it('HK-17: identifies 11 events that arrive bunched and late by their change times, with 10 earlier files', () => {
      const detector = new BurstDetector();
      // Ten files changed 200 ms apart from 1000, on time.
      for (let i = 0; i < 10; i++) {
        assert.equal(detector.record(`/p/on-time${i}.ts`, 1000 + i * 200, 1000 + i * 200), false);
      }
      // Eleven files changed from 2000 to 3000, all reported at 4900. By arrival 5 + 11 files share 3 s: no burst.
      const results: boolean[] = [];
      for (let i = 0; i < 11; i++) {
        results.push(detector.record(`/p/late${i}.ts`, 2000 + i * 100, 4900));
      }
      assert.deepEqual(
        results,
        [...new Array<boolean>(10).fill(false), true],
        'only the 11th late event should start the burst',
      );
      for (let i = 0; i < 10; i++) {
        assert.equal(detector.covers(at(1000 + i * 200)), true, `on-time file ${i} should be part of the burst`);
      }
      assert.equal(detector.inBurst(4900 + 2999), true);
    });

    it('HK-17: identifies files with old preserved change times by when their events arrived', () => {
      const detector = new BurstDetector();
      // Change times ten minutes apart, as an archive keeps them; events 10 ms apart.
      const results: boolean[] = [];
      for (let i = 0; i < 21; i++) {
        results.push(detector.record(`/p/archived${i}.ts`, i * 600_000, 50_000 + i * 10));
      }
      assert.deepEqual(
        results.map((started, i) => (started ? i : -1)).filter((i) => i >= 0),
        [20],
      );
      assert.equal(detector.covers({ changed: 5 * 600_000, arrived: 50_050 }), true);
      assert.equal(detector.inBurst(50_200 + 2999), true);
    });

    it('HK-17: starts no burst when neither the change times nor the arrivals hold 21 files within 3 s', () => {
      const detector = new BurstDetector();
      const results: boolean[] = [];
      for (let i = 0; i < 40; i++) {
        results.push(detector.record(`/p/spread${i}.ts`, 1000 + i * 200, 1000 + ((i * 7) % 40) * 200));
      }
      assert.ok(results.every((started) => !started));
    });
  });

  describe('what a burst covers (HK-17)', () => {
    it('HK-17: covers no change before any burst', () => {
      assert.equal(new BurstDetector().covers(at(0)), false);
    });

    it('HK-17: covers no change when changes never formed a burst', () => {
      const detector = new BurstDetector();
      recordMany(detector, 100, 1000, 160);
      assert.equal(detector.covers(at(1000)), false);
    });

    it('HK-17: covers a change made before the change that started the burst', () => {
      const detector = new BurstDetector();
      // Starts at the 21st file, at 1200.
      recordMany(detector, 21, 1000, 10);
      assert.equal(detector.covers(at(1000)), true);
    });

    it('HK-17: covers the change that started the burst', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(detector.covers(at(1200)), true);
    });

    it('HK-17: does not cover a change after the last change of the burst', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(detector.covers(at(1201)), false);
    });

    it('HK-17: still covers its changes after the burst has ended', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(detector.inBurst(10_000), false);
      assert.equal(detector.covers(at(1000)), true);
    });

    it('HK-17: covers each early change of a rolling burst over 2 s', () => {
      const detector = new BurstDetector();
      // 21 files 100 ms apart: the burst starts with the last one, at 3000, two seconds after the first.
      recordMany(detector, 21, 1000, 100);
      for (let i = 0; i < 21; i++) {
        assert.equal(detector.covers(at(1000 + i * 100)), true, `change ${i} at ${1000 + i * 100}`);
      }
    });

    it('HK-17: covers a change that came in time but whose change time is before the burst by under a window', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 5000, 10);
      assert.equal(detector.covers(at(5000 - 2999)), true);
      assert.equal(detector.covers(at(5000 - 3001)), false);
    });

    it('HK-17: covers by arrival a change with an old change time that came during the burst', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(detector.covers({ changed: 5, arrived: 1100 }), true);
    });

    it('HK-17: forgets a burst long after it ended and covers the later one', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      recordMany(detector, 21, 20_000, 10, 'g');
      assert.equal(detector.covers(at(1000)), false);
      assert.equal(detector.covers(at(20_100)), true);
    });

    it('HK-17: grows the burst with the changes that keep it going', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      detector.record('/p/later.ts', 2000);
      assert.equal(detector.covers(at(1500)), true);
      assert.equal(detector.covers(at(2000)), true);
      assert.equal(detector.covers(at(2001)), false);
    });
  });

  describe('how long a capture is held (HK-17)', () => {
    function plain(): BurstDetector {
      return new BurstDetector();
    }

    it('HK-17: holds an isolated change a window after its arrival', () => {
      const detector = plain();
      detector.record('/p/a.ts', 1000, 1500);
      assert.equal(detector.holdUntil({ changed: 1000, arrived: 1500 }), 1500 + 3000);
    });

    it('HK-17: holds a change a window after its change time when that is the later of its times', () => {
      const detector = plain();
      detector.record('/p/a.ts', 5000, 1000);
      assert.equal(detector.holdUntil({ changed: 5000, arrived: 1000 }), 5000 + 3000);
    });

    it('HK-17: moves the deadline to a later related event, a window after that event arrived', () => {
      const detector = plain();
      detector.record('/p/a.ts', 1000, 1000);
      // Changed 2.5 s after the first, reported at 4000.
      detector.record('/p/b.ts', 3500, 4000);
      assert.equal(detector.holdUntil(at(1000)), 4000 + 3000);
    });

    it('HK-17: moves the deadline to a related event whose change time is before the capture', () => {
      const detector = plain();
      detector.record('/p/a.ts', 3000, 3000);
      detector.record('/p/b.ts', 1000, 6000);
      assert.equal(detector.holdUntil(at(3000)), 6000 + 3000);
    });

    it('HK-17: leaves the deadline alone for an unrelated event whose change time is farther than a window', () => {
      const detector = plain();
      detector.record('/p/a.ts', 1000, 1000);
      detector.record('/p/b.ts', 4001, 5000);
      assert.equal(detector.holdUntil(at(1000)), 1000 + 3000);
    });

    it('HK-17: ends the hold of files a burst covers, so they are dropped, not held for good', () => {
      const detector = plain();
      recordMany(detector, 21, 1000, 10);
      // The 21 events were the burst's members, so they no longer push any deadline.
      assert.equal(detector.holdUntil(at(1000)), 1000 + 3000);
    });

    it('HK-17: holds each of 10 on-time files until 11 late bunched events arrive, and then covers it', () => {
      const t0 = 100_000;
      for (let file = 0; file < 10; file++) {
        const detector = plain();
        // Batch 1: file i changed and was reported at t0 + 200 i. Batch 2: 11 events reported together at t0 + 3900, changed
        // from t0 + 1000 to t0 + 2000. Events are recorded in the order they arrive.
        const events: { path: string; changed: number; arrived: number }[] = [];
        for (let i = 0; i < 10; i++) {
          events.push({ path: `/p/on-time${i}.ts`, changed: t0 + i * 200, arrived: t0 + i * 200 });
        }
        for (let i = 0; i < 11; i++) {
          events.push({ path: `/p/late${i}.ts`, changed: t0 + 1000 + i * 100, arrived: t0 + 3900 });
        }
        let next = 0;
        /** Records every event that has arrived by `time`. */
        const deliverUntil = (time: number): void => {
          while (next < events.length && (events[next]?.arrived ?? Number.POSITIVE_INFINITY) <= time) {
            const event = events[next];
            if (event) {
              detector.record(event.path, event.changed, event.arrived);
            }
            next += 1;
          }
        };

        // The capture of this file starts holding once it has been quiet for a second, then asks again at each deadline.
        const times = at(t0 + file * 200);
        deliverUntil(t0 + file * 200 + 1000);
        let deadline = detector.holdUntil(times);
        for (;;) {
          deliverUntil(deadline);
          const moved = detector.holdUntil(times);
          if (moved <= deadline) {
            break;
          }
          deadline = moved;
        }

        assert.ok(deadline >= t0 + 3900, `file ${file} is released at t0 + ${deadline - t0}, before the late events at t0 + 3900`);
        assert.equal(detector.covers(times), true, `file ${file} should be covered by the burst the late events showed`);
      }
    });
  });

  describe('a burst whose events came late, kept going by events without a change time (HK-17)', () => {
    const t0 = 100_000;
    /** The arrival of the last event of the burst. */
    const LAST_ARRIVAL = t0 + 13_600;

    /**
     * 21 files changed 200 ms apart from t0 to t0 + 4 s, so no 3 s of change times holds 21 of them, their events arriving
     * bunched from t0 + 12 s to t0 + 13 s: only the arrival clock finds the burst. Then three more events during the
     * burst, up to t0 + 13.6 s, whose change time is their arrival: the capture doesn't look at the file during a burst.
     */
    function lateBurst(): BurstDetector {
      const detector = new BurstDetector();
      const results: boolean[] = [];
      for (let i = 0; i < 21; i++) {
        results.push(detector.record(`/p/late${i}.ts`, t0 + i * 200, t0 + 12_000 + i * 50));
      }
      assert.deepEqual(
        results.map((started, i) => (started ? i : -1)).filter((i) => i >= 0),
        [20],
        'setup: the 21st late event should start the burst',
      );
      for (const arrived of [t0 + 13_200, t0 + 13_400, LAST_ARRIVAL]) {
        assert.equal(detector.record(`/p/during${arrived}.ts`, arrived, arrived), false);
      }
      assert.equal(detector.inBurst(LAST_ARRIVAL + 2999), true, 'setup: the burst should still run a window after its last event');
      return detector;
    }

    it('HK-17: covers a straggler changed before the last arrival of the burst whose event came after the burst ended', () => {
      const detector = lateBurst();
      assert.equal(detector.inBurst(t0 + 17_000), false, 'setup: the burst should have ended when the straggler arrives');
      assert.equal(detector.covers({ changed: t0 + 9000, arrived: t0 + 17_000 }), true);
    });

    it('HK-17: does not cover a change made and reported more than a window after the last arrival of the burst (guard)', () => {
      const detector = lateBurst();
      assert.equal(detector.covers(at(LAST_ARRIVAL + 3001)), false);
    });
  });
});
