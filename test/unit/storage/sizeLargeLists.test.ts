// HK-86: the size trim handles lists of any length. A file with 200,000 versions goes through the pick under oldestFiles,
// and a trim that removes 150,000 archived versions of a project spread over five parts of a month still counts,
// reports and names what it removed. Lists that long are passed to no function as spread arguments, which overflow the
// stack (a RangeError) at about 120,000.
import * as assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { selectSizeTrim, type SizedVersion } from '../../../src/core/storage/sizeTrim';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { NOW, NOW_STAMP, harness, savedVersion, stamp } from './helpers';
import { ROOT, SRC, limited, mainAt, save } from './sizeKit';

describe('selectSizeTrim with one file of 200,000 versions (HK-86)', () => {
  const COUNT = 200_000;
  const TAKE = 150_000;

  /** The one file's versions, one byte each, a second apart: the version at `index` is the index-th oldest. */
  function versions(): SizedVersion[] {
    const all: SizedVersion[] = [];
    for (let index = 0; index < COUNT; index++) {
      all.push({ version: { sourcePath: SRC, versionPath: `/v/${String(index).padStart(6, '0')}`, timestamp: '00000000000000', time: NOW - (COUNT - index) * 1000, kind: 'save' }, bytes: 1 });
    }
    return all;
  }

  it('picks all 200,000 under oldestFiles, which takes a file whole, oldest first', () => {
    const all = versions();
    let pick: ReturnType<typeof selectSizeTrim> | undefined;
    try {
      pick = selectSizeTrim([{ sourcePath: SRC, versions: all }], 'oldestFiles', TAKE);
    } catch (error) {
      assert.fail(`the pick threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
    assert.deepEqual(
      { count: pick.drop.length, first: pick.drop[0]?.versionPath, last: pick.drop[COUNT - 1]?.versionPath, stuck: pick.stuck },
      { count: COUNT, first: '/v/000000', last: `/v/${String(COUNT - 1).padStart(6, '0')}`, stuck: false },
    );
  });
});

/** Whether both spreads a trim could make of `count` items, `push(...items)` and `Math.min(...numbers)`, overflow the stack here. */
function spreadsOverflow(count: number): boolean {
  const numbers = new Array<number>(count).fill(0);
  const throwsRangeError = (spread: () => void): boolean => {
    try {
      spread();
      return false;
    } catch (error) {
      return error instanceof RangeError;
    }
  };
  return throwsRangeError(() => [0].push(...numbers)) && throwsRangeError(() => Math.min(...numbers));
}

describe('HistoryCore: a size trim that removes 150,000 archived versions across five parts (HK-86)', function () {
  this.timeout(180_000);

  /**
   * 1000 files, 150 versions each, a minute apart on Nov 1: 150,000 entries, 30,000 per part (the write cap of a part).
   * A spread of that many arguments overflows Node's default stack (about 120,000 here); the setup checks that it still does.
   */
  const FILES = 1000;
  const STAMPS = 150;
  const PER_PART = 30_000;
  const PARTS = 5;
  /** Under the 1000 bytes of the saved main.ts, which the trim keeps: every archived version must go. */
  const LIMIT = 1000;

  /** The month's part `part` (1-based). */
  function partPath(part: number): string {
    return part === 1 ? `${ROOT}/history-2026-11.zip` : `${ROOT}/history-2026-11.${part}.zip`;
  }

  /** The source file of the k-th file. */
  function sourceOf(file: number): string {
    return `/w/alpha/pkg/f${file}.ts`;
  }

  it('counts, reports and names to the view every version it removed, and keeps the version just written', async () => {
    assert.equal(spreadsOverflow(FILES * STAMPS), true, `setup: a spread of ${FILES * STAMPS} items doesn't overflow the stack here; raise STAMPS`);
    const setupStart = performance.now();
    const h = harness({ settings: limited(LIMIT, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    let items: ZipItem[] = [];
    let part = 1;
    for (let time = 0; time < STAMPS; time++) {
      const timestamp = stamp(2026, 11, 1, Math.floor(time / 60), time % 60, 0);
      for (let file = 0; file < FILES; file++) {
        items.push({ name: `pkg/f${file}_${timestamp}.ts`, data: 'x' });
        if (items.length === PER_PART) {
          h.fs.writeOutside(partPath(part), zipBytes(items));
          items = [];
          part += 1;
        }
      }
    }
    assert.equal(part - 1, PARTS, `setup: not ${PARTS} parts`);
    const trimStart = performance.now();
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    // Where the test's time goes, for tuning it: building the zips (in memory, on the fake disk) against the save and trim.
    console.log(`      HK-86 core test: building the ${PARTS} zips ${(trimStart - setupStart).toFixed(0)} ms, save and trim ${(performance.now() - trimStart).toFixed(0)} ms`);
    const last = h.changes[h.changes.length - 1];
    assert.deepEqual(
      {
        removed: h.trims.map((trim) => trim.removed),
        files: h.fs.filePaths(ROOT),
        sources: [...(last?.sourcePaths ?? [])].sort(),
      },
      {
        removed: [FILES * STAMPS],
        files: [mainAt(NOW_STAMP)],
        sources: Array.from({ length: FILES }, (_, file) => sourceOf(file)).sort(),
      },
      `warnings: ${JSON.stringify(h.log.warnings)}`,
    );
  });
});
