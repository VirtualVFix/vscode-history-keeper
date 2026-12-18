// The lock between windows: a `.hk-lock` file next to the archive, created exclusively and kept fresh by a heartbeat.
// Nothing here is atomic but the port's `createExclusive`, `rename` and `link`, so every step re-checks what it took.
import type { Log } from '../../contracts';
import { lockPathOf, stagedLockPath } from './names';
import { ArchiveError } from './ports';
import type { ArchiveFiles, ArchiveHost, ArchiveTunables, HostTimer } from './ports';

/** What a lock file says about its holder. */
export interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly time: number;
}

/** What the lock needs from its surroundings. */
export interface LockDeps {
  readonly files: ArchiveFiles;
  readonly host: ArchiveHost;
  readonly tunables: ArchiveTunables;
  readonly log: Log;
  /** Told the archive each time a lock another live owner holds makes `acquire` pause before it tries again. */
  readonly onLockBusy?: (archivePath: string) => void;
}

/** A lock file is a few dozen bytes; anything past this is not ours and is judged by its mtime alone. */
const MAX_LOCK_BYTES = 4096;

/** The owner a lock file's bytes describe, or undefined when they are missing, cut short or not what we write. */
function parseOwner(bytes: Uint8Array | undefined): LockOwner | undefined {
  if (bytes === undefined) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { pid, host, token, time } = value as Record<string, unknown>;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || typeof host !== 'string' || typeof token !== 'string' || typeof time !== 'number') {
    return undefined;
  }
  return { pid, host, token, time };
}

/** Whether the lock names this host, so its PID can be looked up here. An unreadable lock names no host. */
function heldOnThisHost(owner: LockOwner | undefined, host: ArchiveHost): owner is LockOwner {
  return owner !== undefined && owner.host === host.host;
}

/** Whether a lock is stale: older than `staleMs`, or naming this host and a process that isn't running. */
export function isStale(owner: LockOwner | undefined, mtimeMs: number, host: ArchiveHost, tunables: ArchiveTunables): boolean {
  if (host.now() - mtimeMs > tunables.staleMs) {
    return true;
  }
  // An unreadable lock has no PID to look up, so only its age counts.
  return heldOnThisHost(owner, host) && !host.isAlive(owner.pid);
}

function isExists(error: unknown): boolean {
  return error instanceof ArchiveError && error.kind === 'exists';
}

/** A rename or touch of a file that is gone: the port reports it as `io` with the Node error as cause. */
function isMissing(error: unknown): boolean {
  return error instanceof ArchiveError && error.kind === 'io' && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** A lock file as found: its owner (when readable) and its mtime. Undefined when it is gone. */
async function readLock(files: ArchiveFiles, path: string): Promise<{ owner: LockOwner | undefined; mtimeMs: number } | undefined> {
  const stamp = await files.stamp(path);
  if (stamp === undefined) {
    return undefined;
  }
  const bytes = await files.readSmall(path, MAX_LOCK_BYTES);
  return bytes === undefined ? undefined : { owner: parseOwner(bytes), mtimeMs: stamp.mtimeMs };
}

/** Creates the lock file with the owner's JSON. False when the name is taken. */
async function createLock(files: ArchiveFiles, lockPath: string, owner: LockOwner): Promise<boolean> {
  try {
    const handle = await files.createExclusive(lockPath, new TextEncoder().encode(JSON.stringify(owner)));
    await handle.close();
    return true;
  } catch (error) {
    if (isExists(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Gives a lock we moved aside its name back, and removes the staged name. `link` never overwrites, so a lock another
 * process created meanwhile stays as it is. When the link fails for another reason the staged file is the only copy of that
 * lock, so it stays (the cleaner removes it once it is old) and an `io` error naming both files goes on: `release` logs it
 * under its own warning, `acquire` passes it to the caller. The holder of that lock finds its lock gone at its next
 * `assertHeld`, so two writers never run at once.
 */
async function putBack(deps: LockDeps, stagedPath: string, lockPath: string): Promise<void> {
  try {
    await deps.files.link(stagedPath, lockPath);
  } catch (error) {
    if (!isExists(error)) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ArchiveError(
        'io',
        lockPath,
        `Could not put the lock ${lockPath} back from ${stagedPath}: ${detail}. The staged file stays until it is old enough to be cleaned.`,
        error,
      );
    }
    deps.log.warn(`The lock ${lockPath} was taken by another process while a lock moved aside was put back. Left that lock alone.`);
  }
  await deps.files.unlink(stagedPath);
}

/**
 * A shared end for every lock wait of one `Archives`, set from outside while waits run (the store's shutdown). It is
 * shared state, not a tunable, because a wait that already runs must feel it too.
 */
export class LockWaitLimit {
  private endMs = Number.POSITIVE_INFINITY;
  /** What each pause in progress runs to end itself early. A pause removes its entry when it is over. */
  private readonly wakers = new Set<() => void>();

  constructor(private readonly host: ArchiveHost) {}

  /** The clock time no wait goes past, or infinity while no limit is set. */
  get end(): number {
    return this.endMs;
  }

  /** Ends every wait `ms` from now at the latest, and wakes the pauses in progress. A later end than the current one changes nothing. */
  limit(ms: number): void {
    const end = this.host.now() + ms;
    if (end >= this.endMs) {
      return;
    }
    this.endMs = end;
    for (const wake of this.wakers) {
      wake();
    }
  }

  /** Whether the end of the limit has come: false while no limit is set. */
  get expired(): boolean {
    return this.host.now() >= this.endMs;
  }

  /**
   * A promise that resolves once the end of the limit has come, also when a call brings the end forward. It waits through
   * `host.sleep` (no polling) and waits for good while no limit is set. `cancel` ends the watch: a caller that no longer
   * cares must call it, or the watch stays registered.
   */
  untilEnd(): { readonly ended: Promise<void>; readonly cancel: () => void } {
    let cancelled = false;
    let recheck = (): void => undefined;
    const onMove = (): void => recheck();
    const ended = new Promise<void>((resolve) => {
      const watch = async (): Promise<void> => {
        while (!cancelled) {
          const room = this.endMs - this.host.now();
          if (room <= 0) {
            resolve();
            return;
          }
          await new Promise<void>((next) => {
            recheck = next;
            if (Number.isFinite(room)) {
              // The port can't cancel a sleep: after `cancel` it runs out on its own (at most the shutdown wait) and does nothing.
              void this.host.sleep(room).then(next);
            }
          });
        }
      };
      this.wakers.add(onMove);
      void watch();
    });
    return {
      ended,
      cancel: () => {
        cancelled = true;
        this.wakers.delete(onMove);
        recheck();
      },
    };
  }

  /**
   * Pauses for `ms`, but never past the end of the limit and not beyond a call that moves it. True when the whole of `ms`
   * passed, false when the pause was cut short and the caller should look again now.
   */
  async pause(ms: number): Promise<boolean> {
    const room = Math.max(0, this.endMs - this.host.now());
    if (room === 0 && ms > 0) {
      return false;
    }
    const capped = Math.min(ms, room);
    // The executor runs at once, so `wake` is set before it is registered.
    let wake = (): void => undefined;
    const woken = new Promise<false>((resolve) => {
      wake = () => resolve(false);
    });
    this.wakers.add(wake);
    try {
      // A pause that is woken leaves its sleep to run out on its own: the port can't cancel one, and it does nothing then.
      const slept = await Promise.race([this.host.sleep(capped).then(() => true), woken]);
      return slept && capped === ms;
    } finally {
      // Dropped when the pause is over: a limit that is never set must not collect one waker per pause.
      this.wakers.delete(wake);
    }
  }
}

type BreakOutcome = 'taken' | 'again' | 'wait';

/** Moves the lock we judged stale aside, checks it is the one we judged, and deletes it. Puts anything else back. */
async function breakStale(
  deps: LockDeps,
  lockPath: string,
  archivePath: string,
  owner: LockOwner,
  judged: LockOwner | undefined,
): Promise<BreakOutcome> {
  const stagedPath = stagedLockPath(archivePath, owner.token);
  try {
    await deps.files.rename(lockPath, stagedPath);
  } catch (error) {
    if (isMissing(error)) {
      return 'again';
    }
    throw error;
  }
  const staged = await readLock(deps.files, stagedPath);
  if (staged === undefined) {
    return 'again';
  }
  // Same token (two unreadable locks count as the same), and still stale: a holder that touched it meanwhile is alive.
  const isJudgedOne = staged.owner?.token === judged?.token && isStale(staged.owner, staged.mtimeMs, deps.host, deps.tunables);
  if (!isJudgedOne) {
    await putBack(deps, stagedPath, lockPath);
    return 'wait';
  }
  await deps.files.unlink(stagedPath);
  return (await createLock(deps.files, lockPath, owner)) ? 'taken' : 'wait';
}

/**
 * Looks at a lock that blocks us and breaks it when stale, else says to wait. A lock of a live process on this host takes
 * a second look two heartbeats later; when the limit cuts that pause short, the look is not a second look and the answer is
 * to wait, so a lock whose holder had less than two beats to touch it is never broken.
 */
async function breakIfStale(deps: LockDeps, lockPath: string, archivePath: string, owner: LockOwner, limit: LockWaitLimit): Promise<BreakOutcome> {
  const seen = await readLock(deps.files, lockPath);
  if (seen === undefined) {
    return 'again';
  }
  if (!isStale(seen.owner, seen.mtimeMs, deps.host, deps.tunables)) {
    return 'wait';
  }
  if (heldOnThisHost(seen.owner, deps.host) && deps.host.isAlive(seen.owner.pid)) {
    // Stale by age only, though its holder runs on this machine: after a system sleep every process froze and the heartbeat
    // is late, by up to a whole interval after it wakes. Give it two beats, and break the lock only when its mtime didn't move.
    if (!(await limit.pause(2 * deps.tunables.heartbeatMs))) {
      return 'wait';
    }
    const secondLook = await readLock(deps.files, lockPath);
    if (secondLook === undefined) {
      return 'again';
    }
    if (secondLook.owner?.token !== seen.owner.token || secondLook.mtimeMs !== seen.mtimeMs) {
      return 'wait';
    }
  }
  return breakStale(deps, lockPath, archivePath, owner, seen.owner);
}

/** The lock of one archive, held by this process until `release`. */
export class ArchiveLock {
  private readonly lockPath: string;
  private readonly timer: HostTimer;
  private lost = false;
  private released = false;
  private beating = false;

  private constructor(
    private readonly deps: LockDeps,
    readonly archivePath: string,
    readonly owner: LockOwner,
  ) {
    this.lockPath = lockPathOf(archivePath);
    this.timer = deps.host.every(deps.tunables.heartbeatMs, () => this.beat());
  }

  /**
   * Creates the lock file, waiting up to `lockWaitMs` (a pause of `lockPollMs` plus the same again at random between
   * tries) and breaking a stale lock on the way. Throws `lockTimeout`, which can come up to `2 * heartbeatMs` (the second
   * look at a lock) plus one poll pause past `lockWaitMs`: the deadline is checked after a try, so a pause that started
   * just before it, and then one more try with its second look, still run. Starts the heartbeat.
   *
   * With a `limit` the wait also ends where the limit does, which can move while the wait runs: its pauses never go past
   * that end, and wake when it moves, so the wait looks again at once instead of sleeping out a pause it no longer has
   * time for.
   *
   * With `single` the lock is tried once, and a lock that blocks is looked at once, the second look at a stale lock of a live
   * process on this machine included: a stale lock is broken, a live one ends the call with `lockTimeout` at once, with no
   * pause to wait for it. The caller waits and tries again itself.
   */
  static async acquire(deps: LockDeps, archivePath: string, limit: LockWaitLimit = new LockWaitLimit(deps.host), single = false): Promise<ArchiveLock> {
    const { host, tunables } = deps;
    const lockPath = lockPathOf(archivePath);
    const owner: LockOwner = { pid: host.pid, host: host.host, token: host.token(), time: host.now() };
    const waitEnd = host.now() + tunables.lockWaitMs;
    for (;;) {
      if (await createLock(deps.files, lockPath, owner)) {
        return new ArchiveLock(deps, archivePath, owner);
      }
      const outcome = await breakIfStale(deps, lockPath, archivePath, owner, limit);
      if (outcome === 'taken') {
        return new ArchiveLock(deps, archivePath, owner);
      }
      if (host.now() >= Math.min(waitEnd, limit.end) || (single && outcome === 'wait')) {
        throw new ArchiveError('lockTimeout', archivePath, `Could not lock ${archivePath} within ${tunables.lockWaitMs} ms.`);
      }
      if (outcome === 'wait') {
        deps.onLockBusy?.(archivePath);
        await limit.pause(tunables.lockPollMs + Math.random() * tunables.lockPollMs);
      }
    }
  }

  /** False once the heartbeat found the lock gone or someone else's, and after `release`. */
  get held(): boolean {
    return !this.lost && !this.released;
  }

  /** Throws `conflict` unless the lock file still holds our token and the heartbeat hasn't lost it. */
  async assertHeld(): Promise<void> {
    if (!this.held || (await this.ownerOnDisk())?.token !== this.owner.token) {
      throw new ArchiveError('conflict', this.archivePath, `The lock on ${this.archivePath} is no longer ours.`);
    }
  }

  /**
   * Stops the heartbeat and removes the lock file if it is ours. A lock of someone else is put back as it was. Does not
   * throw for a lock that is already gone, nor for any other failure: a lock left behind goes stale on its own.
   */
  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    this.timer.dispose();
    try {
      await this.removeIfOurs();
    } catch (error) {
      if (!isMissing(error)) {
        this.deps.log.warn(`Could not release the lock ${this.lockPath}: ${String(error)}. It can be deleted once no VS Code window uses this history.`);
      }
    }
  }

  private async ownerOnDisk(): Promise<LockOwner | undefined> {
    return parseOwner(await this.deps.files.readSmall(this.lockPath, MAX_LOCK_BYTES));
  }

  private async removeIfOurs(): Promise<void> {
    const stagedPath = stagedLockPath(this.archivePath, this.owner.token);
    try {
      await this.deps.files.rename(this.lockPath, stagedPath);
    } catch (error) {
      if (isMissing(error)) {
        return;
      }
      throw error;
    }
    const staged = parseOwner(await this.deps.files.readSmall(stagedPath, MAX_LOCK_BYTES));
    if (staged?.token === this.owner.token) {
      await this.deps.files.unlink(stagedPath);
    } else {
      await putBack(this.deps, stagedPath, this.lockPath);
    }
  }

  private beat(): void {
    if (this.beating || !this.held) {
      return;
    }
    this.beating = true;
    this.heartbeat().then(
      () => {
        this.beating = false;
      },
      () => {
        this.beating = false;
      },
    );
  }

  /** Touches the lock when it is ours. A failed read or touch is skipped: the next beat tries again. */
  private async heartbeat(): Promise<void> {
    try {
      const bytes = await this.deps.files.readSmall(this.lockPath, MAX_LOCK_BYTES);
      if (parseOwner(bytes)?.token === this.owner.token) {
        await this.deps.files.touch(this.lockPath, this.deps.host.now());
        return;
      }
    } catch (error) {
      this.deps.log.debug(`Lock heartbeat for ${this.lockPath} failed: ${String(error)}`);
      return;
    }
    // The lock is gone or someone else's. A breaker moving our lock aside for a moment looks the same; that is fine:
    // the next write throws `conflict`, the update reruns, and a lock put back is judged again from its file.
    this.lost = true;
    this.timer.dispose();
  }
}
