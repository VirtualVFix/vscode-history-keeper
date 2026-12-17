// The size checks saves set off, at most one pending per project: a save while one is pending joins it, and draining,
// disposing or moving the storage calls them off. No `vscode` import.

/**
 * A size check a save scheduled, from then until its measure ends under the limit or its trim starts: the version paths
 * the trim must keep (every save that joined it), and whether the check was called off.
 */
export interface SizeCheck {
  readonly keep: ReadonlySet<string>;
  /** Set when the store drains or is disposed, or the storage moved: the measure stops and no trim is queued. */
  readonly cancelled: boolean;
  /** Set when the storage moved: a trim already queued does nothing either. One queued before a drain finishes. */
  readonly stale: boolean;
}

/** `SizeCheck` as this module changes it. */
interface OpenCheck {
  readonly keep: Set<string>;
  cancelled: boolean;
  stale: boolean;
}

/** The pending size check of each project, by a key the caller picks (`project.root`, or `_external`). */
export class SizeChecks {
  /** A check leaves this map when it is called off, settled, or its trim starts. */
  private readonly pending = new Map<string, OpenCheck>();

  /** Adds `writtenPath` to the check pending for `key`, so the trim keeps it. False when none is pending. */
  join(key: string, writtenPath: string): boolean {
    const check = this.pending.get(key);
    check?.keep.add(writtenPath);
    return check !== undefined;
  }

  /** A new pending check for `key`, keeping `writtenPath`. */
  start(key: string, writtenPath: string): SizeCheck {
    const check: OpenCheck = { keep: new Set([writtenPath]), cancelled: false, stale: false };
    this.pending.set(key, check);
    return check;
  }

  /** Takes `check` out of the pending ones when it still is the one of `key`: the next save starts a check of its own. */
  settle(key: string, check: SizeCheck): void {
    if (this.pending.get(key) === check) {
      this.pending.delete(key);
    }
  }

  /**
   * Calls off every pending check: its measure ends at its next step. When the store is `stopping` (a drain or dispose), a
   * trim already queued still runs; after `storageMoved` (a switch, a move or a relocate), it does nothing either.
   */
  cancelAll(reason: 'stopping' | 'storageMoved'): void {
    for (const check of this.pending.values()) {
      check.cancelled = true;
      check.stale = check.stale || reason === 'storageMoved';
    }
    this.pending.clear();
  }
}
