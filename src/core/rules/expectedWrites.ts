// Remembers paths that VS Code or History Keeper itself wrote, so the disk watcher doesn't take them for outside changes.

/** How long a write explains a change event for its path. */
export const EXPECTED_WRITE_MS = 2000;

/** Paths written recently by VS Code saves, restores and renames. */
export class ExpectedWrites {
  private readonly writtenAt = new Map<string, number>();

  constructor(private readonly windowMs: number = EXPECTED_WRITE_MS) {}

  /** Marks `path` as written at `now` (ms). Paths compare as given: callers pass `Uri.fsPath`. */
  expect(path: string, now: number): void {
    // Drop stale entries here so the map stays small without a timer.
    for (const [other, time] of this.writtenAt) {
      if (now - time > this.windowMs) {
        this.writtenAt.delete(other);
      }
    }
    this.writtenAt.set(path, now);
  }

  /** Whether a change of `path` at `now` comes from a write marked within the window. */
  explains(path: string, now: number): boolean {
    const time = this.writtenAt.get(path);
    return time !== undefined && now - time <= this.windowMs;
  }
}
