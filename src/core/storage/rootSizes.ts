// What this window knows about the size of each storage root, so a save lists a project in full only when it has to.
// No `vscode` import.

/** How long a measured root size is trusted before the next save measures it again. */
export const SIZE_REFRESH_MS = 5 * 60 * 1000;

/** What is known about one root. */
interface RootEntry {
  bytes: number;
  readonly measuredAt: number;
  readonly stuck: boolean;
}

/** The size of each storage root as this window knows it. */
export class RootSizes {
  private readonly entries = new Map<string, RootEntry>();

  constructor(private readonly now: () => number) {}

  /**
   * Whether a save in the project with `roots` needs a full pass: a root not measured yet, a measure older than
   * SIZE_REFRESH_MS, or the known sum over `limitBytes`. A stuck project waits for SIZE_REFRESH_MS.
   */
  needsPass(roots: readonly string[], limitBytes: number): boolean {
    const now = this.now();
    let stuck = false;
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (entry === undefined || now - entry.measuredAt > SIZE_REFRESH_MS) {
        return true;
      }
      stuck = stuck || entry.stuck;
    }
    // A trim that could not get under the limit would only run again and find the same protected versions.
    return !stuck && (this.total(roots) ?? 0) > limitBytes;
  }

  /** Whether `root` has a size entry: `added` does nothing before that. */
  knows(root: string): boolean {
    return this.entries.has(root);
  }

  /** Adds the net bytes a save left (what it wrote less what retention removed). No effect on a root not measured yet. */
  added(root: string, bytes: number): void {
    const entry = this.entries.get(root);
    if (entry !== undefined) {
      entry.bytes = Math.max(0, entry.bytes + bytes);
    }
  }

  /**
   * Notes that a pass over `roots` ended over the limit, or failed: the roots keep the size known for them (0 when none
   * is) and wait for SIZE_REFRESH_MS before another pass, as after a stuck trim.
   */
  backOff(roots: readonly string[]): void {
    for (const root of roots) {
      this.measured(root, this.entries.get(root)?.bytes ?? 0, true);
    }
  }

  /** Records a full measure of `root`, and whether the project's last trim was stuck. */
  measured(root: string, bytes: number, stuck: boolean): void {
    this.entries.set(root, { bytes, measuredAt: this.now(), stuck });
  }

  /** The known sum over `roots`, or undefined while one of them isn't measured. */
  total(roots: readonly string[]): number | undefined {
    let sum = 0;
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (entry === undefined) {
        return undefined;
      }
      sum += entry.bytes;
    }
    return sum;
  }
}
