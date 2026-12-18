// HK-78: a size trim whose removal fails part way keeps the count of what it already removed. Purge of four plain
// versions and a background trim after a save, each with an ordinary file system error (EIO) on the second removal:
// what went is counted, reported and named to the view, the error is logged, and what wasn't reached stays. A picked plain
// version another program removed before the trim came to it is no removal of the trim: not counted, reported or named.
import * as assert from 'node:assert/strict';
import type { HistoryChange } from '../../../src/contracts';
import { NOW_STAMP, harness, savedVersion, stamp, type Harness } from './helpers';
import { LIB, ROOT, SRC, limited, mainAt, save, seed, utilAt } from './sizeKit';

const U1 = stamp(2026, 12, 1, 9);
const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);
const M4 = stamp(2026, 12, 3, 12);

/**
 * Makes the removal of `versionPath` fail once with a plain EIO error, whichever way the store removes a plain version: a
 * delete by its name, or a claim that renames it aside first.
 */
function failRemovalOf(h: Harness, versionPath: string): void {
  h.fs.failNext('deleteFile', (call) => call.path === versionPath);
  h.fs.failNext('rename', (call) => call.path === versionPath);
}

/** Whether `change` refreshes `sourcePath` in the view: a whole refresh, or one that names it. */
function refreshes(change: HistoryChange, sourcePath: string): boolean {
  return change.sourcePaths === undefined || change.sourcePaths.includes(sourcePath);
}

describe('HistoryCore: a Purge whose size trim fails on its second removal (HK-78)', () => {
  /** main.ts at M1..M4, 1000 bytes each, under a 500-byte limit: the size trim of Purge takes all four, oldest first. */
  async function purgeFailingOnSecond(): Promise<{ readonly h: Harness; readonly purged: number }> {
    const h = harness({ settings: limited(500) });
    for (const timestamp of [M1, M2, M3, M4]) {
      seed(h, mainAt(timestamp));
    }
    failRemovalOf(h, mainAt(M2));
    const purged = await h.core.purge();
    return { h, purged };
  }

  it('reports the one version it removed before the failure', async () => {
    const { purged } = await purgeFailingOnSecond();
    assert.equal(purged, 1);
  });

  it('tells the view about the source of the version it removed', async () => {
    const { h } = await purgeFailingOnSecond();
    assert.ok(
      h.changes.some((change) => refreshes(change, SRC)),
      `no change refreshes ${SRC}: ${JSON.stringify(h.changes)}`,
    );
  });

  it('logs the error of the removal that failed', async () => {
    const { h } = await purgeFailingOnSecond();
    const lines = [...h.log.warnings, ...h.log.errors];
    assert.ok(
      lines.some((line) => line.includes('EIO')),
      `no warning or error names the failure: ${JSON.stringify(lines)}`,
    );
  });

  it('keeps the version whose removal failed and the two after it', async () => {
    const { h } = await purgeFailingOnSecond();
    assert.deepEqual(h.fs.filePaths(ROOT), [mainAt(M2), mainAt(M3), mainAt(M4)]);
  });
});

describe('HistoryCore: a background size trim that fails on its second removal (HK-78)', () => {
  const WRITTEN = mainAt(NOW_STAMP);

  /**
   * util.ts at U1 and main.ts at M1..M3, 1000 bytes each, and a save of main.ts over a 2000-byte limit: the trim takes the
   * four seeded versions, oldest first, util.ts at U1 first. The removal of main.ts at M1, the second, fails. Gives the
   * changes the core reported after the save's own.
   */
  async function trimFailingOnSecond(): Promise<{ readonly h: Harness; readonly changesAfterSave: HistoryChange[] }> {
    const h = harness({ settings: limited(2000) });
    seed(h, utilAt(U1));
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
    }
    failRemovalOf(h, mainAt(M1));
    savedVersion(await save(h, SRC));
    const before = h.changes.length;
    await h.core.whenIdle();
    return { h, changesAfterSave: h.changes.slice(before) };
  }

  it('reports a trim of one version', async () => {
    const { h } = await trimFailingOnSecond();
    assert.deepEqual(
      h.trims.map((trim) => trim.removed),
      [1],
      `warnings: ${JSON.stringify(h.log.warnings)}`,
    );
  });

  it('says one version in the info line of the trim', async () => {
    const { h } = await trimFailingOnSecond();
    const trimmed = h.log.infos.filter((line) => line.startsWith('Trimmed the history of alpha'));
    assert.equal(trimmed.length, 1, `info lines: ${JSON.stringify(h.log.infos)}`);
    assert.match(trimmed[0] ?? '', /removed 1 version\(s\)/);
  });

  it('names only the source of the version that went to the view, util.ts', async () => {
    const { changesAfterSave } = await trimFailingOnSecond();
    assert.deepEqual(changesAfterSave, [{ sourcePaths: [LIB] }]);
  });

  it('logs the error of the removal that failed', async () => {
    const { h } = await trimFailingOnSecond();
    const lines = [...h.log.warnings, ...h.log.errors];
    assert.ok(
      lines.some((line) => line.includes('EIO')),
      `no warning or error names the failure: ${JSON.stringify(lines)}`,
    );
  });

  it('keeps the version whose removal failed, the ones after it and the version just written', async () => {
    const { h } = await trimFailingOnSecond();
    assert.deepEqual(h.fs.filePaths(ROOT), [mainAt(M1), mainAt(M2), mainAt(M3), WRITTEN].sort());
  });
});

/**
 * Removes `versionPath` as another program would, right before the store's first delete or rename of it: the trim picked
 * it, and it is gone when the trim comes to remove it.
 */
function goneBeforeRemoval(h: Harness, versionPath: string): void {
  h.fs.onNext(['deleteFile', 'rename'], (call) => call.path === versionPath, () => h.fs.deleteOutside(versionPath));
}

describe('HistoryCore: a background size trim whose picked version another program removed first (HK-78)', () => {
  const WRITTEN = mainAt(NOW_STAMP);

  /**
   * util.ts at U1 and main.ts at M1 and M2, 1000 bytes each, and a save of main.ts over a 2500-byte limit: the trim picks
   * util.ts at U1 and main.ts at M1, the two oldest, and with M1 gone the project is under the target without another
   * pick. Another program removes main.ts at M1 just before the trim does. Gives the changes reported after the save's own.
   */
  async function trimWithOneGone(): Promise<{ readonly h: Harness; readonly changesAfterSave: HistoryChange[] }> {
    const h = harness({ settings: limited(2500) });
    seed(h, utilAt(U1));
    seed(h, mainAt(M1));
    seed(h, mainAt(M2));
    goneBeforeRemoval(h, mainAt(M1));
    savedVersion(await save(h, SRC));
    const before = h.changes.length;
    await h.core.whenIdle();
    return { h, changesAfterSave: h.changes.slice(before) };
  }

  it('reports a trim of one version, leaving out the one already gone', async () => {
    const { h } = await trimWithOneGone();
    assert.deepEqual(
      h.trims.map((trim) => trim.removed),
      [1],
      `files: ${JSON.stringify(h.fs.filePaths(ROOT))}, warnings: ${JSON.stringify(h.log.warnings)}`,
    );
  });

  it('says one version in the info line of the trim', async () => {
    const { h } = await trimWithOneGone();
    const trimmed = h.log.infos.filter((line) => line.startsWith('Trimmed the history of alpha'));
    assert.equal(trimmed.length, 1, `info lines: ${JSON.stringify(h.log.infos)}`);
    assert.match(trimmed[0] ?? '', /removed 1 version\(s\)/);
  });

  it('names only the source of the version it removed to the view, util.ts', async () => {
    const { changesAfterSave } = await trimWithOneGone();
    assert.deepEqual(changesAfterSave, [{ sourcePaths: [LIB] }]);
  });

  it('keeps the other version and the version just written (control)', async () => {
    const { h } = await trimWithOneGone();
    assert.deepEqual(h.fs.filePaths(ROOT), [mainAt(M2), WRITTEN].sort());
  });
});

describe('HistoryCore: a Purge whose picked version another program removed first (HK-78)', () => {
  /**
   * main.ts at M1..M3, 1000 bytes each, under a 1500-byte limit: the size trim of Purge picks M1 and M2, and with M1 gone
   * the project is under the target without another pick. Another program removes M1 just before the trim does.
   */
  async function purgeWithOneGone(): Promise<{ readonly h: Harness; readonly purged: number }> {
    const h = harness({ settings: limited(1500) });
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
    }
    goneBeforeRemoval(h, mainAt(M1));
    const purged = await h.core.purge();
    return { h, purged };
  }

  it('reports the one version it removed, leaving out the one already gone', async () => {
    const { h, purged } = await purgeWithOneGone();
    assert.equal(purged, 1, `files: ${JSON.stringify(h.fs.filePaths(ROOT))}`);
  });

  it('keeps the newest version (control)', async () => {
    const { h } = await purgeWithOneGone();
    assert.deepEqual(h.fs.filePaths(ROOT), [mainAt(M3)]);
  });
});
