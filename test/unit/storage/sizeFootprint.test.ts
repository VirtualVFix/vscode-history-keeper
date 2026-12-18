// HK-82: what a size trim counts for an archived version is what removing it really frees: its entry and its sidecar
// entry as they sit in the zip (local header, name, extra and data) plus their central records, and the plain copy (and its
// sidecar) folded into its row, which goes with it. The survivors match a control computed from those real deltas. A zip
// whose rewrite adds overhead ends at or under the limit, or the log says how far over it stayed.
import * as assert from 'node:assert/strict';
import type { ArchiveDirectory } from '../../../src/core/archive/archives';
import { TRIM_TARGET_RATIO } from '../../../src/core/storage/sizeTrim';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { ALPHA, NOW, SECOND, harness, savedVersion, sidecarText, stamp, utf8, type ArchiveHarness } from './helpers';
import { DECEMBER, NOVEMBER, ROOT, SRC, limited, mainAt, noise } from './sizeKit';

const META = '.meta.json';
/** Our layout: a local header of 30 bytes and a central record of 46, each with the name and a 9-byte extra. */
const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const OUR_EXTRA = 9;
/** The end record of a zip without a comment. */
const END_RECORD = 22;
/** Past RECENT_SAVE_GRACE_MS: a trim this long after the last save may take every version. */
const PAST_GRACE = 61 * SECOND;

/** What one entry of our layout takes in the file, its local part and its central record. */
function entryBytes(name: string, compressedSize: number): number {
  const nameLength = Buffer.byteLength(name, 'utf8');
  return LOCAL_HEADER + nameLength + OUR_EXTRA + compressedSize + CENTRAL_HEADER + nameLength + OUR_EXTRA;
}

/** What removing the version `entryName` frees in the zip: its entry and its sidecar entry, if any. */
function zipDelta(directory: ArchiveDirectory, entryName: string): number {
  return directory.entries.filter((entry) => entry.name === entryName || entry.name === entryName + META).reduce((sum, entry) => sum + entryBytes(entry.name, entry.compressedSize), 0);
}

/** The version entries of a directory (no sidecar entries), oldest first: the names sort by their timestamps here. */
function versionEntries(directory: ArchiveDirectory): string[] {
  return directory.entries
    .map((entry) => entry.name)
    .filter((name) => !name.endsWith(META))
    .sort();
}

/** The archive's directory, or a failed assertion. */
async function directoryOf(h: ArchiveHarness, archivePath: string): Promise<ArchiveDirectory> {
  const directory = await h.archive.directory(archivePath);
  assert.ok(directory !== undefined, `setup: no archive at ${archivePath}`);
  return directory;
}

/**
 * The rows the trim must take, oldest first, to bring `total` bytes to the target of `limit`, when removing each row frees
 * `deltas[i]` bytes: the control the survivors are checked against.
 */
function controlDrop(total: number, limit: number, deltas: readonly number[]): number {
  const target = Math.floor(limit * TRIM_TARGET_RATIO);
  let left = total;
  let count = 0;
  while (left > target && count < deltas.length) {
    left -= deltas[count] ?? 0;
    count += 1;
  }
  return count;
}

/** The timestamp of the save made `index` seconds after NOW. */
function stampAfter(index: number): string {
  return stamp(2026, 12, 4, 12, 0, index);
}

describe('HistoryCore: the size trim of a 100-save archive with the auditor numbers (HK-82)', () => {
  /** 100 saves of main.ts, a second apart, three bytes each ("001" to "100"): 149 live bytes per version, 14,922 in all. */
  const SAVES = 100;
  /** One byte under the archive's live total. */
  const LIMIT = 14_921;

  it('takes exactly the versions a control computed from the real per-version deltas takes', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'monthly' }), archive: true });
    for (let index = 0; index < SAVES; index++) {
      h.now = NOW + index * SECOND;
      savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8(String(index + 1).padStart(3, '0')) }));
    }
    const directory = await directoryOf(h, DECEMBER);
    const rows = versionEntries(directory);
    const deltas = rows.map((name) => zipDelta(directory, name));
    const live = (await h.core.measureProject(ALPHA)).liveBytes;
    assert.equal(live, deltas.reduce((sum, delta) => sum + delta, END_RECORD), 'setup: the deltas do not add up to the live bytes');
    assert.equal(live, 14_922, 'setup: the archive is not the one the audit measured');
    h.settings = { ...h.settings, ...limited(LIMIT, 'oldestVersions', { storageArchive: 'monthly' }) };
    h.now = NOW + (SAVES - 1) * SECOND + PAST_GRACE;
    await h.core.purge();
    const dropped = controlDrop(live, LIMIT, deltas);
    assert.equal(dropped, 6, 'setup: the control takes another count than the audit found');
    assert.deepEqual((await h.archive.names(DECEMBER))?.sort(), rows.slice(dropped));
  });
});

describe('HistoryCore: a plain copy folded into the row the size trim takes (HK-82)', () => {
  const SAVES = 10;

  /**
   * Ten saves of main.ts into December's zip, 300 bytes each, the oldest a checkpoint when `labeled`, and a plain copy of
   * each of the two oldest (with the checkpoint's sidecar when labeled). The limit leaves the trim more to free than the
   * oldest row frees in the zip: 150 bytes unlabeled, which its plain copy (300 bytes) covers; labeled, the plain copy
   * plus half its sidecar, which only the copy and its sidecar together cover.
   */
  async function foldedCopies(labeled: boolean): Promise<{ readonly h: ArchiveHarness; readonly copies: readonly string[]; readonly rows: readonly string[] }> {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'monthly' }), archive: true });
    const label = sidecarText({ kind: 'checkpoint', note: 'n1' });
    for (let index = 0; index < SAVES; index++) {
      h.now = NOW + index * SECOND;
      const checkpoint = labeled && index === 0;
      savedVersion(await h.core.saveVersion(SRC, { kind: checkpoint ? 'checkpoint' : 'save', ...(checkpoint ? { note: 'n1' } : {}), content: noise(index + 1, 300) }));
    }
    const copies = [mainAt(stampAfter(0)), mainAt(stampAfter(1))];
    copies.forEach((copy, index) => h.fs.writeOutside(copy, noise(index + 1, 300)));
    if (labeled) {
      h.fs.writeOutside(copies[0] + META, label);
    }
    assert.equal((await h.core.listVersions(SRC)).length, SAVES, 'setup: the plain copies were not folded into their rows');
    const directory = await directoryOf(h, DECEMBER);
    const rows = versionEntries(directory);
    const total = (await h.core.measureProject(ALPHA)).liveBytes;
    const oldestInZip = zipDelta(directory, rows[0] ?? '');
    const margin = labeled ? 300 + Math.floor(label.length / 2) : 150;
    const limit = Math.ceil((total - oldestInZip - margin) / TRIM_TARGET_RATIO);
    assert.ok(limit < total, 'setup: the limit does not take the project over');
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'monthly' }) };
    h.now = NOW + (SAVES - 1) * SECOND + PAST_GRACE;
    await h.core.purge();
    return { h, copies, rows };
  }

  it('takes only the oldest row when its plain copy makes up the rest', async () => {
    const { h, rows } = await foldedCopies(false);
    assert.deepEqual((await h.archive.names(DECEMBER))?.sort(), rows.slice(1));
  });

  it('removes the plain copy of the row it took and keeps the other', async () => {
    const { h, copies } = await foldedCopies(false);
    assert.deepEqual(h.fs.filePaths(`${ROOT}/src`), [copies[1]]);
  });

  it('counts the sidecar of a labeled plain copy too: only the oldest row goes', async () => {
    const { h, rows } = await foldedCopies(true);
    assert.deepEqual(
      (await h.archive.names(DECEMBER))?.filter((name) => !name.endsWith(META)).sort(),
      rows.slice(1),
    );
  });
});

describe('HistoryCore: a size trim of a zip whose rewrite adds overhead (HK-82)', () => {
  /** 200 entries of 10 bytes in November's zip, built by another program: no extra fields, and an end-record comment. */
  const ENTRIES = 200;

  it('ends at or under the limit, or says in the log how far over it stayed', async () => {
    const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
    const items: ZipItem[] = [];
    for (let index = 0; index < ENTRIES; index++) {
      items.push({ name: `src/main_${stamp(2026, 11, 1, 10, Math.floor(index / 60), index % 60)}.ts`, data: noise(index + 1, 10) });
    }
    h.fs.writeOutside(NOVEMBER, zipBytes(items, { comment: 'x' }));
    const before = (await h.core.measureProject(ALPHA)).liveBytes;
    const limit = before - 1;
    h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
    await h.core.purge();
    const after = (await h.core.measureProject(ALPHA)).liveBytes;
    const excess = after - limit;
    const lines = [...h.log.infos, ...h.log.warnings];
    const named = lines.some((line) => line.includes('history of alpha') && line.includes(String(excess)));
    assert.ok(after <= limit || named, `${after} live bytes over a limit of ${limit}, and no line names the ${excess} bytes: ${JSON.stringify(lines)}`);
  });
});
