// HK-51: what the project listing costs on a labeled month of 5,000 archived versions, cold and right after one append. The
// archive port's call record counts opens and stamps; a count of the steps of linear array searches stands for the
// directory searches by name, which no port call shows. Both must stay bounded, not grow with each label. The stamp, size
// and CRC-32 checks stay: a changed archive and a damaged sidecar entry are still noticed.
import * as assert from 'node:assert/strict';
import type { FileHistory } from '../../../src/model';
import { zipLayout, type ZipItem } from '../archive/lockTestKit';
import type { ArchiveCall } from './fakeArchiveFiles';
import { ALPHA, savedVersion, sidecarText, utf8, type ArchiveHarness } from './helpers';
import { archived } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const SRC = '/w/alpha/src/main.ts';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const META = '.meta.json';
const T1 = '20261201100000';

/** Versions in the month, each with its own sidecar entry. */
const COUNT = 5000;
/** Opens of the archive one listing may take, whatever the number of labels. */
const OPEN_LIMIT = 3;
/** Stamps of the archive (by path or of an open handle) one listing may take, whatever the number of labels. */
const STAMP_LIMIT = 6;
/**
 * Steps of linear array searches one listing may take per version: room for a few short scans per label (the boundary
 * guard's roots, the version kinds), far below a scan of the month's 10,000 directory entries per label.
 */
const SEARCH_STEPS_PER_VERSION = 100;

/** The entry name of version `i`: a file of its own in `src`. */
function entryOf(i: number): string {
  return `src/f${i}_${T1}.ts`;
}

/** The label of version `i`. */
function labelOf(i: number): string {
  return `label ${i}`;
}

/** The entries of a month of `count` versions, each followed by its sidecar entry with a checkpoint label. */
function labeledMonth(count: number): ZipItem[] {
  return Array.from({ length: count }, (_, i): ZipItem[] => [
    { name: entryOf(i), data: `version ${i}` },
    { name: entryOf(i) + META, data: sidecarText({ kind: 'checkpoint', note: labelOf(i) }) },
  ]).flat();
}

/** A harness whose alpha root holds the labeled month as one archive, written as another program would. */
function labeledHarness(): ArchiveHarness {
  const h = archived();
  h.archive.plant(ARCHIVE, labeledMonth(COUNT));
  return h;
}

/** The store's calls of `ops` on the archive since the record was last cleared. */
function archiveCalls(h: ArchiveHarness, ...ops: ArchiveCall['op'][]): ArchiveCall[] {
  return h.archive.files.callsOf(...ops).filter((call) => call.path === ARCHIVE);
}

/** Fails unless the listing shows every label of the month (and `extra` more versions), each with its own note. */
function assertLabelsListed(files: readonly FileHistory[], extra = 0): void {
  const versions = files.flatMap((file) => file.versions);
  assert.equal(versions.length, COUNT + extra, 'setup: the listing missed versions');
  const notes = new Set(versions.filter((version) => version.kind === 'checkpoint').map((version) => version.note));
  assert.equal(notes.size, COUNT, 'setup: the listing missed labels');
  assert.ok(notes.has(labelOf(0)) && notes.has(labelOf(COUNT - 1)), 'setup: the first or last label is missing');
}

/** A predicate as the array search methods take it. */
type Predicate = (value: unknown, index: number, array: readonly unknown[]) => unknown;
/** An array search method that calls a predicate once per element it looks at. */
type SearchMethod = (this: readonly unknown[], predicate: Predicate, thisArg?: unknown) => unknown;
/** The array methods that search by calling a predicate per element. */
const SEARCH_METHODS = ['find', 'findIndex', 'some', 'every', 'filter'] as const;

/**
 * Runs `work` and counts every element the array search methods looked at meanwhile (one per predicate call), restoring
 * the methods after. The work runs on fakes that never wait on a timer, so nothing else runs in between.
 */
async function countSearchSteps<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly steps: number }> {
  const methods = Array.prototype as unknown as Record<(typeof SEARCH_METHODS)[number], SearchMethod>;
  const originals = SEARCH_METHODS.map((name) => [name, methods[name]] as const);
  let steps = 0;
  for (const [name, original] of originals) {
    methods[name] = function (this: readonly unknown[], predicate: Predicate, thisArg?: unknown): unknown {
      return original.call(this, (value: unknown, index: number, array: readonly unknown[]) => {
        steps += 1;
        return predicate.call(thisArg, value, index, array);
      });
    };
  }
  try {
    const value = await work();
    return { value, steps };
  } finally {
    for (const [name, original] of originals) {
      methods[name] = original;
    }
  }
}

/** Lists the project once (cold), then appends one version through a save, as the listing after an append starts from. */
async function afterOneAppend(h: ArchiveHarness): Promise<void> {
  assertLabelsListed(await h.core.listFiles(ALPHA));
  savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('one more version') }));
  assert.equal((await h.archive.names(ARCHIVE))?.length, 2 * COUNT + 1, 'setup: the save did not append to the month');
  h.archive.files.clearCalls();
}

/**
 * How long one listing test of the 5,000-version month may take. Alone it takes 0.1 s on macOS and 0.2-0.6 s in Linux on
 * Node 22, but late in a full unit run on Node 22 the same test took up to 58 s, and over 60 s with other test
 * containers sharing the CPU: the fixture's cost grows with what ran before it in the process, while the counts it
 * checks stay the same. About three times the slowest pass seen.
 */
const LISTING_TEST_TIMEOUT_MS = 180_000;

describe('HK-51: the project listing of a labeled month of 5,000 versions', function () {
  this.timeout(LISTING_TEST_TIMEOUT_MS);

  it('HK-51: opens the archive a bounded number of times in a cold listing, not once per label', async () => {
    const h = labeledHarness();
    assertLabelsListed(await h.core.listFiles(ALPHA));
    const opens = archiveCalls(h, 'openRead', 'openWrite').length;
    assert.ok(opens <= OPEN_LIMIT, `the cold listing opened the archive ${opens} times`);
  });

  it('HK-51: stamps the archive a bounded number of times in a cold listing, not once per label', async () => {
    const h = labeledHarness();
    assertLabelsListed(await h.core.listFiles(ALPHA));
    const stamps = archiveCalls(h, 'stamp', 'fstat').length;
    assert.ok(stamps <= STAMP_LIMIT, `the cold listing stamped the archive ${stamps} times`);
  });

  it('HK-51: searches the directory in a bounded number of steps per label in a cold listing', async () => {
    const h = labeledHarness();
    const { value, steps } = await countSearchSteps(() => h.core.listFiles(ALPHA));
    assertLabelsListed(value);
    assert.ok(steps <= SEARCH_STEPS_PER_VERSION * COUNT, `the cold listing took ${steps} search steps for ${COUNT} labels`);
  });

  it('HK-51: opens the archive a bounded number of times in the listing after one append', async () => {
    const h = labeledHarness();
    await afterOneAppend(h);
    assertLabelsListed(await h.core.listFiles(ALPHA), 1);
    const opens = archiveCalls(h, 'openRead', 'openWrite').length;
    assert.ok(opens <= OPEN_LIMIT, `the listing after one append opened the archive ${opens} times`);
  });

  it('HK-51: stamps the archive a bounded number of times in the listing after one append', async () => {
    const h = labeledHarness();
    await afterOneAppend(h);
    assertLabelsListed(await h.core.listFiles(ALPHA), 1);
    const stamps = archiveCalls(h, 'stamp', 'fstat').length;
    assert.ok(stamps <= STAMP_LIMIT, `the listing after one append stamped the archive ${stamps} times`);
  });

  it('HK-51: searches the directory in a bounded number of steps per label in the listing after one append', async () => {
    const h = labeledHarness();
    await afterOneAppend(h);
    const { value, steps } = await countSearchSteps(() => h.core.listFiles(ALPHA));
    assertLabelsListed(value, 1);
    assert.ok(steps <= SEARCH_STEPS_PER_VERSION * (COUNT + 1), `the listing after one append took ${steps} search steps for ${COUNT + 1} versions`);
  });
});

describe('HK-51: a listing still notices what changed in the archive', () => {
  /** A month of two versions; the first one's label is `note`. */
  function smallMonth(note: string): ZipItem[] {
    return [
      { name: entryOf(0), data: 'version 0' },
      { name: entryOf(0) + META, data: sidecarText({ kind: 'checkpoint', note }) },
      { name: entryOf(1), data: 'version 1' },
      { name: entryOf(1) + META, data: sidecarText({ kind: 'checkpoint', note: labelOf(1) }) },
    ];
  }

  /** The note the project listing shows for version 0. */
  async function noteOfFirst(h: ArchiveHarness): Promise<string | undefined> {
    const versions = (await h.core.listFiles(ALPHA)).flatMap((file) => file.versions);
    return versions.find((version) => version.versionPath === `${ARCHIVE}/${entryOf(0)}`)?.note;
  }

  it('HK-51: lists the label another program wrote into the archive after the first listing', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, smallMonth(labelOf(0)));
    assert.equal(await noteOfFirst(h), labelOf(0), 'setup: the first listing shows another label');
    h.archive.plant(ARCHIVE, smallMonth('a label written later'));
    assert.equal(await noteOfFirst(h), 'a label written later');
  });

  it('HK-51: lists a version whose sidecar entry fails its CRC-32 with the default label', async () => {
    const h = archived();
    const items = smallMonth(labelOf(0));
    const layout = zipLayout(items);
    const [, sidecarOffset] = layout.offsets;
    assert.ok(sidecarOffset !== undefined, 'setup: the sidecar entry has no offset');
    // The first byte of the sidecar's data, `{`, becomes `[`: same size, another CRC-32.
    const firstDataByte = sidecarOffset + 30 + utf8(entryOf(0) + META).byteLength;
    const bytes = new Uint8Array(layout.bytes);
    assert.equal(bytes[firstDataByte], '{'.charCodeAt(0), 'setup: the sidecar data does not start where expected');
    bytes[firstDataByte] = '['.charCodeAt(0);
    h.fs.writeOutside(ARCHIVE, bytes);
    const versions = (await h.core.listFiles(ALPHA)).flatMap((file) => file.versions);
    const first = versions.find((version) => version.versionPath === `${ARCHIVE}/${entryOf(0)}`);
    assert.equal(first?.kind, 'save');
    assert.equal(first?.note, undefined);
  });
});
