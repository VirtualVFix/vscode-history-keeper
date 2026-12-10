// HK-31, a later matching-copy retry: a copy that this run did not write may be visible and still not durable (an earlier
// hold was cut short before its folder sync, or that sync failed and so did the removal of its file). Every step that
// claims or deletes something because such a copy holds the same bytes first makes the copy durable: the archive's or the
// plain file's bytes, then its folder and each folder above it up to the storage root. When a sync fails, nothing is
// claimed or deleted. The recording disk of `durableDisk.ts` tells durable names and bytes from visible ones.
import * as assert from 'node:assert/strict';
import type { FsCall } from './fakeFileSystem';
import { watchDurability, type DurableDisk, type OldPair, type PairPlace } from './durableDisk';
import { NOW, SECOND, sidecarText, utf8, type ArchiveHarness } from './helpers';
import { archived, writePlain } from './intakeFakes';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';

const ROOT = '/w/alpha/.history';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const BETA_ROOT = '/w/beta/.history';
const BETA_ARCHIVE = `${BETA_ROOT}/history-2026-12.zip`;
const SRC = '/w/alpha/src/main.ts';
const BETA_SRC = '/w/beta/src/main.ts';
const META = '.meta.json';

const T1 = '20261201100000';
/** An agent checkpoint a minute before the harness's now. */
const T_AG = '20261204115900';

const MAIN_ENTRY = `src/main_${T1}.ts`;
const MAIN = `${ROOT}/${MAIN_ENTRY}`;
const MAIN_TEXT = 'main, december';

/** A user's label. */
const LABEL = sidecarText({ kind: 'checkpoint', note: 'before the refactor' });
/** An agent's checkpoint label. */
const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

/** An old pair `name` holding `text`, with `label` when given, which counts at each of `places`. */
function pairAt(name: string, text: string, label: string | undefined, places: readonly PairPlace[]): OldPair {
  return label === undefined ? { name, data: utf8(text), places } : { name, data: utf8(text), sidecar: utf8(label), places };
}

/** Starts the record on `h` and checks that a crash keeps every pair before the operation. */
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

/** The index in `calls` of the first call that `match` accepts; -1 when none does. */
function indexOf(calls: readonly FsCall[], match: (call: FsCall) => boolean): number {
  return calls.findIndex(match);
}

/** The plain port's renames that take the file at `publicPath` (a claim renames it to a staged name). */
function claimsOf(h: ArchiveHarness, publicPath: string): FsCall[] {
  return h.fs.callsOf('rename').filter((call) => call.path === publicPath);
}

/**
 * Runs `pass` once with the sync of the storage root failing and the removal of the archive file it created failing too:
 * the archive stays visible with the pair in it, its name never confirmed, and the plain files stay. Then the root's syncs
 * work again unless `keepFailing`.
 */
async function leaveUnconfirmedArchive(h: ArchiveHarness, disk: DurableDisk, pass: () => Promise<void>, entry: string, keepFailing = false): Promise<void> {
  disk.failFolderSyncs(ROOT);
  h.archive.files.failNext('unlink', ARCHIVE);
  await pass().catch(() => undefined);
  assert.ok(h.fs.isFile(ARCHIVE), 'setup: the first attempt left no archive file');
  assert.ok(((await h.archive.names(ARCHIVE)) ?? []).includes(entry),'setup: the archive the first attempt left does not hold the pair');
  if (!keepFailing) {
    disk.allowFolderSyncs(ROOT);
  }
  h.fs.clearCalls();
}

describe('HK-31: a migration retry that finds its plain pair in an archive whose folder sync failed', () => {
  /** A labeled December version, plain; December's archive doesn't exist yet. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    writePlain(h, MAIN, MAIN_TEXT, LABEL);
    const disk = watch(h, [pairAt(MAIN_ENTRY, MAIN_TEXT, LABEL, [{ root: ROOT, entry: MAIN_ENTRY }])]);
    return { h, disk };
  }

  it('HK-31: syncs the archive and the storage root before it claims the plain pair, so a crash keeps a copy', async () => {
    const { h, disk } = seeded();
    await leaveUnconfirmedArchive(h, disk, () => h.core.migrate(), MAIN_ENTRY);
    await h.core.migrate();
    assert.equal(h.fs.isFile(MAIN), false, 'setup: the retry did not claim the plain version');
    assertAlwaysKept(disk);
    const calls = h.fs.callsOf('syncFile', 'syncFolder', 'rename');
    const claim = indexOf(calls, (call) => call.op === 'rename' && call.path === MAIN);
    const fileSync = indexOf(calls, (call) => call.op === 'syncFile' && call.path === ARCHIVE);
    const folderSync = indexOf(calls, (call) => call.op === 'syncFolder' && call.path === ROOT);
    assert.ok(fileSync >= 0 && fileSync < claim, `the archive's bytes were not synced before the claim: ${JSON.stringify(calls)}`);
    assert.ok(folderSync >= 0 && folderSync < claim, `the storage root was not synced before the claim: ${JSON.stringify(calls)}`);
  });

  it('HK-31: keeps the plain pair and claims nothing when the sync of the storage root fails on the retry', async () => {
    const { h, disk } = seeded();
    await leaveUnconfirmedArchive(h, disk, () => h.core.migrate(), MAIN_ENTRY, true);
    await h.core.migrate().catch(() => undefined);
    assert.deepEqual(claimsOf(h, MAIN), [], 'the plain version was claimed');
    assert.deepEqual([h.fs.text(MAIN), h.fs.text(MAIN + META)], [MAIN_TEXT, LABEL]);
    assert.deepEqual(disk.violations, []);
  });

  it("HK-31: keeps the plain pair and claims nothing when the sync of the archive's bytes fails on the retry", async () => {
    const { h, disk } = seeded();
    await leaveUnconfirmedArchive(h, disk, () => h.core.migrate(), MAIN_ENTRY);
    disk.failDataSyncsUnder(ROOT);
    await h.core.migrate().catch(() => undefined);
    assert.deepEqual(claimsOf(h, MAIN), [], 'the plain version was claimed');
    assert.deepEqual([h.fs.text(MAIN), h.fs.text(MAIN + META)], [MAIN_TEXT, LABEL]);
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: a sweep retry that finds an agent checkpoint in an archive whose folder sync failed', () => {
  const AG_ENTRY = `src/main_${T_AG}.ts`;
  const AG = `${ROOT}/${AG_ENTRY}`;

  it('HK-31: syncs the archive and the storage root before it claims the checkpoint, so a crash keeps a copy', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL);
    const disk = watch(h, [pairAt(AG_ENTRY, 'agent checkpoint', AGENT_LABEL, [{ root: ROOT, entry: AG_ENTRY }])]);
    await leaveUnconfirmedArchive(h, disk, () => h.core.sweep(), AG_ENTRY);
    await h.core.sweep();
    assert.equal(h.fs.isFile(AG), false, 'setup: the retry did not claim the checkpoint');
    assertAlwaysKept(disk);
  });
});

describe('HK-31: an append into an archive that this hold did not create', () => {
  const OTHER_ENTRY = `src/other_${T1}.ts`;

  /** A plain December pair, and December's archive with another version in it, written after the record started: its name and bytes are not durable. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    writePlain(h, MAIN, MAIN_TEXT, LABEL);
    const disk = watch(h, [pairAt(MAIN_ENTRY, MAIN_TEXT, LABEL, [{ root: ROOT, entry: MAIN_ENTRY }])]);
    h.archive.plant(ARCHIVE, [{ name: OTHER_ENTRY, data: 'another version' }]);
    return { h, disk };
  }

  it("HK-31: syncs the storage root before it claims the pair it appended, so a crash keeps a copy", async () => {
    const { h, disk } = seeded();
    await h.core.migrate();
    assert.equal(h.fs.isFile(MAIN), false, 'setup: the migration did not claim the plain version');
    assertAlwaysKept(disk);
  });

  it('HK-31: keeps the plain pair and claims nothing when the sync of the storage root fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(ROOT);
    await h.core.migrate().catch(() => undefined);
    assert.deepEqual(claimsOf(h, MAIN), [], 'the plain version was claimed');
    assert.deepEqual([h.fs.text(MAIN), h.fs.text(MAIN + META)], [MAIN_TEXT, LABEL]);
    assert.deepEqual(disk.violations, []);
  });

  it('HK-31: says the pair stayed plain, naming the archive, when the sync of the storage root fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(ROOT);
    await h.core.migrate().catch(() => undefined);
    assert.ok(
      h.log.warnings.some((line) => line.startsWith('Kept 1 plain versions:') && line.includes(ARCHIVE)),
      `no warning says the version stayed plain: ${JSON.stringify(h.log.warnings)}`,
    );
  });
});

describe('HK-31: the cleanup of a staged copy that an archive holds', () => {
  const STAGED = `${MAIN}.0a1b2c3d${TEMP_SUFFIX}`;

  /** December's archive holding the pair, and a staged copy of the version an hour old. */
  function seeded(): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_ENTRY, data: MAIN_TEXT },
      { name: MAIN_ENTRY + META, data: LABEL },
    ]);
    h.fs.writeOutside(STAGED, MAIN_TEXT, NOW - 60 * 60 * SECOND);
    return h;
  }

  it('HK-31: syncs the archive and the storage root before it deletes the staged copy', async () => {
    const h = seeded();
    await h.core.migrate();
    assert.equal(h.fs.isFile(STAGED), false, 'setup: the migration did not delete the staged copy');
    const calls = h.fs.callsOf('syncFile', 'syncFolder', 'deleteFile');
    const deleted = indexOf(calls, (call) => call.op === 'deleteFile' && call.path === STAGED);
    const fileSync = indexOf(calls, (call) => call.op === 'syncFile' && call.path === ARCHIVE);
    const folderSync = indexOf(calls, (call) => call.op === 'syncFolder' && call.path === ROOT);
    assert.ok(fileSync >= 0 && fileSync < deleted, `the archive's bytes were not synced before the delete: ${JSON.stringify(calls)}`);
    assert.ok(folderSync >= 0 && folderSync < deleted, `the storage root was not synced before the delete: ${JSON.stringify(calls)}`);
  });

  it('HK-31: keeps the staged copy when the sync of the storage root fails', async () => {
    const h = seeded();
    watchDurability(h, []).failFolderSyncs(ROOT);
    await h.core.migrate().catch(() => undefined);
    assert.equal(h.fs.text(STAGED), MAIN_TEXT);
  });
});

describe('HK-31: a move into another root whose archive already holds the version', () => {
  /** Alpha's December holds the pair; beta's December, written after the record started, holds it too: not durable yet. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_ENTRY, data: MAIN_TEXT },
      { name: `src/util_${T1}.ts`, data: 'util' },
    ]);
    h.fs.mkdirOutside(BETA_ROOT);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    const places = [
      { root: ROOT, entry: MAIN_ENTRY },
      { root: BETA_ROOT, entry: MAIN_ENTRY },
    ];
    const disk = watch(h, [pairAt(MAIN_ENTRY, MAIN_TEXT, undefined, places)]);
    h.archive.plant(BETA_ARCHIVE, [{ name: MAIN_ENTRY, data: MAIN_TEXT }]);
    return { h, disk };
  }

  it("HK-31: syncs the destination archive's bytes before it takes the version out of the source, so a crash keeps a copy", async () => {
    const { h, disk } = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.deepEqual(await h.archive.names(ARCHIVE), [`src/util_${T1}.ts`], 'setup: the move took the version out of the source archive');
    assertAlwaysKept(disk);
  });

  it("HK-31: keeps the version in the source archive when the sync of the destination archive's bytes fails", async () => {
    const { h, disk } = seeded();
    disk.failDataSyncsUnder(BETA_ROOT);
    await h.core.moveHistory(SRC, BETA_SRC).catch(() => undefined);
    assert.deepEqual(await h.archive.names(ARCHIVE), [MAIN_ENTRY, `src/util_${T1}.ts`]);
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: a rename whose new name another part of the month holds', () => {
  const RENAMED_SRC = '/w/alpha/src/renamed.ts';
  const RENAMED_ENTRY = `src/renamed_${T1}.ts`;

  /** December's first part holds main.ts; its second part, written after the record started, holds the same bytes under the new name. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_ENTRY, data: MAIN_TEXT },
      { name: `src/util_${T1}.ts`, data: 'util' },
    ]);
    h.fs.writeOutside(RENAMED_SRC, 'renamed');
    const places = [
      { root: ROOT, entry: MAIN_ENTRY },
      { root: ROOT, entry: RENAMED_ENTRY },
    ];
    const disk = watch(h, [pairAt(MAIN_ENTRY, MAIN_TEXT, undefined, places)]);
    h.archive.plant(PART_2, [{ name: RENAMED_ENTRY, data: MAIN_TEXT }]);
    return { h, disk };
  }

  it('HK-31: syncs the other part before it drops the version as a copy, so a crash keeps one', async () => {
    const { h, disk } = seeded();
    await h.core.moveHistory(SRC, RENAMED_SRC);
    assert.deepEqual(await h.archive.names(ARCHIVE), [`src/util_${T1}.ts`], 'setup: the rename did not drop the version as a copy');
    assertAlwaysKept(disk);
  });

  it('HK-31: keeps the version under its old name when the sync of the storage root fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(ROOT);
    await h.core.moveHistory(SRC, RENAMED_SRC).catch(() => undefined);
    assert.deepEqual(await h.archive.names(ARCHIVE), [MAIN_ENTRY, `src/util_${T1}.ts`]);
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: a plain move onto the same version at the destination', () => {
  const BETA_MAIN = `${BETA_ROOT}/${MAIN_ENTRY}`;

  /** Archives off. Alpha holds the plain pair; beta's copy, written after the record started, is not durable yet. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived({ settings: { storageArchive: 'off' } });
    writePlain(h, MAIN, MAIN_TEXT, LABEL);
    h.fs.mkdirOutside(BETA_ROOT);
    h.fs.writeOutside(BETA_SRC, 'moved to beta');
    const places = [
      { root: ROOT, entry: MAIN_ENTRY },
      { root: BETA_ROOT, entry: MAIN_ENTRY },
    ];
    const disk = watch(h, [pairAt(MAIN_ENTRY, MAIN_TEXT, LABEL, places)]);
    writePlain(h, BETA_MAIN, MAIN_TEXT, LABEL);
    return { h, disk };
  }

  it("HK-31: syncs the destination's pair and folders before it deletes the source pair, so a crash keeps a copy", async () => {
    const { h, disk } = seeded();
    await h.core.moveHistory(SRC, BETA_SRC);
    assert.equal(h.fs.isFile(MAIN), false, 'setup: the move did not drop the source pair');
    assertAlwaysKept(disk);
  });

  it('HK-31: keeps the source pair, named in the log, when the sync of the destination folder fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(`${BETA_ROOT}/src`);
    await h.core.moveHistory(SRC, BETA_SRC).catch(() => undefined);
    assert.deepEqual([h.fs.text(MAIN), h.fs.text(MAIN + META)], [MAIN_TEXT, LABEL]);
    assert.ok(
      h.log.warnings.some((line) => line.startsWith(`Left ${MAIN} where it is:`)),
      `no warning names the source pair that stays: ${JSON.stringify(h.log.warnings)}`,
    );
    assert.deepEqual(disk.violations, []);
  });
});

describe('HK-31: a folder move onto a file with the same bytes', () => {
  const NOTES_ENTRY = 'src/notes.txt';
  const LIB_NOTES = `${ROOT}/lib/notes.txt`;

  /** Archives off. Alpha's src history folder holds a file that is no version; lib's history folder, made after the record started, holds the same bytes. */
  function seeded(): { h: ArchiveHarness; disk: DurableDisk } {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.fs.writeOutside(`${ROOT}/${NOTES_ENTRY}`, 'notes');
    h.fs.mkdirOutside('/w/alpha/lib');
    const places = [
      { root: ROOT, entry: NOTES_ENTRY },
      { root: ROOT, entry: 'lib/notes.txt' },
    ];
    const disk = watch(h, [pairAt(NOTES_ENTRY, 'notes', undefined, places)]);
    h.fs.writeOutside(LIB_NOTES, 'notes');
    return { h, disk };
  }

  it('HK-31: syncs the file at the destination and its folders before it deletes the source, so a crash keeps a copy', async () => {
    const { h, disk } = seeded();
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.isFile(`${ROOT}/${NOTES_ENTRY}`), false, 'setup: the move did not drop the source file');
    assertAlwaysKept(disk);
  });

  it('HK-31: keeps the source file when the sync of the destination folder fails', async () => {
    const { h, disk } = seeded();
    disk.failFolderSyncs(`${ROOT}/lib`);
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib').catch(() => undefined);
    assert.equal(h.fs.text(`${ROOT}/${NOTES_ENTRY}`), 'notes');
    assert.deepEqual(disk.violations, []);
  });
});
