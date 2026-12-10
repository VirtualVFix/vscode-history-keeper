// Identity of archived versions: a version's path through its month's archive, how `splitStoragePath` reads such a path,
// `versionAt` and `listVersions` for archived versions, and a plain and an archived version of one name side by side.
// Two such versions are one row only when the version and its label are the same on both sides (HK-35), and a delete
// takes the plain copy only when it still is that copy and its archived entry really went.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { splitStoragePath } from '../../../src/core/storage/layout';
import type { Version } from '../../../src/model';
import { assertReadStopsAt, growBeforeRead, GROWN } from './growingFiles';
import { ALPHA, ALPHA_HASH, BETA, DATA, FALLBACK, harness, isStagedCopyOf, localTime, pathsOf, plain, sidecarText, type ArchiveHarness } from './helpers';
import { holdFirstLock, waitFor } from './intakeFakes';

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

/** One side of a pair: the version's text and, when set, its sidecar text. */
interface PairText {
  readonly text: string;
  readonly label?: string;
}

/** `sideBySide` with labels: a plain pair on disk and an archived pair (with a sidecar entry when it has a label). */
function sideBySideLabeled(h: ArchiveHarness, plainPair: PairText, archivedPair: PairText): void {
  h.fs.writeOutside(PLAIN, plainPair.text);
  if (plainPair.label !== undefined) {
    h.fs.writeOutside(PLAIN + META, plainPair.label);
  }
  h.archive.plant(ARCHIVE, [{ name: ENTRY, data: archivedPair.text }, ...(archivedPair.label === undefined ? [] : [{ name: ENTRY + META, data: archivedPair.label }])]);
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

  it('HK-35: keeps a plain copy of the same bytes and its label, which the archived row lacks, when the archived row is deleted (Delete Version)', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    const label = sidecarText({ kind: 'checkpoint', note: 'twin' });
    h.fs.writeOutside(PLAIN + META, label);
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [PLAIN]);
    assert.equal(h.fs.text(PLAIN), 'same bytes');
    assert.equal(h.fs.text(PLAIN + META), label);
  });

  it('HK-35: deletes the plain twin and its sidecar with the archived row when version and label are the same (Delete Version)', async () => {
    const h = archived();
    const label = sidecarText({ kind: 'checkpoint', note: 'twin' });
    sideBySideLabeled(h, { text: 'same bytes', label }, { text: 'same bytes', label });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.equal(h.fs.isFile(PLAIN + META), false);
  });

  it('deletes the plain twin and its sidecar with the archived row when version and label are the same (Delete File History)', async () => {
    const h = archived();
    const label = sidecarText({ kind: 'checkpoint', note: 'twin' });
    sideBySideLabeled(h, { text: 'same bytes', label }, { text: 'same bytes', label });
    assert.equal(await h.core.deleteFileHistory(SRC), 1);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.equal(h.fs.isFile(PLAIN + META), false);
  });

  it('HK-35: counts a plain pair of the same bytes with another label as a version of its own (Delete File History)', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    h.fs.writeOutside(PLAIN + META, sidecarText({ kind: 'checkpoint', note: 'twin' }));
    assert.equal(await h.core.deleteFileHistory(SRC), 2);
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

describe('HistoryCore archives: a plain pair and an archived pair with the same version bytes (HK-35)', () => {
  const PLAIN_LABEL = sidecarText({ kind: 'checkpoint', note: 'plain label' });
  const ARCHIVED_LABEL = sidecarText({ kind: 'checkpoint', note: 'archived label' });
  /** An entry of another file in the same archive. */
  const OTHER_ENTRY = `src/other_${TS}.ts`;

  it('HK-35: lists two rows when the bytes are the same and the labels differ', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-35: lists two rows when the bytes are the same and only the plain one has a label', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes' });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-35: lists two rows when the bytes are the same and only the archived one has a label', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes' }, { text: 'same bytes', label: ARCHIVED_LABEL });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-35: gives each of the two rows its own note', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    const versions = await h.core.listVersions(SRC);
    assert.equal(listed(versions, PLAIN).note, 'plain label');
    assert.equal(listed(versions, ARCHIVED).note, 'archived label');
  });

  it('HK-35: lists one row, the archived one, when the bytes and the labels are the same', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: PLAIN_LABEL });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
  });

  it('HK-35: lists one row, the archived one, when its sidecar only says save and the plain pair has no sidecar', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes' }, { text: 'same bytes', label: sidecarText({ kind: 'save' }) });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
  });

  it('HK-35: lists the plain pair as a row of its own when its sidecar is too large to read, next to the archived row of the same bytes', async () => {
    const h = archived();
    // Padded with spaces, which JSON allows after the value: one byte over the 64 KiB a sidecar may have.
    const oversized = JSON.stringify({ kind: 'checkpoint', note: 'too large to read' }) + ' '.repeat(64 * 1024);
    sideBySideLabeled(h, { text: 'same bytes', label: oversized }, { text: 'same bytes' });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-35: deletes the plain pair with the archived row when the archived sidecar only says save and the plain pair has none', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes' }, { text: 'same bytes', label: sidecarText({ kind: 'save' }) });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    assert.equal(h.fs.isFile(PLAIN), false);
  });

  it('HK-35: keeps the plain pair with another label when the archived row of the same bytes is deleted', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.equal(h.fs.text(PLAIN), 'same bytes');
    assert.equal(h.fs.text(PLAIN + META), PLAIN_LABEL);
  });

  it('HK-35: keeps the plain pair without a label when the labeled archived row of the same bytes is deleted', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes' }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [PLAIN]);
    assert.equal(h.fs.text(PLAIN), 'same bytes');
  });

  it('HK-35: keeps the archived pair when the plain row of the same bytes with another label is deleted', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), PLAIN)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY + META), ARCHIVED_LABEL);
    assert.equal(h.fs.isFile(PLAIN), false);
  });

  it('HK-35: keeps a plain twin whose bytes were replaced while the archive removal waited for the lock', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    const row = listed(await h.core.listVersions(SRC), ARCHIVED);
    const hold = holdFirstLock(h, ARCHIVE);
    const deleting = h.core.deleteVersions([row]);
    await waitFor(hold.reached, 'the delete to take the lock of the archive');
    h.fs.writeOutside(PLAIN, 'replaced bytes');
    hold.release();
    await deleting;
    assert.equal(h.fs.text(PLAIN), 'replaced bytes');
  });

  it('HK-35: keeps a plain twin that was given a label while the archive removal waited for the lock', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    const row = listed(await h.core.listVersions(SRC), ARCHIVED);
    const hold = holdFirstLock(h, ARCHIVE);
    const deleting = h.core.deleteVersions([row]);
    await waitFor(hold.reached, 'the delete to take the lock of the archive');
    h.fs.writeOutside(PLAIN + META, PLAIN_LABEL);
    hold.release();
    await deleting;
    assert.equal(h.fs.text(PLAIN), 'same bytes');
    assert.equal(h.fs.text(PLAIN + META), PLAIN_LABEL);
  });

  it('HK-35: still deletes a plain twin that is unchanged when the archive removal took the lock', async () => {
    const h = archived();
    sideBySide(h, 'same bytes', 'same bytes');
    const row = listed(await h.core.listVersions(SRC), ARCHIVED);
    const hold = holdFirstLock(h, ARCHIVE);
    const deleting = h.core.deleteVersions([row]);
    await waitFor(hold.reached, 'the delete to take the lock of the archive');
    hold.release();
    await deleting;
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
  });

  it('HK-35: keeps the plain twin of a selected entry another window removed first, while another selected entry of that archive goes', async () => {
    const h = archived();
    h.fs.writeOutside(PLAIN, 'same bytes');
    h.archive.plant(ARCHIVE, [
      { name: ENTRY, data: 'same bytes' },
      { name: OTHER_ENTRY, data: 'other file' },
    ]);
    const rows = [listed(await h.core.listVersions(SRC), ARCHIVED), listed(await h.core.listVersions('/w/alpha/src/other.ts'), `${ARCHIVE}/${OTHER_ENTRY}`)];
    const hold = holdFirstLock(h, ARCHIVE);
    const deleting = h.core.deleteVersions(rows);
    await waitFor(hold.reached, 'the delete to take the lock of the archive');
    await h.archive.otherWindow().update(ARCHIVE, (w) => w.rewrite({ drop: [ENTRY] }));
    hold.release();
    await deleting;
    assert.equal(await h.archive.names(ARCHIVE), undefined, 'the archive went with its last entry');
    assert.equal(h.fs.text(PLAIN), 'same bytes');
  });
});

describe('HistoryCore archives: two pairs of the same bytes whose long notes differ after the part that is shown (HK-35)', () => {
  /** 1,000 code points, the most of a note a row shows; the astral letters make code points and UTF-16 units differ. */
  const SHOWN = '𝒜'.repeat(500) + 'b'.repeat(500);
  const PLAIN_LABEL = sidecarText({ kind: 'checkpoint', note: `${SHOWN} plain ending` });
  const ARCHIVED_LABEL = sidecarText({ kind: 'checkpoint', note: `${SHOWN} archived ending` });

  it('HK-35: lists two rows when the bytes are the same and the notes differ only after 1,000 code points', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-35: shows each row the first 1,000 code points of its note', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    const versions = await h.core.listVersions(SRC);
    assert.equal(listed(versions, PLAIN).note, SHOWN);
    assert.equal(listed(versions, ARCHIVED).note, SHOWN);
  });

  it('HK-35: keeps the plain pair and its whole note when the archived row of the same bytes is deleted', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [PLAIN]);
    assert.equal(h.fs.text(PLAIN), 'same bytes');
    assert.equal(h.fs.text(PLAIN + META), PLAIN_LABEL);
  });

  it('HK-35: keeps the archived pair and its whole note when the plain row of the same bytes is deleted', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: PLAIN_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), PLAIN)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'same bytes');
    assert.equal(await h.archive.text(ARCHIVE, ENTRY + META), ARCHIVED_LABEL);
    assert.equal(h.fs.isFile(PLAIN), false);
  });

  it('HK-35: lists two rows when one note is exactly 1,000 code points and the other goes on after them', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: sidecarText({ kind: 'checkpoint', note: SHOWN }) }, { text: 'same bytes', label: ARCHIVED_LABEL });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-35: keeps the plain pair whose note is exactly 1,000 code points when the archived row with a longer note is deleted', async () => {
    const h = archived();
    const atCap = sidecarText({ kind: 'checkpoint', note: SHOWN });
    sideBySideLabeled(h, { text: 'same bytes', label: atCap }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.equal(h.fs.text(PLAIN), 'same bytes');
    assert.equal(h.fs.text(PLAIN + META), atCap);
  });

  it('HK-35: lists one row, the archived one, when the bytes and the whole long notes are the same', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: ARCHIVED_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
  });

  it('HK-35: deletes the plain twin with the archived row when the bytes and the whole long notes are the same', async () => {
    const h = archived();
    sideBySideLabeled(h, { text: 'same bytes', label: ARCHIVED_LABEL }, { text: 'same bytes', label: ARCHIVED_LABEL });
    await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
    assert.equal(h.fs.isFile(PLAIN), false);
    assert.equal(h.fs.isFile(PLAIN + META), false);
  });

  describe('when the tails differ only as a lone surrogate and U+FFFD', () => {
    // The sidecars differ (JSON.stringify writes the lone surrogate as `\ud800`), but UTF-8 of the parsed notes doesn't.
    const LONE_LABEL = sidecarText({ kind: 'checkpoint', note: `${SHOWN} x\ud800y` });
    const REPLACED_LABEL = sidecarText({ kind: 'checkpoint', note: `${SHOWN} x${String.fromCodePoint(0xfffd)}y` });

    it('HK-35: lists two rows', async () => {
      const h = archived();
      sideBySideLabeled(h, { text: 'same bytes', label: LONE_LABEL }, { text: 'same bytes', label: REPLACED_LABEL });
      assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [ARCHIVED, PLAIN].sort());
    });

    it('HK-35: keeps the plain pair and its sidecar when the archived row is deleted', async () => {
      const h = archived();
      sideBySideLabeled(h, { text: 'same bytes', label: LONE_LABEL }, { text: 'same bytes', label: REPLACED_LABEL });
      await h.core.deleteVersions([listed(await h.core.listVersions(SRC), ARCHIVED)]);
      assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [PLAIN]);
      assert.equal(h.fs.text(PLAIN), 'same bytes');
      assert.equal(h.fs.text(PLAIN + META), LONE_LABEL);
    });

    it('HK-35: keeps the archived pair and its sidecar when the plain row is deleted', async () => {
      const h = archived();
      sideBySideLabeled(h, { text: 'same bytes', label: LONE_LABEL }, { text: 'same bytes', label: REPLACED_LABEL });
      await h.core.deleteVersions([listed(await h.core.listVersions(SRC), PLAIN)]);
      assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
      assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'same bytes');
      assert.equal(await h.archive.text(ARCHIVE, ENTRY + META), REPLACED_LABEL);
      assert.equal(h.fs.isFile(PLAIN), false);
    });
  });
});

describe('HistoryCore archives: a plain copy of an archived version that grows after its stat (HK-37)', () => {
  const SAME = 'same bytes';

  it('HK-37: lists a plain copy that grew before the listing read it only up to the archived size and one byte more, as a row of its own', async () => {
    const h = archived();
    sideBySide(h, SAME, SAME);
    const growth = growBeforeRead(h.fs, (filePath) => filePath === PLAIN);
    const versions = await h.core.listVersions(SRC);
    assert.equal(growth.grownPath(), PLAIN, 'setup: the listing never read the plain copy');
    assertReadStopsAt(h.fs, PLAIN, SAME.length + 1);
    assert.deepEqual(pathsOf(versions).sort(), [ARCHIVED, PLAIN].sort());
  });

  it('HK-37: reads a plain copy that grew before the delete looked at it only up to the archived size and one byte more, and keeps it', async () => {
    const h = archived();
    sideBySide(h, SAME, SAME);
    const row = listed(await h.core.listVersions(SRC), ARCHIVED);
    h.fs.clearCalls();
    const growth = growBeforeRead(h.fs, (filePath) => filePath === PLAIN);
    await h.core.deleteVersions([row]);
    assert.equal(growth.grownPath(), PLAIN, 'setup: the delete never read the plain copy');
    assertReadStopsAt(h.fs, PLAIN, SAME.length + 1);
    assert.equal(h.fs.text(PLAIN), GROWN);
    assert.equal(await h.archive.names(ARCHIVE), undefined, 'the archived row was not deleted');
  });

  it('HK-37: reads a claimed plain copy that grew after its stat only up to its identity size and one byte more, and keeps it', async () => {
    const h = archived();
    sideBySide(h, SAME, SAME);
    const row = listed(await h.core.listVersions(SRC), ARCHIVED);
    const isStaged = isStagedCopyOf(PLAIN);
    const growth = growBeforeRead(h.fs, (filePath) => isStaged({ op: 'readFile', path: filePath }));
    await h.core.deleteVersions([row]);
    const staged = growth.grownPath();
    assert.ok(staged !== undefined, 'setup: the delete never read the claimed copy');
    assertReadStopsAt(h.fs, staged, SAME.length + 1);
    assert.equal(h.fs.text(PLAIN) ?? h.fs.text(staged), GROWN, 'the plain copy that grew was deleted or cut');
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
