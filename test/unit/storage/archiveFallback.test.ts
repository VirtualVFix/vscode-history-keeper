// HistoryCore.versionMovedFrom: the archived version that a plain version file became when the migration or the sweep
// moved it into its month's archive, found by entry name in that month's archives of the same storage root. An editor
// still open on the plain path is served through it.
import * as assert from 'node:assert/strict';
import { ALPHA_HASH, DATA, FALLBACK, SECOND, NOW, sidecarText, utf8, type ArchiveHarness } from './helpers';
import { archived, waitFor, writePlain } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const SRC = '/w/alpha/src/main.ts';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const META = '.meta.json';

const T1 = '20261201100000';
/** An agent checkpoint a minute before NOW. */
const T_AG = '20261204115900';

const PLAIN = `${DIR}/main_${T1}.ts`;
const ENTRY = `src/main_${T1}.ts`;
const TEXT = 'main, december';
const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

/** The archived version `versionMovedFrom` gives for `plainPath`, or a failed assertion naming what was asked. */
async function movedFrom(h: ArchiveHarness, plainPath: string): Promise<NonNullable<Awaited<ReturnType<ArchiveHarness['core']['versionMovedFrom']>>>> {
  const found = await h.core.versionMovedFrom(plainPath);
  assert.ok(found !== undefined, `no archived version was found for ${plainPath}`);
  return found;
}

describe('HistoryCore.versionMovedFrom: after the migration', () => {
  it('gives the archived version a migrated plain version became', async () => {
    const h = archived();
    writePlain(h, PLAIN, TEXT);
    await h.core.migrate();
    assert.equal(h.fs.isFile(PLAIN), false, 'setup: the migration left the plain version');
    const found = await movedFrom(h, PLAIN);
    assert.equal(found.versionPath, `${ARCHIVE}/${ENTRY}`);
    assert.equal(found.sourcePath, SRC);
    assert.equal(found.timestamp, T1);
  });

  it('reads the bytes the plain version had through the version it gives', async () => {
    const h = archived();
    writePlain(h, PLAIN, TEXT);
    await h.core.migrate();
    assert.deepEqual(await h.core.readVersion(await movedFrom(h, PLAIN)), utf8(TEXT));
  });
});

describe('HistoryCore.versionMovedFrom: after the sweep', () => {
  const AG = `${DIR}/main_${T_AG}.ts`;

  it('gives the archived version a swept agent checkpoint became, with its kind and source', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL);
    await h.core.sweep();
    assert.equal(h.fs.isFile(AG), false, 'setup: the sweep left the checkpoint');
    const found = await movedFrom(h, AG);
    assert.equal(found.versionPath, `${ARCHIVE}/src/main_${T_AG}.ts`);
    assert.equal(found.kind, 'checkpoint');
    assert.equal(found.source, 'agent');
    assert.deepEqual(await h.core.readVersion(found), utf8('agent checkpoint'));
  });

  it('gives the archived version a checkpoint swept on a watcher event became', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => !h.fs.isFile(AG), 'the checkpoint swept');
    assert.equal((await movedFrom(h, AG)).versionPath, `${ARCHIVE}/src/main_${T_AG}.ts`);
  });
});

describe('HistoryCore.versionMovedFrom: where the entry is', () => {
  it('finds the entry in a later part of the month', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `src/util_${T1}.ts`, data: 'another version' }]);
    h.archive.plant(PART_2, [{ name: ENTRY, data: TEXT }]);
    const found = await movedFrom(h, PLAIN);
    assert.equal(found.versionPath, `${PART_2}/${ENTRY}`);
    assert.deepEqual(await h.core.readVersion(found), utf8(TEXT));
  });

  it('gives the sidecar entry its kind and note', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: ENTRY, data: TEXT },
      { name: ENTRY + META, data: sidecarText({ kind: 'checkpoint', note: 'before the refactor' }) },
    ]);
    const found = await movedFrom(h, PLAIN);
    assert.equal(found.kind, 'checkpoint');
    assert.equal(found.note, 'before the refactor');
  });

  it('finds the entry in the root of folder mode', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    h.archive.plant(`${root}/history-2026-12.zip`, [{ name: ENTRY, data: TEXT }]);
    assert.equal((await movedFrom(h, `${root}/${ENTRY}`)).versionPath, `${root}/history-2026-12.zip/${ENTRY}`);
  });

  it('finds the entry of a file outside every project in _external', async () => {
    const h = archived();
    const external = `${FALLBACK}/_external`;
    h.archive.plant(`${external}/history-2026-12.zip`, [{ name: `tmp/notes/todo_${T1}.txt`, data: 'todo' }]);
    const found = await movedFrom(h, `${external}/tmp/notes/todo_${T1}.txt`);
    assert.equal(found.versionPath, `${external}/history-2026-12.zip/tmp/notes/todo_${T1}.txt`);
    assert.equal(found.sourcePath, '/tmp/notes/todo.txt');
  });

  it('finds the entry of a file at the project root', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `README_${T1}.md`, data: 'readme' }]);
    assert.equal((await movedFrom(h, `${ROOT}/README_${T1}.md`)).versionPath, `${ARCHIVE}/README_${T1}.md`);
  });

  it('finds an entry with unicode folder and file names', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `документы/файл_${T1}.md`, data: 'д' }]);
    assert.equal((await movedFrom(h, `${ROOT}/документы/файл_${T1}.md`)).versionPath, `${ARCHIVE}/документы/файл_${T1}.md`);
  });
});

describe('HistoryCore.versionMovedFrom: nothing to give', () => {
  /** December's archive holding the version of PLAIN. */
  function withEntry(): ArchiveHarness {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: ENTRY, data: TEXT }]);
    return h;
  }

  /** Fails unless PLAIN is found: the cases below are only worth something next to a lookup that works. */
  async function assertPlainFound(h: ArchiveHarness): Promise<void> {
    assert.equal((await h.core.versionMovedFrom(PLAIN))?.versionPath, `${ARCHIVE}/${ENTRY}`, 'setup: the entry of PLAIN was not found');
  }

  it('gives nothing for a path that never had a version', async () => {
    const h = withEntry();
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(`${DIR}/other_${T1}.ts`), undefined);
  });

  it('gives nothing for a version of another second of the same file', async () => {
    const h = withEntry();
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(`${DIR}/main_20261201100001.ts`), undefined);
  });

  it('gives nothing for the same name in another storage root', async () => {
    const h = withEntry();
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(`/w/beta/.history/${ENTRY}`), undefined);
  });

  it("gives nothing for an entry of that name in another month's archive", async () => {
    const h = withEntry();
    const util = `src/util_${T1}.ts`;
    h.archive.plant(NOVEMBER, [{ name: util, data: 'filed under the wrong month' }]);
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(`${DIR}/util_${T1}.ts`), undefined);
  });

  it('gives nothing for a path that is not a version name', async () => {
    const h = withEntry();
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(`${DIR}/main.ts`), undefined);
  });

  it('gives nothing for a path outside every storage root', async () => {
    const h = withEntry();
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(`/elsewhere/${ENTRY}`), undefined);
  });

  it('gives nothing for the sidecar path of a moved version', async () => {
    const h = withEntry();
    await assertPlainFound(h);
    assert.equal(await h.core.versionMovedFrom(PLAIN + META), undefined);
  });
});
