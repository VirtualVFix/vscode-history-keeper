// Remembers paths that VS Code or History Keeper itself wrote, so the disk watcher doesn't take them for outside changes.

/** How long a write explains a change event for its path. */
export const EXPECTED_WRITE_MS = 2000;

/** `folder` without separators at its end, but a bare `/` keeps its own. */
function withoutTrailingSeparator(folder: string): string {
  let end = folder.length;
  while (end > 1 && (folder[end - 1] === '/' || folder[end - 1] === '\\')) {
    end -= 1;
  }
  return folder.slice(0, end);
}

/** Whether `path` is `folder` or lies below it. `/a/bc` is not under `/a/b`. */
function isUnder(path: string, folder: string): boolean {
  if (path === folder) {
    return true;
  }
  if (!path.startsWith(folder)) {
    return false;
  }
  // A bare root keeps its separator, so anything under it matches.
  return folder.endsWith('/') || folder.endsWith('\\') || path[folder.length] === '/' || path[folder.length] === '\\';
}

/** Paths written recently by VS Code saves, restores and renames. */
export class ExpectedWrites {
  private readonly writtenAt = new Map<string, number>();
  /** Folders (no trailing separator) whose whole content was written, such as a renamed folder. */
  private readonly folders = new Map<string, number>();

  constructor(private readonly windowMs: number = EXPECTED_WRITE_MS) {}

  /** Marks `path` as written at `now` (ms). Paths compare as given: callers pass `Uri.fsPath`. */
  expect(path: string, now: number): void {
    this.dropStale(now);
    this.writtenAt.set(path, now);
  }

  /** Marks everything under `folder` (and `folder` itself) as written at `now`. */
  expectUnder(folder: string, now: number): void {
    this.dropStale(now);
    this.folders.set(withoutTrailingSeparator(folder), now);
  }

  /** Drops the mark `expect` made for `path`, so a later change of it counts as an outside change again. */
  forget(path: string): void {
    this.writtenAt.delete(path);
  }

  /** Whether a change of `path` at `now` comes from a write marked within the window. */
  explains(path: string, now: number): boolean {
    const time = this.writtenAt.get(path);
    if (time !== undefined && now - time <= this.windowMs) {
      return true;
    }
    for (const [folder, markedAt] of this.folders) {
      if (now - markedAt <= this.windowMs && isUnder(path, folder)) {
        return true;
      }
    }
    return false;
  }

  /** Drops stale entries so the maps stay small without a timer. */
  private dropStale(now: number): void {
    for (const map of [this.writtenAt, this.folders]) {
      for (const [other, time] of map) {
        if (now - time > this.windowMs) {
          map.delete(other);
        }
      }
    }
  }
}
