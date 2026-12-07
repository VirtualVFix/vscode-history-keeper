// Leftover cleanup inside `Archives.update`: under the lock, at most once per cleanupEveryMs per archive, only this
// archive's own token-named leftovers, each kind by its own age.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import { damagedPathOf, lockPathOf, stagedLockPath, tempPathOf } from '../../../src/core/archive/names';
import { ARCHIVE_TUNABLES } from '../../../src/core/archive/ports';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import { RecordingLog, SMALL_TUNABLES, deferred, track, turns, until, utf8, zipBytes } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';

const FOLDER = '/store';
const ARCHIVE = `${FOLDER}/history-2026-12.zip`;
const LOCK = lockPathOf(ARCHIVE);
/** tempKeepMs 1000, damagedKeepMs 5000, staleMs 500, cleanupEveryMs 10000. */
const T = SMALL_TUNABLES;
const TOKEN1 = '1111111111111111';
const TOKEN2 = '2222222222222222';
const LEFTOVER = utf8('leftover bytes');

interface Setup {
  readonly clock: FakeClock;
  readonly files: MemoryArchiveFiles;
  readonly archives: Archives;
}

function setup(tunables: ArchiveTunables = T): Setup {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  files.put(ARCHIVE, zipBytes([{ name: 'src/a.ts', data: 'alpha' }]));
  const archives = new Archives({ files, host: new FakeHost(clock), log: new RecordingLog(), tunables });
  return { clock, files, archives };
}

/** One lock hold with a task that does nothing. */
async function hold(s: Setup, archivePath = ARCHIVE): Promise<void> {
  await s.archives.update(archivePath, async () => undefined);
}

/** Puts a leftover whose mtime is `ageMs` in the past. */
function putAged(s: Setup, path: string, ageMs: number): void {
  s.files.put(path, LEFTOVER, s.clock.time - ageMs);
}

/** Counts listings of the archive's folder from now on. */
function countLists(files: MemoryArchiveFiles): () => number {
  let count = 0;
  files.before = (op, path) => {
    if (op === 'list' && (path === FOLDER || path === `${FOLDER}/`)) {
      count += 1;
    }
  };
  return () => count;
}

describe('Archives: leftover cleanup by kind and age', () => {
  it('deletes a temp file of the archive older than tempKeepMs and keeps a younger one', async () => {
    const s = setup();
    const old = tempPathOf(ARCHIVE, TOKEN1);
    const young = tempPathOf(ARCHIVE, TOKEN2);
    putAged(s, old, T.tempKeepMs + 1);
    putAged(s, young, T.tempKeepMs / 2);
    await hold(s);
    assert.equal(s.files.has(old), false);
    assert.equal(s.files.has(young), true);
  });

  it('deletes a damaged copy older than damagedKeepMs and keeps a younger one, even past tempKeepMs', async () => {
    const s = setup();
    const old = damagedPathOf(ARCHIVE, TOKEN1);
    const young = damagedPathOf(ARCHIVE, TOKEN2);
    putAged(s, old, T.damagedKeepMs + 1);
    putAged(s, young, T.tempKeepMs + 1);
    await hold(s);
    assert.equal(s.files.has(old), false);
    assert.equal(s.files.has(young), true);
  });

  it('deletes a staged lock older than staleMs and keeps a younger one', async () => {
    const s = setup();
    const old = stagedLockPath(ARCHIVE, TOKEN1);
    const young = stagedLockPath(ARCHIVE, TOKEN2);
    putAged(s, old, T.staleMs + 1);
    putAged(s, young, T.staleMs / 2);
    await hold(s);
    assert.equal(s.files.has(old), false);
    assert.equal(s.files.has(young), true);
  });

  it('keeps the leftovers of other archives: another month and another part of the same month', async () => {
    const s = setup();
    const others = [`${FOLDER}/history-2026-11.zip`, `${FOLDER}/history-2026-12.2.zip`].flatMap((archive) => [
      tempPathOf(archive, TOKEN1),
      damagedPathOf(archive, TOKEN1),
      stagedLockPath(archive, TOKEN1),
    ]);
    for (const path of others) {
      putAged(s, path, T.damagedKeepMs + 1);
    }
    await hold(s);
    for (const path of others) {
      assert.equal(s.files.has(path), true, `${path} stays`);
    }
  });

  it('keeps unrelated files, and names that only look like leftovers', async () => {
    const s = setup();
    const unrelated = [
      `${FOLDER}/notes.txt`,
      `${ARCHIVE}.bak`,
      `${ARCHIVE}.XYZ.hk-tmp`,
      `${ARCHIVE}.ABCDEF0123456789.hk-tmp`,
      `${ARCHIVE}.11111111111111111.hk-damaged`,
      `${ARCHIVE}.${TOKEN1}.hk-tmp.old`,
    ];
    for (const path of unrelated) {
      putAged(s, path, T.damagedKeepMs + 1);
    }
    await hold(s);
    for (const path of unrelated) {
      assert.equal(s.files.has(path), true, `${path} stays`);
    }
    assert.equal(s.files.has(ARCHIVE), true);
  });
});

describe('Archives: when cleanup runs', () => {
  it('looks for leftovers at most once per cleanupEveryMs for an archive', async () => {
    const s = setup();
    const lists = countLists(s.files);
    await hold(s);
    assert.equal(lists(), 1);
    const temp = tempPathOf(ARCHIVE, TOKEN1);
    putAged(s, temp, T.tempKeepMs + 1);
    await hold(s);
    assert.equal(lists(), 1, 'no second look within cleanupEveryMs');
    assert.equal(s.files.has(temp), true);
    s.clock.advance(T.cleanupEveryMs + 1);
    await hold(s);
    assert.equal(lists(), 2);
    assert.equal(s.files.has(temp), false);
  });

  it('keeps a separate schedule for each archive', async () => {
    const s = setup();
    const november = `${FOLDER}/history-2026-11.zip`;
    s.files.put(november, zipBytes([{ name: 'src/n.ts', data: 'nov' }]));
    const oldOfNovember = tempPathOf(november, TOKEN1);
    putAged(s, oldOfNovember, T.tempKeepMs + 1);
    await hold(s);
    assert.equal(s.files.has(oldOfNovember), true, 'a hold on December leaves November alone');
    await hold(s, november);
    assert.equal(s.files.has(oldOfNovember), false, 'the first hold on November cleans it');
  });

  it('deletes leftovers only while it holds the archive lock', async () => {
    const s = setup();
    putAged(s, tempPathOf(ARCHIVE, TOKEN1), T.tempKeepMs + 1);
    putAged(s, damagedPathOf(ARCHIVE, TOKEN1), T.damagedKeepMs + 1);
    putAged(s, stagedLockPath(ARCHIVE, TOKEN1), T.staleMs + 1);
    const lockedAtUnlink: boolean[] = [];
    s.files.before = (op, path) => {
      if (op === 'unlink' && path.startsWith(`${ARCHIVE}.${TOKEN1}`)) {
        lockedAtUnlink.push(s.files.has(LOCK));
      }
      if (op === 'unlink' && path === stagedLockPath(ARCHIVE, TOKEN1)) {
        lockedAtUnlink.push(s.files.has(LOCK));
      }
    };
    await hold(s);
    assert.equal(lockedAtUnlink.length, 3);
    assert.ok(lockedAtUnlink.every((held) => held));
  });

  it('never removes the temp file of a live rewrite: its holder has the lock, and cleanup runs only under the lock', async () => {
    // Proportions as in the defaults: a long rewrite, a heartbeat well inside the stale limit, a temp limit the
    // rewrite outlasts.
    const tunables: ArchiveTunables = {
      ...ARCHIVE_TUNABLES,
      lockWaitMs: 600000,
      lockPollMs: 1000,
      heartbeatMs: 2000,
      staleMs: 15000,
      tempKeepMs: 60000,
      cleanupEveryMs: 3600000,
    };
    const clock = new FakeClock();
    const files = new MemoryArchiveFiles(clock);
    files.put(ARCHIVE, zipBytes([{ name: 'src/a.ts', data: 'alpha' }, { name: 'src/b.ts', data: 'beta' }]));
    const log = new RecordingLog();
    const rewriter = new Archives({ files, host: new FakeHost(clock, 4242, 'host-a', new Set(), 'a'), log, tunables });
    const second = new Archives({ files, host: new FakeHost(clock, 5353, 'host-b', new Set(), 'b'), log, tunables });
    const seen: { temp?: string } = {};
    const unlinkedTemps: string[] = [];
    const atRename = deferred();
    const finishRewrite = deferred();
    let lockTries = 0;
    files.before = async (op, path) => {
      if (op === 'createExclusive' && path.endsWith('.hk-tmp')) {
        seen.temp = path;
      }
      if (op === 'createExclusive' && path === LOCK) {
        lockTries += 1;
      }
      if (op === 'unlink' && path.endsWith('.hk-tmp')) {
        unlinkedTemps.push(path);
      }
      if (op === 'rename' && path === seen.temp && !atRename.settled) {
        atRename.resolve();
        await finishRewrite.promise;
      }
    };
    const rewriting = rewriter.update(ARCHIVE, (w) => w.rewrite({ drop: ['src/a.ts'] }));
    await atRename.promise;
    const temp = seen.temp;
    assert.ok(temp !== undefined, 'the rewrite made a temp file');
    // The rewrite runs long; its heartbeat keeps the lock fresh while the temp file ages past tempKeepMs.
    clock.advance(2 * tunables.tempKeepMs);
    await turns(5);
    files.setMtime(temp, clock.time - tunables.tempKeepMs - 1);
    const triesBefore = lockTries;
    const waiting = track(second.update(ARCHIVE, (w) => w.append([{ name: 'src/c.ts', data: utf8('gamma'), mtimeMs: clock.time }], 'fail')));
    await until(() => lockTries >= triesBefore + 3, 'three lock tries of the second window');
    assert.equal(waiting.done(), false, 'the second window waits for the lock');
    assert.equal(files.has(temp), true, 'the temp file of the live rewrite is still there');
    finishRewrite.resolve();
    await rewriting;
    await waiting.promise;
    assert.deepEqual(unlinkedTemps, [], 'no temp file was ever deleted');
    assert.equal(files.has(temp), false, 'the rewrite renamed its temp file over the archive');
    const directory = await second.read(ARCHIVE);
    assert.deepEqual(
      directory?.entries.map((e) => e.name),
      ['src/b.ts', 'src/c.ts'],
    );
  });
});
