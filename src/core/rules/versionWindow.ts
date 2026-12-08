// The version window (`mergeWindow`) as a pure state machine, one per source file: which requests take part, where a
// window ends, what a request does in each state, and the state after a write and after the window's end. The store
// owns the timers and the writes; held requests are opaque values here.
import type { PlatformPath } from 'node:path';
import type { VersionKind, VersionSource } from '../../model';

const SECOND_MS = 1000;

/** What decides whether a request takes part in the window. */
export interface RequestShape {
  readonly kind: VersionKind;
  readonly note?: string;
  readonly source?: VersionSource;
  readonly force?: boolean;
}

/** A window that is open: it ends at `end` (ms since the epoch) and may hold the last plain request that came in. */
export interface OpenWindow<R> {
  readonly open: true;
  readonly end: number;
  readonly held?: R;
  /** The time (ms) the held request was made at, so a request made earlier that arrives later doesn't replace it. */
  readonly heldTime?: number;
  /**
   * The raw time (ms, not floored to the second) the request was made at of the newest version this window wrote: the
   * leading write, or a held one written at an end. A plain request made before it is for an older state of the file.
   */
  readonly lastWritten?: number;
}

/** Idle (no window), or an open window. */
export type WindowState<R> = { readonly open: false } | OpenWindow<R>;

/** The state of a file with no window. */
export const IDLE: WindowState<never> = { open: false };

/**
 * What the store does with a request that arrives: write it at once (after writing `flush`, the held request, when
 * there is one), keep it as the held request of the open window, or run the window's end first and ask again.
 */
export type Arrival<R> =
  | { readonly action: 'write'; readonly flush: R | undefined }
  | { readonly action: 'hold'; readonly state: OpenWindow<R> }
  | { readonly action: 'endFirst' };

/**
 * Whether a request takes part in the window: a save or a disk change without a note (blank counts as none), without
 * an agent `source` and not forced. Originals, checkpoints, safety versions and the rest are always written at once.
 */
export function isPlainRequest(request: RequestShape): boolean {
  return (request.kind === 'save' || request.kind === 'disk') && (request.note ?? '').trim() === '' && request.source === undefined && request.force !== true;
}

/**
 * The key a source path's window is kept under: the path itself, lower-cased on Windows, as `isInside` compares. Two paths
 * with one key are one file and share a window; the original spelling is what a write uses.
 */
export function windowKey(sourcePath: string, pathApi: PlatformPath): string {
  return pathApi.sep === '\\' ? sourcePath.toLowerCase() : sourcePath;
}

/**
 * Whether two source paths name the same file, and so the same window: without case on Windows, as `isInside` compares.
 */
export function sameSourcePath(a: string, b: string, pathApi: PlatformPath): boolean {
  return windowKey(a, pathApi) === windowKey(b, pathApi);
}

/**
 * When the window of a version made at `time` ends: `windowSeconds` after the version's whole second. The store names
 * versions by the whole second, so that is the moment the version "happened" as far as the user can see.
 */
export function windowEnd(time: number, windowSeconds: number): number {
  return Math.floor(time / SECOND_MS) * SECOND_MS + windowSeconds * SECOND_MS;
}

/**
 * What a request does in `state`. `plain` is `isPlainRequest` of it, `now` the time it arrives, `windowSeconds` the
 * current setting, `time` the time the request was made at. A request that is not plain, or any request while the
 * setting is 0, writes the held request first. A plain request made before the held one (a disk change that took long
 * to arrive) leaves it held: the end state of the file is the newer one. One made before the newest version the window
 * wrote is dropped the same way.
 */
export function onArrival<R>(state: WindowState<R>, request: R, plain: boolean, now: number, windowSeconds: number, time?: number): Arrival<R> {
  if (!state.open) {
    return { action: 'write', flush: undefined };
  }
  if (!plain || windowSeconds <= 0) {
    return { action: 'write', flush: state.held };
  }
  if (now >= state.end) {
    return { action: 'endFirst' };
  }
  // Dropped: a change made before the newest version the window wrote is for a state of the file that is already past.
  if (time !== undefined && state.lastWritten !== undefined && time < state.lastWritten) {
    return { action: 'hold', state };
  }
  if (time !== undefined && state.heldTime !== undefined && time < state.heldTime) {
    return { action: 'hold', state };
  }
  return {
    action: 'hold',
    state: {
      open: true,
      end: state.end,
      ...(state.lastWritten === undefined ? {} : { lastWritten: state.lastWritten }),
      held: request,
      ...(time === undefined ? {} : { heldTime: time }),
    },
  };
}

/**
 * The state after a request that was written at once. `writtenTime` is the time of the version it wrote, or undefined
 * when it wrote nothing. A plain request opens a window, unless the setting is 0 or the window is over already: a late
 * disk capture is for a moment that is past, so it holds nothing back.
 */
export function afterWrite(plain: boolean, writtenTime: number | undefined, now: number, windowSeconds: number): WindowState<never> {
  if (!plain || writtenTime === undefined || windowSeconds <= 0) {
    return IDLE;
  }
  const end = windowEnd(writtenTime, windowSeconds);
  return end > now ? { open: true, end } : IDLE;
}

/**
 * The state after the window's end. When the held request was written the next window starts at this end, so a file
 * that keeps changing gets one version per window, whatever the time the writes take. Otherwise the file is idle.
 */
export function afterEnd<R>(state: WindowState<R>, wroteHeld: boolean, windowSeconds: number): WindowState<never> {
  if (!state.open || !wroteHeld || windowSeconds <= 0) {
    return IDLE;
  }
  return { open: true, end: state.end + windowSeconds * SECOND_MS };
}
