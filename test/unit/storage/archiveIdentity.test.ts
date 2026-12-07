// Identity of archived versions: a version's path through its month's archive, how `splitStoragePath` reads such a path,
// `versionAt` and `listVersions` for archived versions, and a plain and an archived version of one name side by side.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { splitStoragePath } from '../../../src/core/storage/layout';
import type { Version } from '../../../src/model';
import { ALPHA, ALPHA_HASH, BETA, DATA, FALLBACK, harness, localTime, pathsOf, plain, sidecarText, type ArchiveHarness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const META = '.meta.json';
const TS = '20261204110000';
const TIME = localTime(2026, 12, 4, 11, 0, 0);
const ENTRY = `src/main_${TS}.ts`;
const ARCHIVED = `${ARCHIVE}/${ENTRY}`;
const PLAIN = `${DIR}/main_${TS}.ts`;

const PROJECT_TARGET = { mode: 'project' as const, folder: FALLBACK };

/** A harness with archives on. */
function archived(): ArchiveHarness {
  return harness({ archive: true });
}

/** A plain version and an archived version of `main.ts` with the same name: `plainText` on disk, `archivedText` in the archive. */
function sideBySide(h: ArchiveHarness, plainText: string, archivedText: string): void {
  h.fs.writeOutside(PLAIN, plainText);
  h.archive.plant(ARCHIVE, [{ name: ENTRY, data: archivedText }]);
}

/** The listed version at `versionPath`, or a failed assertion. */
function listed(versions: readonly Version[], versionPath: string): Version {
  const found = versions.find((version) => version.versionPath === versionPath);
  assert.ok(found !== undefined, `${versionPath} is not in ${JSON.stringify(pathsOf(versions))}`);
  return found;
}

describe('HistoryCore archives: a plain and an archived version of one name', () => {
  it('lists them as two versions when their bytes differ', async () => {
    const h = archived();
    sideBySide(h, 'plain bytes', 'archived bytes');
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('reads the bytes of each of the two', async () => {
    const h = archived();
    sideBySide(h, 'plain bytes', 'archived bytes');
    const versions = await h.core.listVersions(SRC);
    assert.equal(new TextDecoder().decode(await h.core.readVersion(listed(versions, PLAIN))), 'plain bytes');
    assert.equal(new TextDecoder().decode(await h.core.readVersion(listed(versions, ARCHIVED))), 'archived bytes');
  });

  it('deletes the archived one alone', async () => {
    const h = archived();
    sideBySide(h, 'plain bytes', 'archived bytes');
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [PLAIN]);
    assert.equal(h.fs.text(PLAIN), 'plain bytes');
  });

  it('deletes the plain one alone', async () => {
    const h = archived();
    sideBySide(h, 'plain bytes', 'archived bytes');
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), PLAIN)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'archived bytes');
  });

  it('lists them once, as the archived one, when their bytes are the same', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
  });

  it('deletes the plain twin and its sidecar with the archived row when their bytes are the same (Delete Version)', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    h.fs.writeOutside(PLAIN + META, sidecarText({ kind: 'checkpoint', note: 'twin' }));
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.equal(h.fs.isFile(PLAIN + META), false);
  });

  it('deletes the plain twin and its sidecar with the archived row when their bytes are the same (Delete File History)', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    h.fs.writeOutside(PLAIN + META, sidecarText({ kind: 'checkpoint', note: 'twin' }));
    assert.equal(await h.core.deleteFileHistory(SRC), 1);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.equal(h.fs.isFile(PLAIN + META), false);
  });

  it('keeps a plain file of the same name and other bytes when the archived row is deleted', async () => {
    const h = archived();
    sideBySide(h, 'plain bytes', 'archived bytes');
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.equal(h.fs.text(PLAIN), 'plain bytes');
  });

  it('lists them as two versions when only the sizes match', async () => {
    const h = archived();
    sideBySide(h, 'abcd', 'abce');
    assert.equal((await h.core.listVersions(SRC)).length, 2);
  });
});

describe('HistoryCore archives: an archived version read back', () => {
  it('lists an archived version with its size', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ENTRY, data: 'archived bytes' }]);
    const [only] = await h.core.listVersions(SRC);
    assert.deepEqual(plain(only), { sourcePath: SRC, versionPath: ARCHIVED, timestamp: TS, time: TIME, kind: 'save', size: 14 });
  });

  it('lists an archived version with the kind, note and source of its sidecar entry', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: ENTRY, data: 'c' },
      { name: ENTRY + META, data: sidecarText({ kind: 'checkpoint', note: 'before refactor', source: 'agent' }) },
    ]);
    const versions = await h.core.listVersions(SRC);
    assert.equal(versions.length, 1);
    assert.deepEqual(plain(versions[0]), { sourcePath: SRC, versionPath: ARCHIVED, timestamp: TS, time: TIME, kind: 'checkpoint', note: 'before refactor', source: 'agent', size: 1 });
  });

  it('gives versionAt of an archive path the kind, note and source of its sidecar entry and its size', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: ENTRY, data: 'four' },
      { name: ENTRY + META, data: sidecarText({ kind: 'checkpoint', note: 'n', source: 'agent' }) },
    ]);
    assert.deepEqual(plain(await h.core.versionAt(ARCHIVED)), {
      sourcePath: SRC,
      versionPath: ARCHIVED,
      timestamp: TS,
      time: TIME,
      kind: 'checkpoint',
      note: 'n',
      source: 'agent',
      size: 4,
    });
  });

  it('gives versionAt of an archive path without a sidecar entry kind save', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ENTRY, data: 'four' }]);
    assert.deepEqual(plain(await h.core.versionAt(ARCHIVED)), { sourcePath: SRC, versionPath: ARCHIVED, timestamp: TS, time: TIME, kind: 'save', size: 4 });
  });

  it('gives versionAt of an entry at the top of the archive the project root as its folder', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `README_${TS}.md`, data: 'r' }]);
    assert.equal((await h.core.versionAt(`${ARCHIVE}/README_${TS}.md`))?.sourcePath, '/w/alpha/README.md');
  });

  it('gives versionAt nothing for a name the archive does not hold', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ENTRY, data: 'four' }]);
    assert.equal(await h.core.versionAt(`${ARCHIVE}/src/main_20261204100000.ts`), undefined);
  });

  it('reads the bytes of an archived version', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ENTRY, data: 'archived bytes' }]);
    const [only] = await h.core.listVersions(SRC);
    assert.ok(only !== undefined);
    assert.equal(new TextDecoder().decode(await h.core.readVersion(only)), 'archived bytes');
  });
});

describe('splitStoragePath: a path through a month archive', () => {
  it('splits a path through an archive in a project root into the archive and the entry', () => {
    assert.deepEqual(plain(splitStoragePath(ARCHIVED, [ALPHA, BETA], PROJECT_TARGET, path.posix)), {
      storageRoot: ROOT,
      project: ALPHA,
      sourceDir: '/w/alpha/src',
      fileName: `main_${TS}.ts`,
      archive: { archivePath: ARCHIVE, entryName: ENTRY },
      plainSourceDir: '/w/alpha/history-2026-12.zip/src',
    });
  });

  it('also gives the source folder a real folder at the archive name would mirror', () => {
    const split = splitStoragePath(`${ARCHIVE}/a_${TS}.ts`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.equal(split?.sourceDir, '/w/alpha');
    assert.equal(split?.plainSourceDir, '/w/alpha/history-2026-12.zip');
  });

  it('takes the source folder from the folder of the entry', () => {
    const split = splitStoragePath(`${ARCHIVE}/a/b/c/x_${TS}.ts`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.equal(split?.sourceDir, '/w/alpha/a/b/c');
    assert.deepEqual(split?.archive, { archivePath: ARCHIVE, entryName: `a/b/c/x_${TS}.ts` });
  });

  it('gives the project root as the source folder of an entry at the top of the archive', () => {
    const split = splitStoragePath(`${ARCHIVE}/README_${TS}.md`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.equal(split?.sourceDir, '/w/alpha');
    assert.deepEqual(split?.archive, { archivePath: ARCHIVE, entryName: `README_${TS}.md` });
  });

  it('splits a path through part 2 of a month', () => {
    const part2 = `${ROOT}/history-2026-12.2.zip`;
    const split = splitStoragePath(`${part2}/${ENTRY}`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.deepEqual(split?.archive, { archivePath: part2, entryName: ENTRY });
    assert.equal(split?.sourceDir, '/w/alpha/src');
  });

  it('splits a path through an archive in _external back to the outside folder', () => {
    const archive = `${FALLBACK}/_external/history-2026-12.zip`;
    const split = splitStoragePath(`${archive}/tmp/notes/todo_${TS}.txt`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.equal(split?.storageRoot, `${FALLBACK}/_external`);
    assert.equal(split?.sourceDir, '/tmp/notes');
    assert.deepEqual(split?.archive, { archivePath: archive, entryName: `tmp/notes/todo_${TS}.txt` });
  });

  it('splits a path through an archive in a folder mode root', () => {
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    const split = splitStoragePath(`${root}/history-2026-12.zip/${ENTRY}`, [ALPHA, BETA], { mode: 'folder', folder: DATA }, path.posix);
    assert.equal(split?.storageRoot, root);
    assert.equal(split?.sourceDir, '/w/alpha/src');
    assert.deepEqual(split?.archive, { archivePath: `${root}/history-2026-12.zip`, entryName: ENTRY });
  });

  it('keeps unicode folders in the entry name and the source folder', () => {
    const split = splitStoragePath(`${ARCHIVE}/документы/файл_${TS}.md`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.equal(split?.sourceDir, '/w/alpha/документы');
    assert.deepEqual(split?.archive, { archivePath: ARCHIVE, entryName: `документы/файл_${TS}.md` });
  });

  it('gives no archive for a folder named like an archive below the root', () => {
    const split = splitStoragePath(`${DIR}/history-2026-12.zip/x_${TS}.ts`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
    assert.equal(split?.archive, undefined);
    assert.equal(split?.sourceDir, '/w/alpha/src/history-2026-12.zip');
  });

  for (const name of ['history-2026-13.zip', 'history-2026-12.1.zip', 'history-2026-12.zip.hk-lock', 'History-2026-12.zip']) {
    it(`gives no archive for a first segment ${name}, which is no archive name`, () => {
      const split = splitStoragePath(`${ROOT}/${name}/x_${TS}.ts`, [ALPHA, BETA], PROJECT_TARGET, path.posix);
      assert.equal(split?.archive, undefined);
      assert.equal(split?.sourceDir, `/w/alpha/${name}`);
    });
  }

  it('gives no archive for a plain version path', () => {
    assert.equal(splitStoragePath(PLAIN, [ALPHA, BETA], PROJECT_TARGET, path.posix)?.archive, undefined);
  });
});
