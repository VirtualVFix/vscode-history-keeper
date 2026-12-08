// HK-42: a repair of a damaged archive that failed for a passing reason (another window held the lock, a file error) is
// tried again later, so the archive is listed and saves go into it once the reason is gone. Only an archive that can't
// be rebuilt at all stays marked as damaged until its file changes.
import * as assert from 'node:assert/strict';
import { CENTRAL_HEADER_LENGTH, LOCAL_EXTRA_LENGTH } from '../../../src/core/archive/format';
import { lockPathOf } from '../../../src/core/archive/names';
import { tornZipBytes } from '../archive/lockTestKit';
import { NOW_STAMP, harness, pathsOf, savedVersion, utf8, type ArchiveHarness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;

const ONE = 'src/main_20261201100000.ts';
const TWO = 'src/main_20261202100000.ts';
/** The entry a save at NOW gets. */
const ENTRY = `src/main_${NOW_STAMP}.ts`;
/** The plain version a save at NOW gets when it can't go into the archive. */
const PLAIN = `${DIR}/main_${NOW_STAMP}.ts`;

/** A harness with archives on, every root writable. */
function archived(): ArchiveHarness {
  return harness({ archive: {} });
}

/** December's archive with two entries of `main.ts`, cut in its directory as a torn append leaves it: recoverable. */
function torn(h: ArchiveHarness): void {
  h.fs.writeOutside(
    ARCHIVE,
    tornZipBytes([
      { name: ONE, data: 'one' },
      { name: TWO, data: 'two' },
    ]),
  );
}

/** Lists `main.ts` once while another window holds the archive's lock, then that window lets go without touching the archive. */
async function listWhileLocked(h: ArchiveHarness): Promise<void> {
  h.archive.plantLock(ARCHIVE);
  const before = h.fs.bytes(ARCHIVE);
  assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [], 'setup: the locked archive is not listed');
  h.fs.deleteOutside(lockPathOf(ARCHIVE));
  assert.deepEqual(h.fs.bytes(ARCHIVE), before, 'setup: the archive is as it was');
}

/** Lists `main.ts` once while the copy a repair keeps first can't be written: one passing file error. */
async function listWithFileError(h: ArchiveHarness): Promise<void> {
  h.archive.files.failWhere('createExclusive', (call) => call.path.startsWith(`${ARCHIVE}.`) && call.path.endsWith('.hk-damaged'));
  const before = h.fs.bytes(ARCHIVE);
  assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [], 'setup: the archive is not listed while the repair fails');
  assert.deepEqual(h.fs.bytes(ARCHIVE), before, 'setup: the archive is as it was');
}

function save(h: ArchiveHarness, text: string): ReturnType<ArchiveHarness['core']['saveVersion']> {
  return h.core.saveVersion(SRC, { kind: 'save', content: utf8(text) });
}

describe('HistoryCore archives: a repair that failed for a passing reason (HK-42)', () => {
  describe('a lock held by another window', () => {
    it('HK-42: a later listing repairs the archive and lists its versions once the lock is gone', async () => {
      const h = archived();
      torn(h);
      await listWhileLocked(h);
      assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${TWO}`, `${ARCHIVE}/${ONE}`]);
    });

    it('HK-42: the next save after the lock is gone goes into the archive, not a plain file', async () => {
      const h = archived();
      torn(h);
      await listWhileLocked(h);
      const outcome = savedVersion(await save(h, 'v1'));
      assert.equal(outcome.version.versionPath, `${ARCHIVE}/${ENTRY}`);
    });

    it('HK-42: the save after the lock is gone leaves no plain version and keeps the archived ones', async () => {
      const h = archived();
      torn(h);
      await listWhileLocked(h);
      savedVersion(await save(h, 'v1'));
      assert.equal(h.fs.isFile(PLAIN), false, 'no plain version');
      assert.deepEqual(await h.archive.names(ARCHIVE), [ONE, TWO, ENTRY]);
    });
  });

  describe('a passing file error', () => {
    it('HK-42: a later listing repairs the archive and lists its versions', async () => {
      const h = archived();
      torn(h);
      await listWithFileError(h);
      assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${TWO}`, `${ARCHIVE}/${ONE}`]);
    });

    it('HK-42: the next save goes into the archive, not a plain file', async () => {
      const h = archived();
      torn(h);
      await listWithFileError(h);
      const outcome = savedVersion(await save(h, 'v1'));
      assert.equal(outcome.version.versionPath, `${ARCHIVE}/${ENTRY}`);
    });
  });

  describe('a torn archive whose rebuilt directory would pass the read budget', () => {
    /** Entries with names long enough that four of them need more directory than the budget allows. */
    const LONG_BASE = 'n'.repeat(120);
    const OVER_ENTRIES = [1, 2, 3, 4].map((day) => `src/${LONG_BASE}_2026120${day}100000.ts`);
    const RECORD_BYTES = CENTRAL_HEADER_LENGTH + utf8(OVER_ENTRIES[0] ?? '').byteLength + LOCAL_EXTRA_LENGTH;

    /** December's archive: four whole local entries and no directory, a torn append whose rebuild would hold four records. */
    function overBudget(): ArchiveHarness {
      const h = harness({ archive: { tunables: { readMaxDirectoryBytes: 3 * RECORD_BYTES } } });
      h.fs.writeOutside(ARCHIVE, tornZipBytes(OVER_ENTRIES.map((name, i) => ({ name, data: `v${i}` }))));
      return h;
    }

    it('HK-42: a second listing of the same unchanged archive does not take its lock or rewrite anything around it', async () => {
      const h = overBudget();
      await h.core.listVersions(SRC);
      const before = h.fs.bytes(ARCHIVE);
      h.archive.files.clearCalls();
      await h.core.listVersions(SRC);
      assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
      assert.deepEqual(h.fs.bytes(ARCHIVE), before, 'the archive is as it was');
    });

    it('HK-42: a save next to it stays plain without trying the archive again while its file is unchanged', async () => {
      const h = overBudget();
      await h.core.listVersions(SRC);
      h.archive.files.clearCalls();
      const outcome = savedVersion(await save(h, 'v1'));
      assert.equal(outcome.version.versionPath, PLAIN);
      assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
    });
  });

  describe('an archive that is not a zip at all', () => {
    it('HK-42: a later listing does not try to repair it again while its file is unchanged', async () => {
      const h = archived();
      h.fs.writeOutside(ARCHIVE, 'this is not a zip archive at all');
      await h.core.listVersions(SRC);
      h.archive.files.clearCalls();
      await h.core.listVersions(SRC);
      assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
    });

    it('HK-42: a save next to it stays plain without trying the archive again while its file is unchanged', async () => {
      const h = archived();
      h.fs.writeOutside(ARCHIVE, 'this is not a zip archive at all');
      await h.core.listVersions(SRC);
      h.archive.files.clearCalls();
      const outcome = savedVersion(await save(h, 'v1'));
      assert.equal(outcome.version.versionPath, PLAIN);
      assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
    });
  });
});
