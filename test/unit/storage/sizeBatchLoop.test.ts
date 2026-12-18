// Review of the size trim's batch loop (N1, N4). N1: a plain batch whose versions another program removed before the trim
// came to them frees nothing, but the pass goes on: the next fresh measure and pick still take the project to its target.
// N4: a size trim whose size lock is lost after its first batch runs no batch without the lock. It tries once to take the
// lock again: when another host broke it and holds it, the pass ends there; when the heartbeat found it gone, it takes it
// a second time, measures and picks afresh before it removes anything more.
import * as assert from 'node:assert/strict';
import { lockPathOf } from '../../../src/core/archive/names';
import * as historySize from '../../../src/core/storage/historySize';
import { ARCHIVE_HOST, harness, stamp, type ArchiveHarness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { NOVEMBER, ROOT, limited, mainAt, noise, utilAt } from './sizeKit';

/** main.ts at Dec 3: the newest version, the only one the trims here keep. */
const KEEPER = mainAt(stamp(2026, 12, 3, 10));
/** A limit whose target, 1045 bytes, the keeper alone fits under. */
const KEEPER_LIMIT = 1100;

describe('HistoryCore: a plain batch of the size trim that another program removed first (N1)', () => {
  const OLDEST_PLAIN = mainAt(stamp(2026, 11, 5, 10));
  const ARCHIVED = 'src/main_20261110100000.ts';
  const LATER_PLAIN = utilAt(stamp(2026, 11, 15, 10));

  /**
   * main.ts at Nov 5 (plain), main.ts at Nov 10 (in November's zip), util.ts at Nov 15 (plain) and the keeper, 1000 bytes
   * each, under KEEPER_LIMIT: Purge picks the first three, in three batches by container. Another program removes the
   * first, a batch of its own, just before the trim deletes it.
   */
  async function purgeWithFirstBatchGone(): Promise<ArchiveHarness> {
    const h = harness({ settings: limited(KEEPER_LIMIT, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    h.fs.writeOutside(OLDEST_PLAIN, noise(1, 1000));
    h.archive.plant(NOVEMBER, [{ name: ARCHIVED, data: noise(2, 1000) }]);
    h.fs.writeOutside(LATER_PLAIN, noise(3, 1000));
    h.fs.writeOutside(KEEPER, noise(4, 1000));
    h.fs.onNext(['deleteFile', 'rename'], (call) => call.path === OLDEST_PLAIN, () => h.fs.deleteOutside(OLDEST_PLAIN));
    await h.core.purge();
    return h;
  }

  it('goes on to the next pick and removes the archived version and the later plain one', async () => {
    const h = await purgeWithFirstBatchGone();
    assert.deepEqual(
      { archived: (await h.archive.names(NOVEMBER))?.includes(ARCHIVED) === true, laterPlain: h.fs.isFile(LATER_PLAIN) },
      { archived: false, laterPlain: false },
      JSON.stringify(h.fs.filePaths(ROOT)),
    );
  });

  it('keeps the newest version (control)', async () => {
    const h = await purgeWithFirstBatchGone();
    assert.equal(h.fs.isFile(KEEPER), true);
  });
});

describe('HistoryCore: a size trim whose size lock is lost after its first batch (N4)', () => {
  const ARCHIVED = ['src/main_20261110100000.ts', 'lib/util_20261111100000.ts'];
  const PLAIN = [mainAt(stamp(2026, 12, 1, 10)), utilAt(stamp(2026, 12, 2, 10))];

  /** What happened during the Purge, in order: the loss, each create of the size lock, each size measure, each plain removal. */
  type Happening = 'lost' | 'lock' | 'measure' | 'remove';

  /**
   * Two versions in November's zip, the oldest, then two plain ones and the keeper, 1000 bytes each, under KEEPER_LIMIT:
   * Purge picks the four, the zip first. When the first batch lets go of the zip's lock, `lose` runs on the size lock,
   * and the archive clock moves past a heartbeat, so the trim's heartbeat looks at it. Records the happenings in order.
   */
  async function purgeLosingTheLock(lose: (h: ArchiveHarness, lockPath: string) => void): Promise<{ readonly h: ArchiveHarness; readonly happenings: readonly Happening[] }> {
    const h = harness({ settings: limited(KEEPER_LIMIT, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    h.archive.plant(
      NOVEMBER,
      ARCHIVED.map((name, index) => ({ name, data: noise(index + 1, 1000) })),
    );
    PLAIN.forEach((versionPath, index) => h.fs.writeOutside(versionPath, noise(index + 3, 1000)));
    h.fs.writeOutside(KEEPER, noise(5, 1000));
    const happenings: Happening[] = [];
    let lost = false;
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (call.op === 'createExclusive' && call.path === sizeLockPath(ROOT)) {
        happenings.push('lock');
      }
      // Only inside the trim: while the size lock is there, the zip lock let go is the first batch's.
      if (!lost && call.op === 'rename' && call.path === lockPathOf(NOVEMBER) && h.fs.isFile(sizeLockPath(ROOT))) {
        lost = true;
        happenings.push('lost');
        lose(h, sizeLockPath(ROOT));
        h.archive.clock.advance((h.archive.tunables.heartbeatMs ?? 0) + 1);
      }
      await previous?.(call);
    };
    const deleteFile = h.fs.deleteFile.bind(h.fs);
    h.fs.deleteFile = async (filePath: string) => {
      if (PLAIN.includes(filePath)) {
        happenings.push('remove');
      }
      return deleteFile(filePath);
    };
    const rename = h.fs.rename.bind(h.fs);
    h.fs.rename = async (fromPath: string, toPath: string, overwrite?: boolean) => {
      if (PLAIN.includes(fromPath)) {
        happenings.push('remove');
      }
      return rename(fromPath, toPath, overwrite);
    };
    const sizeModule = historySize as { measureRootSizes: typeof historySize.measureRootSizes };
    const measure = sizeModule.measureRootSizes;
    sizeModule.measureRootSizes = (...args) => {
      happenings.push('measure');
      return measure(...args);
    };
    try {
      await h.core.purge();
    } finally {
      sizeModule.measureRootSizes = measure;
    }
    assert.equal(lost, true, 'setup: the first batch never let go of the zip lock');
    return { h, happenings };
  }

  /** Another host breaks the size lock as stale and takes it: its own owner in the file, fresh. */
  function brokenByAnotherHost(h: ArchiveHarness, lockPath: string): void {
    h.fs.writeOutside(lockPath, JSON.stringify({ pid: 777, host: `${ARCHIVE_HOST}-other`, token: '00000000000000ee', time: h.archive.clock.time }));
    h.archive.files.setMtime(lockPath, h.archive.clock.time);
  }

  /** The size lock file is gone. */
  function gone(h: ArchiveHarness, lockPath: string): void {
    h.fs.deleteOutside(lockPath);
  }

  it('runs no further batch when another host broke the lock: the plain versions stay', async () => {
    const { h } = await purgeLosingTheLock(brokenByAnotherHost);
    assert.deepEqual(PLAIN.filter((versionPath) => h.fs.isFile(versionPath)), PLAIN);
  });

  it('removes nothing between the loss and taking the lock again, takes it a second time and measures afresh when the heartbeat finds it gone', async () => {
    const { happenings } = await purgeLosingTheLock(gone);
    const after = happenings.slice(happenings.indexOf('lost') + 1);
    const retake = after.indexOf('lock');
    const firstRemoval = after.indexOf('remove');
    const freshMeasure = retake < 0 ? -1 : after.indexOf('measure', retake + 1);
    assert.deepEqual(
      {
        locks: happenings.filter((happening) => happening === 'lock').length,
        removedBeforeRetake: firstRemoval >= 0 && (retake < 0 || firstRemoval < retake),
        measuredAfterRetakeBeforeRemoving: freshMeasure > retake && (firstRemoval < 0 || freshMeasure < firstRemoval),
      },
      { locks: 2, removedBeforeRetake: false, measuredAfterRetakeBeforeRemoving: true },
      JSON.stringify(happenings),
    );
  });

  it('removed the versions of the first batch before it lost the lock (control)', async () => {
    const { h } = await purgeLosingTheLock(gone);
    const left = (await h.archive.names(NOVEMBER)) ?? [];
    assert.deepEqual(ARCHIVED.filter((name) => left.includes(name)), []);
  });
});
