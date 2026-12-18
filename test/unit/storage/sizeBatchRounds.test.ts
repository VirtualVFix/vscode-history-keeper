// The size trim's batch loop, reworked (review of 4d90866, "Batch loop rework"). Under the size lock a round is one fresh
// measure and one pick, committed grouped by container: one removal per archive, plain files in chunks, containers in the
// order of their earliest pick. A new round starts only when a batch comes back short (a full or busy archive, an entry
// changed since the pick, the size lock lost) or when the final measure is still over. So grouping removes exactly what
// the pick chose; each trigger leads to one more measure and pick, and the pass still ends at its target; and a pass
// with no short batch measures once to pick and once at the end.
import * as assert from 'node:assert/strict';
import type { ArchiveDirectory } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import * as historySize from '../../../src/core/storage/historySize';
import { TRIM_TARGET_RATIO, selectSizeTrim, type SizedFile, type SizedVersion } from '../../../src/core/storage/sizeTrim';
import type { Version } from '../../../src/model';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { ALPHA, NOW, SECOND, harness, savedVersion, stamp, type ArchiveHarness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { DECEMBER, LIB, NOVEMBER, ROOT, SRC, limited, mainAt, noise, seed, utilAt } from './sizeKit';

const OCTOBER = `${ROOT}/history-2026-10.zip`;
const U1 = stamp(2026, 12, 1, 9);
const U2 = stamp(2026, 12, 3, 11);
const M3 = stamp(2026, 12, 3, 12);
const M4 = stamp(2026, 12, 3, 13);
/** An end-record comment: a zip with one can't be changed in place, so every removal from it rewrites it whole and leaves no dead bytes to compact. */
const REWRITE_ONLY = { comment: 'written by another tool' };
/** The bytes of every planted version. */
const VERSION_BYTES = 1000;

/** `count` entries of main.ts in the month `month` of 2026, on the 10th onward at 10:00, VERSION_BYTES each. */
function monthEntries(month: number, count: number, seedBase: number): ZipItem[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `src/main_${stamp(2026, month, 10 + index, 10)}.ts`,
    data: noise(seedBase + index, VERSION_BYTES),
  }));
}

/** Plants a zip that every removal rewrites whole. */
function plantRewriteOnly(h: ArchiveHarness, archivePath: string, items: readonly ZipItem[]): void {
  h.fs.writeOutside(archivePath, zipBytes(items, REWRITE_ONLY));
}

/** Sets a limit under which the project must free about `want` bytes, and gives it. */
async function limitFreeing(h: ArchiveHarness, want: number): Promise<number> {
  const total = (await h.core.measureProject(ALPHA)).liveBytes;
  const limit = Math.ceil((total - want) / TRIM_TARGET_RATIO);
  assert.ok(limit < total, `setup: a limit of ${limit} doesn't take ${total} bytes over`);
  h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
  return limit;
}

/** Whether the project is at or under the target of `limit`. */
async function atTarget(h: ArchiveHarness, limit: number): Promise<boolean> {
  return (await h.core.measureProject(ALPHA)).liveBytes <= Math.floor(limit * TRIM_TARGET_RATIO);
}

/** The size measures a trim ran under the size lock, counted through the export `measureRootSizes`. */
interface LockedMeasures {
  /** The measures from the first take of the size lock to its last release. */
  readonly count: () => number;
  /** Puts the export back. */
  readonly restore: () => void;
}

/**
 * Counts every call of `measureRootSizes` from this store's first exclusive create of alpha's size lock on, and notes the
 * count at each release of it (the rename of the lock aside), so measures after the trim don't count.
 */
function countMeasuresUnderSizeLock(h: ArchiveHarness): LockedMeasures {
  const sizeModule = historySize as { measureRootSizes: typeof historySize.measureRootSizes };
  const original = sizeModule.measureRootSizes;
  let locked = false;
  let measures = 0;
  let atRelease = 0;
  sizeModule.measureRootSizes = (...args) => {
    if (locked) {
      measures += 1;
    }
    return original(...args);
  };
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (call.op === 'createExclusive' && call.path === sizeLockPath(ROOT)) {
      locked = true;
    }
    if (call.op === 'rename' && call.path === sizeLockPath(ROOT)) {
      atRelease = measures;
    }
    await previous?.(call);
  };
  return {
    count: () => atRelease,
    restore: () => {
      sizeModule.measureRootSizes = original;
    },
  };
}

/** Runs a Purge on `h` with the measures under the size lock counted, and gives that count. */
async function purgeCounted(h: ArchiveHarness): Promise<number> {
  const counter = countMeasuresUnderSizeLock(h);
  try {
    await h.core.purge();
    return counter.count();
  } finally {
    counter.restore();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Grouping changes nothing.

/** Our layout: a local header of 30 bytes and a central record of 46, each with the name and a 9-byte extra. */
function entryBytes(name: string, compressedSize: number): number {
  const nameLength = Buffer.byteLength(name, 'utf8');
  return 30 + nameLength + 9 + compressedSize + 46 + nameLength + 9;
}

/** What removing the archived version `entryName` frees: its entry and its sidecar entry, if any. */
function zipDelta(directory: ArchiveDirectory, entryName: string): number {
  return directory.entries
    .filter((entry) => entry.name === entryName || entry.name === `${entryName}.meta.json`)
    .reduce((sum, entry) => sum + entryBytes(entry.name, entry.compressedSize), 0);
}

describe('HistoryCore: a size trim whose zip and plain picks interleave by time (batch loop rework)', () => {
  /** Archived and plain versions, each this many, alternating second by second. */
  const PAIRS = 20;

  /** The versions of main.ts and util.ts, as the store lists them. */
  async function listed(h: ArchiveHarness): Promise<Version[]> {
    return [...(await h.core.listVersions(SRC)), ...(await h.core.listVersions(LIB))];
  }

  it('removes exactly the versions that selectSizeTrim picks from the same listing, under oldestVersions', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'monthly' }), archive: true });
    // Saves at even seconds go into December's zip, in our layout; plain versions at odd seconds, of both files.
    for (let index = 0; index < PAIRS; index++) {
      h.now = NOW + 2 * index * SECOND;
      savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(index + 1, 300) }));
    }
    h.settings = { ...h.settings, storageArchive: 'off' };
    for (let index = 0; index < PAIRS; index++) {
      const timestamp = stamp(2026, 12, 4, 12, 0, 2 * index + 1);
      h.fs.writeOutside(index % 2 === 0 ? mainAt(timestamp) : utilAt(timestamp), noise(100 + index, 300));
    }
    const directory = await h.archive.directory(DECEMBER);
    assert.ok(directory !== undefined, 'setup: no December zip');
    const before = await listed(h);
    const sized = (version: Version): SizedVersion => {
      const marker = `${DECEMBER}/`;
      const bytes = version.versionPath.startsWith(marker) ? zipDelta(directory, version.versionPath.slice(marker.length)) : (h.fs.bytes(version.versionPath)?.length ?? 0);
      return { version, bytes };
    };
    const files: SizedFile[] = [SRC, LIB].map((sourcePath) => ({ sourcePath, versions: before.filter((version) => version.sourcePath === sourcePath).map(sized) }));
    const live = (await h.core.measureProject(ALPHA)).liveBytes;
    assert.equal(live, files.flatMap((file) => file.versions).reduce((sum, entry) => sum + entry.bytes, 22), 'setup: the per-version bytes do not add up to the live bytes');
    const limit = Math.ceil(live * 0.6);
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
    h.now = NOW + 2 * PAIRS * SECOND + 61 * SECOND;
    const control = selectSizeTrim(files, 'oldestVersions', live - Math.floor(limit * TRIM_TARGET_RATIO), undefined, h.now);
    const dropped = new Set(control.drop.map((version) => version.versionPath));
    const sides = new Set(control.drop.map((version) => version.versionPath.startsWith(`${DECEMBER}/`)));
    assert.deepEqual([sides.size, dropped.size < before.length], [2, true], 'setup: the control pick is not a mix of zip and plain versions with some left');
    const purged = await h.core.purge();
    const survivors = (await listed(h)).map((version) => version.versionPath).sort();
    assert.deepEqual(
      { purged, survivors },
      { purged: dropped.size, survivors: before.map((version) => version.versionPath).filter((versionPath) => !dropped.has(versionPath)).sort() },
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Each trigger of a new round: one more measure and pick, and the pass ends at its target.

/** Three measures under the size lock: the first round's, the second round's, and the final one. */
const TWO_ROUNDS = 3;

describe('HistoryCore: a size trim whose first round meets a full archive (batch loop rework)', () => {
  /**
   * October's zip, the oldest six versions, over a 3000-byte archive capacity, so a removal from it is refused as full;
   * November's zip with two versions; plain util.ts at U1 and U2 and main.ts at M3. The trim must free about 2500 bytes:
   * the first pick is all October, and the second round takes November and util.ts at U1.
   */
  async function fullFirst(): Promise<{ readonly h: ArchiveHarness; readonly limit: number; readonly measures: number }> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: { tunables: { maxBytes: 3000 } } });
    plantRewriteOnly(h, OCTOBER, monthEntries(10, 6, 80));
    plantRewriteOnly(h, NOVEMBER, monthEntries(11, 2, 90));
    for (const versionPath of [utilAt(U1), utilAt(U2), mainAt(M3)]) {
      seed(h, versionPath);
    }
    const limit = await limitFreeing(h, 2500);
    const measures = await purgeCounted(h);
    assert.equal((await h.archive.names(OCTOBER))?.length, 6, 'setup: the full zip lost versions');
    return { h, limit, measures };
  }

  it('ends at its target (control)', async () => {
    const { h, limit } = await fullFirst();
    assert.equal(await atTarget(h, limit), true, JSON.stringify(h.fs.filePaths(ROOT)));
  });

  it('measures and picks once more after the full archive: three measures under the size lock', async () => {
    const { measures } = await fullFirst();
    assert.equal(measures, TWO_ROUNDS);
  });
});

describe('HistoryCore: a size trim whose first round meets a busy archive (batch loop rework)', () => {
  /**
   * November's zip with the three oldest versions, locked by another window, and plain util.ts at U1 and U2 and main.ts
   * at M3. The trim must free about 2500 bytes: the first pick is all November, and the second round takes the plain ones.
   */
  async function busyFirst(): Promise<{ readonly h: ArchiveHarness; readonly limit: number; readonly measures: number }> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    plantRewriteOnly(h, NOVEMBER, monthEntries(11, 3, 90));
    for (const versionPath of [utilAt(U1), utilAt(U2), mainAt(M3)]) {
      seed(h, versionPath);
    }
    const limit = await limitFreeing(h, 2500);
    h.archive.plantLock(NOVEMBER);
    const measures = await purgeCounted(h);
    assert.equal((await h.archive.names(NOVEMBER))?.length, 3, 'setup: the busy zip lost versions');
    return { h, limit, measures };
  }

  it('ends at its target (control)', async () => {
    const { h, limit } = await busyFirst();
    assert.equal(await atTarget(h, limit), true, JSON.stringify(h.fs.filePaths(ROOT)));
  });

  it('measures and picks once more after the busy archive: three measures under the size lock', async () => {
    const { measures } = await busyFirst();
    assert.equal(measures, TWO_ROUNDS);
  });
});

describe('HistoryCore: a size trim whose first round meets an entry another window changed after the pick (batch loop rework)', () => {
  const REPLACED = `src/main_${stamp(2026, 11, 10, 10)}.ts`;

  /**
   * November's zip with the three oldest versions, and plain util.ts at U1 and U2 and main.ts at M3 and M4. The trim must
   * free about 4000 bytes: the first pick is all November and util.ts at U1. When the trim locks November, another window
   * has just replaced the oldest entry with other bytes of the same size, so that entry is left and the batch comes back
   * short; the second round picks again.
   */
  async function changedFirst(): Promise<{ readonly h: ArchiveHarness; readonly limit: number; readonly measures: number; readonly replaced: () => boolean }> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    plantRewriteOnly(h, NOVEMBER, monthEntries(11, 3, 90));
    for (const versionPath of [utilAt(U1), utilAt(U2), mainAt(M3), mainAt(M4)]) {
      seed(h, versionPath);
    }
    const limit = await limitFreeing(h, 4000);
    let replaced = false;
    const counter = countMeasuresUnderSizeLock(h);
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (!replaced && call.op === 'createExclusive' && call.path === lockPathOf(NOVEMBER) && h.fs.isFile(sizeLockPath(ROOT))) {
        replaced = true;
        await h.archive.otherWindow().update(NOVEMBER, (w) => w.append([{ name: REPLACED, data: noise(99, VERSION_BYTES), mtimeMs: NOW }], 'replace'));
      }
      await previous?.(call);
    };
    try {
      await h.core.purge();
    } finally {
      counter.restore();
    }
    return { h, limit, measures: counter.count(), replaced: () => replaced };
  }

  it('ends at its target (control)', async () => {
    const { h, limit, replaced } = await changedFirst();
    assert.equal(replaced(), true, 'setup: the trim never locked November under the size lock');
    assert.equal(await atTarget(h, limit), true, JSON.stringify(h.fs.filePaths(ROOT)));
  });

  it('measures and picks once more after the changed entry: three measures under the size lock', async () => {
    const { measures } = await changedFirst();
    assert.equal(measures, TWO_ROUNDS);
  });

  it('leaves the replaced entry out for the rest of the pass: it survives', async () => {
    const { h } = await changedFirst();
    assert.ok((await h.archive.names(NOVEMBER))?.includes(REPLACED), `the replaced entry is gone: ${JSON.stringify(await h.archive.names(NOVEMBER))}`);
  });
});

describe('HistoryCore: a size trim whose size lock is lost after its first batch (batch loop rework)', () => {
  const ARCHIVED = ['src/main_20261110100000.ts', 'lib/util_20261111100000.ts'];
  const PLAIN = [mainAt(stamp(2026, 12, 1, 10)), utilAt(stamp(2026, 12, 2, 10))];
  const KEEPER = mainAt(stamp(2026, 12, 3, 10));
  /** A limit whose target, 1045 bytes, the keeper alone fits under. */
  const KEEPER_LIMIT = 1100;

  /**
   * Two versions in November's zip, the oldest, then two plain ones and the keeper, 1000 bytes each, under KEEPER_LIMIT:
   * Purge picks the four, the zip first. When the first batch lets go of the zip's lock, the size lock file is gone and the
   * archive clock moves past a heartbeat, so the trim's heartbeat finds it lost.
   */
  async function lostAfterFirst(): Promise<{ readonly h: ArchiveHarness; readonly measures: number }> {
    const h = harness({ settings: limited(KEEPER_LIMIT, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    plantRewriteOnly(
      h,
      NOVEMBER,
      ARCHIVED.map((name, index) => ({ name, data: noise(index + 1, VERSION_BYTES) })),
    );
    PLAIN.forEach((versionPath, index) => h.fs.writeOutside(versionPath, noise(index + 3, VERSION_BYTES)));
    h.fs.writeOutside(KEEPER, noise(5, VERSION_BYTES));
    let lost = false;
    const counter = countMeasuresUnderSizeLock(h);
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (!lost && call.op === 'rename' && call.path === lockPathOf(NOVEMBER) && h.fs.isFile(sizeLockPath(ROOT))) {
        lost = true;
        h.fs.deleteOutside(sizeLockPath(ROOT));
        h.archive.clock.advance((h.archive.tunables.heartbeatMs ?? 0) + 1);
      }
      await previous?.(call);
    };
    try {
      await h.core.purge();
    } finally {
      counter.restore();
    }
    assert.equal(lost, true, 'setup: the first batch never let go of the zip lock');
    return { h, measures: counter.count() };
  }

  it('ends at its target: only the keeper is left', async () => {
    const { h } = await lostAfterFirst();
    assert.deepEqual(
      { plain: PLAIN.filter((versionPath) => h.fs.isFile(versionPath)), keeper: h.fs.isFile(KEEPER) },
      { plain: [], keeper: true },
    );
  });

  it('measures and picks once more after the lost lock: three measures under the size lock', async () => {
    const { measures } = await lostAfterFirst();
    assert.equal(measures, TWO_ROUNDS);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. A pass with no short batch: one measure to pick, one at the end.

describe('HistoryCore: a size trim over several archives with no short batch (batch loop rework)', () => {
  /**
   * October's and November's zips with two versions each, the oldest, and plain util.ts at U1 and U2 and main.ts at M3.
   * The trim must free about 5000 bytes: both zips and util.ts at U1, three containers, none of them short.
   */
  async function threeContainers(): Promise<{ readonly h: ArchiveHarness; readonly limit: number; readonly measures: number }> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    plantRewriteOnly(h, OCTOBER, monthEntries(10, 2, 80));
    plantRewriteOnly(h, NOVEMBER, monthEntries(11, 2, 90));
    for (const versionPath of [utilAt(U1), utilAt(U2), mainAt(M3)]) {
      seed(h, versionPath);
    }
    const limit = await limitFreeing(h, 5000);
    const measures = await purgeCounted(h);
    return { h, limit, measures };
  }

  it('ends at its target, with both zips and util.ts at U1 taken (control)', async () => {
    const { h, limit } = await threeContainers();
    assert.deepEqual(
      {
        atTarget: await atTarget(h, limit),
        october: (await h.archive.names(OCTOBER))?.length ?? 0,
        november: (await h.archive.names(NOVEMBER))?.length ?? 0,
        u1: h.fs.isFile(utilAt(U1)),
      },
      { atTarget: true, october: 0, november: 0, u1: false },
    );
  });

  it('measures exactly twice under the size lock: once to pick, once at the end', async () => {
    const { measures } = await threeContainers();
    assert.equal(measures, 2);
  });
});
