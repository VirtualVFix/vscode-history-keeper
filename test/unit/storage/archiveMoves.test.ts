// Moves that this version refuses when archives are involved: a rename whose history is partly in archives, a storage
// move of a root that holds an archive, and a relocate of such a root. Each leaves every plain file and every archive byte
// where it was and says why; history without archived entries moves as before.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName } from '../../../src/core/storage/layout';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import type { ProjectInfo } from '../../../src/model';
import {
  ALPHA,
  ALPHA_HASH,
  BETA_HASH,
  DATA,
  FALLBACK,
  harness,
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
const BETA_ROOT = '/w/beta/.history';
const META = '.meta.json';
const T1 = '20261201090000';
const T2 = '20261202090000';
const T_NOV = '20261115090000';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

/** The plain version path of `src/<name>` at a timestamp. */
function plainAt(name: string, ext: string, timestamp: string): string {
  return `${DIR}/${name}_${timestamp}${ext}`;
}

/** The warning a rename that this version can't do logs. */
function renameRefused(oldPath: string): string {
  return `Didn't move the history of ${oldPath}: part of it is in archives, which this version can't move yet. Every version stays where it was.`;
}

/** The warning, and the error, of a storage move or relocate of a root that holds archives. */
function rootRefused(root: string): string {
  return `Didn't move the history in ${root}: it holds archives, which this version can't move yet. Every version stays where it was.`;
}

/** A harness with archives on. */
function archived(options: HarnessOptions = {}): ArchiveHarness {
  return harness({ ...options, archive: true });
}

/** A move journal that keeps every value the core writes. */
function recordingJournal(): MoveJournalPort & { readonly writes: unknown[] } {
  const writes: unknown[] = [];
  return {
    writes,
    read: () => undefined,
    write: async (value) => {
      writes.push(value);
    },
  };
}

/** The warnings that start with `prefix`. */
function warningsStartingWith(h: ArchiveHarness, prefix: string): string[] {
  return h.log.warnings.filter((line) => line.startsWith(prefix));
}

describe('HistoryCore archives: renaming a file whose history is partly archived', () => {
  /**
   * `main.ts` with a plain checkpoint (T1) and an archived version (T2) in December's archive, next to a version of
   * `util.ts`. The file was renamed on disk to `renamed.ts`.
   */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.fs.writeOutside(plainAt('main', '.ts', T1) + META, CHECKPOINT);
    h.archive.plant(ARCHIVE, [
      { name: `src/main_${T2}.ts`, data: 'archived two' },
      { name: `src/util_${T2}.ts`, data: 'util' },
    ]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    return h;
  }

  it('keeps every plain version and its sidecar under the old name', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('main', '.ts', T1)), 'plain one');
    assert.equal(h.fs.text(plainAt('main', '.ts', T1) + META), CHECKPOINT);
    assert.deepEqual(
      h.fs.filePaths(DIR).filter((filePath) => filePath.includes('/renamed_')),
      [],
    );
  });

  it('leaves the archive byte for byte', async () => {
    const h = seeded();
    const before = h.fs.bytes(ARCHIVE);
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
  });

  it('logs once that the history was not moved', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history of "), [renameRefused(SRC)]);
  });

  it('lists every version under the old path afterwards', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/src/main_${T2}.ts`, plainAt('main', '.ts', T1)]);
  });

  it('lists no version under the new path afterwards', async () => {
    const h = seeded();
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(await h.core.listVersions(RENAMED), []);
  });

  it("refuses when the only archived version is in an earlier month's archive", async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.archive.plant(NOVEMBER, [{ name: `src/main_${T_NOV}.ts`, data: 'november' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('main', '.ts', T1)), 'plain one');
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history of "), [renameRefused(SRC)]);
  });

  it('refuses when the only archived version is in part 2 of a month', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: `src/util_${T2}.ts`, data: 'util' }]);
    h.archive.plant(PART_2, [{ name: `src/main_${T2}.ts`, data: 'part two' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('main', '.ts', T1)), 'plain one');
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history of "), [renameRefused(SRC)]);
  });

  it('refuses a file with archived versions only, and notifies no change', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `src/main_${T2}.ts`, data: 'archived two' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history of "), [renameRefused(SRC)]);
    assert.deepEqual(plain(h.changes), []);
  });

  it('moves nothing into another project when the history is partly archived', async () => {
    const h = seeded();
    h.fs.writeOutside('/w/beta/src/main.ts', 'moved to beta');
    await h.core.moveHistory(SRC, '/w/beta/src/main.ts');
    assert.equal(h.fs.text(plainAt('main', '.ts', T1)), 'plain one');
    assert.deepEqual(h.fs.filePaths(BETA_ROOT), []);
  });
});

describe('HistoryCore archives: renaming a folder whose history is partly archived', () => {
  const LIB = '/w/alpha/lib';

  /** `src/` with a plain version of `util.ts` and an archived version of `src/deep/x.ts`; the folder was renamed to `lib/`. */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.fs.writeOutside(plainAt('util', '.ts', T1), 'plain util');
    h.archive.plant(ARCHIVE, [{ name: `src/deep/x_${T2}.ts`, data: 'archived x' }]);
    h.fs.mkdirOutside(LIB);
    return h;
  }

  it('keeps every plain version under the old folder', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.equal(h.fs.text(plainAt('util', '.ts', T1)), 'plain util');
    assert.deepEqual(h.fs.filePaths(`${ROOT}/lib`), []);
  });

  it('leaves the archive byte for byte', async () => {
    const h = seeded();
    const before = h.fs.bytes(ARCHIVE);
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
  });

  it('logs once that the history of the folder was not moved', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history of "), [renameRefused('/w/alpha/src')]);
  });

  it('lists the archived version under the old folder afterwards', async () => {
    const h = seeded();
    await h.core.moveHistory('/w/alpha/src', LIB);
    assert.deepEqual(pathsOf(await h.core.listVersions('/w/alpha/src/deep/x.ts')), [`${ARCHIVE}/src/deep/x_${T2}.ts`]);
  });
});

describe('HistoryCore archives: renames that still move', () => {
  it('moves a file whose history is all plain while the archive holds other files', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: `src/util_${T2}.ts`, data: 'util' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', '.ts', T1)), 'plain one');
    assert.equal(h.fs.isFile(plainAt('main', '.ts', T1)), false);
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history of "), []);
  });

  it('moves a file whose name only starts like an archived file of the folder', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: `src/main_${T2}.tsx`, data: 'another file, main.tsx' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', '.ts', T1)), 'plain one');
  });

  it('moves a folder whose name only starts like a folder with archived entries', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('util', '.ts', T1), 'plain util');
    h.archive.plant(ARCHIVE, [{ name: `src-old/util_${T2}.ts`, data: 'another folder' }]);
    h.fs.mkdirOutside('/w/alpha/lib');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.text(`${ROOT}/lib/util_${T1}.ts`), 'plain util');
  });

  it('moves the plain history of the old name when only the new name has archived versions', async () => {
    const h = archived();
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: `src/renamed_${T2}.ts`, data: 'archived renamed' }]);
    h.fs.writeOutside(RENAMED, 'renamed file');
    await h.core.moveHistory(SRC, RENAMED);
    assert.equal(h.fs.text(plainAt('renamed', '.ts', T1)), 'plain one');
  });
});

describe('HistoryCore archives: a storage move of a root that holds an archive', () => {
  const ALPHA_FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;

  /** Project mode with alpha's root holding a plain version and December's archive, beta's a plain version; the settings ask for folder mode under /data. */
  function seeded(): ArchiveHarness & { readonly journal: ReturnType<typeof recordingJournal> } {
    const journal = recordingJournal();
    const h = archived({ moveJournal: journal });
    h.fs.writeOutside(plainAt('main', '.ts', T1), 'plain one');
    h.archive.plant(ARCHIVE, [{ name: `src/main_${T2}.ts`, data: 'archived two' }]);
    h.fs.writeOutside(`${BETA_ROOT}/util_${T1}.ts`, 'beta util');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    return Object.assign(h, { journal });
  }

  it('rejects with the reason', async () => {
    const h = seeded();
    await assert.rejects(h.core.applyStorageSettings(true), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, rootRefused(ROOT));
      return true;
    });
  });

  it('logs the reason once', async () => {
    const h = seeded();
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history in "), [rootRefused(ROOT)]);
  });

  it('moves nothing, in any root', async () => {
    const h = seeded();
    const before = h.fs.snapshot();
    const archiveBefore = h.fs.bytes(ARCHIVE);
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.bytes(ARCHIVE), archiveBefore);
    assert.equal(h.fs.isFolder(ALPHA_FOLDER_ROOT), false);
    assert.equal(h.fs.isFolder(`${DATA}/beta-${BETA_HASH}`), false);
  });

  it('writes no move journal', async () => {
    const h = seeded();
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(h.journal.writes, []);
  });

  it('keeps the target', async () => {
    const h = seeded();
    const before = h.core.target;
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(plain(h.core.target), plain(before));
  });

  it('keeps listing every version where it was', async () => {
    const h = seeded();
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/src/main_${T2}.ts`, plainAt('main', '.ts', T1)]);
  });

  it('refuses when the root that holds an archive is _external', async () => {
    const journal = recordingJournal();
    const h = archived({ moveJournal: journal });
    const external = `${FALLBACK}/_external`;
    h.archive.plant(`${external}/history-2026-12.zip`, [{ name: `tmp/todo_${T2}.txt`, data: 'todo' }]);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await assert.rejects(h.core.applyStorageSettings(true), (error: unknown) => error instanceof Error && error.message === rootRefused(external));
    assert.deepEqual(journal.writes, []);
    assert.equal(h.fs.isFolder(`${DATA}/_external`), false);
  });

  it('switches without a move and leaves the archive alone', async () => {
    const h = seeded();
    const archiveBefore = h.fs.bytes(ARCHIVE);
    const report = await h.core.applyStorageSettings(false);
    assert.deepEqual(plain(report), { left: [] });
    assert.deepEqual(plain(h.core.target), { mode: 'folder', folder: DATA });
    assert.deepEqual(h.fs.bytes(ARCHIVE), archiveBefore);
  });

  it('moves a root whose folder named like an archive is plain history of a source folder', async () => {
    const h = archived();
    h.fs.writeOutside(`${ROOT}/history-2026-12.zip/notes_${T1}.md`, 'history of a folder named like an archive');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${ALPHA_FOLDER_ROOT}/history-2026-12.zip/notes_${T1}.md`), 'history of a folder named like an archive');
  });
});

describe('HistoryCore archives: relocating a root that holds an archive', () => {
  const OLD: ProjectInfo = { name: 'old', root: '/w/old' };
  const OLD_ROOT = `${DATA}/${folderRootName(OLD.root, path.posix)}`;
  const ALPHA_FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const IDENTITY = JSON.stringify({ name: OLD.name, root: OLD.root }, null, 2) + '\n';

  /** Folder mode under /data with the closed project's root: its project.json, a plain version and December's archive. */
  function seeded(): ArchiveHarness {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, IDENTITY);
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'old main');
    h.archive.plant(`${OLD_ROOT}/history-2026-12.zip`, [{ name: `src/main_${T2}.ts`, data: 'archived old main' }]);
    return h;
  }

  it('rejects with the reason', async () => {
    const h = seeded();
    await assert.rejects(h.core.relocate(OLD_ROOT, ALPHA), (error: unknown) => error instanceof Error && error.message === rootRefused(OLD_ROOT));
  });

  it('logs the reason once', async () => {
    const h = seeded();
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.deepEqual(warningsStartingWith(h, "Didn't move the history in "), [rootRefused(OLD_ROOT)]);
  });

  it('moves nothing', async () => {
    const h = seeded();
    const before = h.fs.snapshot();
    const archiveBefore = h.fs.bytes(`${OLD_ROOT}/history-2026-12.zip`);
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.bytes(`${OLD_ROOT}/history-2026-12.zip`), archiveBefore);
    assert.equal(h.fs.isFolder(ALPHA_FOLDER_ROOT), false);
  });

  it('still lists the root as an orphan', async () => {
    const h = seeded();
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_ROOT, project: OLD }]);
  });
});
