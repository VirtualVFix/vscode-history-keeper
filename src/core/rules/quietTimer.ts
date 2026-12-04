// Calls back for a key once it has been quiet for a while: each touch restarts that key's wait.

/** The timer functions, so unit tests can drive time by hand. */
export interface TimerApi {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** `setTimeout` and `clearTimeout`. */
export const realTimers: TimerApi = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Per-key quiet timer: `onQuiet(key)` runs `quietMs` after the key's last `touch`. */
export class QuietTimer<K> {
  private readonly handles = new Map<K, unknown>();

  constructor(
    private readonly quietMs: number,
    private readonly onQuiet: (key: K) => void,
    private readonly timers: TimerApi = realTimers,
  ) {}

  /** Starts or restarts the wait for `key`. */
  touch(key: K): void {
    this.cancel(key);
    const handle = this.timers.set(() => {
      this.handles.delete(key);
      this.onQuiet(key);
    }, this.quietMs);
    this.handles.set(key, handle);
  }

  /** Stops the wait for `key` without calling back. */
  cancel(key: K): void {
    if (this.handles.has(key)) {
      this.timers.clear(this.handles.get(key));
      this.handles.delete(key);
    }
  }

  /** Stops every wait without calling back. */
  clear(): void {
    for (const handle of this.handles.values()) {
      this.timers.clear(handle);
    }
    this.handles.clear();
  }

  /** How many keys are waiting. */
  pending(): number {
    return this.handles.size;
  }

  /** Same as `clear`. */
  dispose(): void {
    this.clear();
  }
}
