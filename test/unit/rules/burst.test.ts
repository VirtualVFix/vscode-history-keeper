// BurstDetector spots more than 20 distinct files changed within 3 s, and keeps the burst until 3 s of quiet.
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

  describe('when the last burst started (HK-17)', () => {
    /** What disk capture asks before keeping a quiet file: did a burst start at or after the file's last change? */
    interface BurstStart {
      startedSince(time: number): boolean;
    }

    /** `detector` seen through `startedSince`, failing with a clear message while the method doesn't exist. */
    function burstStart(detector: BurstDetector): BurstStart {
      const candidate = detector as unknown as Partial<BurstStart>;
      assert.equal(typeof candidate.startedSince, 'function', 'BurstDetector has no startedSince(time)');
      return candidate as BurstStart;
    }

    it('HK-17: says no burst started before any change', () => {
      assert.equal(burstStart(new BurstDetector()).startedSince(0), false);
    });

    it('HK-17: says no burst started when changes never formed one', () => {
      const detector = new BurstDetector();
      recordMany(detector, 100, 1000, 160);
      assert.equal(burstStart(detector).startedSince(0), false);
    });

    it('HK-17: says a burst started since a change made before the change that started it', () => {
      const detector = new BurstDetector();
      // Starts at the 21st file, at 1200.
      recordMany(detector, 21, 1000, 10);
      assert.equal(burstStart(detector).startedSince(1000), true);
    });

    it('HK-17: counts a burst that started at exactly the given time', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(burstStart(detector).startedSince(1200), true);
    });

    it('HK-17: says no burst started since a time after the burst started', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(burstStart(detector).startedSince(1201), false);
    });

    it('HK-17: remembers the start after the burst has ended', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      assert.equal(detector.inBurst(10_000), false);
      assert.equal(burstStart(detector).startedSince(1000), true);
    });

    it('HK-17: says a rolling burst over 2 s started after each of its early changes', () => {
      const detector = new BurstDetector();
      // 21 files 100 ms apart: the burst starts with the last one, at 3000, two seconds after the first.
      recordMany(detector, 21, 1000, 100);
      const start = burstStart(detector);
      for (let i = 0; i < 21; i++) {
        assert.equal(start.startedSince(1000 + i * 100), true, `change ${i} at ${1000 + i * 100}`);
      }
    });

    it('HK-17: moves the start to the later burst', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      recordMany(detector, 21, 20_000, 10, 'g');
      const start = burstStart(detector);
      assert.equal(start.startedSince(10_000), true);
      assert.equal(start.startedSince(20_200), true);
      assert.equal(start.startedSince(20_201), false);
    });

    it('HK-17: keeps the start of a running burst while changes keep it going', () => {
      const detector = new BurstDetector();
      recordMany(detector, 21, 1000, 10);
      detector.record('/p/later.ts', 2000);
      const start = burstStart(detector);
      assert.equal(start.startedSince(1200), true);
      assert.equal(start.startedSince(2000), false);
    });
  });
});
