// The recent-save grace of the size trim (audit round 2, change A): a size trim never takes a version whose second is
// within the last RECENT_SAVE_GRACE_MS by the trim's clock, whoever wrote it. A pass that stops short only because of such
// versions is held back like one that met a busy archive, and Purge keeps the grace too.
import * as assert from 'node:assert/strict';
import { HELD_BACK_RETRY_MS } from '../../../src/core/storage/rootSizes';
import type { SizedFile, SizedVersion } from '../../../src/core/storage/sizeTrim';
import type { TrimOrder } from '../../../src/model';
import { NOW, NOW_STAMP, SECOND, harness, savedVersion, stamp, type Harness } from './helpers';
import { recentSaveGraceMs, selectWithClock } from './roundTwoApi';
import { LIB, ROOT, SRC, SRC_DIR, limited, mainAt, save, seed, utilAt } from './sizeKit';

const ORDERS: readonly TrimOrder[] = ['oldestVersions', 'newestVersions', 'oldestFiles'];
const A = '/w/alpha/src/a.ts';
const DAY = 24 * 60 * 60 * SECOND;

/** A version of `sourcePath` made `age` ms before NOW, of `bytes` bytes. */
function agedVersion(sourcePath: string, age: number, bytes = 100): SizedVersion {
  const time = NOW - age;
  return { version: { sourcePath, versionPath: `${sourcePath}@${age}`, timestamp: '00000000000000', time, kind: 'save' }, bytes };
}

/** One file's versions. */
function file(sourcePath: string, ...versions: SizedVersion[]): SizedFile {
  return { sourcePath, versions };
}

/** The ages, in ms before NOW, of the versions a pick drops. */
function droppedAges(pick: { readonly drop: readonly { readonly time: number }[] }): number[] {
  return pick.drop.map((version) => NOW - version.time);
}

/** The info lines that say a size trim of alpha removed nothing. */
function removedNothingLines(h: Harness): string[] {
  return h.log.infos.filter((line) => line.startsWith('The size trim of the history of alpha removed nothing:'));
}

describe('selectSizeTrim and the recent-save grace', () => {
  it('has a grace of 60 s', () => {
    assert.equal(recentSaveGraceMs(), 60_000);
  });

  for (const order of ORDERS) {
    it(`never picks a version 59,999 ms old under ${order}`, () => {
      const files = [file(A, agedVersion(A, 10 * DAY), agedVersion(A, 59_999), agedVersion(A, SECOND))];
      assert.deepEqual(droppedAges(selectWithClock(files, order, 10_000, NOW)), [10 * DAY]);
    });

    it(`can pick a version 60,000 ms old under ${order}`, () => {
      const files = [file(A, agedVersion(A, 10 * DAY), agedVersion(A, 60_000), agedVersion(A, SECOND))];
      assert.ok(droppedAges(selectWithClock(files, order, 10_000, NOW)).includes(60_000));
    });
  }

  it('says it stopped short only because of the grace when nothing older was left to take', () => {
    const pick = selectWithClock([file(A, agedVersion(A, 30 * SECOND), agedVersion(A, SECOND))], 'oldestVersions', 50, NOW);
    assert.deepEqual({ drop: droppedAges(pick), stuck: pick.stuck, graceHeld: pick.graceHeld }, { drop: [], stuck: true, graceHeld: true });
  });

  it("doesn't blame the grace when it stopped short with no version in the grace left out", () => {
    const pick = selectWithClock([file(A, agedVersion(A, 10 * DAY))], 'oldestVersions', 1000, NOW);
    assert.deepEqual({ stuck: pick.stuck, graceHeld: pick.graceHeld }, { stuck: true, graceHeld: false });
  });
});

describe('HistoryCore: the size trim and the recent-save grace', () => {
  const M3 = stamp(2026, 12, 3, 10);
  const U1 = stamp(2026, 12, 1, 9);

  it("keeps another window's version saved 10 s before the trim, though its file is the oldest under oldestFiles", async () => {
    // util.ts at U1 and main.ts at M3, 2000 bytes under 3500: window B saves util.ts and stays under the limit. Window A
    // saves 2000 bytes of main.ts 10 s later, and its trim takes the oldest file whole, which holds B's fresh version.
    const a = harness({ settings: limited(3500, 'oldestFiles') });
    seed(a, utilAt(U1));
    seed(a, mainAt(M3));
    const b = harness({ fs: a.fs, settings: a.settings, now: NOW });
    savedVersion(await save(b, LIB));
    await b.core.whenIdle();
    assert.equal(a.fs.isFile(utilAt(U1)), true, "setup: window B's own check trimmed");
    a.now = NOW + 10 * SECOND;
    savedVersion(await save(a, SRC, 2000));
    await a.core.whenIdle();
    assert.ok(a.trims.length > 0, 'setup: window A did not trim');
    assert.equal(a.fs.isFile(utilAt(NOW_STAMP)), true, `window B's version is gone: ${JSON.stringify(a.fs.filePaths(ROOT))}`);
  });

  /** A folder of the root that holds no version: only a size measure lists it, so its listings count the passes. */
  const MARKER_DIR = `${ROOT}/zz`;

  /** How many times a size measure listed the marker folder. */
  function passes(h: Harness): number {
    return h.fs.callsOf('readDirectory').filter((call) => call.path === MARKER_DIR).length;
  }

  /** Two saves of main.ts, at NOW and 10 s later, over a 1500-byte limit: the only version the trim may take is 10 s old. */
  async function onlyGraceLeft(): Promise<Harness> {
    const h = harness({ settings: limited(1500, 'oldestVersions') });
    h.fs.writeOutside(`${MARKER_DIR}/readme.md`, 'not a version\n');
    savedVersion(await save(h, SRC, 1000, 'a'));
    await h.core.whenIdle();
    h.now = NOW + 10 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'b'));
    await h.core.whenIdle();
    return h;
  }

  it('takes nothing and is not stuck when only versions in the grace are left to take', async () => {
    const h = await onlyGraceLeft();
    assert.deepEqual(
      { trims: h.trims, stuckWarnings: h.log.warnings.filter((line) => line.includes('only versions the trim keeps are left')), files: h.fs.filePaths(SRC_DIR) },
      { trims: [], stuckWarnings: [], files: [mainAt(NOW_STAMP), mainAt(stamp(2026, 12, 4, 12, 0, 10))] },
    );
  });

  it('logs one info line for a pass held back by the grace, over two saves', async () => {
    const h = await onlyGraceLeft();
    h.now = NOW + 20 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'c'));
    await h.core.whenIdle();
    assert.equal(removedNothingLines(h).length, 1, JSON.stringify(h.log.infos));
  });

  it('tries a pass held back by the grace again after HELD_BACK_RETRY_MS, not before', async () => {
    const h = await onlyGraceLeft();
    h.fs.clearCalls();
    h.now = NOW + 15 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'c'));
    await h.core.whenIdle();
    const early = passes(h);
    h.fs.clearCalls();
    h.now = NOW + 10 * SECOND + HELD_BACK_RETRY_MS + SECOND;
    savedVersion(await save(h, SRC, 1000, 'd'));
    await h.core.whenIdle();
    assert.deepEqual({ passAt15s: early > 0, passAfterRetry: passes(h) > 0 }, { passAt15s: false, passAfterRetry: true });
  });

  it('keeps a version saved 10 s before a Purge while the project stays over the limit', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions') });
    seed(h, mainAt(stamp(2026, 12, 1, 10)));
    savedVersion(await save(h, SRC));
    h.settings = { ...h.settings, ...limited(500, 'oldestVersions') };
    h.now = NOW + 10 * SECOND;
    await h.core.purge();
    await h.core.whenIdle();
    assert.equal(h.fs.isFile(mainAt(NOW_STAMP)), true, JSON.stringify(h.fs.filePaths(SRC_DIR)));
  });
});
