// HK-31: a conversion never retires the copy of a version a crash would keep before its replacement is one too. Migration
// and the sweep claim and delete plain pairs only once the archive that holds them is durable (its bytes, its name, and the
// names of the folders above it); Unpack rewrites or deletes an archive only once the plain pairs it wrote are; a move of
// archived versions into plain files removes them from the source archives only once the plain pairs are. A recording disk
// (`durableDisk.ts`) tells durable names and bytes from visible ones and checks every old pair after each call that can take
// a copy away. A folder sync that fails stops the cleanup, and the source stays.
import * as assert from 'node:assert/strict';
import { watchDurability, type DurableDisk, type OldPair, type PairPlace } from './durableDisk';
import { sidecarText, utf8, type ArchiveHarness } from './helpers';
import { archived, writePlain } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const BETA_ROOT = '/w/beta/.history';
const SRC = '/w/alpha/src/main.ts';
const BETA_SRC = '/w/beta/src/main.ts';
const META = '.meta.json';

const T_NOV = '20261115100000';
const T1 = '20261201100000';
const T2 = '20261202100000';
/** An agent checkpoint a minute before the harness's now. */
const T_AG = '20261204115900';

/** A user's label. */
const LABEL = sidecarText({ kind: 'checkpoint', note: 'before the refactor' });
/** An agent's checkpoint label. */
const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

/** An old pair: `entry` holding `text`, with `label` when given, which counts at each of `roots`. */
function pairOf(entry: string, text: string, label: string | undefined, roots: readonly string[]): OldPair {
  const places: PairPlace[] = roots.map((root) => ({ root, entry }));
  return label === undefined ? { name: entry, data: utf8(text), places } : { name: entry, data: utf8(text), sidecar: utf8(label), places };
}

/** Starts the record on `h` and checks that a crash keeps every pair before the operation, so no check below passes by a wrong place. */
function watch(h: ArchiveHarness, pairs: readonly OldPair[]): DurableDisk {
  const disk = watchDurability(h, pairs);
  for (const pair of pairs) {
    assert.ok(disk.keepsCopyOf(pair), `setup: a crash keeps no copy of ${pair.name} before the operation`);
  }
  return disk;
}

/** The record found a copy a crash would keep of every old pair at every check, and it checked at least once. */
function assertAlwaysKept(disk: DurableDisk): void {
  assert.deepEqual(disk.violations, []);
  assert.ok(disk.checks > 0, 'setup: no call took a copy away');
}

describe('HK-31: the migration into a new month archive', () => {
  const MAIN = `${DIR}/main_${T1}.ts`;
  const UTIL = `${DIR}/util_${T2}.ts`;

  /** December's archive doesn't exist; a labeled and a classic plain version of December. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    writePlain(h, MAIN, 'main, december', LABEL);
    writePlain(h, UTIL, 'util, december');
    const disk = watch(h, [pairOf(`src/main_${T1}.ts`, 'main, december', LABEL, [ROOT]), pairOf(`src/util_${T2}.ts`, 'util, december', undefined, [ROOT])]);
    return { h, disk };
  }

  it('HK-31: keeps a copy a crash would keep of every pair while the migration claims and deletes the plain files', async () => {
    const { h, disk } = seeded();
    await h.core.migrate();
    assert.deepEqual(h.fs.filePaths(DIR), [], 'setup: the migration moved every pair');
    assertAlwaysKept(disk);
  });

  it("HK-31: keeps the plain pairs at their names when the sync of the new archive's folder fails", async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(ROOT);
    await h.core.migrate().catch(() => undefined);
    assert.deepEqual(
      [h.fs.text(MAIN), h.fs.text(MAIN + META), h.fs.text(UTIL)],
      ['main, december', LABEL, 'util, december'],
    );
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: the sweep of an agent checkpoint into a new month archive', () => {
  const AG = `${DIR}/main_${T_AG}.ts`;
  const AG_ENTRY = `src/main_${T_AG}.ts`;

  /** December's archive doesn't exist; a quiet agent checkpoint. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL);
    const disk = watch(h, [pairOf(AG_ENTRY, 'agent checkpoint', AGENT_LABEL, [ROOT])]);
    return { h, disk };
  }

  it('HK-31: keeps a copy a crash would keep of the agent checkpoint while the sweep claims and deletes its plain files', async () => {
    const { h, disk } = seeded();
    await h.core.sweep();
    assert.equal(h.fs.isFile(AG), false, 'setup: the sweep moved the checkpoint');
    assertAlwaysKept(disk);
  });

  it("HK-31: keeps the agent checkpoint at its plain names when the sync of the new archive's folder fails", async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(ROOT);
    await h.core.sweep().catch(() => undefined);
    assert.deepEqual([h.fs.text(AG), h.fs.text(AG + META)], ['agent checkpoint', AGENT_LABEL]);
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: Unpack into a new nested version folder', () => {
  /** A labeled version two folders down; neither folder exists as a plain folder yet. */
  const NESTED = `src/deep/main_${T1}.ts`;
  const NESTED_PLAIN = `${ROOT}/${NESTED}`;
  const NESTED_PAIR = pairOf(NESTED, 'nested', LABEL, [ROOT]);

  /** December holds the nested pair, and with `keep` an entry that is not a version, so the archive is rewritten, not deleted. */
  function seeded(keep = false): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: NESTED, data: 'nested' },
      { name: NESTED + META, data: LABEL },
      ...(keep ? [{ name: 'src/notes.txt', data: 'not a version' }] : []),
    ]);
    const disk = watch(h, [NESTED_PAIR]);
    return { h, disk };
  }

  it('HK-31: keeps a copy a crash would keep of the archived pair while Unpack deletes the archive it emptied', async () => {
    const { h, disk } = seeded();
    await h.core.unpack();
    assert.equal(h.fs.text(NESTED_PLAIN), 'nested', 'setup: Unpack wrote the plain version');
    assert.equal(h.fs.isFile(ARCHIVE), false, 'setup: Unpack deleted the archive');
    assertAlwaysKept(disk);
  });

  it('HK-31: keeps a copy a crash would keep of the archived pair while Unpack rewrites the archive without it', async () => {
    const { h, disk } = seeded(true);
    await h.core.unpack();
    assert.deepEqual(await h.archive.names(ARCHIVE), ['src/notes.txt'], 'setup: Unpack rewrote the archive');
    assertAlwaysKept(disk);
  });

  for (const [what, folder] of [
    ['the new version folder', `${ROOT}/src/deep`],
    ['the new folder above it', `${ROOT}/src`],
    ['the storage root', ROOT],
  ] as const) {
    it(`HK-31: keeps every entry in the archive when the sync of ${what} fails`, async () => {
      const { h, disk } = seeded();
      disk.failFolderSyncs(folder);
      await h.core.unpack();
      assert.deepEqual(await h.archive.names(ARCHIVE), [NESTED, NESTED + META]);
      assert.deepEqual(disk.violations, []);
    });
  }

  it('HK-31: keeps every entry in the archive when the data sync of a placed file fails', async () => {
    const { h, disk } = seeded();
    disk.failDataSyncsUnder(`${ROOT}/src`);
    await h.core.unpack();
    assert.deepEqual(await h.archive.names(ARCHIVE), [NESTED, NESTED + META]);
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: a move of archived versions into plain files of another root', () => {
  const T2_ENTRY = `src/main_${T2}.ts`;
  const NOV_ENTRY = `src/main_${T_NOV}.ts`;

  /**
   * Archives off. Alpha's December holds an agent checkpoint of main.ts (T2) next to a version of util.ts; November holds
   * T_NOV. main.ts moved to beta, whose storage root exists, with no `src` folder in it yet.
   */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.archive.plant(ARCHIVE, [
      { name: T2_ENTRY, data: 'archived two' },
      { name: T2_ENTRY + META, data: AGENT_LABEL },
      { name: `src/util_${T2}.ts`, data: 'util' },
    ]);
    h.archive.plant(NOVEMBER, [{ name: NOV_ENTRY, data: 'november' }]);
    h.fs.mkdirOutside(BETA_ROOT);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    const disk = watch(h, [pairOf(T2_ENTRY, 'archived two', AGENT_LABEL, [ROOT, BETA_ROOT]), pairOf(NOV_ENTRY, 'november', undefined, [ROOT, BETA_ROOT])]);
    return { h, disk };
  }

  it('HK-31: keeps a copy a crash would keep of every moved pair while the move removes them from the source archives', async () => {
    const { h, disk } = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.text(`${BETA_ROOT}/${T2_ENTRY}`), 'archived two', 'setup: the move wrote the plain version');
    assert.deepEqual(await h.archive.names(ARCHIVE), [`src/util_${T2}.ts`], 'setup: the move took the version out of the source archive');
    assertAlwaysKept(disk);
  });

  it('HK-31: keeps the moved versions in the source archives when the sync of the new destination folder fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(`${BETA_ROOT}/src`);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      { december: await h.archive.names(ARCHIVE), november: await h.archive.names(NOVEMBER) },
      { december: [T2_ENTRY, T2_ENTRY + META, `src/util_${T2}.ts`], november: [NOV_ENTRY] },
    );
    assert.deepEqual(disk.violations, []);
  });

  it('HK-31 names each source archive that stays, and goes on to the next one, when the sync of the new destination folder fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(`${BETA_ROOT}/src`);
    await h.core.moveHistory(SRC, BETA_SRC);
    for (const archivePath of [NOVEMBER, ARCHIVE]) {
      assert.notDeepEqual(
        h.log.warnings.filter((line) => line.includes(archivePath) && line.includes('its versions stay here')),
        [],
        `no warning says that ${archivePath} keeps its versions`,
      );
    }
  });

  it('HK-31 still moves the next source archive when the sync of the new destination folder fails once', async () => {
    const { h, disk } = seeded();
    // November is the first archive the move lands; the failure is the only one, so December lands after it.
    h.fs.failNext('syncFolder', (call) => call.path === `${BETA_ROOT}/src`);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      { december: await h.archive.names(ARCHIVE), november: await h.archive.names(NOVEMBER) },
      { december: [`src/util_${T2}.ts`], november: [NOV_ENTRY] },
    );
    assert.notDeepEqual(
      h.log.warnings.filter((line) => line.includes(NOVEMBER) && line.includes('its versions stay here')),
      [],
    );
    assert.deepEqual(disk.violations, []);
  });

  it('HK-31 names the destination folder, not the source archive, as what could not be flushed', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(`${BETA_ROOT}/src`);
    await h.core.moveHistory(SRC, BETA_SRC);
    const flushLines = h.log.warnings.filter((line) => line.includes("Couldn't flush"));
    assert.notDeepEqual(flushLines, [], 'setup: no warning says that something could not be flushed');
    assert.deepEqual(
      flushLines.filter((line) => !line.includes(`Couldn't flush ${BETA_ROOT}/src:`)),
      [],
      'a warning names something else than the destination folder as what could not be flushed',
    );
  });

  it('HK-31: keeps the moved versions in the source archives when the sync of the destination storage root fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(BETA_ROOT);
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(
      { december: await h.archive.names(ARCHIVE), november: await h.archive.names(NOVEMBER) },
      { december: [T2_ENTRY, T2_ENTRY + META, `src/util_${T2}.ts`], november: [NOV_ENTRY] },
    );
    assert.deepEqual(disk.violations, []);
  });
});
