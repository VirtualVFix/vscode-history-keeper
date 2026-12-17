// The storage limit in the core: what a project's history weighs (`measureProject`), the size trim after a save and in
// Purge under each `storage.trimOrder`, the report of each trim, a project that can't get under the limit, and the
// compaction of zips whose dead bytes keep a project over the limit on disk. Over the fake disk, with `mergeWindow` 0.
import * as assert from 'node:assert/strict';
import type { SaveRequest } from '../../../src/contracts';
import { SIZE_REFRESH_MS } from '../../../src/core/storage/rootSizes';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import type { TrimOrder } from '../../../src/model';
import {
  ALPHA,
  BETA,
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

/** `storage.maxSizeMB` counts megabytes of 1024 x 1024 bytes, as `maxFileSizeMB` does. */
const MB = 1024 * 1024;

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
      assert.deepEqual(alphaFiles(h), [...LEFT[order]].sort());
    });

    it(`leaves the project at or under the limit under ${order}`, async () => {
      const h = harness({ settings: limited(5000, order) });
      seedFive(h);
      savedVersion(await save(h, SRC));
      const { liveBytes } = await h.core.measureProject(ALPHA);
      assert.ok(liveBytes <= 5000, `${liveBytes} bytes left`);
    });

    it(`reports the trim once, with the project, the count, the bytes freed and the limit, under ${order}`, async () => {
      const h = harness({ settings: limited(5000, order) });
      seedFive(h);
      savedVersion(await save(h, SRC));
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
    assert.equal(outcome.version.versionPath, WRITTEN);
    assert.deepEqual(alphaFiles(h), [WRITTEN]);
  });

  it('keeps the version just written under newestVersions, though it is the newest of the project', async () => {
    const h = harness({ settings: limited(5000, 'newestVersions') });
    seedFive(h);
    savedVersion(await save(h, SRC));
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
    assert.deepEqual(alphaFiles(h), [mainAt(M1), WRITTEN, utilAt(U1)].sort());
    assert.deepEqual(h.trims, []);
  });

  it('never trims with storage.maxSizeMB 0', async () => {
    const h = harness({ settings: limited(0) });
    seedFive(h);
    savedVersion(await save(h, SRC));
    assert.equal(alphaFiles(h).length, 6);
    assert.deepEqual(h.trims, []);
  });

  it('trims a project that was over the limit before this window on its first save, a save of a small file', async () => {
    const h = harness({ settings: limited(2000) });
    for (const timestamp of [M1, M2, M3, stamp(2026, 12, 3, 12)]) {
      seed(h, mainAt(timestamp));
    }
    savedVersion(await save(h, LIB, 100));
    assert.deepEqual(alphaFiles(h), [mainAt(stamp(2026, 12, 3, 12)), utilAt(NOW_STAMP)].sort());
    assert.equal(h.trims.length, 1);
    assert.equal(h.trims[0]?.removed, 3);
  });

  it('trims only the project of the save: a save in beta leaves alpha over the limit alone', async () => {
    const h = harness({ settings: limited(2000) });
    seedFive(h);
    seed(h, betaAt(M1));
    savedVersion(await save(h, '/w/beta/src/main.ts'));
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
    await h.core.flushHeld();
    assert.equal(await deadBytesOf(h, DECEMBER), 0);
  });

  it('leaves the folder at or under the limit on disk after that compaction', async () => {
    const { h, limit } = overByOneSave();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(19, 1000) }));
    await h.core.flushHeld();
    const { diskBytes } = await h.core.measureProject(ALPHA);
    assert.ok(diskBytes <= limit, `${diskBytes} bytes on disk over a limit of ${limit}`);
  });

  it('removes the bytes of the trimmed versions from the zip and keeps the version just written', async () => {
    const { h } = overByOneSave();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(19, 1000) }));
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
    await h.core.flushHeld();
    assert.deepEqual(await h.archive.names(NOVEMBER), ['lib/util_20261125100000.ts'], 'setup: the trim did not drop the November entry');
    assert.equal(h.fs.isFile(mainAt('20261115100000')), false, 'setup: the trim did not remove the plain version');
    assert.ok((await deadBytesOf(h, NOVEMBER)) > 0, 'the zip was compacted');
    assert.equal(rewroteOver(h, NOVEMBER), false);
  });
});

describe('HistoryCore.storageSettingsChanged and the size settings', () => {
  it('stays false when only storage.maxSizeMB and storage.trimOrder change', () => {
    const h = harness();
    h.settings = { ...h.settings, storageMaxSizeMB: 1, storageTrimOrder: 'oldestFiles' };
    assert.equal(h.core.storageSettingsChanged(), false);
  });
});
