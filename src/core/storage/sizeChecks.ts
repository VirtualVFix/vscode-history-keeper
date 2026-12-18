// The size checks saves set off, at most one pending per project: a save while one is pending joins it, and draining,
// disposing or moving the storage calls them off. Each check also protects the saves it was set off by, by identity, for as
// long as it is in flight. No `vscode` import.

/**
 * A save a check protects, by what makes it that save: the source file and the second of its version. Where the version
 * sits (a plain file, an entry of a month's archive, under a renamed folder) does not enter into it; a rename of the file,
 * or of a folder above it, changes `source` through `SizeChecks.remapSaves`.
 */
export interface ProtectedSave {
  source: string;
  readonly timestamp: string;
}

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
  /** The storage roots the check's measure read, once it has measured: a trim queued for other roots is not this check's. */
  readonly measuredRoots: readonly string[] | undefined;
}

/** `SizeCheck` as this module changes it. */
interface OpenCheck {
  readonly keep: Set<string>;
  readonly saves: Set<ProtectedSave>;
  cancelled: boolean;
  stale: boolean;
  readonly joinedBytes: Map<string, number>;
  measuredRoots: readonly string[] | undefined;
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
   * A save of `key` that wrote `writtenPath` and left `netBytes` in `root`: its path and identity go into the keep set of
   * every check in flight for `key`, and its bytes into the one still pending. False when none is pending.
   */
  join(key: string, writtenPath: string, root: string, netBytes: number, save: ProtectedSave): boolean {
    for (const check of this.inFlight.get(key) ?? []) {
      check.keep.add(writtenPath);
      check.saves.add(save);
    }
    const check = this.pending.get(key);
    check?.joinedBytes.set(root, (check.joinedBytes.get(root) ?? 0) + netBytes);
    return check !== undefined;
  }

  /** A new pending check for `key`, keeping `writtenPath` and the save `save`. */
  start(key: string, writtenPath: string, save: ProtectedSave): SizeCheck {
    const check: OpenCheck = { keep: new Set([writtenPath]), saves: new Set([save]), cancelled: false, stale: false, joinedBytes: new Map(), measuredRoots: undefined };
    this.pending.set(key, check);
    const open = this.inFlight.get(key) ?? new Set<OpenCheck>();
    open.add(check);
    this.inFlight.set(key, open);
    return check;
  }

  /** Remembers which storage roots `check`'s measure read. */
  measured(check: SizeCheck, roots: readonly string[]): void {
    for (const open of this.checks()) {
      if (open === check) {
        open.measuredRoots = roots;
      }
    }
  }

  /** Takes `check` out of the pending ones when it still is the one of `key`: the next save starts a check of its own. */
  settle(key: string, check: SizeCheck): void {
    if (this.pending.get(key) === check) {
      this.pending.delete(key);
    }
  }

  /** Ends `check`: it leaves the pending ones and the ones in flight, and what it protected is free to go. */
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
   * The saves every check in flight protects, whichever project it belongs to: a file moved into another project is kept by
   * that project's own trim too.
   */
  protectedSaves(): readonly ProtectedSave[] {
    return [...new Set([...this.checks()].flatMap((check) => [...check.saves]))];
  }

  /**
   * A rename of a file or folder: each protected save whose source `remap` answers a new path for moves there. `remap`
   * answers undefined for a source the rename didn't touch.
   */
  remapSaves(remap: (source: string) => string | undefined): void {
    for (const save of this.protectedSaves()) {
      save.source = remap(save.source) ?? save.source;
    }
  }

  /**
   * Calls off every pending check: its measure ends at its next step. When the store is `stopping` (a drain or dispose), a
   * trim already queued still runs; after `storageMoved` (a switch, a move or a relocate), every check in flight is stale,
   * the ones whose measure ended and whose trim waits in the queue too, and does nothing.
   */
  cancelAll(reason: 'stopping' | 'storageMoved'): void {
    for (const check of this.pending.values()) {
      check.cancelled = true;
    }
    this.pending.clear();
    if (reason === 'storageMoved') {
      for (const check of this.checks()) {
        check.stale = true;
      }
    }
  }

  /** Every check in flight. */
  private checks(): OpenCheck[] {
    return [...this.inFlight.values()].flatMap((open) => [...open]);
  }
}
