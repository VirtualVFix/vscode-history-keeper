// Review of the size trim's batch loop (S1, S2). S1: what a trim reports comes from its own measure under the size lock,
// not from the measure before it: when another window frees bytes and lets the lock go just before this one takes it,
// the "Trimmed" line and the trim event count only the bytes this window freed, and a trim that then finds the project
// under its target says it found nothing to take. S2: a pass held back logs one info line per reason in an episode, so a
// change of reason (the size lock busy, then only versions saved in the last minute left) gets its own line, and a pass
// with the same reason again gets none.
import * as assert from 'node:assert/strict';
import { ARCHIVE_HOST, NOW, OTHER_PID, SECOND, harness, savedVersion, stamp, type ArchiveHarness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { ROOT, SRC, limited, mainAt, save, seed, utilAt } from './sizeKit';

const U1 = stamp(2026, 12, 1, 9);
const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);

/** Runs `action` once, right before this window's first exclusive create of alpha's size lock. */
function beforeSizeLock(h: ArchiveHarness, action: () => void): void {
  let done = false;
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (!done && call.op === 'createExclusive' && call.path === sizeLockPath(ROOT)) {
      done = true;
      action();
    }
    await previous?.(call);
  };
}

describe('HistoryCore: a size trim after another window freed bytes just before it took the lock (S1)', () => {
  /** Each seeded version: big enough that the MB figure of the "Trimmed" line tells one version from two. */
  const BIG = 200_000;

  /**
   * util.ts at U1 and main.ts at M1 to M3, BIG bytes each, plain, and a save of main.ts over a 500,000-byte limit: 801,000
   * bytes when the trim measures before the lock. Just before it takes the lock, another window removes `freedByOther`.
   */
  async function trimAfterOther(freedByOther: readonly string[]): Promise<ArchiveHarness> {
    const h = harness({ settings: limited(500_000, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    for (const versionPath of [utilAt(U1), mainAt(M1), mainAt(M2), mainAt(M3)]) {
      seed(h, versionPath, BIG);
    }
    beforeSizeLock(h, () => freedByOther.forEach((versionPath) => h.fs.deleteOutside(versionPath)));
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    return h;
  }

  it('counts only the bytes it freed itself in the trim event', async () => {
    // 601,000 bytes under the lock: main.ts at M1 alone takes the project to its target.
    const h = await trimAfterOther([utilAt(U1)]);
    assert.deepEqual(
      h.trims.map((trim) => ({ removed: trim.removed, bytes: trim.bytes })),
      [{ removed: 1, bytes: BIG }],
    );
  });

  it('says only the bytes it freed itself in the "Trimmed" line', async () => {
    const h = await trimAfterOther([utilAt(U1)]);
    const trimmed = h.log.infos.filter((line) => line.startsWith('Trimmed the history of alpha'));
    assert.equal(trimmed.length, 1, `info lines: ${JSON.stringify(h.log.infos)}`);
    assert.match(trimmed[0] ?? '', /removed 1 version\(s\), 0\.2 MB/);
  });

  it('removes main.ts at M1 and keeps the rest (control)', async () => {
    const h = await trimAfterOther([utilAt(U1)]);
    assert.deepEqual(
      [mainAt(M1), mainAt(M2), mainAt(M3)].map((versionPath) => h.fs.isFile(versionPath)),
      [false, true, true],
    );
  });

  it('says it found nothing to take, not that a removal was refused, when the project is under its target under the lock', async () => {
    // 401,000 bytes under the lock: under the target of 475,000.
    const h = await trimAfterOther([utilAt(U1), mainAt(M1)]);
    assert.deepEqual(
      {
        foundNothing: h.log.debugs.some((line) => line.includes('found nothing to take')),
        refused: h.log.debugs.filter((line) => line.includes('refused or left in place')),
      },
      { foundNothing: true, refused: [] },
      JSON.stringify(h.log.debugs),
    );
  });
});

describe('HistoryCore: a size trim held back for one reason, then for another (S2)', () => {
  /** The info lines that say a size trim of alpha removed nothing, in order. */
  function removedNothingLines(h: ArchiveHarness): string[] {
    return h.log.infos.filter((line) => line.startsWith('The size trim of the history of alpha removed nothing:'));
  }

  /** Saves 1000 bytes of main.ts at `time` and waits until the store is idle. */
  async function saveAt(h: ArchiveHarness, time: number, fill: string): Promise<void> {
    h.now = time;
    savedVersion(await save(h, SRC, 1000, fill));
    await h.core.whenIdle();
  }

  /**
   * Three passes in one episode over a 2500-byte limit. First: main.ts at M1 to M3 and a save at NOW, while another window
   * holds the size lock. Then another program removes every one of those versions and the lock, and writes util.ts at
   * NOW + 25 s to NOW + 27 s: a save at NOW + 31 s takes the project over again with only versions of the last minute.
   * Last, a save at NOW + 62 s, after HELD_BACK_RETRY_MS, finds the same: the oldest version left is 37 s old.
   */
  async function threePasses(): Promise<{ readonly h: ArchiveHarness; readonly afterSecond: string[]; readonly afterThird: string[] }> {
    const h = harness({ settings: limited(2500, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
    }
    const lockPath = sizeLockPath(ROOT);
    h.fs.writeOutside(lockPath, JSON.stringify({ pid: OTHER_PID, host: ARCHIVE_HOST, token: '00000000000000bb', time: h.archive.clock.time }));
    h.archive.files.setMtime(lockPath, h.archive.clock.time);
    await saveAt(h, NOW, 'a');
    for (const versionPath of [mainAt(M1), mainAt(M2), mainAt(M3), mainAt(stamp(2026, 12, 4, 12, 0, 0)), lockPath]) {
      h.fs.deleteOutside(versionPath);
    }
    for (const second of [25, 26, 27]) {
      seed(h, utilAt(stamp(2026, 12, 4, 12, 0, second)));
    }
    await saveAt(h, NOW + 31 * SECOND, 'b');
    const afterSecond = removedNothingLines(h);
    await saveAt(h, NOW + 62 * SECOND, 'c');
    return { h, afterSecond, afterThird: removedNothingLines(h) };
  }

  it('logs a second line when the reason changes from the size lock to the versions of the last minute', async () => {
    const { afterSecond } = await threePasses();
    assert.deepEqual(
      afterSecond.map((line) => (line.includes('size lock') ? 'size lock' : line.includes('last minute') ? 'last minute' : line)),
      ['size lock', 'last minute'],
    );
  });

  it('adds no line for a third pass held back for the same reason (control)', async () => {
    const { afterSecond, afterThird } = await threePasses();
    assert.deepEqual(afterThird, afterSecond);
  });

  it('removes none of the versions of the last minute (control)', async () => {
    const { h } = await threePasses();
    assert.equal(h.fs.filePaths(`${ROOT}/lib`).length, 3);
  });
});
