// HK-80: one size trim per storage root at a time, across windows. The trim holds the root's size lock, the lock of the
// pseudo archive `history-0000-01.zip` (audit round 2, change B), measures again before each batch and removes a picked
// version only while it is still the one it listed. A background trim tries the lock once and holds back when another
// window has it; Purge waits for it up to the lock wait. The lock file is never history: no listing, change event, move,
// measure or count takes it for a version or an archive, and only a stopped heartbeat makes it stale.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { countHistory } from '../../../src/core/metrics/census';
import { LeftoverCleaner } from '../../../src/core/archive/leftovers';
import { lockPathOf, parseArchiveFileName, stagedLockPath } from '../../../src/core/archive/names';
import { ARCHIVE_TUNABLES } from '../../../src/core/archive/ports';
import { isArchiveRelatedName } from '../../../src/core/storage/archivePaths';
import { parseVersionFileName } from '../../../src/core/storage/names';
import { HELD_BACK_RETRY_MS } from '../../../src/core/storage/rootSizes';
import { until } from '../archive/lockTestKit';
import { RecordingLog } from './fakeFileSystem';
import {
  ALPHA,
  ALPHA_HASH,
  ARCHIVE_HOST,
  FALLBACK,
  NOW,
  NOW_STAMP,
  OTHER_PID,
  SECOND,
  harness,
  savedVersion,
  stamp,
  utf8,
  type ArchiveHarness,
} from './helpers';
import { gateFolderLooks } from './intakeFakes';
import { sizeLockArchiveName, sizeLockPath } from './roundTwoApi';
import { DECEMBER, LIB, NOVEMBER, ROOT, SRC, TURNS, holdFirstRemoval, limited, mainAt, noise, peerOf, save, seed, utilAt, versionsHolding } from './sizeKit';

const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);
const U1 = stamp(2026, 12, 1, 9);
const U2 = stamp(2026, 12, 3, 11);
/** Past the recent-save grace of a save at NOW. */
const LATER = NOW + 61 * SECOND;
/** A folder of the root that holds no version: only a size measure lists it. */
const MARKER_DIR = `${ROOT}/zz`;

/** Writes a file in the marker folder, which no measure counts and only a measure lists. */
function addMarker(h: ArchiveHarness): void {
  h.fs.writeOutside(`${MARKER_DIR}/readme.md`, 'not a version\n');
}

/** How many times a size measure listed the marker folder. */
function passes(h: ArchiveHarness): number {
  return h.fs.callsOf('readDirectory').filter((call) => call.path === MARKER_DIR).length;
}

/** The info lines that say a size trim of alpha removed nothing. */
function removedNothingLines(h: ArchiveHarness): string[] {
  return h.log.infos.filter((line) => line.startsWith('The size trim of the history of alpha removed nothing:'));
}

/**
 * Writes the size lock of alpha's root as another window holds it: a live process, fresh by the archive clock. With
 * `elsewhere`, the holder runs on another machine, so only the age of the file tells whether its heartbeat stopped.
 */
function plantSizeLock(h: ArchiveHarness, elsewhere = false): string {
  const lockPath = sizeLockPath(ROOT);
  const owner = elsewhere
    ? { pid: 777, host: 'another-host', token: '00000000000000cc', time: h.archive.clock.time }
    : { pid: OTHER_PID, host: ARCHIVE_HOST, token: '00000000000000bb', time: h.archive.clock.time };
  h.fs.writeOutside(lockPath, JSON.stringify(owner));
  h.archive.files.setMtime(lockPath, h.archive.clock.time);
  return lockPath;
}

describe('HistoryCore: two windows trimming one root (HK-80)', () => {
  /**
   * Windows A and B on one root with nothing else in it. A saves main.ts and B saves util.ts, 1000 bytes each, which takes
   * the project just over the limit: removing either version is enough. Both size measures wait at the marker folder until
   * both saves are in, and the trims run over a minute later, out of the grace. Each window keeps its own save, so each
   * picks the other's. The first removal waits for a second one, so both windows remove at the same time if they can.
   */
  async function bothTrim(archived: boolean, limitBytes: number): Promise<{ readonly a: ArchiveHarness; readonly survivors: number }> {
    const a = harness({ settings: limited(limitBytes, 'oldestVersions', { storageArchive: archived ? 'monthly' : 'off' }), archive: true });
    addMarker(a);
    const b = peerOf(a);
    const measures = gateFolderLooks(a.fs, MARKER_DIR);
    const fromA = noise(11, 1000);
    const fromB = noise(12, 1000);
    try {
      savedVersion(await a.core.saveVersion(SRC, { kind: 'save', content: fromA }));
      savedVersion(await b.core.saveVersion(LIB, { kind: 'save', content: fromB }));
      a.now = LATER;
      b.now = LATER;
      await until(() => measures.held() >= 2, 'both size measures at the marker folder', TURNS);
      holdFirstRemoval(a.fs, [a.archive, b.archive], (op, filePath) =>
        archived
          ? op === 'createExclusive' && filePath === lockPathOf(DECEMBER)
          : (op === 'deleteFile' || op === 'rename') && (filePath === mainAt(NOW_STAMP) || filePath === utilAt(NOW_STAMP)),
      );
    } finally {
      measures.open();
    }
    await Promise.all([a.core.whenIdle(), b.core.whenIdle()]);
    const survivors = (await versionsHolding(a, SRC, fromA)).length + (await versionsHolding(a, LIB, fromB)).length;
    return { a, survivors };
  }

  /** What the two saves of `bothTrim` weigh in month archives, measured on a disk of their own. */
  async function archivedTotal(): Promise<number> {
    const a = harness({ settings: limited(0, 'oldestVersions'), archive: true });
    const b = peerOf(a);
    savedVersion(await a.core.saveVersion(SRC, { kind: 'save', content: noise(11, 1000) }));
    savedVersion(await b.core.saveVersion(LIB, { kind: 'save', content: noise(12, 1000) }));
    return (await a.core.measureProject(ALPHA)).liveBytes;
  }

  it('removes exactly one of the two plain versions, and the other stays', async () => {
    const { survivors } = await bothTrim(false, 1500);
    assert.equal(survivors, 1);
  });

  it('removes exactly one of the two archived versions, and the other stays', async () => {
    const { survivors } = await bothTrim(true, (await archivedTotal()) - 300);
    assert.equal(survivors, 1);
  });
});

describe('HistoryCore: a version replaced between the pick and the removal (HK-80)', () => {
  it('keeps a plain file another program wrote at the picked name just before the removal', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    seed(h, mainAt(M1));
    seed(h, utilAt(U2));
    savedVersion(await save(h, SRC));
    // 3000 bytes over 2500: the pick is main.ts at M1 alone.
    h.settings = { ...h.settings, ...limited(2500, 'oldestVersions', { storageArchive: 'off' }) };
    const replacement = 'r'.repeat(900);
    h.fs.onNext(['deleteFile', 'rename'], (call) => call.path === mainAt(M1), () => h.fs.writeOutside(mainAt(M1), replacement));
    await h.core.purge();
    assert.equal(h.fs.text(mainAt(M1)), replacement);
  });

  it('keeps an entry another window replaced in the archive just before the removal', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions'), archive: true });
    const picked = 'src/main_20261110100000.ts';
    h.archive.plant(NOVEMBER, [
      { name: picked, data: noise(1, 1000) },
      { name: 'lib/util_20261120100000.ts', data: noise(2, 1000) },
    ]);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(3, 1000) }));
    // Just over the limit: the pick is the oldest entry alone.
    h.settings = { ...h.settings, ...limited((await h.core.measureProject(ALPHA)).liveBytes - 300, 'oldestVersions') };
    let replaced = false;
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (!replaced && call.op === 'createExclusive' && call.path === lockPathOf(NOVEMBER)) {
        replaced = true;
        await h.archive.otherWindow().update(NOVEMBER, (w) => w.append([{ name: picked, data: utf8('replaced by another window'), mtimeMs: NOW }], 'replace'));
      }
      await previous?.(call);
    };
    await h.core.purge();
    assert.equal(replaced, true, 'setup: the purge never locked the archive to remove the entry');
    assert.ok((await h.archive.names(NOVEMBER))?.includes(picked), `the replaced entry is gone: ${JSON.stringify(await h.archive.names(NOVEMBER))}`);
    assert.equal(await h.archive.text(NOVEMBER, picked), 'replaced by another window');
  });
});

describe('HistoryCore: a size trim while another window holds the size lock (HK-80)', () => {
  /** main.ts at M1 to M3 and util.ts at U1 and U2, 5000 bytes, plain, under a 4000-byte limit, with the size lock held. */
  function lockedRoot(): ArchiveHarness {
    const h = harness({ settings: limited(4000, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    for (const versionPath of [...[M1, M2, M3].map(mainAt), ...[U1, U2].map(utilAt)]) {
      seed(h, versionPath);
    }
    addMarker(h);
    plantSizeLock(h);
    return h;
  }

  /** Saves 1000 bytes of main.ts at `time` and waits until the store is idle. */
  async function saveAt(h: ArchiveHarness, time: number, fill: string): Promise<void> {
    h.now = time;
    savedVersion(await save(h, SRC, 1000, fill));
    await h.core.whenIdle();
  }

  it('removes nothing and logs one info line over two saves', async () => {
    const h = lockedRoot();
    await saveAt(h, NOW, 'a');
    await saveAt(h, NOW + 5 * SECOND, 'b');
    assert.deepEqual(
      { removed: [mainAt(M1), mainAt(M2), mainAt(M3), utilAt(U1), utilAt(U2)].filter((versionPath) => !h.fs.isFile(versionPath)), lines: removedNothingLines(h).length },
      { removed: [], lines: 1 },
      JSON.stringify(h.log.infos),
    );
  });

  it('holds the pass back: no pass 5 s later, and a trim after HELD_BACK_RETRY_MS once the lock is gone', async () => {
    const h = lockedRoot();
    await saveAt(h, NOW, 'a');
    h.fs.clearCalls();
    await saveAt(h, NOW + 5 * SECOND, 'b');
    const early = passes(h);
    h.fs.deleteOutside(sizeLockPath(ROOT));
    await saveAt(h, NOW + HELD_BACK_RETRY_MS + SECOND, 'c');
    assert.deepEqual({ passAt5s: early > 0, trims: h.trims.length }, { passAt5s: false, trims: 1 });
  });

  /** `lockedRoot` with a save of main.ts made while there was no limit, so no size check ran before the Purge. */
  async function lockedBeforePurge(): Promise<ArchiveHarness> {
    const h = lockedRoot();
    const limit = h.settings.storageMaxSizeMB;
    h.settings = { ...h.settings, storageMaxSizeMB: 0 };
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    h.settings = { ...h.settings, storageMaxSizeMB: limit };
    return h;
  }

  it('makes Purge wait up to the lock wait for the size lock', async () => {
    const h = await lockedBeforePurge();
    const start = h.archive.clock.time;
    await h.core.purge();
    assert.ok(h.archive.clock.time - start >= (h.archive.tunables.lockWaitMs ?? 0), `Purge waited ${h.archive.clock.time - start} ms`);
  });

  it('makes Purge skip the size part when the lock stays held: nothing removed', async () => {
    const h = await lockedBeforePurge();
    const before = h.fs.filePaths(ROOT);
    const removed = await h.core.purge();
    assert.deepEqual({ removed, files: h.fs.filePaths(ROOT) }, { removed: 0, files: before });
  });

  it('makes Purge say in the log that it left the size limit of alpha for another window', async () => {
    const h = await lockedBeforePurge();
    await h.core.purge();
    const lines = [...h.log.infos, ...h.log.warnings].filter((line) => line.includes('history of alpha') && line.includes('another window'));
    assert.ok(lines.some((line) => !line.startsWith('The size trim of the history of alpha removed nothing:')), JSON.stringify([...h.log.infos, ...h.log.warnings]));
  });
});

describe('The size lock file: history-0000-01.zip.hk-lock (HK-80, change B)', () => {
  const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;

  it('is named after the pseudo archive history-0000-01.zip', () => {
    assert.deepEqual({ archive: sizeLockArchiveName(), lock: sizeLockPath(ROOT) }, { archive: 'history-0000-01.zip', lock: `${ROOT}/history-0000-01.zip.hk-lock` });
  });

  it('is a name the archive layer keeps beside an archive, and neither a version nor an archive', () => {
    const name = path.posix.basename(sizeLockPath(ROOT));
    assert.deepEqual(
      { related: isArchiveRelatedName(name), version: parseVersionFileName(name), archive: parseArchiveFileName(name) },
      { related: true, version: undefined, archive: undefined },
    );
  });

  /** One plain version of main.ts and the size lock, held by another window. */
  function withLock(): { readonly h: ArchiveHarness; readonly lockPath: string } {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    seed(h, mainAt(M1));
    return { h, lockPath: plantSizeLock(h) };
  }

  it('raises no change of the history when it changes', () => {
    const { h, lockPath } = withLock();
    assert.equal(h.core.changeFor(lockPath), undefined);
  });

  it('sets off no folder look when it is created', async () => {
    const { h, lockPath } = withLock();
    h.fs.clearCalls();
    h.core.notePlainChange(lockPath, 'create');
    await h.core.whenIdle();
    assert.deepEqual(h.fs.callsOf('readDirectory'), []);
  });

  it('stays in the old root when a storage move merges the root into an existing one', async () => {
    const { h, lockPath } = withLock();
    seed(h, `${FOLDER_ROOT}/lib/util_${U1}.ts`);
    h.settings = { ...h.settings, storageMode: 'folder' };
    await h.core.applyStorageSettings(true);
    await h.core.whenIdle();
    assert.deepEqual(
      { moved: h.fs.isFile(`${FOLDER_ROOT}/src/main_${M1}.ts`), lockAtNew: h.fs.isFile(`${FOLDER_ROOT}/${path.posix.basename(lockPath)}`), lockAtOld: h.fs.isFile(lockPath) },
      { moved: true, lockAtNew: false, lockAtOld: true },
    );
  });

  it('is no archive of the root', async () => {
    const { h } = withLock();
    assert.equal(await h.core.holdsArchives(), false);
  });

  it('adds nothing to what the project weighs', async () => {
    const { h } = withLock();
    assert.deepEqual(await h.core.measureProject(ALPHA), { liveBytes: 1000, diskBytes: 1000 });
  });

  it("adds nothing to a save's size check: a project exactly at the limit is not trimmed", async () => {
    const { h } = withLock();
    h.settings = { ...h.settings, ...limited(2000, 'oldestVersions', { storageArchive: 'off' }) };
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.deepEqual({ trims: h.trims, lines: removedNothingLines(h) }, { trims: [], lines: [] });
  });

  it('is no version and no archive in the history count', async () => {
    const { h } = withLock();
    const cancel = { cancelled: false };
    const result = await countHistory(h.core.censusSource().open(cancel), { cancel });
    assert.ok(result, 'the count gave no result');
    assert.deepEqual(
      { versions: result.total.versions, zipped: result.total.zippedVersions, repair: result.zipsNeedingRepair, unreadable: result.zipsUnreadable },
      { versions: 1, zipped: 0, repair: 0, unreadable: 0 },
    );
  });
});

describe('The size lock and the cleanup of leftovers and stale locks (HK-80, change B)', () => {
  /** The pseudo archive of alpha's root, whose lock is the size lock. */
  function pseudoArchive(): string {
    return `${ROOT}/${sizeLockArchiveName()}`;
  }

  it("is kept by the archive layer's leftover cleanup while its holder's heartbeat is live", async () => {
    const h = harness({ settings: limited(0), archive: true });
    const lockPath = plantSizeLock(h);
    const cleaner = new LeftoverCleaner({ files: h.archive.files, host: h.archive.host, tunables: { ...ARCHIVE_TUNABLES, ...h.archive.tunables }, log: new RecordingLog() });
    await cleaner.cleanIfDue(pseudoArchive());
    assert.equal(h.fs.isFile(lockPath), true);
  });

  it('has a lock moved aside by a stale break removed by the leftover cleanup only once it is older than staleMs', async () => {
    const h = harness({ settings: limited(0), archive: true });
    const tunables = { ...ARCHIVE_TUNABLES, ...h.archive.tunables };
    const young = stagedLockPath(pseudoArchive(), '00000000000000d1');
    const old = stagedLockPath(pseudoArchive(), '00000000000000d2');
    h.fs.writeOutside(young, '{}');
    h.fs.writeOutside(old, '{}');
    h.archive.files.setMtime(young, h.archive.clock.time - tunables.staleMs + SECOND);
    h.archive.files.setMtime(old, h.archive.clock.time - tunables.staleMs - SECOND);
    const cleaner = new LeftoverCleaner({ files: h.archive.files, host: h.archive.host, tunables, log: new RecordingLog() });
    await cleaner.cleanIfDue(pseudoArchive());
    assert.deepEqual({ young: h.fs.isFile(young), old: h.fs.isFile(old) }, { young: true, old: false });
  });

  it('is kept by the intake, with the bytes its holder wrote', async () => {
    const h = harness({ settings: limited(0), archive: true });
    h.fs.writeOutside(mainAt(M1), noise(1, 1000));
    const lockPath = plantSizeLock(h);
    const held = h.fs.text(lockPath);
    await h.core.migrate();
    await h.core.whenIdle();
    assert.deepEqual({ intake: h.fs.isFile(mainAt(M1)), lock: h.fs.text(lockPath) }, { intake: false, lock: held });
  });

  /** 5000 bytes of plain versions under a 4000-byte limit, and the size lock of a window on another machine. */
  function lockedFromElsewhere(): { readonly h: ArchiveHarness; readonly lockPath: string } {
    const h = harness({ settings: limited(4000, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    for (const versionPath of [...[M1, M2, M3].map(mainAt), ...[U1, U2].map(utilAt)]) {
      seed(h, versionPath);
    }
    return { h, lockPath: plantSizeLock(h, true) };
  }

  it("isn't broken by a size trim while its holder's heartbeat keeps it fresh: the trim removes nothing", async () => {
    const { h, lockPath } = lockedFromElsewhere();
    const held = h.fs.text(lockPath);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.deepEqual({ seeded: h.fs.isFile(mainAt(M1)), lock: h.fs.text(lockPath) }, { seeded: true, lock: held });
  });

  it("is broken by a size trim once its holder's heartbeat stopped longer than staleMs ago, and the trim goes on", async () => {
    const { h, lockPath } = lockedFromElsewhere();
    const held = h.fs.text(lockPath);
    h.archive.clock.advance((h.archive.tunables.staleMs ?? 0) + SECOND);
    savedVersion(await save(h, SRC));
    await h.core.whenIdle();
    assert.deepEqual({ trims: h.trims.length, lock: h.fs.text(lockPath) === held }, { trims: 1, lock: false });
  });
});
