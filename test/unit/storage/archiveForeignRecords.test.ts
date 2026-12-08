// A record in an archive whose name ends in `.meta.json` but whose prefix is no version name (HK-62): it is not the
// sidecar of a version that is gone, so it never counts as an orphan sidecar. When the last real version leaves the
// archive (Unpack, Delete Version, Delete File History, Purge, a move into another root) the record keeps its bytes and
// the archive stays. A real orphan, the sidecar of a timestamped version name that the archive no longer holds, still
// doesn't keep an archive alive.
import * as assert from 'node:assert/strict';
import { harness, sidecarText, type ArchiveHarness, type HarnessOptions } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const DECEMBER = `${ROOT}/history-2026-12.zip`;
const OCTOBER = `${ROOT}/history-2026-10.zip`;
const BETA_SRC = '/w/beta/src/main.ts';
const BETA_ROOT = '/w/beta/.history';
const BETA_DECEMBER = `${BETA_ROOT}/history-2026-12.zip`;
const META = '.meta.json';

const T_OCT = '20261010100000';
const T_DEC2 = '20261202100000';
const T_DEC3 = '20261203100000';

/** A record another tool keeps in the archive: its name ends like a sidecar, its prefix is no version name. */
const FOREIGN = 'notes.meta.json';
const FOREIGN_TEXT = '{\n  "owner": "another tool",\n  "keep": ["these bytes"]\n}\n';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });
const ORPHAN_LABEL = sidecarText({ kind: 'checkpoint', note: 'its version is gone' });

/** The entry name of `src/main.ts` at a timestamp. */
function mainEntry(timestamp: string): string {
  return `src/main_${timestamp}.ts`;
}

/** The sidecar entry of `src/util.ts` at a timestamp, whose version the archive doesn't hold: a real orphan. */
function orphanSidecar(timestamp: string): string {
  return `src/util_${timestamp}.ts${META}`;
}

/** A harness with archives on. */
function archived(options: HarnessOptions = {}): ArchiveHarness {
  return harness({ ...options, archive: options.archive ?? true });
}

/** Asserts that `archivePath` is still there and holds the record `name` with `FOREIGN_TEXT`. */
async function assertForeignKept(h: ArchiveHarness, archivePath: string, name = FOREIGN): Promise<void> {
  const names = await h.archive.names(archivePath);
  assert.ok(names !== undefined, `${archivePath} was deleted with the record ${name} in it`);
  assert.ok(names.includes(name), `${name} is gone from ${archivePath}: ${JSON.stringify(names)}`);
  assert.equal(await h.archive.text(archivePath, name), FOREIGN_TEXT);
}

describe('HistoryCore archives: a foreign .meta.json record when Unpack empties the archive (HK-62)', () => {
  /** Foreign records whose names end like a sidecar: none of the prefixes is a version name. */
  const FOREIGN_NAMES: readonly (readonly [string, string])[] = [
    ['at the top of the archive', 'notes.meta.json'],
    ['in a version folder', 'src/notes.meta.json'],
    ['whose prefix has an extension but no timestamp', 'src/notes.txt.meta.json'],
    ['whose prefix has a 13-digit timestamp', 'src/main_2026120210000.ts.meta.json'],
    ['whose prefix has a timestamp of no real date', 'src/main_20261340990000.ts.meta.json'],
    ['with a unicode name', 'документы/заметки.meta.json'],
  ];

  for (const [where, name] of FOREIGN_NAMES) {
    it(`HK-62: keeps the archive and the bytes of a foreign record ${where} after Unpack takes out its last version`, async () => {
      const h = archived();
      h.archive.plant(DECEMBER, [
        { name: mainEntry(T_DEC2), data: 'main' },
        { name, data: FOREIGN_TEXT },
      ]);
      await h.core.unpack();
      assert.equal(h.fs.text(`${DIR}/main_${T_DEC2}.ts`), 'main', 'setup: the version should have been extracted');
      await assertForeignKept(h, DECEMBER, name);
    });
  }

  it('HK-62: keeps an archive whose only record is a foreign .meta.json record after Unpack', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [{ name: FOREIGN, data: FOREIGN_TEXT }]);
    await h.core.unpack();
    await assertForeignKept(h, DECEMBER);
  });

  it('HK-62: keeps an archive that holds a foreign record next to orphan sidecars and no version after Unpack', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: orphanSidecar(T_DEC3), data: ORPHAN_LABEL },
      { name: FOREIGN, data: FOREIGN_TEXT },
    ]);
    await h.core.unpack();
    await assertForeignKept(h, DECEMBER);
  });

  it('HK-62: still deletes an archive that Unpack empties of its last version when the only other record is a timestamped orphan sidecar (guard)', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'main' },
      { name: orphanSidecar(T_DEC3), data: ORPHAN_LABEL },
    ]);
    await h.core.unpack();
    assert.equal(h.fs.text(`${DIR}/main_${T_DEC2}.ts`), 'main', 'setup: the version should have been extracted');
    assert.equal(h.fs.isFile(DECEMBER), false);
  });
});

describe('HistoryCore archives: a foreign .meta.json record when Delete Version takes the last version (HK-62)', () => {
  /** December with one labeled version of main.ts and `other` as the second record. */
  async function deleteTheOnlyVersion(other: { name: string; data: string }): Promise<ArchiveHarness> {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'main' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT },
      other,
    ]);
    const listed = await h.core.listVersions(SRC);
    assert.equal(listed.length, 1, 'setup: the one archived version is listed');
    await h.core.deleteVersions(listed);
    return h;
  }

  it('HK-62: keeps the archive and the bytes of a foreign record when Delete Version removes its last version', async () => {
    const h = await deleteTheOnlyVersion({ name: FOREIGN, data: FOREIGN_TEXT });
    await assertForeignKept(h, DECEMBER);
  });

  it('HK-62: removes the deleted version and its sidecar from an archive kept for a foreign record', async () => {
    const h = await deleteTheOnlyVersion({ name: FOREIGN, data: FOREIGN_TEXT });
    assert.deepEqual(await h.archive.names(DECEMBER), [FOREIGN]);
  });

  it('HK-62: still deletes the archive when Delete Version removes its last version and only a timestamped orphan sidecar is left (guard)', async () => {
    const h = await deleteTheOnlyVersion({ name: orphanSidecar(T_DEC3), data: ORPHAN_LABEL });
    assert.equal(h.fs.isFile(DECEMBER), false);
  });
});

describe('HistoryCore archives: a foreign .meta.json record when Delete File History takes the last version (HK-62)', () => {
  /** December with one labeled version of main.ts and `other` as the second record; then Delete File History of main.ts. */
  async function deleteTheHistory(other: { name: string; data: string }): Promise<ArchiveHarness> {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'main' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT },
      other,
    ]);
    assert.equal(await h.core.deleteFileHistory(SRC), 1, 'setup: the one archived version is deleted');
    return h;
  }

  it('HK-62: keeps the archive and the bytes of a foreign record when Delete File History removes its last version', async () => {
    const h = await deleteTheHistory({ name: FOREIGN, data: FOREIGN_TEXT });
    await assertForeignKept(h, DECEMBER);
  });

  it('HK-62: still deletes the archive when Delete File History removes its last version and only a timestamped orphan sidecar is left (guard)', async () => {
    const h = await deleteTheHistory({ name: orphanSidecar(T_DEC3), data: ORPHAN_LABEL });
    assert.equal(h.fs.isFile(DECEMBER), false);
  });
});

describe('HistoryCore archives: a foreign .meta.json record when Purge drops the last version (HK-62)', () => {
  /** October with one expired version of main.ts and `other` as the second record; then Purge with a 30-day limit. */
  async function purgeTheMonth(other: { name: string; data: string }): Promise<ArchiveHarness> {
    const h = archived({ settings: { daysLimit: 30, maxVersionsPerFile: 0 } });
    h.archive.plant(OCTOBER, [{ name: mainEntry(T_OCT), data: 'expired main' }, other]);
    assert.equal(await h.core.purge(), 1, 'setup: the expired version is purged');
    return h;
  }

  it('HK-62: keeps the archive and the bytes of a foreign record when Purge drops its last version', async () => {
    const h = await purgeTheMonth({ name: FOREIGN, data: FOREIGN_TEXT });
    await assertForeignKept(h, OCTOBER);
  });

  it('HK-62: still deletes the archive when Purge drops its last version and only a timestamped orphan sidecar is left (guard)', async () => {
    const h = await purgeTheMonth({ name: orphanSidecar(T_OCT), data: ORPHAN_LABEL });
    assert.equal(h.fs.isFile(OCTOBER), false);
  });
});

describe('HistoryCore archives: a foreign .meta.json record when a move takes the last version out of the archive (HK-62)', () => {
  /** Alpha's December with one labeled version of main.ts and `other`; main.ts moved to beta on disk. */
  function seeded(other: { name: string; data: string }, options: HarnessOptions = {}): ArchiveHarness {
    const h = archived(options);
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'main' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT },
      other,
    ]);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    return h;
  }

  it('HK-62: keeps the source archive and the bytes of a foreign record when a rename into another project moves its last version', async () => {
    const h = seeded({ name: FOREIGN, data: FOREIGN_TEXT });
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await h.archive.names(BETA_DECEMBER), [mainEntry(T_DEC2), mainEntry(T_DEC2) + META], 'setup: the version should have moved');
    await assertForeignKept(h, DECEMBER);
  });

  it('HK-62: keeps the source archive and the bytes of a foreign record when a rename into a root that takes no archives extracts its last version', async () => {
    const h = seeded({ name: FOREIGN, data: FOREIGN_TEXT }, { settings: { storageArchive: 'off' } });
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T_DEC2}.ts`), 'main', 'setup: the version should have been extracted');
    await assertForeignKept(h, DECEMBER);
  });

  it('HK-62: still deletes the source archive when a rename into another project moves its last version and only a timestamped orphan sidecar is left (guard)', async () => {
    const h = seeded({ name: orphanSidecar(T_DEC3), data: ORPHAN_LABEL });
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await h.archive.names(BETA_DECEMBER), [mainEntry(T_DEC2), mainEntry(T_DEC2) + META], 'setup: the version should have moved');
    assert.equal(h.fs.isFile(DECEMBER), false);
  });
});
