// HK-74: what the storage count of the metrics page reads, through the store's own census port. For each zip it reads
// the end record window, up to 65,557 bytes from the end (22 bytes of end record and up to 65,535 of comment), then the
// central directory. In a small zip that window is the whole file, stored data included. When the first entry the
// directory lists isn't at the start of the file, it also reads the first 4 bytes, to see whether an entry starts there.
// It reads nothing else, so no entry is extracted. The owners are the open projects and the shared `_external`.
import * as assert from 'node:assert/strict';
import { countHistory } from '../../../src/core/metrics/census';
import { zipLayout, type ZipItem } from '../archive/lockTestKit';
import type { ArchiveCall } from './fakeArchiveFiles';
import { type ArchiveHarness } from './helpers';
import { archived } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const ENTRY = 'src/main_20261201100000.ts';
const OTHER = 'src/other_20261201110000.ts';

/** The most bytes the reader takes from the end of a zip to find its end record: the record and the longest comment. */
const END_WINDOW = 22 + 0xffff;
/** The bytes read at the start of a zip whose first listed entry isn't there: one local header signature. */
const START_PROBE = 4;
const END_RECORD_LENGTH = 22;
/** The zip64 end locator the reader looks for right before the end record. */
const ZIP64_LOCATOR_LENGTH = 20;

/** A zip's bytes and where its central directory is. */
interface PlantedZip {
  readonly bytes: Uint8Array;
  readonly directoryOffset: number;
  readonly directorySize: number;
}

/** A stored zip of `items`, as the test kit builds it. */
function plainZip(items: readonly ZipItem[]): PlantedZip {
  const layout = zipLayout(items);
  return {
    bytes: layout.bytes,
    directoryOffset: layout.directoryOffset,
    directorySize: layout.bytes.length - END_RECORD_LENGTH - layout.directoryOffset,
  };
}

/**
 * A zip that holds the bytes of `dead` and then `live`, but whose directory lists only `live`: what retention leaves
 * when it drops the oldest entry. The first listed entry then starts past offset 0.
 */
function zipWithDeadFirstEntry(dead: ZipItem, live: ZipItem): PlantedZip {
  const both = zipLayout([dead, live]);
  const liveOffset = both.offsets[1];
  assert.ok(liveOffset !== undefined, 'setup: no offset for the live entry');
  const deadCentralLength = 46 + Buffer.byteLength(dead.name);
  const liveCentralLength = 46 + Buffer.byteLength(live.name);
  const liveCentral = both.bytes.slice(both.directoryOffset + deadCentralLength, both.directoryOffset + deadCentralLength + liveCentralLength);
  const end = new Uint8Array(END_RECORD_LENGTH);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, 1, true);
  view.setUint16(10, 1, true);
  view.setUint32(12, liveCentral.length, true);
  view.setUint32(16, both.directoryOffset, true);
  const bytes = new Uint8Array(both.directoryOffset + liveCentral.length + end.length);
  bytes.set(both.bytes.subarray(0, both.directoryOffset), 0);
  bytes.set(liveCentral, both.directoryOffset);
  bytes.set(end, both.directoryOffset + liveCentral.length);
  return { bytes, directoryOffset: both.directoryOffset, directorySize: liveCentral.length };
}

/** A harness whose alpha root holds `zip` as its one archive, written as another program would. */
function plantedHarness(zip: PlantedZip): ArchiveHarness {
  const h = archived();
  h.fs.writeOutside(ARCHIVE, zip.bytes);
  return h;
}

/** Counts the history through the store's census port, after clearing the archive port's call record. */
async function count(h: ArchiveHarness): Promise<NonNullable<Awaited<ReturnType<typeof countHistory>>>> {
  h.archive.files.clearCalls();
  const cancel = { cancelled: false };
  const result = await countHistory(h.core.censusSource().open(cancel), { cancel });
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

/**
 * The reads of `ranges` that aren't one of the reads the count may make of `zip`: exactly the end window, exactly the
 * central directory, exactly the first 4 bytes, exactly the 20 bytes before the end record where a zip64 locator would
 * sit, or anything after the directory (the end record). A read of an entry's local header or data is none of these,
 * wherever the entry sits.
 */
function unexpectedReads(ranges: readonly [number, number][], zip: PlantedZip): [number, number][] {
  const size = zip.bytes.length;
  const directoryEnd = zip.directoryOffset + zip.directorySize;
  const endRecord = size - END_RECORD_LENGTH;
  const exact: [number, number][] = [
    [Math.max(0, size - END_WINDOW), size],
    [zip.directoryOffset, directoryEnd],
    [0, START_PROBE],
    [endRecord - ZIP64_LOCATOR_LENGTH, endRecord],
  ];
  return ranges.filter(
    ([start, end]) => end > start && !exact.some(([from, to]) => start === from && end === to) && !(start >= directoryEnd && end <= size),
  );
}

describe('HK-74: what the storage count reads of a zip', () => {
  it('HK-74: reads a small zip whole as its end window, then its central directory, and nothing else', async () => {
    const zip = plainZip([{ name: ENTRY, data: 'version 1\n' }]);
    const h = plantedHarness(zip);
    assert.ok(zip.bytes.length < END_WINDOW, 'setup: the zip is not small');

    const result = await count(h);

    assert.equal(result.total.zippedVersions, 1);
    const ranges = readRanges(h);
    assert.ok(
      ranges.some(([start, end]) => start === 0 && end === zip.bytes.length),
      `no read took the whole small zip as its end window: ${JSON.stringify(ranges)}`,
    );
    assert.deepEqual(unexpectedReads(ranges, zip), []);
  });

  it('HK-74: reads only the last 65,557 bytes and the central directory of a bigger zip, no entry', async () => {
    const zip = plainZip([
      { name: ENTRY, data: 'x'.repeat(100_000) },
      { name: OTHER, data: 'other\n' },
    ]);
    const h = plantedHarness(zip);
    assert.ok(zip.bytes.length > END_WINDOW, 'setup: the zip is not bigger than the end window');

    const result = await count(h);

    assert.equal(result.total.zippedVersions, 2);
    assert.deepEqual(unexpectedReads(readRanges(h), zip), []);
  });

  it('HK-74: reads the first 4 bytes of a zip whose first listed entry is past its start, and no entry', async () => {
    const zip = zipWithDeadFirstEntry({ name: ENTRY, data: 'x'.repeat(100_000) }, { name: OTHER, data: 'other\n' });
    const h = plantedHarness(zip);

    const result = await count(h);

    assert.equal(result.total.zippedVersions, 1);
    const ranges = readRanges(h);
    assert.ok(
      ranges.some(([start, end]) => start === 0 && end === START_PROBE),
      `no read took the first 4 bytes: ${JSON.stringify(ranges)}`,
    );
    assert.deepEqual(unexpectedReads(ranges, zip), []);
  });

  it('HK-74 control: the read check reports a read of a local header with its data, even inside a small zip', () => {
    const zip = plainZip([{ name: ENTRY, data: 'version 1\n' }]);
    const entryRead: [number, number] = [0, 30 + ENTRY.length + 'version 1\n'.length];
    assert.deepEqual(unexpectedReads([entryRead], zip), [entryRead]);
  });

  it('HK-74 control: the read check reports a read of the data of an entry inside the end window of a bigger zip', () => {
    const zip = plainZip([
      { name: ENTRY, data: 'x'.repeat(100_000) },
      { name: OTHER, data: 'other\n' },
    ]);
    const otherData: [number, number] = [zip.directoryOffset - 'other\n'.length, zip.directoryOffset];
    assert.deepEqual(unexpectedReads([otherData], zip), [otherData]);
  });

  it('HK-74: changes nothing at the zip or its lock: no write, rename, link or delete', async () => {
    const h = plantedHarness(plainZip([{ name: ENTRY, data: 'version 1\n' }]));

    await count(h);

    assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
  });

  it('HK-74: counts the open projects and the shared _external, by name', async () => {
    const h = plantedHarness(plainZip([{ name: ENTRY, data: 'version 1\n' }]));

    const result = await count(h);

    assert.deepEqual(
      result.owners.map((owner) => owner.name),
      [...h.projects.map((project) => project.name), '_external'],
    );
  });
});
