// The lock between windows (`lock.ts`) on the in-memory port: fake processes on one fake clock, each with its own PID,
// host name and tokens. Sleeping advances the shared clock, which fires every holder's heartbeat.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import { ArchiveLock, isStale } from '../../../src/core/archive/lock';
import type { LockDeps, LockOwner } from '../../../src/core/archive/lock';
import { lockPathOf, stagedLockPath } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveFiles, ArchiveTunables } from '../../../src/core/archive/ports';
import { HookedFiles, RecordingLog, SMALL_TUNABLES, archiveError, deferred, textOf, track, turns, until, utf8 } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';

const ARCHIVE = '/store/history-2026-12.zip';
const LOCK = lockPathOf(ARCHIVE);
/** lockWaitMs 1000, lockPollMs 10, heartbeatMs 100, staleMs 500. */
const T = SMALL_TUNABLES;
/** A wait shorter than staleMs, for a waiter that must time out before any lock could turn stale. */
const SHORT_WAIT: ArchiveTunables = { ...T, lockWaitMs: 300 };
const OTHER_TOKEN = 'ffffffffffffffff';

interface World {
  readonly clock: FakeClock;
  readonly files: MemoryArchiveFiles;
  readonly log: RecordingLog;
}

function world(): World {
  const clock = new FakeClock();
  return { clock, files: new MemoryArchiveFiles(clock), log: new RecordingLog() };
}

function deps(w: World, host: FakeHost, tunables: ArchiveTunables = T, files: ArchiveFiles = w.files): LockDeps {
  return { files, host, tunables, log: w.log };
}

/** Process A: PID 4242 on host-a. */
function hostA(w: World, alive: readonly number[] = []): FakeHost {
  return new FakeHost(w.clock, 4242, 'host-a', new Set(alive), 'a');
}

/** Process B: PID 5353 on host-b. */
function hostB(w: World): FakeHost {
  return new FakeHost(w.clock, 5353, 'host-b', new Set(), 'b');
}

function owner(pid: number, host: string, token = OTHER_TOKEN, time = 0): LockOwner {
  return { pid, host, token, time };
}

/** Writes a lock file as another process would have, with this mtime. */
function putLock(w: World, lockOwner: LockOwner, mtimeMs = w.clock.time): void {
  w.files.put(LOCK, utf8(JSON.stringify(lockOwner)), mtimeMs);
}

/** The parsed lock file, or undefined when it is missing. */
function lockOnDisk(w: World): unknown {
  const bytes = w.files.get(LOCK);
  return bytes === undefined ? undefined : JSON.parse(textOf(bytes));
}

/** The token in the lock file, or undefined when it is missing or has none. */
function tokenOnDisk(w: World): string | undefined {
  const parsed = lockOnDisk(w);
  if (typeof parsed === 'object' && parsed !== null && 'token' in parsed) {
    return String(parsed.token);
  }
  return undefined;
}

async function lockStampOf(w: World): Promise<{ ino: bigint; mtimeMs: number }> {
  const stamp = await w.files.stamp(LOCK);
  assert.ok(stamp !== undefined, 'the lock file exists');
  return { ino: stamp.ino, mtimeMs: stamp.mtimeMs };
}

/** Counts calls of `op` on the lock file from now on. */
function countLockOps(w: World, op: 'createExclusive' | 'touch'): () => number {
  let count = 0;
  w.files.before = (seen, path) => {
    if (seen === op && path === LOCK) {
      count += 1;
    }
  };
  return () => count;
}

describe('ArchiveLock: acquire', () => {
  it('creates the lock file with JSON naming the pid, host, token and time', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const expected = { pid: 4242, host: 'host-a', token: lock.owner.token, time: w.clock.time };
    assert.deepEqual(lockOnDisk(w), expected);
    assert.deepEqual({ ...lock.owner }, expected);
    assert.match(lock.owner.token, /^[0-9a-f]{16}$/);
    assert.equal(lock.archivePath, ARCHIVE);
    assert.equal(lock.held, true);
    await lock.release();
  });

  it('makes a second process wait while the lock is held and gives it the lock after the release', async () => {
    const w = world();
    const first = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const tries = countLockOps(w, 'createExclusive');
    const second = track(ArchiveLock.acquire(deps(w, hostB(w)), ARCHIVE));
    await until(() => tries() >= 3, 'three tries of the second process');
    assert.equal(second.done(), false, 'the second process is still waiting');
    assert.equal(tokenOnDisk(w), first.owner.token);
    await first.release();
    const lock = await second.promise;
    assert.notEqual(lock.owner.token, first.owner.token);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('gives up with lockTimeout after lockWaitMs while another process holds the lock', async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const start = w.clock.time;
    await assert.rejects(ArchiveLock.acquire(deps(w, hostB(w), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
    const waited = w.clock.time - start;
    assert.ok(waited >= SHORT_WAIT.lockWaitMs, `waited ${waited} ms`);
    assert.ok(waited <= SHORT_WAIT.lockWaitMs + 2 * SHORT_WAIT.lockPollMs, `waited ${waited} ms`);
    assert.equal(tokenOnDisk(w), holder.owner.token);
    assert.equal(holder.held, true);
    await holder.release();
  });

  it('tells onLockBusy the archive each time it pauses on the lock another process holds', async () => {
    const w = world();
    const first = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const busy: string[] = [];
    const second = track(ArchiveLock.acquire({ ...deps(w, hostB(w)), onLockBusy: (archivePath) => busy.push(archivePath) }, ARCHIVE));
    await until(() => busy.length >= 2, 'two lock waits of the second process');
    assert.equal(second.done(), false, 'the second process is still waiting');
    assert.ok(busy.every((archivePath) => archivePath === ARCHIVE), `waits on ${JSON.stringify(busy)}`);
    await first.release();
    const lock = await second.promise;
    await lock.release();
  });

  it('never calls onLockBusy when the lock is free', async () => {
    const w = world();
    const busy: string[] = [];
    const lock = await ArchiveLock.acquire({ ...deps(w, hostA(w)), onLockBusy: (archivePath) => busy.push(archivePath) }, ARCHIVE);
    assert.deepEqual(busy, []);
    await lock.release();
  });

  it('leaves no timer behind when it times out', async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.equal(w.clock.liveTimers, 1, "the holder's heartbeat");
    await assert.rejects(ArchiveLock.acquire(deps(w, hostB(w), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
    assert.equal(w.clock.liveTimers, 1);
    await holder.release();
  });
});

/** An archive layer of `host` on the world's files, as `lockOnly` is called on it. */
function archivesOf(w: World, host: FakeHost, tunables: ArchiveTunables = T): Archives {
  return new Archives({ files: w.files, host, log: w.log, tunables });
}

describe("Archives.lockOnly: 'try', a single try (ArchiveLock.acquire with single)", () => {
  it('throws lockTimeout after exactly one try while a live holder has the lock, with no pause', async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const tries = countLockOps(w, 'createExclusive');
    const start = w.clock.time;
    await assert.rejects(archivesOf(w, hostB(w)).lockOnly(ARCHIVE, 'try'), archiveError('lockTimeout'));
    assert.deepEqual({ tries: tries(), waited: w.clock.time - start, token: tokenOnDisk(w) }, { tries: 1, waited: 0, token: holder.owner.token });
    await holder.release();
  });

  it('breaks and takes a lock whose mtime is older than staleMs', async () => {
    const w = world();
    putLock(w, owner(77, 'host-c'), w.clock.time - T.staleMs - 1);
    const lock = await archivesOf(w, hostA(w)).lockOnly(ARCHIVE, 'try');
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('breaks and takes a fresh lock that names this host and a PID that is not running', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'));
    const lock = await archivesOf(w, hostA(w)).lockOnly(ARCHIVE, 'try');
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('breaks an old lock of this host and a running PID after a second look 2 * heartbeatMs later finds its mtime unchanged', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    const start = w.clock.time;
    const lock = await archivesOf(w, hostA(w, [999])).lockOnly(ARCHIVE, 'try');
    const waited = w.clock.time - start;
    assert.ok(waited >= 2 * T.heartbeatMs, `taken after ${waited} ms, before a second look two heartbeats later`);
    assert.ok(waited <= 2 * T.heartbeatMs + 2 * T.lockPollMs, `taken after ${waited} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('throws lockTimeout without breaking an old lock of this host and a running PID whose mtime moves before the second look', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    // The holder wakes from a system sleep: its heartbeat fires late, half a heartbeat from now, and then keeps going.
    const holderHeartbeat = w.clock.every(T.heartbeatMs / 2, () => w.files.setMtime(LOCK, w.clock.time));
    try {
      const start = w.clock.time;
      await assert.rejects(archivesOf(w, hostA(w, [999])).lockOnly(ARCHIVE, 'try'), archiveError('lockTimeout'));
      const waited = w.clock.time - start;
      assert.ok(waited >= 2 * T.heartbeatMs, `gave up after ${waited} ms, before a second look two heartbeats later`);
      assert.ok(waited <= 2 * T.heartbeatMs + 2 * T.lockPollMs, `gave up after ${waited} ms: it waited past the second look`);
      assert.equal(tokenOnDisk(w), OTHER_TOKEN);
    } finally {
      holderHeartbeat.dispose();
    }
  });

  it("ends the second look early when limitLockWaits runs (shutdown): lockTimeout, and the holder's lock stays (R3b-N1)", async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    const archives = archivesOf(w, hostA(w, [999]));
    // Half a heartbeat into the second look's pause of two heartbeats, the window starts shutting down.
    let shutDown = false;
    const shutdown = w.clock.every(T.heartbeatMs / 2, () => {
      if (!shutDown) {
        shutDown = true;
        archives.limitLockWaits(0);
      }
    });
    try {
      await assert.rejects(archives.lockOnly(ARCHIVE, 'try'), archiveError('lockTimeout'));
      assert.ok(shutDown, 'setup: the shutdown never came during the second look');
      assert.equal(tokenOnDisk(w), OTHER_TOKEN, "the holder's lock was broken");
    } finally {
      shutdown.dispose();
    }
  });
});

describe("Archives.lockOnly: 'once' and 'wait'", () => {
  it("'once' throws lockTimeout at once while a live holder has the lock: one try, no pause", async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const tries = countLockOps(w, 'createExclusive');
    const start = w.clock.time;
    await assert.rejects(archivesOf(w, hostB(w)).lockOnly(ARCHIVE, 'once'), archiveError('lockTimeout'));
    assert.deepEqual({ tries: tries(), waited: w.clock.time - start, token: tokenOnDisk(w) }, { tries: 1, waited: 0, token: holder.owner.token });
    await holder.release();
  });

  it("'wait' waits while a live holder has the lock and takes it once it is freed, within lockWaitMs", async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const tries = countLockOps(w, 'createExclusive');
    const start = w.clock.time;
    const waiting = track(archivesOf(w, hostB(w)).lockOnly(ARCHIVE, 'wait'));
    await until(() => tries() >= 3, "three tries of the 'wait' caller");
    assert.equal(waiting.done(), false, "the 'wait' caller is still waiting");
    await holder.release();
    const lock = await waiting.promise;
    assert.ok(w.clock.time - start < T.lockWaitMs, `taken after ${w.clock.time - start} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it("'wait' gives up with lockTimeout after lockWaitMs while the holder keeps the lock", async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const start = w.clock.time;
    await assert.rejects(archivesOf(w, hostB(w), SHORT_WAIT).lockOnly(ARCHIVE, 'wait'), archiveError('lockTimeout'));
    const waited = w.clock.time - start;
    assert.ok(waited >= SHORT_WAIT.lockWaitMs && waited <= SHORT_WAIT.lockWaitMs + 2 * SHORT_WAIT.lockPollMs, `waited ${waited} ms`);
    assert.equal(tokenOnDisk(w), holder.owner.token);
    await holder.release();
  });
});

describe('ArchiveLock: heartbeat', () => {
  it('touches the lock file once every heartbeatMs, with the current time', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const touches = countLockOps(w, 'touch');
    for (let i = 0; i < 5; i++) {
      w.clock.advance(T.heartbeatMs);
      await turns(5);
    }
    assert.equal(touches(), 5);
    assert.equal((await lockStampOf(w)).mtimeMs, w.clock.time);
    await lock.release();
  });

  it('keeps a hold longer than staleMs fresh, so a process on another host never breaks it', async () => {
    const w = world();
    const holder = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const start = w.clock.time;
    const longWait: ArchiveTunables = { ...T, lockWaitMs: 3 * T.staleMs };
    await assert.rejects(ArchiveLock.acquire(deps(w, hostB(w), longWait), ARCHIVE), archiveError('lockTimeout'));
    assert.ok(w.clock.time - start >= 3 * T.staleMs, 'the hold lasted three stale limits');
    assert.equal(tokenOnDisk(w), holder.owner.token);
    assert.equal(holder.held, true);
    await holder.assertHeld();
    assert.deepEqual(w.files.paths(), [LOCK], 'no staged name left behind');
    await holder.release();
  });

  it('is disposed on release', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.equal(w.clock.liveTimers, 1);
    await lock.release();
    assert.equal(w.clock.liveTimers, 0);
  });
});

describe('ArchiveLock: stale locks', () => {
  it('breaks and takes a lock whose mtime is older than staleMs', async () => {
    const w = world();
    putLock(w, owner(77, 'host-c'), w.clock.time - T.staleMs - 1);
    const start = w.clock.time;
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.ok(w.clock.time - start <= 2 * T.lockPollMs, 'taken without waiting');
    assert.equal(tokenOnDisk(w), lock.owner.token);
    assert.deepEqual(w.files.paths(), [LOCK], 'the stale lock is gone, no staged name left');
    await lock.release();
  });

  it('breaks at once a fresh lock that names this host and a PID that is not running', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'));
    const start = w.clock.time;
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.ok(w.clock.time - start <= 2 * T.lockPollMs, `waited ${w.clock.time - start} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('waits on a lock that names this host and a running PID', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'));
    await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w, [999]), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
    assert.equal(tokenOnDisk(w), OTHER_TOKEN);
  });

  it('does not break a lock from another host with a PID not running here before staleMs', async () => {
    const w = world();
    const start = w.clock.time;
    putLock(w, owner(999, 'host-c'), start);
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.ok(w.clock.time - start >= T.staleMs, `taken after ${w.clock.time - start} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('waits on an empty lock file while its mtime is fresh', async () => {
    const w = world();
    w.files.put(LOCK, new Uint8Array(0));
    await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
    assert.deepEqual(w.files.get(LOCK), new Uint8Array(0));
  });

  it('breaks a half-written lock only once its mtime is older than staleMs', async () => {
    const w = world();
    const start = w.clock.time;
    w.files.put(LOCK, utf8('{"pid":12'), start);
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.ok(w.clock.time - start >= T.staleMs, `taken after ${w.clock.time - start} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('does not break an old lock of this host and a running PID whose mtime moves within heartbeatMs', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    // The holder wakes from a system sleep: its heartbeat fires late, half a heartbeat from now, and then keeps going.
    const holderHeartbeat = w.clock.every(T.heartbeatMs / 2, () => w.files.setMtime(LOCK, w.clock.time));
    try {
      await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w, [999]), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
      assert.equal(tokenOnDisk(w), OTHER_TOKEN);
    } finally {
      holderHeartbeat.dispose();
    }
  });

  it('breaks an old lock of this host and a running PID after a second look 2 * heartbeatMs later finds its mtime unchanged', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    const start = w.clock.time;
    const lock = await ArchiveLock.acquire(deps(w, hostA(w, [999])), ARCHIVE);
    const waited = w.clock.time - start;
    assert.ok(waited >= 2 * T.heartbeatMs, `taken after ${waited} ms, before a second look two heartbeats later`);
    // One poll pause (lockPollMs plus up to lockPollMs of jitter) may come before the first look.
    assert.ok(waited <= 2 * T.heartbeatMs + 2 * T.lockPollMs, `taken after ${waited} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('does not break an old lock of this host and a running PID whose holder touches it 1.5 * heartbeatMs after the waiter judged it stale', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    // The waiter judges the lock stale at once. The holder wakes from a system sleep: its first beat comes half a
    // heartbeat later than a full interval, then it beats every 1.5 heartbeats, well inside staleMs.
    const holderHeartbeat = w.clock.every(1.5 * T.heartbeatMs, () => {
      if (tokenOnDisk(w) === OTHER_TOKEN) {
        w.files.setMtime(LOCK, w.clock.time);
      }
    });
    try {
      await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w, [999]), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
      assert.equal(tokenOnDisk(w), OTHER_TOKEN, "the holder's lock is still there");
    } finally {
      holderHeartbeat.dispose();
    }
  });

  it('throws lockTimeout at most 2 * heartbeatMs (plus poll slack) past lockWaitMs when a second look starts near the deadline', async () => {
    const w = world();
    const start = w.clock.time;
    putLock(w, owner(999, 'host-a'), start);
    // The holder beats until 450 ms, freezes (the lock turns stale by age at 950 ms, just before the 1000 ms deadline),
    // and beats again from 1100 ms: inside the waiter's second look, which therefore finds the mtime moved.
    const holderHeartbeat = w.clock.every(T.heartbeatMs / 2, () => {
      const since = w.clock.time - start;
      if (tokenOnDisk(w) === OTHER_TOKEN && (since < T.lockWaitMs - T.staleMs || since >= T.lockWaitMs + T.heartbeatMs)) {
        w.files.setMtime(LOCK, w.clock.time);
      }
    });
    try {
      await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w, [999])), ARCHIVE), archiveError('lockTimeout'));
      const waited = w.clock.time - start;
      assert.equal(tokenOnDisk(w), OTHER_TOKEN, "the holder's lock is still there");
      assert.ok(waited >= T.lockWaitMs, `timed out after ${waited} ms`);
      assert.ok(waited <= T.lockWaitMs + 2 * T.heartbeatMs + 2 * T.lockPollMs, `timed out after ${waited} ms`);
    } finally {
      holderHeartbeat.dispose();
    }
  });

  it('goes back to waiting without breaking when the second look finds another token under the same mtime', async () => {
    const w = world();
    const oldMtime = w.clock.time - T.staleMs - 1;
    const newToken = '3333333333333333';
    putLock(w, owner(999, 'host-a'), oldMtime);
    const files = new HookedFiles(w.files);
    const waiterOps: string[] = [];
    let looks = 0;
    let newHolderHeartbeat: { dispose(): void } | undefined;
    files.before = (op, path) => {
      waiterOps.push(`${op} ${path}`);
    };
    files.after = (op, path) => {
      if (op !== 'readSmall' || path !== LOCK) {
        return;
      }
      looks += 1;
      if (looks === 1) {
        // Between the two looks, the holder left and another process of this host took the lock; on a file system with
        // coarse timestamps its new lock shows the same mtime.
        putLock(w, owner(998, 'host-a', newToken, w.clock.time), oldMtime);
      } else if (looks === 2) {
        // Right after the second look, the new holder's heartbeat starts.
        w.files.setMtime(LOCK, w.clock.time);
        newHolderHeartbeat = w.clock.every(T.heartbeatMs / 2, () => w.files.setMtime(LOCK, w.clock.time));
      }
    };
    try {
      await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w, [998, 999]), SHORT_WAIT, files), ARCHIVE), archiveError('lockTimeout'));
      assert.ok(looks >= 2, 'the waiter took a second look');
      assert.equal(tokenOnDisk(w), newToken, 'the new holder keeps its lock');
      assert.ok(!waiterOps.includes(`rename ${LOCK}`), 'the waiter never moved the lock aside');
      assert.deepEqual(w.files.paths(), [LOCK]);
    } finally {
      newHolderHeartbeat?.dispose();
    }
  });

  it('breaks at once an old lock that names this host and a PID that is not running', async () => {
    const w = world();
    putLock(w, owner(999, 'host-a'), w.clock.time - T.staleMs - 1);
    const start = w.clock.time;
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    assert.ok(w.clock.time - start <= 2 * T.lockPollMs, `waited ${w.clock.time - start} ms`);
    assert.equal(tokenOnDisk(w), lock.owner.token);
    await lock.release();
  });

  it('breaks at once an old lock of another host even when its mtime would move within heartbeatMs', async () => {
    const w = world();
    putLock(w, owner(77, 'host-c'), w.clock.time - T.staleMs - 1);
    const otherHeartbeat = w.clock.every(T.heartbeatMs / 2, () => {
      if (tokenOnDisk(w) === OTHER_TOKEN) {
        w.files.setMtime(LOCK, w.clock.time);
      }
    });
    try {
      const start = w.clock.time;
      const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
      assert.ok(w.clock.time - start <= 2 * T.lockPollMs, `waited ${w.clock.time - start} ms`);
      assert.equal(tokenOnDisk(w), lock.owner.token);
      await lock.release();
    } finally {
      otherHeartbeat.dispose();
    }
  });

  it('judges a half-written lock that would name this host and a dead PID by its mtime alone', async () => {
    const w = world();
    w.files.put(LOCK, utf8('{"pid":999,"host":"host-a","tok'));
    await assert.rejects(ArchiveLock.acquire(deps(w, hostA(w), SHORT_WAIT), ARCHIVE), archiveError('lockTimeout'));
    assert.equal(textOf(w.files.get(LOCK)), '{"pid":999,"host":"host-a","tok');
  });
});

describe('ArchiveLock: two breakers of one stale lock', () => {
  it('lets the second breaker move the new lock of the first aside, then put it back with link, and not hold', async () => {
    const w = world();
    putLock(w, owner(77, 'host-c'), w.clock.time - T.staleMs - 1);
    const files1 = new HookedFiles(w.files);
    const files2 = new HookedFiles(w.files);
    const secondJudged = deferred();
    const firstCreated = deferred();
    let firstInode: bigint | undefined;
    let firstRenamed = false;
    let secondRenamed = false;
    // The first breaker renames only after the second judged the same lock stale; the second renames only after the
    // first created its own lock, so the second's rename takes the new, live lock.
    files1.before = async (op, path) => {
      if (op === 'rename' && path === LOCK && !firstRenamed) {
        firstRenamed = true;
        await secondJudged.promise;
      }
    };
    files1.after = async (op, path) => {
      if (op === 'createExclusive' && path === LOCK) {
        firstInode = (await w.files.stamp(LOCK))?.ino;
        firstCreated.resolve();
      }
    };
    const secondOps: string[] = [];
    files2.before = async (op, path) => {
      secondOps.push(`${op} ${path}`);
      if (op === 'rename' && path === LOCK && !secondRenamed) {
        secondRenamed = true;
        secondJudged.resolve();
        await firstCreated.promise;
      }
    };
    const first = track(ArchiveLock.acquire(deps(w, hostA(w), T, files1), ARCHIVE));
    const second = track(ArchiveLock.acquire(deps(w, hostB(w), T, files2), ARCHIVE));
    const firstLock = await first.promise;
    await until(() => secondOps.some((op) => op.startsWith('link ')), "the second breaker's link back");
    await turns(10);
    assert.equal(second.done(), false, 'the second breaker does not hold the lock');
    assert.equal(tokenOnDisk(w), firstLock.owner.token);
    assert.equal((await lockStampOf(w)).ino, firstInode, 'the same file is back at the lock name');
    assert.deepEqual(w.files.paths(), [LOCK], 'the stale lock and both staged names are gone');
    assert.equal(firstLock.held, true);
    await firstLock.assertHeld();
    assert.ok(!secondOps.includes(`unlink ${LOCK}`), 'the second breaker never deleted the lock name');
    await firstLock.release();
    const secondLock = await second.promise;
    assert.equal(tokenOnDisk(w), secondLock.owner.token);
    await secondLock.release();
  });

  it('leaves a lock a third process created meanwhile alone when the link back finds the name taken, removes the staged name and logs once', async () => {
    const w = world();
    putLock(w, owner(77, 'host-c'), w.clock.time - T.staleMs - 1);
    const files = new HookedFiles(w.files);
    const liveToken = '1111111111111111';
    const thirdToken = '2222222222222222';
    let renamed = false;
    let linked = false;
    let linesBefore = -1;
    files.before = (op, path) => {
      if (op === 'rename' && path === LOCK && !renamed) {
        // Between the judgment and the rename, another breaker replaced the stale lock with its own live one.
        renamed = true;
        putLock(w, owner(61, 'host-c', liveToken, w.clock.time));
      }
      if (op === 'link' && !linked) {
        // Between the rename and the link back, a third process created the lock.
        linked = true;
        putLock(w, owner(62, 'host-c', thirdToken, w.clock.time));
        linesBefore = w.log.visibleLines;
      }
    };
    await assert.rejects(ArchiveLock.acquire(deps(w, hostB(w), SHORT_WAIT, files), ARCHIVE), archiveError('lockTimeout'));
    assert.ok(linked, 'the breaker tried to put the live lock back');
    assert.equal(tokenOnDisk(w), thirdToken, 'the third process keeps its lock');
    assert.deepEqual(w.files.paths(), [LOCK], 'the staged name is gone');
    assert.equal(w.log.visibleLines - linesBefore, 1, 'one log line');
  });
});

describe('ArchiveLock: release', () => {
  it('removes our lock file and leaves no staged name', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await lock.release();
    assert.deepEqual(w.files.paths(), []);
  });

  it('puts a lock file of another process back where it was and leaves it as it was', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    putLock(w, owner(77, 'host-c'));
    const before = await lockStampOf(w);
    await lock.release();
    assert.equal(tokenOnDisk(w), OTHER_TOKEN);
    assert.equal((await lockStampOf(w)).ino, before.ino, 'the same file, put back with link');
    assert.deepEqual(w.files.paths(), [LOCK], 'no staged name left');
  });

  it('resolves when the lock file is already gone', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await w.files.unlink(LOCK);
    await lock.release();
    assert.deepEqual(w.files.paths(), []);
  });

  it('warns with the full lock path and that the file can be deleted once no window uses the history when the release fails on I/O (R3b-N2)', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const eio = Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
    w.files.failNext('rename', new ArchiveError('io', LOCK, 'Could not move the lock aside: EIO', eio));
    await lock.release();
    const warnings = w.log.warnings.filter((line) => line.startsWith('Could not release the lock'));
    assert.equal(warnings.length, 1, JSON.stringify(w.log.warnings));
    const [warning = ''] = warnings;
    assert.ok(warning.startsWith(`Could not release the lock ${LOCK}: `), warning);
    assert.ok(warning.includes('EIO'), warning);
    assert.ok(warning.endsWith('. It can be deleted once no VS Code window uses this history.'), warning);
  });

  it('leaves the lock of the next holder alone on a second release', async () => {
    const w = world();
    const first = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await first.release();
    const next = await ArchiveLock.acquire(deps(w, hostB(w)), ARCHIVE);
    await first.release();
    assert.equal(tokenOnDisk(w), next.owner.token);
    await next.assertHeld();
    await next.release();
  });
});

describe('ArchiveLock: a put-back whose link fails with io', () => {
  /**
   * A holds the lock; its file is removed and B, a real holder, takes the lock; A's release moves B's lock aside, finds
   * it is not A's, and the link back fails with an I/O error.
   */
  async function releaseOverFailedLink(w: World): Promise<{ readonly b: ArchiveLock; readonly bBytes: Uint8Array | undefined; readonly staged: string }> {
    const a = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await w.files.unlink(LOCK);
    const b = await ArchiveLock.acquire(deps(w, hostB(w)), ARCHIVE);
    const bBytes = w.files.get(LOCK);
    const eio = Object.assign(new Error('EIO: i/o error, link'), { code: 'EIO' });
    w.files.failNext('link', new ArchiveError('io', LOCK, 'Could not link the lock: EIO', eio));
    await a.release();
    return { b, bBytes, staged: stagedLockPath(ARCHIVE, a.owner.token) };
  }

  it("keeps the staged file with the other holder's lock in it", async () => {
    const w = world();
    const { b, bBytes, staged } = await releaseOverFailedLink(w);
    assert.ok(bBytes !== undefined, "B's lock existed");
    assert.equal(w.files.has(staged), true, 'the staged name is still there');
    assert.deepEqual(w.files.get(staged), bBytes);
    await b.release();
  });

  it('logs a warning that names the lock and the staged file', async () => {
    const w = world();
    const { b, staged } = await releaseOverFailedLink(w);
    // The staged name starts with the lock's name, so the lock must show up once more on its own.
    const namesBoth = (line: string): boolean => line.includes(staged) && line.split(LOCK).length - 1 >= 2;
    assert.ok(w.log.warnings.some(namesBoth), `warnings: ${JSON.stringify(w.log.warnings)}`);
    await b.release();
  });

  it("makes the other holder's next assertHeld throw conflict", async () => {
    const w = world();
    const { b } = await releaseOverFailedLink(w);
    await assert.rejects(b.assertHeld(), archiveError('conflict'));
    await b.release();
  });
});

describe('ArchiveLock: a breaker whose put-back link fails with io', () => {
  /**
   * A stale lock of another host blocks A. Right after A judged it stale, B breaks it and takes the lock. A's rename then
   * moves B's live lock aside, A finds it is not the one it judged, and its link back fails with an I/O error.
   */
  async function acquireOverFailedLink(w: World): Promise<{ readonly b: ArchiveLock; readonly bBytes: Uint8Array | undefined; readonly error: unknown }> {
    putLock(w, owner(77, 'host-c'), w.clock.time - T.staleMs - 1);
    const files = new HookedFiles(w.files);
    let b: ArchiveLock | undefined;
    let bBytes: Uint8Array | undefined;
    files.before = async (op, path) => {
      if (op === 'rename' && path === LOCK && b === undefined) {
        b = await ArchiveLock.acquire(deps(w, hostB(w)), ARCHIVE);
        bBytes = w.files.get(LOCK);
        const eio = Object.assign(new Error('EIO: i/o error, link'), { code: 'EIO' });
        w.files.failNext('link', new ArchiveError('io', LOCK, 'Could not link the lock: EIO', eio));
      }
    };
    const error = await ArchiveLock.acquire(deps(w, hostA(w), T, files), ARCHIVE).then(
      async (lock) => {
        await lock.release();
        return undefined;
      },
      (failure: unknown) => failure,
    );
    assert.ok(b !== undefined, 'B took the lock before A moved it aside');
    return { b, bBytes, error };
  }

  /** The one staged lock name in the folder. */
  function stagedName(w: World): string {
    const staged = w.files.paths().filter((path) => path.endsWith('.hk-stale'));
    assert.equal(staged.length, 1, `staged names: ${JSON.stringify(staged)}`);
    return staged[0] ?? '';
  }

  it('rejects with io whose message names the lock and the staged file', async () => {
    const w = world();
    const { b, error } = await acquireOverFailedLink(w);
    archiveError('io')(error);
    assert.ok(error instanceof ArchiveError);
    const staged = stagedName(w);
    // The staged name starts with the lock's name, so the lock must show up once more on its own.
    assert.ok(error.message.includes(staged), `message: ${error.message}`);
    assert.ok(error.message.split(LOCK).length - 1 >= 2, `message: ${error.message}`);
    await b.release();
  });

  it("keeps the staged file with the other holder's lock in it", async () => {
    const w = world();
    const { b, bBytes } = await acquireOverFailedLink(w);
    assert.ok(bBytes !== undefined, "B's lock existed");
    assert.deepEqual(w.files.get(stagedName(w)), bBytes);
    assert.equal(w.files.has(LOCK), false, 'nothing is at the lock name');
    await b.release();
  });

  it("makes the other holder's next assertHeld throw conflict", async () => {
    const w = world();
    const { b } = await acquireOverFailedLink(w);
    await assert.rejects(b.assertHeld(), archiveError('conflict'));
    await b.release();
  });

  it('logs no warning of its own: the error goes to the caller', async () => {
    const w = world();
    const { b } = await acquireOverFailedLink(w);
    assert.deepEqual(w.log.warnings, []);
    await b.release();
  });
});

describe('ArchiveLock: a lock taken from us', () => {
  it('assertHeld resolves while the lock file holds our token', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await lock.assertHeld();
    await lock.release();
  });

  it('assertHeld throws conflict when the lock file holds another token', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    putLock(w, owner(77, 'host-c'));
    await assert.rejects(lock.assertHeld(), archiveError('conflict'));
    await lock.release();
  });

  it('assertHeld throws conflict when the lock file is gone', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await w.files.unlink(LOCK);
    await assert.rejects(lock.assertHeld(), archiveError('conflict'));
    await lock.release();
  });

  it('held turns false at the next heartbeat when another process took the lock, and that lock is not touched', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    const takenAt = w.clock.time;
    putLock(w, owner(77, 'host-c'), takenAt);
    w.clock.advance(T.heartbeatMs);
    await turns(5);
    assert.equal(lock.held, false);
    w.clock.advance(T.heartbeatMs);
    await turns(5);
    assert.equal((await lockStampOf(w)).mtimeMs, takenAt, "the other process's lock keeps its mtime");
    await assert.rejects(lock.assertHeld(), archiveError('conflict'));
    await lock.release();
    assert.equal(tokenOnDisk(w), OTHER_TOKEN);
  });

  it('held turns false at the next heartbeat when the lock file is gone', async () => {
    const w = world();
    const lock = await ArchiveLock.acquire(deps(w, hostA(w)), ARCHIVE);
    await w.files.unlink(LOCK);
    w.clock.advance(T.heartbeatMs);
    await turns(5);
    assert.equal(lock.held, false);
    assert.deepEqual(w.files.paths(), [], 'the heartbeat does not create the lock again');
    await lock.release();
  });
});

describe('isStale', () => {
  const clock = new FakeClock();
  const host = new FakeHost(clock, 4242, 'host-a', new Set([555]));
  const now = clock.time;

  it('is false for a fresh lock from another host', () => {
    assert.equal(isStale(owner(77, 'host-c'), now, host, T), false);
  });

  it('is true for a lock whose mtime is older than staleMs', () => {
    assert.equal(isStale(owner(77, 'host-c'), now - T.staleMs - 1, host, T), true);
  });

  it('is false for a lock whose mtime is just inside staleMs', () => {
    assert.equal(isStale(owner(77, 'host-c'), now - T.staleMs + 1, host, T), false);
  });

  it('is true for a fresh lock naming this host and a PID that is not running', () => {
    assert.equal(isStale(owner(999, 'host-a'), now, host, T), true);
  });

  it('is false for a fresh lock naming this host and a running PID', () => {
    assert.equal(isStale(owner(555, 'host-a'), now, host, T), false);
  });

  it('is false for a fresh lock naming this very process', () => {
    assert.equal(isStale(owner(4242, 'host-a'), now, host, T), false);
  });

  it('is false for a fresh lock naming another host and a PID not running here', () => {
    assert.equal(isStale(owner(999, 'host-c'), now, host, T), false);
  });

  it('is false for an unreadable lock with a fresh mtime', () => {
    assert.equal(isStale(undefined, now, host, T), false);
  });

  it('is true for an unreadable lock with an mtime older than staleMs', () => {
    assert.equal(isStale(undefined, now - T.staleMs - 1, host, T), true);
  });
});
