// Debounces history changes from the file watchers into one event.
import type { HistoryChange } from '../../contracts';

/**
 * Collects changes and fires one after `delayMs` without a new one. The fired change lists every source path once, in
 * the order first seen, or has no `sourcePaths` when any collected change had none.
 */
export class ChangeBatcher {
  private readonly sourcePaths = new Set<string>();
  private pending = false;
  private everything = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly delayMs: number,
    private readonly fire: (change: HistoryChange) => void,
  ) {}

  /** Adds a change and restarts the wait. */
  add(change: HistoryChange): void {
    this.pending = true;
    if (change.sourcePaths === undefined) {
      this.everything = true;
    } else {
      change.sourcePaths.forEach((sourcePath) => this.sourcePaths.add(sourcePath));
    }
    this.stopTimer();
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  /** Fires what was collected now, if anything. */
  flush(): void {
    this.stopTimer();
    if (!this.pending) {
      return;
    }
    const change: HistoryChange = this.everything ? {} : { sourcePaths: [...this.sourcePaths] };
    this.reset();
    this.fire(change);
  }

  /** Drops what was collected without firing, and stops the timer. */
  dispose(): void {
    this.stopTimer();
    this.reset();
  }

  private reset(): void {
    this.sourcePaths.clear();
    this.pending = false;
    this.everything = false;
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
