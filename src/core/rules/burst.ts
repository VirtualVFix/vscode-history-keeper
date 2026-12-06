// Spots a burst of changes on disk, like a branch switch or an install, so they are not captured one by one.
import type { PlatformPath } from 'node:path';
import { isInside } from '../storage/layout';

/** Limits of a burst. */
export interface BurstOptions {
  /** More distinct files than this within `windowMs` start a burst. */
  readonly limit: number;
  readonly windowMs: number;
}

/** More than 20 files within 3 s. */
export const DEFAULT_BURST: BurstOptions = { limit: 20, windowMs: 3000 };

/** The two times of a change on disk, in ms. */
export interface ChangeTimes {
  /** When the file changed: its modification time, or the arrival when the disk gave none or one in the future. */
  readonly changed: number;
  /** When the event for the change reached us. */
  readonly arrived: number;
}

/** What is known of a burst: the span of its changes on each clock, and when it last got a change. */
interface Burst {
  changedMin: number;
  changedMax: number;
  arrivedMin: number;
  arrivedMax: number;
  lastArrival: number;
}

/** A path with the times of its latest change. */
type Entry = readonly [path: string, times: ChangeTimes];

/**
 * Counts distinct paths changed within a sliding window, once by when the files changed (events can come late and out
 * of order) and once by when the events arrived (an archive keeps old modification times). More than `limit` paths
 * within `windowMs` on either clock start a burst. A burst keeps going while new changes fall within `windowMs` of its
 * last one on the same clock.
 */
export class BurstDetector {
  /** The latest change of each path that isn't part of a burst. Dropped when older than a couple of windows. */
  private readonly recent = new Map<string, ChangeTimes>();
  private bursts: Burst[] = [];
  private newestChanged = Number.NEGATIVE_INFINITY;
  private newestArrived = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: BurstOptions = DEFAULT_BURST) {}

  /**
   * Records a change of `path`. True only for the change that starts a burst. `arrived` is when the event came, `changed`
   * when the file changed; both are ms, and `arrived` is `changed` when omitted.
   */
  record(path: string, changed: number, arrived: number = changed): boolean {
    const times: ChangeTimes = { changed, arrived };
    this.newestChanged = Math.max(this.newestChanged, changed);
    this.newestArrived = Math.max(this.newestArrived, arrived);
    this.prune();
    if (this.join(times)) {
      // Paths are not tracked during a burst, so a huge install does not grow the map.
      this.recent.delete(path);
      return false;
    }
    this.recent.set(path, times);
    const members = this.denseWindow('changed', times) ?? this.denseWindow('arrived', times);
    if (members === undefined) {
      return false;
    }
    for (const [memberPath] of members) {
      this.recent.delete(memberPath);
    }
    this.bursts.push(burstOf(members, arrived));
    return true;
  }

  /** Whether a burst runs at `now`: it got a change less than a window ago. */
  inBurst(now: number): boolean {
    return this.bursts.some((burst) => now - burst.lastArrival < this.options.windowMs);
  }

  /**
   * Whether a burst includes a change made and reported at `times`: on either clock it falls inside the burst, or within
   * a window before it. Stays true once the burst ended. A file that was quiet before a rolling burst showed itself, or
   * whose event came late, asks this to tell its change belonged to the burst.
   */
  covers(times: ChangeTimes): boolean {
    const { windowMs } = this.options;
    return this.bursts.some(
      (burst) =>
        (times.changed >= burst.changedMin - windowMs && times.changed <= burst.changedMax) ||
        (times.arrived >= burst.arrivedMin - windowMs && times.arrived <= burst.arrivedMax),
    );
  }

  /**
   * The time (ms) before which a capture of a change at `times` must not be kept: a window after the later of its
   * two times, and a window after the arrival of every change the detector saw whose change time lies within a window of
   * this one's. A burst can still show itself through such a change, so the capture asks again when its deadline passes.
   */
  holdUntil(times: ChangeTimes): number {
    const { windowMs } = this.options;
    let until = Math.max(times.changed, times.arrived) + windowMs;
    for (const seen of this.recent.values()) {
      if (Math.abs(seen.changed - times.changed) <= windowMs) {
        until = Math.max(until, seen.arrived + windowMs);
      }
    }
    return until;
  }

  /** Adds the change to every burst it belongs to, by arrival or by change time. True when it belongs to one. */
  private join(times: ChangeTimes): boolean {
    const { windowMs } = this.options;
    let joined = false;
    for (const burst of this.bursts) {
      const byArrival = times.arrived - burst.lastArrival < windowMs && burst.arrivedMin - times.arrived < windowMs;
      const byChange = times.changed - burst.changedMax < windowMs && burst.changedMin - times.changed < windowMs;
      if (!byArrival && !byChange) {
        continue;
      }
      joined = true;
      burst.lastArrival = Math.max(burst.lastArrival, times.arrived);
      if (byArrival) {
        burst.arrivedMin = Math.min(burst.arrivedMin, times.arrived);
        burst.arrivedMax = Math.max(burst.arrivedMax, times.arrived);
        // Events recorded during a burst carry `changed = arrived` (they are not stat-ed), so a burst found on the arrival
        // clock would never grow on the change clock; a straggler with a real mtime inside its activity would escape.
        // Forward only: a change that arrived late with an old mtime must not stretch the span back.
        burst.changedMax = Math.max(burst.changedMax, times.changed);
      }
      if (byChange) {
        burst.changedMin = Math.min(burst.changedMin, times.changed);
        burst.changedMax = Math.max(burst.changedMax, times.changed);
      }
    }
    return joined;
  }

  /**
   * The paths of a window of `windowMs` on one clock that holds more than `limit` paths and the change `around`, or
   * undefined. Every window containing the change counts: events come out of order.
   */
  private denseWindow(clock: keyof ChangeTimes, around: ChangeTimes): Entry[] | undefined {
    const { limit, windowMs } = this.options;
    const centre = around[clock];
    const near = [...this.recent.entries()]
      .filter(([, times]) => Math.abs(times[clock] - centre) <= windowMs)
      .sort((a, b) => a[1][clock] - b[1][clock]);
    const values = near.map(([, times]) => times[clock]);
    let end = 0;
    for (let start = 0; start < values.length; start++) {
      const first = values[start] ?? Number.POSITIVE_INFINITY;
      // Later starts can't hold the change any more.
      if (first > centre) {
        break;
      }
      end = Math.max(end, start);
      while (end + 1 < values.length && (values[end + 1] ?? Number.POSITIVE_INFINITY) - first <= windowMs) {
        end += 1;
      }
      if (end - start + 1 > limit && (values[end] ?? Number.NEGATIVE_INFINITY) >= centre) {
        return near.slice(start, end + 1);
      }
    }
    return undefined;
  }

  /** Forgets what is older than a couple of windows on both clocks, so a long run doesn't grow the detector. */
  private prune(): void {
    const keep = 2 * this.options.windowMs;
    for (const [path, times] of this.recent) {
      if (times.arrived < this.newestArrived - keep && times.changed < this.newestChanged - keep) {
        this.recent.delete(path);
      }
    }
    this.bursts = this.bursts.filter(
      (burst) => burst.lastArrival >= this.newestArrived - keep || burst.changedMax >= this.newestChanged - keep,
    );
  }
}

/** A new burst made of `members`, whose latest change arrived at `lastArrival`. */
function burstOf(members: readonly Entry[], lastArrival: number): Burst {
  const changed = members.map(([, times]) => times.changed);
  const arrived = members.map(([, times]) => times.arrived);
  return {
    changedMin: Math.min(...changed),
    changedMax: Math.max(...changed),
    arrivedMin: Math.min(...arrived),
    arrivedMax: Math.max(...arrived),
    lastArrival,
  };
}

/** A group of changed paths that shares one burst detector: a workspace folder, or every file outside the folders. */
export interface BurstGroup {
  readonly key: string;
  readonly name: string;
}

/** The name of the group of paths outside every workspace folder, as the burst warning says it. */
const OUTSIDE_NAME = 'files outside the workspace folders';

/** The key of that group. Folder keys start with `folder:`, so no folder can have this one. */
const OUTSIDE_KEY = 'outside';

/**
 * The group of `path`: the outermost workspace folder that contains it, else the group of files outside the folders.
 * Nested folders count as one group under the outer one, so a burst seen by its detector is the right drop decision for
 * everything under it.
 */
export function burstGroupOf(path: string, folders: readonly { name: string; root: string }[], pathApi: PlatformPath): BurstGroup {
  let best: { name: string; root: string } | undefined;
  for (const folder of folders) {
    const root = trimmedRoot(folder.root, pathApi);
    if (isInside(path, root, pathApi) && (best === undefined || root.length < best.root.length)) {
      best = { name: folder.name, root };
    }
  }
  if (best === undefined) {
    return { key: OUTSIDE_KEY, name: OUTSIDE_NAME };
  }
  // The same case rule as `isInside`, so one folder written two ways is one group.
  const fold = pathApi.sep === '\\' ? best.root.toLowerCase() : best.root;
  return { key: `folder:${fold}`, name: best.name };
}

/** `root` without a trailing separator, so a root written both ways is one group and the shortest root is the outermost. */
function trimmedRoot(root: string, pathApi: PlatformPath): string {
  // The root of the file system keeps its separator: it is all there is of it.
  return root.length > 1 && root.endsWith(pathApi.sep) && pathApi.parse(root).root !== root ? root.slice(0, -pathApi.sep.length) : root;
}

/** A burst detector for each group, made on first use. */
export class BurstDetectors {
  private readonly byKey = new Map<string, BurstDetector>();

  constructor(private readonly options: BurstOptions = DEFAULT_BURST) {}

  /** The detector of `group`. */
  of(group: BurstGroup): BurstDetector {
    let detector = this.byKey.get(group.key);
    if (detector === undefined) {
      detector = new BurstDetector(this.options);
      this.byKey.set(group.key, detector);
    }
    return detector;
  }
}
