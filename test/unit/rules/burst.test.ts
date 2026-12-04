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
});
