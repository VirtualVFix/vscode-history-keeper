// A file system port that records every call before passing it on, so a test can tell which paths a guard let through
// to the disk. Test helper only.
import * as path from 'node:path';
import type { HistoryFileSystem } from '../../../src/core/storage/fileSystem';

/** One call that reached the wrapped port: the method and the string arguments it got (its paths). */
export interface RecordedCall {
  readonly method: string;
  readonly paths: readonly string[];
}

/** The port methods that change the disk. */
export const MUTATING_METHODS: ReadonlySet<string> = new Set(['writeFile', 'rename', 'createDirectory', 'deleteFile', 'deleteEmptyFolder', 'linkNew', 'createNew']);

/** A port over `inner` and the calls made on it, in order. */
export interface RecordingFileSystem {
  readonly fs: HistoryFileSystem;
  readonly calls: RecordedCall[];
}

/**
 * Wraps `inner` so every method call is recorded, then forwarded unchanged. A proxy rather than a class, so a method the
 * port gains later is recorded too without changing this helper.
 */
export function recordingFileSystem(inner: HistoryFileSystem): RecordingFileSystem {
  const calls: RecordedCall[] = [];
  const fs = new Proxy(inner, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]): unknown => {
        calls.push({ method: String(property), paths: args.filter((arg): arg is string => typeof arg === 'string') });
        return Reflect.apply(value, target, args);
      };
    },
  });
  return { fs, calls };
}

/** Whether `candidate` is `place` or lies under it, by lexical path. */
export function isAtOrUnder(candidate: string, place: string): boolean {
  const relative = path.relative(place, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

/** The mutating calls with a path at or under `place`. */
export function mutationsAtOrUnder(calls: readonly RecordedCall[], place: string): RecordedCall[] {
  return calls.filter((call) => MUTATING_METHODS.has(call.method) && call.paths.some((candidate) => isAtOrUnder(candidate, place)));
}
