// Fake timers over the harness clock, for the version window: a timer runs only when a test moves the clock past it.

/** A timer that hasn't run and wasn't cleared. */
interface FakeTimer {
  readonly id: number;
  readonly due: number;
  readonly fn: () => void;
}

/** Lets every promise chain already started run to its end. The fake disk never waits on a timer, so one turn of the event loop is enough. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** `setTimer` and `clearTimer` for `HistoryCoreDeps`, over a clock the test owns (`clock.now`, in ms). */
export class FakeTimers {
  private nextId = 1;
  private readonly timers = new Map<number, FakeTimer>();
  /** The delay of every timer started, in order, cleared and run ones included. */
  readonly delays: number[] = [];

  constructor(private readonly clock: { now: number }) {}

  /** Starts a timer due `ms` after the clock's time now. */
  readonly set = (ms: number, fn: () => void): unknown => {
    const id = this.nextId++;
    this.delays.push(ms);
    this.timers.set(id, { id, due: this.clock.now + ms, fn });
    return id;
  };

  /** Stops a timer `set` returned. Anything else is ignored, as `clearTimeout` does. */
  readonly clear = (handle: unknown): void => {
    if (typeof handle === 'number') {
      this.timers.delete(handle);
    }
  };

  /** How many timers haven't run and weren't cleared. */
  pending(): number {
    return this.timers.size;
  }

  /** When the pending timers are due, soonest first. */
  dueTimes(): number[] {
    return [...this.timers.values()].map((timer) => timer.due).sort((a, b) => a - b);
  }

  /**
   * Moves the clock to `time`. Each timer due by then runs at its own due time, soonest first (timers it starts run too
   * when they are due by `time`), and the work it starts finishes before the next one runs.
   */
  async advanceTo(time: number): Promise<void> {
    for (;;) {
      const next = [...this.timers.values()].filter((timer) => timer.due <= time).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (next === undefined) {
        break;
      }
      this.timers.delete(next.id);
      this.clock.now = Math.max(this.clock.now, next.due);
      next.fn();
      await settle();
    }
    this.clock.now = Math.max(this.clock.now, time);
    await settle();
  }
}
