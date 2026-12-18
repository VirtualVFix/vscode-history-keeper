// `Archives`, the one entry point of the archive layer. Reads are lock-free, cached by file stamp, and never write. An
// update is one lock hold (see `hold.ts`): lock, open by path, directory (recovered when torn), the caller's task, a check
// that the path still leads to the file we wrote, release. Everything the layer does on disk goes through the port.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Log, RecorderSource } from '../../contracts';
import { asDirectory, closeQuietly, DirectoryCache, Hold, isKind, noop, viaPort } from './hold';
import type { ArchiveDirectory, ArchiveWriter, HoldEnv } from './hold';
import { LeftoverCleaner } from './leftovers';
import { ArchiveLock, LockWaitLimit } from './lock';
import { ARCHIVE_TUNABLES, ArchiveError } from './ports';
import type { ArchiveFiles, ArchiveHandle, ArchiveHost, ArchiveTunables } from './ports';
import { readArchive, readEntryData } from './reader';
import type { RecoveryReport } from './recovery';
import { readCapsOf } from './writeSupport';

export type { ArchiveDirectory, ArchiveWriter } from './hold';
export type { ArchiveEntry } from './reader';
export type { NewEntry } from './format';
export type { RecoveryReport } from './recovery';
export type { AppendResult, OnExisting, RewritePlan } from './writer';
export { needsCompaction } from './writer';

/** What `Archives` is built from. Tests pass fakes for the port and the host. */
export interface ArchivesDeps {
  readonly files: ArchiveFiles;
  readonly host: ArchiveHost;
  readonly log: Log;
  readonly tunables?: Partial<ArchiveTunables>;
  /** Called once for each archive an `update` or `recover` rebuilt. */
  readonly onRecovered?: (report: RecoveryReport) => void;
  /** Called with the archive each time a lock another live process holds makes an update wait. The extension sets it only in test mode. */
  readonly onLockBusy?: (archivePath: string) => void;
  /** Where lock waits and archive rewrites are reported for the metrics page. */
  readonly metrics?: RecorderSource;
}

/**
 * What the async context holds for a hold's task. A timer or promise made inside the task keeps this object after the task
 * ended, so the object says whether the task is still running.
 */
interface HoldScope {
  active: boolean;
}

/**
 * A step of `update` that runs under the lock after the path check of the run it follows passed (never when the task or the
 * check failed), and once more for each rerun its own failure causes. It gets the task's value and the writer, and answers the final value.
 */
export type Landed<T> = (value: T, writer: ArchiveWriter) => Promise<T>;

/** One try at reading an entry: its bytes, or the `unreadable` error, and whether the directory came from the cache. */
type EntryRead = { data: Uint8Array; cached: boolean } | { data?: undefined; error: ArchiveError; cached: boolean };

/** The archives of the store: the lock-free reads and the one-hold-at-a-time updates. */
export class Archives {
  private readonly env: HoldEnv;
  private readonly cache = new DirectoryCache();
  private readonly leftovers: LeftoverCleaner;
  private readonly insideHold = new AsyncLocalStorage<HoldScope>();
  private queue: Promise<unknown> = Promise.resolve();
  /** How many jobs of `exclusive` were started and haven't ended: the running one and the ones queued behind it. */
  private unsettled = 0;

  constructor(private readonly deps: ArchivesDeps) {
    this.env = {
      files: deps.files,
      host: deps.host,
      log: deps.log,
      tunables: { ...ARCHIVE_TUNABLES, ...deps.tunables },
      cache: this.cache,
      lockLimit: new LockWaitLimit(deps.host),
      announce: (report) => this.announce(report),
      ...(deps.onLockBusy === undefined ? {} : { onLockBusy: deps.onLockBusy }),
      ...(deps.metrics === undefined ? {} : { metrics: deps.metrics }),
    };
    this.leftovers = new LeftoverCleaner(this.env);
  }

  /**
   * Lock-free read, cached by stamp. Never writes, never takes the lock. A broken directory gets one lock-free re-read
   * after `brokenRetryMs`, then throws `broken`. Undefined when the archive is missing.
   */
  read(archivePath: string): Promise<ArchiveDirectory | undefined> {
    return viaPort(archivePath, () => this.retryBroken(() => this.readOnce(archivePath)));
  }

  /** Lock-free read of one entry. Reads the directory once more when the entry doesn't match it: a rewrite got in. */
  readEntry(archivePath: string, name: string): Promise<Uint8Array> {
    return viaPort(archivePath, () => this.retryBroken(() => this.readEntryTwice(archivePath, name)));
  }

  /**
   * One lock hold: lock, open by path, stamp, directory (cache or disk, rebuilt when torn), task, path check, release.
   * The task runs again with a fresh writer on `conflict` or `moved`, up to `conflictRetries` times, so it decides only
   * from `w.directory`. An error the task throws comes out unchanged; errors of the files come out as `ArchiveError`.
   */
  update<T>(archivePath: string, task: (w: ArchiveWriter) => Promise<T>, landed?: Landed<T>): Promise<T> {
    return this.exclusive(archivePath, () => this.withReruns(archivePath, task, landed));
  }

  /**
   * Takes the lock of `archivePath` and hands it to the caller, who holds it across several steps and releases it. The
   * archive file is never opened or written: a root's size lock is the lock of an archive that doesn't exist. With `once`
   * the lock is tried one time (a lock that is stale is still broken); with `wait` the wait runs up to `lockWaitMs` and
   * ends with `limitLockWaits`. With `try` the lock is tried one time too, and a stale one is broken as in a wait (the
   * second look at a live local holder included), but a lock that stays blocks is not waited for: the caller does that
   * between its own tries. Throws `lockTimeout` while another window holds the lock.
   */
  async lockOnly(archivePath: string, wait: 'once' | 'wait' | 'try'): Promise<ArchiveLock> {
    const { files, host, tunables, log, onLockBusy, lockLimit } = this.env;
    // `try` shares the limit of the waits too: a shutdown cuts the second look at a stale lock short, as it does a wait.
    const limit = wait === 'once' ? new LockWaitLimit(host) : lockLimit;
    if (wait === 'once') {
      limit.limit(0);
    }
    const lock = await viaPort(archivePath, () =>
      ArchiveLock.acquire({ files, host, tunables, log, ...(onLockBusy === undefined ? {} : { onLockBusy }) }, archivePath, limit, wait === 'try'),
    );
    // Under the lock, like the cleanup of a real archive: a stale lock moved aside by a break that stopped half way goes.
    await this.leftovers.cleanIfDue(archivePath);
    return lock;
  }

  /**
   * Rebuilds a torn archive from its local headers under the lock, and may remove expired leftovers of the archive. A whole
   * archive is never written. Undefined when it was fine or missing.
   */
  recover(archivePath: string): Promise<RecoveryReport | undefined> {
    return this.exclusive(archivePath, async () => {
      if ((await viaPort(archivePath, () => this.deps.files.stamp(archivePath))) === undefined) {
        return undefined;
      }
      let report: RecoveryReport | undefined;
      await this.withReruns(archivePath, async (hold) => {
        // A hold that recovered and then had to rerun leaves the report to the next one.
        report = hold.recovery ?? report;
      });
      return report;
    });
  }

  /**
   * From now on, every lock wait of this instance, the ones running and the ones still to start, ends at most `ms` after
   * this call: a wait that can't get the lock by then throws `lockTimeout`. A pause inside a wait wakes at once to look
   * again, and a second look at a live holder's lock that is cut short never breaks that lock. A later call with a later
   * end doesn't lengthen it. It is one instance's limit rather than a second `Archives` with a short wait, so waits that
   * already run when the store shuts down are cut short too, not only the ones that start afterwards. The queue behind a
   * running hold counts as a wait: an update still queued at the end throws `lockTimeout`, the running hold is left alone.
   */
  limitLockWaits(ms: number): void {
    this.env.lockLimit.limit(ms);
  }

  // Reads.

  private async retryBroken<T>(attempt: () => Promise<T>): Promise<T> {
    try {
      return await attempt();
    } catch (error) {
      if (!isKind(error, 'broken')) {
        throw error;
      }
      // Another process may be in the middle of an append: look once more before calling the archive broken.
      await this.env.host.sleep(this.env.tunables.brokenRetryMs);
      return attempt();
    }
  }

  private async readOnce(archivePath: string): Promise<ArchiveDirectory | undefined> {
    // A cache hit by the path's stamp saves opening the file at all.
    const stamp = await this.env.files.stamp(archivePath);
    const cached = stamp === undefined ? undefined : this.cache.get(archivePath, stamp);
    if (cached !== undefined) {
      return cached;
    }
    const handle = stamp === undefined ? undefined : await this.env.files.openRead(archivePath);
    if (handle === undefined) {
      this.cache.forget(archivePath);
      return undefined;
    }
    try {
      return (await this.readDirectory(handle, archivePath, true)).directory;
    } finally {
      await closeQuietly(handle);
    }
  }

  /** The directory of the file `handle` is open on, from the cache when allowed and the stamp matches. */
  private async readDirectory(handle: ArchiveHandle, archivePath: string, useCache: boolean): Promise<{ directory: ArchiveDirectory; cached: boolean }> {
    const stamp = await handle.stamp();
    const cached = useCache ? this.cache.get(archivePath, stamp) : undefined;
    if (cached !== undefined) {
      return { directory: cached, cached: true };
    }
    const directory = asDirectory(await readArchive(handle, readCapsOf(this.env.tunables)), stamp, this.env.tunables);
    this.cache.set(archivePath, directory);
    return { directory, cached: false };
  }

  private async readEntryTwice(archivePath: string, name: string): Promise<Uint8Array> {
    const first = await this.readEntryOnce(archivePath, name, true);
    if (first.data !== undefined) {
      return first.data;
    }
    if (!first.cached) {
      throw first.error;
    }
    // The cached directory may describe a file that was rewritten under the same stamp.
    const second = await this.readEntryOnce(archivePath, name, false);
    if (second.data !== undefined) {
      return second.data;
    }
    throw second.error;
  }

  private async readEntryOnce(archivePath: string, name: string, useCache: boolean): Promise<EntryRead> {
    const handle = await this.env.files.openRead(archivePath);
    if (handle === undefined) {
      return { error: new ArchiveError('unreadable', archivePath, `${archivePath} does not exist`), cached: false };
    }
    try {
      const { directory, cached } = await this.readDirectory(handle, archivePath, useCache);
      const entry = directory.entries.find((e) => e.name === name);
      if (entry === undefined) {
        return { error: new ArchiveError('unreadable', archivePath, `${name} is not in ${archivePath}`), cached };
      }
      try {
        return { data: await readEntryData(handle, directory, entry, readCapsOf(this.env.tunables)), cached };
      } catch (error) {
        if (isKind(error, 'unreadable')) {
          return { error, cached };
        }
        throw error;
      }
    } finally {
      await closeQuietly(handle);
    }
  }

  // Updates.

  /**
   * Runs `job` as the only hold of this instance, after the ones queued before it. Throws `nested` from inside a task. A
   * job that has to wait in the queue past the end of the lock wait limit throws `lockTimeout` without running: the queue
   * is a lock wait too, and a hold that started before the limit may run as long as it needs.
   */
  private async exclusive<T>(archivePath: string, job: () => Promise<T>): Promise<T> {
    if (this.insideHold.getStore()?.active === true) {
      throw new ArchiveError('nested', archivePath, `An update of ${archivePath} was started inside the task of another update`);
    }
    const scope: HoldScope = { active: true };
    const previous = this.queue;
    // Only a job that finds the queue busy waits in it, so a free instance still takes its job after the limit has run out.
    const mustWait = this.unsettled > 0;
    this.unsettled += 1;
    const run = (async (): Promise<T> => {
      try {
        await this.turn(previous, mustWait, archivePath);
        return await this.insideHold.run(scope, async () => {
          try {
            return await job();
          } finally {
            scope.active = false;
          }
        });
      } finally {
        this.unsettled -= 1;
      }
    })();
    // The jobs behind this one wait for the one before it as well: this one may have timed out while that one still runs.
    this.queue = Promise.all([previous, run.then(noop, noop)]).then(noop);
    return run;
  }

  /** Waits for the jobs before this one; a job that waits past the end of the lock wait limit throws `lockTimeout`. */
  private async turn(previous: Promise<unknown>, mustWait: boolean, archivePath: string): Promise<void> {
    if (!mustWait) {
      await previous;
      return;
    }
    const { lockLimit } = this.env;
    const watch = lockLimit.untilEnd();
    try {
      await Promise.race([previous, watch.ended]);
    } finally {
      watch.cancel();
    }
    if (lockLimit.expired) {
      throw new ArchiveError('lockTimeout', archivePath, `Could not start the update of ${archivePath}: it waited in the queue behind another update past the end of the lock wait limit.`);
    }
  }

  private async withReruns<T>(archivePath: string, task: (hold: Hold) => Promise<T>, landed?: Landed<T>): Promise<T> {
    for (let rerun = 0; ; rerun++) {
      try {
        return await this.holdOnce(archivePath, task, landed);
      } catch (error) {
        if (rerun >= this.env.tunables.conflictRetries || !isKind(error, 'conflict', 'moved')) {
          throw error;
        }
        this.env.log.debug(`Running the update of ${archivePath} again after: ${String(error)}`);
      }
    }
  }

  private async holdOnce<T>(archivePath: string, task: (hold: Hold) => Promise<T>, landed?: Landed<T>): Promise<T> {
    const hold = await Hold.begin(this.env, archivePath);
    try {
      await this.leftovers.cleanIfDue(archivePath);
      await hold.open();
      let value: T;
      try {
        value = await task(hold);
      } catch (error) {
        await hold.discardEmptyFile();
        throw error;
      }
      await hold.finish();
      if (landed === undefined) {
        return value;
      }
      // The path was checked: the write is in the file every reader opens. Only now may a caller act on it. What the step
      // writes itself is checked again; a step that wrote nothing leaves the directory object as it was, and checking then
      // would only fail for a file the task never wrote (an archive that was missing and is still missing).
      const before = hold.directory;
      const final = await landed(value, hold);
      if (hold.directory !== before) {
        await hold.finish();
      }
      return final;
    } finally {
      await hold.end();
    }
  }

  private announce(report: RecoveryReport): void {
    const lost = report.dropped.length === 0 ? '' : `, lost ${report.dropped.join(', ')}`;
    this.env.log.warn(`Rebuilt the damaged archive ${report.archivePath}: kept ${report.kept} entries${lost}. The damaged file is kept as ${report.damagedCopy}.`);
    try {
      this.deps.onRecovered?.(report);
    } catch (error) {
      this.env.log.debug(`onRecovered failed for ${report.archivePath}: ${String(error)}`);
    }
  }
}
