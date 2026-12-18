// Review of 882c7d7, row "OT fix": a removal looks for the plain copy of an archived version only for the rows the listing
// folded a copy into. Before, every archived row that went cost a look at its twin path (a stat behind the boundary guard,
// which resolves the path's real path first): 0.78 ms a row on a real disk, 15 s of a 20 s Purge. So the looks at twin
// paths don't grow with the archived rows any more, in a size trim a save sets off, in a Purge's size part and in its age
// step. A copy the listing never saw (written after it, in a gap between batches) is no twin to the index: it may only be
// kept, never deleted, while its row still goes. Folded copies still go with their rows.
import * as assert from 'node:assert/strict';
import { lockPathOf } from '../../../src/core/archive/names';
import { TRIM_TARGET_RATIO } from '../../../src/core/storage/sizeTrim';
import type { ZipItem } from '../archive/lockTestKit';
import { ALPHA, harness, sidecarText, stamp, type ArchiveHarness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { LIB, NOVEMBER, ROOT, limited, mainAt, noise, save } from './sizeKit';

const META = '.meta.json';
const OCTOBER = `${ROOT}/history-2026-10.zip`;
/** The newest plain version in the scenes: the trim reaches it last. */
const KEEPER = mainAt(stamp(2026, 12, 3, 10));
/** Rows in the smaller root of the call count; the larger one has four times as many. */
const ROWS = 10;
/** Our layout: a local header of 30 bytes and a central record of 46, each with the name and a 9-byte extra. */
const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const OUR_EXTRA = 9;

/** What one entry of our layout takes in the zip, its local part and its central record, for data stored raw. */
function entryBytes(name: string, dataBytes: number): number {
  const nameLength = Buffer.byteLength(name, 'utf8');
  return LOCAL_HEADER + nameLength + OUR_EXTRA + dataBytes + CENTRAL_HEADER + nameLength + OUR_EXTRA;
}

/** `count` archived versions of three files, a second apart from Nov 2 10:00, 100 bytes each, none with a plain copy. */
function rowsWithoutCopies(count: number): ZipItem[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `src/f${index % 3}_${stamp(2026, 11, 2, 10, Math.floor(index / 60), index % 60)}.ts`,
    data: noise(index + 1, 100),
  }));
}

/** The twin paths of `items`: where a plain copy of each version, and its sidecar, would be. */
function twinPathsOf(items: readonly ZipItem[]): Set<string> {
  return new Set(items.flatMap((item) => [`${ROOT}/${item.name}`, `${ROOT}/${item.name}${META}`]));
}

/** The stats and real path lookups the core made on `paths` since the calls were cleared. */
function looksAt(h: ArchiveHarness, paths: ReadonlySet<string>): number {
  return h.fs.callsOf('stat', 'realPath').filter((call) => paths.has(call.path)).length;
}

/**
 * November's zip with `count` rows that have no plain copies, under `settings`, then `run` (which takes
 * every row) with the calls cleared first. Gives the looks at the rows' twin paths during `run`.
 */
async function twinLooks(count: number, settings: ReturnType<typeof limited>, run: (h: ArchiveHarness) => Promise<void>): Promise<number> {
  const h = harness({ settings, archive: true });
  const items = rowsWithoutCopies(count);
  h.archive.plant(NOVEMBER, items);
  h.fs.clearCalls();
  await run(h);
  const left = (await h.archive.names(NOVEMBER)) ?? [];
  assert.deepEqual(left, [], `setup: ${left.length} of ${count} rows survived`);
  return looksAt(h, twinPathsOf(items));
}

/** Asserts that `looks(4 * ROWS)` is no more than `looks(ROWS)`. */
async function looksDoNotGrow(looks: (count: number) => Promise<number>): Promise<void> {
  const few = await looks(ROWS);
  const many = await looks(4 * ROWS);
  assert.ok(many <= few, `${few} looks at twin paths for ${ROWS} rows, ${many} for ${4 * ROWS}`);
}

describe('HistoryCore: removing archived rows that have no plain copies (OT fix, call count)', () => {
  it('a size trim a save sets off looks at no more twin paths for four times the rows', async () => {
    await looksDoNotGrow((count) =>
      twinLooks(count, limited(100, 'oldestVersions', { storageArchive: 'off' }), async (h) => {
        await save(h, LIB, 10);
        await h.core.whenIdle();
      }),
    );
  });

  it("a Purge's size part looks at no more twin paths for four times the rows", async () => {
    await looksDoNotGrow((count) =>
      twinLooks(count, limited(100, 'oldestVersions', { storageArchive: 'off' }), async (h) => {
        await h.core.purge();
      }),
    );
  });

  it("a Purge's age step looks at no more twin paths for four times the rows", async () => {
    await looksDoNotGrow((count) =>
      twinLooks(count, limited(0, 'oldestVersions', { storageArchive: 'off', daysLimit: 7 }), async (h) => {
        await h.core.purge();
      }),
    );
  });
});

describe('HistoryCore: a plain copy of an archived version written after the listing, between batches (OT fix, safety)', () => {
  /** October's rows, then November's: the copy is of November's first row. */
  const OCTOBER_ROWS: ZipItem[] = [
    { name: `src/main_${stamp(2026, 10, 10, 10)}.ts`, data: noise(10, 500) },
    { name: `src/main_${stamp(2026, 10, 11, 10)}.ts`, data: noise(11, 500) },
  ];
  const NOVEMBER_ROWS: ZipItem[] = [
    { name: `src/main_${stamp(2026, 11, 10, 10)}.ts`, data: noise(20, 500) },
    { name: `src/main_${stamp(2026, 11, 11, 10)}.ts`, data: noise(21, 500) },
  ];
  const COPIED = NOVEMBER_ROWS[0] ?? { name: '', data: new Uint8Array() };
  const COPY = `${ROOT}/${COPIED.name}`;

  /**
   * Both zips and a 20,000-byte keeper, under a limit that takes both of October's rows and the first of November's: two
   * batches. When the trim locks October under the size lock (after the listing, before November's batch looks at its
   * rows), another program writes a plain copy of November's first row: the same bytes and, like the row, no label. After
   * the Purge. The copy's 500 bytes leave the root under its limit, so no second round lists it as a version of its own.
   * The rule: a copy made in a gap after the round's listing stays in that round; a later round that lists it again may
   * delete it.
   */
  async function copyAfterListing(): Promise<{ readonly h: ArchiveHarness; readonly purged: number; readonly written: boolean }> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    h.archive.plant(OCTOBER, OCTOBER_ROWS);
    h.archive.plant(NOVEMBER, NOVEMBER_ROWS);
    h.fs.writeOutside(KEEPER, noise(30, 20_000));
    const total = (await h.core.measureProject(ALPHA)).liveBytes;
    const row = entryBytes(COPIED.name, 500);
    // A little more than October's two rows free: the trim takes November's first row too, and no more.
    const limit = Math.ceil((total - 2 * row - 50) / TRIM_TARGET_RATIO);
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
    let written = false;
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (!written && call.op === 'createExclusive' && call.path === lockPathOf(OCTOBER) && h.fs.isFile(sizeLockPath(ROOT))) {
        written = true;
        h.fs.writeOutside(COPY, COPIED.data);
      }
      await previous?.(call);
    };
    const purged = await h.core.purge();
    return { h, purged, written };
  }

  it('keeps the copy on disk, with its bytes, in the round whose listing missed it', async () => {
    const { h, written } = await copyAfterListing();
    assert.ok(written, 'setup: the trim never locked October under the size lock');
    assert.deepEqual(h.fs.bytes(COPY), COPIED.data);
  });

  it("still removes the copied row from November's zip", async () => {
    const { h, written } = await copyAfterListing();
    assert.ok(written, 'setup: the trim never locked October under the size lock');
    assert.deepEqual(((await h.archive.names(NOVEMBER)) ?? []).sort(), [NOVEMBER_ROWS[1]?.name]);
  });

  it('says it removed the three rows it took', async () => {
    const { h, purged, written } = await copyAfterListing();
    assert.ok(written, 'setup: the trim never locked October under the size lock');
    assert.deepEqual({ purged, trims: h.trims.map((trim) => trim.removed) }, { purged: 3, trims: [3] });
  });
});

describe('HistoryCore: plain copies the listing folded into the rows that go (OT fix, folded twins)', () => {
  const ENTRY = `src/main_${stamp(2026, 11, 10, 10)}.ts`;
  const COPY = `${ROOT}/${ENTRY}`;
  const BYTES = noise(40, 500);
  const LABEL = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

  /** November's zip with one labeled row, a plain copy of it with the same bytes and label, and a 20,000-byte keeper. */
  function labeledCopy(settings: ReturnType<typeof limited>): ArchiveHarness {
    const h = harness({ settings, archive: true });
    h.archive.plant(NOVEMBER, [
      { name: ENTRY, data: BYTES },
      { name: ENTRY + META, data: LABEL },
    ]);
    h.fs.writeOutside(COPY, BYTES);
    h.fs.writeOutside(COPY + META, LABEL);
    h.fs.writeOutside(KEEPER, noise(41, 20_000));
    return h;
  }

  it('removes the labeled copy and its sidecar with the row a size trim takes', async () => {
    const h = labeledCopy(limited(0, 'oldestVersions', { storageArchive: 'off' }));
    const total = (await h.core.measureProject(ALPHA)).liveBytes;
    // A limit just under the total: the trim asks for 5 % of it, more than the one row and its folded copy hold, so the row
    // goes with its copy and the keeper, no version, stays.
    h.settings = { ...h.settings, ...limited(total - 1, 'oldestVersions', { storageArchive: 'off' }) };
    await h.core.purge();
    assert.deepEqual(
      { entries: (await h.archive.names(NOVEMBER)) ?? [], copy: h.fs.isFile(COPY), sidecar: h.fs.isFile(COPY + META), keeper: h.fs.isFile(KEEPER) },
      { entries: [], copy: false, sidecar: false, keeper: true },
    );
  });

  it("removes the labeled copy and its sidecar with the row a Purge's age step drops", async () => {
    const h = labeledCopy(limited(0, 'oldestVersions', { storageArchive: 'off', daysLimit: 7 }));
    await h.core.purge();
    assert.deepEqual(
      { entries: (await h.archive.names(NOVEMBER)) ?? [], copy: h.fs.isFile(COPY), sidecar: h.fs.isFile(COPY + META) },
      { entries: [], copy: false, sidecar: false },
    );
  });
});
