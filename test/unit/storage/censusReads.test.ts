// HK-74: what the storage count of the metrics page reads, through the store's own census port. For each zip it reads
// the end record window, up to 65,557 bytes from the end (22 bytes of end record and up to 65,535 of comment), then the
// central directory. In a small zip that window is the whole file, stored data included. In a bigger one nothing
// before the window is read, so no entry is extracted. The owners are the open projects and the shared `_external`.
import * as assert from 'node:assert/strict';
import { countHistory } from '../../../src/core/metrics/census';
import { zipLayout, type ZipItem, type ZipLayout } from '../archive/lockTestKit';
import type { ArchiveCall } from './fakeArchiveFiles';
import { type ArchiveHarness } from './helpers';
import { archived } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const ENTRY = 'src/main_20261201100000.ts';

/** The most bytes the reader takes from the end of a zip to find its end record: the record and the longest comment. */
const END_WINDOW = 22 + 0xffff;

/** A harness whose alpha root holds one zip of `items`, written as another program would, and that zip's layout. */
function plantedHarness(items: readonly ZipItem[]): { h: ArchiveHarness; layout: ZipLayout } {
  const h = archived();
  const layout = zipLayout(items);
  h.archive.plant(ARCHIVE, items);
  return { h, layout };
}

/** Counts the history through the store's census port, after clearing the archive port's call record. */
async function count(h: ArchiveHarness): Promise<NonNullable<Awaited<ReturnType<typeof countHistory>>>> {
  h.archive.files.clearCalls();
  const result = await countHistory(h.core.censusPort(), { cancel: { cancelled: false } });
  assert.ok(result, 'the count was cancelled');
  return result;
}

/** The reads of the zip, as `[start, end)` byte ranges in the order they were made. */
function readRanges(h: ArchiveHarness): [number, number][] {
  return h.archive.files
    .callsOf('read')
    .filter((call: ArchiveCall) => call.path === ARCHIVE)
    .map((call) => [call.position ?? 0, (call.position ?? 0) + (call.length ?? 0)]);
}

/** The ranges of `ranges` that aren't inside one of `allowed`. */
function outside(ranges: readonly [number, number][], allowed: readonly [number, number][]): [number, number][] {
  return ranges.filter(([start, end]) => end > start && !allowed.some(([from, to]) => start >= from && end <= to));
}

describe('HK-74: what the storage count reads of a zip', () => {
  it('HK-74: reads a small zip whole as its end window, then its central directory, and nothing else', async () => {
    const { h, layout } = plantedHarness([{ name: ENTRY, data: 'version 1\n' }]);
    const size = layout.bytes.length;
    assert.ok(size < END_WINDOW, 'setup: the zip is not small');

    const result = await count(h);

    assert.equal(result.total.zippedVersions, 1);
    const ranges = readRanges(h);
    assert.ok(
      ranges.some(([start, end]) => start === 0 && end === size),
      `no read took the whole small zip as its end window: ${JSON.stringify(ranges)}`,
    );
    assert.deepEqual(outside(ranges, [[0, size]]), []);
  });

  it('HK-74: reads only the last 65,557 bytes and the central directory of a bigger zip, never its first entry', async () => {
    const data = 'x'.repeat(100_000);
    const { h, layout } = plantedHarness([
      { name: ENTRY, data },
      { name: 'src/other_20261201110000.ts', data: 'other\n' },
    ]);
    const size = layout.bytes.length;
    const windowStart = size - END_WINDOW;
    const firstEntryEnd = layout.offsets[1] ?? layout.directoryOffset;
    assert.ok(windowStart > 0 && windowStart < firstEntryEnd, 'setup: the end window does not start inside the first entry');

    const result = await count(h);

    assert.equal(result.total.zippedVersions, 2);
    const ranges = readRanges(h);
    assert.deepEqual(outside(ranges, [[windowStart, size]]), [], 'a read fell before the end window, into the first entry');
  });

  it('HK-74 control: the range check reports a read of the first local header of a bigger zip', () => {
    assert.deepEqual(outside([[0, 30]], [[34_443, 100_000]]), [[0, 30]]);
  });

  it('HK-74: changes nothing at the zip or its lock: no write, rename, link or delete', async () => {
    const { h } = plantedHarness([{ name: ENTRY, data: 'version 1\n' }]);

    await count(h);

    assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
  });

  it('HK-74: counts the open projects and the shared _external, nothing else', async () => {
    const { h } = plantedHarness([{ name: ENTRY, data: 'version 1\n' }]);

    const result = await count(h);

    assert.deepEqual(
      result.owners.map((owner) => owner.name),
      [...h.projects.map((project) => project.name), '_external'],
    );
  });
});
