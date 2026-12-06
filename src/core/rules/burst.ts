// Spots a burst of changes on disk, like a branch switch or an install, so they are not captured one by one.

/** Limits of a burst. */
export interface BurstOptions {
  /** More distinct files than this within `windowMs` start a burst. */
  readonly limit: number;
  readonly windowMs: number;
}

/** More than 20 files within 3 s. */
export const DEFAULT_BURST: BurstOptions = { limit: 20, windowMs: 3000 };

/**
 * Counts distinct paths changed within a sliding window. Once more than `limit` paths changed within `windowMs`, a
 * burst runs until `windowMs` passes without any change.
 */
export class BurstDetector {
  /** Last change time per path, oldest first: a path that changes again moves to the end. */
  private readonly recent = new Map<string, number>();
  private bursting = false;
  private lastChange = Number.NEGATIVE_INFINITY;
  private lastStart = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: BurstOptions = DEFAULT_BURST) {}

  /** Records a change of `path` at `now` (ms). True only for the change that starts a burst. */
  record(path: string, now: number): boolean {
    if (this.inBurst(now)) {
      this.lastChange = now;
      return false;
    }
    this.bursting = false;
    this.lastChange = now;

    this.recent.delete(path);
    this.recent.set(path, now);
    for (const [oldPath, time] of this.recent) {
      if (now - time <= this.options.windowMs) {
        break;
      }
      this.recent.delete(oldPath);
    }

    if (this.recent.size <= this.options.limit) {
      return false;
    }
    // Paths are not tracked during a burst, so a huge install does not grow the map.
    this.recent.clear();
    this.bursting = true;
    this.lastStart = now;
    return true;
  }

  /**
   * Whether a burst started at or after `time`. Stays true once the burst ended. A file that was quiet before a rolling
   * burst showed itself asks this with its last change time, so it can tell its change belonged to the burst.
   */
  startedSince(time: number): boolean {
    return this.lastStart >= time;
  }

  /** Whether a burst runs at `now`. */
  inBurst(now: number): boolean {
    return this.bursting && now - this.lastChange < this.options.windowMs;
  }
}
