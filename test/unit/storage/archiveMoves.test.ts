// Renames of a file or folder whose history is partly or wholly in monthly archives. Within one root every archive that
// holds entries under the old name is rewritten with the new names; across roots (another project, `_external`) the
// entries go into the same month's archive of the destination root, one lock at a time. A name that is taken with other
// bytes stays under the old name and is named (HK-06, HK-07); a locked archive keeps its entries; an untrusted source
// root refuses the whole rename; a destination that takes no archives gets plain pairs.
import * as assert from 'node:assert/strict';
import type { StorageTarget } from '../../../src/contracts';
import type { ProjectInfo } from '../../../src/model';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { ARCHIVE_WRITE_OPS, portError, type ArchiveCall } from './fakeArchiveFiles';
import type { FsCall } from './fakeFileSystem';
import { assertReadStopsAt, growBeforeRead, GROWN } from './growingFiles';
import {
  ALPHA,
  ALPHA_HASH,
  BETA,
  BETA_HASH,
  DATA,
  FALLBACK,
  harness,
  isStagedCopyOf,
  pathsOf,
  plain,
  sidecarText,
  type ArchiveHarness,
  type HarnessOptions,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const RENAMED = '/w/alpha/src/renamed.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const BETA_SRC = '/w/beta/src/main.ts';
const BETA_ROOT = '/w/beta/.history';
const BETA_ARCHIVE = `${BETA_ROOT}/history-2026-12.zip`;
const BETA_NOVEMBER = `${BETA_ROOT}/history-2026-11.zip`;
const BETA_PART_2 = `${BETA_ROOT}/history-2026-12.2.zip`;
const EXTERNAL = `${FALLBACK}/_external`;
const META = '.meta.json';
const T1 = '20261201090000';
const T2 = '20261202090000';
const T3 = '20261203090000';
const T_NOV = '20261115090000';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });
const AGENT = sidecarText({ kind: 'checkpoint', note: 'agent step', source: 'agent' });
const UNTRUSTED = "History Keeper doesn't change archives in a workspace you haven't trusted";

/** The plain version path of `src/<name>.ts` at a timestamp. */
function plainAt(name: string, timestamp: string): string {
  return `${DIR}/${name}_${timestamp}.ts`;
}

/** The entry name of `<folder>/<name>.ts` at a timestamp. */
function entry(name: string, timestamp: string, folder = 'src'): string {
  return `${folder}/${name}_${timestamp}.ts`;
}

/** A harness with archives on. */
function archived(options: HarnessOptions = {}): ArchiveHarness {
  return harness({ ...options, archive: options.archive ?? true });
}

/** The live entry names of an archive, sorted; undefined when there is no archive. */
async function namesIn(h: ArchiveHarness, archivePath: string): Promise<string[] | undefined> {
  return (await h.archive.names(archivePath))?.sort();
}

/** The warnings that contain every one of `parts`. */
function warningsNaming(h: ArchiveHarness, ...parts: string[]): string[] {
  return h.log.warnings.filter((line) => parts.every((part) => line.includes(part)));
}

/** Asserts that some warning names `entryName` of `archivePath`. */
function assertNamed(h: ArchiveHarness, archivePath: string, entryName: string): void {
  assert.notDeepEqual(warningsNaming(h, archivePath, entryName), [], `no warning names ${entryName} in ${archivePath}: ${JSON.stringify(h.log.warnings)}`);
}

/** Each version of a source file as `[timestamp, kind, note, source]`, newest first. */
async function metaOf(h: ArchiveHarness, sourcePath: string): Promise<unknown[]> {
  return plain((await h.core.listVersions(sourcePath)).map((v) => [v.timestamp, v.kind, v.note ?? null, v.source ?? null]));
}

/** The texts of the versions of a source file, newest first. */
async function texts(h: ArchiveHarness, sourcePath: string): Promise<string[]> {
  const versions = await h.core.listVersions(sourcePath);
  return Promise.all(versions.map(async (v) => new TextDecoder().decode(await h.core.readVersion(v))));
}

/** The text of a `project.json` for `project`, as the store writes it. */
function identity(project: ProjectInfo): string {
  return JSON.stringify({ name: project.name, root: project.root }, null, 2) + '\n';
}

describe('HistoryCore archives: renaming a file within its root', () => {
  /**
   * `main.ts` with a plain checkpoint (T1); December's archive with an agent checkpoint of it (T2) and a version of
   * `util.ts`; part 2 of December with T3; November's archive with T_NOV. The file was renamed on disk to `renamed.ts`.
   */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.fs.writeOutside(plainAt('main', T1), 'plain one');
    h.fs.writeOutside(plainAt('main', T1) + META, CHECKPOINT);
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.archive.plant(PART_2, [{ name: entry('main', T3), data: 'part two' }]);
    h.archive.plant(NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    return h;
  }

  it('renames the archived versions in every month and part, sidecar entries included', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('renamed', T2), entry('renamed', T2) + META, entry('util', T2)]);
    assert.deepEqual(await namesIn(h, PART_2), [entry('renamed', T3)]);
    assert.deepEqual(await namesIn(h, NOVEMBER), [entry('renamed', T_NOV)]);
  });

  it('keeps the bytes of every version under the new name', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await texts(h, RENAMED), ['part two', 'archived two', 'plain one', 'november']);
  });

  it('keeps the kind, note and source of every version under the new name', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await metaOf(h, RENAMED), [
      [T3, 'save', null, null],
      [T2, 'checkpoint', 'agent step', 'agent'],
      [T1, 'checkpoint', 'before refactor', null],
      [T_NOV, 'save', null, null],
    ]);
  });

  it('moves the plain versions and their sidecars too', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', T1)), 'plain one');
    assert.equal(h.fs.text(plainAt('renamed', T1) + META), CHECKPOINT);
    assert.equal(h.fs.isFile(plainAt('main', T1)), false);
  });

  it('leaves no version under the old name', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await h.core.listVersions(SRC), []);
    for (const archivePath of [ARCHIVE, PART_2, NOVEMBER]) {
      assert.deepEqual((await namesIn(h, archivePath))?.filter((name) => name.startsWith('src/main_')), [], archivePath);
    }
  });

  it('reports the old and the new path', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(plain(h.changes), [{ sourcePaths: [SRC, RENAMED] }]);
  });

  it('renames a file whose versions are all archived', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: entry('main', T2), data: 'archived two' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('renamed', T2)]);
    assert.deepEqual(await texts(h, RENAMED), ['archived two']);
  });
});

describe('HistoryCore archives: a new name already taken in the archive (HK-06, HK-07)', () => {
  /**
   * December's archive with `main` (T2) and `renamed` (T2), as `items` give them, and November's with a version of `main`
   * that doesn't clash; the file was renamed to `renamed.ts`.
   */
  function seeded(items: readonly { name: string; data: string }[]): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, items);
    h.archive.plant(NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    return h;
  }

  /** The rename, and a check that it ran: November's version is under the new name. */
  async function rename(h: ArchiveHarness): Promise<void> {
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await namesIn(h, NOVEMBER), [entry('renamed', T_NOV)], 'setup: the rename should have moved the version that does not clash');
  }

  it('HK-06 keeps the version that has the new name with other bytes, and its sidecar', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'moved' },
      { name: entry('renamed', T2), data: 'was there' },
      { name: entry('renamed', T2) + META, data: CHECKPOINT },
    ]);
    await rename(h);
    assert.equal(await h.archive.text(ARCHIVE, entry('renamed', T2)), 'was there');
    assert.equal(await h.archive.text(ARCHIVE, entry('renamed', T2) + META), CHECKPOINT);
  });

  it('HK-06 leaves the clashing version under the old name', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'moved' },
      { name: entry('renamed', T2), data: 'was there' },
    ]);
    await rename(h);
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'moved');
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${entry('main', T2)}`]);
    assert.deepEqual(pathsOf(await h.core.listVersions(RENAMED)), [`${ARCHIVE}/${entry('renamed', T2)}`, `${NOVEMBER}/${entry('renamed', T_NOV)}`]);
  });

  it('HK-06 names the version it left under the old name in the log', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'moved' },
      { name: entry('renamed', T2), data: 'was there' },
    ]);
    await rename(h);
    assertNamed(h, ARCHIVE, entry('main', T2));
  });

  it('HK-06 keeps both versions and both notes when the bytes match but the sidecars differ', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'same' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('renamed', T2), data: 'same' },
      { name: entry('renamed', T2) + META, data: CHECKPOINT },
    ]);
    await rename(h);
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2) + META), AGENT);
    assert.equal(await h.archive.text(ARCHIVE, entry('renamed', T2) + META), CHECKPOINT);
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'same');
  });

  it('drops the old entry when the new name holds the same bytes and the same sidecar', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'same' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('renamed', T2), data: 'same' },
      { name: entry('renamed', T2) + META, data: AGENT },
    ]);
    await rename(h);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('renamed', T2), entry('renamed', T2) + META]);
  });

  it('drops the old entry when the new name holds the same bytes and neither has a sidecar', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'same' },
      { name: entry('renamed', T2), data: 'same' },
    ]);
    await rename(h);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('renamed', T2)]);
    assert.deepEqual(warningsNaming(h, ARCHIVE, entry('main', T2)), []);
  });

  it('HK-07 leaves a version under the old name when its new name is a folder of entries in the archive', async () => {
    const folderEntry = `src/renamed_${T2}.ts/inner_${T1}.ts`;
    const h = seeded([
      { name: entry('main', T2), data: 'moved' },
      { name: folderEntry, data: 'history of a folder' },
    ]);
    await rename(h);
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'moved');
    assert.equal(await h.archive.text(ARCHIVE, folderEntry), 'history of a folder');
    assertNamed(h, ARCHIVE, entry('main', T2));
  });
});

describe('HistoryCore archives: renaming a folder within its root', () => {
  const LIB = '/w/alpha/lib';

  /**
   * `src/` with a plain version of `util.ts`; December's archive with `src/deep/x.ts` and its sidecar, `src/util.ts`,
   * `other/y.ts` and `src-old/z.ts`; November's with `src/deep/x.ts`. The folder was renamed to `lib/`.
   */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.fs.writeOutside(plainAt('util', T1), 'plain util');
    h.archive.plant(ARCHIVE, [
      { name: entry('x', T2, 'src/deep'), data: 'archived x' },
      { name: entry('x', T2, 'src/deep') + META, data: AGENT },
      { name: entry('util', T2), data: 'archived util' },
      { name: entry('y', T2, 'other'), data: 'other y' },
      { name: entry('z', T2, 'src-old'), data: 'another folder' },
    ]);
    h.archive.plant(NOVEMBER, [{ name: entry('x', T_NOV, 'src/deep'), data: 'november x' }]);
    h.fs.mkdirOutside(LIB);
    return h;
  }

  it('renames every archived entry under the folder, in every month', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.deepEqual(await namesIn(h, ARCHIVE), [
      entry('x', T2, 'lib/deep'),
      entry('x', T2, 'lib/deep') + META,
      entry('util', T2, 'lib'),
      entry('y', T2, 'other'),
      entry('z', T2, 'src-old'),
    ]);
    assert.deepEqual(await namesIn(h, NOVEMBER), [entry('x', T_NOV, 'lib/deep')]);
  });

  it('moves the plain versions of the folder too', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.equal(h.fs.text(`${ROOT}/lib/util_${T1}.ts`), 'plain util');
    assert.equal(h.fs.isFile(plainAt('util', T1)), false);
  });

  it('lists the versions under the new folder with their bytes and labels, and none under the old', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.deepEqual(await texts(h, '/w/alpha/lib/deep/x.ts'), ['archived x', 'november x']);
    assert.deepEqual(await metaOf(h, '/w/alpha/lib/deep/x.ts'), [
      [T2, 'checkpoint', 'agent step', 'agent'],
      [T_NOV, 'save', null, null],
    ]);
    assert.deepEqual(await h.core.listVersions('/w/alpha/src/deep/x.ts'), []);
  });

  it('leaves the entries of a folder whose name only starts like the old one', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.ok((await namesIn(h, ARCHIVE))?.includes(entry('util', T2, 'lib')), 'setup: the folder should have been renamed');
    assert.equal(await h.archive.text(ARCHIVE, entry('z', T2, 'src-old')), 'another folder');
  });

  it('HK-06 keeps a clashing archived version under the old folder and names it', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('a', T2), data: 'moved' },
      { name: entry('a', T2, 'lib'), data: 'was there' },
      { name: entry('b', T2), data: 'free' },
    ]);
    h.fs.mkdirOutside(LIB);
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('a', T2, 'lib'), entry('b', T2, 'lib'), entry('a', T2)]);
    assert.equal(await h.archive.text(ARCHIVE, entry('a', T2)), 'moved');
    assert.equal(await h.archive.text(ARCHIVE, entry('a', T2, 'lib')), 'was there');
    assertNamed(h, ARCHIVE, entry('a', T2));
  });
});

describe('HistoryCore archives: a rename while another window holds the lock of one archive', () => {
  /** `main.ts` archived in December and November; another live window holds November's lock. */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: entry('main', T2), data: 'archived two' }]);
    h.archive.plant(NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.archive.plantLock(NOVEMBER);
    h.fs.writeOutside(RENAMED, 'renamed file');
    return h;
  }

  it("leaves the locked archive's entries under the old name", async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('renamed', T2)], 'setup: the unlocked archive should have been renamed');
    assert.deepEqual(await namesIn(h, NOVEMBER), [entry('main', T_NOV)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${NOVEMBER}/${entry('main', T_NOV)}`]);
  });

  it('renames the entries of the archives it could lock', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('renamed', T2)]);
  });

  it('warns once, naming the locked archive and the reason', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    const lines = h.log.warnings.filter((line) => line.includes(NOVEMBER));
    assert.equal(lines.length, 1, JSON.stringify(h.log.warnings));
    assert.match(lines[0] ?? '', /lock/i);
  });
});

describe('HistoryCore archives: a rename in a root whose archives may not be written', () => {
  /** As in the first group, in a root this window may not write archives in (an untrusted workspace's .history). */
  function seeded(): ArchiveHarness {
    const h = archived({ archive: { mayWriteArchives: (root) => root !== ROOT } });
    h.fs.writeOutside(plainAt('main', T1), 'plain one');
    h.fs.writeOutside(plainAt('main', T1) + META, CHECKPOINT);
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    return h;
  }

  it('refuses the whole rename: every plain file and every archive byte stays (guard)', async () => {
    const h = seeded();
    const before = h.fs.snapshot();
    const archiveBefore = h.fs.bytes(ARCHIVE);
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.bytes(ARCHIVE), archiveBefore);
  });

  it("says once, naming the file, that it doesn't change archives in an untrusted workspace", async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(warningsNaming(h, SRC, UNTRUSTED).length, 1, JSON.stringify(h.log.warnings));
  });

  it('refuses a rename into another project the same way', async () => {
    const h = seeded();
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.text(plainAt('main', T1)), 'plain one');
    assert.deepEqual(h.fs.filePaths(BETA_ROOT), []);
    assert.equal(warningsNaming(h, SRC, UNTRUSTED).length, 1, JSON.stringify(h.log.warnings));
  });

  it('still moves a file whose history is all plain (guard)', async () => {
    const h = seeded();
    h.fs.writeOutside(plainAt('notes', T1), 'plain notes');
    h.fs.writeOutside('/w/alpha/src/todo.ts', 'renamed notes');
    await h.core.moveHistory('/w/alpha/src/notes.ts', '/w/alpha/src/todo.ts');
    assert.equal(h.fs.text(plainAt('todo', T1)), 'plain notes');
  });
});

describe('HistoryCore archives: renaming a file into another project', () => {
  /**
   * Alpha: `main.ts` with a plain checkpoint (T1), an agent checkpoint (T2) in December's archive next to `util.ts`, and
   * T_NOV in November's. The file moved to beta.
   */
  function seeded(options: HarnessOptions = {}): ArchiveHarness {
    const h = archived(options);
    h.fs.writeOutside(plainAt('main', T1), 'plain one');
    h.fs.writeOutside(plainAt('main', T1) + META, CHECKPOINT);
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.archive.plant(NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  it("puts each archived version into the same month's archive of the destination root", async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T2), entry('main', T2) + META]);
    assert.deepEqual(await namesIn(h, BETA_NOVEMBER), [entry('main', T_NOV)]);
  });

  it('keeps the bytes, kind, note and source of every version at the destination', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await texts(h, BETA_SRC), ['archived two', 'plain one', 'november']);
    assert.deepEqual(await metaOf(h, BETA_SRC), [
      [T2, 'checkpoint', 'agent step', 'agent'],
      [T1, 'checkpoint', 'before refactor', null],
      [T_NOV, 'save', null, null],
    ]);
  });

  it('removes the moved entries from the source archives and deletes an archive left empty', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2)]);
    assert.equal(h.fs.isFile(NOVEMBER), false);
  });

  it('lists no version under the old path', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await h.core.listVersions(SRC), []);
  });

  it('moves the plain versions with their sidecars too', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T1}.ts`), 'plain one');
    assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T1}.ts${META}`), CHECKPOINT);
  });

  it("appends to the destination month's archive and keeps what it held", async () => {
    const h = seeded();
    h.archive.plant(BETA_ARCHIVE, [{ name: entry('other', T1), data: 'beta other' }]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T2), entry('main', T2) + META, entry('other', T1)]);
    assert.equal(await h.archive.text(BETA_ARCHIVE, entry('other', T1)), 'beta other');
  });

  it('puts the versions into the latest part of the destination month', async () => {
    const h = seeded();
    h.archive.plant(BETA_ARCHIVE, [{ name: entry('other', T1), data: 'beta other' }]);
    h.archive.plant(BETA_PART_2, [{ name: entry('other', T3), data: 'beta other 3' }]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_PART_2), [entry('main', T2), entry('main', T2) + META, entry('other', T3)]);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('other', T1)]);
  });

  it('HK-06 leaves a version and its sidecar at the source when the destination holds its name with other bytes', async () => {
    const h = seeded();
    h.archive.plant(BETA_ARCHIVE, [
      { name: entry('main', T2), data: 'was there' },
      { name: entry('main', T2) + META, data: CHECKPOINT },
    ]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_NOVEMBER), [entry('main', T_NOV)], 'setup: the version that does not clash should have moved');
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'archived two');
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2) + META), AGENT);
    assert.equal(await h.archive.text(BETA_ARCHIVE, entry('main', T2)), 'was there');
    assert.equal(await h.archive.text(BETA_ARCHIVE, entry('main', T2) + META), CHECKPOINT);
  });

  it('HK-06 names the version it left at the source', async () => {
    const h = seeded();
    h.archive.plant(BETA_ARCHIVE, [{ name: entry('main', T2), data: 'was there' }]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assertNamed(h, ARCHIVE, entry('main', T2));
  });

  it('HK-06 moves the versions that do not clash', async () => {
    const h = seeded();
    h.archive.plant(BETA_ARCHIVE, [{ name: entry('main', T2), data: 'was there' }]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_NOVEMBER), [entry('main', T_NOV)]);
    assert.equal(h.fs.isFile(NOVEMBER), false);
  });

  it('drops the source entry when the destination holds the same bytes and the same sidecar', async () => {
    const h = seeded();
    h.archive.plant(BETA_ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
    ]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2)]);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T2), entry('main', T2) + META]);
  });

  describe('an entry changed at the source after it was read', () => {
    /**
     * At the first change the move makes to December's source archive (its lock, before it removes what moved), another
     * program rewrites that archive with other bytes for `main` (T2).
     */
    function changedOnRemoval(h: ArchiveHarness): { readonly happened: () => boolean } {
      let changed = false;
      const near = (p: string | undefined): boolean => p !== undefined && p.startsWith(ARCHIVE);
      h.archive.files.before = (call: ArchiveCall): void => {
        if (!changed && ARCHIVE_WRITE_OPS.includes(call.op) && (near(call.path) || near(call.to))) {
          changed = true;
          h.archive.plant(ARCHIVE, [
            { name: entry('main', T2), data: 'changed at the source' },
            { name: entry('main', T2) + META, data: AGENT },
            { name: entry('util', T2), data: 'util' },
          ]);
        }
      };
      return { happened: () => changed };
    }

    it('keeps the changed entry at the source', async () => {
      const h = seeded();
      const change = changedOnRemoval(h);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.ok(change.happened(), 'setup: the move never wrote the source archive');
      assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'changed at the source');
    });

    it('keeps the sidecar entry of the changed entry with it', async () => {
      const h = seeded();
      const change = changedOnRemoval(h);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.ok(change.happened(), 'setup: the move never wrote the source archive');
      assert.equal(await h.archive.text(ARCHIVE, entry('main', T2) + META), AGENT);
    });

    it('names the changed entry it left', async () => {
      const h = seeded();
      const change = changedOnRemoval(h);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.ok(change.happened(), 'setup: the move never wrote the source archive');
      assertNamed(h, ARCHIVE, entry('main', T2));
    });
  });

  describe("another window holds the lock of the destination month's archive", () => {
    function locked(): ArchiveHarness {
      const h = seeded();
      h.archive.plant(BETA_ARCHIVE, [{ name: entry('other', T1), data: 'beta other' }]);
      h.archive.plantLock(BETA_ARCHIVE);
      return h;
    }

    it("leaves that month's entries at the source", async () => {
      const h = locked();
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.deepEqual(await namesIn(h, BETA_NOVEMBER), [entry('main', T_NOV)], 'setup: the month that is not locked should have moved');
      assert.deepEqual(await namesIn(h, ARCHIVE), [entry('main', T2), entry('main', T2) + META, entry('util', T2)]);
      assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('other', T1)]);
    });

    it('moves the months it could lock', async () => {
      const h = locked();
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.deepEqual(await namesIn(h, BETA_NOVEMBER), [entry('main', T_NOV)]);
      assert.equal(h.fs.isFile(NOVEMBER), false);
    });

    it('warns, naming an archive and the reason', async () => {
      const h = locked();
      await h.core.moveHistory(SRC, BETA_SRC);
      const lines = h.log.warnings.filter((line) => (line.includes(BETA_ARCHIVE) || line.includes(ARCHIVE)) && /lock/i.test(line));
      assert.notDeepEqual(lines, [], JSON.stringify(h.log.warnings));
    });
  });
});

describe('HistoryCore archives: renames across roots of other kinds', () => {
  it('moves the archived history of a folder into another project', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('x', T2, 'src/deep'), data: 'archived x' },
      { name: entry('x', T2, 'src/deep') + META, data: AGENT },
      { name: entry('y', T2, 'other'), data: 'other y' },
    ]);
    h.fs.mkdirOutside('/w/beta/imported');
    await h.core.moveHistory('/w/alpha/src', '/w/beta/imported');
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('x', T2, 'imported/deep'), entry('x', T2, 'imported/deep') + META]);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('y', T2, 'other')]);
  });

  it('moves the archived history of a file that left every project into _external', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
    ]);
    h.fs.writeOutside('/tmp/main.ts', 'moved out');
    await h.core.moveHistory(SRC, '/tmp/main.ts');
    assert.deepEqual(await namesIn(h, `${EXTERNAL}/history-2026-12.zip`), [`tmp/main_${T2}.ts`, `tmp/main_${T2}.ts${META}`]);
    assert.equal(h.fs.isFile(ARCHIVE), false);
    assert.deepEqual(await texts(h, '/tmp/main.ts'), ['archived two']);
  });

  it('moves the archived history of a file from _external into a project', async () => {
    const h = archived();
    const externalArchive = `${EXTERNAL}/history-2026-12.zip`;
    h.archive.plant(externalArchive, [
      { name: `tmp/notes/todo_${T2}.txt`, data: 'todo' },
      { name: `tmp/notes/todo_${T2}.txt${META}`, data: AGENT },
    ]);
    h.fs.writeOutside('/w/alpha/todo.txt', 'moved in');
    await h.core.moveHistory('/tmp/notes/todo.txt', '/w/alpha/todo.txt');
    assert.deepEqual(await namesIn(h, ARCHIVE), [`todo_${T2}.txt`, `todo_${T2}.txt${META}`]);
    assert.equal(h.fs.isFile(externalArchive), false);
    assert.deepEqual(await metaOf(h, '/w/alpha/todo.txt'), [[T2, 'checkpoint', 'agent step', 'agent']]);
  });
});

describe('HistoryCore archives: a rename into a folder mode project without a root yet (HK-15)', () => {
  const ALPHA_FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const BETA_FOLDER_ROOT = `${DATA}/beta-${BETA_HASH}`;

  /** Folder mode under /data: alpha's root holds only archived history; beta has no root. */
  function seeded(): ArchiveHarness {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${ALPHA_FOLDER_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(`${ALPHA_FOLDER_ROOT}/history-2026-12.zip`, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('util', T2), data: 'util' },
    ]);
    return h;
  }

  it("HK-15 writes beta's project.json when only archived history of a file moves into beta", async () => {
    const h = seeded();
    h.fs.writeOutside(BETA_SRC, 'moved in');
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, `${BETA_FOLDER_ROOT}/history-2026-12.zip`), [entry('main', T2)]);
    assert.deepEqual(JSON.parse(h.fs.text(`${BETA_FOLDER_ROOT}/project.json`) ?? 'null'), BETA);
  });

  it("HK-15 writes beta's project.json when only archived history of a folder moves into beta", async () => {
    const h = seeded();
    h.fs.mkdirOutside('/w/beta/imported');
    await h.core.moveHistory('/w/alpha/src', '/w/beta/imported');
    assert.deepEqual(await namesIn(h, `${BETA_FOLDER_ROOT}/history-2026-12.zip`), [entry('main', T2, 'imported'), entry('util', T2, 'imported')]);
    assert.deepEqual(JSON.parse(h.fs.text(`${BETA_FOLDER_ROOT}/project.json`) ?? 'null'), BETA);
  });

  it("HK-15 lists beta's new root as an orphan once beta moved on disk", async () => {
    const h = seeded();
    h.fs.writeOutside(BETA_SRC, 'moved in');
    await h.core.moveHistory(SRC, BETA_SRC);
    h.projects = [ALPHA, { name: 'beta', root: '/w/moved/beta' }];
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: BETA_FOLDER_ROOT, project: BETA }]);
  });
});

describe('HistoryCore archives: a rename into a root that takes no archives', () => {
  /** Alpha's main.ts: an agent checkpoint (T2) in December's archive next to util.ts, T_NOV in November's; moved to beta. */
  function seeded(options: HarnessOptions): ArchiveHarness {
    const h = archived(options);
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.archive.plant(NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  const OFF: HarnessOptions = { settings: { storageArchive: 'off' } };
  const UNTRUSTED_BETA: HarnessOptions = { archive: { mayWriteArchives: (root) => root !== BETA_ROOT } };

  for (const [when, options] of [
    ['storage.archive is off', OFF],
    ['the destination project root is untrusted', UNTRUSTED_BETA],
  ] as const) {
    it(`extracts the moved versions as plain pairs when ${when}`, async () => {
      const h = seeded(options);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T2}.ts`), 'archived two');
      assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T2}.ts${META}`), AGENT);
      assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T_NOV}.ts`), 'november');
    });

    it(`writes no archive in the destination root when ${when}`, async () => {
      const h = seeded(options);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.ok(h.fs.isFile(`${BETA_ROOT}/src/main_${T_NOV}.ts`), 'setup: the versions should have been extracted');
      assert.equal(h.fs.isFile(BETA_ARCHIVE), false);
      assert.equal(h.fs.isFile(BETA_NOVEMBER), false);
    });

    it(`removes the extracted versions from the source archives when ${when}`, async () => {
      const h = seeded(options);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2)]);
      assert.equal(h.fs.isFile(NOVEMBER), false);
    });

    it(`lists the extracted versions with their labels under the new path when ${when}`, async () => {
      const h = seeded(options);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.deepEqual(await metaOf(h, BETA_SRC), [
        [T2, 'checkpoint', 'agent step', 'agent'],
        [T_NOV, 'save', null, null],
      ]);
      assert.deepEqual(await h.core.listVersions(SRC), []);
    });
  }

  describe('the plain name at the destination is taken by other bytes', () => {
    function clashing(): ArchiveHarness {
      const h = seeded(OFF);
      h.fs.writeOutside(`${BETA_ROOT}/src/main_${T2}.ts`, 'was there');
      return h;
    }

    /** The rename, and a check that it ran: November's version was extracted. */
    async function rename(h: ArchiveHarness): Promise<void> {
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T_NOV}.ts`), 'november', 'setup: the version that does not clash should have been extracted');
    }

    it('keeps the plain file at the destination and writes no sidecar for it', async () => {
      const h = clashing();
      await rename(h);
      assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T2}.ts`), 'was there');
      assert.equal(h.fs.isFile(`${BETA_ROOT}/src/main_${T2}.ts${META}`), false);
    });

    it('leaves the version and its sidecar entry in the source archive', async () => {
      const h = clashing();
      await rename(h);
      assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'archived two');
      assert.equal(await h.archive.text(ARCHIVE, entry('main', T2) + META), AGENT);
    });

    it('names the version it left', async () => {
      const h = clashing();
      await h.core.moveHistory(SRC, BETA_SRC);
      assertNamed(h, ARCHIVE, entry('main', T2));
    });

    it('extracts the versions that do not clash', async () => {
      const h = clashing();
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T_NOV}.ts`), 'november');
      assert.equal(h.fs.isFile(NOVEMBER), false);
    });
  });

  it('HK-37: reads a plain file at the destination name only up to the archived size and one byte more, and keeps it and the entry when it grew after the stat', async () => {
    const h = seeded(OFF);
    const target = `${BETA_ROOT}/src/main_${T_NOV}.ts`;
    h.fs.writeOutside(target, 'november');
    const growth = growBeforeRead(h.fs, (filePath) => filePath === target);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(growth.grownPath(), target, 'setup: the file at the destination name was never read');
    assertReadStopsAt(h.fs, target, 'november'.length + 1);
    assert.equal(h.fs.text(target), GROWN);
    assert.equal(await h.archive.text(NOVEMBER, entry('main', T_NOV)), 'november');
  });
});

describe('HistoryCore archives: renames that move plain history next to archives', () => {
  it('moves a file whose history is all plain while the archive holds other files', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: entry('util', T2), data: 'util' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', T1)), 'plain one');
    assert.equal(h.fs.isFile(plainAt('main', T1)), false);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2)]);
  });

  it('moves a file whose name only starts like an archived file of the folder', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: `src/main_${T2}.tsx`, data: 'another file, main.tsx' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', T1)), 'plain one');
    assert.deepEqual(await namesIn(h, ARCHIVE), [`src/main_${T2}.tsx`]);
  });

  it('moves a folder whose name only starts like a folder with archived entries', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('util', T1), 'plain util');
    h.archive.plant(ARCHIVE, [{ name: entry('util', T2, 'src-old'), data: 'another folder' }]);
    h.fs.mkdirOutside('/w/alpha/lib');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.text(`${ROOT}/lib/util_${T1}.ts`), 'plain util');
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2, 'src-old')]);
  });

  it('moves the plain history of the old name when only the new name has archived versions', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: entry('renamed', T2), data: 'archived renamed' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', T1)), 'plain one');
    assert.deepEqual(await texts(h, RENAMED), ['archived renamed', 'plain one']);
  });
});

// Review fixes (rv-moves).

/**
 * Plants an archive of `items` whose entry holding `brokenData` fails its CRC when read: one byte of its stored data is
 * changed, its records are not, so the directory still lists it.
 */
function plantWithBrokenEntry(h: ArchiveHarness, archivePath: string, items: readonly ZipItem[], brokenData: string): void {
  const bytes = Buffer.from(zipBytes(items));
  const at = bytes.indexOf(Buffer.from(brokenData, 'utf8'));
  assert.ok(at >= 0, 'setup: the broken entry data is in the archive');
  bytes[at] = (bytes[at] ?? 0) ^ 0x20;
  h.fs.writeOutside(archivePath, new Uint8Array(bytes));
}

/** Whether `call` writes the archive `archivePath`, its lock or a temp file of it. */
function writesNear(call: ArchiveCall, archivePath: string): boolean {
  return ARCHIVE_WRITE_OPS.includes(call.op) && (call.path.startsWith(archivePath) || (call.to?.startsWith(archivePath) ?? false));
}

describe('HistoryCore archives: a source entry that cannot be read in a rename into another project (M2)', () => {
  /** December's archive: `main` T2 fails its CRC, `main` T3 and `util` T2 are fine. The file moved to beta. */
  function seeded(): ArchiveHarness {
    const h = archived();
    plantWithBrokenEntry(
      h,
      ARCHIVE,
      [
        { name: entry('main', T2), data: 'broken two' },
        { name: entry('main', T3), data: 'archived three' },
        { name: entry('util', T2), data: 'util' },
      ],
      'broken two',
    );
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  it('M2 moves the versions that can be read', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T3)]);
    assert.equal(await h.archive.text(BETA_ARCHIVE, entry('main', T3)), 'archived three');
  });

  it('M2 leaves the version that cannot be read in the source archive', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('main', T2), entry('util', T2)]);
  });

  it('M2 names the version that cannot be read', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assertNamed(h, ARCHIVE, entry('main', T2));
  });

  it('creates no destination root when nothing could be read, so nothing landed', async () => {
    const h = archived();
    plantWithBrokenEntry(
      h,
      ARCHIVE,
      [
        { name: entry('main', T2), data: 'broken two' },
        { name: entry('util', T2), data: 'util' },
      ],
      'broken two',
    );
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.isFolder(BETA_ROOT), false);
  });
});

describe('HistoryCore archives: a rename into a new folder mode root whose source removal fails (M4)', () => {
  const ALPHA_FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const ALPHA_FOLDER_ARCHIVE = `${ALPHA_FOLDER_ROOT}/history-2026-12.zip`;
  const BETA_FOLDER_ROOT = `${DATA}/beta-${BETA_HASH}`;
  const BETA_FOLDER_ARCHIVE = `${BETA_FOLDER_ROOT}/history-2026-12.zip`;

  /** Folder mode under /data: alpha's root holds only archived history; beta has no root. `main.ts` moved to beta. */
  function seeded(): ArchiveHarness {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${ALPHA_FOLDER_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(ALPHA_FOLDER_ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.fs.writeOutside(BETA_SRC, 'moved in');
    return h;
  }

  /** Another window takes the source archive's lock, for longer than the wait, as soon as the move writes beta's archive. */
  function sourceLockedOnLanding(h: ArchiveHarness): { readonly happened: () => boolean } {
    let locked = false;
    h.archive.files.before = (call: ArchiveCall): void => {
      if (!locked && writesNear(call, BETA_FOLDER_ARCHIVE)) {
        locked = true;
        h.archive.plantLock(ALPHA_FOLDER_ARCHIVE);
      }
    };
    return { happened: () => locked };
  }

  /** Another program rewrites the source archive with other bytes for `main` T2 at the move's first write to it. */
  function sourceChangedOnRemoval(h: ArchiveHarness): { readonly happened: () => boolean } {
    let changed = false;
    h.archive.files.before = (call: ArchiveCall): void => {
      if (!changed && writesNear(call, ALPHA_FOLDER_ARCHIVE)) {
        changed = true;
        h.archive.plant(ALPHA_FOLDER_ARCHIVE, [
          { name: entry('main', T2), data: 'changed at the source' },
          { name: entry('util', T2), data: 'util' },
        ]);
      }
    };
    return { happened: () => changed };
  }

  for (const [why, race] of [
    ['the source lock times out', sourceLockedOnLanding],
    ['the source changed', sourceChangedOnRemoval],
  ] as const) {
    it(`M4 writes beta's project.json when the version landed but ${why}`, async () => {
      const h = seeded();
      const raced = race(h);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.ok(raced.happened(), 'setup: the race never ran');
      assert.deepEqual(await namesIn(h, BETA_FOLDER_ARCHIVE), [entry('main', T2)], 'setup: the version should have landed in beta');
      assert.deepEqual(JSON.parse(h.fs.text(`${BETA_FOLDER_ROOT}/project.json`) ?? 'null'), BETA);
    });

    it(`M4 reports the change when the version landed but ${why}`, async () => {
      const h = seeded();
      const raced = race(h);
      await h.core.moveHistory(SRC, BETA_SRC);
      assert.ok(raced.happened(), 'setup: the race never ran');
      assert.deepEqual(await namesIn(h, BETA_FOLDER_ARCHIVE), [entry('main', T2)], 'setup: the version should have landed in beta');
      assert.deepEqual(plain(h.changes), [{ sourcePaths: [SRC, BETA_SRC] }]);
    });
  }
});

describe('HistoryCore archives: a rename syncs the destination folder before it changes the source (M6)', () => {
  it('M6 syncs the destination root after it created an archive there and before it removes from the source', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    await h.core.moveHistory(SRC, BETA_SRC);
    const calls = h.archive.files.calls;
    const created = calls.findIndex((call) => ARCHIVE_WRITE_OPS.includes(call.op) && (call.path === BETA_ARCHIVE || call.to === BETA_ARCHIVE));
    const sourceWritten = calls.findIndex((call, at) => at > created && writesNear(call, ARCHIVE));
    assert.ok(created >= 0 && sourceWritten > created, 'setup: the move should have created beta\'s archive, then written the source archive');
    assert.ok(
      calls.slice(created, sourceWritten).some((call) => call.op === 'syncFolder' && call.path === BETA_ROOT),
      `no syncFolder of ${BETA_ROOT} between creating ${BETA_ARCHIVE} and writing ${ARCHIVE}`,
    );
  });
});

describe('HistoryCore archives: a rename into a storage root that the move creates (HK-31)', () => {
  /** The folder that holds beta's storage root: where the root's own name lives. */
  const BETA_PARENT = '/w/beta';

  /** Alpha: an agent checkpoint of `main` (T2) in December's archive next to `util`. The file moved to beta; beta has no storage root yet. */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  /** The recorded syncs of folder `folder` through the archive port, by their place in the call record. */
  function syncsOf(h: ArchiveHarness, folder: string): number[] {
    return h.archive.files.calls.flatMap((call, at) => (call.op === 'syncFolder' && call.path === folder ? [at] : []));
  }

  it('HK-31 syncs the folder above the new root before the source archive is written', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    const calls = h.archive.files.calls;
    const created = calls.findIndex((call) => ARCHIVE_WRITE_OPS.includes(call.op) && (call.path === BETA_ARCHIVE || call.to === BETA_ARCHIVE));
    const sourceWritten = calls.findIndex((call, at) => at > created && writesNear(call, ARCHIVE));
    assert.ok(created >= 0 && sourceWritten > created, "setup: the move should have created beta's archive, then written the source archive");
    const rootSynced = syncsOf(h, BETA_ROOT).find((at) => at > created);
    assert.ok(rootSynced !== undefined && rootSynced < sourceWritten, "setup: the root's own sync should come before the source is written");
    // The move makes the root and syncs the folder above it before its first landing, so a retry after a failed sync
    // still finds the root new: only "before the source is written" matters here.
    const parentSynced = syncsOf(h, BETA_PARENT)[0];
    assert.ok(parentSynced !== undefined && parentSynced < sourceWritten, `no syncFolder of ${BETA_PARENT} before writing ${ARCHIVE}`);
  });

  it('HK-31 does not sync the folder above a storage root that existed before the move', async () => {
    const h = seeded();
    h.fs.mkdirOutside(BETA_ROOT);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T2)], 'setup: the version should have landed in beta');
    assert.deepEqual(syncsOf(h, BETA_PARENT), []);
  });

  it('HK-31 keeps the versions in the source archive and names them when the sync of the folder above the new root fails', async () => {
    const h = seeded();
    h.archive.files.failNext('syncFolder', BETA_PARENT, portError('EIO', 'syncFolder', BETA_PARENT));
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.notDeepEqual(syncsOf(h, BETA_PARENT), [], 'setup: the move never synced the folder above the root');
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('main', T2), entry('util', T2)].sort());
    assert.notDeepEqual(warningsNaming(h, ARCHIVE, 'its versions stay here'), []);
  });

  it('HK-31 removes the new empty root when the sync of the folder above it fails, and syncs that folder again on a second attempt', async () => {
    const h = seeded();
    h.archive.files.failNext('syncFolder', BETA_PARENT, portError('EIO', 'syncFolder', BETA_PARENT));
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      { betaRoot: h.fs.isFolder(BETA_ROOT), source: await namesIn(h, ARCHIVE) },
      { betaRoot: false, source: [entry('main', T2), entry('util', T2)].sort() },
    );
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T2)], 'setup: the second attempt should have landed the version');
    const sourceWritten = h.archive.files.calls.findIndex((call) => writesNear(call, ARCHIVE));
    const [, second] = syncsOf(h, BETA_PARENT);
    assert.ok(sourceWritten >= 0, 'setup: the second attempt should have written the source archive');
    assert.ok(second !== undefined && second < sourceWritten, `the second attempt did not sync ${BETA_PARENT} before it wrote ${ARCHIVE}`);
  });

  it('HK-31 keeps a new root that holds something when the sync of the folder above it fails', async () => {
    const h = seeded();
    const other = `${BETA_ROOT}/other.txt`;
    h.archive.files.failNext('syncFolder', BETA_PARENT, portError('EIO', 'syncFolder', BETA_PARENT));
    // Another program puts a file into the root while the sync is under way.
    h.archive.files.before = (call: ArchiveCall): void => {
      if (call.op === 'syncFolder' && call.path === BETA_PARENT) {
        h.fs.writeOutside(other, 'not ours');
      }
    };
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual({ other: h.fs.text(other), betaRoot: h.fs.isFolder(BETA_ROOT) }, { other: 'not ours', betaRoot: true });
  });

  it('HK-31 syncs the folder above a root that the plain moves create before it removes a plain or an archived source', async () => {
    const h = seeded();
    const plainSource = plainAt('main', T1);
    h.fs.writeOutside(plainSource, 'plain one');
    h.fs.writeOutside(plainSource + META, CHECKPOINT);
    const archiveBefore = h.fs.bytes(ARCHIVE);
    // What the sources look like at the moment the folder above the new root is synced for the first time.
    let atSync: { plainStillThere: boolean; archiveWhole: boolean } | undefined;
    h.archive.files.before = (call: ArchiveCall): void => {
      if (atSync === undefined && call.op === 'syncFolder' && call.path === BETA_PARENT) {
        const archiveNow = h.fs.bytes(ARCHIVE);
        atSync = {
          plainStillThere: h.fs.isFile(plainSource) && h.fs.isFile(plainSource + META),
          archiveWhole: archiveBefore !== undefined && archiveNow !== undefined && Buffer.from(archiveBefore).equals(Buffer.from(archiveNow)),
        };
      }
    };
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T1}.ts`), 'plain one', 'setup: the plain version should have moved to beta');
    assert.deepEqual(await namesIn(h, BETA_ARCHIVE), [entry('main', T2)], 'setup: the archived version should have landed in beta');
    assert.deepEqual(atSync, { plainStillThere: true, archiveWhole: true });
  });
});

describe('HistoryCore archives: a storage move into a root that does not exist yet (HK-31)', () => {
  const NEXT = '/data2';
  /** A storage folder under a folder that doesn't exist either: the root, and the folder it sits in, are both new. */
  const DEEP = `${NEXT}/deep`;
  const SOURCE_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const NEXT_ROOT = `${NEXT}/alpha-${ALPHA_HASH}`;
  const SOURCE_NOVEMBER = `${SOURCE_ROOT}/history-2026-11.zip`;
  const SOURCE_DECEMBER = `${SOURCE_ROOT}/history-2026-12.zip`;
  const NEXT_NOVEMBER = `${NEXT_ROOT}/history-2026-11.zip`;
  const NEXT_DECEMBER = `${NEXT_ROOT}/history-2026-12.zip`;

  /** A window in folder mode under /data: alpha's root holds its project.json and, unless `empty`, November's archive. /data2 has no root of alpha's. */
  function folderWindow(empty = false): ArchiveHarness {
    const h = archived({
      settings: { storageMode: 'folder', storageFolder: DATA },
      moveJournal: { read: (): unknown => undefined, write: (): Promise<void> => Promise.resolve() },
    });
    h.fs.writeOutside(`${SOURCE_ROOT}/project.json`, identity(ALPHA));
    if (!empty) {
      h.archive.plant(SOURCE_NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    }
    return h;
  }

  /** Switches the window's storage folder to `folder` (/data2 unless given) with Move. */
  function moveToNext(h: ArchiveHarness, folder = NEXT): Promise<unknown> {
    const target: StorageTarget = { mode: 'folder', folder };
    h.settings = { ...h.settings, storageFolder: folder };
    return h.core.applyStorageSettings(true, target);
  }

  /** The places in the archive port's call record where the folder `folder` was synced. */
  function syncsOf(h: ArchiveHarness, folder: string): number[] {
    return h.archive.files.calls.flatMap((call, at) => (call.op === 'syncFolder' && call.path === folder ? [at] : []));
  }

  it('HK-31 syncs the folder above the new root before the published source archive is deleted', async () => {
    const h = folderWindow();
    await moveToNext(h);
    assert.ok(h.fs.isFile(NEXT_NOVEMBER) && !h.fs.isFile(SOURCE_NOVEMBER), 'setup: the archive should have moved to /data2');
    const deleted = h.archive.files.calls.findIndex((call) => call.op === 'unlink' && call.path === SOURCE_NOVEMBER);
    const [synced] = syncsOf(h, NEXT);
    assert.ok(deleted >= 0, 'setup: the source archive should have been deleted');
    assert.ok(synced !== undefined && synced < deleted, `no syncFolder of ${NEXT} before the source archive was deleted`);
  });

  it('HK-31 syncs every new folder above the root, deepest first, before the published source archive is deleted', async () => {
    const h = folderWindow();
    await moveToNext(h, DEEP);
    assert.ok(h.fs.isFile(`${DEEP}/alpha-${ALPHA_HASH}/history-2026-11.zip`) && !h.fs.isFile(SOURCE_NOVEMBER), 'setup: the archive should have moved under /data2/deep');
    const deleted = h.archive.files.calls.findIndex((call) => call.op === 'unlink' && call.path === SOURCE_NOVEMBER);
    const [deepSynced] = syncsOf(h, DEEP);
    const [nextSynced] = syncsOf(h, NEXT);
    assert.ok(deleted >= 0, 'setup: the source archive should have been deleted');
    assert.ok(deepSynced !== undefined && nextSynced !== undefined, `${DEEP} and ${NEXT} must both be synced`);
    assert.ok(deepSynced < nextSynced && nextSynced < deleted, `expected ${DEEP}, then ${NEXT}, then the deletion; got ${deepSynced}, ${nextSynced}, ${deleted}`);
  });

  it('HK-31 removes the folders it made when the sync above them fails, and syncs again before the source archive goes on a second attempt', async () => {
    const h = folderWindow();
    h.archive.files.failNext('syncFolder', NEXT, portError('EIO', 'syncFolder', NEXT));
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(
      { sourceKept: h.fs.isFile(SOURCE_NOVEMBER), newRoot: h.fs.isFolder(NEXT_ROOT), newFolder: h.fs.isFolder(NEXT) },
      { sourceKept: true, newRoot: false, newFolder: false },
    );
    await moveToNext(h);
    assert.ok(h.fs.isFile(NEXT_NOVEMBER) && !h.fs.isFile(SOURCE_NOVEMBER), 'setup: the second attempt should have moved the archive');
    const deleted = h.archive.files.calls.findIndex((call) => call.op === 'unlink' && call.path === SOURCE_NOVEMBER);
    const [, second] = syncsOf(h, NEXT);
    assert.ok(deleted >= 0, 'setup: the source archive should have been deleted');
    assert.ok(second !== undefined && second < deleted, `the second attempt did not sync ${NEXT} before the source archive was deleted`);
  });

  it('HK-31 does not sync the folder above a destination root that existed before the move', async () => {
    const h = folderWindow();
    h.fs.writeOutside(`${NEXT_ROOT}/project.json`, identity(ALPHA));
    await moveToNext(h);
    assert.ok(h.fs.isFile(NEXT_NOVEMBER) && !h.fs.isFile(SOURCE_NOVEMBER), 'setup: the archive should have moved to /data2');
    assert.deepEqual(syncsOf(h, NEXT), []);
  });

  it('HK-31 names the archive that stays when a merge into the destination archive cannot sync the destination root', async () => {
    const h = folderWindow(true);
    h.archive.plant(SOURCE_DECEMBER, [{ name: entry('main', T2), data: 'source two' }]);
    h.fs.writeOutside(`${NEXT_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(NEXT_DECEMBER, [{ name: entry('other', T1), data: 'dest other' }]);
    h.archive.files.failNext('syncFolder', NEXT_ROOT, portError('EIO', 'syncFolder', NEXT_ROOT));
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, SOURCE_DECEMBER), [entry('main', T2)], 'the source archive must keep its version');
    assert.notDeepEqual(warningsNaming(h, SOURCE_DECEMBER, 'its versions stay here'), []);
  });
});

describe('HistoryCore archives: a rename into a destination month with two parts (L1)', () => {
  /**
   * Alpha: an agent checkpoint of `main` (T2) in December's archive next to `util`. Beta: December part 1 as `part1` gives
   * it, and part 2 with another file. The file moved to beta.
   */
  function seeded(part1: readonly ZipItem[]): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.archive.plant(BETA_ARCHIVE, part1);
    h.archive.plant(BETA_PART_2, [{ name: entry('other', T3), data: 'beta other 3' }]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  it('L1 treats a different version with the same name in part 1 as a clash, and appends nothing to part 2', async () => {
    const h = seeded([{ name: entry('main', T2), data: 'was there' }]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_PART_2), [entry('other', T3)]);
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2)), 'archived two');
    assert.equal(await h.archive.text(ARCHIVE, entry('main', T2) + META), AGENT);
    assertNamed(h, ARCHIVE, entry('main', T2));
  });

  it('L1 counts the same bytes and sidecar in part 1 as landed: removed at the source, not added to part 2', async () => {
    const h = seeded([
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
    ]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_PART_2), [entry('other', T3)]);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2)]);
  });

  it('L1 makes no duplicate in part 2 when a rename that landed in part 1 is retried after part 2 appeared', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.archive.plant(BETA_ARCHIVE, [{ name: entry('other', T1), data: 'beta other' }]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    // The first try lands in part 1, then can't remove from the source, like a window that closed between the two.
    h.archive.files.failNext('createExclusive', `${ARCHIVE}.hk-lock`, portError('EIO', 'open', `${ARCHIVE}.hk-lock`));
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(await h.archive.text(BETA_ARCHIVE, entry('main', T2)), 'archived two', 'setup: the first try should have landed in part 1');
    assert.ok((await namesIn(h, ARCHIVE))?.includes(entry('main', T2)), 'setup: the first try should have left the source entry');
    h.archive.plant(BETA_PART_2, [{ name: entry('other', T3), data: 'beta other 3' }]);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await namesIn(h, BETA_PART_2), [entry('other', T3)]);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('util', T2)]);
  });
});

describe('HistoryCore archives: batches of a rename into another project', function () {
  // 33 MiB go through deflate, crc and inflate, and the 32 MiB hold limit can't be set smaller from a test. Node 22 in
  // Docker: 1.6-1.9 s alone, 2.3 s and once past 2 s in a full unit run (HK-37); about 5x the slowest.
  this.timeout(12_000);

  it('never puts more than the byte limit into one lock hold of the destination, not even by one entry', async () => {
    const h = archived();
    const big = (fill: number): Uint8Array => new Uint8Array(11 * 1024 * 1024).fill(fill);
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T1), data: big(0x61) },
      { name: entry('main', T2), data: big(0x62) },
      { name: entry('main', T3), data: big(0x63) },
    ]);
    h.archive.plant(BETA_ARCHIVE, [{ name: entry('other', T1), data: 'beta other' }]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      await namesIn(h, BETA_ARCHIVE),
      [entry('main', T1), entry('main', T2), entry('main', T3), entry('other', T1)],
      'setup: every version should have moved',
    );
    // 3 x 11 MiB is past the 32 MiB a hold takes: two holds, of two versions and of one.
    assert.equal(h.archive.files.calls.filter((call) => call.op === 'createExclusive' && call.path === `${BETA_ARCHIVE}.hk-lock`).length, 2);
  });
});

// Second review of the moves (rv-moves).

describe('HistoryCore archives: a rename into a root that cannot be resolved (N1)', () => {
  const MOVED_TO = '/w/beta/lib/main.ts';

  /** Alpha's archive holds main (T2, with a label) and util; beta's `.history` is a link that leads nowhere. */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.fs.writeOutside(MOVED_TO, 'moved to beta');
    h.fs.unresolvable(BETA_ROOT);
    return h;
  }

  it('N1 renames nothing in the source archive', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, MOVED_TO).catch(() => undefined);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('main', T2), entry('main', T2) + META, entry('util', T2)]);
  });

  it('N1 names the versions it left', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, MOVED_TO).catch(() => undefined);
    assertNamed(h, ARCHIVE, entry('main', T2));
  });

  it('N1 reports no change for versions that did not move', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, MOVED_TO).catch(() => undefined);
    assert.deepEqual(plain(h.changes), []);
  });
});

describe('HistoryCore archives: a new name held by a version in another part of the month (N3)', () => {
  it('N3 leaves the version under its old name, named, when the other part holds a different version at the new name', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: entry('main', T2), data: 'archived two' }]);
    h.archive.plant(PART_2, [{ name: entry('renamed', T2), data: 'part two renamed' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await namesIn(h, ARCHIVE), [entry('main', T2)]);
    assert.deepEqual(await namesIn(h, PART_2), [entry('renamed', T2)]);
    assertNamed(h, ARCHIVE, entry('main', T2));
  });
});

describe('HistoryCore archives: a file error while archived versions are extracted into plain files (N5)', () => {
  const ALPHA_FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const BETA_FOLDER_ROOT = `${DATA}/beta-${BETA_HASH}`;

  /** Folder mode, archives off: alpha holds a plain version (T1) and an archived one (T2) of main; beta has no root. The write of the extracted T2 fails. */
  function seeded(): ArchiveHarness {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA, storageArchive: 'off' } });
    h.fs.writeOutside(`${ALPHA_FOLDER_ROOT}/project.json`, identity(ALPHA));
    h.fs.writeOutside(`${ALPHA_FOLDER_ROOT}/src/main_${T1}.ts`, 'plain one');
    h.archive.plant(`${ALPHA_FOLDER_ROOT}/history-2026-12.zip`, [{ name: entry('main', T2), data: 'archived two' }]);
    h.fs.writeOutside(BETA_SRC, 'moved in');
    h.fs.failNext('writeFile', (call) => call.path.startsWith(`${BETA_FOLDER_ROOT}/src/`) && call.path.includes(`main_${T2}`));
    return h;
  }

  it("N5 writes beta's project.json for the plain versions that moved", async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC).catch(() => undefined);
    assert.equal(h.fs.text(`${BETA_FOLDER_ROOT}/src/main_${T1}.ts`), 'plain one', 'setup: the plain version should have moved');
    assert.deepEqual(JSON.parse(h.fs.text(`${BETA_FOLDER_ROOT}/project.json`) ?? 'null'), BETA);
  });

  it('N5 reports the change for the plain versions that moved', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, BETA_SRC).catch(() => undefined);
    assert.equal(h.fs.text(`${BETA_FOLDER_ROOT}/src/main_${T1}.ts`), 'plain one', 'setup: the plain version should have moved');
    assert.deepEqual(plain(h.changes), [{ sourcePaths: [SRC, BETA_SRC] }]);
  });
});

describe('HistoryCore archives: a destination failure after the label of an extracted version was placed, then a retry (HK-28)', () => {
  const TARGET = `${BETA_ROOT}/src/main_${T2}.ts`;
  const LABEL_PATH = TARGET + META;
  const FOREIGN = sidecarText({ kind: 'checkpoint', note: 'someone else', source: 'agent' });

  /** Archives off: alpha's December holds an agent checkpoint of main.ts (T2) next to util.ts, November holds T_NOV; main.ts moved to beta. */
  function seeded(): ArchiveHarness {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.archive.plant(ARCHIVE, [
      { name: entry('main', T2), data: 'archived two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
    ]);
    h.archive.plant(NOVEMBER, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  /** What the injected failure saw. */
  interface InjectedFailure {
    fired: boolean;
    labelPlaced: boolean;
  }

  /**
   * Makes the first step that writes or publishes the version at TARGET (its staged write, an exclusive create of it, a
   * rename or a link onto it) fail once with EIO, as a destination disk error does, and records whether the version's label
   * was in place at that moment.
   */
  function failVersionOnce(h: ArchiveHarness): InjectedFailure {
    const failure: InjectedFailure = { fired: false, labelPlaced: false };
    const isStaged = isStagedCopyOf(TARGET);
    const writesVersion = (call: FsCall): boolean =>
      ((call.op === 'writeFile' || call.op === 'createNew') && (call.path === TARGET || isStaged(call))) ||
      ((call.op === 'rename' || call.op === 'linkNew') && call.to === TARGET);
    h.fs.onNext(['writeFile', 'createNew', 'rename', 'linkNew'], writesVersion, () => {
      failure.fired = true;
      failure.labelPlaced = h.fs.text(LABEL_PATH) === AGENT;
      throw Object.assign(new Error(`EIO: injected destination failure at ${TARGET}`), { code: 'EIO' });
    });
    return failure;
  }

  /** The first attempt of the move, which meets the failure once the label is in place. */
  async function failedAttempt(h: ArchiveHarness): Promise<void> {
    const failure = failVersionOnce(h);
    await h.core.moveHistory(SRC, BETA_SRC).catch(() => undefined);
    assert.ok(failure.fired && failure.labelPlaced, `setup: the version's placement should have failed after its label was placed: ${JSON.stringify(failure)}`);
  }

  it('HK-28: takes back the label it placed when placing the version fails, and parks no copy of it', async () => {
    const h = seeded();
    await failedAttempt(h);
    assert.deepEqual(
      h.fs.filePaths(BETA_ROOT).filter((filePath) => h.fs.text(filePath) === AGENT),
      [],
    );
  });

  it('HK-28: a retry after the failure places the exact version and label at the destination', async () => {
    const h = seeded();
    await failedAttempt(h);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual({ version: h.fs.text(TARGET), label: h.fs.text(LABEL_PATH) }, { version: 'archived two', label: AGENT });
  });

  it('HK-28: a retry after the failure lists the moved versions under the new path with their kind, note and source', async () => {
    const h = seeded();
    await failedAttempt(h);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await metaOf(h, BETA_SRC), [
      [T2, 'checkpoint', 'agent step', 'agent'],
      [T_NOV, 'save', null, null],
    ]);
  });

  it('HK-28: a retry after the failure takes the moved versions out of the source archives', async () => {
    const h = seeded();
    await failedAttempt(h);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual({ december: await namesIn(h, ARCHIVE), november: h.fs.isFile(NOVEMBER) }, { december: [entry('util', T2)], november: false });
  });

  it('HK-28: a retry finishes a placement whose own label could not be taken back after the failure', async () => {
    const h = seeded();
    // The take-back of the label fails too, so the label the first attempt wrote stays at the destination.
    h.fs.onNext(['rename', 'deleteFile'], (call: FsCall) => call.path === LABEL_PATH, () => {
      throw Object.assign(new Error(`EIO: injected failure at ${LABEL_PATH}`), { code: 'EIO' });
    });
    await failedAttempt(h);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      { version: h.fs.text(TARGET), label: h.fs.text(LABEL_PATH), december: await namesIn(h, ARCHIVE) },
      { version: 'archived two', label: AGENT, december: [entry('util', T2)] },
    );
  });

  it('HK-28: a retry keeps a different label that arrived at the destination after the failure, and the version stays in the source archive', async () => {
    const h = seeded();
    await failedAttempt(h);
    h.fs.writeOutside(LABEL_PATH, FOREIGN);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      { label: h.fs.text(LABEL_PATH), version: h.fs.isFile(TARGET), december: await namesIn(h, ARCHIVE) },
      { label: FOREIGN, version: false, december: [entry('main', T2), entry('main', T2) + META, entry('util', T2)] },
    );
  });
});
