// Durations of one kind of work: count, sum and max over the whole session, and the median and 95th percentile over
// a ring buffer of the last samples, so the memory stays the same however long the window runs.

/** How many of the latest samples the percentiles are taken from. */
export const SAMPLE_LIMIT = 1024;

/** What a `Durations` knows now. The percentiles and the max are undefined before the first sample. */
export interface DurationSummary {
  /** Samples added over the session. */
  readonly count: number;
  /** Their sum in milliseconds. */
  readonly sum: number;
  /** Samples the percentiles come from: `count`, up to `SAMPLE_LIMIT`. */
  readonly sampled: number;
  readonly median?: number;
  readonly p95?: number;
  readonly max?: number;
}

/** Durations in milliseconds, kept in bounded memory. */
export class Durations {
  private readonly ring = new Float64Array(SAMPLE_LIMIT);
  private count = 0;
  private sum = 0;
  private max = 0;

  /** Adds a duration. A negative, NaN or infinite value is a clock glitch and is ignored. */
  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      return;
    }
    this.ring[this.count % SAMPLE_LIMIT] = ms;
    this.count++;
    this.sum += ms;
    this.max = Math.max(this.max, ms);
  }

  /** A copy of the numbers now, which later samples leave alone. */
  summary(): DurationSummary {
    const sampled = Math.min(this.count, SAMPLE_LIMIT);
    if (sampled === 0) {
      return { count: 0, sum: 0, sampled: 0 };
    }
    const sorted = this.ring.slice(0, sampled).sort();
    return {
      count: this.count,
      sum: this.sum,
      sampled,
      median: nearestRank(sorted, 0.5),
      p95: nearestRank(sorted, 0.95),
      max: this.max,
    };
  }
}

/** The nearest-rank percentile of a sorted, non-empty list. */
function nearestRank(sorted: Float64Array, fraction: number): number {
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1] ?? 0;
}
