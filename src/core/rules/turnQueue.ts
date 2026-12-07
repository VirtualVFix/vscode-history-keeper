// Turns per key, in the order they were taken: disk capture uses it so the captures of one file reach the store in the
// order they started.

/** One place in the line of a key. */
export interface Turn {
  /** Settles once every turn taken before this one for the same key was released. */
  readonly ready: Promise<void>;
  /** Ends this turn, whatever happened. Safe to call more than once, and before `ready` settled. */
  release(): void;
}

/** A line of turns per key. A turn goes only after every earlier turn of its key was released, not just the one before it. */
export class TurnQueue {
  /** For each key, the `done` promise of every turn that wasn't released yet. A key without one isn't here. */
  private readonly lines = new Map<string, Set<Promise<void>>>();

  /** Takes the next place in the line of `key`. */
  take(key: string): Turn {
    const line = this.lines.get(key) ?? new Set<Promise<void>>();
    // Waiting for every earlier turn, not only the last one: a turn in the middle may be released before the first.
    const earlier = [...line];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    line.add(done);
    this.lines.set(key, line);
    let released = false;
    return {
      ready: Promise.all(earlier).then(() => undefined),
      release: () => {
        if (released) {
          return;
        }
        released = true;
        line.delete(done);
        if (line.size === 0 && this.lines.get(key) === line) {
          this.lines.delete(key);
        }
        finish();
      },
    };
  }

  /** How many keys have a turn that wasn't released yet. A key whose turns were all released is forgotten. */
  activeKeys(): number {
    return this.lines.size;
  }
}
