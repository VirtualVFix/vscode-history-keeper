// `Archives.limitLockWaits`: a lock wait that the store's shutdown can cut short (HK-16). On the in-memory port, with a
// host whose pauses end only when the test moves the shared clock, so a test can act while a wait is paused.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import type { ArchiveHost, ArchiveTunables, HostTimer } from '../../../src/core/archive/ports';
import { RecordingLog, SMALL_TUNABLES, archiveError, deferred, textOf, turns, utf8 } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';

const ARCHIVE = '/store/history-2026-12.zip';
const OTHER_ARCHIVE = '/store/history-2026-11.zip';
const LOCK = lockPathOf(ARCHIVE);
const OTHER_TOKEN = 'ffffffffffffffff';
/** lockWaitMs 5000 (the default), lockPollMs 10, heartbeatMs 100, staleMs 500. */
const T: ArchiveTunables = { ...SMALL_TUNABLES, lockWaitMs: 5000 };
/** How far the test moves the clock at a time. */
const STEP = 5;
/** What a wait may run past its end: one poll pause (lockPollMs plus up to as much again), and the step it is seen in. */
const SLACK = 2 * T.lockPollMs + STEP;
/** Turns without a port call after which the code under test counts as paused, and the most turns spent on one step. */
const QUIET_TURNS = 5;
const MAX_TURNS_PER_STEP = 2000;

/**
 * A fake process whose `sleep` ends only when the shared clock passes its end, as a real timer would. The archive tests'
 * `FakeHost` moves the clock itself and so never lets a test in while a pause runs.
 */
class SteppedHost implements ArchiveHost {
  private readonly tokens: FakeHost;

  constructor(
    private readonly clock: FakeClock,
    readonly pid: number,
    readonly host: string,
    alive: readonly number[],
  ) {
    this.tokens = new FakeHost(clock, pid, host, new Set(alive), 'a');
  }

  isAlive(pid: number): boolean {
    return this.tokens.isAlive(pid);
  }

  now(): number {
    return this.clock.time;
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return new Promise<void>((resolve) => setImmediate(resolve));
    }
    return new Promise<void>((resolve) => {
      const timer = this.clock.every(ms, () => {
        timer.dispose();
        resolve();
      });
    });
  }

  every(ms: number, tick: () => void): HostTimer {
    return this.clock.every(ms, tick);
  }

  token(): string {
    return this.tokens.token();
  }
}

interface World {
  readonly clock: FakeClock;
  readonly files: MemoryArchiveFiles;
  readonly archives: Archives;
  /** Every port call, as `<op> <path>`, the test's own included. */
  readonly ops: string[];
}

/** An `Archives` of process 4242 on host-a, which sees the PIDs in `alive` running. */
function world(alive: readonly number[] = []): World {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  const ops: string[] = [];
  // Every port call yields to the event loop, as a real disk does: a wait that stopped pausing can't starve the test.
  files.before = async (op, path) => {
    ops.push(`${op} ${path}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const archives = new Archives({ files, host: new SteppedHost(clock, 4242, 'host-a', alive), log: new RecordingLog(), tunables: T });
  return { clock, files, archives, ops };
}

/** The token in the lock file, or undefined when it is missing or has none. */
function tokenOnDisk(w: World): string | undefined {
  const bytes = w.files.get(LOCK);
  if (bytes === undefined) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(textOf(bytes));
  return typeof parsed === 'object' && parsed !== null && 'token' in parsed ? String(parsed.token) : undefined;
}

/** How many times the lock file was read. */
function lockReads(w: World): number {
  return w.ops.filter((op) => op === `readSmall ${LOCK}`).length;
}

/** How many times something tried to create the lock file. */
function lockTries(w: World): number {
  return w.ops.filter((op) => op === `createExclusive ${LOCK}`).length;
}

/** Puts the lock of process 61 on host-c and keeps it fresh with a heartbeat on the shared clock, until disposed. */
function holdByLiveProcess(w: World): HostTimer {
  w.files.put(LOCK, utf8(JSON.stringify({ pid: 61, host: 'host-c', token: OTHER_TOKEN, time: w.clock.time })));
  return w.clock.every(T.heartbeatMs, () => {
    if (tokenOnDisk(w) === OTHER_TOKEN) {
      w.files.setMtime(LOCK, w.clock.time);
    }
  });
}

/** An update and the clock time it settled at. */
interface Waiter {
  readonly promise: Promise<string>;
  readonly settledAt: () => number | undefined;
}

/**
 * Starts an update of `archivePath` that appends `a.ts` and returns `'written'`. `before`, when given, runs first inside
 * the task: a test can keep the hold open there.
 */
function startUpdate(w: World, archivePath = ARCHIVE, before?: () => Promise<void>): Waiter {
  let at: number | undefined;
  const promise = w.archives.update(archivePath, async (writer) => {
    await before?.();
    await writer.append([{ name: 'a.ts', data: utf8('alpha'), mtimeMs: w.clock.time }], 'fail');
    return 'written';
  });
  const settle = (): void => {
    at = w.clock.time;
  };
  promise.then(settle, settle);
  return { promise, settledAt: () => at };
}

/** Yields until no port call came for `QUIET_TURNS` turns: the code under test finished or waits on a pause. */
async function settle(w: World): Promise<void> {
  let seen = -1;
  let quiet = 0;
  for (let i = 0; i < MAX_TURNS_PER_STEP && quiet < QUIET_TURNS; i++) {
    await turns(1);
    if (w.ops.length === seen) {
      quiet += 1;
    } else {
      seen = w.ops.length;
      quiet = 0;
    }
  }
}

/** Lets the code under test run, then moves the clock in steps of `STEP` up to `to`, stopping early once `stop` holds. */
async function runClock(w: World, to: number, stop: () => boolean = () => false): Promise<void> {
  await settle(w);
  while (w.clock.time < to && !stop()) {
    w.clock.advance(Math.min(STEP, to - w.clock.time));
    await settle(w);
  }
}

/** Runs the clock until `waiter` settled, so nothing is left waiting after a test; never past twice `lockWaitMs`. */
async function finish(w: World, waiter: Waiter | undefined): Promise<void> {
  if (waiter !== undefined) {
    await runClock(w, w.clock.time + 2 * T.lockWaitMs, () => waiter.settledAt() !== undefined);
  }
}

/** The clock time `waiter` settled at, or a failed assertion naming how long after `since` it still waited. */
function endOf(w: World, waiter: Waiter, since: number, what: string): number {
  const endedAt = waiter.settledAt();
  assert.ok(endedAt !== undefined, `the update still waits ${w.clock.time - since} ms after ${what}`);
  return endedAt;
}

describe('Archives.limitLockWaits: a wait that is running', () => {
  it('ends with lockTimeout at most ms (plus one poll pause) after limitLockWaits(ms) is called mid-wait', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 300);
      assert.equal(waiter.settledAt(), undefined, 'the update waits for the lock before the call');
      const calledAt = w.clock.time;
      w.archives.limitLockWaits(200);
      await runClock(w, calledAt + 1000, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, calledAt, 'limitLockWaits(200)') - calledAt;
      assert.ok(waited <= 200 + SLACK, `ended ${waited} ms after limitLockWaits(200)`);
      await assert.rejects(waiter.promise, archiveError('lockTimeout'));
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });

  it('keeps looking for the lock until the limit ends, not giving up at the call', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 300);
      const calledAt = w.clock.time;
      w.archives.limitLockWaits(200);
      await runClock(w, calledAt + 1000, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, calledAt, 'limitLockWaits(200)') - calledAt;
      assert.ok(waited >= 200, `gave up ${waited} ms after limitLockWaits(200), before the limit ended`);
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });

  it('still pauses between tries after the call: at most one try per lockPollMs', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 300);
      const calledAt = w.clock.time;
      const triesBefore = lockTries(w);
      w.archives.limitLockWaits(200);
      await runClock(w, calledAt + 1000, () => waiter?.settledAt() !== undefined);
      endOf(w, waiter, calledAt, 'limitLockWaits(200)');
      const tries = lockTries(w) - triesBefore;
      assert.ok(tries <= (200 + SLACK) / T.lockPollMs + 2, `${tries} tries between the call and the end of the wait`);
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });

  it('ends a running wait at its next look after limitLockWaits(0)', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 300);
      const calledAt = w.clock.time;
      w.archives.limitLockWaits(0);
      await runClock(w, calledAt + 1000, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, calledAt, 'limitLockWaits(0)') - calledAt;
      assert.ok(waited <= SLACK, `ended ${waited} ms after limitLockWaits(0)`);
      await assert.rejects(waiter.promise, archiveError('lockTimeout'));
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });

  it('takes the lock when its holder lets go before the limit ends', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 300);
      w.archives.limitLockWaits(300);
      await runClock(w, w.clock.time + 100);
      holder.dispose();
      await w.files.unlink(LOCK);
      const releasedAt = w.clock.time;
      await runClock(w, releasedAt + 1000, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, releasedAt, 'the holder let go') - releasedAt;
      assert.equal(await waiter.promise, 'written');
      assert.ok(waited <= SLACK, `took the lock ${waited} ms after the holder let go`);
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });
});

describe('Archives.limitLockWaits: waits that start later', () => {
  it('ends a wait started after limitLockWaits(ms) at most ms after the call', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      const calledAt = w.clock.time;
      w.archives.limitLockWaits(300);
      await runClock(w, calledAt + 200);
      waiter = startUpdate(w);
      await runClock(w, calledAt + 2000, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, calledAt, 'limitLockWaits(300)') - calledAt;
      assert.ok(waited <= 300 + SLACK, `ended ${waited} ms after limitLockWaits(300), started 200 ms after it`);
      await assert.rejects(waiter.promise, archiveError('lockTimeout'));
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });

  it('takes a free lock at once after limitLockWaits, even once the limit has run out', async () => {
    const w = world();
    w.archives.limitLockWaits(100);
    await runClock(w, w.clock.time + 500);
    const startedAt = w.clock.time;
    const waiter = startUpdate(w);
    await runClock(w, startedAt + 1000, () => waiter.settledAt() !== undefined);
    assert.equal(waiter.settledAt(), startedAt, 'no pause before the lock was taken');
    assert.equal(await waiter.promise, 'written');
    assert.deepEqual((await w.archives.read(ARCHIVE))?.entries.map((entry) => entry.name), ['a.ts']);
  });
});

describe('Archives.limitLockWaits: a second call', () => {
  it('does not lengthen the limit when a later call ends later', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 100);
      const firstCallAt = w.clock.time;
      w.archives.limitLockWaits(200);
      await runClock(w, firstCallAt + 50);
      w.archives.limitLockWaits(1000);
      await runClock(w, firstCallAt + 1500, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, firstCallAt, 'limitLockWaits(200)') - firstCallAt;
      assert.ok(waited <= 200 + SLACK, `ended ${waited} ms after limitLockWaits(200), a later call allowed 1050 ms`);
      await assert.rejects(waiter.promise, archiveError('lockTimeout'));
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });

  it('shortens the limit when a later call ends earlier', async () => {
    const w = world();
    const holder = holdByLiveProcess(w);
    let waiter: Waiter | undefined;
    try {
      waiter = startUpdate(w);
      await runClock(w, w.clock.time + 100);
      w.archives.limitLockWaits(1000);
      await runClock(w, w.clock.time + 100);
      const secondCallAt = w.clock.time;
      w.archives.limitLockWaits(100);
      await runClock(w, secondCallAt + 1500, () => waiter?.settledAt() !== undefined);
      const waited = endOf(w, waiter, secondCallAt, 'limitLockWaits(100)') - secondCallAt;
      assert.ok(waited <= 100 + SLACK, `ended ${waited} ms after limitLockWaits(100)`);
      await assert.rejects(waiter.promise, archiveError('lockTimeout'));
    } finally {
      holder.dispose();
      await finish(w, waiter);
    }
  });
});

describe('Archives.limitLockWaits: an update queued behind a running hold of the same instance', () => {
  /** A hold of `ARCHIVE` whose task waits for `gate`, and an update of another archive queued behind it. */
  async function queuedBehindHold(w: World, gate: Promise<void>, queuedTask?: () => Promise<void>): Promise<{ running: Waiter; queued: Waiter }> {
    const running = startUpdate(w, ARCHIVE, () => gate);
    await runClock(w, w.clock.time + 50);
    assert.ok(tokenOnDisk(w) !== undefined, 'the running hold has the lock');
    const queued = startUpdate(w, OTHER_ARCHIVE, queuedTask);
    await runClock(w, w.clock.time + 100);
    assert.equal(queued.settledAt(), undefined, 'the update waits in the queue');
    return { running, queued };
  }

  it('ends the queued update with lockTimeout at most ms (plus one step) after limitLockWaits(ms)', async () => {
    const w = world();
    const gate = deferred();
    const { running, queued } = await queuedBehindHold(w, gate.promise);
    try {
      const calledAt = w.clock.time;
      w.archives.limitLockWaits(200);
      await runClock(w, calledAt + 1000, () => queued.settledAt() !== undefined);
      const waited = endOf(w, queued, calledAt, 'limitLockWaits(200)') - calledAt;
      assert.ok(waited <= 200 + STEP, `ended ${waited} ms after limitLockWaits(200)`);
      await assert.rejects(queued.promise, archiveError('lockTimeout'));
    } finally {
      gate.resolve();
      await finish(w, running);
      await finish(w, queued);
    }
  });

  it('never runs the task of the queued update that the limit ended', async () => {
    const w = world();
    const gate = deferred();
    let runs = 0;
    const { running, queued } = await queuedBehindHold(w, gate.promise, async () => {
      runs += 1;
    });
    try {
      const calledAt = w.clock.time;
      w.archives.limitLockWaits(200);
      await runClock(w, calledAt + 1000, () => queued.settledAt() !== undefined);
    } finally {
      gate.resolve();
      await finish(w, running);
      await finish(w, queued);
    }
    assert.equal(runs, 0, 'the queued task ran after the running hold ended');
    assert.equal(w.files.has(OTHER_ARCHIVE), false, 'nothing was written to the queued archive');
  });

  it('runs the queued update when the running hold ends before the limit does', async () => {
    const w = world();
    const gate = deferred();
    const { running, queued } = await queuedBehindHold(w, gate.promise);
    try {
      w.archives.limitLockWaits(300);
      await runClock(w, w.clock.time + 100);
      gate.resolve();
      const releasedAt = w.clock.time;
      await runClock(w, releasedAt + 1000, () => queued.settledAt() !== undefined);
      endOf(w, queued, releasedAt, 'the running hold ended');
      assert.equal(await queued.promise, 'written');
      assert.deepEqual((await w.archives.read(OTHER_ARCHIVE))?.entries.map((entry) => entry.name), ['a.ts']);
    } finally {
      gate.resolve();
      await finish(w, running);
      await finish(w, queued);
    }
  });

  it('lets the running hold finish normally when it is released after the limit ended', async () => {
    const w = world();
    const gate = deferred();
    const { running, queued } = await queuedBehindHold(w, gate.promise);
    try {
      w.archives.limitLockWaits(200);
      await runClock(w, w.clock.time + 1000, () => queued.settledAt() !== undefined);
      assert.equal(running.settledAt(), undefined, 'the running hold is not cut short');
      gate.resolve();
      await finish(w, running);
      assert.equal(await running.promise, 'written');
      assert.deepEqual((await w.archives.read(ARCHIVE))?.entries.map((entry) => entry.name), ['a.ts']);
      assert.equal(w.files.has(LOCK), false, 'the lock is released');
    } finally {
      gate.resolve();
      await finish(w, running);
      await finish(w, queued);
    }
  });
});

describe('Archives.limitLockWaits: the second look at a lock of this host', () => {
  it('never breaks the lock of a live process on this host when the limit cuts the second look short', async () => {
    const w = world([999]);
    // Process 999 runs on this host but is frozen (a system sleep): its lock is stale by age and no heartbeat moves its
    // mtime, so only the two beats of a full second look would allow breaking it.
    w.files.put(LOCK, utf8(JSON.stringify({ pid: 999, host: 'host-a', token: OTHER_TOKEN, time: w.clock.time })), w.clock.time - T.staleMs - 1);
    const waiter = startUpdate(w);
    try {
      await runClock(w, w.clock.time + 50);
      assert.equal(lockReads(w), 1, 'the waiter looked once and is in its second-look pause');
      w.archives.limitLockWaits(30);
      await runClock(w, w.clock.time + 4 * T.heartbeatMs, () => waiter.settledAt() !== undefined);
      assert.equal(tokenOnDisk(w), OTHER_TOKEN, "the frozen holder's lock is still there");
      assert.ok(!w.ops.includes(`rename ${LOCK}`), 'the waiter never moved the lock aside');
      await assert.rejects(waiter.promise, archiveError('lockTimeout'));
    } finally {
      await finish(w, waiter);
    }
  });
});
