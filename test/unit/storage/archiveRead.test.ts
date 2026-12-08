// Reading monthly archives through HistoryCore: listFiles over archived and plain versions, folder names compared by the
// rules of the volume, damaged archives (repaired where the store may write them, left alone where it may not), the
// watcher's view of lock, temp and damaged files (`changeFor`), and what an archive event means (`archiveChangeFor`),
// also the first event of an archive that was shown but never answered (HK-41).
import * as assert from 'node:assert/strict';
import type { HistoryChange } from '../../../src/contracts';
import type { FileHistory } from '../../../src/model';
import { tornZipBytes } from '../archive/lockTestKit';
import { FakeFileSystem } from './fakeFileSystem';
import {
  ALPHA,
  ALPHA_HASH,
  BETA,
  DATA,
  FALLBACK,
  NOW,
  NOW_STAMP,
  harness,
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
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const META = '.meta.json';

const T_NOV = '20261115100000';
const T1 = '20261201100000';
const T2 = '20261202100000';
const T3 = '20261203100000';
const T4 = '20261204100000';

/** A token as the archive layer makes them: 16 hex characters. */
const TOKEN = '0123456789abcdef';

/** A harness with archives on. */
function archived(archive: ArchiveOptions = {}, options: HarnessOptions = {}): ArchiveHarness {
  return harness({ ...options, archive });
}

/** The listed file of `sourcePath`, or a failed assertion. */
function fileOf(files: readonly FileHistory[], sourcePath: string): FileHistory {
  const found = files.find((file) => file.sourcePath === sourcePath);
  assert.ok(found !== undefined, `${sourcePath} is not in ${JSON.stringify(files.map((file) => file.sourcePath))}`);
  return found;
}

/**
 * Asserts that `change` makes a listener refresh each of `sourcePaths`: it names them, or it has no `sourcePaths` at all
 * (anything may have changed, so the whole view refreshes).
 */
function assertCovers(change: HistoryChange | undefined, sourcePaths: readonly string[]): void {
  assert.ok(change !== undefined, `no change reported, expected one covering ${JSON.stringify(sourcePaths)}`);
  const named = change.sourcePaths;
  if (named === undefined) {
    return;
  }
  const missing = sourcePaths.filter((sourcePath) => !named.includes(sourcePath));
  assert.deepEqual(missing, [], `the change names ${JSON.stringify(named)}`);
}

/** The warnings that start with `prefix`. */
function warningsStartingWith(h: ArchiveHarness, prefix: string): string[] {
  return h.log.warnings.filter((line) => line.startsWith(prefix));
}

const DAMAGED_LINE = `Didn't list the versions in ${ARCHIVE}: it is damaged and couldn't be rebuilt.`;
const UNTRUSTED_LINE = `Didn't list the versions in ${ARCHIVE}: it is damaged, and History Keeper doesn't repair files in a workspace you haven't trusted.`;

describe('HistoryCore archives: listFiles', () => {
  /**
   * `main.ts` with versions in November, in December's part 1 and part 2, and two plain ones; `README.md` at the project
   * root and `src/deep/er/x.test.ts` only in archives. Only `main.ts` exists on disk.
   */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.fs.writeOutside(SRC, 'now');
    h.archive.plant(NOVEMBER, [{ name: `src/main_${T_NOV}.ts`, data: 'nov' }]);
    h.archive.plant(ARCHIVE, [
      { name: `src/main_${T1}.ts`, data: 'one' },
      { name: `README_${T2}.md`, data: 'readme' },
    ]);
    h.archive.plant(PART_2, [
      { name: `src/main_${T3}.ts`, data: 'three' },
      { name: `src/deep/er/x.test_${T3}.ts`, data: 'x' },
    ]);
    h.fs.writeOutside(`${DIR}/main_${T2}.ts`, 'two');
    h.fs.writeOutside(`${DIR}/main_${T4}.ts`, 'four');
    return h;
  }

  it('groups archived versions of every month and part with plain ones under the source file, newest first', async () => {
    const h = seeded();
    const main = fileOf(await h.core.listFiles(ALPHA), SRC);
    assert.deepEqual(pathsOf(main.versions), [
      `${DIR}/main_${T4}.ts`,
      `${PART_2}/src/main_${T3}.ts`,
      `${DIR}/main_${T2}.ts`,
      `${ARCHIVE}/src/main_${T1}.ts`,
      `${NOVEMBER}/src/main_${T_NOV}.ts`,
    ]);
  });

  it('lists a file at the project root that has only archived versions', async () => {
    const h = seeded();
    const readme = fileOf(await h.core.listFiles(ALPHA), '/w/alpha/README.md');
    assert.deepEqual(pathsOf(readme.versions), [`${ARCHIVE}/README_${T2}.md`]);
  });

  it('lists a file in nested folders that has only archived versions', async () => {
    const h = seeded();
    const nested = fileOf(await h.core.listFiles(ALPHA), '/w/alpha/src/deep/er/x.test.ts');
    assert.deepEqual(pathsOf(nested.versions), [`${PART_2}/src/deep/er/x.test_${T3}.ts`]);
  });

  it('lists each source file once', async () => {
    const h = seeded();
    const sources = (await h.core.listFiles(ALPHA)).map((file) => file.sourcePath);
    assert.deepEqual([...sources].sort(), ['/w/alpha/README.md', SRC, '/w/alpha/src/deep/er/x.test.ts'].sort());
  });

  it('marks a file with archived versions as deleted when its source is gone, and not when it exists', async () => {
    const h = seeded();
    const files = await h.core.listFiles(ALPHA);
    assert.equal(fileOf(files, SRC).deleted, false);
    assert.equal(fileOf(files, '/w/alpha/README.md').deleted, true);
  });

  it('sets the project of a file that has only archived versions', async () => {
    const h = seeded();
    assert.equal(fileOf(await h.core.listFiles(ALPHA), '/w/alpha/README.md').project.root, ALPHA.root);
  });

  it('gives an archived version the kind of its sidecar entry and lists no row for the sidecar entry', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: `src/main_${T1}.ts`, data: 'c' },
      { name: `src/main_${T1}.ts${META}`, data: sidecarText({ kind: 'checkpoint', note: 'n' }) },
    ]);
    const files = await h.core.listFiles(ALPHA);
    assert.deepEqual(
      files.map((file) => file.sourcePath),
      [SRC],
    );
    assert.equal(files[0]?.versions[0]?.kind, 'checkpoint');
  });

  it('skips an archive entry whose name is not a version name', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: 'src/notes.txt', data: 'not a version' },
      { name: `src/main_${T1}.ts`, data: 'one' },
    ]);
    assert.deepEqual(
      (await h.core.listFiles(ALPHA)).map((file) => file.sourcePath),
      [SRC],
    );
  });

  it("lists only the given project's archives", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `src/main_${T1}.ts`, data: 'alpha' }]);
    h.archive.plant('/w/beta/.history/history-2026-12.zip', [{ name: `lib/util_${T1}.ts`, data: 'beta' }]);
    assert.deepEqual(
      (await h.core.listFiles(BETA)).map((file) => file.sourcePath),
      ['/w/beta/lib/util.ts'],
    );
  });

  it('lists archived versions in the root of folder mode', async () => {
    const h = archived({}, { settings: { storageMode: 'folder', storageFolder: DATA } });
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    h.archive.plant(`${root}/history-2026-12.zip`, [{ name: `src/main_${T1}.ts`, data: 'one' }]);
    const main = fileOf(await h.core.listFiles(ALPHA), SRC);
    assert.deepEqual(pathsOf(main.versions), [`${root}/history-2026-12.zip/src/main_${T1}.ts`]);
  });

  it('lists the archived versions of a file outside every project from the archive in _external', async () => {
    const h = archived();
    const archive = `${FALLBACK}/_external/history-2026-12.zip`;
    h.archive.plant(archive, [{ name: `tmp/notes/todo_${T1}.txt`, data: 'todo' }]);
    assert.deepEqual(pathsOf(await h.core.listVersions('/tmp/notes/todo.txt')), [`${archive}/tmp/notes/todo_${T1}.txt`]);
  });
});

describe('HistoryCore archives: folder names by the rules of the volume', () => {
  const FOLDS_CASE: ArchiveOptions = { volumeOf: async () => ({ foldsCase: true, foldsUnicode: false }) };
  const FOLDS_UNICODE: ArchiveOptions = { volumeOf: async () => ({ foldsCase: false, foldsUnicode: true }) };
  const FOLDS_BOTH: ArchiveOptions = { volumeOf: async () => ({ foldsCase: true, foldsUnicode: true }) };
  const FOLDS_NOTHING: ArchiveOptions = { volumeOf: async () => ({ foldsCase: false, foldsUnicode: false }) };
  const A = '/w/alpha/src/a.ts';
  /** `café` in its composed (NFC) and decomposed (NFD) spellings, normalized here so an editor that rewrites one can't merge them. */
  const CAFE_NFC = 'café'.normalize('NFC');
  const CAFE_NFD = 'café'.normalize('NFD');

  it('lists entries under Src/ for src/a.ts on a volume that folds case', async () => {
    const h = archived(FOLDS_CASE);
    h.archive.plant(ARCHIVE, [{ name: `Src/a_${T1}.ts`, data: 'upper' }]);
    assert.deepEqual(pathsOf(await h.core.listVersions(A)), [`${ARCHIVE}/Src/a_${T1}.ts`]);
  });

  it('groups entries under Src/ with the plain versions of src/a.ts on a volume that folds case', async () => {
    const h = archived(FOLDS_CASE);
    h.archive.plant(ARCHIVE, [{ name: `Src/a_${T1}.ts`, data: 'upper' }]);
    h.fs.writeOutside(`${DIR}/a_${T2}.ts`, 'plain');
    const files = await h.core.listFiles(ALPHA);
    assert.equal(files.length, 1, JSON.stringify(files.map((file) => file.sourcePath)));
    assert.deepEqual(pathsOf(files[0]?.versions ?? []), [`${DIR}/a_${T2}.ts`, `${ARCHIVE}/Src/a_${T1}.ts`]);
  });

  it('names the row after the spelling of the newest version on a volume that folds case', async () => {
    const h = archived(FOLDS_CASE);
    h.archive.plant(ARCHIVE, [{ name: `Src/a_${T2}.ts`, data: 'upper, newer' }]);
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'plain, older');
    const files = await h.core.listFiles(ALPHA);
    assert.deepEqual(
      files.map((file) => file.sourcePath),
      ['/w/alpha/Src/a.ts'],
    );
  });

  it('lists only the entries under src/ for src/a.ts on a volume that keeps case apart', async () => {
    const h = archived(FOLDS_NOTHING);
    h.archive.plant(ARCHIVE, [
      { name: `Src/a_${T1}.ts`, data: 'upper' },
      { name: `src/a_${T2}.ts`, data: 'lower' },
    ]);
    assert.deepEqual(pathsOf(await h.core.listVersions(A)), [`${ARCHIVE}/src/a_${T2}.ts`]);
  });

  it('lists Src/a.ts and src/a.ts as two files on a volume that keeps case apart', async () => {
    const h = archived(FOLDS_NOTHING);
    h.archive.plant(ARCHIVE, [{ name: `Src/a_${T1}.ts`, data: 'upper' }]);
    h.fs.writeOutside(`${DIR}/a_${T2}.ts`, 'plain');
    const sources = (await h.core.listFiles(ALPHA)).map((file) => file.sourcePath);
    assert.deepEqual([...sources].sort(), ['/w/alpha/Src/a.ts', A].sort());
  });

  it('lists an entry under a decomposed folder name for the composed source path on a volume that folds Unicode', async () => {
    const h = archived(FOLDS_UNICODE);
    h.archive.plant(ARCHIVE, [{ name: `${CAFE_NFD}/a_${T1}.ts`, data: 'nfd' }]);
    assert.deepEqual(pathsOf(await h.core.listVersions(`/w/alpha/${CAFE_NFC}/a.ts`)), [`${ARCHIVE}/${CAFE_NFD}/a_${T1}.ts`]);
  });

  it('lists an entry under a composed folder name for the decomposed source path on a volume that folds Unicode', async () => {
    const h = archived(FOLDS_UNICODE);
    h.archive.plant(ARCHIVE, [{ name: `${CAFE_NFC}/a_${T1}.ts`, data: 'nfc' }]);
    assert.deepEqual(pathsOf(await h.core.listVersions(`/w/alpha/${CAFE_NFD}/a.ts`)), [`${ARCHIVE}/${CAFE_NFC}/a_${T1}.ts`]);
  });

  it('lists only the entry under the same spelling of a folder on a volume that keeps Unicode forms apart', async () => {
    const h = archived(FOLDS_NOTHING);
    h.archive.plant(ARCHIVE, [
      { name: `${CAFE_NFD}/a_${T1}.ts`, data: 'nfd' },
      { name: `${CAFE_NFC}/a_${T2}.ts`, data: 'nfc' },
    ]);
    assert.deepEqual(pathsOf(await h.core.listVersions(`/w/alpha/${CAFE_NFC}/a.ts`)), [`${ARCHIVE}/${CAFE_NFC}/a_${T2}.ts`]);
  });

  it('compares file names exactly even where the volume folds case', async () => {
    const h = archived(FOLDS_BOTH);
    h.archive.plant(ARCHIVE, [
      { name: `src/A_${T1}.ts`, data: 'upper name' },
      { name: `src/a_${T2}.ts`, data: 'lower name' },
    ]);
    assert.deepEqual(pathsOf(await h.core.listVersions(A)), [`${ARCHIVE}/src/a_${T2}.ts`]);
  });

  it('compares file names exactly even where the volume folds Unicode', async () => {
    const h = archived(FOLDS_BOTH);
    h.archive.plant(ARCHIVE, [
      { name: `src/${CAFE_NFD}_${T1}.md`, data: 'nfd name' },
      { name: `src/${CAFE_NFC}_${T2}.md`, data: 'nfc name' },
    ]);
    assert.deepEqual(pathsOf(await h.core.listVersions(`/w/alpha/src/${CAFE_NFC}.md`)), [`${ARCHIVE}/src/${CAFE_NFC}_${T2}.md`]);
  });

  /** Version of src/a.ts in the `src/` folder, older than the archived one in `Src/`. */
  function upperArchiveLowerPlain(h: ArchiveHarness): void {
    h.archive.plant(ARCHIVE, [{ name: `Src/a_${T2}.ts`, data: 'upper, newer' }]);
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'plain, older');
  }

  it('accepts Delete Version for a plain version that listFiles gave the spelling of its row, on a volume that folds case', async () => {
    const h = archived(FOLDS_CASE);
    upperArchiveLowerPlain(h);
    const [file] = await h.core.listFiles(ALPHA);
    const plainVersion = file?.versions.find((version) => version.versionPath === `${DIR}/a_${T1}.ts`);
    assert.ok(plainVersion !== undefined);
    assert.equal(plainVersion.sourcePath, '/w/alpha/Src/a.ts');
    await h.core.deleteVersions([plainVersion]);
    assert.equal(h.fs.isFile(`${DIR}/a_${T1}.ts`), false);
    assert.deepEqual(warningsStartingWith(h, 'Skipped '), []);
  });

  it('skips a plain version whose source path differs in case on a volume that keeps case apart', async () => {
    const h = archived(FOLDS_NOTHING);
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'plain');
    const [listed] = await h.core.listVersions(A);
    assert.ok(listed !== undefined);
    await h.core.deleteVersions([{ ...listed, sourcePath: '/w/alpha/Src/a.ts' }]);
    assert.equal(h.fs.isFile(`${DIR}/a_${T1}.ts`), true);
    assert.deepEqual(warningsStartingWith(h, 'Skipped '), ['Skipped 1 version(s) that are not versions of their file in a storage folder.']);
  });

  describe('when the volume is probed, not told', () => {
    const PROBE: ArchiveOptions = { volumeOf: 'probe' };

    it('groups Src/ entries with plain src/ versions on a disk that ignores case', async () => {
      const h = archived(PROBE, { fs: new FakeFileSystem({ caseInsensitive: true }) });
      upperArchiveLowerPlain(h);
      const files = await h.core.listFiles(ALPHA);
      assert.equal(files.length, 1, JSON.stringify(files.map((file) => file.sourcePath)));
      assert.deepEqual(pathsOf(files[0]?.versions ?? []), [`${ARCHIVE}/Src/a_${T2}.ts`, `${DIR}/a_${T1}.ts`]);
    });

    it('lists Src/ and src/ as two files on a disk that keeps case apart', async () => {
      const h = archived(PROBE, { fs: new FakeFileSystem() });
      upperArchiveLowerPlain(h);
      const sources = (await h.core.listFiles(ALPHA)).map((file) => file.sourcePath);
      assert.deepEqual([...sources].sort(), ['/w/alpha/Src/a.ts', A].sort());
    });
  });
});

describe('HistoryCore archives: a source folder named like an archive', () => {
  const FOLDER = `${ROOT}/history-2026-12.zip`;
  const IN_FOLDER = `${FOLDER}/a_${T1}.ts`;
  const SOURCE = '/w/alpha/history-2026-12.zip/a.ts';

  it('gives the plain version in it the source file in that folder from versionAt', async () => {
    const h = archived();
    h.fs.writeOutside(IN_FOLDER, 'plain');
    const found = await h.core.versionAt(IN_FOLDER);
    assert.equal(found?.versionPath, IN_FOLDER);
    assert.equal(found?.sourcePath, SOURCE);
  });

  it('deletes the plain version in it on Delete Version', async () => {
    const h = archived();
    h.fs.writeOutside(IN_FOLDER, 'plain');
    h.fs.writeOutside(IN_FOLDER + META, sidecarText({ kind: 'checkpoint', note: 'n' }));
    const found = await h.core.versionAt(IN_FOLDER);
    assert.ok(found !== undefined);
    await h.core.deleteVersions([found]);
    assert.equal(h.fs.isFile(IN_FOLDER), false);
    assert.equal(h.fs.isFile(IN_FOLDER + META), false);
    assert.deepEqual(warningsStartingWith(h, 'Skipped '), []);
  });

  it('deletes nothing for a version that claims the source file the archive reading gives, while the disk has a folder there', async () => {
    const h = archived();
    h.fs.writeOutside(IN_FOLDER, 'plain, in the folder');
    await h.core.deleteVersions([{ sourcePath: '/w/alpha/a.ts', versionPath: IN_FOLDER, timestamp: T1, time: NOW, kind: 'save' }]);
    assert.equal(h.fs.text(IN_FOLDER), 'plain, in the folder');
    assert.deepEqual(warningsStartingWith(h, 'Skipped '), ['Skipped 1 version(s) that are not versions of their file in a storage folder.']);
  });

  it('deletes nothing for a version that claims the source file the folder reading gives, while the disk has an archive there', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `a_${T1}.ts`, data: 'archived, at the top' }]);
    const before = h.fs.bytes(ARCHIVE);
    await h.core.deleteVersions([{ sourcePath: SOURCE, versionPath: `${ARCHIVE}/a_${T1}.ts`, timestamp: T1, time: NOW, kind: 'save' }]);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
    assert.deepEqual(warningsStartingWith(h, 'Skipped '), ['Skipped 1 version(s) that are not versions of their file in a storage folder.']);
  });

  it('deletes the archived version that claims the archive reading while the disk has an archive there', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: `a_${T1}.ts`, data: 'archived, at the top' },
      { name: `b_${T1}.ts`, data: 'other' },
    ]);
    await h.core.deleteVersions([{ sourcePath: '/w/alpha/a.ts', versionPath: `${ARCHIVE}/a_${T1}.ts`, timestamp: T1, time: NOW, kind: 'save' }]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [`b_${T1}.ts`]);
    assert.deepEqual(warningsStartingWith(h, 'Skipped '), []);
  });

  it('names the source file in that folder for a change of a version or its sidecar there', () => {
    const h = archived();
    assert.deepEqual(h.core.changeFor(IN_FOLDER), { sourcePaths: [SOURCE] });
    assert.deepEqual(h.core.changeFor(IN_FOLDER + META), { sourcePaths: [SOURCE] });
  });
});

describe('HistoryCore archives: a damaged archive', () => {
  const ONE = `src/main_${T1}.ts`;
  const TWO = `src/main_${T2}.ts`;

  /** December's archive with two entries of `main.ts`, cut in its directory as a torn append leaves it. */
  function torn(h: ArchiveHarness): void {
    h.fs.writeOutside(
      ARCHIVE,
      tornZipBytes([
        { name: ONE, data: 'one' },
        { name: TWO, data: 'two' },
      ]),
    );
  }

  it('repairs a torn archive in a root it may write and lists its versions', async () => {
    const h = archived();
    torn(h);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${TWO}`, `${ARCHIVE}/${ONE}`]);
  });

  it('leaves a torn archive whole after listing it in a root it may write', async () => {
    const h = archived();
    torn(h);
    await h.core.listVersions(SRC);
    assert.deepEqual(await h.archive.names(ARCHIVE), [ONE, TWO]);
  });

  it("lists no version of an archive that can't be rebuilt and still lists the plain ones", async () => {
    const h = archived();
    h.fs.writeOutside(ARCHIVE, 'this is not a zip archive at all');
    h.fs.writeOutside(`${DIR}/main_${T3}.ts`, 'plain');
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${DIR}/main_${T3}.ts`]);
  });

  it("logs once that an archive that can't be rebuilt wasn't listed", async () => {
    const h = archived();
    h.fs.writeOutside(ARCHIVE, 'this is not a zip archive at all');
    h.fs.writeOutside(`${DIR}/main_${T3}.ts`, 'plain');
    await h.core.listVersions(SRC);
    await h.core.listVersions(SRC);
    await h.core.listFiles(ALPHA);
    assert.deepEqual(warningsStartingWith(h, "Didn't list the versions in "), [DAMAGED_LINE]);
  });

  it('writes nothing near a torn archive in a root it may not write', async () => {
    const h = archived({ mayWriteArchives: () => false });
    torn(h);
    const before = h.fs.bytes(ARCHIVE);
    h.archive.files.clearCalls();
    await h.core.listVersions(SRC);
    await h.core.listFiles(ALPHA);
    assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
    assert.deepEqual(h.fs.filePaths(ROOT), [ARCHIVE]);
  });

  it('lists nothing from a torn archive in a root it may not write and logs once that it is not repaired there', async () => {
    const h = archived({ mayWriteArchives: () => false });
    torn(h);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    await h.core.listVersions(SRC);
    await h.core.listFiles(ALPHA);
    assert.deepEqual(warningsStartingWith(h, "Didn't list the versions in "), [UNTRUSTED_LINE]);
  });

  it('still lists the other archives of the root next to a damaged one', async () => {
    const h = archived();
    h.fs.writeOutside(NOVEMBER, 'this is not a zip archive at all');
    h.archive.plant(ARCHIVE, [{ name: ONE, data: 'one' }]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${ONE}`]);
  });

  it('still lists the other archives of the root in listFiles next to a damaged one', async () => {
    const h = archived({ mayWriteArchives: () => false });
    h.fs.writeOutside(NOVEMBER, 'this is not a zip archive at all');
    h.archive.plant(ARCHIVE, [{ name: ONE, data: 'one' }]);
    const main = fileOf(await h.core.listFiles(ALPHA), SRC);
    assert.deepEqual(pathsOf(main.versions), [`${ARCHIVE}/${ONE}`]);
  });
});

describe('HistoryCore archives: an archive that fails to read', () => {
  const ONE = `src/main_${T1}.ts`;

  it('lists none of its versions, and the plain ones still', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ONE, data: 'one' }]);
    h.fs.writeOutside(`${DIR}/main_${T3}.ts`, 'plain');
    h.archive.files.failNext('openRead', ARCHIVE);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${DIR}/main_${T3}.ts`]);
  });

  it('logs once per archive that it could not be read, with the reason', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ONE, data: 'one' }]);
    h.archive.files.failNext('openRead', ARCHIVE);
    h.archive.files.failNext('openRead', ARCHIVE);
    await h.core.listVersions(SRC);
    await h.core.listVersions(SRC);
    const lines = warningsStartingWith(h, "Couldn't read ");
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(lines[0]?.startsWith(`Couldn't read ${ARCHIVE}: `), lines[0]);
  });
});

describe('HistoryCore archives: changeFor', () => {
  for (const [label, name] of [
    ['a lock', 'history-2026-12.zip.hk-lock'],
    ['a staged lock', `history-2026-12.zip.hk-lock.${TOKEN}.hk-stale`],
    ['a damaged copy', `history-2026-12.zip.${TOKEN}.hk-damaged`],
    ['a temp file', `history-2026-12.zip.${TOKEN}.hk-tmp`],
    ['the archive itself', 'history-2026-12.zip'],
    ['part 2 of a month', 'history-2026-12.2.zip'],
    ['the lock of part 2', 'history-2026-12.2.zip.hk-lock'],
  ] as const) {
    it(`ignores ${label} in a project root (${name})`, () => {
      const h = archived();
      assert.equal(h.core.changeFor(`${ROOT}/${name}`), undefined);
    });
  }

  it('ignores the lock of an archive in _external', () => {
    const h = archived();
    assert.equal(h.core.changeFor(`${FALLBACK}/_external/history-2026-12.zip.hk-lock`), undefined);
  });

  it('ignores an archive in the root of folder mode', () => {
    const h = archived({}, { settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.equal(h.core.changeFor(`${DATA}/alpha-${ALPHA_HASH}/history-2026-12.zip`), undefined);
  });

  it('still names the source file of a plain version', () => {
    const h = archived();
    assert.deepEqual(h.core.changeFor(`${DIR}/main_${T1}.ts`), { sourcePaths: [SRC] });
  });

  it('still names the source file of a plain sidecar', () => {
    const h = archived();
    assert.deepEqual(h.core.changeFor(`${DIR}/main_${T1}.ts${META}`), { sourcePaths: [SRC] });
  });

  it('still reports any change for a storage root and for a folder in it', () => {
    const h = archived();
    assert.deepEqual(h.core.changeFor(ROOT), {});
    assert.deepEqual(h.core.changeFor(DIR), {});
  });

  it('still reports any change for a file in a root whose name is no archive name', () => {
    const h = archived();
    assert.deepEqual(h.core.changeFor(`${ROOT}/history-2026-13.zip`), {});
  });

  it('still ignores a plain temp file', () => {
    const h = archived();
    assert.equal(h.core.changeFor(`${DIR}/main_${T1}.ts.k3j9.hk-tmp`), undefined);
  });
});

describe('HistoryCore archives: archiveChangeFor', () => {
  const MAIN = `src/main_${T1}.ts`;
  const B = `src/b_${T2}.ts`;
  const B_SOURCE = '/w/alpha/src/b.ts';

  /**
   * December's archive with a version of `main.ts`, read by the store and answered once as a watcher event: only a
   * change event sets the baseline that later events are compared with.
   */
  async function listedArchive(items = [{ name: MAIN, data: 'main' }]): Promise<ArchiveHarness> {
    const h = archived();
    h.archive.plant(ARCHIVE, items);
    await h.core.listFiles(ALPHA);
    await h.core.archiveChangeFor(ARCHIVE);
    return h;
  }

  /** Another window appends a version of `src/b.ts` to December's archive. */
  async function otherWindowAppendsB(h: ArchiveHarness, name = B): Promise<void> {
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.append([{ name, data: utf8('b from the other window'), mtimeMs: NOW }], 'fail'));
  }

  it("names the source file of a version another window appended to an archive the store had read", async () => {
    const h = await listedArchive();
    await otherWindowAppendsB(h);
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [B_SOURCE] });
  });

  it('names the same change once', async () => {
    const h = await listedArchive();
    await otherWindowAppendsB(h);
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [B_SOURCE] });
    assert.equal(await h.core.archiveChangeFor(ARCHIVE), undefined);
  });

  it("gives nothing for the store's own save seen again", async () => {
    const h = await listedArchive();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('own save') }));
    assert.equal(await h.core.archiveChangeFor(ARCHIVE), undefined);
  });

  it("names only what another window added after the store's own save", async () => {
    const h = await listedArchive();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('own save') }));
    await otherWindowAppendsB(h, `src/b_${NOW_STAMP}.ts`);
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [B_SOURCE] });
  });

  it("still names what another window appended before the store's own save into the same archive", async () => {
    const h = await listedArchive();
    await otherWindowAppendsB(h);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('own save') }));
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [B_SOURCE] });
  });

  it("still names what another window appended before the store's own delete in the same archive", async () => {
    const h = await listedArchive();
    await otherWindowAppendsB(h);
    const [mainVersion] = await h.core.listVersions(SRC);
    assert.ok(mainVersion !== undefined);
    await h.core.deleteVersions([mainVersion]);
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [B_SOURCE] });
  });

  it('names the source file of an entry another window removed', async () => {
    const h = await listedArchive([
      { name: MAIN, data: 'main' },
      { name: B, data: 'b' },
    ]);
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.rewrite({ drop: [B] }));
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [B_SOURCE] });
  });

  it('names the source file of a sidecar entry another window changed', async () => {
    const h = await listedArchive([
      { name: MAIN, data: 'main' },
      { name: MAIN + META, data: sidecarText({ kind: 'checkpoint', note: 'old note' }) },
    ]);
    await h.archive
      .otherWindow()
      .update(ARCHIVE, (w) => w.append([{ name: MAIN + META, data: utf8(sidecarText({ kind: 'checkpoint', note: 'new note' })), mtimeMs: NOW }], 'replace'));
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: [SRC] });
  });

  it('names every source file a deleted archive held', async () => {
    const h = await listedArchive([
      { name: MAIN, data: 'main' },
      { name: MAIN + META, data: sidecarText({ kind: 'checkpoint' }) },
      { name: B, data: 'b' },
    ]);
    h.fs.deleteOutside(ARCHIVE);
    const change = await h.core.archiveChangeFor(ARCHIVE);
    assert.deepEqual([...(change?.sourcePaths ?? [])].sort(), [B_SOURCE, SRC].sort());
  });

  // An archive the store never answered an event for has no baseline: its first event may name each source file or
  // refresh the whole root (a change without `sourcePaths`), either way the view shows what the archive holds.
  it('names the version another window put into an archive the store only listed, never answered as an event', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: B, data: 'b, from the other window' }]);
    await h.core.listVersions(SRC);
    assertCovers(await h.core.archiveChangeFor(ARCHIVE), [B_SOURCE]);
  });

  it('names every entry of an archive it has not answered before, its own save included', async () => {
    const h = archived();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('own save') }));
    assertCovers(await h.core.archiveChangeFor(ARCHIVE), [SRC]);
    assert.equal(await h.core.archiveChangeFor(ARCHIVE), undefined);
  });

  it('gives nothing when the archive did not change', async () => {
    const h = await listedArchive();
    assert.equal(await h.core.archiveChangeFor(ARCHIVE), undefined);
  });

  it('names the outside source file of a version another window appended to the archive in _external', async () => {
    const h = archived();
    const archive = `${FALLBACK}/_external/history-2026-12.zip`;
    h.archive.plant(archive, [{ name: `tmp/notes/todo_${T1}.txt`, data: 'todo' }]);
    await h.core.listVersions('/tmp/notes/todo.txt');
    await h.core.archiveChangeFor(archive);
    await h.archive.otherWindow().update(archive, (w) => w.append([{ name: `tmp/notes/other_${T2}.txt`, data: utf8('other'), mtimeMs: NOW }], 'fail'));
    assert.deepEqual(await h.core.archiveChangeFor(archive), { sourcePaths: ['/tmp/notes/other.txt'] });
  });

  it('gives nothing for an archive in a folder below the root', async () => {
    const h = archived();
    const nested = `${DIR}/history-2026-12.zip`;
    h.archive.plant(nested, [{ name: B, data: 'b' }]);
    await h.core.listFiles(ALPHA);
    h.archive.files.clearCalls();
    assert.equal(await h.core.archiveChangeFor(nested), undefined);
    assert.deepEqual(h.archive.files.calls, []);
  });

  it('gives nothing for an archive outside every storage root', async () => {
    const h = archived();
    const outside = '/elsewhere/history-2026-12.zip';
    h.archive.plant(outside, [{ name: B, data: 'b' }]);
    h.archive.files.clearCalls();
    assert.equal(await h.core.archiveChangeFor(outside), undefined);
    assert.deepEqual(h.archive.files.calls, []);
  });

  it('gives nothing for a plain version path', async () => {
    const h = await listedArchive();
    assert.equal(await h.core.archiveChangeFor(`${DIR}/main_${T1}.ts`), undefined);
  });
});

describe('HistoryCore archives: the first event of an archive that is shown but has no baseline (HK-41)', () => {
  const MAIN = `src/main_${T1}.ts`;
  const B = `src/b_${T2}.ts`;
  const B_SOURCE = '/w/alpha/src/b.ts';

  /** December's archive with a version of `main.ts` and one of `b.ts`, planted as another window left it. */
  function plantMainAndB(h: ArchiveHarness): void {
    h.archive.plant(ARCHIVE, [
      { name: MAIN, data: 'main' },
      { name: B, data: 'b' },
    ]);
  }

  /**
   * December's archive listed as the history tree lists it, with a row for `b.ts`, and no watcher event answered yet: no
   * `archiveChangeFor` call primes a baseline here, unlike the tests above.
   */
  async function shownArchive(): Promise<ArchiveHarness> {
    const h = archived();
    plantMainAndB(h);
    const files = await h.core.listFiles(ALPHA);
    assert.ok(
      files.some((file) => file.sourcePath === B_SOURCE),
      'the tree shows b.ts',
    );
    return h;
  }

  /** Another window removes the only version of `b.ts`. */
  async function otherWindowRemovesB(h: ArchiveHarness): Promise<void> {
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.rewrite({ drop: [B] }));
  }

  it('HK-41: covers the file whose last entry another window removed, on the first event after the tree listed the archive', async () => {
    const h = await shownArchive();
    await otherWindowRemovesB(h);
    assertCovers(await h.core.archiveChangeFor(ARCHIVE), [B_SOURCE]);
  });

  it('HK-41: covers every file of a month whose archive was deleted, on the first event after the tree listed it', async () => {
    const h = await shownArchive();
    h.fs.deleteOutside(ARCHIVE);
    assertCovers(await h.core.archiveChangeFor(ARCHIVE), [SRC, B_SOURCE]);
  });

  it('HK-41: covers the file whose last entry another window removed, on the first event after its own versions were listed', async () => {
    const h = archived();
    plantMainAndB(h);
    assert.deepEqual(pathsOf(await h.core.listVersions(B_SOURCE)), [`${ARCHIVE}/${B}`]);
    await otherWindowRemovesB(h);
    assertCovers(await h.core.archiveChangeFor(ARCHIVE), [B_SOURCE]);
  });

  it("HK-41: covers a removal by another window that came after the store's own save into the archive, on the first event", async () => {
    const h = await shownArchive();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('own save') }));
    await otherWindowRemovesB(h);
    assertCovers(await h.core.archiveChangeFor(ARCHIVE), [B_SOURCE]);
  });

  it('HK-41: compares the event after the first with what the first one saw', async () => {
    const h = await shownArchive();
    await otherWindowRemovesB(h);
    await h.core.archiveChangeFor(ARCHIVE);
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.append([{ name: `src/c_${T3}.ts`, data: utf8('c'), mtimeMs: NOW }], 'fail'));
    assert.deepEqual(await h.core.archiveChangeFor(ARCHIVE), { sourcePaths: ['/w/alpha/src/c.ts'] });
  });
});
