// The archive port behind the store's boundary guard (HK-08): an archive and its lock, temp and damaged files sit directly
// in a storage root, a root that is a link is a configured alias, and a link at an archive's name that leads out of the
// root never sends a read or a write there. Then trust: where archives may not be written, the store saves plain files,
// still lists and reads archives, and writes nothing to them.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { lockPathOf } from '../../../src/core/archive/names';
import type { Version } from '../../../src/model';
import { ARCHIVE_WRITE_OPS, type ArchiveCall } from './fakeArchiveFiles';
import type { FakeFileSystem } from './fakeFileSystem';
import {
  ALPHA,
  ALPHA_HASH,
  FALLBACK,
  NOW,
  NOW_STAMP,
  SECOND,
  harness,
  localTime,
  pathsOf,
  savedVersion,
  sidecarText,
  utf8,
  type ArchiveHarness,
  type ArchiveOptions,
  type HarnessOptions,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const ENTRY = `src/main_${NOW_STAMP}.ts`;
const V_NOW = `${DIR}/main_${NOW_STAMP}.ts`;
const ELSEWHERE = '/elsewhere';
const OUTSIDE_DIR = `${ELSEWHERE}/data`;
const OUTSIDE_ARCHIVE = `${ELSEWHERE}/other.zip`;
const OLD_TS = '20261204110000';
const OLD_ENTRY = `src/main_${OLD_TS}.ts`;
const META = '.meta.json';

/** A harness with archives on. */
function archived(options: HarnessOptions = {}, archive: ArchiveOptions = {}): ArchiveHarness {
  return harness({ ...options, archive });
}

/** The files under `folder` with their text. */
function filesUnder(fs: FakeFileSystem, folder: string): Record<string, string> {
  return Object.fromEntries(Object.entries(fs.snapshot()).filter(([filePath]) => filePath.startsWith(folder + '/')));
}

/** An archived version of `main.ts` as the store lists it, built from its path. */
function archivedVersion(versionPath: string, timestamp = OLD_TS): Version {
  return { sourcePath: SRC, versionPath, timestamp, time: localTime(2026, 12, 4, 11, 0, 0), kind: 'save' };
}

describe('HistoryCore archives: a root that is a link (HK-08)', () => {
  it('saves into the archive of a .history folder that is itself a link', async () => {
    const h = archived();
    h.fs.mkdirOutside('/store/alpha-history');
    h.fs.symlink(ROOT, '/store/alpha-history');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.deepEqual(await h.archive.names('/store/alpha-history/history-2026-12.zip'), [ENTRY]);
  });

  it('lists the archived version through a .history folder that is a link, by its path through the link', async () => {
    const h = archived();
    h.fs.mkdirOutside('/store/alpha-history');
    h.fs.symlink(ROOT, '/store/alpha-history');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${ENTRY}`]);
  });

  it('saves into the archive of a folder mode root under a storage folder that is a link', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: '/data' } });
    h.fs.mkdirOutside('/mnt/store');
    h.fs.symlink('/data', '/mnt/store');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.deepEqual(await h.archive.names(`/mnt/store/alpha-${ALPHA_HASH}/history-2026-12.zip`), [ENTRY]);
  });

  it('logs no warning for an archive in a configured alias', async () => {
    const h = archived();
    h.fs.mkdirOutside('/store/alpha-history');
    h.fs.symlink(ROOT, '/store/alpha-history');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    await h.core.listVersions(SRC);
    await h.core.listFiles(ALPHA);
    assert.deepEqual(h.log.warnings, []);
  });
});

describe("HistoryCore archives: a link at the month's archive name that leads outside (HK-08)", () => {
  /** December's archive name in alpha's root is a link to a folder outside, which holds a file named like an entry. */
  function linkToFolder(): ArchiveHarness {
    const h = archived();
    h.fs.writeOutside(`${OUTSIDE_DIR}/unrelated.txt`, 'not history');
    h.fs.writeOutside(`${OUTSIDE_DIR}/${OLD_ENTRY}`, 'outside bytes');
    h.fs.mkdirOutside(ROOT);
    h.fs.symlink(ARCHIVE, OUTSIDE_DIR);
    return h;
  }

  /** December's archive name in alpha's root is a link to a valid archive outside. */
  function linkToArchive(): ArchiveHarness {
    const h = archived();
    h.archive.plant(OUTSIDE_ARCHIVE, [{ name: OLD_ENTRY, data: 'outside bytes' }]);
    h.fs.mkdirOutside(ROOT);
    h.fs.symlink(ARCHIVE, OUTSIDE_ARCHIVE);
    return h;
  }

  it('writes nothing into the folder outside that the link leads to', async () => {
    const h = linkToFolder();
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'n', content: utf8('v1') }).catch(() => undefined);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it("refuses to read a version through the link with the guard's warning and gives none of its bytes", async () => {
    const h = linkToFolder();
    const bytes = await h.core.readVersion(archivedVersion(`${ARCHIVE}/${OLD_ENTRY}`)).catch(() => undefined);
    assert.notDeepEqual(bytes, utf8('outside bytes'));
    assert.ok(
      h.log.warnings.some((line) => line.startsWith(`Refused to read ${ARCHIVE}: `) && line.includes(`outside the storage root ${ROOT}`)),
      JSON.stringify(h.log.warnings),
    );
  });

  it('lists none of the files in the folder outside', async () => {
    const h = linkToFolder();
    assert.deepEqual(await h.core.listVersions(SRC).catch(() => []), []);
  });

  it('leaves an archive outside that the link leads to byte for byte after a save', async () => {
    const h = linkToArchive();
    const before = h.fs.bytes(OUTSIDE_ARCHIVE);
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }).catch(() => undefined);
    assert.deepEqual(h.fs.bytes(OUTSIDE_ARCHIVE), before);
    assert.equal(h.fs.isFile(lockPathOf(OUTSIDE_ARCHIVE)), false);
  });

  it('keeps a plain version in the root when the archive name is a link to an archive outside', async () => {
    const h = linkToArchive();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.equal(h.fs.text(V_NOW), 'v1');
  });

  it("names the month's archive in a warning when its name is a link to an archive outside", async () => {
    const h = linkToArchive();
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }).catch(() => undefined);
    assert.ok(
      h.log.warnings.some((line) => line.includes(ARCHIVE)),
      JSON.stringify(h.log.warnings),
    );
  });

  it('lists none of the entries of an archive outside that the link leads to', async () => {
    const h = linkToArchive();
    const listed = await h.core.listVersions(SRC).catch(() => []);
    assert.ok(listed.every((version) => !version.versionPath.endsWith(OLD_ENTRY)), JSON.stringify(pathsOf(listed)));
  });
});

describe('HistoryCore archives: nothing outside the roots goes through the archive port (HK-08)', () => {
  const OUTSIDE_MONTH = `${ELSEWHERE}/history-2026-12.zip`;
  const STORAGE_ROOTS = ['/w/alpha/.history', '/w/beta/.history', `${FALLBACK}/_external`];

  /** Whether `p` is a storage root or sits directly in one. */
  function inRoot(p: string): boolean {
    return STORAGE_ROOTS.includes(p) || STORAGE_ROOTS.includes(path.posix.dirname(p));
  }

  /** The recorded calls whose path or new name is not a storage root or directly in one. */
  function strayCalls(calls: readonly ArchiveCall[]): ArchiveCall[] {
    return calls.filter((call) => !inRoot(call.path) || (call.to !== undefined && !inRoot(call.to)));
  }

  it('opens only paths directly in a storage root through the archive port across saves, lists and crafted paths', async () => {
    const h = archived();
    h.archive.plant(OUTSIDE_MONTH, [{ name: OLD_ENTRY, data: 'outside bytes' }]);
    h.archive.plant(`${DIR}/history-2026-12.zip`, [{ name: `x_${OLD_TS}.ts`, data: 'nested' }]);
    const throughOutside = archivedVersion(`${OUTSIDE_MONTH}/${OLD_ENTRY}`);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'n', content: utf8('v1') }));
    h.now = NOW + SECOND;
    savedVersion(await h.core.saveVersion('/tmp/notes/todo.txt', { kind: 'save', content: utf8('todo') }));
    await h.core.listVersions(SRC);
    await h.core.listFiles(ALPHA);
    await h.core.versionAt(`${OUTSIDE_MONTH}/${OLD_ENTRY}`);
    await h.core.readVersion(throughOutside).catch(() => undefined);
    await h.core.deleteVersions([throughOutside]).catch(() => undefined);
    await h.core.archiveChangeFor(OUTSIDE_MONTH);
    await h.core.archiveChangeFor(`${DIR}/history-2026-12.zip`);
    assert.ok(h.archive.files.calls.length > 0, 'expected the saves to go through the archive port');
    assert.deepEqual(strayCalls(h.archive.files.calls), []);
  });

  it('never returns the bytes of an archive outside every root for a version path through it', async () => {
    const h = archived();
    h.archive.plant(OUTSIDE_MONTH, [{ name: OLD_ENTRY, data: 'outside bytes' }]);
    const bytes = await h.core.readVersion(archivedVersion(`${OUTSIDE_MONTH}/${OLD_ENTRY}`)).catch(() => undefined);
    assert.notDeepEqual(bytes, utf8('outside bytes'));
  });

  it('leaves an archive outside every root byte for byte after a delete of a version path through it', async () => {
    const h = archived();
    h.archive.plant(OUTSIDE_MONTH, [{ name: OLD_ENTRY, data: 'outside bytes' }]);
    const before = h.fs.bytes(OUTSIDE_MONTH);
    await h.core.deleteVersions([archivedVersion(`${OUTSIDE_MONTH}/${OLD_ENTRY}`)]).catch(() => undefined);
    assert.deepEqual(h.fs.bytes(OUTSIDE_MONTH), before);
  });
});

describe('HistoryCore archives: a root where archives may not be written', () => {
  /** An untrusted alpha root with December's archive: an older version of `main.ts`, labeled, and one of `util.ts`. */
  function untrusted(settings: HarnessOptions['settings'] = {}): ArchiveHarness {
    const h = archived({ settings }, { mayWriteArchives: () => false });
    h.archive.plant(ARCHIVE, [
      { name: OLD_ENTRY, data: 'old' },
      { name: OLD_ENTRY + META, data: sidecarText({ kind: 'checkpoint', note: 'archived note' }) },
      { name: `src/util_${OLD_TS}.ts`, data: 'util' },
    ]);
    return h;
  }

  it('saves a labeled version as a plain file with its sidecar file', async () => {
    const h = untrusted();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'mine', content: utf8('c') }));
    assert.equal(h.fs.text(V_NOW), 'c');
    assert.equal(h.fs.text(V_NOW + META), sidecarText({ kind: 'checkpoint', note: 'mine' }));
  });

  it('lists the archived versions in listFiles', async () => {
    const h = untrusted();
    const files = await h.core.listFiles(ALPHA);
    assert.deepEqual(
      files.map((file) => file.sourcePath).sort(),
      [SRC, '/w/alpha/src/util.ts'].sort(),
    );
  });

  it('lists an archived version with the kind and note of its sidecar entry', async () => {
    const h = untrusted();
    const [only] = await h.core.listVersions(SRC);
    assert.equal(only?.versionPath, `${ARCHIVE}/${OLD_ENTRY}`);
    assert.equal(only?.kind, 'checkpoint');
    assert.equal(only?.note, 'archived note');
  });

  it('reads the bytes of an archived version', async () => {
    const h = untrusted();
    const [only] = await h.core.listVersions(SRC);
    assert.ok(only !== undefined);
    assert.equal(new TextDecoder().decode(await h.core.readVersion(only)), 'old');
  });

  it('writes nothing of any kind through the archive port while saving, listing and reading', async () => {
    const h = untrusted();
    h.archive.files.clearCalls();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    h.now = NOW + SECOND;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'mine', content: utf8('v2'), time: NOW + SECOND }));
    savedVersion(await h.core.saveVersion('/w/alpha/src/util.ts', { kind: 'save', content: utf8('u2') }));
    const versions = await h.core.listVersions(SRC);
    await h.core.listFiles(ALPHA);
    await h.core.versionAt(`${ARCHIVE}/${OLD_ENTRY}`);
    for (const version of versions) {
      await h.core.readVersion(version);
    }
    assert.ok(h.archive.files.readsOf(ARCHIVE).length > 0, 'expected the archive to be read');
    assert.deepEqual(h.archive.files.callsOf(...ARCHIVE_WRITE_OPS), []);
  });

  it('takes no lock on an archive it reads', async () => {
    const h = untrusted();
    h.archive.files.clearCalls();
    await h.core.listVersions(SRC);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.ok(h.archive.files.readsOf(ARCHIVE).length > 0, 'expected the archive to be read');
    assert.deepEqual(h.archive.files.writesTo(lockPathOf(ARCHIVE)), []);
  });

  /** The line a user delete of `count` archived versions logs where the archive may not be written. */
  function notDeleted(count: number): string {
    return `Didn't delete ${count} archived version(s) in ${ARCHIVE}: History Keeper doesn't change archives in a workspace you haven't trusted.`;
  }

  it('deletes the plain version, leaves the archive alone and warns once on Delete Version', async () => {
    const h = untrusted();
    h.fs.writeOutside(V_NOW, 'plain');
    const before = h.fs.bytes(ARCHIVE);
    h.archive.files.clearCalls();
    await h.core.deleteVersions(await h.core.listVersions(SRC));
    assert.equal(h.fs.isFile(V_NOW), false);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
    assert.deepEqual(h.archive.files.callsOf(...ARCHIVE_WRITE_OPS), []);
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith("Didn't delete ")),
      [notDeleted(1)],
    );
  });

  it('deletes the plain versions, leaves the archive alone and warns once on Delete File History', async () => {
    const h = untrusted();
    h.fs.writeOutside(V_NOW, 'plain');
    const before = h.fs.bytes(ARCHIVE);
    await h.core.deleteFileHistory(SRC);
    assert.equal(h.fs.isFile(V_NOW), false);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith("Didn't delete ")),
      [notDeleted(1)],
    );
  });

  it('leaves the archive byte for byte when retention runs after a save', async () => {
    const h = untrusted({ maxVersionsPerFile: 1 });
    const before = h.fs.bytes(ARCHIVE);
    h.archive.files.clearCalls();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
    assert.deepEqual(h.archive.files.callsOf(...ARCHIVE_WRITE_OPS), []);
  });
});
