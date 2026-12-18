// HK-86: the size trim handles lists of any length. A file with 200,000 versions goes through the pick under oldestFiles,
// and a trim that removes 210,000 archived versions of a project spread over seven parts of a month still counts,
// reports and names what it removed. Lists that long are passed to no function as spread arguments, which overflow the
// stack (a RangeError) long before that.
import * as assert from 'node:assert/strict';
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

  it('picks the 150,000 oldest under oldestFiles', () => {
    const all = versions();
    let pick: ReturnType<typeof selectSizeTrim> | undefined;
    try {
      pick = selectSizeTrim([{ sourcePath: SRC, versions: all }], 'oldestFiles', TAKE);
    } catch (error) {
      assert.fail(`the pick threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
    assert.deepEqual(
      { count: pick.drop.length, first: pick.drop[0]?.versionPath, last: pick.drop[TAKE - 1]?.versionPath, stuck: pick.stuck },
      { count: TAKE, first: '/v/000000', last: `/v/${String(TAKE - 1).padStart(6, '0')}`, stuck: false },
    );
  });
});

describe('HistoryCore: a size trim that removes 210,000 archived versions across seven parts (HK-86)', function () {
  this.timeout(180_000);

  /** 1000 files, 210 versions each, a minute apart on Nov 1: 210,000 entries, 30,000 per part (the write cap of a part). */
  const FILES = 1000;
  const STAMPS = 210;
  const PER_PART = 30_000;

  /** The month's part `part` (1-based). */
  function partPath(part: number): string {
    return part === 1 ? `${ROOT}/history-2026-11.zip` : `${ROOT}/history-2026-11.${part}.zip`;
  }

  /** The source file of the k-th file. */
  function sourceOf(file: number): string {
    return `/w/alpha/pkg/f${file}.ts`;
  }

  it('counts, reports and names to the view every version it removed, and keeps the version just written', async () => {
    const h = harness({ settings: limited(2000, 'oldestVersions', { storageArchive: 'off' }), archive: true });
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
    assert.equal(part - 1, 7, 'setup: not seven parts');
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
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
