// What leaves monthly archives: retention after a save, Delete Version, Delete File History, Purge, the compaction queued
// after a drop, and a held version written at shutdown. Over the fake disk and the archive port bridge.
import * as assert from 'node:assert/strict';
import type { SaveRequest } from '../../../src/contracts';
import { lockPathOf } from '../../../src/core/archive/names';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import type { Version } from '../../../src/model';
import { deferred, track, until } from '../archive/lockTestKit';
import {
  NOW,
  NOW_STAMP,
  SECOND,
  harness,
  localTime,
  pathsOf,
  plain,
  savedVersion,
  sidecarText,
  stamp,
  utf8,
  type ArchiveHarness,
  type ArchiveOptions,
  type HarnessOptions,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const META = '.meta.json';

const SEPTEMBER = `${ROOT}/history-2026-09.zip`;
const OCTOBER = `${ROOT}/history-2026-10.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;

/** Older than the 30 days limit at NOW (2026-12-04 12:00). */
const T_OCT = '20261010100000';
/** 33 days before NOW: past a 30 days limit. */
const T_NOV_OLD = '20261101100000';
/** 14 days before NOW: inside a 30 days limit. */
const T_NOV = '20261120100000';
const T_DEC1 = '20261201100000';
const T_DEC2 = '20261202100000';
const T_DEC3 = '20261203100000';

/** The first four bytes of a local header that a drop marked dead: `PK\xDE\xAD`. */
const DEAD_MARKER = [0x50, 0x4b, 0xde, 0xad];

/** Compaction thresholds small enough that dropping one version of a few hundred bytes passes both. */
const SMALL_COMPACTION: Partial<ArchiveTunables> = { compactDeadBytes: 64, compactDeadRatio: 0.1 };

/** The entry name of `main.ts` at a timestamp. */
function mainEntry(timestamp: string): string {
  return `src/main_${timestamp}.ts`;
}

/** The entry name of `util.ts` at a timestamp. */
function utilEntry(timestamp: string): string {
  return `src/util_${timestamp}.ts`;
}

/** The plain version path of `main.ts` at a timestamp. */
function plainMain(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

/** The entry name of `main.ts` at NOW plus `seconds` (under a minute). */
function mainEntryAt(seconds: number): string {
  return mainEntry(stamp(2026, 12, 4, 12, 0, seconds));
}

const ENTRY = mainEntry(NOW_STAMP);

/** The local time a 14-digit timestamp stands for. */
function timeOf(timestamp: string): number {
  const part = (from: number, to: number): number => Number(timestamp.slice(from, to));
  return localTime(part(0, 4), part(4, 6), part(6, 8), part(8, 10), part(10, 12), part(12, 14));
}

/** An archived version of `sourcePath` as a selection would carry it, built without the code under test. */
function archivedVersion(archivePath: string, entryName: string, sourcePath = SRC): Version {
  const timestamp = /_(\d{14})\.[^/]*$/.exec(entryName)?.[1] ?? '';
  return { sourcePath, versionPath: `${archivePath}/${entryName}`, timestamp, time: timeOf(timestamp), kind: 'save' };
}

/** A harness with archives on. */
function archived(options: HarnessOptions = {}, archive: ArchiveOptions = {}): ArchiveHarness {
  return harness({ ...options, archive });
}

/** Asks for a version of `file` with `text` as its content. */
function save(h: ArchiveHarness, text: string, extra: Partial<SaveRequest> = {}, file = SRC): ReturnType<ArchiveHarness['core']['saveVersion']> {
  return h.core.saveVersion(file, { kind: 'save', content: utf8(text), ...extra });
}

/** Moves the store's clock to `at` and asks for a version of `file` made at `at` with `content`. */
function saveBytesAt(h: ArchiveHarness, at: number, content: Uint8Array, extra: Partial<SaveRequest> = {}, file = SRC): ReturnType<ArchiveHarness['core']['saveVersion']> {
  h.now = at;
  return h.core.saveVersion(file, { kind: 'save', content, time: at, ...extra });
}

/**
 * `length` bytes that look random, the same for the same seed. Deflate can't shrink them, so the writer stores them raw
 * and a test can look for them in the archive file.
 */
function noise(seed: number, length = 512): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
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

/** The files under the root whose bytes hold `needle`. */
function filesHolding(h: ArchiveHarness, needle: Uint8Array): string[] {
  return h.fs.filePaths(ROOT).filter((filePath) => contains(h.fs.bytes(filePath), needle));
}

/** The local header offset of each named entry of the archive, as a lock-free reader sees it now. */
async function offsetsOf(h: ArchiveHarness, archivePath: string, names: readonly string[]): Promise<number[]> {
  const directory = await h.archive.directory(archivePath);
  assert.ok(directory !== undefined, `no archive at ${archivePath}`);
  return names.map((name) => {
    const entry = directory.entries.find((candidate) => candidate.name === name);
    assert.ok(entry !== undefined, `${name} is not in ${archivePath}`);
    return entry.offset;
  });
}

/** The first four bytes of the file at `offset`. */
function fourBytesAt(h: ArchiveHarness, filePath: string, offset: number): number[] {
  return [...(h.fs.bytes(filePath) ?? new Uint8Array(0)).slice(offset, offset + 4)];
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

/** Every log line, whatever its level. */
function logLines(h: ArchiveHarness): string[] {
  return [...h.log.errors, ...h.log.warnings, ...h.log.infos, ...h.log.debugs];
}

describe('HistoryCore archives: retention after a save', () => {
  it("drops an earlier month's archived version past maxVersionsPerFile", async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 2 } });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV), data: 'november' },
      { name: utilEntry(T_NOV), data: 'util' },
    ]);
    h.archive.plant(ARCHIVE, [{ name: mainEntry(T_DEC3), data: 'december' }]);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3), ENTRY]);
  });

  it('counts the versions in every part of the month toward maxVersionsPerFile', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 2 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'part one' },
      { name: utilEntry(T_DEC2), data: 'util' },
    ]);
    h.archive.plant(PART_2, [{ name: mainEntry(T_DEC3), data: 'part two' }]);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2)]);
    assert.deepEqual(await h.archive.names(PART_2), [mainEntry(T_DEC3), ENTRY]);
  });

  it('counts plain versions toward maxVersionsPerFile and drops an older archived one', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 2 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      { name: utilEntry(T_DEC2), data: 'util' },
    ]);
    h.fs.writeOutside(plainMain(T_DEC3), 'plain');
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), ENTRY]);
    assert.equal(h.fs.text(plainMain(T_DEC3)), 'plain');
  });

  it('deletes a plain version and its sidecar past maxVersionsPerFile as before archives', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 2 } });
    h.fs.writeOutside(plainMain(T_DEC1), 'plain');
    h.fs.writeOutside(plainMain(T_DEC1) + META, sidecarText({ kind: 'checkpoint', note: 'old' }));
    h.archive.plant(ARCHIVE, [{ name: mainEntry(T_DEC3), data: 'archived' }]);
    savedVersion(await save(h, 'new text'));
    assert.equal(h.fs.isFile(plainMain(T_DEC1)), false);
    assert.equal(h.fs.isFile(plainMain(T_DEC1) + META), false);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3), ENTRY]);
  });

  it('drops archived versions older than daysLimit', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: 'expired' },
      { name: mainEntry(T_NOV), data: 'live' },
    ]);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(NOVEMBER), [mainEntry(T_NOV)]);
  });

  it('deletes plain versions older than daysLimit as before archives', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.fs.writeOutside(plainMain(T_OCT), 'expired plain');
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV_OLD), data: 'expired archived' }, { name: utilEntry(T_NOV), data: 'util' }]);
    savedVersion(await save(h, 'new text'));
    assert.equal(h.fs.isFile(plainMain(T_OCT)), false);
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
  });

  it('keeps the version just written past daysLimit and drops a newer one past maxVersionsPerFile 1', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: 'newer' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    const written = '20261020100000';
    const outcome = savedVersion(await save(h, 'original text', { kind: 'original', time: timeOf(written) }));
    assert.equal(outcome.version.versionPath, `${OCTOBER}/${mainEntry(written)}`);
    assert.equal(await h.archive.text(OCTOBER, mainEntry(written)), 'original text');
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC3)]);
  });

  it('drops the sidecar entry with an archived version', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'checkpoint' },
      { name: mainEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint', note: 'old' }) },
      { name: utilEntry(T_DEC2), data: 'util' },
    ]);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), ENTRY]);
  });

  it('marks the local headers of a dropped version and its sidecar entry dead with 50 4B DE AD', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'checkpoint' },
      { name: mainEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint', note: 'old' }) },
      { name: utilEntry(T_DEC2), data: 'util' },
    ]);
    const [versionAt, sidecarAt] = await offsetsOf(h, ARCHIVE, [mainEntry(T_DEC2), mainEntry(T_DEC2) + META]);
    assert.ok(versionAt !== undefined && sidecarAt !== undefined);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(fourBytesAt(h, ARCHIVE, versionAt), DEAD_MARKER);
    assert.deepEqual(fourBytesAt(h, ARCHIVE, sidecarAt), DEAD_MARKER);
  });

  it('counts dropped archived versions, not their sidecar entries, in purged', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC1), data: 'one' },
      { name: mainEntry(T_DEC2), data: 'two' },
      { name: mainEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint' }) },
    ]);
    const outcome = savedVersion(await save(h, 'new text'));
    assert.equal(outcome.purged, 2);
  });

  it("keeps another file's entries in the archive readable after a drop", async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'main' },
      { name: utilEntry(T_DEC2), data: 'util text' },
      { name: utilEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint', note: 'util note' }) },
    ]);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), utilEntry(T_DEC2) + META, ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, utilEntry(T_DEC2)), 'util text');
    assert.equal(await h.archive.text(ARCHIVE, utilEntry(T_DEC2) + META), sidecarText({ kind: 'checkpoint', note: 'util note' }));
  });

  it('drops an archived version of a file in a unicode folder past maxVersionsPerFile', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [
      { name: `документы/файл_${T_DEC2}.md`, data: 'старый' },
      { name: utilEntry(T_DEC2), data: 'util' },
    ]);
    savedVersion(await save(h, 'новый', {}, '/w/alpha/документы/файл.md'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), `документы/файл_${NOW_STAMP}.md`]);
  });

  it('counts a plain version and the archived one holding its bytes as one version toward maxVersionsPerFile', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 3 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'twin bytes' },
      { name: mainEntry(T_DEC3), data: 'three' },
    ]);
    h.fs.writeOutside(plainMain(T_DEC2), 'twin bytes');
    const outcome = savedVersion(await save(h, 'new text'));
    assert.equal(outcome.purged, 0);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC2), mainEntry(T_DEC3), ENTRY]);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'twin bytes');
  });

  it('drops an archived version past maxVersionsPerFile with its plain twin and counts them once', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 2 } });
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'twin bytes' },
      // The same label on both copies: the plain pair is the archived version's twin only with the same bytes and label (HK-35).
      { name: mainEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint', note: 'twin' }) },
      { name: mainEntry(T_DEC3), data: 'three' },
    ]);
    h.fs.writeOutside(plainMain(T_DEC2), 'twin bytes');
    h.fs.writeOutside(plainMain(T_DEC2) + META, sidecarText({ kind: 'checkpoint', note: 'twin' }));
    const outcome = savedVersion(await save(h, 'new text'));
    assert.equal(outcome.purged, 1);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3), ENTRY]);
    assert.equal(h.fs.isFile(plainMain(T_DEC2)), false);
    assert.equal(h.fs.isFile(plainMain(T_DEC2) + META), false);
  });

  it('keeps the plain version a save just wrote past daysLimit when an identical archived one of that second is dropped', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(OCTOBER, [
      { name: mainEntry(T_OCT), data: 'same bytes' },
      { name: utilEntry(T_OCT), data: 'util' },
    ]);
    // The archive can't be written for the save, so the version stays plain, and can be written again for retention.
    h.archive.files.failNext('openWrite', OCTOBER);
    const outcome = savedVersion(await save(h, 'same bytes', { kind: 'original', time: timeOf(T_OCT), force: true }));
    assert.equal(outcome.version.versionPath, plainMain(T_OCT));
    assert.equal(h.fs.text(plainMain(T_OCT)), 'same bytes');
    assert.deepEqual(await h.archive.names(OCTOBER), [utilEntry(T_OCT)]);
  });

  it('HK-29: a changed save that drops the oldest of 20 archived checkpoints reads at most 2 sidecar entries', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 20 } });
    const items = Array.from({ length: 20 }, (_, i) => {
      const timestamp = stamp(2026, 12, 3, 10, i, 0);
      return [
        { name: mainEntry(timestamp), data: `content ${i}` },
        { name: mainEntry(timestamp) + META, data: sidecarText({ kind: 'checkpoint', note: `checkpoint ${i}` }) },
      ];
    }).flat();
    h.archive.plant(ARCHIVE, items);
    const directory = await h.archive.directory(ARCHIVE);
    assert.ok(directory !== undefined);
    const sidecarHeaders = new Set(directory.entries.filter((entry) => entry.name.endsWith(META)).map((entry) => entry.offset));
    h.archive.files.clearCalls();
    const outcome = savedVersion(await save(h, 'a changed text of another size'));
    const sidecarReads = h.archive.entryReads(ARCHIVE, directory).filter((call) => sidecarHeaders.has(call.position ?? -1));
    assert.equal(outcome.purged, 1);
    assert.ok(sidecarReads.length <= 2, `read ${sidecarReads.length} sidecar entries`);
  });
});

describe('HistoryCore archives: retention and Purge that cannot reach an archive', () => {
  it("saves, notifies and lists the new version when the older month's archive is locked by a live process", async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV), data: 'november' }]);
    h.archive.plantLock(NOVEMBER);
    const outcome = savedVersion(await save(h, 'new text'));
    assert.equal(outcome.purged, 0);
    assert.deepEqual(h.changes, [{ sourcePaths: [SRC] }]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${ENTRY}`, `${NOVEMBER}/${mainEntry(T_NOV)}`]);
  });

  it('leaves the locked archive as it was and logs no warning', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV), data: 'november' }]);
    h.archive.plantLock(NOVEMBER);
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(NOVEMBER), [mainEntry(T_NOV)]);
    assert.deepEqual(h.log.warnings, []);
  });

  it('logs a lock timeout of retention at debug once per archive and kind', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV), data: 'november' }]);
    h.archive.plantLock(NOVEMBER);
    savedVersion(await saveBytesAt(h, NOW, utf8('one')));
    savedVersion(await saveBytesAt(h, NOW + 1 * SECOND, utf8('two')));
    assert.equal(h.log.debugs.filter((line) => line.includes(NOVEMBER) && line.includes('lockTimeout')).length, 1);
  });

  it("warns once with the archive path when retention can't write the older month (io), and still saves", async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV), data: 'november' }]);
    h.archive.files.failNext('openWrite', NOVEMBER);
    savedVersion(await save(h, 'new text'));
    assert.equal(h.log.warnings.filter((line) => line.startsWith(`Couldn't remove old versions from ${NOVEMBER}: `)).length, 1);
    assert.deepEqual(await h.archive.names(NOVEMBER), [mainEntry(T_NOV)]);
  });

  it('Purge goes on to the next archive and root past a locked one and returns only what it removed', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    const betaOctober = '/w/beta/.history/history-2026-10.zip';
    h.archive.plant(OCTOBER, [{ name: mainEntry(T_OCT), data: 'locked, expired' }]);
    h.archive.plantLock(OCTOBER);
    h.archive.plant(NOVEMBER, [{ name: utilEntry(T_NOV_OLD), data: 'expired' }]);
    h.archive.plant(betaOctober, [{ name: `src/main_${T_OCT}.ts`, data: 'beta, expired' }]);
    assert.equal(await h.core.purge(), 2);
    assert.deepEqual(await h.archive.names(OCTOBER), [mainEntry(T_OCT)]);
    assert.equal(h.fs.isFile(NOVEMBER), false);
    assert.equal(h.fs.isFile(betaOctober), false);
    assert.deepEqual(h.changes, [{}]);
  });
});

describe('HistoryCore archives: counts where archives may not be written', () => {
  /** A harness where no root may be written as an archive, with an expired archived and an expired plain version of main.ts. */
  function untrusted(): ArchiveHarness {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } }, { mayWriteArchives: () => false });
    h.archive.plant(OCTOBER, [{ name: mainEntry(T_OCT), data: 'archived, expired' }]);
    h.fs.writeOutside(plainMain('20261005100000'), 'plain, expired');
    return h;
  }

  it('Purge counts only the plain versions it deleted', async () => {
    const h = untrusted();
    const before = h.fs.bytes(OCTOBER);
    assert.equal(await h.core.purge(), 1);
    assert.equal(h.fs.isFile(plainMain('20261005100000')), false);
    assert.deepEqual(h.fs.bytes(OCTOBER), before);
  });

  it('Delete File History returns only the count of plain versions it deleted', async () => {
    const h = untrusted();
    assert.equal(await h.core.deleteFileHistory(SRC), 1);
    assert.equal(h.fs.isFile(plainMain('20261005100000')), false);
    assert.deepEqual(await h.archive.names(OCTOBER), [mainEntry(T_OCT)]);
  });
});

describe('HistoryCore archives: Delete Version', () => {
  it('removes the bytes of a deleted archived version from the archive file at once', async () => {
    const h = archived();
    const secret = noise(1);
    const doomed = savedVersion(await saveBytesAt(h, NOW, secret)).version;
    savedVersion(await saveBytesAt(h, NOW + 1 * SECOND, noise(2)));
    assert.ok(contains(h.fs.bytes(ARCHIVE), secret), 'the archive held the bytes raw before the delete');
    await h.core.deleteVersions([doomed]);
    assert.deepEqual(filesHolding(h, secret), []);
  });

  it('removes the deleted entry from the directory', async () => {
    const h = archived();
    const doomed = savedVersion(await saveBytesAt(h, NOW, noise(1))).version;
    savedVersion(await saveBytesAt(h, NOW + 1 * SECOND, noise(2)));
    await h.core.deleteVersions([doomed]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(1)]);
  });

  it('removes the sidecar entry of a deleted archived version', async () => {
    const h = archived();
    const doomed = savedVersion(await saveBytesAt(h, NOW, noise(1), { kind: 'checkpoint', note: 'secret note' })).version;
    savedVersion(await saveBytesAt(h, NOW + 1 * SECOND, noise(2)));
    await h.core.deleteVersions([doomed]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(1)]);
    assert.deepEqual(filesHolding(h, utf8('secret note')), []);
  });

  it('keeps the other entries of the archive readable after a delete', async () => {
    const h = archived();
    const doomed = savedVersion(await saveBytesAt(h, NOW, noise(1))).version;
    savedVersion(await saveBytesAt(h, NOW, noise(3), { kind: 'checkpoint', note: 'util note' }, UTIL));
    savedVersion(await saveBytesAt(h, NOW + 1 * SECOND, noise(2)));
    await h.core.deleteVersions([doomed]);
    assert.deepEqual(await h.archive.bytes(ARCHIVE, utilEntry(NOW_STAMP)), noise(3));
    assert.deepEqual(JSON.parse(await h.archive.text(ARCHIVE, utilEntry(NOW_STAMP) + META)), { kind: 'checkpoint', note: 'util note' });
    assert.deepEqual(await h.archive.bytes(ARCHIVE, mainEntryAt(1)), noise(2));
  });

  it('deletes the archive file when its last live entry is deleted', async () => {
    const h = archived();
    const only = savedVersion(await saveBytesAt(h, NOW, noise(1), { kind: 'checkpoint', note: 'n' })).version;
    assert.deepEqual(await h.archive.names(ARCHIVE), [ENTRY, ENTRY + META], 'the save went into the archive');
    await h.core.deleteVersions([only]);
    assert.equal(h.fs.isFile(ARCHIVE), false);
    assert.equal(h.fs.isFile(lockPathOf(ARCHIVE)), false);
  });

  it('deletes the archive file when only sidecar entries of versions that are gone would be left', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: 'december' },
      { name: utilEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint', note: 'orphan' }) },
    ]);
    await h.core.deleteVersions([archivedVersion(ARCHIVE, mainEntry(T_DEC3))]);
    assert.equal(h.fs.isFile(ARCHIVE), false);
    assert.equal(h.fs.isFile(lockPathOf(ARCHIVE)), false);
  });

  it('keeps the sidecar entry of a version that is still there when the archive is not emptied', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: 'december' },
      { name: utilEntry(T_DEC2), data: 'util' },
      { name: utilEntry(T_DEC2) + META, data: sidecarText({ kind: 'checkpoint', note: 'kept' }) },
    ]);
    await h.core.deleteVersions([archivedVersion(ARCHIVE, mainEntry(T_DEC3))]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), utilEntry(T_DEC2) + META]);
  });

  it('does nothing and logs no warning for a listed version whose whole archive another window deleted', async () => {
    const h = archived();
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV), data: 'november' }]);
    h.fs.writeOutside(plainMain(T_DEC2), 'plain, kept');
    const listed = (await h.core.listVersions(SRC)).find((version) => version.versionPath === `${NOVEMBER}/${mainEntry(T_NOV)}`);
    assert.ok(listed !== undefined, 'setup: the archived version is listed');
    h.fs.deleteOutside(NOVEMBER);
    await h.core.deleteVersions([listed]);
    assert.deepEqual(h.log.warnings, []);
    assert.equal(h.fs.isFile(NOVEMBER), false);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'plain, kept');
  });

  it('deletes archived versions from two months in one call', async () => {
    const h = archived();
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV), data: 'november' },
      { name: utilEntry(T_NOV), data: 'util' },
    ]);
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: 'december' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    await h.core.deleteVersions([archivedVersion(NOVEMBER, mainEntry(T_NOV)), archivedVersion(ARCHIVE, mainEntry(T_DEC3))]);
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC3)]);
  });

  it('deletes an archived version named twice in the selection once, without an error', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: 'two' },
      { name: mainEntry(T_DEC3), data: 'three' },
    ]);
    const twice = archivedVersion(ARCHIVE, mainEntry(T_DEC2));
    await h.core.deleteVersions([twice, { ...twice }]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3)]);
  });

  it("keeps another file's archived version that a selection names for this file", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: 'main' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    const foreign = { ...archivedVersion(ARCHIVE, mainEntry(T_DEC3)), versionPath: `${ARCHIVE}/${utilEntry(T_DEC3)}` };
    await h.core.deleteVersions([foreign, archivedVersion(ARCHIVE, mainEntry(T_DEC3))]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC3)]);
    assert.equal(await h.archive.text(ARCHIVE, utilEntry(T_DEC3)), 'util');
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith('Skipped ')),
      ['Skipped 1 version(s) that are not versions of their file in a storage folder.'],
    );
  });

  it('creates no archive for a selected version in a month that has none', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: mainEntry(T_DEC3), data: 'december' }]);
    await h.core.deleteVersions([archivedVersion(SEPTEMBER, mainEntry('20260910100000')), archivedVersion(ARCHIVE, mainEntry(T_DEC3))]);
    assert.equal(h.fs.isFile(SEPTEMBER), false);
    assert.equal(h.fs.isFolder(SEPTEMBER), false);
    assert.equal(h.fs.isFile(lockPathOf(SEPTEMBER)), false);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it('tells the view about the file when a lock stops Delete Version after one month was already rewritten', async () => {
    const h = archived();
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV), data: 'november' },
      { name: utilEntry(T_NOV), data: 'util' },
    ]);
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: 'december' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    h.archive.plantLock(ARCHIVE);
    await assert.rejects(h.core.deleteVersions([archivedVersion(NOVEMBER, mainEntry(T_NOV)), archivedVersion(ARCHIVE, mainEntry(T_DEC3))]));
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
    assert.deepEqual(h.changes, [{ sourcePaths: [SRC] }]);
  });

  it('deletes the rest of the selection when a second window already removed one of its entries', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC1), data: 'one' },
      { name: mainEntry(T_DEC2), data: 'two' },
      { name: mainEntry(T_DEC3), data: 'three' },
    ]);
    const selection = [archivedVersion(ARCHIVE, mainEntry(T_DEC1)), archivedVersion(ARCHIVE, mainEntry(T_DEC2))];
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.rewrite({ drop: [mainEntry(T_DEC1)] }));
    await h.core.deleteVersions(selection);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3)]);
  });

  it('deletes the right entry after a second window rewrote the archive and moved every offset', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: utilEntry(T_DEC1), data: noise(7) },
      { name: mainEntry(T_DEC2), data: noise(8) },
      { name: mainEntry(T_DEC3), data: noise(9) },
    ]);
    // A listing made before the rewrite, so the directory the store may hold is the old one.
    await h.archive.directory(ARCHIVE);
    await h.core.listVersions(SRC);
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.rewrite({ drop: [utilEntry(T_DEC1)] }));
    await h.core.deleteVersions([archivedVersion(ARCHIVE, mainEntry(T_DEC2))]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3)]);
    assert.deepEqual(await h.archive.bytes(ARCHIVE, mainEntry(T_DEC3)), noise(9));
    assert.deepEqual(filesHolding(h, noise(8)), []);
  });
});

describe('HistoryCore archives: Delete File History', () => {
  /** November and December archives with versions of main.ts and util.ts, and one plain version of main.ts. */
  function twoMonths(h: ArchiveHarness): void {
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: noise(11) },
      { name: mainEntry(T_NOV), data: noise(12) },
      { name: mainEntry(T_NOV) + META, data: sidecarText({ kind: 'checkpoint', note: 'nov' }) },
      { name: utilEntry(T_NOV), data: 'util november' },
    ]);
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC3), data: noise(13) },
      { name: utilEntry(T_DEC3), data: 'util december' },
    ]);
    h.fs.writeOutside(plainMain(T_DEC2), 'plain');
  }

  it('returns the count of versions across two months and plain files, not counting sidecars', async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    twoMonths(h);
    assert.equal(await h.core.deleteFileHistory(SRC), 4);
  });

  it('leaves no entry of the file in either month', async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    twoMonths(h);
    await h.core.deleteFileHistory(SRC);
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC3)]);
  });

  it('removes the bytes of every archived version of the file', async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    twoMonths(h);
    await h.core.deleteFileHistory(SRC);
    for (const seed of [11, 12, 13]) {
      assert.deepEqual(filesHolding(h, noise(seed)), [], `the bytes of seed ${seed}`);
    }
  });

  it('deletes the plain versions of the file too', async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    twoMonths(h);
    await h.core.deleteFileHistory(SRC);
    assert.equal(h.fs.isFile(plainMain(T_DEC2)), false);
  });

  it("keeps another file's entries readable in both months", async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    twoMonths(h);
    await h.core.deleteFileHistory(SRC);
    assert.equal(await h.archive.text(NOVEMBER, utilEntry(T_NOV)), 'util november');
    assert.equal(await h.archive.text(ARCHIVE, utilEntry(T_DEC3)), 'util december');
  });

  it('tells the view about the file when a lock stops the delete after one month was already rewritten', async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    twoMonths(h);
    // The newest month is rewritten first, so the older one is the one that stops the delete.
    h.archive.plantLock(NOVEMBER);
    await assert.rejects(h.core.deleteFileHistory(SRC));
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC3)]);
    assert.deepEqual(h.changes, [{ sourcePaths: [SRC] }]);
  });

  it('deletes a month archive that held only versions of the file', async () => {
    const h = archived({ settings: { daysLimit: 0 } });
    h.archive.plant(OCTOBER, [
      { name: mainEntry(T_OCT), data: 'october' },
      { name: mainEntry(T_OCT) + META, data: sidecarText({ kind: 'checkpoint' }) },
    ]);
    h.archive.plant(ARCHIVE, [{ name: utilEntry(T_DEC3), data: 'util' }]);
    assert.equal(await h.core.deleteFileHistory(SRC), 1);
    assert.equal(h.fs.isFile(OCTOBER), false);
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC3)]);
  });
});

describe('HistoryCore archives: Purge', () => {
  it('deletes a month archive whose every entry expired', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(OCTOBER, [
      { name: mainEntry(T_OCT), data: 'main' },
      { name: mainEntry(T_OCT) + META, data: sidecarText({ kind: 'checkpoint' }) },
      { name: utilEntry(T_OCT), data: 'util' },
    ]);
    await h.core.purge();
    assert.equal(h.fs.isFile(OCTOBER), false);
  });

  it('drops only the expired entries of a month that has live ones', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: 'expired main' },
      { name: mainEntry(T_NOV_OLD) + META, data: sidecarText({ kind: 'checkpoint' }) },
      { name: utilEntry(T_NOV_OLD), data: 'expired util' },
      { name: mainEntry(T_NOV), data: 'live main' },
    ]);
    await h.core.purge();
    assert.deepEqual(await h.archive.names(NOVEMBER), [mainEntry(T_NOV)]);
    assert.equal(await h.archive.text(NOVEMBER, mainEntry(T_NOV)), 'live main');
  });

  it('drops the expired entries of a partly expired month in place, with dead markers', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: 'expired' },
      { name: mainEntry(T_NOV), data: 'live' },
    ]);
    const [expiredAt] = await offsetsOf(h, NOVEMBER, [mainEntry(T_NOV_OLD)]);
    assert.ok(expiredAt !== undefined);
    const ino = h.archive.files.inoOf(NOVEMBER);
    await h.core.purge();
    assert.deepEqual(await h.archive.names(NOVEMBER), [mainEntry(T_NOV)]);
    assert.equal(h.archive.files.inoOf(NOVEMBER), ino);
    assert.deepEqual(fourBytesAt(h, NOVEMBER, expiredAt), DEAD_MARKER);
  });

  it("keeps another file's live entries in a partly expired month", async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: 'expired' },
      { name: utilEntry(T_NOV), data: 'util live' },
    ]);
    await h.core.purge();
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
    assert.equal(await h.archive.text(NOVEMBER, utilEntry(T_NOV)), 'util live');
  });

  it('returns the count of archived versions, not their sidecar entries', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(OCTOBER, [
      { name: mainEntry(T_OCT), data: 'main' },
      { name: mainEntry(T_OCT) + META, data: sidecarText({ kind: 'checkpoint' }) },
      { name: utilEntry(T_OCT), data: 'util' },
    ]);
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: 'expired' },
      { name: mainEntry(T_NOV_OLD) + META, data: sidecarText({ kind: 'checkpoint' }) },
      { name: mainEntry(T_NOV), data: 'live' },
    ]);
    assert.equal(await h.core.purge(), 3);
  });

  it('counts expired plain and archived versions together', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(OCTOBER, [{ name: mainEntry(T_OCT), data: 'archived' }]);
    h.fs.writeOutside(plainMain('20261005100000'), 'plain');
    assert.equal(await h.core.purge(), 2);
  });

  it('deletes expired plain versions and their sidecars with archives on', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.fs.writeOutside(plainMain('20261005100000'), 'plain');
    h.fs.writeOutside(plainMain('20261005100000') + META, sidecarText({ kind: 'checkpoint' }));
    h.archive.plant(OCTOBER, [{ name: mainEntry(T_OCT), data: 'archived' }]);
    await h.core.purge();
    assert.equal(h.fs.isFile(plainMain('20261005100000')), false);
    assert.equal(h.fs.isFile(plainMain('20261005100000') + META), false);
  });

  it('drops archived versions past maxVersionsPerFile across months', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV), data: 'older' },
      { name: utilEntry(T_NOV), data: 'util' },
    ]);
    h.archive.plant(ARCHIVE, [{ name: mainEntry(T_DEC3), data: 'newest' }]);
    assert.equal(await h.core.purge(), 1);
    assert.deepEqual(await h.archive.names(NOVEMBER), [utilEntry(T_NOV)]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC3)]);
  });

  it('writes nothing to an archive with no expired entry', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(ARCHIVE, [{ name: mainEntry(T_DEC3), data: 'live' }]);
    h.archive.plant(OCTOBER, [{ name: mainEntry(T_OCT), data: 'expired' }]);
    h.archive.files.clearCalls();
    await h.core.purge();
    assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
  });
});

describe('HistoryCore archives: compaction after a drop', () => {
  /** December's archive with an old version of main.ts (512 raw bytes) and a version of util.ts. */
  function plantForCompaction(h: ArchiveHarness): void {
    h.archive.plant(ARCHIVE, [
      { name: mainEntry(T_DEC2), data: noise(21) },
      { name: utilEntry(T_DEC2), data: 'util text' },
    ]);
  }

  /** A harness where one save drops main.ts's older version, with compaction thresholds as given. */
  function compactionHarness(tunables: Partial<ArchiveTunables> = SMALL_COMPACTION): ArchiveHarness {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } }, { tunables });
    plantForCompaction(h);
    return h;
  }

  it('rewrites the archive without dead bytes once flushHeld returns after a save that dropped past the threshold', async () => {
    const h = compactionHarness();
    savedVersion(await save(h, 'new text'));
    await h.core.flushHeld();
    assert.equal(await deadBytesOf(h, ARCHIVE), 0);
    assert.deepEqual(filesHolding(h, noise(21)), []);
  });

  it('keeps every live entry readable after a compaction', async () => {
    const h = compactionHarness();
    savedVersion(await save(h, 'new text'));
    await h.core.flushHeld();
    assert.deepEqual([...((await h.archive.names(ARCHIVE)) ?? [])].sort(), [ENTRY, utilEntry(T_DEC2)].sort());
    assert.equal(await h.archive.text(ARCHIVE, utilEntry(T_DEC2)), 'util text');
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'new text');
  });

  it('resolves the save before the compaction it queued has run', async () => {
    const h = compactionHarness();
    const gate = deferred();
    let compacting = false;
    h.archive.files.before = async (call) => {
      if (call.op === 'createExclusive' && call.path.endsWith('.hk-tmp')) {
        compacting = true;
        await gate.promise;
      }
    };
    try {
      const saving = track(save(h, 'new text'));
      await until(() => saving.done(), 'the save to resolve while the compaction waits');
      savedVersion(await saving.promise);
      await until(() => compacting, 'the queued compaction to start');
    } finally {
      gate.resolve();
    }
    await h.core.flushHeld();
    assert.equal(await deadBytesOf(h, ARCHIVE), 0);
  });

  it('leaves the dead bytes in place below the compaction threshold', async () => {
    const h = compactionHarness({});
    h.archive.files.clearCalls();
    savedVersion(await save(h, 'new text'));
    await h.core.flushHeld();
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), ENTRY]);
    assert.ok((await deadBytesOf(h, ARCHIVE)) > 0, 'the drop left dead bytes');
    assert.equal(rewroteOver(h, ARCHIVE), false);
  });

  it('starts no compaction that was queued before the store was disposed', async () => {
    const h = compactionHarness();
    h.archive.files.clearCalls();
    // The save reports its change after the drop queued the compaction, and before the queue can start it.
    const record = h.changes.push.bind(h.changes);
    h.changes.push = (...items) => {
      h.core.dispose();
      return record(...items);
    };
    savedVersion(await save(h, 'new text'));
    await h.core.flushHeld();
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), ENTRY]);
    assert.ok((await deadBytesOf(h, ARCHIVE)) > 0, 'the drop left dead bytes');
    assert.equal(rewroteOver(h, ARCHIVE), false);
  });

  it("logs Couldn't compact with the archive path when a compaction fails", async () => {
    const h = compactionHarness();
    h.archive.files.before = (call) => {
      if (call.op === 'rename' && call.to === ARCHIVE) {
        h.archive.files.failNext('rename', call.path);
      }
    };
    savedVersion(await save(h, 'new text'));
    await h.core.flushHeld();
    assert.equal(logLines(h).filter((line) => line.startsWith(`Couldn't compact ${ARCHIVE}: `)).length, 1);
  });

  it('loses no entry when a compaction fails', async () => {
    const h = compactionHarness();
    h.archive.files.before = (call) => {
      if (call.op === 'rename' && call.to === ARCHIVE) {
        h.archive.files.failNext('rename', call.path);
      }
    };
    savedVersion(await save(h, 'new text'));
    await h.core.flushHeld();
    assert.deepEqual(await h.archive.names(ARCHIVE), [utilEntry(T_DEC2), ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, utilEntry(T_DEC2)), 'util text');
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'new text');
  });

  it('compacts a month after Purge dropped past the threshold', async () => {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } }, { tunables: SMALL_COMPACTION });
    h.archive.plant(NOVEMBER, [
      { name: mainEntry(T_NOV_OLD), data: noise(22) },
      { name: utilEntry(T_NOV), data: 'util live' },
    ]);
    assert.equal(await h.core.purge(), 1);
    await h.core.flushHeld();
    assert.equal(await deadBytesOf(h, NOVEMBER), 0);
    assert.deepEqual(filesHolding(h, noise(22)), []);
    assert.equal(await h.archive.text(NOVEMBER, utilEntry(T_NOV)), 'util live');
  });
});

describe('HistoryCore archives: shutdown (HK-16)', function () {
  // The lock waits run on the archive's fake clock, so this bounds real time only. Node 22 in Docker: 0.3 s at most alone,
  // up to 1.9 s and 3.7 s in full unit runs (HK-37); about 5x the slowest.
  this.timeout(20_000);

  it('HK-16: writes a held version into the archive when flushHeld runs', async () => {
    const h = archived({ settings: { mergeWindow: 60 } });
    savedVersion(await saveBytesAt(h, NOW, utf8('v1')));
    assert.deepEqual(plain(await saveBytesAt(h, NOW + 30 * SECOND, utf8('v2'))), { saved: false, reason: 'deferred' });
    await h.core.flushHeld();
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(0), mainEntryAt(30)]);
    assert.equal(await h.archive.text(ARCHIVE, mainEntryAt(30)), 'v2');
    assert.deepEqual(h.fs.filePaths(DIR), []);
  });

  it('HK-16: writes a held version into the archive when flushHeld runs after dispose', async () => {
    const h = archived({ settings: { mergeWindow: 60 } });
    savedVersion(await saveBytesAt(h, NOW, utf8('v1')));
    assert.deepEqual(plain(await saveBytesAt(h, NOW + 30 * SECOND, utf8('v2'))), { saved: false, reason: 'deferred' });
    h.core.dispose();
    await h.core.flushHeld();
    assert.equal(await h.archive.text(ARCHIVE, mainEntryAt(30)), 'v2');
    assert.equal(h.core.isHolding(), false);
  });

  it('HK-16: keeps a plain version within the 4 s drain budget when a live process holds the month after dispose', async () => {
    // The configured wait is the default 5 s, longer than the budget, and the lock never goes stale in this test.
    const h = archived({ settings: { mergeWindow: 60 } }, { tunables: { lockWaitMs: 5000, staleMs: 60_000 } });
    savedVersion(await saveBytesAt(h, NOW, utf8('v1')));
    assert.deepEqual(plain(await saveBytesAt(h, NOW + 30 * SECOND, utf8('v2'))), { saved: false, reason: 'deferred' });
    h.archive.plantLock(ARCHIVE);
    h.core.dispose();
    const started = h.archive.clock.time;
    await h.core.flushHeld();
    const waited = h.archive.clock.time - started;
    assert.equal(h.fs.text(plainMain(stamp(2026, 12, 4, 12, 0, 30))), 'v2');
    assert.ok(waited < 4000, `the flush waited ${waited} ms for the lock`);
  });

  it('HK-16: waits for a locked month once, not once per held file, while the store drains', async () => {
    const h = archived({ settings: { mergeWindow: 60 } }, { tunables: { lockWaitMs: 5000, staleMs: 60_000 } });
    const files = Array.from({ length: 8 }, (_, i) => `/w/alpha/src/f${i}.ts`);
    for (const file of files) {
      savedVersion(await saveBytesAt(h, NOW, utf8('v1'), {}, file));
    }
    for (const file of files) {
      assert.deepEqual(plain(await saveBytesAt(h, NOW + 30 * SECOND, utf8('v2'), {}, file)), { saved: false, reason: 'deferred' });
    }
    h.archive.plantLock(ARCHIVE);
    h.core.dispose();
    const started = h.archive.clock.time;
    await h.core.flushHeld();
    const waited = h.archive.clock.time - started;
    const held = stamp(2026, 12, 4, 12, 0, 30);
    for (let i = 0; i < files.length; i++) {
      assert.equal(h.fs.text(`${DIR}/f${i}_${held}.ts`), 'v2', `f${i}`);
    }
    assert.ok(waited < 1000, `the flush waited ${waited} ms for the lock`);
    assert.equal(h.log.warnings.filter((line) => line.startsWith('Kept a plain version of ')).length, 1);
  });

  it('keeps the wait for a lock before dispose as configured', async () => {
    const h = archived({}, { tunables: { lockWaitMs: 5000, staleMs: 60_000 } });
    h.archive.plantLock(ARCHIVE);
    const started = h.archive.clock.time;
    savedVersion(await save(h, 'v1'));
    assert.ok(h.archive.clock.time - started >= 5000, 'the save waited the full configured time');
  });

  it('leaves archived versions past maxVersionsPerFile alone in a save after dispose', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.archive.plant(ARCHIVE, [{ name: mainEntry(T_DEC2), data: 'older' }]);
    h.core.dispose();
    savedVersion(await save(h, 'new text'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntry(T_DEC2), ENTRY]);
  });

  it('still deletes plain versions past maxVersionsPerFile in a save after dispose', async () => {
    const h = archived({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.fs.writeOutside(plainMain(T_DEC2), 'older, plain');
    h.core.dispose();
    savedVersion(await save(h, 'new text'));
    assert.equal(h.fs.isFile(plainMain(T_DEC2)), false);
  });
});
