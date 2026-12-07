// HistoryCore.holdsArchives: whether any storage root of the window holds a month's archive, in every place a root holds
// history now, a pending move's second place included. Reading only, so an untrusted root's archive counts too.
import * as assert from 'node:assert/strict';
import { STATE_KEYS } from '../../../src/constants';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import { ALPHA, ALPHA_HASH, BETA_HASH, DATA, FALLBACK, harness, sidecarText, type ArchiveHarness, type HarnessOptions } from './helpers';

const ROOT = '/w/alpha/.history';
const BETA_ROOT = '/w/beta/.history';
const EXTERNAL_ROOT = `${FALLBACK}/_external`;
const NEXT = '/data2';
const DEC = 'history-2026-12.zip';
const T1 = '20261201090000';
const META = '.meta.json';

/** A harness with archives on. */
function archived(options: HarnessOptions = {}): ArchiveHarness {
  return harness({ ...options, archive: true });
}

/** One archived version of `src/main.ts`, enough for an archive to count. */
const ONE_ENTRY = [{ name: `src/main_${T1}.ts`, data: 'archived' }];

/** What a window keeps across reloads: VS Code's workspace state, as plain keys and values. */
type WorkspaceState = Map<string, unknown>;

/** A journal port over `state` that keeps JSON copies, as workspace state does. */
function journalPort(state: WorkspaceState): MoveJournalPort {
  return {
    read: (): unknown => state.get(STATE_KEYS.pendingStorageMove),
    write: (value: unknown): Promise<void> => {
      if (value === undefined) {
        state.delete(STATE_KEYS.pendingStorageMove);
      } else {
        state.set(STATE_KEYS.pendingStorageMove, JSON.parse(JSON.stringify(value)) as unknown);
      }
      return Promise.resolve();
    },
  };
}

describe('HistoryCore.holdsArchives: no archive', () => {
  it('is false when no storage root exists', async () => {
    const h = archived();
    assert.equal(await h.core.holdsArchives(), false);
  });

  it('is false when the storage roots exist and are empty', async () => {
    const h = archived();
    h.fs.mkdirOutside(ROOT);
    h.fs.mkdirOutside(BETA_ROOT);
    h.fs.mkdirOutside(EXTERNAL_ROOT);
    assert.equal(await h.core.holdsArchives(), false);
  });

  it('is false for plain history only, with sidecars', async () => {
    const h = archived();
    h.fs.writeOutside(`${ROOT}/src/main_${T1}.ts`, 'plain');
    h.fs.writeOutside(`${ROOT}/src/main_${T1}.ts${META}`, sidecarText({ kind: 'checkpoint', note: 'n' }));
    h.fs.writeOutside(`${EXTERNAL_ROOT}/tmp/todo_${T1}.txt`, 'outside');
    assert.equal(await h.core.holdsArchives(), false);
  });

  it('is false for a source folder named like an archive at a root, holding plain versions', async () => {
    const h = archived();
    h.fs.writeOutside(`${ROOT}/${DEC}/notes_${T1}.md`, 'plain version of /w/alpha/history-2026-12.zip/notes.md');
    assert.equal(await h.core.holdsArchives(), false);
  });

  it("is false for an archive's lock and leftover files without the archive", async () => {
    const h = archived();
    h.fs.writeOutside(`${ROOT}/${DEC}.hk-lock`, '{}');
    h.fs.writeOutside(`${ROOT}/${DEC}.00000000000000aa.hk-tmp`, 'temp');
    h.fs.writeOutside(`${ROOT}/${DEC}.00000000000000bb.hk-damaged`, 'damaged');
    assert.equal(await h.core.holdsArchives(), false);
  });

  it('is false for a file named like an archive below the top of a root', async () => {
    const h = archived();
    h.fs.writeOutside(`${ROOT}/src/${DEC}`, 'not a month archive of this root');
    assert.equal(await h.core.holdsArchives(), false);
  });
});

describe('HistoryCore.holdsArchives: an archive in a root', () => {
  it("is true for an archive in a project's .history root", async () => {
    const h = archived();
    h.archive.plant(`${ROOT}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it("is true for an archive in the second project's root only", async () => {
    const h = archived();
    h.fs.writeOutside(`${ROOT}/src/main_${T1}.ts`, 'plain');
    h.archive.plant(`${BETA_ROOT}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it("is true for a month's second part only", async () => {
    const h = archived();
    h.archive.plant(`${ROOT}/history-2026-12.2.zip`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it('is true for an archive in a folder mode root', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.archive.plant(`${DATA}/alpha-${ALPHA_HASH}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it("is true for an archive in the second project's folder mode root", async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.archive.plant(`${DATA}/beta-${BETA_HASH}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it('is true for an archive in _external', async () => {
    const h = archived();
    h.archive.plant(`${EXTERNAL_ROOT}/${DEC}`, [{ name: `tmp/todo_${T1}.txt`, data: 'outside' }]);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it('is true for an archive in _external of folder mode', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.archive.plant(`${DATA}/_external/${DEC}`, [{ name: `tmp/todo_${T1}.txt`, data: 'outside' }]);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it('is true while storage.archive is off, since archives are still read', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.archive.plant(`${ROOT}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it("counts an untrusted project root's archive", async () => {
    const h = harness({ archive: { mayWriteArchives: () => false } });
    h.archive.plant(`${ROOT}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true);
  });

  it("writes nothing while it looks at an untrusted root's archive", async () => {
    const h = harness({ archive: { mayWriteArchives: () => false } });
    h.archive.plant(`${ROOT}/${DEC}`, ONE_ENTRY);
    const before = h.fs.snapshot();
    h.fs.clearCalls();
    assert.equal(await h.core.holdsArchives(), true);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.writeCalls(), []);
  });

  it('is false once the only archive is gone', async () => {
    const h = archived();
    h.archive.plant(`${ROOT}/${DEC}`, ONE_ENTRY);
    assert.equal(await h.core.holdsArchives(), true, 'setup: the archive counts');
    h.fs.deleteOutside(`${ROOT}/${DEC}`);
    assert.equal(await h.core.holdsArchives(), false);
  });
});

describe('HistoryCore.holdsArchives: a pending storage move', () => {
  const FROM_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const TO_ROOT = `${NEXT}/alpha-${ALPHA_HASH}`;

  /**
   * A window after a reload whose stored journal says the move from /data to /data2 began with alpha's root and stopped
   * inside it: alpha's plain history is still at /data, and its only archive already sits at /data2. The settings name
   * /data2.
   */
  function startedMove(): ArchiveHarness {
    const state: WorkspaceState = new Map([
      [
        STATE_KEYS.pendingStorageMove,
        {
          previous: { mode: 'folder', folder: DATA },
          next: { mode: 'folder', folder: NEXT },
          done: [],
          started: [ALPHA.root],
          elsewhere: {},
          leftover: {},
        },
      ],
    ]);
    const h = harness({ settings: { storageMode: 'folder', storageFolder: NEXT }, moveJournal: journalPort(state), archive: true });
    h.fs.writeOutside(`${FROM_ROOT}/project.json`, JSON.stringify({ name: ALPHA.name, root: ALPHA.root }, null, 2) + '\n');
    h.fs.writeOutside(`${FROM_ROOT}/src/main_${T1}.ts`, 'plain, not moved yet');
    h.fs.writeOutside(`${TO_ROOT}/project.json`, JSON.stringify({ name: ALPHA.name, root: ALPHA.root }, null, 2) + '\n');
    h.archive.plant(`${TO_ROOT}/${DEC}`, ONE_ENTRY);
    return h;
  }

  it("is true for an archive that sits only at a started root's second place", async () => {
    const h = startedMove();
    assert.ok(h.core.pendingMove() !== undefined, 'setup: the move is pending');
    assert.equal(await h.core.holdsArchives(), true);
  });

  it("is false once the archive at a started root's second place is gone", async () => {
    const h = startedMove();
    assert.equal(await h.core.holdsArchives(), true, 'setup: the archive at the second place counts');
    h.fs.deleteOutside(`${TO_ROOT}/${DEC}`);
    assert.equal(await h.core.holdsArchives(), false);
  });
});
