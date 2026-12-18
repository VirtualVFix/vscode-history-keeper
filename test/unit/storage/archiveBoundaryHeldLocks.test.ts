// The archive guard's held-lock rule (review of 3bd415d, R3b-S1, in 484d5de): a lock the guard created while its root was
// allowed stays reachable after the root leaves the allowed roots (a project that left the window), so its holder can
// still read, touch and release it: the lock file, its staged name while the release runs, and `<lock>.<token>.hk-stale`.
// Nothing else in that root opens up: another window's lock, an archive, a plain file, a staged name of another lock. The
// exception ends with the lock (after its release, or a release that failed), and it belongs to the guard that took the
// lock, not to another guard on the same files.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { ArchiveLock } from '../../../src/core/archive/lock';
import { lockPathOf, stagedLockPath } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import { GuardedArchiveFiles } from '../../../src/core/storage/archiveBoundary';
import { RecordingLog, SMALL_TUNABLES, archiveError, utf8 } from '../archive/lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from '../archive/memoryFiles';

const ROOT = '/w/alpha/.history';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const LOCK = lockPathOf(ARCHIVE);
const STAGED = stagedLockPath(ARCHIVE, '00000000000000a1');
/** Another archive of the root, whose lock another window holds. */
const OTHER_ARCHIVE = `${ROOT}/history-2026-11.zip`;
const OTHER_LOCK = lockPathOf(OTHER_ARCHIVE);
const PLAIN = `${ROOT}/notes_20261204120000.md`;
const OWNER = utf8(JSON.stringify({ pid: 4242, host: 'test-host', token: '00000000000000a1', time: 0 }));

/** The files, the roots the guards allow (changed by the test), and a guard over them. */
interface GuardWorld {
  readonly clock: FakeClock;
  readonly files: MemoryArchiveFiles;
  readonly log: RecordingLog;
  roots: string[];
  /** A guard on the world's files and roots; each call gives a new instance. */
  guard(): GuardedArchiveFiles;
}

function guardWorld(): GuardWorld {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  const log = new RecordingLog();
  const world: GuardWorld = {
    clock,
    files,
    log,
    roots: [ROOT],
    guard: () =>
      new GuardedArchiveFiles({
        files,
        fs: { realPath: async (somePath: string) => somePath },
        path: path.posix,
        log,
        roots: () => world.roots,
      }),
  };
  return world;
}

/** Creates the lock of ARCHIVE through `guard` while ROOT is allowed, then takes ROOT out of the allowed roots. */
async function heldThenRootLeft(w: GuardWorld, guard: GuardedArchiveFiles): Promise<void> {
  const handle = await guard.createExclusive(LOCK, OWNER);
  await handle.close();
  w.roots = [];
}

/** A failure of the guard: an `io` ArchiveError whose message starts with `Refused to <action> `. */
function refusal(action: string): (error: unknown) => boolean {
  return (error) => error instanceof ArchiveError && error.kind === 'io' && error.message.startsWith(`Refused to ${action} `);
}

describe('GuardedArchiveFiles: a lock it created, after its root left the allowed roots', () => {
  it('lets the lock be renamed aside to its staged name and the staged file unlinked', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await guard.rename(LOCK, STAGED);
    await guard.unlink(STAGED);
    assert.deepEqual({ lock: w.files.has(LOCK), staged: w.files.has(STAGED) }, { lock: false, staged: false });
  });

  it('lets the lock be read and touched, as its heartbeat does', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    assert.deepEqual(await guard.readSmall(LOCK, 1024), OWNER);
    await guard.touch(LOCK, 5);
    assert.equal((await w.files.stamp(LOCK))?.mtimeMs, 5);
  });
});

describe('GuardedArchiveFiles: what a held lock does not open in a root that is no longer allowed', () => {
  it("refuses to move another window's lock aside", async () => {
    const w = guardWorld();
    w.files.put(OTHER_LOCK, utf8('{"pid":5151}'));
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await assert.rejects(guard.rename(OTHER_LOCK, stagedLockPath(OTHER_ARCHIVE, '00000000000000a1')), refusal('move'));
    assert.equal(w.files.has(OTHER_LOCK), true);
  });

  it("refuses to read or delete another window's lock", async () => {
    const w = guardWorld();
    w.files.put(OTHER_LOCK, utf8('{"pid":5151}'));
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await assert.rejects(guard.readSmall(OTHER_LOCK, 1024), refusal('read'));
    await assert.rejects(guard.unlink(OTHER_LOCK), refusal('delete'));
    assert.equal(w.files.has(OTHER_LOCK), true);
  });

  it('refuses to open the archive of the held lock for reading or writing', async () => {
    const w = guardWorld();
    w.files.put(ARCHIVE, utf8('zip bytes'));
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await assert.rejects(guard.openRead(ARCHIVE), refusal('read'));
    await assert.rejects(guard.openWrite(ARCHIVE), refusal('write'));
    assert.deepEqual(w.files.get(ARCHIVE), utf8('zip bytes'));
  });

  it('refuses to read, delete or replace a plain file in that root', async () => {
    const w = guardWorld();
    w.files.put(PLAIN, utf8('plain'));
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await assert.rejects(guard.readSmall(PLAIN, 1024), refusal('read'));
    await assert.rejects(guard.unlink(PLAIN), refusal('delete'));
    await assert.rejects(guard.rename(LOCK, PLAIN), refusal('move'));
    assert.deepEqual({ plain: w.files.get(PLAIN), lock: w.files.has(LOCK) }, { plain: utf8('plain'), lock: true });
  });

  it("refuses a staged name with another lock's stem, as the target of a move and for a delete", async () => {
    const w = guardWorld();
    const foreignStaged = stagedLockPath(OTHER_ARCHIVE, '00000000000000a1');
    w.files.put(foreignStaged, utf8('{"pid":5151}'));
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await assert.rejects(guard.rename(LOCK, `${OTHER_LOCK}.00000000000000a2.hk-stale`), refusal('move'));
    await assert.rejects(guard.unlink(foreignStaged), refusal('delete'));
    assert.deepEqual({ lock: w.files.has(LOCK), foreignStaged: w.files.has(foreignStaged) }, { lock: true, foreignStaged: true });
  });

  it('refuses to list the root or create another lock in it', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await assert.rejects(guard.list(ROOT), refusal('list'));
    await assert.rejects(guard.createExclusive(OTHER_LOCK, OWNER), refusal('write'));
    assert.equal(w.files.has(OTHER_LOCK), false);
  });
});

describe('GuardedArchiveFiles: the exception ends with the lock', () => {
  it('refuses a new create of the same lock name once the held lock was released', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await guard.rename(LOCK, STAGED);
    await guard.unlink(STAGED);
    await assert.rejects(guard.createExclusive(LOCK, OWNER), refusal('write'));
    assert.equal(w.files.has(LOCK), false);
  });

  it('refuses the staged name again once it was unlinked', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await guard.rename(LOCK, STAGED);
    await guard.unlink(STAGED);
    await assert.rejects(guard.unlink(STAGED), refusal('delete'));
  });

  it('drops the lock when its release fails: a later move of it is refused, and the lock file stays', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    const eio = Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
    w.files.failNext('rename', new ArchiveError('io', LOCK, 'Could not move the lock aside: EIO', eio));
    await assert.rejects(guard.rename(LOCK, STAGED), archiveError('io'));
    await assert.rejects(guard.rename(LOCK, STAGED), refusal('move'));
    assert.deepEqual({ lock: w.files.has(LOCK), staged: w.files.has(STAGED) }, { lock: true, staged: false });
  });
});

describe('GuardedArchiveFiles: the staged name of a held lock, strictly (recheck of 484d5de, Nit 2)', () => {
  it('still allows the real staged name <lock>.<token>.hk-stale in the root', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    await guard.rename(LOCK, STAGED);
    assert.deepEqual({ lock: w.files.has(LOCK), staged: w.files.has(STAGED) }, { lock: false, staged: true });
  });

  it('refuses a stale name whose middle part holds a path separator', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    const nested = `${LOCK}.a/b.hk-stale`;
    await assert.rejects(guard.rename(LOCK, nested), refusal('move'));
    assert.deepEqual({ lock: w.files.has(LOCK), nested: w.files.has(nested) }, { lock: true, nested: false });
  });

  it('refuses a stale name that shares the prefix but leads to another folder through ..', async () => {
    const w = guardWorld();
    const guard = w.guard();
    await heldThenRootLeft(w, guard);
    const escaping = `${LOCK}.x/../../elsewhere/y.hk-stale`;
    await assert.rejects(guard.rename(LOCK, escaping), refusal('move'));
    assert.deepEqual({ lock: w.files.has(LOCK), escaping: w.files.has(escaping) }, { lock: true, escaping: false });
  });
});

describe('GuardedArchiveFiles: a release after another window took the lock over (recheck of 484d5de, Nit 1)', () => {
  const THEIRS = '00000000000000ff';

  /**
   * This window takes the lock of ARCHIVE through the guard (a real `ArchiveLock`), its root leaves the allowed roots, and
   * another window breaks the lock as stale and writes its own with token THEIRS. Then this window releases its lock.
   */
  async function releaseAfterTakeover(): Promise<{ readonly w: GuardWorld; readonly ours: string }> {
    const w = guardWorld();
    const lock = await ArchiveLock.acquire({ files: w.guard(), host: new FakeHost(w.clock, 4242, 'test-host', new Set(), 'a'), tunables: SMALL_TUNABLES, log: w.log }, ARCHIVE);
    w.roots = [];
    w.files.put(LOCK, utf8(JSON.stringify({ pid: 5151, host: 'test-host', token: THEIRS, time: w.clock.time })));
    await lock.release();
    return { w, ours: lock.owner.token };
  }

  it("leaves the other window's lock in place with its token", async () => {
    const { w } = await releaseAfterTakeover();
    const onDisk = w.files.get(LOCK);
    assert.ok(onDisk !== undefined, 'the lock file is gone: the other window lost its lock');
    assert.equal((JSON.parse(new TextDecoder().decode(onDisk)) as { token?: unknown }).token, THEIRS);
  });

  it('leaves no staged file of ours behind', async () => {
    const { w, ours } = await releaseAfterTakeover();
    assert.deepEqual(
      w.files.paths().filter((filePath) => filePath === stagedLockPath(ARCHIVE, ours)),
      [],
    );
  });
});

/** Which step of the release fails with EIO after the lock went aside to its staged name. */
type ReleaseFault = 'link' | 'readSmall';

/**
 * This window takes the lock of ARCHIVE through a guard, its root leaves the allowed roots, another window's lock (token
 * 00000000000000ff) is written at the lock path, and this window releases: the lock goes aside to its staged name and
 * `fault` fails with EIO (the put-back's link, or the read of the staged file). Gives the guard and the staged name.
 */
async function releaseWithFault(fault: ReleaseFault): Promise<{ readonly w: GuardWorld; readonly guard: GuardedArchiveFiles; readonly staged: string }> {
  const w = guardWorld();
  const guard = w.guard();
  const lock = await ArchiveLock.acquire({ files: guard, host: new FakeHost(w.clock, 4242, 'test-host', new Set(), 'a'), tunables: SMALL_TUNABLES, log: w.log }, ARCHIVE);
  const staged = stagedLockPath(ARCHIVE, lock.owner.token);
  w.roots = [];
  w.files.put(LOCK, utf8(JSON.stringify({ pid: 5151, host: 'test-host', token: '00000000000000ff', time: w.clock.time })));
  const eio = Object.assign(new Error(`EIO: i/o error, ${fault}`), { code: 'EIO' });
  const target = fault === 'link' ? LOCK : staged;
  w.files.failNext(fault, new ArchiveError('io', target, `Could not ${fault} ${target}: EIO`, eio), fault === 'link' ? undefined : staged);
  await lock.release();
  assert.ok(w.files.has(staged), 'setup: the release never moved the lock aside, or the faulted step did not fail');
  assert.equal(w.files.has(LOCK), false, 'setup: the lock path should be empty after the failed release');
  return { w, guard, staged };
}

describe('GuardedArchiveFiles: a put-back whose link fails (recheck of 583d48e)', () => {
  it('refuses a create or a write of the lock path afterwards', async () => {
    const { w, guard } = await releaseWithFault('link');
    await assert.rejects(guard.createExclusive(LOCK, OWNER), refusal('write'));
    await assert.rejects(guard.openWrite(LOCK), refusal('write'));
    assert.equal(w.files.has(LOCK), false);
  });

  it('refuses a second link of the staged name back to the lock path', async () => {
    const { w, guard, staged } = await releaseWithFault('link');
    await assert.rejects(guard.link(staged, LOCK), refusal('move'));
    assert.equal(w.files.has(LOCK), false);
  });
});

describe('GuardedArchiveFiles: a release whose read of the staged file fails (recheck of 583d48e)', () => {
  it('refuses a create or a write of the lock path afterwards', async () => {
    const { w, guard } = await releaseWithFault('readSmall');
    await assert.rejects(guard.createExclusive(LOCK, OWNER), refusal('write'));
    await assert.rejects(guard.openWrite(LOCK), refusal('write'));
    assert.equal(w.files.has(LOCK), false);
  });

  it('refuses a link of the staged name back to the lock path', async () => {
    const { w, guard, staged } = await releaseWithFault('readSmall');
    await assert.rejects(guard.link(staged, LOCK), refusal('move'));
    assert.equal(w.files.has(LOCK), false);
  });
});

describe('GuardedArchiveFiles: two guards on the same files', () => {
  it('opens nothing through the other guard for a lock one guard holds', async () => {
    const w = guardWorld();
    const holder = w.guard();
    const scan = w.guard();
    await heldThenRootLeft(w, holder);
    await assert.rejects(scan.readSmall(LOCK, 1024), refusal('read'));
    await assert.rejects(scan.rename(LOCK, STAGED), refusal('move'));
    await assert.rejects(scan.unlink(LOCK), refusal('delete'));
    assert.equal(w.files.has(LOCK), true);
  });

  it('still lets the guard that holds the lock release it', async () => {
    const w = guardWorld();
    const holder = w.guard();
    const scan = w.guard();
    await heldThenRootLeft(w, holder);
    await scan.rename(LOCK, STAGED).catch(() => undefined);
    await holder.rename(LOCK, STAGED);
    await holder.unlink(STAGED);
    assert.deepEqual({ lock: w.files.has(LOCK), staged: w.files.has(STAGED) }, { lock: false, staged: false });
  });
});
