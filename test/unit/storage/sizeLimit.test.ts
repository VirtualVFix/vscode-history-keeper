// The storage limit in the core: what a project's history weighs (`measureProject`), the size trim after a save and in
// Purge under each `storage.trimOrder`, the report of each trim, a project that can't get under the limit, and the
// compaction of zips whose dead bytes keep a project over the limit on disk. Over the fake disk, with `mergeWindow` 0.
// The size check runs after a save, off its path: a test of what a save trims waits for `whenIdle` before it looks.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { STATE_KEYS } from '../../../src/constants';
import { lockPathOf } from '../../../src/core/archive/names';
import type { SaveRequest } from '../../../src/contracts';
import { folderRootName } from '../../../src/core/storage/layout';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import { SIZE_REFRESH_MS } from '../../../src/core/storage/rootSizes';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import type { TrimOrder } from '../../../src/model';
import { track, until, zipBytes } from '../archive/lockTestKit';
import type { ArchiveCall, ArchiveOp } from './fakeArchiveFiles';
import type { FakeFileSystem } from './fakeFileSystem';
import {
  ALPHA,
  ALPHA_HASH,
  BETA,
  DATA,
  FALLBACK,
  NOW,
  NOW_STAMP,
  SECOND,
  harness,
  savedVersion,
  sidecarText,
  stamp,
  utf8,
  type ArchiveHarness,
  type Harness,
} from './helpers';
import { gateFolderLooks, settleLonger, type FolderGate } from './intakeFakes';

/** `storage.maxSizeMB` counts megabytes of 1024 x 1024 bytes, as `maxFileSizeMB` does. */
const MB = 1024 * 1024;

/** The archive port's operations that take a lock or change a file: what a trim does to a zip, and a save's reads don't. */
const LOCK_OR_WRITE_OPS: readonly ArchiveOp[] = ['createExclusive', 'openWrite', 'link', 'unlink', 'rename'];

/** The `storage.maxSizeMB` that stands for `bytes` bytes. Exact: the divisor is a power of two. */
function mbFor(bytes: number): number {
  return bytes / MB;
}

const SRC = '/w/alpha/src/main.ts';
const LIB = '/w/alpha/lib/util.ts';
const ROOT = '/w/alpha/.history';
const BETA_ROOT = '/w/beta/.history';
const EXTERNAL_ROOT = `${FALLBACK}/_external`;
const OUTSIDE = '/tmp/notes/todo.txt';
const META = '.meta.json';

const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const DECEMBER = `${ROOT}/history-2026-12.zip`;

/** The plain version of main.ts at a timestamp. */
function mainAt(timestamp: string): string {
  return `${ROOT}/src/main_${timestamp}.ts`;
}

/** The plain version of util.ts at a timestamp. */
function utilAt(timestamp: string): string {
  return `${ROOT}/lib/util_${timestamp}.ts`;
}

/** The plain version of beta's main.ts at a timestamp. */
function betaAt(timestamp: string): string {
  return `${BETA_ROOT}/src/main_${timestamp}.ts`;
}

/** The plain version of the outside file /tmp/notes/todo.txt at a timestamp. */
function outsideAt(timestamp: string): string {
  return `${EXTERNAL_ROOT}/tmp/notes/todo_${timestamp}.txt`;
}

// Times of the seeded versions, all before NOW (2026-12-04 12:00).
const U1 = stamp(2026, 12, 1, 9);
const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);
const U2 = stamp(2026, 12, 3, 11);

/** A size limit with nothing else deleting: no age limit, no count limit. */
function limited(limitBytes: number, order: TrimOrder = 'oldestVersions', extra: Partial<StoreSettings> = {}): Partial<StoreSettings> {
  return { daysLimit: 0, maxVersionsPerFile: 0, storageMaxSizeMB: mbFor(limitBytes), storageTrimOrder: order, ...extra };
}

/** Writes a plain version of `bytes` bytes, all `fill`, as another program would. */
function seed(h: Harness, versionPath: string, bytes = 1000, fill = 's'): void {
  h.fs.writeOutside(versionPath, fill.repeat(bytes));
}

/** Asks for a version of `file` with `bytes` bytes of `fill`, made at the harness clock. */
function save(h: Harness, file: string, bytes = 1000, fill = 'w', extra: Partial<SaveRequest> = {}): ReturnType<Harness['core']['saveVersion']> {
  return h.core.saveVersion(file, { kind: 'save', content: utf8(fill.repeat(bytes)), ...extra });
}

/** Every file under alpha's storage root, sorted. */
function alphaFiles(h: Harness): string[] {
  return h.fs.filePaths(ROOT);
}

/** main.ts at M1, M2, M3 and util.ts at U1, U2, 1000 bytes each: 5000 bytes. */
function seedFive(h: Harness): void {
  for (const timestamp of [M1, M2, M3]) {
    seed(h, mainAt(timestamp));
  }
  for (const timestamp of [U1, U2]) {
    seed(h, utilAt(timestamp));
  }
}

/** The version a save at NOW writes for main.ts. */
const WRITTEN = mainAt(NOW_STAMP);

/** `length` bytes that look random, the same for the same seed, so a zip stores them raw. */
function noise(seedValue: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seedValue >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** Whether `needle` appears in `haystack`. */
function contains(haystack: Uint8Array | undefined, needle: Uint8Array): boolean {
  return haystack !== undefined && Buffer.from(haystack).indexOf(Buffer.from(needle)) >= 0;
}

/** The size of the file at `filePath`, or a failed assertion when there is none. */
function sizeOf(h: Harness, filePath: string): number {
  const bytes = h.fs.bytes(filePath);
  assert.ok(bytes !== undefined, `no file at ${filePath}`);
  return bytes.byteLength;
}

/** The dead bytes of the archive, as a lock-free reader sees it now. */
async function deadBytesOf(h: ArchiveHarness, archivePath: string): Promise<number> {
  const directory = await h.archive.directory(archivePath);
  assert.ok(directory !== undefined, `no archive at ${archivePath}`);
  return directory.deadBytes;
}

/** Whether something renamed a file over the archive (a rewrite's last step). */
function rewroteOver(h: ArchiveHarness, archivePath: string): boolean {
  return h.archive.files.callsOf('rename').some((call) => call.to === archivePath);
}

describe('HistoryCore.measureProject', () => {
  it('sums the plain versions of a project and their sidecars', async () => {
    const h = harness({ settings: limited(0) });
    const label = sidecarText({ kind: 'checkpoint', note: 'before the refactor' });
    seed(h, mainAt(M1), 1000);
    h.fs.writeOutside(mainAt(M1) + META, label);
    seed(h, utilAt(U1), 500);
    const expected = 1500 + Buffer.byteLength(label, 'utf8');
    assert.deepEqual(await h.core.measureProject(ALPHA), { liveBytes: expected, diskBytes: expected });
  });

  it('leaves out files in the root that are neither versions nor sidecars', async () => {
    const h = harness({ settings: limited(0) });
    seed(h, mainAt(M1), 1000);
    seed(h, `${ROOT}/notes.txt`, 300);
    seed(h, `${ROOT}/project.json`, 50);
    seed(h, `${ROOT}/src/readme.md`, 200);
    seed(h, `${mainAt(M2)}.a1b2c3.hk-tmp`, 400);
    assert.deepEqual(await h.core.measureProject(ALPHA), { liveBytes: 1000, diskBytes: 1000 });
  });

  it("counts only the project's own history, not another project's", async () => {
    const h = harness({ settings: limited(0) });
    seed(h, mainAt(M1), 1000);
    seed(h, betaAt(M1), 700);
    assert.equal((await h.core.measureProject(ALPHA)).liveBytes, 1000);
    assert.equal((await h.core.measureProject(BETA)).liveBytes, 700);
  });

  it('measures _external as its own project, asked for with undefined', async () => {
    const h = harness({ settings: limited(0) });
    seed(h, mainAt(M1), 1000);
    seed(h, outsideAt(M1), 700);
    assert.equal((await h.core.measureProject(undefined)).liveBytes, 700);
  });

  it('gives 0 for a project without history', async () => {
    const h = harness({ settings: limited(0) });
    assert.deepEqual(await h.core.measureProject(ALPHA), { liveBytes: 0, diskBytes: 0 });
  });

  it('counts a zip by its file size less its dead bytes, and on disk by its whole size', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { daysLimit: 30 }), archive: true });
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261101100000.ts', data: noise(1, 2000) },
      { name: 'src/main_20261120100000.ts', data: noise(2, 500) },
    ]);
    seed(h, mainAt(M2), 300);
    // Purge drops the expired entry in place: its bytes stay in the file as dead bytes.
    assert.equal(await h.core.purge(), 1);
    const dead = await deadBytesOf(h, NOVEMBER);
    assert.ok(dead > 0, 'setup: the purge left no dead bytes');
    const zip = sizeOf(h, NOVEMBER);
    assert.deepEqual(await h.core.measureProject(ALPHA), { liveBytes: zip - dead + 300, diskBytes: zip + 300 });
  });
});

describe('HistoryCore: a save that brings a project over storage.maxSizeMB', () => {
  /** Under a 5000-byte limit, a save of 1000 bytes on top of seedFive must free 1250 bytes: two versions. */
  const LEFT: Readonly<Record<TrimOrder, readonly string[]>> = {
    oldestVersions: [mainAt(M2), mainAt(M3), WRITTEN, utilAt(U2)],
    newestVersions: [mainAt(M1), WRITTEN, utilAt(U1), utilAt(U2)],
    oldestFiles: [mainAt(M1), mainAt(M2), mainAt(M3), WRITTEN],
  };

  for (const order of ['oldestVersions', 'newestVersions', 'oldestFiles'] as const) {
    it(`trims the history under ${order}, leaving ${LEFT[order].map((p) => p.slice(ROOT.length + 1)).join(', ')}`, async () => {
      const h = harness({ settings: limited(5000, order) });
      seedFive(h);
      savedVersion(await save(h, SRC));
      await h.core.whenIdle();
      assert.deepEqual(alphaFiles(h), [...LEFT[order]].sort());
    });

    it(`leaves the project at or under the limit under ${order}`, async () => {
      const h = harness({ settings: limited(5000, order) });
      seedFive(h);
      savedVersion(await save(h, SRC));
      await h.core.whenIdle();
      const { liveBytes } = await h.core.measureProject(ALPHA);
      assert.ok(liveBytes <= 5000, `${liveBytes} bytes left`);
    });

    it(`reports the trim once, with the project, the count, the bytes freed and the limit, under ${order}`, async () => {
      const h = harness({ settings: limited(5000, order) });
      seedFive(h);
      savedVersion(await save(h, SRC));
      await h.core.whenIdle();
      assert.deepEqual(h.trims, [{ project: ALPHA, removed: 2, bytes: 2000, limitBytes: 5000, stuck: false }]);
    });
  }

  it('keeps the version just written when its file is the oldest under oldestFiles, and goes on to the next file', async () => {
    const h = harness({ settings: limited(3000, 'oldestFiles') });
    seed(h, mainAt(stamp(2026, 12, 1, 8)));
    seed(h, mainAt(M2));
    seed(h, utilAt(U1));
    seed(h, utilAt(stamp(2026, 12, 2, 9)));
    const outcome = savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.equal(outcome.version.versionPath, WRITTEN);
    assert.deepEqual(alphaFiles(h), [WRITTEN]);
  });

  it('keeps the version just written under newestVersions, though it is the newest of the project', async () => {
    const h = harness({ settings: limited(5000, 'newestVersions') });
    seedFive(h);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.ok(alphaFiles(h).includes(WRITTEN), JSON.stringify(alphaFiles(h)));
  });

  /** main.ts at M1 with a sidecar and at M2, 1000 bytes each, under a 2000-byte limit; a save of 500 bytes frees M1. */
  async function trimmedWithSidecar(): Promise<{ readonly h: Harness; readonly label: string }> {
    const h = harness({ settings: limited(2000) });
    const label = sidecarText({ kind: 'checkpoint', note: 'old' });
    seed(h, mainAt(M1), 1000);
    h.fs.writeOutside(mainAt(M1) + META, label);
    seed(h, mainAt(M2), 1000);
    savedVersion(await save(h, SRC, 500));
    await h.core.whenIdle();
    return { h, label };
  }

  it('removes the sidecar of a trimmed version with it', async () => {
    const { h } = await trimmedWithSidecar();
    assert.equal(h.fs.isFile(mainAt(M1) + META), false);
    assert.deepEqual(alphaFiles(h), [mainAt(M2), WRITTEN]);
  });

  it('counts the sidecar in the bytes the trim reports', async () => {
    const { h, label } = await trimmedWithSidecar();
    assert.deepEqual(
      h.trims.map((trim) => trim.bytes),
      [1000 + Buffer.byteLength(label, 'utf8')],
    );
  });

  it('trims nothing and reports nothing for a save that leaves the project under the limit', async () => {
    const h = harness({ settings: limited(5000) });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.deepEqual(alphaFiles(h), [mainAt(M1), WRITTEN, utilAt(U1)].sort());
    assert.deepEqual(h.trims, []);
  });

  it('never trims with storage.maxSizeMB 0', async () => {
    const h = harness({ settings: limited(0) });
    seedFive(h);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.equal(alphaFiles(h).length, 6);
    assert.deepEqual(h.trims, []);
  });

  it('trims a project that was over the limit before this window on its first save, a save of a small file', async () => {
    const h = harness({ settings: limited(2000) });
    for (const timestamp of [M1, M2, M3, stamp(2026, 12, 3, 12)]) {
      seed(h, mainAt(timestamp));
    }
    savedVersion(await save(h, LIB, 100));
    await h.core.whenIdle();
    assert.deepEqual(alphaFiles(h), [mainAt(stamp(2026, 12, 3, 12)), utilAt(NOW_STAMP)].sort());
    assert.equal(h.trims.length, 1);
    assert.equal(h.trims[0]?.removed, 3);
  });

  it('trims only the project of the save: a save in beta leaves alpha over the limit alone', async () => {
    const h = harness({ settings: limited(2000) });
    seedFive(h);
    seed(h, betaAt(M1));
    savedVersion(await save(h, '/w/beta/src/main.ts'));
    await h.core.whenIdle();
    assert.equal(alphaFiles(h).length, 5);
    assert.deepEqual(h.trims, []);
  });

  it('trims _external as its own project on a save of an outside file, and reports it with no project', async () => {
    const h = harness({ settings: limited(2000) });
    seedFive(h);
    for (const timestamp of [M1, M2, M3]) {
      seed(h, outsideAt(timestamp));
    }
    // 3500 bytes over a 2000-byte limit: 1600 to free, so the two oldest go.
    savedVersion(await save(h, OUTSIDE, 500));
    await h.core.whenIdle();
    assert.equal(alphaFiles(h).length, 5);
    assert.deepEqual(h.fs.filePaths(EXTERNAL_ROOT), [outsideAt(M3), outsideAt(NOW_STAMP)]);
    assert.deepEqual(h.trims, [{ project: undefined, removed: 2, bytes: 2000, limitBytes: 2000, stuck: false }]);
  });

  it('measures what the limit counts, live bytes: a save over the limit on disk but under it in live bytes trims nothing', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { daysLimit: 30 }), archive: true });
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261101100000.ts', data: noise(31, 2000) },
      { name: 'lib/util_20261120100000.ts', data: noise(32, 500) },
    ]);
    assert.equal(await h.core.purge(), 1);
    assert.ok((await deadBytesOf(h, NOVEMBER)) > 0, 'setup: the purge left no dead bytes');
    const limit = sizeOf(h, NOVEMBER) - 1000;
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { daysLimit: 30 }) };
    savedVersion(await save(h, SRC, 100));
    await h.core.whenIdle();
    assert.deepEqual(h.trims, []);
    assert.deepEqual(await h.archive.names(NOVEMBER), ['lib/util_20261120100000.ts']);
  });
});

describe('HistoryCore: a project the trim cannot bring under the limit', () => {
  /** main.ts at M1 and util.ts at U1, 1000 bytes each, a 1000-byte limit under newestVersions, and a save of main.ts. */
  async function stuckSave(): Promise<Harness> {
    const h = harness({ settings: limited(1000, 'newestVersions') });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    return h;
  }

  it("removes what it may and reports stuck when only the version just written and each file's newest are left", async () => {
    const h = await stuckSave();
    assert.deepEqual(alphaFiles(h), [WRITTEN, utilAt(U1)].sort());
    assert.deepEqual(h.trims, [{ project: ALPHA, removed: 1, bytes: 1000, limitBytes: 1000, stuck: true }]);
  });

  it('logs one warning for a stuck trim', async () => {
    const h = await stuckSave();
    assert.equal(h.log.warnings.length, 1, JSON.stringify(h.log.warnings));
  });

  it('lists the project no more on the next save inside SIZE_REFRESH_MS, and reports no second trim', async () => {
    const h = await stuckSave();
    assert.ok(
      h.fs.callsOf('readDirectory').some((call) => call.path === `${ROOT}/lib`),
      'setup: the first save did not list the project',
    );
    h.fs.clearCalls();
    h.now = NOW + 10 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.deepEqual(
      h.fs.callsOf('readDirectory').filter((call) => call.path === `${ROOT}/lib`),
      [],
      'the save listed the stuck project again',
    );
    assert.equal(h.trims.length, 1);
  });

  it('lists the project again on a save once SIZE_REFRESH_MS has passed', async () => {
    const h = await stuckSave();
    h.fs.clearCalls();
    h.now = NOW + SIZE_REFRESH_MS + 10 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.ok(
      h.fs.callsOf('readDirectory').some((call) => call.path === `${ROOT}/lib`),
      'the save after the refresh time did not list the project',
    );
  });
});

describe('HistoryCore.purge and storage.maxSizeMB', () => {
  /** Three versions of 1000 bytes in alpha, beta and _external each. */
  function seedThreeRoots(h: Harness): void {
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
      seed(h, betaAt(timestamp));
      seed(h, outsideAt(timestamp));
    }
  }

  it('trims every open project and _external to the limit', async () => {
    const h = harness({ settings: limited(2000) });
    seedThreeRoots(h);
    await h.core.purge();
    assert.deepEqual(alphaFiles(h), [mainAt(M3)]);
    assert.deepEqual(h.fs.filePaths(BETA_ROOT), [betaAt(M3)]);
    assert.deepEqual(h.fs.filePaths(EXTERNAL_ROOT), [outsideAt(M3)]);
  });

  it('reports one trim per project and one for _external', async () => {
    const h = harness({ settings: limited(2000) });
    seedThreeRoots(h);
    await h.core.purge();
    assert.deepEqual(h.trims.map((trim) => trim.project?.name ?? '_external').sort(), ['_external', 'alpha', 'beta']);
  });

  it('counts the versions the trim removed in what it returns', async () => {
    const h = harness({ settings: limited(2000) });
    seedThreeRoots(h);
    assert.equal(await h.core.purge(), 6);
  });

  it('adds the versions the trim removed to those daysLimit removed', async () => {
    const h = harness({ settings: limited(2000, 'oldestVersions', { daysLimit: 30 }) });
    seed(h, mainAt(stamp(2026, 10, 10, 10)));
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
    }
    assert.equal(await h.core.purge(), 3);
    assert.deepEqual(alphaFiles(h), [mainAt(M3)]);
  });

  it("may remove a file's last version, since no version was just written", async () => {
    const h = harness({ settings: limited(500) });
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
    }
    assert.equal(await h.core.purge(), 3);
    assert.deepEqual(alphaFiles(h), []);
  });

  it('trims nothing with storage.maxSizeMB 0', async () => {
    const h = harness({ settings: limited(0) });
    seedThreeRoots(h);
    assert.equal(await h.core.purge(), 0);
    assert.deepEqual(h.trims, []);
  });
});

describe('HistoryCore: compaction after a size trim', () => {
  /**
   * December's zip with main.ts at M1, M2, M3 and util.ts at U1, U2, 1000 raw bytes each, and a limit of the zip's own
   * size: a save of 1000 more bytes takes it over, and the trim drops two entries in place.
   */
  function overByOneSave(): { readonly h: ArchiveHarness; readonly limit: number } {
    const h = harness({ settings: limited(0), archive: true });
    h.archive.plant(DECEMBER, [
      { name: `lib/util_${U1}.ts`, data: noise(11, 1000) },
      { name: `src/main_${M1}.ts`, data: noise(12, 1000) },
      { name: `src/main_${M2}.ts`, data: noise(13, 1000) },
      { name: `src/main_${M3}.ts`, data: noise(14, 1000) },
      { name: `lib/util_${U2}.ts`, data: noise(15, 1000) },
    ]);
    const limit = sizeOf(h, DECEMBER);
    h.settings = { ...h.settings, ...limited(limit) };
    return { h, limit };
  }

  it('compacts the zip the trim touched when its dead bytes keep the project over the limit on disk', async () => {
    const { h } = overByOneSave();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(19, 1000) }));
    await h.core.whenIdle();
    await h.core.flushHeld();
    assert.equal(await deadBytesOf(h, DECEMBER), 0);
  });

  it('leaves the folder at or under the limit on disk after that compaction', async () => {
    const { h, limit } = overByOneSave();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(19, 1000) }));
    await h.core.whenIdle();
    await h.core.flushHeld();
    const { diskBytes } = await h.core.measureProject(ALPHA);
    assert.ok(diskBytes <= limit, `${diskBytes} bytes on disk over a limit of ${limit}`);
  });

  it('removes the bytes of the trimmed versions from the zip and keeps the version just written', async () => {
    const { h } = overByOneSave();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(19, 1000) }));
    await h.core.whenIdle();
    await h.core.flushHeld();
    const zip = h.fs.bytes(DECEMBER);
    assert.equal(contains(zip, noise(11, 1000)), false, 'util.ts at U1 is still in the zip');
    assert.equal(contains(zip, noise(12, 1000)), false, 'main.ts at M1 is still in the zip');
    assert.deepEqual(await h.archive.bytes(DECEMBER, `src/main_${NOW_STAMP}.ts`), noise(19, 1000));
  });

  it('leaves the dead bytes of a touched zip in place when the project is under the limit on disk anyway', async () => {
    const h = harness({ settings: limited(0), archive: true });
    // main.ts at Nov 10 in November's zip goes first, then a large plain main.ts at Nov 15, which is enough: util.ts stays.
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261110100000.ts', data: noise(21, 100) },
      { name: 'lib/util_20261125100000.ts', data: noise(22, 100) },
    ]);
    seed(h, mainAt('20261115100000'), 4000);
    h.settings = { ...h.settings, ...limited(sizeOf(h, NOVEMBER) + 4000) };
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(29, 100) }));
    await h.core.whenIdle();
    await h.core.flushHeld();
    assert.deepEqual(await h.archive.names(NOVEMBER), ['lib/util_20261125100000.ts'], 'setup: the trim did not drop the November entry');
    assert.equal(h.fs.isFile(mainAt('20261115100000')), false, 'setup: the trim did not remove the plain version');
    assert.ok((await deadBytesOf(h, NOVEMBER)) > 0, 'the zip was compacted');
    assert.equal(rewroteOver(h, NOVEMBER), false);
  });
});

/** alpha's lib folder: the size measure of alpha lists it, a save of main.ts does not. */
const LIB_DIR = `${ROOT}/lib`;

/** Event-loop turns a test gives a save, a flush or a switch that must not wait for a held size measure. */
const TURNS = 2000;

/** How many times alpha's lib folder was listed since the call log was last cleared. */
function libListings(h: Harness, folder = LIB_DIR): number {
  return h.fs.callsOf('readDirectory').filter((call) => call.path === folder).length;
}

/** Waits until the size measure set off by a save is held at the gate. */
async function measureHeld(gate: FolderGate): Promise<void> {
  await until(() => gate.held() > 0, 'the size measure reaching the held folder', TURNS);
}

/**
 * Runs `body` with every listing of alpha's lib folder held, as a slow disk would hold it, then opens the gate and lets
 * what waited run out, whether `body` passed or failed.
 */
async function withLibHeld(h: Harness, body: (gate: FolderGate) => Promise<void>): Promise<void> {
  const gate = gateFolderLooks(h.fs, LIB_DIR);
  try {
    await body(gate);
  } finally {
    gate.open();
    await settleLonger();
  }
}

describe('HistoryCore: the size check after a save runs off the save path', () => {
  it('resolves a save with its version written while the first size measure of its root is held', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    await withLibHeld(h, async () => {
      const saving = track(save(h, SRC));
      await until(saving.done, 'the save while its size measure was held', TURNS);
      assert.equal(h.fs.text(WRITTEN), 'w'.repeat(1000));
    });
  });

  it('trims nothing while the size measure is still held after the save resolved', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    await withLibHeld(h, async (gate) => {
      const saving = track(save(h, SRC));
      await until(saving.done, 'the save while its size measure was held', TURNS);
      await measureHeld(gate);
      assert.equal(alphaFiles(h).length, 6);
      assert.deepEqual(h.trims, []);
    });
  });

  it('trims the project once the held measure ends, by the time whenIdle resolves', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    const gate = gateFolderLooks(h.fs, LIB_DIR);
    const saving = save(h, SRC);
    await measureHeld(gate);
    gate.open();
    savedVersion(await saving);
    await h.core.whenIdle();
    assert.deepEqual(alphaFiles(h), [mainAt(M2), mainAt(M3), WRITTEN, utilAt(U2)].sort());
    assert.equal(h.trims.length, 1);
  });
});

describe('HistoryCore: a save while a size check is pending', () => {
  /** main.ts at Dec 1 08:00, the oldest version of the project. */
  const M0 = stamp(2026, 12, 1, 8);
  /** util.ts at Dec 2 09:00, the newest version of util.ts. */
  const UD2 = stamp(2026, 12, 2, 9);
  /** The version the second save writes, a second after NOW. */
  const SECOND_WRITTEN = mainAt(stamp(2026, 12, 4, 12, 0, 1));

  /**
   * Saves main.ts at NOW, and again a second later while the size measure the first save set off is held at alpha's lib
   * folder; then lets the measure go on and waits for whenIdle.
   */
  async function twoSavesOneCheck(h: Harness): Promise<void> {
    await withLibHeld(h, async (gate) => {
      const first = track(save(h, SRC));
      await until(first.done, 'the first save while its size measure was held', TURNS);
      await measureHeld(gate);
      h.now = NOW + SECOND;
      const second = track(save(h, SRC, 1000, 'x'));
      await until(second.done, 'the second save while a size check was pending', TURNS);
    });
    await h.core.whenIdle();
  }

  it('schedules no second size check: the project is measured once', async () => {
    const h = harness({ settings: limited(5000) });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    await twoSavesOneCheck(h);
    assert.deepEqual(alphaFiles(h), [mainAt(M1), WRITTEN, SECOND_WRITTEN, utilAt(U1)].sort(), 'setup: the saves did not write');
    assert.equal(libListings(h), 1);
  });

  /**
   * main.ts at M0 and util.ts at U1 and UD2, 1000 bytes each, plus the two saves: 5000 bytes over a 3000-byte limit, so
   * 2150 bytes must go. Under oldestFiles main.ts is the oldest file and both versions just written belong to it; under
   * newestVersions the first of them would go first.
   */
  const LEFT: Readonly<Record<TrimOrder, readonly string[]>> = {
    oldestVersions: [WRITTEN, SECOND_WRITTEN],
    newestVersions: [WRITTEN, SECOND_WRITTEN, utilAt(UD2)],
    oldestFiles: [WRITTEN, SECOND_WRITTEN],
  };

  for (const order of ['oldestVersions', 'newestVersions', 'oldestFiles'] as const) {
    it(`keeps both versions written while the check was pending under ${order}`, async () => {
      const h = harness({ settings: limited(3000, order) });
      seed(h, mainAt(M0));
      seed(h, utilAt(U1));
      seed(h, utilAt(UD2));
      await twoSavesOneCheck(h);
      assert.equal(h.trims.length, 1, 'setup: no trim ran');
      assert.deepEqual(alphaFiles(h), [...LEFT[order]].sort());
    });
  }
});

describe('HistoryCore: a size check and the end of the window (deactivate)', () => {
  it('lets flushHeld resolve and dispose return while a first size measure is held', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    await withLibHeld(h, async (gate) => {
      track(save(h, SRC));
      await measureHeld(gate);
      const flushed = track(h.core.flushHeld());
      await until(flushed.done, 'flushHeld while a size measure was held', TURNS);
      h.core.dispose();
    });
  });

  it('trims nothing and reports nothing when a measure held over flushHeld and dispose ends', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    await withLibHeld(h, async (gate) => {
      track(save(h, SRC));
      await measureHeld(gate);
      const flushed = track(h.core.flushHeld());
      await until(flushed.done, 'flushHeld while a size measure was held', TURNS);
      h.core.dispose();
    });
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle once the held measure ended after dispose', TURNS);
    assert.deepEqual(alphaFiles(h), [...[M1, M2, M3].map(mainAt), WRITTEN, ...[U1, U2].map(utilAt)].sort());
    assert.deepEqual(h.trims, []);
  });

  it('starts no size check for the held version flushHeld writes', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { mergeWindow: 60 }) });
    seedFive(h);
    savedVersion(await save(h, SRC));
    h.now = NOW + 5 * SECOND;
    const held = await save(h, SRC, 1000, 'x', { time: NOW + 5 * SECOND });
    assert.equal(held.saved, false, 'setup: the second save was not held');
    // Over the limit from here on: only a check the flushed write set off would list the project.
    h.settings = { ...h.settings, ...limited(5000, 'oldestVersions', { mergeWindow: 60 }) };
    h.fs.clearCalls();
    await h.core.flushHeld();
    await h.core.whenIdle();
    assert.equal(h.fs.isFile(mainAt(stamp(2026, 12, 4, 12, 0, 5))), true, 'setup: flushHeld did not write the held version');
    assert.equal(libListings(h), 0);
    assert.deepEqual(h.trims, []);
  });
});

describe('HistoryCore: a storage switch while a size check is pending', () => {
  /** alpha's storage root in folder mode, under the default storage folder. */
  const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;

  /**
   * seedFive and a save of main.ts over a 5000-byte limit; while the size measure of that save is held at alpha's lib
   * folder, storage switches to folder mode without a move. Then the measure goes on, and whenIdle resolves.
   */
  async function switchedWhileHeld(h: Harness): Promise<void> {
    seedFive(h);
    await withLibHeld(h, async (gate) => {
      track(save(h, SRC));
      await measureHeld(gate);
      h.settings = { ...h.settings, storageMode: 'folder' };
      const switched = track(h.core.applyStorageSettings(false));
      await until(switched.done, 'the switch to folder mode while a size measure was held', TURNS);
    });
    await h.core.whenIdle();
  }

  it('trims nothing in the old root after the switch', async () => {
    const h = harness({ settings: limited(5000) });
    await switchedWhileHeld(h);
    assert.deepEqual(alphaFiles(h), [...[M1, M2, M3].map(mainAt), WRITTEN, ...[U1, U2].map(utilAt)].sort());
  });

  it('reports no trim of the old root after the switch', async () => {
    const h = harness({ settings: limited(5000) });
    await switchedWhileHeld(h);
    assert.deepEqual(h.trims, []);
  });

  it('measures the new root on its own on a later save there, without the old root over the limit', async () => {
    const h = harness({ settings: limited(5000) });
    await switchedWhileHeld(h);
    const seeded = [U1, stamp(2026, 12, 2, 9), stamp(2026, 12, 3, 9), stamp(2026, 12, 3, 13)].map((timestamp) => `${FOLDER_ROOT}/lib/util_${timestamp}.ts`);
    for (const versionPath of seeded) {
      seed(h, versionPath);
    }
    h.fs.clearCalls();
    h.now = NOW + SECOND;
    // 4000 bytes and this save: exactly at the limit in the new root, while the old root holds 6000.
    const outcome = savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.ok(outcome.version.versionPath.startsWith(`${FOLDER_ROOT}/`), `setup: saved to ${outcome.version.versionPath}`);
    assert.equal(libListings(h, `${FOLDER_ROOT}/lib`), 1, 'the save did not measure the new root');
    assert.deepEqual(h.trims, []);
  });
});

describe('HistoryCore: the change event after a size trim', () => {
  it('names every source file the trim removed versions of', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    // Under oldestVersions the trim removes main.ts at M1 and util.ts at U1; the save itself touched main.ts only.
    assert.equal(h.trims.length, 1, 'setup: no trim ran');
    const naming = h.changes.filter((change) => change.sourcePaths?.includes(LIB) === true);
    assert.deepEqual(
      naming.map((change) => [...(change.sourcePaths ?? [])].sort()),
      [[LIB, SRC].sort()],
      JSON.stringify(h.changes),
    );
  });
});

describe('HistoryCore: a project with two roots after a move that stopped part way', () => {
  const NEXT = '/data2';
  const FROM_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const TO_ROOT = `${NEXT}/alpha-${ALPHA_HASH}`;
  /** main.ts at M1, M2 and M3 in December's zip: the same zip at both places of the move. */
  const ITEMS = [M1, M2, M3].map((timestamp, index) => ({ name: `src/main_${timestamp}.ts`, data: noise(41 + index, 1000) }));

  /** A journal of a move from /data to /data2 that started on alpha's root and stopped: alpha has a root at both. */
  function stoppedMove(): MoveJournalPort {
    const state = new Map<string, unknown>([
      [STATE_KEYS.pendingStorageMove, { previous: { mode: 'folder', folder: DATA }, next: { mode: 'folder', folder: NEXT }, done: [], started: [ALPHA.root] }],
    ]);
    return {
      read: (): unknown => state.get(STATE_KEYS.pendingStorageMove),
      write: (value: unknown): Promise<void> => {
        state.set(STATE_KEYS.pendingStorageMove, value);
        return Promise.resolve();
      },
    };
  }

  it('trims nothing on a save when only the zip counted at both roots takes the project over the limit', async () => {
    const folderMode: Partial<StoreSettings> = { storageMode: 'folder', storageFolder: NEXT };
    const h = harness({ settings: limited(0, 'oldestVersions', folderMode), archive: true, moveJournal: stoppedMove() });
    for (const root of [FROM_ROOT, TO_ROOT]) {
      h.fs.writeOutside(`${root}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
      h.archive.plant(`${root}/history-2026-12.zip`, ITEMS);
    }
    const zip = sizeOf(h, `${FROM_ROOT}/history-2026-12.zip`);
    // One zip and the save fit under the limit; the zip counted twice does not.
    h.settings = { ...h.settings, ...limited(zip + 2000, 'oldestVersions', folderMode) };
    const roots = h.core.storageRoots();
    assert.ok(roots.includes(FROM_ROOT) && roots.includes(TO_ROOT), `setup: alpha does not have both roots: ${JSON.stringify(roots)}`);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(49, 500) }));
    await h.core.whenIdle();
    assert.deepEqual(h.trims, []);
    for (const root of [FROM_ROOT, TO_ROOT]) {
      const names = (await h.archive.names(`${root}/history-2026-12.zip`)) ?? [];
      assert.deepEqual(
        ITEMS.map((item) => item.name).filter((name) => !names.includes(name)),
        [],
        `versions gone from ${root}`,
      );
    }
  });

  it('logs the line that it left the size alone once over ten saves, not once per save', async () => {
    const folderMode: Partial<StoreSettings> = { storageMode: 'folder', storageFolder: NEXT };
    const h = harness({ settings: limited(5000, 'oldestVersions', folderMode), moveJournal: stoppedMove() });
    const roots = h.core.storageRoots();
    assert.ok(roots.includes(FROM_ROOT) && roots.includes(TO_ROOT), `setup: alpha does not have both roots: ${JSON.stringify(roots)}`);
    for (let index = 0; index < 10; index++) {
      h.now = NOW + index * SECOND;
      savedVersion(await save(h, SRC, 100, String.fromCharCode(97 + index)));
      await h.core.whenIdle();
    }
    const lines = h.log.debugs.filter((line) => line.includes('size of the history of alpha'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
  });
});

describe('HistoryCore: no new size pass within SIZE_REFRESH_MS after a pass that ended over the limit', () => {
  /** Two more saves of main.ts, 10 and 20 seconds after NOW, each waited out. */
  async function twoMoreSaves(h: Harness): Promise<void> {
    for (const [offset, fill] of [
      [10, 'x'],
      [20, 'y'],
    ] as const) {
      h.now = NOW + offset * SECOND;
      savedVersion(await save(h, SRC, 1000, fill));
      await h.core.whenIdle();
    }
  }

  it('lists the project no more after a trim that may not write the zips holding what it would remove', async () => {
    const h = harness({ settings: limited(3000), archive: { mayWriteArchives: () => false } });
    h.archive.plant(DECEMBER, [
      { name: `src/main_${M1}.ts`, data: noise(51, 1000) },
      { name: `lib/util_${U1}.ts`, data: noise(52, 1000) },
      { name: `src/main_${M2}.ts`, data: noise(53, 1000) },
      { name: `src/main_${M3}.ts`, data: noise(54, 1000) },
      { name: `lib/util_${U2}.ts`, data: noise(55, 1000) },
    ]);
    // A plain version in lib, newer than every archived one, so the trim picks only archived versions.
    seed(h, utilAt(stamp(2026, 12, 3, 12)), 100);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.ok(libListings(h) >= 1, 'setup: the first save did not measure the project');
    assert.ok((await h.core.measureProject(ALPHA)).liveBytes > 3000, 'setup: the project got under the limit');
    h.fs.clearCalls();
    await twoMoreSaves(h);
    assert.equal(libListings(h), 0);
  });

  it('lists the project no more after a trim that failed with an error', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    // The first listing of lib (the measure) works; the next one, inside the trim, fails.
    const original = h.fs.readDirectory.bind(h.fs);
    let libLooks = 0;
    h.fs.readDirectory = async (folderPath: string) => {
      if (folderPath === LIB_DIR) {
        libLooks += 1;
        if (libLooks === 2) {
          throw new Error(`EIO: injected listing failure: ${folderPath}`);
        }
      }
      return original(folderPath);
    };
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.ok(libLooks >= 2, 'setup: the trim did not list lib a second time');
    assert.ok(h.log.warnings.length >= 1, 'setup: the failed trim logged nothing');
    h.fs.clearCalls();
    await twoMoreSaves(h);
    assert.equal(libListings(h), 0);
  });
});

describe('HistoryCore: what the size check adds for a save that retention offsets', () => {
  it('measures the project once over ten same-size saves of a file at maxVersionsPerFile, just under the limit', async () => {
    const h = harness({ settings: limited(4500, 'oldestVersions', { maxVersionsPerFile: 3 }) });
    for (const timestamp of [M1, M2, M3]) {
      seed(h, mainAt(timestamp));
    }
    seed(h, utilAt(U1));
    // Each save writes 1000 bytes and retention drops a 1000-byte version: the project stays at 4000 bytes.
    for (let index = 0; index < 10; index++) {
      h.now = NOW + index * SECOND;
      savedVersion(await save(h, SRC, 1000, String.fromCharCode(97 + index)));
      await h.core.whenIdle();
      if (index === 0) {
        assert.ok(libListings(h) >= 1, 'setup: the first save did not measure the project');
        h.fs.clearCalls();
      }
    }
    assert.equal(alphaFiles(h).length, 4, 'setup: retention did not keep three versions of main.ts');
    assert.equal(libListings(h), 0);
  });
});

describe('HistoryCore: the held write at the end of a merge window', () => {
  it('sets off a size check like a save, and the project is trimmed', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { mergeWindow: 60 }) });
    seedFive(h);
    savedVersion(await save(h, SRC));
    h.now = NOW + 5 * SECOND;
    const held = await save(h, SRC, 1000, 'x', { time: NOW + 5 * SECOND });
    assert.equal(held.saved, false, 'setup: the second save was not held');
    // Over the limit from here on; the first save, written under no limit, set off no check.
    h.settings = { ...h.settings, ...limited(5000, 'oldestVersions', { mergeWindow: 60 }) };
    await h.timers.advanceTo(NOW + 60 * SECOND);
    await h.core.whenIdle();
    assert.equal(h.fs.isFile(mainAt(stamp(2026, 12, 4, 12, 0, 5))), true, 'setup: the window end did not write the held version');
    assert.equal(h.trims.length, 1);
  });
});

/**
 * Holds the first listing of `folder` from now on, and only that one: the folder is listed when the call comes, and the
 * answer waits until the gate opens, as a slow disk that already read the folder would. Later listings go through at once.
 */
function holdFirstListing(fs: FakeFileSystem, folder: string): FolderGate {
  const original = fs.readDirectory.bind(fs);
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  fs.readDirectory = async (folderPath: string) => {
    if (folderPath !== folder || held > 0) {
      return original(folderPath);
    }
    held += 1;
    const entries = await original(folderPath);
    await opened;
    return entries;
  };
  return { held: () => held, open: () => release() };
}

/** Two more saves of main.ts, 10 and 20 seconds after NOW, each waited out. */
async function twoLaterSaves(h: Harness): Promise<void> {
  for (const [offset, fill] of [
    [10, 'x'],
    [20, 'y'],
  ] as const) {
    h.now = NOW + offset * SECOND;
    savedVersion(await save(h, SRC, 1000, fill));
    await h.core.whenIdle();
  }
}

describe('HistoryCore: a size trim already queued when the store drains', () => {
  const OTHER = '/w/alpha/other/x.ts';
  const OTHER_DIR = `${ROOT}/other`;
  /** main.ts at Dec 1 08:00: main.ts is the oldest file of the project. */
  const M0 = stamp(2026, 12, 1, 8);
  /** util.ts at Dec 2 09:00. */
  const UD2 = stamp(2026, 12, 2, 9);
  /** The version the second save of main.ts writes, a second after NOW. */
  const SECOND_WRITTEN = mainAt(stamp(2026, 12, 4, 12, 0, 1));

  /**
   * main.ts at M0, util.ts at U1 and UD2 and other/x.ts at Dec 3 14:00, 1000 bytes each, under a 3000-byte limit.
   * - A save of main.ts sets off a check whose measure is held at lib.
   * - A save of other/x.ts holds the write queue at its listing of other, and a second save of main.ts queues behind it.
   * - The measure ends over the limit, so its trim queues behind that second save.
   * - The store drains (flushHeld), and only then does the queue go on.
   */
  async function drainWithTrimQueued(h: Harness): Promise<void> {
    seed(h, mainAt(M0));
    seed(h, utilAt(U1));
    seed(h, utilAt(UD2));
    seed(h, `${OTHER_DIR}/x_${stamp(2026, 12, 3, 14)}.ts`);
    const lib = gateFolderLooks(h.fs, LIB_DIR);
    let queue: FolderGate | undefined;
    try {
      const first = track(save(h, SRC));
      await until(first.done, 'the first save of main.ts', TURNS);
      await measureHeld(lib);
      const holding = holdFirstListing(h.fs, OTHER_DIR);
      queue = holding;
      track(save(h, OTHER));
      await until(() => holding.held() > 0, 'the save of other/x.ts holding the write queue', TURNS);
      h.now = NOW + SECOND;
      track(save(h, SRC, 1000, 'x'));
      lib.open();
      // The measure ends over the limit and queues its trim behind the second save of main.ts.
      await settleLonger(200);
      const flushed = track(h.core.flushHeld());
      holding.open();
      await until(flushed.done, 'flushHeld once the queue went on', TURNS);
    } finally {
      lib.open();
      queue?.open();
      await settleLonger();
    }
    await h.core.whenIdle();
  }

  it('runs the trim that was queued before the drain', async () => {
    const h = harness({ settings: limited(3000, 'oldestFiles') });
    await drainWithTrimQueued(h);
    assert.equal(h.trims.length, 1);
    assert.equal(h.fs.isFile(mainAt(M0)), false);
  });

  it('keeps the version of a save that ran during the drain, ahead of the queued trim, under oldestFiles', async () => {
    const h = harness({ settings: limited(3000, 'oldestFiles') });
    await drainWithTrimQueued(h);
    assert.equal(h.trims.length, 1, 'setup: the queued trim did not run');
    assert.equal(h.fs.isFile(SECOND_WRITTEN), true, JSON.stringify(alphaFiles(h)));
  });
});

describe('HistoryCore: the size a check records includes the saves that joined it', () => {
  it('sees the bytes of a save that joined during the measure on the next save', async () => {
    const h = harness({ settings: limited(4500) });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    // The measure lists lib first thing and is held there; the save of util.ts then writes into lib, after that listing.
    const gate = holdFirstListing(h.fs, LIB_DIR);
    try {
      const first = track(save(h, SRC));
      await until(first.done, 'the save of main.ts', TURNS);
      await measureHeld(gate);
      h.now = NOW + SECOND;
      const joined = track(save(h, LIB));
      await until(joined.done, 'the save of util.ts while the measure was held', TURNS);
    } finally {
      gate.open();
      await settleLonger();
    }
    await h.core.whenIdle();
    assert.deepEqual(h.trims, [], 'setup: 4000 bytes over a 4500-byte limit were trimmed');
    h.fs.clearCalls();
    // 4000 bytes known with the joined save, 5000 with this one: over the limit, so this save sets off a pass.
    h.now = NOW + 2 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.ok(libListings(h) >= 1, 'the save over the limit set off no pass');
  });
});

describe('HistoryCore: relocate while a size check is pending', () => {
  const DATA_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const OLD_ROOT = `${DATA}/${folderRootName('/w/old', path.posix)}`;
  const OLD_VERSION = `${OLD_ROOT}/src/main_${stamp(2026, 11, 20, 9)}.ts`;

  it('trims nothing once the measure held over the relocate ends', async () => {
    const h = harness({ settings: limited(5000, 'oldestVersions', { storageMode: 'folder', storageFolder: DATA }) });
    const seeded = [...[M1, M2, M3].map((t) => `${DATA_ROOT}/src/main_${t}.ts`), ...[U1, U2].map((t) => `${DATA_ROOT}/lib/util_${t}.ts`)];
    h.fs.writeOutside(`${DATA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    for (const versionPath of seeded) {
      seed(h, versionPath);
    }
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }));
    h.fs.writeOutside(OLD_VERSION, 'old main');
    const gate = gateFolderLooks(h.fs, `${DATA_ROOT}/lib`);
    try {
      const saving = track(save(h, SRC));
      await until(saving.done, 'the save of main.ts', TURNS);
      await measureHeld(gate);
      const relocated = track(h.core.relocate(OLD_ROOT, ALPHA));
      await until(relocated.done, 'the relocate while a size measure was held', TURNS);
    } finally {
      gate.open();
      await settleLonger();
    }
    await h.core.whenIdle();
    assert.equal(h.fs.isFile(`${DATA_ROOT}/src/main_${stamp(2026, 11, 20, 9)}.ts`), true, 'setup: the relocate did not move the old version');
    assert.deepEqual(h.trims, []);
    assert.deepEqual(
      seeded.filter((versionPath) => !h.fs.isFile(versionPath)),
      [],
    );
  });
});

describe('HistoryCore: a size measure that fails', () => {
  /** seedFive and a save over a 5000-byte limit whose measure fails at its listing of lib with `code` (EIO without). */
  async function failedMeasure(code?: string): Promise<Harness> {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    h.fs.failNext('readDirectory', (call) => call.path === LIB_DIR, code);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    return h;
  }

  it("logs a warning that it couldn't check the size of the project's history", async () => {
    const h = await failedMeasure();
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith("Couldn't check the size of the history of alpha")).length,
      1,
      JSON.stringify(h.log.warnings),
    );
  });

  it('lists the project no more on saves within SIZE_REFRESH_MS after the failure', async () => {
    const h = await failedMeasure();
    h.fs.clearCalls();
    await twoLaterSaves(h);
    assert.equal(libListings(h), 0);
  });
});

describe('HistoryCore: a root deleted while its size measure reads it', () => {
  /** seedFive and a save over a 5000-byte limit; while the measure is held at lib, the root is deleted, and lib is gone. */
  async function rootGoneDuringMeasure(): Promise<Harness> {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    await withLibHeld(h, async (gate) => {
      const saving = track(save(h, SRC));
      await until(saving.done, 'the save of main.ts', TURNS);
      await measureHeld(gate);
      h.fs.deleteOutside(ROOT);
      h.fs.failNext('readDirectory', (call) => call.path === LIB_DIR, 'ENOENT');
    });
    await h.core.whenIdle();
    return h;
  }

  it("logs no warning that it couldn't check the size", async () => {
    const h = await rootGoneDuringMeasure();
    assert.equal(h.fs.isFolder(ROOT), false, 'setup: the root is still there');
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith("Couldn't check the size")),
      [],
    );
  });

  it('logs one debug line about the size check of the project', async () => {
    const h = await rootGoneDuringMeasure();
    const lines = h.log.debugs.filter((line) => line.includes('size of the history of alpha'));
    assert.equal(lines.length, 1, JSON.stringify(h.log.debugs));
  });
});

describe('HistoryCore: what the size check knew before storage.maxSizeMB or storage.trimOrder changed', () => {
  it('trims on the first save after the limit comes back, though saves made with no limit took the project over it', async () => {
    const h = harness({ settings: limited(5000) });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.deepEqual(h.trims, [], 'setup: 3000 bytes under a 5000-byte limit were trimmed');
    h.settings = { ...h.settings, storageMaxSizeMB: 0 };
    for (let index = 1; index <= 3; index++) {
      h.now = NOW + index * SECOND;
      savedVersion(await save(h, SRC, 1000, String.fromCharCode(97 + index)));
      await h.core.whenIdle();
    }
    // 6000 bytes now, over the limit that comes back; this save makes 7000.
    h.settings = { ...h.settings, ...limited(5000) };
    h.now = NOW + 4 * SECOND;
    savedVersion(await save(h, SRC, 1000, 'z'));
    await h.core.whenIdle();
    assert.equal(h.trims.length, 1, 'no size trim ran once the store was idle after the save');
  });

  /** main.ts at M1 and util.ts at U1, a 1000-byte limit under newestVersions, and a save of main.ts: the trim ends stuck. */
  async function stuckProject(): Promise<Harness> {
    const h = harness({ settings: limited(1000, 'newestVersions') });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.equal(h.trims[0]?.stuck, true, `setup: the trim did not end stuck: ${JSON.stringify(h.trims)}`);
    h.fs.clearCalls();
    return h;
  }

  /** A save of main.ts at the same second as the one before (the clock is not moved), with other content. */
  async function saveAgainNow(h: Harness): Promise<void> {
    savedVersion(await save(h, SRC, 1000, 'q'));
    await h.core.whenIdle();
  }

  it('measures a stuck project again on the next save once storage.maxSizeMB changes, without waiting SIZE_REFRESH_MS', async () => {
    const h = await stuckProject();
    h.settings = { ...h.settings, ...limited(1500, 'newestVersions') };
    await saveAgainNow(h);
    assert.ok(libListings(h) >= 1, 'the save after the limit changed did not measure the project');
  });

  it('measures a stuck project again on the next save once storage.trimOrder changes, without waiting SIZE_REFRESH_MS', async () => {
    const h = await stuckProject();
    h.settings = { ...h.settings, ...limited(1000, 'oldestVersions') };
    await saveAgainNow(h);
    assert.ok(libListings(h) >= 1, 'the save after the trim order changed did not measure the project');
  });

  it('measures a project in back-off after a failed measure again on the next save once storage.maxSizeMB changes', async () => {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    h.fs.failNext('readDirectory', (call) => call.path === LIB_DIR);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.ok(h.log.warnings.some((line) => line.startsWith("Couldn't check the size")), 'setup: the measure did not fail');
    h.fs.clearCalls();
    h.settings = { ...h.settings, ...limited(6000) };
    await saveAgainNow(h);
    assert.ok(libListings(h) >= 1, 'the save after the limit changed did not measure the project');
  });
});

describe('HistoryCore: a folder that goes away while the size measure walks the root', () => {
  const PKG = `${ROOT}/pkg`;
  /** The folder that goes away. */
  const DEEP = `${PKG}/deep`;
  /** A folder next to it that stays. */
  const OTHER_PKG = `${PKG}/other`;

  /**
   * main.ts at M1 and M2, pkg/deep/x.ts and pkg/other/y.ts, 1000 bytes each, under a 5000-byte limit. The first listing
   * of pkg/deep runs `replace` (which takes the folder away) and then fails with `code`, as the disk would.
   */
  function nestedRoot(code: 'ENOENT' | 'ENOTDIR', replace: (h: Harness) => void): Harness {
    const h = harness({ settings: limited(5000) });
    seed(h, mainAt(M1));
    seed(h, mainAt(M2));
    seed(h, `${DEEP}/x_${stamp(2026, 12, 2, 9)}.ts`);
    seed(h, `${OTHER_PKG}/y_${stamp(2026, 12, 2, 10)}.ts`);
    const original = h.fs.readDirectory.bind(h.fs);
    let gone = false;
    h.fs.readDirectory = async (folderPath: string) => {
      if (folderPath === DEEP && !gone) {
        gone = true;
        replace(h);
        h.fs.failNext('readDirectory', (call) => call.path === DEEP, code);
      }
      return original(folderPath);
    };
    return h;
  }

  /** pkg/deep deleted under the measure: its listing fails with ENOENT. */
  function deletedDuringWalk(): Harness {
    return nestedRoot('ENOENT', (h) => h.fs.deleteOutside(DEEP));
  }

  /** pkg/deep replaced by a file under the measure: its listing fails with ENOTDIR. */
  function replacedByFile(): Harness {
    return nestedRoot('ENOTDIR', (h) => {
      h.fs.deleteOutside(DEEP);
      h.fs.writeOutside(DEEP, 'not a folder any more');
    });
  }

  /** The first save of main.ts, and the wait for whenIdle, which must resolve. */
  async function firstSave(h: Harness): Promise<void> {
    savedVersion(await save(h, SRC));
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle after the measure that lost a folder', TURNS);
  }

  /** After the first save: a second save that takes the project over the limit, and whether its check listed pkg/other. */
  async function nextCheckListed(h: Harness): Promise<boolean> {
    h.fs.clearCalls();
    h.now = NOW + SECOND;
    // 4000 bytes known after the first save, 5500 with this one: over the limit, so the save sets off a pass.
    savedVersion(await save(h, SRC, 1500, 'x'));
    await h.core.whenIdle();
    return libListings(h, OTHER_PKG) >= 1;
  }

  for (const [label, build] of [
    ['deleted (ENOENT)', deletedDuringWalk],
    ['replaced by a file (ENOTDIR)', replacedByFile],
  ] as const) {
    it(`lets whenIdle resolve when a folder is ${label} under the measure`, async () => {
      const h = build();
      await firstSave(h);
      assert.equal(h.fs.isFolder(DEEP), false, 'setup: the folder was not taken away');
    });

    it(`logs no warning or error when a folder is ${label} under the measure`, async () => {
      const h = build();
      await firstSave(h);
      assert.deepEqual({ warnings: h.log.warnings, errors: h.log.errors }, { warnings: [], errors: [] });
    });

    it(`measures normally on the next save's check after a folder was ${label} under the measure`, async () => {
      const h = build();
      await firstSave(h);
      assert.equal(await nextCheckListed(h), true, "the next save's check did not measure the project");
    });
  }
});

describe('HistoryCore: a size trim that removes nothing because the zip is locked', () => {
  /**
   * November's zip with main.ts at Nov 10 and 11 and util.ts at Nov 12, 1000 raw bytes each, locked by another live
   * window, and a limit of the zip's size plus 500: a save of 1000 bytes takes the project over, and every version the
   * trim may take is in the locked zip.
   */
  function lockedOverLimit(): ArchiveHarness {
    const h = harness({ settings: limited(0), archive: true });
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261110100000.ts', data: noise(61, 1000) },
      { name: 'src/main_20261111100000.ts', data: noise(62, 1000) },
      { name: 'lib/util_20261112100000.ts', data: noise(63, 1000) },
    ]);
    h.settings = { ...h.settings, ...limited(sizeOf(h, NOVEMBER) + 500) };
    h.archive.plantLock(NOVEMBER);
    return h;
  }

  /** A save of main.ts with `seedValue`'s random content at `time`, and the wait for whenIdle. */
  async function saveAt(h: ArchiveHarness, time: number, seedValue: number): Promise<void> {
    h.now = time;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(seedValue, 1000) }));
    await h.core.whenIdle();
  }

  /** The info lines of the size trim that say it removed nothing because the archives holding the versions are busy. */
  function busyLockLines(h: Harness): string[] {
    return h.log.infos.filter((line) => line.includes('removed nothing: the archives') && line.includes('are busy'));
  }

  /**
   * The lock and write calls of the archive port on November's zip or a file next to it named after it (its lock among
   * them): what a trim retry does. A save's own read of the zip's directory (a `stamp`) doesn't count.
   */
  function novemberLockOrWriteCalls(h: ArchiveHarness): ArchiveCall[] {
    return h.archive.files
      .callsOf(...LOCK_OR_WRITE_OPS)
      .filter((call) => call.path.startsWith(NOVEMBER) || (call.to?.startsWith(NOVEMBER) ?? false));
  }

  // The next save comes past the 30 s a held-back trim waits before it is tried again.
  it('trims on the next save once the lock is released, though the trim while it was held removed nothing', async () => {
    const h = lockedOverLimit();
    await saveAt(h, NOW, 64);
    assert.deepEqual(h.trims, [], 'setup: a trim was reported while the zip was locked');
    assert.equal((await h.archive.names(NOVEMBER))?.length, 3, 'setup: the locked zip lost versions');
    h.fs.deleteOutside(lockPathOf(NOVEMBER));
    await saveAt(h, NOW + 31 * SECOND, 65);
    assert.equal(h.trims.length, 1, `no trim on the save after the lock was released; log: ${JSON.stringify([...h.log.warnings, ...h.log.debugs])}`);
  });

  it('waits 30 s before it tries a held-back trim again: no pass at +5 s, a trim at +31 s once the lock is released', async () => {
    const h = lockedOverLimit();
    await saveAt(h, NOW, 64);
    assert.deepEqual(h.trims, [], 'setup: a trim was reported while the zip was locked');
    h.archive.files.clearCalls();
    await saveAt(h, NOW + 5 * SECOND, 65);
    assert.deepEqual(novemberLockOrWriteCalls(h), [], 'the save 5 s after a held-back trim tried the locked zip again');
    h.fs.deleteOutside(lockPathOf(NOVEMBER));
    await saveAt(h, NOW + 31 * SECOND, 66);
    assert.equal(h.trims.length, 1, 'no trim on the save 31 s after the held-back one, once the lock was released');
  });

  it('logs the busy line again for a second busy episode, after a purge found the project under the limit in between', async () => {
    const h = harness({ settings: limited(0, 'newestVersions', { daysLimit: 30 }), archive: true });
    // main.ts at Nov 10 to 13 can go under newestVersions; util.ts at Nov 15 is the newest of its file and stays.
    h.archive.plant(NOVEMBER, [
      ...[10, 11, 12, 13].map((day, index) => ({ name: `src/main_202611${day}100000.ts`, data: noise(71 + index, 1000) })),
      { name: 'lib/util_20261115100000.ts', data: noise(75, 1000) },
    ]);
    // The only version of its file, so the trim keeps it; expired, so Purge removes it.
    seed(h, `${ROOT}/old/gone_20261001100000.ts`, 3000);
    const limit = sizeOf(h, NOVEMBER) + 1500;
    h.settings = { ...h.settings, ...limited(limit, 'newestVersions', { daysLimit: 30 }) };
    h.archive.plantLock(NOVEMBER);
    await saveAt(h, NOW, 76);
    assert.equal(busyLockLines(h).length, 1, `setup: episode 1 logged no busy line: ${JSON.stringify(h.log.infos)}`);
    await h.core.purge();
    await h.core.whenIdle();
    assert.equal(h.fs.isFile(`${ROOT}/old/gone_20261001100000.ts`), false, 'setup: the purge did not remove the expired version');
    assert.ok((await h.core.measureProject(ALPHA)).liveBytes <= limit, 'setup: the purge left the project over the limit');
    // Episode 2 saves util.ts: main.ts at NOW is now the newest of its file, so every version the trim may take is in the
    // locked zip again.
    h.now = NOW + 40 * SECOND;
    savedVersion(await h.core.saveVersion(LIB, { kind: 'save', content: noise(77, 1000) }));
    await h.core.whenIdle();
    assert.deepEqual(h.trims, [], `setup: episode 2 trimmed something: ${JSON.stringify(h.log.infos)}`);
    assert.equal(busyLockLines(h).length, 2, JSON.stringify(h.log.infos));
  });

  it('logs one line about the busy lock over two saves while it is held', async () => {
    const h = lockedOverLimit();
    await saveAt(h, NOW, 64);
    await saveAt(h, NOW + 10 * SECOND, 65);
    assert.equal(h.trims.length, 0, 'setup: a trim was reported while the zip was locked');
    assert.equal(busyLockLines(h).length, 1, JSON.stringify([...h.log.warnings, ...h.log.infos, ...h.log.debugs]));
  });
});

describe('HistoryCore: a size trim and a full archive', () => {
  const OCTOBER = `${ROOT}/history-2026-10.zip`;
  /** A small archive capacity for the whole store: a zip over it can't be rewritten, so a drop from it is refused as full. */
  const CAPACITY = 3000;

  /**
   * October's zip in a layout that can't be changed in place (it has an end comment, as another tool may write), so a drop
   * from it means a rewrite: six versions of main.ts of 1000 raw bytes, which the capacity refuses.
   */
  function plantFullOctober(h: ArchiveHarness): void {
    const items = [1, 2, 3, 4, 5, 6].map((day) => ({ name: `src/main_2026100${day}100000.ts`, data: noise(80 + day, 1000) }));
    h.fs.writeOutside(OCTOBER, zipBytes(items, { comment: 'written by another tool' }));
  }

  /** A store whose archives hold at most CAPACITY bytes, with `order`, and no limit yet. */
  function smallArchives(order: TrimOrder): ArchiveHarness {
    return harness({ settings: limited(0, order), archive: { tunables: { maxBytes: CAPACITY } } });
  }

  /**
   * The full October zip (the oldest versions), November's zip with main.ts at Nov 10 and 11, and plain util.ts at U1 and
   * U2, under a limit of what they weigh: a save of 1000 bytes takes the project over, and the oldest versions, the first
   * the trim picks, are in the full zip.
   */
  async function fullAndOthers(beforeSave?: (h: ArchiveHarness) => void): Promise<{ readonly h: ArchiveHarness; readonly limit: number }> {
    const h = smallArchives('oldestVersions');
    plantFullOctober(h);
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261110100000.ts', data: noise(91, 1000) },
      { name: 'src/main_20261111100000.ts', data: noise(92, 1000) },
    ]);
    seed(h, utilAt(U1));
    seed(h, utilAt(U2));
    const limit = (await h.core.measureProject(ALPHA)).liveBytes;
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions') };
    beforeSave?.(h);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(93, 1000) }));
    await h.core.whenIdle();
    return { h, limit };
  }

  it('brings the project under the limit with the other zip and the plain versions when the oldest are in a full zip', async () => {
    const { h, limit } = await fullAndOthers();
    const { liveBytes } = await h.core.measureProject(ALPHA);
    assert.ok(liveBytes <= limit, `${liveBytes} bytes left over a limit of ${limit}; log: ${JSON.stringify([...h.log.warnings, ...h.log.infos])}`);
  });

  it('leaves every version in the full zip', async () => {
    const { h } = await fullAndOthers();
    assert.equal((await h.archive.names(OCTOBER))?.length, 6);
  });

  it('logs an info line that names the full zip', async () => {
    const { h } = await fullAndOthers();
    assert.equal(h.log.infos.filter((line) => line.includes(OCTOBER)).length, 1, JSON.stringify(h.log.infos));
  });

  it('stays over the limit and waits SIZE_REFRESH_MS when only a full zip holds versions the trim may take', async () => {
    // newestVersions: util.ts at U1 is the only version of its file and stays; main.ts's versions are all in October's zip.
    const h = smallArchives('newestVersions');
    plantFullOctober(h);
    seed(h, utilAt(U1));
    const limit = (await h.core.measureProject(ALPHA)).liveBytes;
    h.settings = { ...h.settings, ...limited(limit, 'newestVersions') };
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(94, 1000) }));
    await h.core.whenIdle();
    assert.ok((await h.core.measureProject(ALPHA)).liveBytes > limit, 'setup: the project got under the limit');
    assert.equal((await h.archive.names(OCTOBER))?.length, 6, 'setup: the full zip lost versions');
    h.fs.clearCalls();
    // Past the 30 s a held-back trim waits, well within SIZE_REFRESH_MS.
    h.now = NOW + 60 * SECOND;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(95, 1000) }));
    await h.core.whenIdle();
    assert.equal(libListings(h), 0, 'the save within SIZE_REFRESH_MS set off another pass');
  });

  /**
   * The full-only case: October's full zip holds every version of main.ts, util.ts at U1 is the only version of its file
   * (kept under newestVersions), and a save at NOW takes the project over a limit of what it weighed. The first pass ends
   * stuck.
   */
  async function fullOnly(): Promise<ArchiveHarness> {
    const h = smallArchives('newestVersions');
    plantFullOctober(h);
    seed(h, utilAt(U1));
    const limit = (await h.core.measureProject(ALPHA)).liveBytes;
    h.settings = { ...h.settings, ...limited(limit, 'newestVersions') };
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(94, 1000) }));
    await h.core.whenIdle();
    return h;
  }

  /** A save of main.ts just after SIZE_REFRESH_MS, when the stuck project is looked at again: a second pass. */
  async function saveAfterRefresh(h: ArchiveHarness): Promise<void> {
    h.now = NOW + SIZE_REFRESH_MS + SECOND;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(96, 1000) }));
    await h.core.whenIdle();
  }

  /** The lock and write calls of the archive port on `archivePath` or a file named after it (its lock among them). */
  function lockOrWriteCallsOn(h: ArchiveHarness, archivePath: string): ArchiveCall[] {
    return h.archive.files
      .callsOf(...LOCK_OR_WRITE_OPS)
      .filter((call) => call.path.startsWith(archivePath) || (call.to?.startsWith(archivePath) ?? false));
  }

  /** The info lines that say a size trim left the full zip alone, in either wording. */
  function fullLines(h: Harness): string[] {
    return h.log.infos.filter((line) => line.includes(`left the full archive ${OCTOBER} alone`));
  }

  it('makes no lock or write call on a full zip it already knows in a second pass 5 minutes later', async () => {
    const h = await fullOnly();
    assert.ok(lockOrWriteCallsOn(h, OCTOBER).length > 0, 'setup: the first pass did not try the full zip');
    h.archive.files.clearCalls();
    h.fs.clearCalls();
    await saveAfterRefresh(h);
    assert.ok(libListings(h) >= 1, 'setup: the save after SIZE_REFRESH_MS set off no second pass');
    assert.deepEqual(lockOrWriteCallsOn(h, OCTOBER), []);
  });

  it('logs one line about the full zip over two passes 5 minutes apart', async () => {
    const h = await fullOnly();
    await saveAfterRefresh(h);
    assert.equal(fullLines(h).length, 1, JSON.stringify(h.log.infos));
  });

  it('takes from the zip again once it changed: replaced by a smaller one that can be changed in place', async () => {
    const h = await fullOnly();
    assert.equal((await h.archive.names(OCTOBER))?.length, 6, 'setup: the full zip lost versions');
    // The same six versions without the end comment: another size, another mtime, and a layout a drop changes in place.
    const items = [1, 2, 3, 4, 5, 6].map((day) => ({ name: `src/main_2026100${day}100000.ts`, data: noise(80 + day, 1000) }));
    h.fs.writeOutside(OCTOBER, zipBytes(items), NOW + SIZE_REFRESH_MS);
    await saveAfterRefresh(h);
    const left = (await h.archive.names(OCTOBER))?.length ?? 0;
    assert.ok(left < 6, `the trim took nothing from the changed zip; log: ${JSON.stringify(h.log.infos)}`);
  });

  it('says that nothing else could be taken when only the full zip held versions the trim may take', async () => {
    const h = await fullOnly();
    assert.deepEqual(fullLines(h), [`The size trim of the history of alpha left the full archive ${OCTOBER} alone, and nothing else could be taken.`]);
  });

  /**
   * November's zip with main.ts at Nov 10, 11 and 12, locked by another window, plain util.ts at U1 and U2, and, with
   * `withFull`, the full October zip with the older versions. A save at NOW takes the project over a 4000-byte limit, so
   * the first pick reaches into November's zip (after October's, when it is there). The number of tries to lock
   * November's zip over that pass.
   */
  async function novemberLockTries(withFull: boolean): Promise<number> {
    const h = smallArchives('oldestVersions');
    if (withFull) {
      plantFullOctober(h);
    }
    h.archive.plant(NOVEMBER, [10, 11, 12].map((day, index) => ({ name: `src/main_202611${day}100000.ts`, data: noise(101 + index, 1000) })));
    seed(h, utilAt(U1));
    seed(h, utilAt(U2));
    h.settings = { ...h.settings, ...limited(4000, 'oldestVersions') };
    h.archive.plantLock(NOVEMBER);
    // One try polls createExclusive as often as real time allows, but writes the same owner token on every poll, and the
    // fake host hands out a new token per try: the distinct tokens count the tries.
    const files = h.archive.files;
    const create = files.createExclusive.bind(files);
    const tokens = new Set<string>();
    files.createExclusive = async (filePath, data) => {
      if (filePath === lockPathOf(NOVEMBER) && data !== undefined) {
        tokens.add(ownerTokenOf(data));
      }
      return create(filePath, data);
    };
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(104, 1000) }));
    await h.core.whenIdle();
    return tokens.size;
  }

  /** The token in the owner record a lock try writes, or '' when the bytes hold none. */
  function ownerTokenOf(data: Uint8Array): string {
    const owner: unknown = JSON.parse(new TextDecoder().decode(data));
    return typeof owner === 'object' && owner !== null && 'token' in owner && typeof owner.token === 'string' ? owner.token : '';
  }

  it('tries a locked zip once in a pass that also met a full zip', async () => {
    assert.equal(await novemberLockTries(false), 1, 'setup: a pass without the full zip did not try the locked zip exactly once');
    assert.equal(await novemberLockTries(true), 1);
  });

  /**
   * Makes the core's `stat` of exactly October's zip reject with EACCES while `armed()` says so, as a zip whose
   * permissions changed would. Says how many stats it refused. Other paths, and the archive port, are left alone.
   */
  function refuseOctoberStat(h: ArchiveHarness, armed: () => boolean): { readonly refused: () => number } {
    const stat = h.fs.stat.bind(h.fs);
    let refused = 0;
    h.fs.stat = async (filePath) => {
      if (filePath === OCTOBER && armed()) {
        refused++;
        throw Object.assign(new Error(`EACCES: permission denied: ${filePath}`), { code: 'EACCES' });
      }
      return stat(filePath);
    };
    return { refused: () => refused };
  }

  /** The warnings that say a size trim failed. */
  function trimFailures(h: Harness): string[] {
    return h.log.warnings.filter((line) => line.startsWith("Couldn't trim"));
  }

  it("still takes from the rest, reports the trim and doesn't warn when the stat of a zip just found full is refused", async () => {
    let probe: { readonly refused: () => number } | undefined;
    // Armed by the trim's lock try on October's zip: the full answer comes under that lock, so every stat after it is one
    // the trim makes once it knows the zip is full.
    const { h } = await fullAndOthers((planted) => {
      probe = refuseOctoberStat(planted, () => planted.archive.files.callsOf('createExclusive').some((call) => call.path === lockPathOf(OCTOBER)));
    });
    assert.ok((probe?.refused() ?? 0) > 0, 'setup: the trim made no stat of the full zip after its full answer');
    assert.deepEqual(trimFailures(h), []);
    assert.ok(h.trims.some((trim) => trim.removed > 0), `no trim with removals was reported: ${JSON.stringify(h.trims)}`);
  });

  it("tries a remembered full zip again and doesn't warn when its stat is refused at the next pass", async () => {
    const h = await fullOnly();
    const probe = refuseOctoberStat(h, () => true);
    h.archive.files.clearCalls();
    await saveAfterRefresh(h);
    assert.ok(probe.refused() > 0, 'setup: the second pass made no stat of the remembered zip');
    assert.deepEqual(trimFailures(h), []);
    assert.ok(
      lockOrWriteCallsOn(h, OCTOBER).some((call) => call.op === 'createExclusive' && call.path === lockPathOf(OCTOBER)),
      'the second pass did not try to lock the zip whose stat was refused',
    );
  });
});

describe('HistoryCore: no size-check line per save', () => {
  it('logs at most one size-check debug line over ten saves under the limit', async () => {
    const h = harness({ settings: limited(5000) });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    for (let index = 0; index < 10; index++) {
      h.now = NOW + index * SECOND;
      savedVersion(await save(h, SRC, 100, String.fromCharCode(97 + index)));
      await h.core.whenIdle();
    }
    const lines = h.log.debugs.filter((line) => line.startsWith('Size check for '));
    assert.ok(lines.length <= 1, JSON.stringify(lines));
  });

  it('logs one "draining" line for a drain that writes three held versions', async () => {
    const h = harness({ settings: limited(5000, 'oldestVersions', { mergeWindow: 60 }) });
    const files = [SRC, LIB, '/w/alpha/src/other.ts'];
    for (const file of files) {
      savedVersion(await save(h, file, 100, 'a'));
    }
    await h.core.whenIdle();
    h.now = NOW + 5 * SECOND;
    for (const file of files) {
      const held = await save(h, file, 100, 'b', { time: NOW + 5 * SECOND });
      assert.equal(held.saved, false, `setup: the second save of ${file} was not held`);
    }
    await h.core.flushHeld();
    await h.core.whenIdle();
    const lines = h.log.debugs.filter((line) => line.includes('draining'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
  });
});

describe('HistoryCore: the size check once a stopped move ends', () => {
  const NEXT = '/data2';
  const TO_ROOT = `${NEXT}/alpha-${ALPHA_HASH}`;

  it('measures the root on the next save, with no clock advance, after the move ended through applyStorageSettings', async () => {
    const state = new Map<string, unknown>([
      [STATE_KEYS.pendingStorageMove, { previous: { mode: 'folder', folder: DATA }, next: { mode: 'folder', folder: NEXT }, done: [], started: [ALPHA.root] }],
    ]);
    const moveJournal: MoveJournalPort = {
      read: (): unknown => state.get(STATE_KEYS.pendingStorageMove),
      write: (value: unknown): Promise<void> => {
        if (value === undefined) {
          state.delete(STATE_KEYS.pendingStorageMove);
        } else {
          state.set(STATE_KEYS.pendingStorageMove, value);
        }
        return Promise.resolve();
      },
    };
    const h = harness({ settings: limited(5000, 'oldestVersions', { storageMode: 'folder', storageFolder: NEXT }), moveJournal });
    seed(h, `${TO_ROOT}/lib/util_${U1}.ts`);
    // Two roots: the check backs off.
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    await h.core.applyStorageSettings(false);
    assert.deepEqual(h.core.storageRoots().filter((root) => root.includes('alpha')), [TO_ROOT], 'setup: the move did not end');
    h.fs.clearCalls();
    savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.ok(libListings(h, `${TO_ROOT}/lib`) >= 1, 'the save after the move ended did not measure the root');
  });
});

describe('HistoryCore: a size check called off whose measure then fails', () => {
  const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;

  /**
   * seedFive over a 5000-byte limit, and a version in the folder mode root, so that root exists. A save's measure is held
   * at lib, storage switches to folder mode, then the held listing of lib fails with EPERM.
   */
  async function switchedThenFailed(): Promise<Harness> {
    const h = harness({ settings: limited(5000) });
    seedFive(h);
    seed(h, `${FOLDER_ROOT}/lib/util_${U1}.ts`);
    await withLibHeld(h, async (gate) => {
      const saving = track(save(h, SRC));
      await until(saving.done, 'the save of main.ts', TURNS);
      await measureHeld(gate);
      h.settings = { ...h.settings, storageMode: 'folder' };
      const switched = track(h.core.applyStorageSettings(false));
      await until(switched.done, 'the switch to folder mode while a size measure was held', TURNS);
      h.fs.failNext('readDirectory', (call) => call.path === LIB_DIR, 'EPERM');
    });
    await h.core.whenIdle();
    return h;
  }

  it('logs no warning', async () => {
    const h = await switchedThenFailed();
    assert.deepEqual(h.log.warnings, []);
  });

  it('measures the new root on the first save there', async () => {
    const h = await switchedThenFailed();
    h.fs.clearCalls();
    h.now = NOW + SECOND;
    const outcome = savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.ok(outcome.version.versionPath.startsWith(`${FOLDER_ROOT}/`), `setup: saved to ${outcome.version.versionPath}`);
    assert.ok(libListings(h, `${FOLDER_ROOT}/lib`) >= 1, 'the first save in the new root did not measure it');
  });
});

describe('HistoryCore: a size trim queued before a storage switch', () => {
  const OTHER = '/w/alpha/other/x.ts';
  const OTHER_DIR = `${ROOT}/other`;
  const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;
  /** seedFive and other/x.ts at Dec 3 14:00: 6000 bytes, over a 5000-byte limit. */
  const SEEDED = [...[M1, M2, M3].map(mainAt), ...[U1, U2].map(utilAt), `${OTHER_DIR}/x_${stamp(2026, 12, 3, 14)}.ts`];

  /**
   * A save of main.ts sets off a check whose measure is held at lib. A save of other/x.ts holds the write queue, and the
   * switch to folder mode (no move) queues behind it. Then the measure ends over the limit and queues its trim behind the
   * switch, and the queue goes on.
   */
  async function trimQueuedBehindSwitch(): Promise<Harness> {
    const h = harness({ settings: limited(5000) });
    for (const versionPath of SEEDED) {
      seed(h, versionPath);
    }
    const lib = gateFolderLooks(h.fs, LIB_DIR);
    let queue: FolderGate | undefined;
    try {
      const first = track(save(h, SRC));
      await until(first.done, 'the save of main.ts', TURNS);
      await measureHeld(lib);
      const holding = holdFirstListing(h.fs, OTHER_DIR);
      queue = holding;
      track(save(h, OTHER));
      await until(() => holding.held() > 0, 'the save of other/x.ts holding the write queue', TURNS);
      h.settings = { ...h.settings, storageMode: 'folder' };
      const switched = track(h.core.applyStorageSettings(false));
      lib.open();
      // The measure ends over the limit and queues its trim behind the switch.
      await settleLonger(200);
      holding.open();
      await until(switched.done, 'the switch to folder mode', TURNS);
    } finally {
      lib.open();
      queue?.open();
      await settleLonger();
    }
    await h.core.whenIdle();
    return h;
  }

  it('drops the trim: the old root keeps every version and no trim is reported', async () => {
    const h = await trimQueuedBehindSwitch();
    assert.deepEqual(h.trims, []);
    assert.deepEqual(
      SEEDED.filter((versionPath) => !h.fs.isFile(versionPath)),
      [],
    );
  });

  it('measures the new root on the first save there', async () => {
    const h = await trimQueuedBehindSwitch();
    seed(h, `${FOLDER_ROOT}/lib/util_${U1}.ts`);
    h.fs.clearCalls();
    h.now = NOW + SECOND;
    const outcome = savedVersion(await save(h, SRC, 1000, 'x'));
    await h.core.whenIdle();
    assert.ok(outcome.version.versionPath.startsWith(`${FOLDER_ROOT}/`), `setup: saved to ${outcome.version.versionPath}`);
    assert.ok(libListings(h, `${FOLDER_ROOT}/lib`) >= 1, 'the first save in the new root did not measure it');
  });
});

describe('HistoryCore.storageSettingsChanged and the size settings', () => {
  it('stays false when only storage.maxSizeMB and storage.trimOrder change', () => {
    const h = harness();
    h.settings = { ...h.settings, storageMaxSizeMB: 1, storageTrimOrder: 'oldestFiles' };
    assert.equal(h.core.storageSettingsChanged(), false);
  });
});
