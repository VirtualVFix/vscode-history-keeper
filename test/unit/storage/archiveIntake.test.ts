// Plain versions into monthly archives through HistoryCore: the migration of every root (`migrate`), and the sweep of
// quiet agent checkpoints (`notePlainChange` with fake timers, and `sweep`). Both crossed with name clashes, a migration
// stopped after each step, batches, a checkpoint deleted before its claim, and the HK-06 host gap on the claim.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { lockPathOf, tempPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { SaveOutcome } from '../../../src/contracts';
import { ArchiveIntake, INTAKE_BATCH_SIZE } from '../../../src/core/storage/archiveIntake';
import { ArchiveStore } from '../../../src/core/storage/archiveStore';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import { track, until } from '../archive/lockTestKit';
import { FakeFileSystem, RecordingLog, type FsCall } from './fakeFileSystem';
import { settle } from './fakeTimers';
import { assertReadStopsAt, growBeforeRead, GROWN as GROWN_TEXT } from './growingFiles';
import {
  ALPHA,
  ArchiveKit,
  ALPHA_HASH,
  DATA,
  DAY,
  FALLBACK,
  NOW,
  NOW_STAMP,
  SECOND,
  pathsOf,
  savedVersion,
  sidecarText,
  utf8,
  type ArchiveHarness,
} from './helpers';
import {
  advanceInSteps,
  archived,
  beforeClaim,
  filesHolding,
  filesWithoutTemp,
  freshCore,
  gateFolderLooks,
  isClaimOf,
  isStagedNameOf,
  linesNaming,
  parkWarnings,
  renameLikeHost,
  renamesOnto,
  replaceDuringHold,
  settleLonger,
  settleUntil,
  sortedNames,
  stagedFilesOf,
  tempFilesIn,
  waitFor,
  writePlain,
  type ClaimHook,
} from './intakeFakes';

const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const BETA_ROOT = '/w/beta/.history';
const BETA_ARCHIVE = `${BETA_ROOT}/history-2026-12.zip`;
const EXTERNAL = `${FALLBACK}/_external`;
const EXTERNAL_ARCHIVE = `${EXTERNAL}/history-2026-12.zip`;
const META = '.meta.json';

const T_NOV = '20261115100000';
const T1 = '20261201100000';
const T2 = '20261202100000';

/** A user's label. */
const LABEL = sidecarText({ kind: 'checkpoint', note: 'before the refactor' });
/** An agent's checkpoint label. */
const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

/** A plain version on disk and where it belongs once archived. */
interface Seeded {
  readonly plain: string;
  readonly archive: string;
  readonly entry: string;
  readonly text: string;
  readonly sidecar?: string;
}

/** A version of `main.ts` in December with a user's label. */
const MAIN_DEC: Seeded = { plain: `${DIR}/main_${T1}.ts`, archive: ARCHIVE, entry: `src/main_${T1}.ts`, text: 'main, december', sidecar: LABEL };
/** A version of `main.ts` in November, classic: no sidecar. */
const MAIN_NOV: Seeded = { plain: `${DIR}/main_${T_NOV}.ts`, archive: NOVEMBER, entry: `src/main_${T_NOV}.ts`, text: 'main, november' };
/** A version of `util.ts` with an agent's label. */
const UTIL_DEC: Seeded = { plain: `${DIR}/util_${T2}.ts`, archive: ARCHIVE, entry: `src/util_${T2}.ts`, text: 'util', sidecar: AGENT_LABEL };
/** A version of a file at the project root. */
const README_DEC: Seeded = { plain: `${ROOT}/README_${T2}.md`, archive: ARCHIVE, entry: `README_${T2}.md`, text: 'readme' };
/** A classic version in nested folders. */
const DEEP_DEC: Seeded = { plain: `${DIR}/deep/er/x.test_${T1}.ts`, archive: ARCHIVE, entry: `src/deep/er/x.test_${T1}.ts`, text: 'deep, classic' };
/** A version under a unicode folder and file name. */
const UNICODE_DEC: Seeded = { plain: `${ROOT}/документы/файл_${T1}.md`, archive: ARCHIVE, entry: `документы/файл_${T1}.md`, text: 'д', sidecar: LABEL };

/** Every plain version the alpha root starts with in the migration tests. */
const ALPHA_VERSIONS: readonly Seeded[] = [MAIN_DEC, MAIN_NOV, UTIL_DEC, README_DEC, DEEP_DEC, UNICODE_DEC];

/** Writes each seeded version, and its sidecar, as plain files. */
function seed(h: ArchiveHarness, versions: readonly Seeded[]): void {
  for (const version of versions) {
    writePlain(h, version.plain, version.text, version.sidecar);
  }
}

/** The sorted entry names `versions` give `archivePath`: each version, and its sidecar entry when it has one. */
function expectedNames(versions: readonly Seeded[], archivePath: string): string[] {
  return versions
    .filter((version) => version.archive === archivePath)
    .flatMap((version) => (version.sidecar === undefined ? [version.entry] : [version.entry, version.entry + META]))
    .sort();
}

/** Each archive of `versions` holds exactly their entries, each once. */
async function assertArchivesHold(h: ArchiveHarness, versions: readonly Seeded[]): Promise<void> {
  for (const archivePath of new Set(versions.map((version) => version.archive))) {
    const names = (await h.archive.names(archivePath)) ?? [];
    assert.equal(new Set(names).size, names.length, `${archivePath} holds an entry twice: ${JSON.stringify(names)}`);
    assert.deepEqual([...names].sort(), expectedNames(versions, archivePath), archivePath);
  }
}

/** Each archived entry of `versions`, and its sidecar entry, holds the bytes of the plain file it came from. */
async function assertSameBytes(h: ArchiveHarness, versions: readonly Seeded[]): Promise<void> {
  for (const version of versions) {
    const names = (await h.archive.names(version.archive)) ?? [];
    assert.ok(names.includes(version.entry), `${version.entry} is not in ${version.archive}: ${JSON.stringify(names)}`);
    assert.equal(await h.archive.text(version.archive, version.entry), version.text, version.entry);
    if (version.sidecar !== undefined) {
      assert.equal(await h.archive.text(version.archive, version.entry + META), version.sidecar, version.entry + META);
    }
  }
}

/** No plain version or sidecar of `versions` is left at its public name. */
function assertPlainGone(h: ArchiveHarness, versions: readonly Seeded[]): void {
  const left = versions.flatMap((version) => [version.plain, version.plain + META]).filter((filePath) => h.fs.isFile(filePath));
  assert.deepEqual(left, [], 'plain files were left at their public names');
}

/** The `Moved ...` info lines. */
function movedLines(h: ArchiveHarness): string[] {
  return h.log.infos.filter((line) => line.startsWith('Moved '));
}

describe('HistoryCore.migrate: plain versions into the archives of their months', () => {
  it("puts each plain version of a project root into the archive of its own month, by the version's name", async () => {
    const h = archived();
    seed(h, ALPHA_VERSIONS);
    await h.core.migrate();
    await assertArchivesHold(h, ALPHA_VERSIONS);
  });

  it('keeps the bytes of every version and sidecar it moves', async () => {
    const h = archived();
    seed(h, ALPHA_VERSIONS);
    await h.core.migrate();
    await assertSameBytes(h, ALPHA_VERSIONS);
  });

  it('deletes the plain versions and sidecars it moved', async () => {
    const h = archived();
    seed(h, ALPHA_VERSIONS);
    await h.core.migrate();
    assertPlainGone(h, ALPHA_VERSIONS);
    assert.deepEqual(h.fs.filePaths(ROOT), [NOVEMBER, ARCHIVE].sort());
  });

  it('prunes the folders the move emptied and keeps the storage root', async () => {
    const h = archived();
    seed(h, ALPHA_VERSIONS);
    await h.core.migrate();
    assert.equal(h.fs.isFolder(`${DIR}/deep/er`), false, `${DIR}/deep/er was left`);
    assert.equal(h.fs.isFolder(`${DIR}/deep`), false, `${DIR}/deep was left`);
    assert.equal(h.fs.isFolder(DIR), false, `${DIR} was left`);
    assert.equal(h.fs.isFolder(`${ROOT}/документы`), false, `${ROOT}/документы was left`);
    assert.equal(h.fs.isFolder(ROOT), true);
  });

  it('keeps a folder that still holds a file that is not a version', async () => {
    const h = archived();
    seed(h, [MAIN_DEC]);
    h.fs.writeOutside(`${DIR}/notes.txt`, 'not a version');
    await h.core.migrate();
    assert.deepEqual(await sortedNames(h, ARCHIVE), expectedNames([MAIN_DEC], ARCHIVE));
    assert.equal(h.fs.text(`${DIR}/notes.txt`), 'not a version');
  });

  it('lists each moved version once, through its archive', async () => {
    const h = archived();
    seed(h, ALPHA_VERSIONS);
    await h.core.migrate();
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${MAIN_DEC.entry}`, `${NOVEMBER}/${MAIN_NOV.entry}`]);
    assert.deepEqual(pathsOf(await h.core.listVersions(UTIL)), [`${ARCHIVE}/${UTIL_DEC.entry}`]);
  });

  it('keeps the kind, note and source of a version with a sidecar', async () => {
    const h = archived();
    seed(h, [UTIL_DEC]);
    await h.core.migrate();
    const [listed] = await h.core.listVersions(UTIL);
    assert.ok(listed !== undefined, 'no version of util.ts is listed');
    assert.equal(listed.versionPath, `${ARCHIVE}/${UTIL_DEC.entry}`);
    assert.equal(listed.kind, 'checkpoint');
    assert.equal(listed.note, 'before the agent edit');
    assert.equal(listed.source, 'agent');
  });

  it('writes no sidecar entry for a classic version without a sidecar', async () => {
    const h = archived();
    seed(h, [DEEP_DEC]);
    await h.core.migrate();
    assert.deepEqual(await sortedNames(h, ARCHIVE), [DEEP_DEC.entry]);
  });

  it('moves the plain versions in the root of folder mode and leaves project.json as it is', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    const identity = JSON.stringify({ name: 'alpha', root: '/w/alpha' }, null, 2) + '\n';
    h.fs.writeOutside(`${root}/project.json`, identity);
    const versions: Seeded[] = [
      { plain: `${root}/src/main_${T1}.ts`, archive: `${root}/history-2026-12.zip`, entry: `src/main_${T1}.ts`, text: 'folder mode', sidecar: LABEL },
      { plain: `${root}/src/util_${T2}.ts`, archive: `${root}/history-2026-12.zip`, entry: `src/util_${T2}.ts`, text: 'folder mode, classic' },
    ];
    seed(h, versions);
    await h.core.migrate();
    await assertArchivesHold(h, versions);
    assertPlainGone(h, versions);
    assert.equal(h.fs.text(`${root}/project.json`), identity);
  });

  it('moves the plain versions of files outside every project in _external', async () => {
    const h = archived();
    const versions: Seeded[] = [
      { plain: `${EXTERNAL}/tmp/notes/todo_${T1}.txt`, archive: EXTERNAL_ARCHIVE, entry: `tmp/notes/todo_${T1}.txt`, text: 'todo one' },
      { plain: `${EXTERNAL}/tmp/notes/todo_${T2}.txt`, archive: EXTERNAL_ARCHIVE, entry: `tmp/notes/todo_${T2}.txt`, text: 'todo two', sidecar: LABEL },
    ];
    seed(h, versions);
    await h.core.migrate();
    await assertArchivesHold(h, versions);
    assertPlainGone(h, versions);
    assert.deepEqual(pathsOf(await h.core.listVersions('/tmp/notes/todo.txt')), [
      `${EXTERNAL_ARCHIVE}/tmp/notes/todo_${T2}.txt`,
      `${EXTERNAL_ARCHIVE}/tmp/notes/todo_${T1}.txt`,
    ]);
  });

  it('moves the plain versions of every project root in one run', async () => {
    const h = archived();
    const betaVersion: Seeded = { plain: `${BETA_ROOT}/lib/util_${T1}.ts`, archive: BETA_ARCHIVE, entry: `lib/util_${T1}.ts`, text: 'beta' };
    seed(h, [MAIN_DEC, betaVersion]);
    await h.core.migrate();
    await assertArchivesHold(h, [MAIN_DEC, betaVersion]);
    assertPlainGone(h, [MAIN_DEC, betaVersion]);
  });

  it("continues in the month's next part when its archive is full", async () => {
    const h = archived({}, { tunables: { maxEntries: 2 } });
    h.archive.plant(ARCHIVE, [
      { name: `src/a_${T1}.ts`, data: 'a' },
      { name: `src/b_${T1}.ts`, data: 'b' },
    ]);
    seed(h, [DEEP_DEC]);
    await h.core.migrate();
    assert.deepEqual(await sortedNames(h, PART_2), [DEEP_DEC.entry]);
    assert.deepEqual(await sortedNames(h, ARCHIVE), [`src/a_${T1}.ts`, `src/b_${T1}.ts`]);
    assertPlainGone(h, [DEEP_DEC]);
  });
});

describe('HistoryCore.migrate: the log', () => {
  it('logs one line for a root with versions moved, with how many', async () => {
    const h = archived();
    seed(h, ALPHA_VERSIONS);
    await h.core.migrate();
    const lines = movedLines(h);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(lines[0]?.startsWith(`Moved ${ALPHA_VERSIONS.length} plain versions in ${ROOT} into archives`), lines[0]);
  });

  it('logs no line for a root with nothing to move', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, MAIN_NOV]);
    await h.core.migrate();
    const lines = movedLines(h);
    assert.ok(lines.some((line) => line.includes(ROOT)), `setup: no line for the root that had versions moved: ${JSON.stringify(lines)}`);
    assert.deepEqual(
      lines.filter((line) => line.includes(BETA_ROOT) || line.includes(EXTERNAL)),
      [],
    );
  });
});

describe('HistoryCore.migrate: a name the archive already holds', () => {
  /** December's archive with `main.ts`'s version under MAIN_DEC's name, with other bytes. */
  function clash(h: ArchiveHarness): void {
    h.archive.plant(ARCHIVE, [{ name: MAIN_DEC.entry, data: 'other bytes, archived' }]);
    seed(h, [MAIN_DEC]);
  }

  it('leaves a plain version whose name the archive holds with other bytes, and the archived entry', async () => {
    const h = archived();
    clash(h);
    seed(h, [UTIL_DEC]);
    await h.core.migrate();
    assert.deepEqual(await sortedNames(h, ARCHIVE), [MAIN_DEC.entry, ...expectedNames([UTIL_DEC], ARCHIVE)].sort(), 'setup: the other version was not moved');
    assert.equal(h.fs.text(MAIN_DEC.plain), MAIN_DEC.text);
    assert.equal(h.fs.text(MAIN_DEC.plain + META), LABEL);
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry), 'other bytes, archived');
  });

  it('names a plain version left by a clash once in the log', async () => {
    const h = archived();
    clash(h);
    await h.core.migrate();
    assert.equal(linesNaming(h, MAIN_DEC.plain).length, 1, JSON.stringify(h.log.warnings));
  });

  it('lists a plain version left by a clash and the archived one as two rows', async () => {
    const h = archived();
    clash(h);
    seed(h, [MAIN_NOV]);
    await h.core.migrate();
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [MAIN_DEC.plain, `${ARCHIVE}/${MAIN_DEC.entry}`, `${NOVEMBER}/${MAIN_NOV.entry}`].sort());
  });

  it('counts a plain version whose name the archive holds with the same bytes and the same sidecar as moved, and deletes it', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
    seed(h, [MAIN_DEC]);
    await h.core.migrate();
    assertPlainGone(h, [MAIN_DEC]);
    await assertArchivesHold(h, [MAIN_DEC]);
  });

  it('counts a plain version without a sidecar whose archived twin has none as moved, and deletes it', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: DEEP_DEC.entry, data: DEEP_DEC.text }]);
    seed(h, [DEEP_DEC]);
    await h.core.migrate();
    assertPlainGone(h, [DEEP_DEC]);
    await assertArchivesHold(h, [DEEP_DEC]);
  });

  it('leaves a plain pair whose version bytes are archived under its name with another sidecar, and names it once', async () => {
    const h = archived();
    const otherLabel = sidecarText({ kind: 'checkpoint', note: 'another note' });
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: otherLabel },
    ]);
    seed(h, [MAIN_DEC, MAIN_NOV]);
    await h.core.migrate();
    assert.deepEqual(await sortedNames(h, NOVEMBER), [MAIN_NOV.entry], 'setup: the other version was not moved');
    assert.equal(h.fs.text(MAIN_DEC.plain), MAIN_DEC.text);
    assert.equal(h.fs.text(MAIN_DEC.plain + META), LABEL);
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry + META), otherLabel);
    assert.equal(linesNaming(h, MAIN_DEC.plain).length, 1, JSON.stringify(h.log.warnings));
  });
});

describe('HistoryCore.migrate: where it may not write archives', () => {
  const BETA_VERSION: Seeded = { plain: `${BETA_ROOT}/lib/util_${T1}.ts`, archive: BETA_ARCHIVE, entry: `lib/util_${T1}.ts`, text: 'beta' };

  it('leaves an untrusted project root as it is and still moves a root it may write', async () => {
    const h = archived({}, { mayWriteArchives: (storageRoot) => storageRoot !== ROOT });
    seed(h, [...ALPHA_VERSIONS, BETA_VERSION]);
    const before = h.fs.snapshot();
    await h.core.migrate();
    await assertArchivesHold(h, [BETA_VERSION]);
    const alphaAfter = Object.fromEntries(Object.entries(h.fs.snapshot()).filter(([filePath]) => filePath.startsWith(ROOT + '/')));
    const alphaBefore = Object.fromEntries(Object.entries(before).filter(([filePath]) => filePath.startsWith(ROOT + '/')));
    assert.deepEqual(alphaAfter, alphaBefore);
  });

  it('changes nothing while storage.archive is off, and moves the versions once it is monthly again', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    seed(h, [...ALPHA_VERSIONS, BETA_VERSION]);
    const before = h.fs.snapshot();
    await h.core.migrate();
    assert.deepEqual(h.fs.snapshot(), before, 'the migration changed files while storage.archive was off');
    h.settings = { ...h.settings, storageArchive: 'monthly' };
    await h.core.migrate();
    await assertArchivesHold(h, [...ALPHA_VERSIONS, BETA_VERSION]);
  });
});

describe('HistoryCore.migrate: stopped part way, then run again on a fresh core', () => {
  /** A classic version of `util.ts` in December. */
  const UTIL_CLASSIC: Seeded = { plain: UTIL_DEC.plain, archive: ARCHIVE, entry: UTIL_DEC.entry, text: UTIL_DEC.text };
  /** December's labeled version, December's classic one, November's classic one. */
  const VERSIONS: readonly Seeded[] = [MAIN_DEC, UTIL_CLASSIC, MAIN_NOV];

  /** The end state of a migration that ran through: each version archived once with its bytes, listed once, no plain file left. */
  async function assertEndState(h: ArchiveHarness): Promise<void> {
    await assertArchivesHold(h, VERSIONS);
    await assertSameBytes(h, VERSIONS);
    assertPlainGone(h, VERSIONS);
    assert.deepEqual(filesWithoutTemp(h, ROOT), [NOVEMBER, ARCHIVE].sort());
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${ARCHIVE}/${MAIN_DEC.entry}`, `${NOVEMBER}/${MAIN_NOV.entry}`]);
    assert.deepEqual(pathsOf(await h.core.listVersions(UTIL)), [`${ARCHIVE}/${UTIL_DEC.entry}`]);
  }

  /** No temp file shows in a listing, as a version or as a source file. */
  async function assertNoTempListed(h: ArchiveHarness): Promise<void> {
    const sources = (await h.core.listFiles(ALPHA)).map((file) => file.sourcePath);
    assert.deepEqual(
      sources.filter((source) => source.includes(TEMP_SUFFIX)),
      [],
    );
    for (const source of sources) {
      assert.deepEqual(
        pathsOf(await h.core.listVersions(source)).filter((versionPath) => versionPath.includes(TEMP_SUFFIX)),
        [],
      );
    }
  }

  /** Each version shows exactly once, plain or archived, so nothing is lost or doubled. */
  async function assertEachListedOnce(h: ArchiveHarness): Promise<void> {
    const names = [...(await h.core.listVersions(SRC)), ...(await h.core.listVersions(UTIL))].map((version) => version.versionPath.split('/').pop());
    assert.deepEqual(names.sort(), VERSIONS.map((version) => version.entry.split('/').pop()).sort());
  }

  it('finishes a migration that stopped after its append, before any claim, with each version archived once', async () => {
    const h = archived();
    seed(h, VERSIONS);
    // What the append left: every pair in its archive, every plain file still there.
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
      { name: UTIL_DEC.entry, data: UTIL_DEC.text },
    ]);
    h.archive.plant(NOVEMBER, [{ name: MAIN_NOV.entry, data: MAIN_NOV.text }]);
    await assertEachListedOnce(h);
    const second = freshCore(h);
    await second.core.migrate();
    await assertEndState(second);
  });

  it('finishes a migration that stopped after claiming to staged names, and never lists the staged files', async () => {
    const h = archived();
    seed(h, [MAIN_NOV]);
    // What December's claim left: its entries archived, its plain files under staged names, not yet deleted.
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
      { name: UTIL_DEC.entry, data: UTIL_DEC.text },
    ]);
    h.fs.writeOutside(`${MAIN_DEC.plain}.0a1b2c3d${TEMP_SUFFIX}`, MAIN_DEC.text);
    h.fs.writeOutside(`${MAIN_DEC.plain}${META}.0a1b2c3d${TEMP_SUFFIX}`, LABEL);
    h.fs.writeOutside(`${UTIL_DEC.plain}.4e5f6a7b${TEMP_SUFFIX}`, UTIL_DEC.text);
    const second = freshCore(h);
    await second.core.migrate();
    await assertEndState(second);
    await assertNoTempListed(second);
  });

  it('reaches the same end state on a second run after the append failed', async () => {
    const h = archived();
    seed(h, VERSIONS);
    h.archive.files.failNext('write');
    await h.core.migrate().catch(() => undefined);
    assert.ok(h.archive.files.callsOf('write').length > 0, 'setup: the migration never wrote an archive, so the failed append was not tested');
    await assertEachListedOnce(h);
    const second = freshCore(h);
    await second.core.migrate();
    await assertEndState(second);
  });

  it('reaches the same end state on a second run after a claim failed', async () => {
    const h = archived();
    seed(h, VERSIONS);
    h.fs.failNext('rename', isClaimOf(MAIN_DEC.plain));
    await h.core.migrate().catch(() => undefined);
    assert.ok(h.fs.callsOf('rename').some(isClaimOf(MAIN_DEC.plain)), 'setup: the migration never claimed the plain version, so the failed claim was not tested');
    await assertEachListedOnce(h);
    const second = freshCore(h);
    await second.core.migrate();
    await assertEndState(second);
  });

  it('reaches the same end state on a second run after deleting a claimed file failed, and never lists that staged file', async () => {
    const h = archived();
    seed(h, VERSIONS);
    h.fs.failNext('deleteFile', (call) => isStagedNameOf(MAIN_DEC.plain, call.path));
    await h.core.migrate().catch(() => undefined);
    assert.ok(
      h.fs.callsOf('deleteFile').some((call) => isStagedNameOf(MAIN_DEC.plain, call.path)),
      'setup: the migration never deleted a claimed file, so the failed delete was not tested',
    );
    await assertEachListedOnce(h);
    await assertNoTempListed(h);
    const second = freshCore(h);
    await second.core.migrate();
    await assertEndState(second);
    await assertNoTempListed(second);
  });

  it('reaches the same end state on a second run after pruning an emptied folder failed, and prunes it then', async () => {
    const h = archived();
    seed(h, VERSIONS);
    h.fs.failNext('deleteEmptyFolder', (call) => call.path === DIR);
    await h.core.migrate().catch(() => undefined);
    assert.ok(
      h.fs.callsOf('deleteEmptyFolder').some((call) => call.path === DIR),
      'setup: the migration never pruned the emptied folder, so the failed prune was not tested',
    );
    const second = freshCore(h);
    await second.core.migrate();
    await assertEndState(second);
    assert.equal(second.fs.isFolder(DIR), false, `${DIR} was left`);
  });
});

describe('HistoryCore.migrate: batches', function () {
  // Three batches: a first, one in the middle and a last that is not full.
  const COUNT = 2 * INTAKE_BATCH_SIZE + 1;
  // Node 22 in Docker: 0.02-0.16 s alone, 2.0-4.6 s late in a full unit run (HK-37); about 5x the slowest.
  this.timeout(25_000);

  /** `COUNT` classic December versions of different files. */
  function seedMany(h: ArchiveHarness): string[] {
    const plainPaths: string[] = [];
    for (let i = 0; i < COUNT; i += 1) {
      const plainPath = `${DIR}/f${i}_${T1}.ts`;
      h.fs.writeOutside(plainPath, `file ${i}`);
      plainPaths.push(plainPath);
    }
    return plainPaths;
  }

  it('moves more than one batch of versions, each archived once and none left plain', async () => {
    const h = archived();
    const plainPaths = seedMany(h);
    await h.core.migrate();
    const names = (await h.archive.names(ARCHIVE)) ?? [];
    assert.equal(names.length, COUNT);
    assert.equal(new Set(names).size, COUNT, 'an entry is in the archive twice');
    assert.deepEqual(
      plainPaths.filter((plainPath) => h.fs.isFile(plainPath)),
      [],
    );
    assert.equal(await h.archive.text(ARCHIVE, `src/f${COUNT - 1}_${T1}.ts`), `file ${COUNT - 1}`);
  });

  it('runs a save asked for during the first batch before the second batch', async () => {
    const h = archived();
    seedMany(h);
    let save: Promise<SaveOutcome> | undefined;
    let firstBatch = -1;
    // The first release of December's lock ends the first batch's hold; the save is asked for right then.
    h.archive.files.before = async (call) => {
      if (save === undefined && call.op === 'rename' && call.path === lockPathOf(ARCHIVE)) {
        save = h.core.saveVersion(SRC, { kind: 'save', content: utf8('saved between batches') });
        firstBatch = ((await h.archive.names(ARCHIVE)) ?? []).length;
      }
    };
    await h.core.migrate();
    assert.ok(save !== undefined, "setup: the migration never released the archive's lock");
    assert.ok(firstBatch > 0 && firstBatch < COUNT, `setup: the first batch held ${firstBatch} of ${COUNT} versions`);
    savedVersion(await save);
    const names = (await h.archive.names(ARCHIVE)) ?? [];
    assert.equal(names.length, COUNT + 1);
    assert.equal(names.indexOf(`src/main_${NOW_STAMP}.ts`), firstBatch, `the save did not land between the first batch of ${firstBatch} and the rest`);
  });

  /**
   * Runs `step` at the first release of December's lock, which ends the first batch's hold, and returns how many entries the
   * archive held then.
   */
  function atFirstRelease(h: ArchiveHarness, step: () => void): { readonly count: () => number } {
    let count = -1;
    h.archive.files.before = async (call) => {
      if (count < 0 && call.op === 'rename' && call.path === lockPathOf(ARCHIVE)) {
        count = ((await h.archive.names(ARCHIVE)) ?? []).length;
        step();
      }
    };
    return { count: () => count };
  }

  it('starts no batch after dispose, and loses no version', async () => {
    const h = archived();
    const plainPaths = seedMany(h);
    const release = atFirstRelease(h, () => h.core.dispose());
    await h.core.migrate().catch(() => undefined);
    assert.ok(release.count() > 0, "setup: the migration never released the archive's lock");
    const names = new Set((await h.archive.names(ARCHIVE)) ?? []);
    assert.equal(names.size, release.count(), 'a batch ran after dispose');
    const lost = plainPaths.filter((plainPath) => !h.fs.isFile(plainPath) && !names.has(`src/${plainPath.slice(DIR.length + 1)}`));
    assert.deepEqual(lost, []);
  });

  it('starts no batch while a flushHeld runs that came in during the migration', async () => {
    const h = archived();
    seedMany(h);
    let flush: Promise<void> | undefined;
    const release = atFirstRelease(h, () => {
      flush = h.core.flushHeld();
    });
    await h.core.migrate();
    await flush;
    assert.ok(release.count() > 0, "setup: the migration never released the archive's lock");
    assert.equal(((await h.archive.names(ARCHIVE)) ?? []).length, release.count(), 'a batch started after flushHeld began');
  });

  it("logs the Moved line for what moved when dispose stopped the migration part way", async () => {
    const h = archived();
    const plainPaths = seedMany(h);
    const release = atFirstRelease(h, () => h.core.dispose());
    await h.core.migrate().catch(() => undefined);
    assert.ok(release.count() > 0, "setup: the migration never released the archive's lock");
    const moved = plainPaths.filter((plainPath) => !h.fs.isFile(plainPath)).length;
    assert.ok(moved > 0 && moved < COUNT, `setup: ${moved} of ${COUNT} versions moved`);
    const lines = movedLines(h);
    assert.equal(lines.length, 1, JSON.stringify(h.log.infos));
    assert.ok(lines[0]?.startsWith(`Moved ${moved} plain versions in ${ROOT} into archives`), lines[0]);
  });
});

describe('HistoryCore.migrate: a foreign file at the plain name between the append and the claim (HK-06)', () => {
  const PUB = MAIN_NOV.plain;
  const FOREIGN = 'a foreign file that took the plain name';
  const THIRD = 'a third file that arrives in the gap of the host rename';

  /** November's classic version, and a foreign file that replaces it right before the claim. */
  function foreignBeforeClaim(h: ArchiveHarness): ClaimHook {
    seed(h, [MAIN_NOV]);
    return beforeClaim(h, [PUB], () => h.fs.writeOutside(PUB, FOREIGN));
  }

  it('parks the foreign file it claimed under the staged name with its exact bytes, and warns once naming both paths', async () => {
    const h = archived();
    const hook = foreignBeforeClaim(h);
    await h.core.migrate();
    assert.equal(hook.ran, true, 'the migration never claimed the plain version with a rename to a staged name');
    const holding = filesHolding(h, FOREIGN);
    assert.equal(holding.length, 1, JSON.stringify(holding));
    const [parked = ''] = holding;
    assert.ok(isStagedNameOf(PUB, parked), `the foreign file is at ${parked}, not under a staged name`);
    assert.equal(parkWarnings(h, parked, PUB).length, 1, JSON.stringify(h.log.warnings));
  });

  it('never renames anything back onto the plain name, so a file that arrives in the gap of the host rename survives', async () => {
    const h = archived();
    const hook = foreignBeforeClaim(h);
    const third = { ran: false };
    renameLikeHost(h.fs, (_from, to) => {
      if (hook.ran && !third.ran && to === PUB) {
        h.fs.writeOutside(PUB, THIRD);
        third.ran = true;
      }
    });
    await h.core.migrate();
    assert.equal(hook.ran, true, 'the migration never claimed the plain version with a rename to a staged name');
    assert.deepEqual(renamesOnto(h, PUB), [], 'a rename or link targeted the plain name');
    if (third.ran) {
      assert.equal(h.fs.text(PUB), THIRD, 'the third file that arrived in the gap of the host rename lost its bytes');
    } else {
      assert.equal(h.fs.isFile(PUB) || h.fs.isFolder(PUB), false, 'something the migration claimed is back at the plain name');
    }
    assert.equal(stagedFilesOf(h, PUB).filter((filePath) => h.fs.text(filePath) === FOREIGN).length, 1);
  });

  it('keeps the archived entry of the version whose plain name the foreign file took', async () => {
    const h = archived();
    const hook = foreignBeforeClaim(h);
    await h.core.migrate();
    assert.equal(hook.ran, true, 'the migration never claimed the plain version with a rename to a staged name');
    assert.equal(await h.archive.text(NOVEMBER, MAIN_NOV.entry), MAIN_NOV.text);
    assert.ok(pathsOf(await h.core.listVersions(SRC)).includes(`${NOVEMBER}/${MAIN_NOV.entry}`));
  });
});

// The sweep.

/** An agent checkpoint of `main.ts` a minute before NOW. */
const T_AG = '20261204115900';
const AG = `${DIR}/main_${T_AG}.ts`;
const AG_ENTRY = `src/main_${T_AG}.ts`;
const AG_TEXT = 'agent checkpoint';

/** Writes the agent checkpoint, sidecar first, with files changed `at` (50 ms before a watcher would tell). */
function writeCheckpoint(h: ArchiveHarness, at?: number): void {
  writePlain(h, AG, AG_TEXT, AGENT_LABEL, at === undefined ? undefined : at - 50);
}

/** Whether the checkpoint's plain files are gone from their public names. */
function checkpointGone(h: ArchiveHarness): boolean {
  return !h.fs.isFile(AG) && !h.fs.isFile(AG + META);
}

describe('HistoryCore.notePlainChange: the sweep of an agent checkpoint', () => {
  it('sweeps an agent checkpoint into its month archive 2 s after the last change to its files, not before', async () => {
    const h = archived();
    writeCheckpoint(h, NOW);
    h.core.notePlainChange(AG + META);
    h.core.notePlainChange(AG);
    await h.timers.advanceTo(NOW + 2 * SECOND - 1);
    assert.equal(h.fs.text(AG), AG_TEXT, 'the checkpoint was swept before it was quiet for 2 s');
    assert.equal(h.fs.isFile(ARCHIVE), false, 'an archive was written before the checkpoint was quiet for 2 s');
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => checkpointGone(h), 'the checkpoint swept 2 s after its last change');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('counts 2 s from the change to its version when that came after the change to its sidecar', async () => {
    const h = archived();
    h.fs.writeOutside(AG + META, AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG + META);
    await h.timers.advanceTo(NOW + 1500);
    h.fs.writeOutside(AG, AG_TEXT, NOW + 1450);
    h.core.notePlainChange(AG);
    await h.timers.advanceTo(NOW + 1500 + 2 * SECOND - 1);
    assert.equal(h.fs.text(AG), AG_TEXT, 'the checkpoint was swept less than 2 s after its version changed');
    await h.timers.advanceTo(NOW + 1500 + 2 * SECOND);
    await waitFor(() => checkpointGone(h), 'the checkpoint swept 2 s after its version changed');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('sweeps the pair after a change to its sidecar alone', async () => {
    const h = archived();
    writeCheckpoint(h, NOW);
    h.core.notePlainChange(AG + META);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => checkpointGone(h), 'the checkpoint swept after a change to its sidecar');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('keeps the bytes, kind, note and source of the checkpoint it swept', async () => {
    const h = archived();
    writeCheckpoint(h, NOW);
    h.core.notePlainChange(AG);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => checkpointGone(h), 'the checkpoint swept');
    const [listed] = await h.core.listVersions(SRC);
    assert.ok(listed !== undefined, 'no version of main.ts is listed');
    assert.equal(listed.versionPath, `${ARCHIVE}/${AG_ENTRY}`);
    assert.equal(listed.kind, 'checkpoint');
    assert.equal(listed.note, 'before the agent edit');
    assert.equal(listed.source, 'agent');
    assert.deepEqual(await h.core.readVersion(listed), utf8(AG_TEXT));
    assert.equal(await h.archive.text(ARCHIVE, AG_ENTRY + META), AGENT_LABEL);
  });

  it('leaves a labeled version and a classic one, without an agent sidecar, for the migration', async () => {
    const h = archived();
    const labeled = `${DIR}/util_${T_AG}.ts`;
    const classic = `${DIR}/main_${T1}.ts`;
    writeCheckpoint(h, NOW);
    writePlain(h, labeled, 'labeled by the user', LABEL, NOW - 50);
    writePlain(h, classic, 'classic', undefined, NOW - 50);
    for (const changed of [AG, AG + META, labeled, labeled + META, classic]) {
      h.core.notePlainChange(changed);
    }
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => checkpointGone(h), 'setup: the agent checkpoint next to them was never swept');
    await settle();
    assert.equal(h.fs.text(labeled), 'labeled by the user');
    assert.equal(h.fs.text(labeled + META), LABEL);
    assert.equal(h.fs.text(classic), 'classic');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('prunes the folders the sweep emptied', async () => {
    const h = archived();
    const nested = `${DIR}/agent/only/main_${T_AG}.ts`;
    writePlain(h, nested, AG_TEXT, AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(nested);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => !h.fs.isFolder(`${DIR}/agent`), 'the folders the sweep emptied pruned');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [`src/agent/only/main_${T_AG}.ts`, `src/agent/only/main_${T_AG}.ts${META}`]);
  });
});

describe('HistoryCore.sweep', () => {
  it('sweeps the quiet agent checkpoints of every root at once', async () => {
    const h = archived();
    const beta = `${BETA_ROOT}/lib/util_${T_AG}.ts`;
    const external = `${EXTERNAL}/tmp/notes/todo_${T_AG}.txt`;
    writeCheckpoint(h);
    writePlain(h, beta, 'beta checkpoint', AGENT_LABEL);
    writePlain(h, external, 'external checkpoint', AGENT_LABEL);
    await h.core.sweep();
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
    assert.deepEqual(await sortedNames(h, BETA_ARCHIVE), [`lib/util_${T_AG}.ts`, `lib/util_${T_AG}.ts${META}`]);
    assert.deepEqual(await sortedNames(h, EXTERNAL_ARCHIVE), [`tmp/notes/todo_${T_AG}.txt`, `tmp/notes/todo_${T_AG}.txt${META}`]);
    assert.deepEqual(
      [AG, beta, external].flatMap((plainPath) => [plainPath, plainPath + META]).filter((filePath) => h.fs.isFile(filePath)),
      [],
    );
  });

  it('leaves an agent checkpoint whose files changed less than 2 s ago and sweeps a quiet one', async () => {
    const h = archived();
    const fresh = `${DIR}/util_${T_AG}.ts`;
    writeCheckpoint(h);
    writePlain(h, fresh, 'written a second ago', AGENT_LABEL, NOW - SECOND);
    await h.core.sweep();
    assert.ok(checkpointGone(h), 'setup: the quiet checkpoint was not swept');
    assert.equal(h.fs.text(fresh), 'written a second ago');
    assert.equal(h.fs.text(fresh + META), AGENT_LABEL);
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('leaves plain versions without an agent sidecar and sweeps the agent checkpoint', async () => {
    const h = archived();
    const labeled = `${DIR}/util_${T_AG}.ts`;
    const classic = `${DIR}/main_${T1}.ts`;
    writeCheckpoint(h);
    writePlain(h, labeled, 'labeled by the user', LABEL);
    writePlain(h, classic, 'classic');
    await h.core.sweep();
    assert.ok(checkpointGone(h), 'setup: the agent checkpoint was not swept');
    assert.equal(h.fs.text(labeled), 'labeled by the user');
    assert.equal(h.fs.text(labeled + META), LABEL);
    assert.equal(h.fs.text(classic), 'classic');
  });

  it('does nothing while storage.archive is off, and sweeps once it is monthly again', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    writeCheckpoint(h);
    const before = h.fs.snapshot();
    await h.core.sweep();
    assert.deepEqual(h.fs.snapshot(), before, 'the sweep changed files while storage.archive was off');
    h.settings = { ...h.settings, storageArchive: 'monthly' };
    await h.core.sweep();
    assert.ok(checkpointGone(h));
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('leaves the checkpoints of an untrusted project root and sweeps a root it may write', async () => {
    const h = archived({}, { mayWriteArchives: (storageRoot) => storageRoot !== ROOT });
    const beta = `${BETA_ROOT}/lib/util_${T_AG}.ts`;
    writeCheckpoint(h);
    writePlain(h, beta, 'beta checkpoint', AGENT_LABEL);
    await h.core.sweep();
    assert.deepEqual(await sortedNames(h, BETA_ARCHIVE), [`lib/util_${T_AG}.ts`, `lib/util_${T_AG}.ts${META}`]);
    assert.equal(h.fs.text(AG), AG_TEXT);
    assert.equal(h.fs.text(AG + META), AGENT_LABEL);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it('leaves the plain pair whose name the archive holds with other bytes, with one warning', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: AG_ENTRY, data: 'other bytes, archived' }]);
    writeCheckpoint(h);
    await h.core.sweep();
    assert.equal(h.fs.text(AG), AG_TEXT);
    assert.equal(h.fs.text(AG + META), AGENT_LABEL);
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, AG_ENTRY), 'other bytes, archived');
    const warnings = h.log.warnings.filter((line) => line.includes(AG));
    assert.equal(warnings.length, 1, JSON.stringify(h.log.warnings));
  });

  it('removes the entry it appended again when the checkpoint was deleted before the claim', async () => {
    const h = archived();
    writeCheckpoint(h);
    const hook = beforeClaim(h, [AG, AG + META], () => {
      h.fs.deleteOutside(AG);
      h.fs.deleteOutside(AG + META);
    });
    await h.core.sweep();
    assert.equal(hook.ran, true, 'the sweep never claimed the checkpoint with a rename to a staged name');
    const names = await sortedNames(h, ARCHIVE);
    assert.deepEqual(
      names.filter((name) => name.startsWith(AG_ENTRY)),
      [],
    );
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), []);
  });

  it('keeps an entry that was archived with the same bytes before the sweep when the checkpoint is deleted before the claim', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: AG_ENTRY, data: AG_TEXT },
      { name: AG_ENTRY + META, data: AGENT_LABEL },
    ]);
    writeCheckpoint(h);
    const hook = beforeClaim(h, [AG, AG + META], () => {
      h.fs.deleteOutside(AG);
      h.fs.deleteOutside(AG + META);
    });
    await h.core.sweep();
    assert.equal(hook.ran, true, 'the sweep never claimed the checkpoint with a rename to a staged name');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
    assert.equal(await h.archive.text(ARCHIVE, AG_ENTRY), AG_TEXT);
  });
});

describe('HistoryCore.sweep: a foreign file at the plain name between the append and the claim (HK-06)', () => {
  const FOREIGN = 'a foreign file that took the plain name';
  const THIRD = 'a third file that arrives in the gap of the host rename';

  /** The agent checkpoint, and a foreign file that replaces its version right before the claim. */
  function foreignBeforeClaim(h: ArchiveHarness): ClaimHook {
    writeCheckpoint(h);
    return beforeClaim(h, [AG, AG + META], () => h.fs.writeOutside(AG, FOREIGN));
  }

  it('parks the foreign file it claimed under the staged name with its exact bytes, and warns once naming both paths', async () => {
    const h = archived();
    const hook = foreignBeforeClaim(h);
    await h.core.sweep();
    assert.equal(hook.ran, true, 'the sweep never claimed the checkpoint with a rename to a staged name');
    const holding = filesHolding(h, FOREIGN);
    assert.equal(holding.length, 1, JSON.stringify(holding));
    const [parked = ''] = holding;
    assert.ok(isStagedNameOf(AG, parked), `the foreign file is at ${parked}, not under a staged name`);
    assert.equal(parkWarnings(h, parked, AG).length, 1, JSON.stringify(h.log.warnings));
  });

  it('never renames anything back onto the plain name, so a file that arrives in the gap of the host rename survives', async () => {
    const h = archived();
    const hook = foreignBeforeClaim(h);
    const third = { ran: false };
    renameLikeHost(h.fs, (_from, to) => {
      if (hook.ran && !third.ran && to === AG) {
        h.fs.writeOutside(AG, THIRD);
        third.ran = true;
      }
    });
    await h.core.sweep();
    assert.equal(hook.ran, true, 'the sweep never claimed the checkpoint with a rename to a staged name');
    assert.deepEqual(renamesOnto(h, AG), [], 'a rename or link targeted the plain name');
    if (third.ran) {
      assert.equal(h.fs.text(AG), THIRD, 'the third file that arrived in the gap of the host rename lost its bytes');
    } else {
      assert.equal(h.fs.isFile(AG) || h.fs.isFolder(AG), false, 'something the sweep claimed is back at the plain name');
    }
    assert.equal(stagedFilesOf(h, AG).filter((filePath) => h.fs.text(filePath) === FOREIGN).length, 1);
  });

  it('keeps the archived entry of the checkpoint whose plain name the foreign file took', async () => {
    const h = archived();
    const hook = foreignBeforeClaim(h);
    await h.core.sweep();
    assert.equal(hook.ran, true, 'the sweep never claimed the checkpoint with a rename to a staged name');
    assert.equal(await h.archive.text(ARCHIVE, AG_ENTRY), AG_TEXT);
    assert.ok(pathsOf(await h.core.listVersions(SRC)).includes(`${ARCHIVE}/${AG_ENTRY}`));
  });

  it('leaves no temp file of the checkpoint behind when nothing took its name', async () => {
    const h = archived();
    writeCheckpoint(h);
    await h.core.sweep();
    assert.ok(checkpointGone(h), 'setup: the checkpoint was not swept');
    assert.deepEqual(tempFilesIn(h, ROOT), []);
  });
});

// Review fixes (rv-intake).

/** Three classic December versions of different files in DIR. */
const TRIO: readonly Seeded[] = ['a', 'b', 'c'].map((name) => ({
  plain: `${DIR}/${name}_${T1}.ts`,
  archive: ARCHIVE,
  entry: `src/${name}_${T1}.ts`,
  text: `${name}, classic`,
}));
const TRIO_PATHS = TRIO.map((version) => version.plain);

/** The intake's claims among `calls`: renames of a public path of `publicPaths` to one of its staged names. */
function claimsAmong(calls: readonly FsCall[], publicPaths: readonly string[]): string[] {
  return calls.filter((call) => publicPaths.some((publicPath) => isClaimOf(publicPath)(call))).map((call) => call.path);
}

describe('HistoryCore intake: two windows on one disk (H1)', () => {
  it("loses no version when another window migrates between this window's append and its claims", async () => {
    const a = archived();
    seed(a, [MAIN_DEC]);
    const b = freshCore(a);
    let ran = false;
    // At the release of B's lock, A runs a whole migration; then B goes on.
    b.archive.files.before = async (call) => {
      if (!ran && call.op === 'rename' && call.path === lockPathOf(ARCHIVE)) {
        ran = true;
        await a.core.migrate();
      }
    };
    await b.core.migrate();
    assert.equal(ran, true, "setup: window B never released December's lock");
    const check = freshCore(a);
    assert.deepEqual(pathsOf(await check.core.listVersions(SRC)), [`${ARCHIVE}/${MAIN_DEC.entry}`], 'the version was lost');
    await assertSameBytes(check, [MAIN_DEC]);
    assertPlainGone(check, [MAIN_DEC]);
  });

  it("loses no checkpoint in _external when another window sweeps between this window's append and its claims", async () => {
    const a = archived();
    const plain = `${EXTERNAL}/tmp/notes/todo_${T_AG}.txt`;
    const entry = `tmp/notes/todo_${T_AG}.txt`;
    writePlain(a, plain, 'external checkpoint', AGENT_LABEL);
    const b = freshCore(a);
    let ran = false;
    b.archive.files.before = async (call) => {
      if (!ran && call.op === 'rename' && call.path === lockPathOf(EXTERNAL_ARCHIVE)) {
        ran = true;
        await a.core.sweep();
      }
    };
    await b.core.sweep();
    assert.equal(ran, true, "setup: window B never released the lock of _external's archive");
    const check = freshCore(a);
    assert.deepEqual(pathsOf(await check.core.listVersions('/tmp/notes/todo.txt')), [`${EXTERNAL_ARCHIVE}/${entry}`], 'the checkpoint was lost');
    assert.equal(await check.archive.text(EXTERNAL_ARCHIVE, entry), 'external checkpoint');
    assert.equal(await check.archive.text(EXTERNAL_ARCHIVE, entry + META), AGENT_LABEL);
  });
});

describe('HistoryCore sweep: a checkpoint with an mtime in the future (M1)', () => {
  it('looks again at most every 2 s, a bounded number of times, at a checkpoint whose mtime is 30 days ahead', async () => {
    const h = archived();
    writePlain(h, AG, AG_TEXT, AGENT_LABEL, NOW + 30 * DAY);
    h.core.notePlainChange(AG);
    await advanceInSteps(h, NOW + 6 * SECOND, SECOND);
    assert.ok(
      h.timers.delays.every((delay) => delay <= 2 * SECOND),
      `a sweep check was timed more than 2 s ahead: ${JSON.stringify(h.timers.delays)}`,
    );
    assert.ok(h.timers.delays.length <= 10, `${h.timers.delays.length} sweep checks were timed in 6 s`);
  });

  it('sweeps a checkpoint whose mtime is 30 days ahead once it was quiet for 2 s after the core first saw it', async () => {
    const h = archived();
    writePlain(h, AG, AG_TEXT, AGENT_LABEL, NOW + 30 * DAY);
    h.core.notePlainChange(AG);
    await advanceInSteps(h, NOW + 6 * SECOND, SECOND);
    assert.ok(checkpointGone(h), 'the checkpoint was not swept within 6 s of its event');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('leaves a checkpoint whose mtime is 30 days ahead when sweep() first sees it, and sweeps it 2 s later', async () => {
    const h = archived();
    writePlain(h, AG, AG_TEXT, AGENT_LABEL, NOW + 30 * DAY);
    await h.core.sweep();
    assert.equal(h.fs.text(AG), AG_TEXT, 'the checkpoint was swept the first time the core saw it');
    await advanceInSteps(h, NOW + 6 * SECOND, SECOND);
    assert.ok(checkpointGone(h), 'the checkpoint was not swept within 6 s of the first sweep');
  });
});

describe('HistoryCore.notePlainChange: events that need no look (M2)', function () {
  // The bursts of 1000 events, Node 22 in Docker: 0.06-0.26 s alone, 1.4-3.0 s in a full unit run (HK-37); about 5x the slowest.
  this.timeout(15_000);

  it('arms no sweep check for an event at a version path where no file is, as after a delete', async () => {
    const h = archived();
    h.fs.mkdirOutside(DIR);
    h.core.notePlainChange(AG);
    h.core.notePlainChange(AG + META);
    await advanceInSteps(h, NOW + 10 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('readDirectory').map((call) => call.path),
      [],
      'a sweep check looked at the folder',
    );
    assert.equal(h.timers.pending(), 0);
  });

  it('queues no work for the delete events of the files a migration claimed', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, MAIN_NOV, DEEP_DEC]);
    await h.core.migrate();
    const claims = h.fs.callsOf('rename').filter((call) => call.to !== undefined && call.to.endsWith(TEMP_SUFFIX));
    assert.ok(claims.length > 0, 'setup: the migration claimed nothing');
    h.fs.clearCalls();
    for (const call of claims) {
      h.core.notePlainChange(call.path);
      h.core.notePlainChange(call.to ?? call.path);
    }
    await advanceInSteps(h, NOW + 10 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('readDirectory').map((call) => call.path),
      [],
      'a sweep check looked at a folder after the migration',
    );
    assert.equal(h.timers.pending(), 0);
  });

  /** `count` classic December versions in DIR, written 50 ms before NOW, each with its create event. */
  function burst(h: ArchiveHarness, count: number): void {
    for (let i = 0; i < count; i += 1) {
      const plainPath = `${DIR}/f${i}_${T1}.ts`;
      h.fs.writeOutside(plainPath, `file ${i}`, NOW - 50);
      h.core.notePlainChange(plainPath);
    }
  }

  it('looks at a folder once per quiet period for a burst of 1000 create events in it', async () => {
    const h = archived();
    burst(h, 1000);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await settleLonger();
    const looks = h.fs.callsOf('readDirectory').filter((call) => call.path === DIR).length;
    assert.ok(looks >= 1 && looks <= 2, `the folder was looked at ${looks} times`);
  });

  it('runs a save asked for while the checks of a burst run, without waiting behind them', async () => {
    // No size limit: the first save in a root measures the whole project, and that walk would list the held folder.
    // This test is about the intake checks, not the size pass.
    const h = archived({ settings: { storageMaxSizeMB: 0 } });
    burst(h, 1000);
    const gate = gateFolderLooks(h.fs, DIR);
    try {
      await h.timers.advanceTo(NOW + 2 * SECOND);
      assert.ok(gate.held() > 0, 'setup: no check looked at the folder');
      const save = track(h.core.saveVersion('/w/alpha/other/x.ts', { kind: 'save', content: utf8('asked during the checks') }));
      await until(save.done, 'the save asked while the checks of a burst ran', 2000);
    } finally {
      gate.open();
      await settleLonger();
    }
  });
});

describe('HistoryCore.notePlainChange: a new folder whose files sent no event', () => {
  /** The folder levels below a storage root that the intake walk reads (MAX_DEPTH in archiveIntake.ts, not exported). */
  const WALK_DEPTH = 64;
  /** A new folder in the root, as an agent makes one for its checkpoint. */
  const FRESH = `${ROOT}/fresh`;
  const FRESH_AG = `${FRESH}/main_${T_AG}.ts`;
  const FRESH_ENTRY = `fresh/main_${T_AG}.ts`;

  /** The watcher's create event. */
  function noteCreate(h: ArchiveHarness, changedPath: string): void {
    h.core.notePlainChange(changedPath, 'create');
  }

  /** Whether `candidate` is `folder` or anything under it. */
  function isAtOrUnder(folder: string, candidate: string): boolean {
    return candidate === folder || candidate.startsWith(folder + '/');
  }

  /** The folders under or at `folder` that were listed, in call order. */
  function listedAtOrUnder(h: ArchiveHarness, folder: string): string[] {
    return h.fs
      .callsOf('readDirectory')
      .map((call) => call.path)
      .filter((listed) => isAtOrUnder(folder, listed));
  }

  /** Whether neither file of the plain pair at `versionPath` is left at its public name. */
  function pairGone(h: ArchiveHarness, versionPath: string): boolean {
    return !h.fs.isFile(versionPath) && !h.fs.isFile(versionPath + META);
  }

  /** How many folder levels `folder` is below ROOT: 0 for ROOT itself. */
  function levelsBelowRoot(folder: string): number {
    return folder === ROOT ? 0 : folder.slice(ROOT.length + 1).split('/').length;
  }

  /** A chain of folders `${ROOT}/l1/l2/...` down to `levels` below the root, with a file that is not a version at the bottom. */
  function deepChain(h: ArchiveHarness, levels: number): void {
    let deepest = ROOT;
    for (let level = 1; level <= levels; level += 1) {
      deepest = `${deepest}/l${level}`;
    }
    h.fs.writeOutside(`${deepest}/notes.txt`, 'far down', NOW - 50);
  }

  /** Collects the unhandled promise rejections while `body` runs and a while after. */
  async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await body();
      await settleLonger();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    return seen;
  }

  it("sweeps an agent checkpoint in a new folder 2 s after the folder's create event, not before, when its files are older than the event", async () => {
    const h = archived();
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, FRESH);
    await h.timers.advanceTo(NOW + 2 * SECOND - 1);
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT, 'the checkpoint was swept less than 2 s after the create event');
    assert.equal(h.fs.isFile(ARCHIVE), false, 'an archive was written less than 2 s after the create event');
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => pairGone(h, FRESH_AG), 'the checkpoint in the new folder swept 2 s after the create event');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [FRESH_ENTRY, FRESH_ENTRY + META]);
  });

  it('sweeps an agent checkpoint three new folders down, with only the create event of the top folder', async () => {
    const h = archived();
    const top = `${ROOT}/run`;
    const nested = `${top}/step/inner/main_${T_AG}.ts`;
    const entry = `run/step/inner/main_${T_AG}.ts`;
    writePlain(h, nested, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, top);
    await advanceInSteps(h, NOW + 3 * SECOND, 100);
    await waitFor(() => pairGone(h, nested), 'the checkpoint in the nested new folders swept');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [entry, entry + META]);
  });

  it('sweeps an agent checkpoint in a new folder with a unicode name', async () => {
    const h = archived();
    const folder = `${ROOT}/черновик агента`;
    const plain = `${folder}/файл_${T_AG}.md`;
    const entry = `черновик агента/файл_${T_AG}.md`;
    writePlain(h, plain, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, folder);
    await advanceInSteps(h, NOW + 3 * SECOND, 100);
    await waitFor(() => pairGone(h, plain), 'the checkpoint in the unicode folder swept');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [entry, entry + META]);
  });

  it('leaves a labeled version and a classic one in a new folder plain while it sweeps the agent checkpoint next to them', async () => {
    const h = archived();
    const labeled = `${FRESH}/util_${T_AG}.ts`;
    const classic = `${FRESH}/main_${T1}.ts`;
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    writePlain(h, labeled, 'labeled by the user', LABEL, NOW - 50);
    writePlain(h, classic, 'classic', undefined, NOW - 50);
    noteCreate(h, FRESH);
    await advanceInSteps(h, NOW + 3 * SECOND, 100);
    await waitFor(() => pairGone(h, FRESH_AG), 'setup: the agent checkpoint next to them was never swept');
    await settleLonger();
    assert.equal(h.fs.text(labeled), 'labeled by the user');
    assert.equal(h.fs.text(labeled + META), LABEL);
    assert.equal(h.fs.text(classic), 'classic');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [FRESH_ENTRY, FRESH_ENTRY + META]);
  });

  it('lists each folder of a new tree once for a burst of 1000 create events for it and its subfolders sent before its look', async () => {
    const h = archived();
    const top = `${ROOT}/moved`;
    const folders = [top];
    for (let i = 0; i < 9; i += 1) {
      folders.push(`${top}/s${i}`, `${top}/s${i}/inner`);
    }
    // No version files, so no sweep check lists a folder: every listing counted is the look's.
    for (const folder of folders) {
      h.fs.writeOutside(`${folder}/notes.txt`, 'not a version', NOW - 50);
    }
    // The top folder first, as a watcher reports a moved tree; then its subfolders and itself again, round after round.
    for (let i = 0; i < 1000; i += 1) {
      noteCreate(h, folders[i % folders.length] ?? top);
    }
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    const listings = folders.map((folder) => `${folder}: ${h.fs.callsOf('readDirectory').filter((call) => call.path === folder).length}`);
    assert.deepEqual(
      listings,
      folders.map((folder) => `${folder}: 1`),
    );
  });

  it('looks again at a folder created anew after its first look ran', async () => {
    const h = archived();
    h.fs.writeOutside(`${FRESH}/notes.txt`, 'not a version', NOW - 50);
    noteCreate(h, FRESH);
    await advanceInSteps(h, NOW + 2 * SECOND, SECOND);
    assert.equal(listedAtOrUnder(h, FRESH).length, 1, 'setup: the first create event of the folder was never looked at');
    h.fs.deleteOutside(FRESH);
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, h.now - 50);
    noteCreate(h, FRESH);
    await advanceInSteps(h, h.now + 3 * SECOND, 100);
    await waitFor(() => pairGone(h, FRESH_AG), 'the checkpoint in the folder created anew swept');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [FRESH_ENTRY, FRESH_ENTRY + META]);
  });

  it('lists a new folder tree down to the depth limit of the walk below the root and no deeper', async () => {
    const h = archived();
    const top = `${ROOT}/l1`;
    deepChain(h, WALK_DEPTH + 6);
    noteCreate(h, top);
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    const depths = listedAtOrUnder(h, top).map(levelsBelowRoot);
    assert.ok(depths.includes(WALK_DEPTH), `the look stopped before the folder ${WALK_DEPTH} levels below the root: ${JSON.stringify(depths)}`);
    assert.deepEqual(
      depths.filter((depth) => depth > WALK_DEPTH),
      [],
      `a folder more than ${WALK_DEPTH} levels below the root was listed`,
    );
  });

  it('sweeps the agent checkpoints directly in a storage root and in a folder of it, with only the create event of the root', async () => {
    const h = archived();
    const atRoot = `${ROOT}/main_${T_AG}.ts`;
    const inSub = `${ROOT}/sub/util_${T_AG}.ts`;
    writePlain(h, atRoot, AG_TEXT, AGENT_LABEL, NOW - 50);
    writePlain(h, inSub, 'sub checkpoint', AGENT_LABEL, NOW - 50);
    noteCreate(h, ROOT);
    await advanceInSteps(h, NOW + 3 * SECOND, 100);
    await waitFor(() => pairGone(h, atRoot) && pairGone(h, inSub), 'both checkpoints of the new root swept');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [`main_${T_AG}.ts`, `main_${T_AG}.ts${META}`, `sub/util_${T_AG}.ts`, `sub/util_${T_AG}.ts${META}`]);
  });

  it('lists no top-level folder named like an archive when it looks at the whole root', async () => {
    const h = archived();
    // A source folder called so: its history stays plain, as the migration leaves it.
    const namedLikeArchive = `${ROOT}/history-2026-11.zip`;
    const inNamed = `${namedLikeArchive}/main_${T_AG}.ts`;
    const inSub = `${ROOT}/sub/util_${T_AG}.ts`;
    writePlain(h, inNamed, AG_TEXT, AGENT_LABEL, NOW - 50);
    writePlain(h, inSub, 'sub checkpoint', AGENT_LABEL, NOW - 50);
    noteCreate(h, ROOT);
    await advanceInSteps(h, NOW + 3 * SECOND, 100);
    await waitFor(() => pairGone(h, inSub), 'setup: the checkpoint in a plain folder of the root was never swept');
    await settleLonger();
    assert.deepEqual(listedAtOrUnder(h, namedLikeArchive), [], 'the folder named like an archive was listed');
    assert.equal(h.fs.text(inNamed), AG_TEXT);
    assert.equal(h.fs.text(inNamed + META), AGENT_LABEL);
  });

  it('lists down to the depth limit of the walk and no deeper when it looks at the whole root', async () => {
    const h = archived();
    deepChain(h, WALK_DEPTH + 6);
    noteCreate(h, ROOT);
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    const depths = listedAtOrUnder(h, ROOT).map(levelsBelowRoot);
    assert.ok(depths.includes(WALK_DEPTH), `the look stopped before the folder ${WALK_DEPTH} levels below the root: ${JSON.stringify(depths)}`);
    assert.deepEqual(
      depths.filter((depth) => depth > WALK_DEPTH),
      [],
      `a folder more than ${WALK_DEPTH} levels below the root was listed`,
    );
  });

  it('lists each folder once for create events sent inner folder first, then its parent, then the top folder', async () => {
    const h = archived();
    const top = `${ROOT}/moved`;
    const middle = `${top}/mid`;
    const inner = `${middle}/inner`;
    const sibling = `${top}/other`;
    const folders = [top, middle, inner, sibling];
    // No version files, so no sweep check lists a folder: every listing counted is the look's.
    for (const folder of folders) {
      h.fs.writeOutside(`${folder}/notes.txt`, 'not a version', NOW - 50);
    }
    for (const folder of [inner, middle, sibling, top]) {
      noteCreate(h, folder);
    }
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    const listings = folders.map((folder) => `${folder}: ${h.fs.callsOf('readDirectory').filter((call) => call.path === folder).length}`);
    assert.deepEqual(
      listings,
      folders.map((folder) => `${folder}: 1`),
    );
  });

  it('sweeps a pair whose look found only its agent sidecar, once the version written after the look is quiet too', async () => {
    const h = archived();
    h.fs.writeOutside(FRESH_AG + META, AGENT_LABEL, NOW - 50);
    noteCreate(h, FRESH);
    await settleLonger();
    assert.ok(listedAtOrUnder(h, FRESH).length > 0, 'setup: the look never listed the new folder');
    await h.timers.advanceTo(NOW + 500);
    // No event of its own: only the look knows of this pair.
    h.fs.writeOutside(FRESH_AG, AG_TEXT, NOW + 500);
    await h.timers.advanceTo(NOW + 500 + 2 * SECOND - 1);
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT, 'the pair was swept before its version was quiet for 2 s');
    await advanceInSteps(h, NOW + 4 * SECOND, 100);
    await waitFor(() => pairGone(h, FRESH_AG), 'the pair swept once both files were quiet');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [FRESH_ENTRY, FRESH_ENTRY + META]);
  });

  it("never moves a sweep check that a file's event armed to earlier than 2 s after that event", async () => {
    const h = archived();
    // Files that keep an older stamp (a copy that keeps times), so only the event's time holds the sweep back.
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    const gate = gateFolderLooks(h.fs, FRESH);
    try {
      noteCreate(h, FRESH);
      await settleLonger();
      assert.ok(gate.held() > 0, 'setup: the look never listed the new folder');
      // While the look waits on its listing, the version's own event arms its folder's check for NOW + 3 s.
      await h.timers.advanceTo(NOW + SECOND);
      h.core.notePlainChange(FRESH_AG);
    } finally {
      gate.open();
    }
    await settleLonger();
    await h.timers.advanceTo(NOW + 3 * SECOND - 1);
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT, "the checkpoint was swept less than 2 s after its file's event");
    await h.timers.advanceTo(NOW + 3 * SECOND);
    await waitFor(() => pairGone(h, FRESH_AG), "the checkpoint swept 2 s after its file's event");
  });

  it('stops a look that a dispose came before: nothing listed or swept, and whenIdle resolves', async () => {
    const h = archived();
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, FRESH);
    h.core.dispose();
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle after a dispose before the look', 2000);
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(listedAtOrUnder(h, FRESH), []);
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT);
    assert.equal(h.fs.text(FRESH_AG + META), AGENT_LABEL);
  });

  it('logs one warning naming the folder, with no unhandled rejection, when the listing of a look fails, and whenIdle resolves', async () => {
    const h = archived();
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    h.fs.failNext('readDirectory', (call) => call.path === FRESH);
    const unhandled = await unhandledDuring(async () => {
      noteCreate(h, FRESH);
      const idle = track(h.core.whenIdle());
      await until(idle.done, 'whenIdle after a look whose listing failed', 2000);
    });
    assert.deepEqual(unhandled, []);
    const warnings = h.log.warnings.filter((line) => line.includes(FRESH));
    assert.equal(warnings.length, 1, JSON.stringify(h.log.warnings));
  });

  it("gives a create event at an archive's file name no stat and no listing", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: 'src/x_20261201100000.ts', data: 'x' }]);
    h.archive.plant(PART_2, [{ name: 'src/y_20261201100000.ts', data: 'y' }]);
    h.archive.plant(NOVEMBER, [{ name: 'src/z_20261115100000.ts', data: 'z' }]);
    const named = [ARCHIVE, PART_2, NOVEMBER];
    h.fs.clearCalls();
    for (const archivePath of named) {
      noteCreate(h, archivePath);
    }
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('stat', 'readDirectory').filter((call) => named.includes(call.path)),
      [],
    );
  });

  it("gives a create event at an archive's lock or temp file no stat and no listing", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: 'src/x_20261201100000.ts', data: 'x' }]);
    const named = [lockPathOf(ARCHIVE), tempPathOf(ARCHIVE, '0123456789abcdef')];
    for (const filePath of named) {
      h.fs.writeOutside(filePath, 'a file next to the archive');
    }
    h.fs.clearCalls();
    for (const filePath of named) {
      noteCreate(h, filePath);
    }
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('stat', 'readDirectory').filter((call) => named.includes(call.path)),
      [],
    );
  });

  it('gives a create event at a name with the temp suffix no stat and no listing', async () => {
    const h = archived();
    const stagedVersion = `${DIR}/main_${T1}.ts.0123abcd${TEMP_SUFFIX}`;
    const stagedOther = `${DIR}/notes${TEMP_SUFFIX}`;
    const folderNamedSo = `${ROOT}/folder${TEMP_SUFFIX}`;
    const named = [stagedVersion, stagedOther, folderNamedSo];
    h.fs.writeOutside(stagedVersion, 'staged');
    h.fs.writeOutside(stagedOther, 'staged');
    // A folder too, so a look would have something to list.
    writePlain(h, `${folderNamedSo}/main_${T_AG}.ts`, AG_TEXT, AGENT_LABEL, NOW - 50);
    h.fs.clearCalls();
    for (const tempPath of named) {
      noteCreate(h, tempPath);
    }
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('stat', 'readDirectory').filter((call) => named.includes(call.path)),
      [],
    );
  });

  it('lists nothing for a create event of a new file that is not a version', async () => {
    const h = archived();
    const notes = `${FRESH}/notes.txt`;
    h.fs.writeOutside(notes, 'not a version', NOW - 50);
    noteCreate(h, notes);
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(listedAtOrUnder(h, ROOT), []);
    assert.equal(h.timers.pending(), 0);
  });

  it('lists nothing and arms nothing for a create event at a path where nothing is by its look', async () => {
    const h = archived();
    noteCreate(h, FRESH);
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(listedAtOrUnder(h, ROOT), []);
    assert.equal(h.timers.pending(), 0);
  });

  it('lists nothing for a create event of a new folder outside every storage root', async () => {
    const h = archived();
    const outside = '/w/alpha/generated';
    writePlain(h, `${outside}/main_${T_AG}.ts`, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, outside);
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(listedAtOrUnder(h, outside), []);
    assert.equal(h.fs.text(`${outside}/main_${T_AG}.ts`), AG_TEXT);
  });

  it('arms nothing for a change event of a new folder, as before', async () => {
    const h = archived();
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(FRESH);
    await advanceInSteps(h, NOW + 10 * SECOND, SECOND);
    assert.deepEqual(listedAtOrUnder(h, FRESH), [], 'a change event of a folder was looked at');
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT);
    assert.equal(h.fs.text(FRESH_AG + META), AGENT_LABEL);
    assert.equal(h.timers.pending(), 0);
  });

  it('looks at nothing and sweeps nothing for a create event while storage.archive is off', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, FRESH);
    await advanceInSteps(h, NOW + 10 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('stat', 'readDirectory').filter((call) => isAtOrUnder(FRESH, call.path)),
      [],
    );
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT);
    assert.equal(h.fs.text(FRESH_AG + META), AGENT_LABEL);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it('looks at nothing and sweeps nothing for a create event in a root it may not write', async () => {
    const h = archived({}, { mayWriteArchives: (storageRoot) => storageRoot !== ROOT });
    writePlain(h, FRESH_AG, AG_TEXT, AGENT_LABEL, NOW - 50);
    noteCreate(h, FRESH);
    await advanceInSteps(h, NOW + 10 * SECOND, SECOND);
    assert.deepEqual(
      h.fs.callsOf('stat', 'readDirectory').filter((call) => isAtOrUnder(FRESH, call.path)),
      [],
    );
    assert.equal(h.fs.text(FRESH_AG), AG_TEXT);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });
});

describe('HistoryCore.migrate: dispose during a batch (M3)', () => {
  it('claims nothing more after dispose, prunes nothing, and loses no version', async () => {
    const h = archived();
    seed(h, TRIO);
    let mark = -1;
    let claimed = '';
    const hook = beforeClaim(h, TRIO_PATHS, (claimedPath) => {
      claimed = claimedPath;
      mark = h.fs.calls.length;
      h.core.dispose();
    });
    await h.core.migrate().catch(() => undefined);
    assert.equal(hook.ran, true, 'setup: the migration claimed nothing');
    const after = h.fs.calls.slice(mark);
    assert.deepEqual(claimsAmong(after, TRIO_PATHS), [], 'a claim ran after dispose');
    assert.deepEqual(
      after.filter((call) => call.op === 'deleteEmptyFolder').map((call) => call.path),
      [],
      'a folder was pruned after dispose',
    );
    assert.deepEqual(
      after.filter((call) => call.op === 'deleteFile' && !isStagedNameOf(claimed, call.path)).map((call) => call.path),
      [],
      'a file other than the claim in progress was deleted after dispose',
    );
    for (const version of TRIO.filter((item) => item.plain !== claimed)) {
      assert.equal(h.fs.text(version.plain), version.text, `${version.plain} is not readable as it was`);
    }
    await assertArchivesHold(h, TRIO);
  });

  it('retries no pair one by one after dispose when the archive refused a name in the batch', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `${TRIO[1]?.entry ?? ''}/x`, data: 'a folder at the entry name' }]);
    seed(h, TRIO);
    let mark = -1;
    h.archive.files.before = (call) => {
      if (mark < 0 && call.op === 'rename' && call.path === lockPathOf(ARCHIVE)) {
        mark = h.archive.files.calls.length;
        h.core.dispose();
      }
    };
    await h.core.migrate().catch(() => undefined);
    assert.ok(mark >= 0, "setup: the migration never released December's lock");
    const locks = h.archive.files.calls.slice(mark).filter((call) => call.op === 'createExclusive' && call.path === lockPathOf(ARCHIVE));
    assert.equal(locks.length, 0, `${locks.length} appends took the lock again after dispose`);
    for (const version of TRIO) {
      assert.equal(h.fs.text(version.plain), version.text);
    }
  });

  it('takes the entries of several pairs deleted before their claims out of the archive in one rewrite', async () => {
    const h = archived();
    seed(h, TRIO);
    let claimed = '';
    const hook = beforeClaim(h, TRIO_PATHS, (claimedPath) => {
      claimed = claimedPath;
      for (const plainPath of TRIO_PATHS.filter((other) => other !== claimedPath)) {
        h.fs.deleteOutside(plainPath);
      }
    });
    await h.core.migrate();
    assert.equal(hook.ran, true, 'setup: the migration claimed nothing');
    const kept = TRIO.find((version) => version.plain === claimed);
    assert.deepEqual(await sortedNames(h, ARCHIVE), [kept?.entry]);
    const rewrites = h.archive.files.callsOf('rename').filter((call) => call.to === ARCHIVE);
    assert.ok(rewrites.length <= 1, `the archive was rewritten ${rewrites.length} times`);
  });
});

describe('HistoryCore intake: a sidecar gone before its claim (M4)', () => {
  it('keeps the sidecar entry of a checkpoint whose sidecar was deleted after its version was claimed', async () => {
    const h = archived();
    writeCheckpoint(h);
    const hook = beforeClaim(h, [AG + META], () => h.fs.deleteOutside(AG + META));
    await h.core.sweep();
    assert.equal(hook.ran, true, 'setup: the sweep never claimed the sidecar');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
    assert.equal(await h.archive.text(ARCHIVE, AG_ENTRY + META), AGENT_LABEL);
    assert.equal((await h.core.listVersions(SRC))[0]?.source, 'agent');
  });

  it('keeps the sidecar entry when the version was parked and the sidecar deleted before its claim', async () => {
    const h = archived();
    writeCheckpoint(h);
    const parked = beforeClaim(h, [AG], () => h.fs.writeOutside(AG, 'a foreign file that took the plain name'));
    const gone = beforeClaim(h, [AG + META], () => h.fs.deleteOutside(AG + META));
    await h.core.sweep();
    assert.equal(parked.ran && gone.ran, true, 'setup: the sweep did not claim both files');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
    assert.equal(await h.archive.text(ARCHIVE, AG_ENTRY + META), AGENT_LABEL);
  });
});

describe('HistoryCore intake: a file the agents guide moved aside (HK-45)', () => {
  /** The private name the guide's own_aside gives a name in its folder: `<name>.<pid>.hk-aside`, here with pid 4242. */
  const ASIDE = '.4242.hk-aside';
  /** A version of `Makefile`, a file with no extension: its aside name has a dot and digits right after the timestamp. */
  const BARE = `${ROOT}/Makefile_${T1}`;
  const BYTES = 'set aside by the guide';

  for (const [what, name] of [
    ['an extensionless version', BARE],
    ['the sidecar of an extensionless version', BARE + META],
  ] as const) {
    it(`keeps ${what} under its aside name, byte for byte, through migrate and sweep, and lists nothing from it`, async () => {
      const h = archived();
      const aside = name + ASIDE;
      // The archive holds, with the same bytes, the entry a staged reading of the aside name would stand for
      // (`Makefile_<ts>.4242`, a version of `Makefile.4242`): a staged leftover like that goes on the first pass.
      h.archive.plant(ARCHIVE, [{ name: `Makefile_${T1}.4242`, data: BYTES }]);
      h.fs.writeOutside(aside, BYTES, NOW - 30 * 60 * SECOND);
      await h.core.migrate();
      await h.core.sweep();
      assert.equal(h.fs.text(aside), BYTES, 'the file the guide set aside is gone or changed');
      assert.deepEqual(await h.core.listVersions('/w/alpha/Makefile'), [], 'a version of Makefile lists from the aside name');
      const listed = (await h.core.listVersions('/w/alpha/Makefile.4242')).map((version) => version.versionPath);
      assert.ok(!listed.some((versionPath) => versionPath.includes('hk-aside')), `the aside name lists as a version: ${JSON.stringify(listed)}`);
    });
  }
});

describe('HistoryCore.migrate: what earlier passes left (L1)', () => {
  const HOUR = 60 * 60 * SECOND;
  const STAGED = `${MAIN_DEC.plain}.0a1b2c3d${TEMP_SUFFIX}`;
  const ORPHAN = MAIN_DEC.plain + META;

  /** December's archive holding MAIN_DEC with its label. */
  function archivedMain(h: ArchiveHarness): void {
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
  }

  /** An mtime months back, as a claim's rename keeps the version's own. */
  const MONTHS_AGO = NOW - 90 * DAY;

  /** Runs a migration at NOW, then another at NOW + `later` ms, on the same core. */
  async function passesApart(h: ArchiveHarness, later: number): Promise<void> {
    await h.core.migrate();
    h.now = NOW + later;
    await h.core.migrate();
  }

  it('deletes a staged leftover that holds the archived bytes on the first pass that sees it, whatever its mtime', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(STAGED, MAIN_DEC.text, NOW - 30 * 60 * SECOND);
    await h.core.migrate();
    assert.equal(h.fs.isFile(STAGED), false);
  });

  it('deletes a staged leftover with a months-old mtime that holds the archived bytes on the first pass', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(STAGED, MAIN_DEC.text, MONTHS_AGO);
    await h.core.migrate();
    assert.equal(h.fs.isFile(STAGED), false);
  });

  it('deletes a staged leftover under the lock of the archive part that holds the entry, not another part', async () => {
    const h = archived();
    archivedMain(h);
    h.archive.plant(PART_2, [{ name: `src/other_${T1}.ts`, data: 'another version' }]);
    h.fs.writeOutside(STAGED, MAIN_DEC.text, MONTHS_AGO);
    const locks = { holding: false, latest: true };
    h.fs.onNext(
      'deleteFile',
      (call) => call.path === STAGED,
      () => {
        locks.holding = h.fs.isFile(lockPathOf(ARCHIVE));
        locks.latest = h.fs.isFile(lockPathOf(PART_2));
      },
    );
    await h.core.migrate();
    assert.equal(h.fs.isFile(STAGED), false, 'setup: the leftover was never deleted');
    assert.deepEqual(locks, { holding: true, latest: false });
  });

  it('leaves a staged leftover with other bytes parked, across passes an hour apart', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(STAGED, 'other bytes', MONTHS_AGO);
    await passesApart(h, 2 * HOUR);
    await freshCore(h).core.migrate();
    assert.equal(h.fs.text(STAGED), 'other bytes');
  });

  it('claims and deletes an orphan sidecar that holds the archived bytes on the first pass that sees it, whatever its mtime', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(ORPHAN, LABEL, NOW - 30 * 60 * SECOND);
    await h.core.migrate();
    assert.equal(h.fs.isFile(ORPHAN), false);
    assert.deepEqual(tempFilesIn(h, ROOT), []);
  });

  it('claims and deletes an orphan sidecar with a months-old mtime on the first pass', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(ORPHAN, LABEL, MONTHS_AGO);
    await h.core.migrate();
    assert.equal(h.fs.isFile(ORPHAN), false);
    assert.deepEqual(tempFilesIn(h, ROOT), []);
  });

  it('leaves an orphan sidecar written 1 s ago with the archived bytes, and claims it once it has been quiet for 2 s', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(ORPHAN, LABEL, NOW - SECOND);
    await h.core.migrate();
    assert.equal(h.fs.text(ORPHAN), LABEL, 'the sidecar was taken while its version might still be coming');
    h.now = NOW + 2 * SECOND;
    await h.core.migrate();
    assert.equal(h.fs.isFile(ORPHAN), false);
    assert.deepEqual(tempFilesIn(h, ROOT), []);
  });

  it('leaves a staged file written 1 s ago with the archived bytes, and deletes it once it has been quiet for 2 s', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(STAGED, MAIN_DEC.text, NOW - SECOND);
    await h.core.migrate();
    assert.equal(h.fs.text(STAGED), MAIN_DEC.text, 'the staged file was deleted while it might be another writer\'s fresh file');
    h.now = NOW + 2 * SECOND;
    await h.core.migrate();
    assert.equal(h.fs.isFile(STAGED), false);
  });

  it('leaves a staged file and an orphan sidecar dated in the future, which are not quiet', async () => {
    const h = archived();
    archivedMain(h);
    h.fs.writeOutside(STAGED, MAIN_DEC.text, NOW + 30 * DAY);
    h.fs.writeOutside(ORPHAN, LABEL, NOW + 30 * DAY);
    await h.core.migrate();
    h.now = NOW + 10 * SECOND;
    await h.core.migrate();
    assert.equal(h.fs.text(STAGED), MAIN_DEC.text);
    assert.equal(h.fs.text(ORPHAN), LABEL);
  });

  it('claims an orphan sidecar under the lock of the archive part that holds the entry, not another part', async () => {
    const h = archived();
    archivedMain(h);
    h.archive.plant(PART_2, [{ name: `src/other_${T1}.ts`, data: 'another version' }]);
    h.fs.writeOutside(ORPHAN, LABEL, MONTHS_AGO);
    const locks = { holding: false, latest: true };
    const hook = beforeClaim(h, [ORPHAN], () => {
      locks.holding = h.fs.isFile(lockPathOf(ARCHIVE));
      locks.latest = h.fs.isFile(lockPathOf(PART_2));
    });
    await h.core.migrate();
    assert.equal(hook.ran, true, 'setup: the orphan sidecar was never claimed');
    assert.deepEqual(locks, { holding: true, latest: false });
  });

  it('leaves an orphan sidecar with other bytes, across passes an hour apart', async () => {
    const h = archived();
    archivedMain(h);
    const other = sidecarText({ kind: 'checkpoint', note: 'another note' });
    h.fs.writeOutside(ORPHAN, other, MONTHS_AGO);
    await passesApart(h, 2 * HOUR);
    assert.equal(h.fs.text(ORPHAN), other);
  });
});

describe('HistoryCore.migrate: pairs that changed lately (L2)', () => {
  it('leaves a labeled pair whose sidecar changed less than 2 s ago, and takes it on a later run', async () => {
    const h = archived();
    h.fs.writeOutside(MAIN_DEC.plain, MAIN_DEC.text);
    h.fs.writeOutside(MAIN_DEC.plain + META, LABEL, NOW - 500);
    await h.core.migrate();
    assert.equal(h.fs.text(MAIN_DEC.plain), MAIN_DEC.text, 'the pair was taken while its sidecar was not quiet');
    assert.equal(h.fs.text(MAIN_DEC.plain + META), LABEL);
    h.now = NOW + 3 * SECOND;
    await h.core.migrate();
    assertPlainGone(h, [MAIN_DEC]);
    await assertArchivesHold(h, [MAIN_DEC]);
  });

  it('leaves a classic version that changed less than 2 s ago, and takes it on a later run', async () => {
    const h = archived();
    h.fs.writeOutside(DEEP_DEC.plain, DEEP_DEC.text, NOW - 500);
    await h.core.migrate();
    assert.equal(h.fs.text(DEEP_DEC.plain), DEEP_DEC.text, 'the version was taken while it was not quiet');
    h.now = NOW + 3 * SECOND;
    await h.core.migrate();
    assertPlainGone(h, [DEEP_DEC]);
    await assertArchivesHold(h, [DEEP_DEC]);
  });

  it('leaves an agent pair that changed less than 2 s ago, and the sweep takes it once quiet', async () => {
    const h = archived();
    writeCheckpoint(h, NOW - 450);
    await h.core.migrate();
    assert.equal(h.fs.text(AG), AG_TEXT, 'the checkpoint was taken while it was not quiet');
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.ok(checkpointGone(h), 'the sweep never took the checkpoint the migration left');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [AG_ENTRY, AG_ENTRY + META]);
  });
});

describe('HistoryCore.migrate: the log of a pass (L3)', () => {
  it('counts no pair deleted before its claim as stayed plain', async () => {
    const h = archived();
    seed(h, TRIO);
    const hook = beforeClaim(h, TRIO_PATHS, (claimedPath) => {
      const [other = ''] = TRIO_PATHS.filter((plainPath) => plainPath !== claimedPath);
      h.fs.deleteOutside(other);
    });
    await h.core.migrate();
    assert.equal(hook.ran, true, 'setup: the migration claimed nothing');
    assert.deepEqual(
      h.log.infos.filter((line) => line.includes('stayed')),
      [],
    );
    const lines = movedLines(h);
    assert.ok(lines[0]?.startsWith(`Moved 2 plain versions in ${ROOT} into archives`), JSON.stringify(h.log.infos));
  });
});

describe('HistoryCore.migrate: a name the archive refuses in a batch', () => {
  it('retries the batch pair by pair when a folder is at one entry name, and only that pair stays plain', async () => {
    const h = archived();
    const [first, refused, last] = TRIO;
    assert.ok(first !== undefined && refused !== undefined && last !== undefined);
    h.archive.plant(ARCHIVE, [{ name: `${refused.entry}/x`, data: 'a folder at the entry name' }]);
    seed(h, TRIO);
    await h.core.migrate();
    assert.equal(h.fs.text(refused.plain), refused.text);
    assertPlainGone(h, [first, last]);
    await assertSameBytes(h, [first, last]);
  });

  it('retries the batch pair by pair when one entry name is too long, and only that pair stays plain', async () => {
    const h = archived();
    const long = `${DIR}/${'x'.repeat(66000)}_${T1}.ts`;
    seed(h, [MAIN_DEC, DEEP_DEC]);
    h.fs.writeOutside(long, 'a version with a very long name');
    await h.core.migrate();
    assert.equal(h.fs.text(long), 'a version with a very long name');
    assertPlainGone(h, [MAIN_DEC, DEEP_DEC]);
    await assertSameBytes(h, [MAIN_DEC, DEEP_DEC]);
  });
});

/** Each plain version of `versions`, and its sidecar, is still at its public name with its own bytes. */
function assertPlainKept(h: ArchiveHarness, versions: readonly Seeded[]): void {
  for (const version of versions) {
    assert.equal(h.fs.isFile(version.plain) ? h.fs.text(version.plain) : 'missing', version.text, `${version.plain} was lost`);
    if (version.sidecar !== undefined) {
      assert.equal(h.fs.isFile(version.plain + META) ? h.fs.text(version.plain + META) : 'missing', version.sidecar, `${version.plain + META} was lost`);
    }
  }
}

describe('HistoryCore.migrate: the archive replaced by another program during the hold (N1)', () => {
  /** An entry no seeded version has. */
  const UNRELATED = { name: `src/other_${T1}.ts`, data: 'another program wrote this' };
  /** The entry name of MAIN_DEC, with other bytes and no label. */
  const MAIN_OTHER_BYTES = { name: MAIN_DEC.entry, data: 'main, other bytes' };

  it('loses no plain version or sidecar of the batch when the archive was replaced after the append and the next open fails', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, DEEP_DEC]);
    const replaced = replaceDuringHold(h, ARCHIVE, [UNRELATED], 'write', 5);
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced after the append');
    assertPlainKept(h, [MAIN_DEC, DEEP_DEC]);
  });

  it('counts no version as moved when the archive was replaced after the append and the next open fails', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, DEEP_DEC]);
    const replaced = replaceDuringHold(h, ARCHIVE, [UNRELATED], 'write', 5);
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced after the append');
    assert.deepEqual(movedLines(h), []);
  });

  it('loses no plain version or sidecar when the replacing archive holds the same name with other bytes and the next open fails', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, DEEP_DEC]);
    const replaced = replaceDuringHold(h, ARCHIVE, [MAIN_OTHER_BYTES], 'write', 5);
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced after the append');
    assertPlainKept(h, [MAIN_DEC, DEEP_DEC]);
    assert.deepEqual(movedLines(h), []);
  });

  it('keeps the plain pair whose name the replacing archive holds with other bytes, when the next open works', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, DEEP_DEC]);
    const replaced = replaceDuringHold(h, ARCHIVE, [MAIN_OTHER_BYTES], 'write');
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced after the append');
    assertPlainKept(h, [MAIN_DEC]);
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry), MAIN_OTHER_BYTES.data);
    // The classic version may have gone into the new file on the rerun, but then with its bytes.
    if (!h.fs.isFile(DEEP_DEC.plain)) {
      await assertSameBytes(h, [DEEP_DEC]);
    }
  });

  it('loses no plain pair claimed under the lock of the part that held it when that part was replaced during the hold and the next open fails', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
    seed(h, [MAIN_DEC]);
    const replaced = replaceDuringHold(h, ARCHIVE, [UNRELATED], 'openWrite', 5);
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced during the hold that claims the pair');
    assertPlainKept(h, [MAIN_DEC]);
    assert.deepEqual(movedLines(h), []);
  });

  it('loses no plain pair claimed under the lock of the part that held it when the replacing part holds the same name with other bytes', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
    seed(h, [MAIN_DEC]);
    const replaced = replaceDuringHold(h, ARCHIVE, [MAIN_OTHER_BYTES], 'openWrite');
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced during the hold that claims the pair');
    assertPlainKept(h, [MAIN_DEC]);
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry), MAIN_OTHER_BYTES.data);
    assert.deepEqual(movedLines(h), []);
  });
});

describe("HistoryCore.migrate: an entry another window wrote at the rerun is never taken for this pass's own (P1)", () => {
  it("keeps the entry of a version when the archive was replaced by another window's copy of it, and the plain file is gone at the rerun", async () => {
    const h = archived();
    seed(h, [MAIN_DEC]);
    const replaced = replaceDuringHold(
      h,
      ARCHIVE,
      [
        { name: MAIN_DEC.entry, data: MAIN_DEC.text },
        { name: MAIN_DEC.entry + META, data: LABEL },
      ],
      'write',
      0,
      () => {
        h.fs.deleteOutside(MAIN_DEC.plain);
        h.fs.deleteOutside(MAIN_DEC.plain + META);
      },
    );
    await h.core.migrate().catch(() => undefined);
    assert.ok(replaced.ran(), 'setup: the archive was never replaced after the append');
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry), MAIN_DEC.text);
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry + META), LABEL);
  });
});

describe('HistoryCore.migrate: an archive deleted between the look and the lock (P2)', () => {
  it('keeps the pair plain, says nothing about a failed write, and takes the lock at most twice', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
    seed(h, [MAIN_DEC]);
    const lockPath = lockPathOf(ARCHIVE);
    let gone = false;
    let locks = 0;
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (call.op === 'createExclusive' && call.path === lockPath) {
        locks += 1;
        if (!gone) {
          gone = true;
          h.fs.deleteOutside(ARCHIVE);
        }
      }
      await previous?.(call);
    };
    await h.core.migrate();
    assert.ok(gone, 'setup: the archive was never taken for a lock');
    assert.ok(locks <= 2, `the archive's lock was taken ${locks} times`);
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith('Kept ')),
      [],
    );
    if (h.fs.isFile(MAIN_DEC.plain)) {
      assert.equal(h.fs.text(MAIN_DEC.plain), MAIN_DEC.text);
    } else {
      await assertSameBytes(h, [MAIN_DEC]);
    }
  });
});

describe('HistoryCore.migrate: a drain during the walk of a large folder (N2)', () => {
  const COUNT = 2000;
  /** How many more looks at files the walk may take once it has to stop. */
  const FEW = 5;

  it('looks at only a few more files once flushHeld and dispose came in during the walk, and the drain resolves', async () => {
    const h = archived();
    for (let i = 0; i < COUNT; i += 1) {
      h.fs.writeOutside(`${DIR}/f${i}_${T1}.ts`, `file ${i}`);
    }
    const statsOfVersions = (): number => h.fs.callsOf('stat').filter((call) => call.path.startsWith(`${DIR}/f`)).length;
    let flush: Promise<void> | undefined;
    let mark = -1;
    let atDrain = -1;
    h.fs.onNext(
      'stat',
      (call) => call.path.startsWith(`${DIR}/f`),
      () => {
        mark = statsOfVersions();
        flush = h.core.flushHeld().then(() => {
          atDrain = statsOfVersions();
        });
        h.core.dispose();
      },
    );
    await h.core.migrate().catch(() => undefined);
    assert.ok(flush !== undefined, 'setup: the walk never looked at a version file');
    await flush;
    assert.ok(atDrain - mark <= FEW, `the walk looked at ${atDrain - mark} more files before the drain resolved`);
    assert.ok(statsOfVersions() - mark <= FEW, `the walk looked at ${statsOfVersions() - mark} more files after flushHeld and dispose`);
  });
});

describe('HistoryCore.migrate: a pair with an mtime in the future (N4)', () => {
  it('takes a labeled pair whose mtime is 30 days ahead, as a quiet one', async () => {
    const h = archived();
    writePlain(h, MAIN_DEC.plain, MAIN_DEC.text, LABEL, NOW + 30 * DAY);
    await h.core.migrate();
    assertPlainGone(h, [MAIN_DEC]);
    await assertSameBytes(h, [MAIN_DEC]);
  });

  it('takes a classic version whose mtime is 30 days ahead, as a quiet one', async () => {
    const h = archived();
    h.fs.writeOutside(DEEP_DEC.plain, DEEP_DEC.text, NOW + 30 * DAY);
    await h.core.migrate();
    assertPlainGone(h, [DEEP_DEC]);
    await assertSameBytes(h, [DEEP_DEC]);
  });
});

describe('HistoryCore sweep: a new file at the path of one dated in the future (N4)', function () {
  // A sweep into an archive that already holds an entry reads it, and that read inflates on the thread pool. Alone it
  // lands within the fixed turns of one step; with the pool busy it took about 50 ms more and the check came too early.
  // The fake clock stops at 6 s, then up to SWEEP_SETTLE_MS of real time lets that work land. Node 22 in Docker: 0.01-0.1 s
  // alone, 1.2-1.9 s in full unit runs (HK-37); the timeout covers the settle and that.
  const SWEEP_SETTLE_MS = 5000;
  this.timeout(3 * SWEEP_SETTLE_MS);

  /** The agent checkpoint, both files dated 30 days ahead. */
  function writeFutureCheckpoint(h: ArchiveHarness): void {
    writePlain(h, AG, AG_TEXT, AGENT_LABEL, NOW + 30 * DAY);
  }

  /** Moves the fake clock 6 s on from now, then lets a sweep it started finish in real time. */
  async function sixSecondsLater(h: ArchiveHarness, end = h.now + 6 * SECOND): Promise<void> {
    await advanceInSteps(h, end, SECOND);
    await settleUntil(() => checkpointGone(h), SWEEP_SETTLE_MS);
  }

  it('gives a new future-dated checkpoint its own 2 s wait after the one first seen at that path was deleted', async () => {
    const h = archived();
    writeFutureCheckpoint(h);
    await h.core.sweep();
    assert.equal(h.fs.text(AG), AG_TEXT, 'setup: the checkpoint was swept the first time the core saw it');
    h.fs.deleteOutside(AG);
    h.fs.deleteOutside(AG + META);
    await advanceInSteps(h, NOW + 60 * SECOND, SECOND);
    writeFutureCheckpoint(h);
    await h.core.sweep();
    assert.equal(h.fs.isFile(AG) ? h.fs.text(AG) : 'swept', AG_TEXT, 'the new checkpoint was swept the first time the core saw it');
    await sixSecondsLater(h);
    assert.ok(checkpointGone(h), 'the new checkpoint was not swept within 6 s');
  });

  it('gives a new future-dated checkpoint its own 2 s wait after the one first seen at that path was swept', async () => {
    const h = archived();
    writeFutureCheckpoint(h);
    await h.core.sweep();
    await sixSecondsLater(h, NOW + 6 * SECOND);
    assert.ok(checkpointGone(h), 'setup: the first checkpoint was not swept within 6 s');
    await advanceInSteps(h, NOW + 60 * SECOND, SECOND);
    writeFutureCheckpoint(h);
    await h.core.sweep();
    assert.equal(h.fs.isFile(AG) ? h.fs.text(AG) : 'swept', AG_TEXT, 'the new checkpoint was swept the first time the core saw it');
    await sixSecondsLater(h);
    assert.ok(checkpointGone(h), 'the new checkpoint was not swept within 6 s');
  });
});

describe('HistoryCore.sweep: the rewrite that takes entries out again runs twice (N5)', () => {
  it('still takes out the entries of a checkpoint deleted before its claim when that rewrite hit a conflict and the task ran again', async () => {
    const h = archived();
    const other = { name: `src/other_${T1}.ts`, data: 'another version' };
    h.archive.plant(ARCHIVE, [other]);
    writeCheckpoint(h);
    const hook = beforeClaim(h, [AG, AG + META], () => {
      h.fs.deleteOutside(AG);
      h.fs.deleteOutside(AG + META);
      h.archive.files.failWhere('rename', (call) => call.to === ARCHIVE, new ArchiveError('conflict', ARCHIVE, 'injected: the archive changed before the rewrite'));
    });
    await h.core.sweep();
    assert.equal(hook.ran, true, 'setup: the sweep never claimed the checkpoint');
    assert.ok(
      h.archive.files.callsOf('rename').some((call) => call.to === ARCHIVE),
      'setup: the sweep never tried to rewrite the archive',
    );
    assert.deepEqual(await sortedNames(h, ARCHIVE), [other.name]);
  });
});

describe('HistoryCore.migrate: the lock held at a claim', () => {
  it('claims a pair an earlier part holds with the same bytes under the lock of that part, not the latest one', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
    h.archive.plant(PART_2, [{ name: `src/other_${T1}.ts`, data: 'another version' }]);
    seed(h, [MAIN_DEC, DEEP_DEC]);
    const locks = { first: false, latest: true };
    const hook = beforeClaim(h, [MAIN_DEC.plain], () => {
      locks.first = h.fs.isFile(lockPathOf(ARCHIVE));
      locks.latest = h.fs.isFile(lockPathOf(PART_2));
    });
    await h.core.migrate();
    assert.equal(hook.ran, true, 'setup: the migration never claimed the pair');
    assert.deepEqual(locks, { first: true, latest: false });
    assertPlainGone(h, [MAIN_DEC]);
  });
});

describe('HistoryCore.migrate: flushHeld and dispose while a pass waits on a lock', () => {
  it("ends the wait on another live process's lock within about 500 ms of the archive clock after dispose, and loses no version", async () => {
    const h = archived({}, { tunables: { lockWaitMs: 10_000 } });
    h.archive.plantLock(ARCHIVE);
    seed(h, [MAIN_DEC]);
    let started = -1;
    let flush: Promise<void> | undefined;
    const lockPath = lockPathOf(ARCHIVE);
    h.archive.files.before = (call) => {
      if (flush === undefined && call.op === 'createExclusive' && call.path === lockPath) {
        started = h.archive.clock.time;
        flush = h.core.flushHeld();
        h.core.dispose();
      }
    };
    await h.core.migrate().catch(() => undefined);
    assert.ok(flush !== undefined, "setup: the migration never tried to take the archive's lock");
    await flush;
    const waited = h.archive.clock.time - started;
    assert.ok(waited <= 800, `the pass waited ${waited} ms of the archive clock after dispose`);
    assertPlainKept(h, [MAIN_DEC]);
  });
});

// HK-37: the migration's batches are bounded by bytes, not only by count.

/** The batch byte budget the HK-37 tests give the intake: three small pairs fit, the oversized version alone doesn't. */
const BATCH_BUDGET = 1000;

/** An intake on its own store over a fake disk, with the batch byte budget set, as `HistoryCore` would build it. */
interface IntakeRig {
  readonly fs: FakeFileSystem;
  readonly kit: ArchiveKit;
  readonly store: ArchiveStore;
  readonly intake: ArchiveIntake;
}

/**
 * The rig for the alpha root. The budget goes in as the intake's own tunables, `tunables: { maxBatchBytes }` on its deps
 * (the HK-37 seam). The deps are built as a variable rather than a literal, so this file compiles before the field exists.
 */
function intakeRig(): IntakeRig {
  const fs = new FakeFileSystem();
  const log = new RecordingLog();
  const kit = new ArchiveKit(fs, {});
  const store = new ArchiveStore({ config: kit.deps({}), fs, rawFs: fs, path: path.posix, log, roots: () => [ROOT] });
  const deps = { fs, path: path.posix, log, store, now: () => NOW, stopped: () => false, tunables: { maxBatchBytes: BATCH_BUDGET } };
  return { fs, kit, store, intake: new ArchiveIntake(deps) };
}

/** A migration of the alpha root through the rig, as `HistoryCore` runs one: the walk, then each batch. */
async function migrateRig(rig: IntakeRig): Promise<void> {
  const plan = await rig.intake.collect(ROOT, 'all');
  for (const batch of plan.batches) {
    await rig.intake.runBatch(ROOT, batch);
  }
}

/** What the rig's migration held in memory: the most bytes read between two appends, and the bytes each append got. */
interface BatchBytes {
  peakLoaded: number;
  readonly appended: number[];
}

/**
 * Records the bytes the intake reads from plain files outside an append (the pairs it loads for the next one), and the
 * bytes of the pairs each append of the store gets. Reads during an append (the claims' checks) don't count.
 */
function recordBatchBytes(rig: IntakeRig): BatchBytes {
  const record: BatchBytes = { peakLoaded: 0, appended: [] };
  let loaded = 0;
  let appending = 0;
  const readFile = rig.fs.readFile.bind(rig.fs);
  rig.fs.readFile = async (filePath: string): Promise<Uint8Array> => {
    const data = await readFile(filePath);
    if (appending === 0) {
      loaded += data.byteLength;
      record.peakLoaded = Math.max(record.peakLoaded, loaded);
    }
    return data;
  };
  const appendPairs = rig.store.appendPairs.bind(rig.store);
  rig.store.appendPairs = async (root, month, pairs, control) => {
    record.appended.push(pairs.reduce((sum, pair) => sum + pair.data.byteLength + (pair.sidecar?.byteLength ?? 0), 0));
    appending += 1;
    try {
      return await appendPairs(root, month, pairs, control);
    } finally {
      appending -= 1;
      loaded = 0;
    }
  };
  return record;
}

describe('HK-37: a migration batch is bounded by bytes', () => {
  /** A version of 1,500 bytes, over the budget on its own. */
  const BIG = `${DIR}/big_${T1}.ts`;
  const BIG_ENTRY = `src/big_${T1}.ts`;
  /** Six labeled pairs of about 300 bytes each: three fit the budget. */
  const NEIGHBORS = Array.from({ length: 6 }, (_, i) => ({
    plain: `${DIR}/n${i}_${T1}.ts`,
    entry: `src/n${i}_${T1}.ts`,
    text: `neighbor ${i} `.padEnd(250, '.'),
    sidecar: sidecarText({ kind: 'checkpoint', note: `neighbor ${i}` }),
  }));

  /** The rig with the oversized version and its six neighbors as plain files. */
  function seeded(): IntakeRig {
    const rig = intakeRig();
    rig.fs.writeOutside(BIG, 'x'.repeat(1500));
    for (const neighbor of NEIGHBORS) {
      rig.fs.writeOutside(neighbor.plain + META, neighbor.sidecar);
      rig.fs.writeOutside(neighbor.plain, neighbor.text);
    }
    return rig;
  }

  it('HK-37: never reads a version larger than the batch byte budget', async () => {
    const rig = seeded();
    await migrateRig(rig);
    assert.deepEqual(
      rig.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === BIG),
      [],
    );
  });

  it('HK-37: leaves a version larger than the batch byte budget plain and out of the archive', async () => {
    const rig = seeded();
    await migrateRig(rig);
    assert.equal(rig.fs.text(BIG), 'x'.repeat(1500));
    assert.deepEqual(
      ((await rig.kit.names(ARCHIVE)) ?? []).filter((name) => name.startsWith(BIG_ENTRY)),
      [],
    );
  });

  it('HK-37: moves every pair next to an oversized version into the archive', async () => {
    const rig = seeded();
    await migrateRig(rig);
    const names = (await rig.kit.names(ARCHIVE)) ?? [];
    assert.deepEqual(
      NEIGHBORS.flatMap((neighbor) => [neighbor.entry, neighbor.entry + META]).filter((name) => !names.includes(name)),
      [],
    );
    assert.deepEqual(
      NEIGHBORS.flatMap((neighbor) => [neighbor.plain, neighbor.plain + META]).filter((filePath) => rig.fs.isFile(filePath)),
      [],
    );
  });

  it('HK-37: loads at most the batch byte budget of plain files before each append', async () => {
    const rig = seeded();
    const record = recordBatchBytes(rig);
    await migrateRig(rig);
    assert.ok(record.appended.length > 0, 'setup: the migration never appended');
    assert.ok(record.peakLoaded <= BATCH_BUDGET, `the migration loaded ${record.peakLoaded} bytes before one append`);
  });

  it('HK-37: hands each append pairs of at most the batch byte budget, sidecars counted', async () => {
    const rig = seeded();
    const record = recordBatchBytes(rig);
    await migrateRig(rig);
    assert.ok(record.appended.length > 0, 'setup: the migration never appended');
    assert.deepEqual(
      record.appended.filter((bytes) => bytes > BATCH_BUDGET),
      [],
    );
  });
});

describe('HK-37: a batch that no empty part can hold whole', () => {
  /** Part capacity: two of the versions fit one part, three don't. */
  const CAPACITY = 5000;
  /** Bytes of each version: random, so they are stored as they are. */
  const SIZE = 2000;
  const VERSIONS = ['p0', 'p1', 'p2'].map((name) => ({ plain: `${DIR}/${name}_${T1}.ts`, entry: `src/${name}_${T1}.ts` }));
  /** The parts a split batch may need, and a spare one. */
  const USABLE_PARTS = [ARCHIVE, PART_2, `${ROOT}/history-2026-12.3.zip`];

  /** `size` bytes that don't deflate: an LCG from `seed`. */
  function noise(seed: number, size: number): Uint8Array {
    const bytes = new Uint8Array(size);
    let state = seed;
    for (let i = 0; i < size; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      bytes[i] = state >>> 24;
    }
    return bytes;
  }

  /** A harness with a small part capacity and the three versions as plain files. */
  function seeded(): ArchiveHarness {
    const h = archived({}, { tunables: { maxBytes: CAPACITY } });
    VERSIONS.forEach((version, i) => writePlain(h, version.plain, noise(i + 1, SIZE)));
    return h;
  }

  it('HK-37: moves every version of the batch into the parts of its month, split across them', async () => {
    const h = seeded();
    await h.core.migrate();
    const names: string[] = [];
    for (const part of USABLE_PARTS) {
      names.push(...((await h.archive.names(part)) ?? []));
    }
    assert.deepEqual(names.sort(), VERSIONS.map((version) => version.entry).sort());
    assert.deepEqual(
      VERSIONS.map((version) => version.plain).filter((filePath) => h.fs.isFile(filePath)),
      [],
    );
  });

  it('HK-37: takes the lock of no part past the third for a batch that no empty part can hold whole', async () => {
    const h = seeded();
    await h.core.migrate();
    const laterLocks = new Set(Array.from({ length: 61 }, (_, n) => lockPathOf(`${ROOT}/history-2026-12.${n + 4}.zip`)));
    assert.deepEqual(
      h.archive.files.callsOf('createExclusive').filter((call) => laterLocks.has(call.path)),
      [],
    );
  });

  it('HK-37: keeps every part it writes within the part capacity', async () => {
    const h = seeded();
    await h.core.migrate();
    for (const part of USABLE_PARTS) {
      const size = h.fs.bytes(part)?.byteLength ?? 0;
      assert.ok(size <= CAPACITY, `${part} has ${size} bytes`);
    }
  });
});

// HK-47: the sweep admits a pair only as it still is when its bytes are loaded.

/**
 * Runs `action` once, between the sweep's selection of the pair at `versionPath` and the load of its bytes: right before
 * the first look at either of its files after the selection read its sidecar. The look then sees the disk as `action`
 * left it.
 */
function betweenSelectionAndLoad(h: ArchiveHarness, versionPath: string, action: () => void): { readonly ran: () => boolean } {
  let selected = false;
  let ran = false;
  h.fs.onNext(
    ['stat', 'readFile', 'readFileUpTo'],
    (call) => {
      if (!selected) {
        selected = (call.op === 'readFile' || call.op === 'readFileUpTo') && call.path === versionPath + META;
        return false;
      }
      return call.path === versionPath || call.path === versionPath + META;
    },
    () => {
      ran = true;
      action();
    },
  );
  return { ran: () => ran };
}

/** The entries of the checkpoint `AG` (version and sidecar) that December's archive holds. */
async function checkpointEntries(h: ArchiveHarness): Promise<string[]> {
  return (await sortedNames(h, ARCHIVE)).filter((name) => name.startsWith(AG_ENTRY));
}

describe('HK-47: a pair that changed between the sweep selection and the load', () => {
  it("HK-47: leaves a pair plain when a user's checkpoint label replaced its agent label before the load", async () => {
    const h = archived();
    writeCheckpoint(h);
    const hook = betweenSelectionAndLoad(h, AG, () => h.fs.writeOutside(AG + META, LABEL));
    await h.core.sweep();
    assert.equal(hook.ran(), true, 'setup: the sweep never looked at the checkpoint after selecting it');
    assert.equal(h.fs.text(AG), AG_TEXT);
    assert.equal(h.fs.text(AG + META), LABEL);
    assert.deepEqual(await checkpointEntries(h), []);
  });

  it('HK-47: leaves a pair plain when its version was rewritten with the same bytes before the load', async () => {
    const h = archived();
    writeCheckpoint(h);
    const hook = betweenSelectionAndLoad(h, AG, () => h.fs.writeOutside(AG, AG_TEXT, h.now));
    await h.core.sweep();
    assert.equal(hook.ran(), true, 'setup: the sweep never looked at the checkpoint after selecting it');
    assert.equal(h.fs.text(AG), AG_TEXT);
    assert.equal(h.fs.text(AG + META), AGENT_LABEL);
    assert.deepEqual(await checkpointEntries(h), []);
  });

  it('HK-47: leaves a pair plain when its sidecar was rewritten with the same bytes before the load', async () => {
    const h = archived();
    writeCheckpoint(h);
    const hook = betweenSelectionAndLoad(h, AG, () => h.fs.writeOutside(AG + META, AGENT_LABEL, h.now));
    await h.core.sweep();
    assert.equal(hook.ran(), true, 'setup: the sweep never looked at the checkpoint after selecting it');
    assert.equal(h.fs.text(AG), AG_TEXT);
    assert.equal(h.fs.text(AG + META), AGENT_LABEL);
    assert.deepEqual(await checkpointEntries(h), []);
  });

  it('HK-47: sweeps a pair rewritten before the load on a later pass, once it has been quiet for 2 s', async () => {
    const h = archived();
    writeCheckpoint(h);
    betweenSelectionAndLoad(h, AG, () => h.fs.writeOutside(AG, AG_TEXT, h.now));
    await h.core.sweep();
    assert.equal(h.fs.text(AG), AG_TEXT, 'setup: the first pass took the pair it saw rewritten');
    h.now = NOW + 3 * SECOND;
    await h.core.sweep();
    assert.ok(checkpointGone(h), 'the later pass left the quiet checkpoint plain');
    assert.deepEqual(await checkpointEntries(h), [AG_ENTRY, AG_ENTRY + META]);
  });

  it('HK-47: sweeps an unchanged agent pair of the same batch while the relabeled one stays plain', async () => {
    const h = archived();
    const other = `${DIR}/util_${T_AG}.ts`;
    const otherEntry = `src/util_${T_AG}.ts`;
    writeCheckpoint(h);
    writePlain(h, other, 'another agent checkpoint', AGENT_LABEL);
    const hook = betweenSelectionAndLoad(h, AG, () => h.fs.writeOutside(AG + META, LABEL));
    await h.core.sweep();
    assert.equal(hook.ran(), true, 'setup: the sweep never looked at the checkpoint after selecting it');
    assert.equal(h.fs.isFile(other), false, 'the unchanged agent checkpoint was not swept');
    assert.deepEqual(
      (await sortedNames(h, ARCHIVE)).filter((name) => name.startsWith(otherEntry)),
      [otherEntry, otherEntry + META],
    );
    assert.equal(h.fs.text(AG + META), LABEL);
    assert.deepEqual(await checkpointEntries(h), []);
  });

  it("HK-47: the watcher's sweep leaves a pair plain when a user's checkpoint label replaced its agent label before the load", async () => {
    const h = archived();
    writeCheckpoint(h, NOW);
    const hook = betweenSelectionAndLoad(h, AG, () => h.fs.writeOutside(AG + META, LABEL));
    h.core.notePlainChange(AG);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => hook.ran(), 'the sweep looked at the checkpoint after selecting it');
    await settleLonger();
    assert.equal(h.fs.text(AG), AG_TEXT);
    assert.equal(h.fs.text(AG + META), LABEL);
    assert.deepEqual(await checkpointEntries(h), []);
  });

  it('HK-47: still sweeps an agent pair that nothing changed between the selection and the load', async () => {
    const h = archived();
    writeCheckpoint(h);
    const hook = betweenSelectionAndLoad(h, AG, () => undefined);
    await h.core.sweep();
    assert.equal(hook.ran(), true, 'setup: the sweep never looked at the checkpoint after selecting it');
    assert.ok(checkpointGone(h), 'the unchanged agent checkpoint was not swept');
    assert.deepEqual(await checkpointEntries(h), [AG_ENTRY, AG_ENTRY + META]);
  });
});

// HK-37: a pair is read only as long as it was measured.

describe('HK-37: a pair that changed size between the measure and the read', () => {
  /** Runs `action` once, right before the first read of `filePath`, whole or bounded: after the batch measured it by stat. */
  function beforeReadOf(h: ArchiveHarness, filePath: string, action: () => void): { readonly ran: () => boolean } {
    let ran = false;
    h.fs.onNext(
      ['readFile', 'readFileUpTo'],
      (call) => call.path === filePath,
      () => {
        ran = true;
        action();
      },
    );
    return { ran: () => ran };
  }

  /** The entry names of the November archive, none when it was never written. */
  async function novemberNames(h: ArchiveHarness): Promise<string[]> {
    return (await h.archive.names(NOVEMBER)) ?? [];
  }

  it('HK-37: leaves a version plain that grew between the measure and the read, and writes nothing of it to the archive', async () => {
    const h = archived();
    seed(h, [MAIN_NOV]);
    const hook = beforeReadOf(h, MAIN_NOV.plain, () => h.fs.writeOutside(MAIN_NOV.plain, `${MAIN_NOV.text}, and then a lot more than it was`));
    await h.core.migrate();
    assert.equal(hook.ran(), true, 'setup: the version was never read');
    assert.equal(h.fs.text(MAIN_NOV.plain), `${MAIN_NOV.text}, and then a lot more than it was`);
    assert.deepEqual(await novemberNames(h), []);
  });

  it("HK-37: leaves a pair plain when its sidecar grew between the measure and the read", async () => {
    const h = archived();
    seed(h, [MAIN_DEC]);
    const grown = `${LABEL}${' '.repeat(200)}`;
    const hook = beforeReadOf(h, MAIN_DEC.plain + META, () => h.fs.writeOutside(MAIN_DEC.plain + META, grown));
    await h.core.migrate();
    assert.equal(hook.ran(), true, 'setup: the sidecar was never read');
    assert.equal(h.fs.text(MAIN_DEC.plain), MAIN_DEC.text);
    assert.equal(h.fs.text(MAIN_DEC.plain + META), grown);
    assert.deepEqual((await h.archive.names(ARCHIVE)) ?? [], []);
  });

  it('HK-37: says at debug level that it skipped the pair, by its path', async () => {
    const h = archived();
    seed(h, [MAIN_NOV]);
    beforeReadOf(h, MAIN_NOV.plain, () => h.fs.writeOutside(MAIN_NOV.plain, `${MAIN_NOV.text}, and then a lot more than it was`));
    await h.core.migrate();
    assert.ok(h.log.debugs.includes(`Skipped ${MAIN_NOV.plain}: its size changed since it was measured.`), JSON.stringify(h.log.debugs));
  });

  it('HK-37: still moves the other pairs of the same month when one grew', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, UTIL_DEC, README_DEC]);
    beforeReadOf(h, README_DEC.plain, () => h.fs.writeOutside(README_DEC.plain, `${README_DEC.text}, and then a lot more than it was`));
    await h.core.migrate();
    assert.equal(h.fs.isFile(README_DEC.plain), true);
    assert.deepEqual([...((await h.archive.names(ARCHIVE)) ?? [])].sort(), expectedNames([MAIN_DEC, UTIL_DEC], ARCHIVE));
    assertPlainGone(h, [MAIN_DEC, UTIL_DEC]);
  });

  it('HK-37: still moves a pair whose files are as they were measured', async () => {
    const h = archived();
    seed(h, [MAIN_NOV]);
    const hook = beforeReadOf(h, MAIN_NOV.plain, () => undefined);
    await h.core.migrate();
    assert.equal(hook.ran(), true, 'setup: the version was never read');
    assert.equal(h.fs.isFile(MAIN_NOV.plain), false);
    assert.deepEqual(await novemberNames(h), [MAIN_NOV.entry]);
    assert.equal(await h.archive.text(NOVEMBER, MAIN_NOV.entry), MAIN_NOV.text);
  });

  /** Far more than any seeded file: what a file that kept growing could hold by the time it is read. */
  const GROWN = 'x'.repeat(64 * 1024);

  /**
   * Fails unless every read of `filePath` was bounded at `measured` bytes and one more: none read the file whole, at
   * least one ran, each asked for at most that, and none gave more.
   */
  function assertReadUpTo(h: ArchiveHarness, filePath: string, measured: number): void {
    assert.deepEqual(
      h.fs.callsOf('readFile').filter((call) => call.path === filePath),
      [],
      `${filePath} was read whole`,
    );
    const reads = h.fs.boundedReadsOf(filePath);
    assert.ok(reads.length > 0, `${filePath} was never read with a bound`);
    for (const read of reads) {
      assert.ok(read.limit <= measured + 1, `a read of ${filePath} asked for ${read.limit} bytes, over the ${measured} measured and one more`);
      assert.ok(read.returned <= measured + 1, `a read of ${filePath} gave ${read.returned} bytes, over the ${measured} measured and one more`);
    }
  }

  it('HK-37: reads a version that grew after it was measured only up to its measured size and one byte more', async () => {
    const h = archived();
    seed(h, [MAIN_NOV]);
    const measured = utf8(MAIN_NOV.text).byteLength;
    const hook = beforeReadOf(h, MAIN_NOV.plain, () => h.fs.writeOutside(MAIN_NOV.plain, GROWN));
    await h.core.migrate();
    assert.equal(hook.ran(), true, 'setup: the version was never read');
    assertReadUpTo(h, MAIN_NOV.plain, measured);
    assert.equal(h.fs.text(MAIN_NOV.plain), GROWN);
    assert.deepEqual(await novemberNames(h), []);
  });

  it('HK-37: reads a label that grew after it was measured only up to its measured size and one byte more', async () => {
    const h = archived();
    seed(h, [MAIN_DEC]);
    const measured = utf8(LABEL).byteLength;
    const grown = `${LABEL}${GROWN}`;
    const hook = beforeReadOf(h, MAIN_DEC.plain + META, () => h.fs.writeOutside(MAIN_DEC.plain + META, grown));
    await h.core.migrate();
    assert.equal(hook.ran(), true, 'setup: the sidecar was never read');
    assertReadUpTo(h, MAIN_DEC.plain + META, measured);
    assert.equal(h.fs.text(MAIN_DEC.plain + META), grown);
    assert.deepEqual((await h.archive.names(ARCHIVE)) ?? [], []);
  });

  it('HK-37: reads each pair of the month only as far as it was measured, and still moves the others when one grew', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, UTIL_DEC, README_DEC]);
    beforeReadOf(h, README_DEC.plain, () => h.fs.writeOutside(README_DEC.plain, GROWN));
    await h.core.migrate();
    assertReadUpTo(h, README_DEC.plain, utf8(README_DEC.text).byteLength);
    for (const pair of [MAIN_DEC, UTIL_DEC]) {
      assertReadUpTo(h, pair.plain, utf8(pair.text).byteLength);
      assertReadUpTo(h, pair.plain + META, utf8(pair.sidecar ?? '').byteLength);
    }
    assert.equal(h.fs.text(README_DEC.plain), GROWN);
    assert.deepEqual([...((await h.archive.names(ARCHIVE)) ?? [])].sort(), expectedNames([MAIN_DEC, UTIL_DEC], ARCHIVE));
    assertPlainGone(h, [MAIN_DEC, UTIL_DEC]);
  });

  it('HK-37: leaves a version plain that shrank after it was measured', async () => {
    const h = archived();
    seed(h, [MAIN_NOV]);
    const hook = beforeReadOf(h, MAIN_NOV.plain, () => h.fs.writeOutside(MAIN_NOV.plain, 'main'));
    await h.core.migrate();
    assert.equal(hook.ran(), true, 'setup: the version was never read');
    assert.equal(h.fs.text(MAIN_NOV.plain), 'main');
    assert.deepEqual(await novemberNames(h), []);
  });
});

describe('HK-37: a file the intake compares after a stat, grown before the read', () => {
  it('HK-37: reads a claimed version under its staged name only up to the archived size and one byte more, keeps it when it grew, and still moves its unchanged neighbor', async () => {
    const h = archived();
    seed(h, [MAIN_DEC, UTIL_DEC]);
    const growth = growBeforeRead(h.fs, (filePath) => isStagedNameOf(MAIN_DEC.plain, filePath));
    await h.core.migrate();
    const staged = growth.grownPath();
    assert.ok(staged !== undefined, 'setup: the claimed version was never read under its staged name');
    assertReadStopsAt(h.fs, staged, utf8(MAIN_DEC.text).byteLength + 1);
    assert.equal(h.fs.isFile(staged), true, 'the staged file that grew was deleted');
    assert.equal(h.fs.bytes(staged)?.byteLength, utf8(GROWN_TEXT).byteLength, 'the staged file that grew lost bytes');
    assert.equal(await h.archive.text(ARCHIVE, MAIN_DEC.entry), MAIN_DEC.text);
    assert.equal(await h.archive.text(ARCHIVE, UTIL_DEC.entry), UTIL_DEC.text);
    assertPlainGone(h, [UTIL_DEC]);
    assert.deepEqual(stagedFilesOf(h, UTIL_DEC.plain), [], 'the unchanged neighbor left a staged file');
  });

  it('HK-37: reads a staged leftover only up to its measured size and one byte more, and keeps it when it grew', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: MAIN_DEC.entry, data: MAIN_DEC.text },
      { name: MAIN_DEC.entry + META, data: LABEL },
    ]);
    const staged = `${MAIN_DEC.plain}.0a1b2c3d${TEMP_SUFFIX}`;
    h.fs.writeOutside(staged, MAIN_DEC.text, NOW - 90 * DAY);
    const growth = growBeforeRead(h.fs, (filePath) => filePath === staged);
    await h.core.migrate();
    assert.equal(growth.grownPath(), staged, 'setup: the leftover was never read');
    assertReadStopsAt(h.fs, staged, utf8(MAIN_DEC.text).byteLength + 1);
    assert.equal(h.fs.bytes(staged)?.byteLength, utf8(GROWN_TEXT).byteLength, 'the leftover that grew was deleted or cut');
  });
});
