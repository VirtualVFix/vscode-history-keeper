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
  /** The net bytes of the saves that joined the check while it was pending, by storage root. */
  readonly joinedBytes: ReadonlyMap<string, number>;
}

/** `SizeCheck` as this module changes it. */
interface OpenCheck {
  readonly keep: Set<string>;
  cancelled: boolean;
  stale: boolean;
  readonly joinedBytes: Map<string, number>;
}

/** The pending size check of each project, by a key the caller picks (`project.root`, or `_external`). */
export class SizeChecks {
  /** A check leaves this map when it is called off, settled, or its trim starts. */
  private readonly pending = new Map<string, OpenCheck>();
  /**
   * Every check from its start until its measure and its queued trim are over, called off or not: a save that runs while
   * a trim waits in the queue (a drain does not drop that trim) still has to be kept by it.
   */
  private readonly inFlight = new Map<string, Set<OpenCheck>>();

  /**
   * A save of `key` that wrote `writtenPath` and left `netBytes` in `root`: its path goes into the keep set of every check
   * in flight for `key`, and its bytes into the one still pending. False when none is pending.
   */
  join(key: string, writtenPath: string, root: string, netBytes: number): boolean {
    for (const check of this.inFlight.get(key) ?? []) {
      check.keep.add(writtenPath);
    }
    const check = this.pending.get(key);
    check?.joinedBytes.set(root, (check.joinedBytes.get(root) ?? 0) + netBytes);
    return check !== undefined;
  }

  /** A new pending check for `key`, keeping `writtenPath`. */
  start(key: string, writtenPath: string): SizeCheck {
    const check: OpenCheck = { keep: new Set([writtenPath]), cancelled: false, stale: false, joinedBytes: new Map() };
    this.pending.set(key, check);
    const open = this.inFlight.get(key) ?? new Set<OpenCheck>();
    open.add(check);
    this.inFlight.set(key, open);
    return check;
  }

  /** Takes `check` out of the pending ones when it still is the one of `key`: the next save starts a check of its own. */
  settle(key: string, check: SizeCheck): void {
    if (this.pending.get(key) === check) {
      this.pending.delete(key);
    }
  }

  /** Ends `check`: it leaves the pending ones and the ones in flight. */
  finish(key: string, check: SizeCheck): void {
    this.settle(key, check);
    const open = this.inFlight.get(key);
    if (open === undefined) {
      return;
    }
    // The set holds the module's own view of `check`, so it is found by identity rather than deleted by it.
    for (const candidate of open) {
      if (candidate === check) {
        open.delete(candidate);
      }
    }
    if (open.size === 0) {
      this.inFlight.delete(key);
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
