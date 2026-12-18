// What this window knows about the size of each storage root, so a save lists a project in full only when it has to.
// No `vscode` import.
import type { TrimOrder } from '../../model';

/** How long a measured root size is trusted before the next save measures it again. */
export const SIZE_REFRESH_MS = 5 * 60 * 1000;

/** How long a trim that an archive's lock held back waits before the next save asks for a pass again. */
export const HELD_BACK_RETRY_MS = 30 * 1000;

/** The settings a stuck or back-off verdict was taken under: it says nothing about a trim under other ones. */
interface VerdictSettings {
  readonly limitBytes: number | undefined;
  readonly order: TrimOrder | undefined;
}

/** What is known about one root. */
interface RootEntry {
  bytes: number;
  readonly measuredAt: number;
  /** A trim that couldn't get under the limit, or a pass that failed, set this: the project waits for SIZE_REFRESH_MS. */
  readonly stuck: boolean;
  /** Set by `holdBack`: no pass is asked for before this time, though the root is over the limit and not stuck. */
  retryAt?: number;
  readonly settings: VerdictSettings;
}

/** The size of each storage root as this window knows it. */
export class RootSizes {
  private readonly entries = new Map<string, RootEntry>();

  constructor(private readonly now: () => number) {}

  /**
   * Whether a save in the project with `roots` needs a full pass: a root not measured yet, a measure older than
   * SIZE_REFRESH_MS, or the known sum over `limitBytes`. A stuck project waits for SIZE_REFRESH_MS, unless the limit or
   * `order` differ from the ones its verdict was taken under (a verdict recorded with none holds for any): then it needs a
   * pass at once.
   */
  needsPass(roots: readonly string[], limitBytes: number, order?: TrimOrder): boolean {
    const now = this.now();
    let waiting = false;
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (entry === undefined || now - entry.measuredAt > SIZE_REFRESH_MS) {
        return true;
      }
      const retryWaits = entry.retryAt !== undefined && now < entry.retryAt;
      if ((entry.stuck || retryWaits) && !holdsUnder(entry.settings, limitBytes, order)) {
        // What the verdict found out was under other settings (and a failed pass knows no size at all): look again.
        return true;
      }
      // A trim that could not get under the limit would only run again and find the same protected versions; one that an
      // archive's lock held back is tried again after HELD_BACK_RETRY_MS.
      waiting = waiting || entry.stuck || retryWaits;
    }
    return !waiting && (this.total(roots) ?? 0) > limitBytes;
  }

  /** Notes that a trim over `roots` was held back by an archive's lock: no pass is asked for until `waitMs` (HELD_BACK_RETRY_MS) passed. */
  holdBack(roots: readonly string[], waitMs: number = HELD_BACK_RETRY_MS): void {
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (entry !== undefined) {
        entry.retryAt = this.now() + waitMs;
      }
    }
  }

  /** Whether a pass over `roots` was held back (`holdBack`) and its retry time has not come yet. */
  isHeldBack(roots: readonly string[]): boolean {
    const now = this.now();
    return roots.some((root) => {
      const retryAt = this.entries.get(root)?.retryAt;
      return retryAt !== undefined && now < retryAt;
    });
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
   * is) and wait for SIZE_REFRESH_MS before another pass, as after a stuck trim, under `limitBytes` and `order`.
   */
  backOff(roots: readonly string[], limitBytes?: number, order?: TrimOrder): void {
    for (const root of roots) {
      this.measured(root, this.entries.get(root)?.bytes ?? 0, true, limitBytes, order);
    }
  }

  /** Forgets every root with a stuck, back-off or retry verdict, so the next save asks for a pass. */
  clearStuck(): void {
    for (const [root, entry] of [...this.entries]) {
      if (entry.stuck || entry.retryAt !== undefined) {
        this.entries.delete(root);
      }
    }
  }

  /**
   * Forgets what is known of `roots`: history was moved into or out of them by something this window's saves didn't count,
   * so the next save measures them again instead of trusting a size from before the move.
   */
  forget(roots: readonly string[]): void {
    for (const root of roots) {
      this.entries.delete(root);
    }
  }

  /** Forgets every root, as `forget` does for the roots a storage move touched (any of them, source or destination). */
  forgetAll(): void {
    this.entries.clear();
  }

  /** Records a full measure of `root`, and whether the project's last trim was stuck, under `limitBytes` and `order`. */
  measured(root: string, bytes: number, stuck: boolean, limitBytes?: number, order?: TrimOrder): void {
    this.entries.set(root, { bytes, measuredAt: this.now(), stuck, settings: { limitBytes, order } });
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

/** Whether a verdict taken under `taken` still holds under `limitBytes` and `order`. A value it wasn't taken under holds. */
function holdsUnder(taken: VerdictSettings, limitBytes: number, order: TrimOrder | undefined): boolean {
  return (taken.limitBytes === undefined || taken.limitBytes === limitBytes) && (taken.order === undefined || order === undefined || taken.order === order);
}
