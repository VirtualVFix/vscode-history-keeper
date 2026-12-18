// Second review of the size trim (review of 882c7d7, rows S1 to S4 and N1 to N4 of the fix list):
// S1, Purge's age and count step that fails part way counts what went, warns, and goes on to the size part.
// S2, the accounted recheck counts the plain twins an archive batch deleted with its rows.
// S3, a compaction that keeps failing is tried again after 30 s, then after the 5-minute back-off, with one warning.
// S4, a trim that ends over its limit says so in neutral words.
// N1, archive entries another window removed first count as gone, so the next round still trims to target.
// N2, a pass takes a lost size lock again once; a second loss ends it held back.
// N3, each plain chunk sits at its own earliest pick among the batches.
// N4, a measure that fails after a failed removal still lets the trim report the bytes that went.
import * as assert from 'node:assert/strict';
import type { ArchiveDirectory } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import * as historySize from '../../../src/core/storage/historySize';
import { TRIM_TARGET_RATIO, selectSizeTrim, type SizedFile, type SizedVersion } from '../../../src/core/storage/sizeTrim';
import type { Version } from '../../../src/model';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { portError } from './fakeArchiveFiles';
import { ALPHA, NOW, SECOND, harness, localTime, savedVersion, stamp, type ArchiveHarness, type Harness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { DECEMBER, LIB, NOVEMBER, ROOT, SRC, limited, mainAt, noise, save, seed, utilAt } from './sizeKit';

const OCTOBER = `${ROOT}/history-2026-10.zip`;
const U1 = stamp(2026, 12, 1, 9);
const U2 = stamp(2026, 12, 3, 11);
const M3 = stamp(2026, 12, 3, 12);
/** An end-record comment: every removal rewrites the zip whole, so no compaction runs after it. */
const REWRITE_ONLY = { comment: 'written by another tool' };
/** Past the recent-save grace. */
const PAST_GRACE = 61 * SECOND;

/** `count` entries of main.ts in `month` of 2026, from the 10th at 10:00, a day apart, `bytes` each. */
function monthEntries(month: number, count: number, seedBase: number, bytes = 1000): ZipItem[] {
  return Array.from({ length: count }, (_, index) => ({ name: `src/main_${stamp(2026, month, 10 + index, 10)}.ts`, data: noise(seedBase + index, bytes) }));
}

/** Plants a zip that every removal rewrites whole. */
function plantRewriteOnly(h: ArchiveHarness, archivePath: string, items: readonly ZipItem[]): void {
  h.fs.writeOutside(archivePath, zipBytes(items, REWRITE_ONLY));
}

/** Sets a limit under which the project must free about `want` bytes (archives off), and gives it. */
async function limitFreeing(h: Harness, want: number): Promise<number> {
  const total = (await h.core.measureProject(ALPHA)).liveBytes;
  const limit = Math.ceil((total - want) / TRIM_TARGET_RATIO);
  assert.ok(limit < total, `setup: a limit of ${limit} doesn't take ${total} bytes over`);
  h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
  return limit;
}

/** An ordinary file system error, as the disk gives it. */
function eio(filePath: string): Error {
  return Object.assign(new Error(`EIO: injected failure, ${filePath}`), { code: 'EIO' });
}

/**
 * Makes the second removal among `versionPaths` fail once with EIO, whichever way the store removes a plain version (a
 * delete by its name, or a claim that renames it aside first), and runs `onFailure` then.
 */
function failSecondRemoval(h: Harness, versionPaths: readonly string[], onFailure: () => void = () => undefined): void {
  let seen = 0;
  const removing = (filePath: string): void => {
    if (!versionPaths.includes(filePath) || seen >= 2) {
      return;
    }
    seen += 1;
    if (seen === 2) {
      onFailure();
      throw eio(filePath);
    }
  };
  const deleteFile = h.fs.deleteFile.bind(h.fs);
  h.fs.deleteFile = async (filePath: string) => {
    removing(filePath);
    return deleteFile(filePath);
  };
  const rename = h.fs.rename.bind(h.fs);
  h.fs.rename = async (fromPath: string, toPath: string, overwrite?: boolean) => {
    removing(fromPath);
    return rename(fromPath, toPath, overwrite);
  };
}

/** Runs `action` once, right before the first archive port call `match` accepts while alpha's size lock file is there. */
function onceUnderSizeLock(h: ArchiveHarness, match: (op: string, filePath: string) => boolean, action: () => void | Promise<void>): () => boolean {
  let done = false;
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (!done && match(call.op, call.path) && h.fs.isFile(sizeLockPath(ROOT))) {
      done = true;
      await action();
    }
    await previous?.(call);
  };
  return () => done;
}

describe("HistoryCore: Purge whose age and count step fails on its second removal (S1)", () => {
  const EXPIRED = [1, 2, 3, 4].map((day) => mainAt(stamp(2026, 11, day, 10)));

  /**
   * main.ts at Nov 1 to 4 (expired under a 7-day limit) and at Dec 3, plain, under a size limit the project fits. The age
   * and count step drops the four expired versions; the second removal fails with EIO. Gives Purge's count, or the error.
   */
  async function purgeFailingAgeStep(): Promise<{ readonly h: Harness; readonly outcome: number | string }> {
    const h = harness({ settings: { ...limited(1_000_000, 'oldestVersions', { storageArchive: 'off' }), daysLimit: 7 } });
    for (const versionPath of [...EXPIRED, mainAt(M3)]) {
      seed(h, versionPath);
    }
    failSecondRemoval(h, EXPIRED);
    const outcome = await h.core.purge().then(
      (count) => count,
      (error: unknown) => `threw ${error instanceof Error ? error.message : String(error)}`,
    );
    return { h, outcome };
  }

  it('returns the one version it removed before the failure', async () => {
    const { outcome } = await purgeFailingAgeStep();
    assert.equal(outcome, 1);
  });

  it('still runs the size part after the failure', async () => {
    const { h } = await purgeFailingAgeStep();
    assert.ok(
      h.log.debugs.some((line) => line.startsWith('Size trim for alpha')),
      `no size trim line: ${JSON.stringify(h.log.debugs)}`,
    );
  });

  it('warns with the error of the removal that failed', async () => {
    const { h } = await purgeFailingAgeStep();
    assert.ok(
      h.log.warnings.some((line) => line.includes('EIO')),
      `no warning names the failure: ${JSON.stringify(h.log.warnings)}`,
    );
  });
});

/** Our layout: a local header of 30 bytes and a central record of 46, each with the name and a 9-byte extra. */
function entryBytes(name: string, compressedSize: number): number {
  const nameLength = Buffer.byteLength(name, 'utf8');
  return 30 + nameLength + 9 + compressedSize + 46 + nameLength + 9;
}

/** What removing the archived version `entryName` frees in the zip: its entry and its sidecar entry, if any. */
function zipDelta(directory: ArchiveDirectory, entryName: string): number {
  return directory.entries
    .filter((entry) => entry.name === entryName || entry.name === `${entryName}.meta.json`)
    .reduce((sum, entry) => sum + entryBytes(entry.name, entry.compressedSize), 0);
}

describe('HistoryCore: an archive batch whose rows have plain twins, then a plain chunk (S2)', () => {
  /** The timestamp NOW + `seconds`. */
  const at = (seconds: number): string => stamp(2026, 12, 4, 12, 0, seconds);

  it('stops after the archive once the real total is at target: the plain chunk stays, with exact survivors', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'monthly' }), archive: true });
    // Rows of main.ts in December's zip at NOW, NOW + 2 s and NOW + 3 s, 300 bytes each; the first two also as plain twins.
    for (const [seconds, seedValue] of [
      [0, 1],
      [2, 2],
      [3, 3],
    ] as const) {
      h.now = NOW + seconds * SECOND;
      savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(seedValue, 300) }));
    }
    h.settings = { ...h.settings, storageArchive: 'off' };
    h.fs.writeOutside(mainAt(at(0)), noise(1, 300));
    h.fs.writeOutside(mainAt(at(2)), noise(2, 300));
    // util.ts at NOW + 1 s (100 bytes), between the two twinned rows, and at NOW + 4 s, plain.
    h.fs.writeOutside(utilAt(at(1)), noise(10, 100));
    h.fs.writeOutside(utilAt(at(4)), noise(11, 300));
    const listed = async (): Promise<Version[]> => [...(await h.core.listVersions(SRC)), ...(await h.core.listVersions(LIB))];
    const before = await listed();
    assert.equal(before.length, 5, `setup: the twins are not folded into their rows: ${JSON.stringify(before.map((version) => version.versionPath))}`);
    const directory = await h.archive.directory(DECEMBER);
    assert.ok(directory !== undefined, 'setup: no December zip');
    const marker = `${DECEMBER}/`;
    const sized = (version: Version): SizedVersion => {
      if (!version.versionPath.startsWith(marker)) {
        return { version, bytes: h.fs.bytes(version.versionPath)?.length ?? 0 };
      }
      const entryName = version.versionPath.slice(marker.length);
      return { version, bytes: zipDelta(directory, entryName) + (h.fs.bytes(`${ROOT}/${entryName}`)?.length ?? 0) };
    };
    const files: SizedFile[] = [SRC, LIB].map((sourcePath) => ({ sourcePath, versions: before.filter((version) => version.sourcePath === sourcePath).map(sized) }));
    // 1200 bytes to free: more than the two rows free in the zip alone (892), less than they free with their twins (1492).
    const limit = await limitFreeing(h, 1200);
    const total = (await h.core.measureProject(ALPHA)).liveBytes;
    h.now = NOW + 4 * SECOND + PAST_GRACE;
    const control = selectSizeTrim(files, 'oldestVersions', total - Math.floor(limit * TRIM_TARGET_RATIO), undefined, h.now);
    const rowAt = (seconds: number): string => `${DECEMBER}/src/main_${at(seconds)}.ts`;
    assert.deepEqual(
      control.drop.map((version) => version.versionPath),
      [rowAt(0), utilAt(at(1)), rowAt(2)],
      'setup: the control pick is not row, plain, row',
    );
    await h.core.purge();
    const survivors = (await listed()).map((version) => version.versionPath).sort();
    assert.deepEqual(
      survivors,
      before
        .map((version) => version.versionPath)
        .filter((versionPath) => versionPath !== rowAt(0) && versionPath !== rowAt(2))
        .sort(),
    );
  });
});

describe('HistoryCore: a compaction that keeps failing (S3)', () => {
  const RETRY = 31 * SECOND;

  /** The compactions of November's zip tried so far: each ends with a rename onto it, recorded even when it fails. */
  function compactionTries(h: ArchiveHarness): number {
    return h.archive.files.callsOf('rename').filter((call) => call.to === NOVEMBER).length;
  }

  /** The warnings that a compaction of November's zip failed. */
  function compactionWarnings(h: ArchiveHarness): string[] {
    return h.log.warnings.filter((line) => line.startsWith(`Couldn't compact ${NOVEMBER}`));
  }

  /**
   * November's zip of five saves, made with archives on; then archives go off, every compaction of the zip fails at its
   * last step, and a save of main.ts at NOW takes the project over: the trim drops the oldest entry in place, and its
   * forced compaction fails. Live bytes then fit; the zip's dead bytes keep the disk over.
   */
  async function compactionAlwaysFails(): Promise<ArchiveHarness> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'monthly' }), archive: true });
    for (const day of [1, 2, 3, 4, 5]) {
      h.now = localTime(2026, 11, day, 10);
      savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(day, 1000) }));
    }
    h.now = NOW;
    const limit = (await h.core.measureProject(ALPHA)).liveBytes + 1000 - 300;
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (call.op === 'rename' && call.to === NOVEMBER) {
        throw portError('EIO', 'rename', NOVEMBER);
      }
      await previous?.(call);
    };
    savedVersion(await save(h, SRC, 1000, 'n'));
    await h.core.whenIdle();
    assert.equal(compactionWarnings(h).length, 1, `setup: the first compaction did not fail: ${JSON.stringify(h.log.warnings)}`);
    return h;
  }

  /** A save of util.ts `after` ms later, with bytes of its own, and the wait until the store is idle. */
  async function saveLater(h: ArchiveHarness, after: number): Promise<void> {
    h.now += after;
    const fill = String.fromCharCode(0x61 + (Math.floor(h.now / SECOND) % 26));
    savedVersion(await save(h, LIB, 10, fill));
    await h.core.whenIdle();
  }

  it('warns once over ten saves 31 s apart', async () => {
    const h = await compactionAlwaysFails();
    for (let index = 0; index < 10; index++) {
      await saveLater(h, RETRY);
    }
    assert.equal(compactionWarnings(h).length, 1, JSON.stringify(compactionWarnings(h)));
  });

  it('tries again after 30 s, then not before the 5-minute back-off', async () => {
    const h = await compactionAlwaysFails();
    const first = compactionTries(h);
    await saveLater(h, RETRY);
    const second = compactionTries(h);
    assert.ok(second > first, 'setup: no second try 31 s after the first failure');
    // Eight more saves, 31 s apart: the last 248 s after the second failure, inside the 5-minute back-off.
    for (let index = 0; index < 8; index++) {
      await saveLater(h, RETRY);
    }
    assert.equal(compactionTries(h) - second, 0);
  });
});

describe('HistoryCore: a size trim that ends over its limit (S4)', () => {
  it('says how far over it is in neutral words, without blaming the archives it rewrote', async () => {
    // November's zip with the three oldest versions, locked by another window, and three plain versions: the trim takes
    // every plain version and still ends over the limit, with the zip left out.
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    plantRewriteOnly(h, NOVEMBER, monthEntries(11, 3, 90));
    for (const versionPath of [utilAt(U1), utilAt(U2), mainAt(M3)]) {
      seed(h, versionPath);
    }
    const limit = await limitFreeing(h, 4000);
    h.archive.plantLock(NOVEMBER);
    await h.core.purge();
    const over = (await h.core.measureProject(ALPHA)).liveBytes - limit;
    assert.ok(over > 0, 'setup: the trim did not end over the limit');
    const lines = [...h.log.infos, ...h.log.warnings];
    assert.deepEqual(
      {
        neutral: lines.includes(`The history of alpha is ${over} bytes over its limit after the size trim.`),
        blamesArchives: lines.filter((line) => line.includes('took more room than counted')),
      },
      { neutral: true, blamesArchives: [] },
      JSON.stringify(lines),
    );
  });
});

describe('HistoryCore: an archive batch whose entries another window removed first (N1)', () => {
  it('counts them as gone and trims to target in the next round', async () => {
    // November's zip with the two oldest versions, then plain util.ts at U1 and U2 and main.ts at M3. The trim must free
    // about 2500 bytes: November and util.ts at U1. Another window drops both November entries just before the trim does.
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    const entries = monthEntries(11, 2, 90);
    plantRewriteOnly(h, NOVEMBER, entries);
    for (const versionPath of [utilAt(U1), utilAt(U2), mainAt(M3)]) {
      seed(h, versionPath);
    }
    const limit = await limitFreeing(h, 2500);
    const dropped = onceUnderSizeLock(
      h,
      (op, filePath) => op === 'createExclusive' && filePath === lockPathOf(NOVEMBER),
      async () => {
        await h.archive.otherWindow().update(NOVEMBER, (w) => w.drop(entries.map((entry) => entry.name)));
      },
    );
    await h.core.purge();
    assert.equal(dropped(), true, 'setup: the trim never locked November under the size lock');
    const live = (await h.core.measureProject(ALPHA)).liveBytes;
    assert.ok(live <= Math.floor(limit * TRIM_TARGET_RATIO), `${live} live bytes over the target of ${Math.floor(limit * TRIM_TARGET_RATIO)}: ${JSON.stringify(h.fs.filePaths(ROOT))}`);
  });
});

describe('HistoryCore: a size trim that loses its size lock twice in one pass (N2)', () => {
  const PLAIN = [mainAt(stamp(2026, 12, 1, 10)), utilAt(stamp(2026, 12, 2, 10))];
  const KEEPER = mainAt(stamp(2026, 12, 3, 10));

  it('takes the lock again once, then ends held back: the plain versions stay', async () => {
    // October's and November's zips with two versions each, the oldest, then two plain ones and the keeper, under a limit
    // only the keeper fits: three batches, October, November, plain. The size lock file goes when October's batch lets go
    // of its zip lock, and again when November's does; each time the archive clock moves past a heartbeat.
    const h = harness({ settings: limited(1100, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    plantRewriteOnly(h, OCTOBER, monthEntries(10, 2, 80));
    plantRewriteOnly(h, NOVEMBER, monthEntries(11, 2, 90));
    PLAIN.forEach((versionPath, index) => h.fs.writeOutside(versionPath, noise(index + 3, 1000)));
    h.fs.writeOutside(KEEPER, noise(5, 1000));
    let creates = 0;
    const losses = new Set<string>();
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (call.op === 'createExclusive' && call.path === sizeLockPath(ROOT)) {
        creates += 1;
      }
      const released = [OCTOBER, NOVEMBER].find((archivePath) => call.op === 'rename' && call.path === lockPathOf(archivePath));
      if (released !== undefined && !losses.has(released) && h.fs.isFile(sizeLockPath(ROOT))) {
        losses.add(released);
        h.fs.deleteOutside(sizeLockPath(ROOT));
        h.archive.clock.advance((h.archive.tunables.heartbeatMs ?? 0) + 1);
      }
      await previous?.(call);
    };
    await h.core.purge();
    assert.equal(losses.size, 2, `setup: the lock was lost ${losses.size} time(s), not twice`);
    assert.deepEqual({ creates, plain: PLAIN.filter((versionPath) => h.fs.isFile(versionPath)) }, { creates: 2, plain: PLAIN });
  });
});

describe('HistoryCore: a plain chunk placed at its own earliest pick (N3)', () => {
  /** Plain versions in the first chunk: a full one. */
  const FIRST_CHUNK = 1000;

  it('removes the first plain chunk, then the archive, then the second plain chunk', async () => {
    // 1000 plain versions of main.ts on Nov 1 (a minute apart, 100 bytes), November's zip with one version on Nov 20, five
    // plain versions of util.ts on Nov 25 and the keeper on Dec 3, under a limit only the keeper fits.
    const h = harness({ settings: limited(1100, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    const early = Array.from({ length: FIRST_CHUNK }, (_, index) => mainAt(stamp(2026, 11, 1, Math.floor(index / 60), index % 60)));
    const late = Array.from({ length: 5 }, (_, index) => utilAt(stamp(2026, 11, 25, 10, index)));
    [...early, ...late].forEach((versionPath, index) => h.fs.writeOutside(versionPath, noise(index + 1, 100)));
    plantRewriteOnly(h, NOVEMBER, [{ name: `src/main_${stamp(2026, 11, 20, 10)}.ts`, data: noise(5000, 1000) }]);
    h.fs.writeOutside(mainAt(stamp(2026, 12, 3, 10)), noise(5001, 1000));
    const plainPaths = new Set([...early, ...late]);
    const sides: string[] = [];
    const note = (side: string): void => {
      if (sides[sides.length - 1] !== side) {
        sides.push(side);
      }
    };
    const deleteFile = h.fs.deleteFile.bind(h.fs);
    h.fs.deleteFile = async (filePath: string) => {
      if (plainPaths.has(filePath)) {
        note(early.includes(filePath) ? 'first plain chunk' : 'second plain chunk');
      }
      return deleteFile(filePath);
    };
    const rename = h.fs.rename.bind(h.fs);
    h.fs.rename = async (fromPath: string, toPath: string, overwrite?: boolean) => {
      if (plainPaths.has(fromPath)) {
        note(early.includes(fromPath) ? 'first plain chunk' : 'second plain chunk');
      }
      return rename(fromPath, toPath, overwrite);
    };
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (call.op === 'createExclusive' && call.path === lockPathOf(NOVEMBER)) {
        note('archive');
      }
      await previous?.(call);
    };
    await h.core.purge();
    assert.deepEqual(sides, ['first plain chunk', 'archive', 'second plain chunk']);
  });
});

describe('HistoryCore: a size trim whose removal fails, then whose measure fails (N4)', () => {
  it('reports the bytes of the version that went', async () => {
    // main.ts at four days, 1000 bytes each, plain, under a limit only one fits: the second removal fails with EIO, and the
    // measure after it fails too.
    const h = harness({ settings: limited(1100, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    const versions = [1, 2, 3].map((day) => mainAt(stamp(2026, 12, day, 10)));
    for (const versionPath of [...versions, mainAt(stamp(2026, 12, 3, 12))]) {
      seed(h, versionPath);
    }
    const sizeModule = historySize as { measureRootSizes: typeof historySize.measureRootSizes };
    const measure = sizeModule.measureRootSizes;
    let failMeasure = false;
    sizeModule.measureRootSizes = (...args) => {
      if (failMeasure) {
        failMeasure = false;
        return Promise.reject(eio(ROOT));
      }
      return measure(...args);
    };
    failSecondRemoval(h, versions, () => {
      failMeasure = true;
    });
    try {
      await h.core.purge();
    } finally {
      sizeModule.measureRootSizes = measure;
    }
    assert.deepEqual(
      h.trims.map((trim) => ({ removed: trim.removed, bytes: trim.bytes })),
      [{ removed: 1, bytes: 1000 }],
      JSON.stringify(h.log.warnings),
    );
  });
});
