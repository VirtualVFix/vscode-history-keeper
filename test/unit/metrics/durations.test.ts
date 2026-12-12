// Durations keep count, sum and max over the whole session, and the median and 95th percentile over a ring buffer of
// the last 1,024 samples, so their memory stays the same however long the window runs.
import * as assert from 'node:assert/strict';
import { Durations, SAMPLE_LIMIT } from '../../../src/core/metrics/durations';

/** The same order on every run: a fixed-seed shuffle, so a test never depends on the order samples arrive in. */
function shuffled(values: readonly number[]): number[] {
  const out = [...values];
  let seed = 7;
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const j = seed % (i + 1);
    const a = out[i] as number;
    out[i] = out[j] as number;
    out[j] = a;
  }
  return out;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

function filled(samples: readonly number[]): Durations {
  const durations = new Durations();
  for (const sample of samples) {
    durations.add(sample);
  }
  return durations;
}

describe('Durations', () => {
  it('keeps 1,024 samples for the percentiles', () => {
    assert.equal(SAMPLE_LIMIT, 1024);
  });

  it('reports no median, 95th percentile or max before the first sample', () => {
    const summary = new Durations().summary();
    assert.equal(summary.count, 0);
    assert.equal(summary.sum, 0);
    assert.equal(summary.sampled, 0);
    assert.equal(summary.median, undefined);
    assert.equal(summary.p95, undefined);
    assert.equal(summary.max, undefined);
  });

  it('gives one sample as its median, 95th percentile and max', () => {
    const summary = filled([7]).summary();
    assert.equal(summary.count, 1);
    assert.equal(summary.sum, 7);
    assert.equal(summary.median, 7);
    assert.equal(summary.p95, 7);
    assert.equal(summary.max, 7);
  });

  // 101 samples: the median is the 51st and the 95th percentile the 96th, under nearest-rank and interpolation alike.
  it('takes the median and the 95th percentile of known data, in any order', () => {
    const summary = filled(shuffled(range(1, 101))).summary();
    assert.equal(summary.median, 51);
    assert.equal(summary.p95, 96);
    assert.equal(summary.max, 101);
    assert.equal(summary.count, 101);
    assert.equal(summary.sum, (101 * 102) / 2);
  });

  it('keeps a single slow sample out of the 95th percentile but in the max', () => {
    const summary = filled(shuffled([...Array.from({ length: 100 }, () => 5), 900])).summary();
    assert.equal(summary.median, 5);
    assert.equal(summary.p95, 5);
    assert.equal(summary.max, 900);
  });

  it('keeps fractions of a millisecond', () => {
    const summary = filled([0.25, 0.25, 0.25, 0.25]).summary();
    assert.equal(summary.sum, 1);
    assert.equal(summary.max, 0.25);
    assert.equal(summary.median, 0.25);
  });

  // The old samples are slow: once 1,024 newer ones replaced them, they no longer show in the percentiles.
  it('takes the percentiles from the last 1,024 samples only, once the buffer wraps', () => {
    const old = Array.from({ length: 5000 }, () => 1_000_000);
    const recent = shuffled([...Array.from({ length: 600 }, () => 10), ...Array.from({ length: 424 }, () => 20)]);
    const summary = filled([...old, ...recent]).summary();
    assert.equal(summary.sampled, 1024);
    assert.equal(summary.median, 10);
    assert.equal(summary.p95, 20);
  });

  it('counts, sums and keeps the max of every sample of the session, past the last 1,024', () => {
    const summary = filled(range(1, 2000).reverse()).summary();
    assert.equal(summary.count, 2000);
    assert.equal(summary.sum, (2000 * 2001) / 2);
    assert.equal(summary.max, 2000);
  });

  it('never holds more than 1,024 samples', () => {
    assert.equal(filled(range(1, 1000)).summary().sampled, 1000);
    assert.equal(filled(range(1, 1024)).summary().sampled, 1024);
    assert.equal(filled(range(1, 10_000)).summary().sampled, 1024);
  });

  it('ignores a negative, NaN or infinite duration', () => {
    const durations = filled([4]);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      durations.add(bad);
    }
    const summary = durations.summary();
    assert.equal(summary.count, 1);
    assert.equal(summary.sum, 4);
    assert.equal(summary.max, 4);
    assert.equal(summary.p95, 4);
  });

  it('gives a summary that later samples leave as it was', () => {
    const durations = filled([3]);
    const before = durations.summary();
    durations.add(50);
    assert.equal(before.count, 1);
    assert.equal(before.max, 3);
  });
});
