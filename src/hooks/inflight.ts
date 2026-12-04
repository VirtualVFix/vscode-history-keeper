// Keeps count of section B's running work, so a test (or a command that must wait) can ask "is everything done?".

const POLL_MS = 25;

/** Tracks promises and "still busy" checks, and resolves `idle()` once everything is quiet. */
export class InFlight {
  private readonly active = new Set<Promise<void>>();
  private readonly busyChecks: (() => boolean)[] = [];

  /** Follows `work` until it settles. Returns `work` itself, so a rejection still reaches the caller. */
  track<T>(work: Promise<T>): Promise<T> {
    // A separate promise that never rejects, so waiting for it can't throw for the work's failure.
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.active.add(settled);
    void settled.then(() => {
      this.active.delete(settled);
    });
    return work;
  }

  /** Adds a check for work that has no promise to track, like a timer that is still counting down. */
  addBusyCheck(isBusy: () => boolean): void {
    this.busyChecks.push(isBusy);
  }

  /** Resolves once no tracked work runs and no busy check says yes. Checks again when work started meanwhile. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.active.size > 0) {
        await Promise.all([...this.active]);
      } else if (this.busyChecks.some((isBusy) => isBusy())) {
        await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
      } else {
        return;
      }
    }
  }
}
