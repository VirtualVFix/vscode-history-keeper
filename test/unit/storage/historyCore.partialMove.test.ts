// HistoryCore storage moves that stop inside one root (HK-14 residual): the second project's root moves entry by entry
// into a destination root that already exists, and an I/O error stops it after one entry moved. Its history then sits
// in two places, and both must stay discoverable in the same window and after a reload, until a retry merges the rest.
// A rename of a file in the split root meanwhile must move its versions in both places.
// Also a journal that can't be written: the move must stop before anything moves, so a reload never loses track.
import * as assert from 'node:assert/strict';
import { STATE_KEYS } from '../../../src/constants';
import type { MoveReport, StorageTarget } from '../../../src/contracts';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import type { ProjectInfo } from '../../../src/model';
import type { FakeFileSystem } from './fakeFileSystem';
import { ALPHA, ALPHA_HASH, BETA, BETA_HASH, DATA, harness, isStagedCopyOf, NOW_STAMP, pathsOf, plain, utf8, type Harness } from './helpers';

const T1 = '20261201090000';
const T2 = '20261202090000';
const NEXT = '/data2';

const ALPHA_FILE = '/w/alpha/src/main.ts';
const BETA_UTIL = '/w/beta/util.ts';
const BETA_ZETA = '/w/beta/zeta.ts';
const OUTSIDE_FILE = '/tmp/todo.txt';

/** A project's folder mode root under `folder`. */
function rootIn(folder: string, project: ProjectInfo): string {
  return `${folder}/${project === ALPHA ? `alpha-${ALPHA_HASH}` : `beta-${BETA_HASH}`}`;
}

/** What a window keeps across reloads: VS Code's workspace state, as plain keys and values. */
type WorkspaceState = Map<string, unknown>;

/** A journal port over `state` that keeps JSON copies, as workspace state does. `fails` decides which writes reject. */
function journalPort(state: WorkspaceState, fails: (value: unknown) => boolean = () => false): MoveJournalPort {
  return {
    read: (): unknown => state.get(STATE_KEYS.pendingStorageMove),
    write: (value: unknown): Promise<void> => {
      if (fails(value)) {
        return Promise.reject(new Error('EIO: injected workspace state write failure'));
      }
      if (value === undefined) {
        state.delete(STATE_KEYS.pendingStorageMove);
      } else {
        state.set(STATE_KEYS.pendingStorageMove, JSON.parse(JSON.stringify(value)) as unknown);
      }
      return Promise.resolve();
    },
  };
}

/** A window's core over `fs` with these settings and this journal port, as the extension builds it at activation. */
function openWindow(fs: FakeFileSystem | undefined, settings: Partial<StoreSettings>, moveJournal: MoveJournalPort): Harness {
  return harness({ ...(fs === undefined ? {} : { fs }), settings, moveJournal });
}

/** The same window after a reload: a new core over the same disk and state, with a journal port that works again. */
function reload(h: Harness, state: WorkspaceState): Harness {
  return openWindow(h.fs, h.settings, journalPort(state));
}

/** Whether a journal value, read loosely, lists `id` under `key`. */
function listsId(value: unknown, key: string, id: string): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const list: unknown = (value as Record<string, unknown>)[key];
  return Array.isArray(list) && list.includes(id);
}

/**
 * Folder mode history under /data: two versions of alpha, three of beta (two of one file, one of another), one outside
 * file. Under /data2 both projects' roots exist already, with their `project.json`, so each root moves entry by entry.
 */
function seedFolderMode(h: Harness): void {
  h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
  h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/src/main_${T1}.ts`, 'alpha main 1');
  h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/src/main_${T2}.ts`, 'alpha main 2');
  h.fs.writeOutside(`${rootIn(DATA, BETA)}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
  h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T1}.ts`, 'beta util 1');
  h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T2}.ts`, 'beta util 2');
  h.fs.writeOutside(`${rootIn(DATA, BETA)}/zeta_${T1}.ts`, 'beta zeta');
  h.fs.writeOutside(`${DATA}/_external/tmp/todo_${T1}.txt`, 'outside');
  seedDestinationRoots(h);
}

/** The destination roots under /data2, each holding only its `project.json`. */
function seedDestinationRoots(h: Harness): void {
  h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
  h.fs.writeOutside(`${rootIn(NEXT, BETA)}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
}

/**
 * Makes the move of beta's second entry, `util_<T2>.ts`, fail with an ordinary I/O error: its rename, and the copy the
 * move falls back to. `fromRoot` is where beta's root sits before the move.
 */
function failBetaSecondEntry(h: Harness, fromRoot: string): void {
  h.fs.failNext('rename', (call) => call.path === `${fromRoot}/util_${T2}.ts`);
  h.fs.failNext('writeFile', isStagedCopyOf(`${rootIn(NEXT, BETA)}/util_${T2}.ts`));
}

/** Checks that beta's first entry reached /data2 and its second stayed at `fromRoot`, so the setup did what it says. */
function assertBetaSplit(h: Harness, fromRoot: string): void {
  assert.equal(h.fs.text(`${rootIn(NEXT, BETA)}/util_${T1}.ts`), 'beta util 1', "setup: beta's first entry should have moved");
  assert.equal(h.fs.text(`${fromRoot}/util_${T2}.ts`), 'beta util 2', "setup: beta's second entry should have stayed");
}

/**
 * A window in folder mode under /data that switches to /data2 with Move. Alpha moves whole, beta stops after its first
 * entry moved. The rejection of the move is swallowed.
 */
async function splitMove(state: WorkspaceState): Promise<Harness> {
  const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, journalPort(state));
  seedFolderMode(h);
  failBetaSecondEntry(h, rootIn(DATA, BETA));
  h.settings = { ...h.settings, storageFolder: NEXT };
  await h.core.applyStorageSettings(true).catch(() => undefined);
  assertBetaSplit(h, rootIn(DATA, BETA));
  return h;
}

/** The texts of the versions of a source file, newest first. */
async function texts(h: Harness, sourcePath: string): Promise<string[]> {
  const versions = await h.core.listVersions(sourcePath);
  return Promise.all(versions.map(async (v) => new TextDecoder().decode(await h.core.readVersion(v))));
}

/** Each listed file of `project` as `<source path>:<number of versions>`, in the order `listFiles` gives. */
async function filesOf(h: Harness, project: ProjectInfo): Promise<string[]> {
  return (await h.core.listFiles(project)).map((file) => `${file.sourcePath}:${file.versions.length}`);
}

/** Every version of the folder mode seed, read through the core. */
async function assertSeedListed(h: Harness): Promise<void> {
  assert.deepEqual(await texts(h, ALPHA_FILE), ['alpha main 2', 'alpha main 1']);
  assert.deepEqual(await texts(h, BETA_UTIL), ['beta util 2', 'beta util 1']);
  assert.deepEqual(await texts(h, BETA_ZETA), ['beta zeta']);
  assert.deepEqual(await texts(h, OUTSIDE_FILE), ['outside']);
}

/** Version files (not project.json) under a folder. */
function versionFilesIn(h: Harness, folder: string): string[] {
  return h.fs.filePaths(folder).filter((p) => !p.endsWith('/project.json'));
}

describe('HistoryCore: a move that stops inside the second project root (HK-14)', () => {
  it('HK-14 lists every version of a file whose versions sit in both places, newest first, in the same window', async () => {
    const h = await splitMove(new Map());
    assert.deepEqual(await texts(h, BETA_UTIL), ['beta util 2', 'beta util 1']);
  });

  it('HK-14 lists every file of the split project with all its versions in the same window', async () => {
    const h = await splitMove(new Map());
    assert.deepEqual(await filesOf(h, BETA), [`${BETA_UTIL}:2`, `${BETA_ZETA}:1`]);
  });

  it('HK-14 still lists every version of both projects and outside files in the same window', async () => {
    const h = await splitMove(new Map());
    await assertSeedListed(h);
  });

  it('HK-14 maps a version that already moved to the destination back to its source file', async () => {
    const h = await splitMove(new Map());
    const moved = await h.core.versionAt(`${rootIn(NEXT, BETA)}/util_${T1}.ts`);
    assert.equal(moved?.sourcePath, BETA_UTIL);
  });

  it('HK-14 maps a version that stayed at the old place back to its source file', async () => {
    const h = await splitMove(new Map());
    const stayed = await h.core.versionAt(`${rootIn(DATA, BETA)}/util_${T2}.ts`);
    assert.equal(stayed?.sourcePath, BETA_UTIL);
  });

  it("HK-14 names both places of the split project's root among the storage roots", async () => {
    const h = await splitMove(new Map());
    const roots = h.core.storageRoots();
    assert.ok(roots.includes(rootIn(DATA, BETA)), JSON.stringify(roots));
    assert.ok(roots.includes(rootIn(NEXT, BETA)), JSON.stringify(roots));
  });

  it('HK-14 saves a new version of the split project at its old place until its move is done (guard)', async () => {
    const h = await splitMove(new Map());
    const saved = await h.core.saveVersion(BETA_UTIL, { kind: 'save', content: utf8('beta util 3') });
    assert.ok(saved.saved);
    assert.equal(h.fs.text(`${rootIn(DATA, BETA)}/util_${NOW_STAMP}.ts`), 'beta util 3');
    assert.equal(h.fs.isFile(`${rootIn(NEXT, BETA)}/util_${NOW_STAMP}.ts`), false);
  });
});

describe('HistoryCore: a move that stopped inside the second project root, after a reload (HK-14)', () => {
  it('HK-14 lists every version of a file whose versions sit in both places after a reload', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await splitMove(state), state);
    assert.deepEqual(await texts(reloaded, BETA_UTIL), ['beta util 2', 'beta util 1']);
  });

  it('HK-14 lists every file of the split project with all its versions after a reload', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await splitMove(state), state);
    assert.deepEqual(await filesOf(reloaded, BETA), [`${BETA_UTIL}:2`, `${BETA_ZETA}:1`]);
  });

  it('HK-14 maps a version that already moved to the destination back to its source file after a reload', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await splitMove(state), state);
    const moved = await reloaded.core.versionAt(`${rootIn(NEXT, BETA)}/util_${T1}.ts`);
    assert.equal(moved?.sourcePath, BETA_UTIL);
  });

  it('HK-14 still lists every version of both projects and outside files after a reload', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await splitMove(state), state);
    await assertSeedListed(reloaded);
  });
});

describe('HistoryCore: a move from project mode that stops inside the second project root (HK-14)', () => {
  /**
   * Project mode (outside files under /data), then folder mode under /data2, where both roots exist already. Beta's
   * `.history` stops after its first entry moved.
   */
  async function splitFromProjectMode(state: WorkspaceState): Promise<Harness> {
    const h = openWindow(undefined, { storageMode: 'project', storageFolder: DATA }, journalPort(state));
    h.fs.writeOutside(`${ALPHA.root}/.history/src/main_${T1}.ts`, 'alpha main 1');
    h.fs.writeOutside(`${BETA.root}/.history/util_${T1}.ts`, 'beta util 1');
    h.fs.writeOutside(`${BETA.root}/.history/util_${T2}.ts`, 'beta util 2');
    h.fs.writeOutside(`${BETA.root}/.history/zeta_${T1}.ts`, 'beta zeta');
    seedDestinationRoots(h);
    failBetaSecondEntry(h, `${BETA.root}/.history`);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: NEXT };
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assertBetaSplit(h, `${BETA.root}/.history`);
    return h;
  }

  it("HK-14 lists every version of a file split between the project's .history and the storage folder", async () => {
    const h = await splitFromProjectMode(new Map());
    assert.deepEqual(await texts(h, BETA_UTIL), ['beta util 2', 'beta util 1']);
  });

  it("HK-14 lists every version of a file split between the project's .history and the storage folder after a reload", async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await splitFromProjectMode(state), state);
    assert.deepEqual(await texts(reloaded, BETA_UTIL), ['beta util 2', 'beta util 1']);
  });
});

describe('HistoryCore: the retry of a move that stopped inside a root (HK-14)', () => {
  const OLD_UTIL_2 = `${rootIn(DATA, BETA)}/util_${T2}.ts`;
  const NEW_UTIL_2 = `${rootIn(NEXT, BETA)}/util_${T2}.ts`;

  /** The split move, a reload, then a Move again with the same settings. `between` changes the disk before the retry. */
  async function retryAfterReload(between: (h: Harness) => void = () => undefined): Promise<{ h: Harness; report: MoveReport }> {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await splitMove(state), state);
    between(reloaded);
    const report = await reloaded.core.applyStorageSettings(true);
    return { h: reloaded, report };
  }

  it('HK-14 a retry after a reload puts every version of both projects at the destination', async () => {
    const { h } = await retryAfterReload();
    assert.deepEqual(versionFilesIn(h, rootIn(NEXT, ALPHA)), [`${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`, `${rootIn(NEXT, ALPHA)}/src/main_${T2}.ts`]);
    assert.deepEqual(versionFilesIn(h, rootIn(NEXT, BETA)), [`${rootIn(NEXT, BETA)}/util_${T1}.ts`, NEW_UTIL_2, `${rootIn(NEXT, BETA)}/zeta_${T1}.ts`]);
    assert.equal(h.fs.text(NEW_UTIL_2), 'beta util 2');
    assert.deepEqual(versionFilesIn(h, DATA), []);
  });

  it('HK-14 a retry after a reload ends the pending move and lists every version from the destination', async () => {
    const { h } = await retryAfterReload();
    assert.equal(h.core.pendingMove(), undefined);
    assert.equal(h.core.storageSettingsChanged(), false);
    await assertSeedListed(h);
  });

  it('HK-14 a retry keeps a newer snapshot already at the destination under the same name and leaves the source there', async () => {
    const { h } = await retryAfterReload((r) => r.fs.writeOutside(NEW_UTIL_2, 'newer at the destination'));
    assert.equal(h.fs.text(NEW_UTIL_2), 'newer at the destination');
    assert.equal(h.fs.text(OLD_UTIL_2), 'beta util 2');
  });

  it('HK-14 a retry names the source version it left because of a clash', async () => {
    const { report } = await retryAfterReload((r) => r.fs.writeOutside(NEW_UTIL_2, 'newer at the destination'));
    assert.deepEqual(report.left, [OLD_UTIL_2]);
  });

  it('HK-14 a retry drops a source version the destination already holds with the same bytes', async () => {
    const { h, report } = await retryAfterReload((r) => r.fs.writeOutside(NEW_UTIL_2, 'beta util 2'));
    assert.equal(h.fs.isFile(OLD_UTIL_2), false);
    assert.equal(h.fs.text(NEW_UTIL_2), 'beta util 2');
    assert.deepEqual(report.left, []);
  });
});

describe('HistoryCore: a move whose journal cannot be written (HK-14)', () => {
  /** A window in folder mode under /data whose journal port rejects every write, switched to /data2. */
  function brokenJournalWindow(): Harness {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, journalPort(new Map(), () => true));
    seedFolderMode(h);
    h.settings = { ...h.settings, storageFolder: NEXT };
    return h;
  }

  it('HK-14 moves nothing when the journal cannot be written before the move', async () => {
    const h = brokenJournalWindow();
    const before = h.fs.snapshot();
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('HK-14 reports a move whose journal cannot be written as failed', async () => {
    const h = brokenJournalWindow();
    const rejected = await h.core.applyStorageSettings(true).then(
      () => false,
      () => true,
    );
    assert.ok(rejected || h.log.errors.length > 0, `resolved with no error logged; warnings: ${JSON.stringify(h.log.warnings)}`);
  });

  it('HK-14 still lists every version in the same window after the journal could not be written (guard)', async () => {
    const h = brokenJournalWindow();
    await h.core.applyStorageSettings(true).catch(() => undefined);
    await assertSeedListed(h);
  });

  it("HK-14 leaves the second project's root untouched when recording that its move started fails", async () => {
    const state: WorkspaceState = new Map();
    let broken = false;
    // Breaks for good at the write that says beta's move began: workspace state that stops accepting writes.
    const port = journalPort(state, (value) => (broken ||= listsId(value, 'started', BETA.root)));
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, port);
    seedFolderMode(h);
    h.settings = { ...h.settings, storageFolder: NEXT };
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.deepEqual(versionFilesIn(h, rootIn(DATA, BETA)), [
      `${rootIn(DATA, BETA)}/util_${T1}.ts`,
      `${rootIn(DATA, BETA)}/util_${T2}.ts`,
      `${rootIn(DATA, BETA)}/zeta_${T1}.ts`,
    ]);
    assert.deepEqual(versionFilesIn(h, rootIn(NEXT, BETA)), []);
  });
});

describe('HistoryCore: a journal write that fails after the first root finished (HK-14)', () => {
  /**
   * A window in folder mode under /data, switched to /data2 with Move. Workspace state stops accepting writes at the
   * first journal that lists alpha as done, and stays broken.
   */
  async function brokenAfterAlpha(state: WorkspaceState): Promise<Harness> {
    let broken = false;
    const port = journalPort(state, (value) => (broken ||= listsId(value, 'done', ALPHA.root)));
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, port);
    seedFolderMode(h);
    h.settings = { ...h.settings, storageFolder: NEXT };
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.equal(h.fs.text(`${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`), 'alpha main 1', "setup: alpha's root should have moved");
    return h;
  }

  it('HK-14 does not move the second project once the journal could not record the first as done', async () => {
    const h = await brokenAfterAlpha(new Map());
    assert.deepEqual(versionFilesIn(h, rootIn(DATA, BETA)), [
      `${rootIn(DATA, BETA)}/util_${T1}.ts`,
      `${rootIn(DATA, BETA)}/util_${T2}.ts`,
      `${rootIn(DATA, BETA)}/zeta_${T1}.ts`,
    ]);
    assert.deepEqual(versionFilesIn(h, rootIn(NEXT, BETA)), []);
  });

  it('HK-14 does not move outside files once the journal could not record the first root as done', async () => {
    const h = await brokenAfterAlpha(new Map());
    assert.equal(h.fs.text(`${DATA}/_external/tmp/todo_${T1}.txt`), 'outside');
    assert.equal(h.fs.isFile(`${NEXT}/_external/tmp/todo_${T1}.txt`), false);
  });

  it('HK-14 lists every version of both projects and outside files after a reload, when the journal could not record the first root as done', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await brokenAfterAlpha(state), state);
    await assertSeedListed(reloaded);
  });
});

describe('HistoryCore: a move to a third folder while a root is split (HK-14)', () => {
  const T3 = '20261203090000';
  const THIRD = '/data3';
  const NEXT_TARGET: StorageTarget = { mode: 'folder', folder: NEXT };
  const THIRD_TARGET: StorageTarget = { mode: 'folder', folder: THIRD };
  /** Beta's util versions where the second move leaves them: T3 stayed at /data, T2 reached /data3, T1 is at /data2. */
  const UTIL_AT_DATA = `${rootIn(DATA, BETA)}/util_${T3}.ts`;
  const UTIL_AT_THIRD = `${rootIn(THIRD, BETA)}/util_${T2}.ts`;
  const UTIL_AT_NEXT = `${rootIn(NEXT, BETA)}/util_${T1}.ts`;

  /**
   * The split move to /data2 (beta's util T1 at /data2, the rest of beta at /data), then a newer util version at /data,
   * then a Move to /data3, where beta's root holds only its `project.json`. Beta's /data entries move in name order:
   * util T2 reaches /data3, util T3 fails (rename and copy), so zeta and util T3 stay at /data. Alpha moves whole.
   */
  async function thirdFolderSplit(state: WorkspaceState): Promise<Harness> {
    const h = await splitMove(state);
    h.fs.writeOutside(UTIL_AT_DATA, 'beta util 3');
    h.fs.writeOutside(`${rootIn(THIRD, BETA)}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
    h.fs.failNext('rename', (call) => call.path === UTIL_AT_DATA);
    h.fs.failNext('writeFile', isStagedCopyOf(`${rootIn(THIRD, BETA)}/util_${T3}.ts`));
    h.settings = { ...h.settings, storageFolder: THIRD };
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.equal(h.fs.text(UTIL_AT_THIRD), 'beta util 2', "setup: beta's util T2 should have reached /data3");
    assert.equal(h.fs.text(UTIL_AT_DATA), 'beta util 3', "setup: beta's util T3 should have stayed at /data");
    assert.equal(h.fs.text(UTIL_AT_NEXT), 'beta util 1', "setup: beta's util T1 should still be at /data2");
    return h;
  }

  /** The split at three places, read in the window it happened in or in a new one after a reload. */
  const windows: readonly { when: string; open: () => Promise<Harness> }[] = [
    { when: 'in the same window', open: () => thirdFolderSplit(new Map()) },
    {
      when: 'after a reload',
      open: async () => {
        const state: WorkspaceState = new Map();
        return reload(await thirdFolderSplit(state), state);
      },
    },
  ];

  for (const { when, open } of windows) {
    it(`HK-14 lists each version of a file split over three places exactly once, newest first, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(pathsOf(await h.core.listVersions(BETA_UTIL)), [UTIL_AT_DATA, UTIL_AT_THIRD, UTIL_AT_NEXT]);
    });

    it(`HK-14 reads the bytes of each version of a file split over three places, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(await texts(h, BETA_UTIL), ['beta util 3', 'beta util 2', 'beta util 1']);
    });

    it(`HK-14 names the split project's roots under /data, /data2 and /data3 among the storage roots, ${when}`, async () => {
      const h = await open();
      const roots = h.core.storageRoots();
      for (const folder of [DATA, NEXT, THIRD]) {
        assert.ok(roots.includes(rootIn(folder, BETA)), `${rootIn(folder, BETA)} missing from ${JSON.stringify(roots)}`);
      }
    });

    it(`HK-14 maps a version that stayed at /data back to its source file, ${when}`, async () => {
      const h = await open();
      assert.equal((await h.core.versionAt(UTIL_AT_DATA))?.sourcePath, BETA_UTIL);
    });

    it(`HK-14 maps a version left at /data2 by the first move back to its source file, ${when}`, async () => {
      const h = await open();
      assert.equal((await h.core.versionAt(UTIL_AT_NEXT))?.sourcePath, BETA_UTIL);
    });

    it(`HK-14 maps a version that reached /data3 back to its source file, ${when}`, async () => {
      const h = await open();
      assert.equal((await h.core.versionAt(UTIL_AT_THIRD))?.sourcePath, BETA_UTIL);
    });

    it(`HK-14 lists every file of the project split over three places with all its versions, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(await filesOf(h, BETA), [`${BETA_UTIL}:3`, `${BETA_ZETA}:1`]);
    });
  }

  it('HK-14 records the stopped move to /data3 with beta started and its /data2 place left over', async () => {
    const state: WorkspaceState = new Map();
    await thirdFolderSplit(state);
    const stored = state.get(STATE_KEYS.pendingStorageMove) as Record<string, unknown> | undefined;
    assert.ok(stored !== undefined, 'no journal stored');
    assert.deepEqual(stored['next'], THIRD_TARGET);
    assert.deepEqual(stored['started'], [BETA.root]);
    assert.deepEqual((stored['leftover'] as Record<string, unknown> | undefined)?.[BETA.root], [NEXT_TARGET]);
  });

  /** A retry of the Move to /data3, in the window the split happened in or after a reload. `between` changes the disk first. */
  async function retry(reloadFirst: boolean, between: (h: Harness) => void = () => undefined): Promise<{ h: Harness; report: MoveReport }> {
    const state: WorkspaceState = new Map();
    const split = await thirdFolderSplit(state);
    const h = reloadFirst ? reload(split, state) : split;
    between(h);
    const report = await h.core.applyStorageSettings(true);
    return { h, report };
  }

  for (const [when, reloadFirst] of [
    ['in the same window', false],
    ['after a reload', true],
  ] as const) {
    it(`HK-14 a retry to /data3 ${when} puts every version of the split project under /data3`, async () => {
      const { h } = await retry(reloadFirst);
      const third = rootIn(THIRD, BETA);
      assert.deepEqual(versionFilesIn(h, third), [`${third}/util_${T1}.ts`, `${third}/util_${T2}.ts`, `${third}/util_${T3}.ts`, `${third}/zeta_${T1}.ts`]);
      assert.equal(h.fs.text(`${third}/util_${T1}.ts`), 'beta util 1');
      assert.equal(h.fs.text(`${third}/util_${T3}.ts`), 'beta util 3');
    });

    it(`HK-14 a retry to /data3 ${when} leaves no version of the split project under /data or /data2`, async () => {
      const { h } = await retry(reloadFirst);
      assert.deepEqual(versionFilesIn(h, rootIn(DATA, BETA)), []);
      assert.deepEqual(versionFilesIn(h, rootIn(NEXT, BETA)), []);
    });

    it(`HK-14 a retry to /data3 ${when} ends the pending move`, async () => {
      const { h } = await retry(reloadFirst);
      assert.equal(h.core.pendingMove(), undefined);
      assert.equal(h.core.storageSettingsChanged(), false);
    });
  }

  it('HK-14 a retry to /data3 keeps a different version already there under the name of a /data2 entry, and the /data2 source', async () => {
    const third = `${rootIn(THIRD, BETA)}/util_${T1}.ts`;
    const { h } = await retry(true, (r) => r.fs.writeOutside(third, 'different at /data3'));
    assert.equal(h.fs.text(third), 'different at /data3');
    assert.equal(h.fs.text(UTIL_AT_NEXT), 'beta util 1');
  });

  it('HK-14 a retry to /data3 names the /data2 entry it left because of a clash', async () => {
    const { report } = await retry(true, (r) => r.fs.writeOutside(`${rootIn(THIRD, BETA)}/util_${T1}.ts`, 'different at /data3'));
    assert.deepEqual(report.left, [UTIL_AT_NEXT]);
  });
});

describe('HistoryCore: a rename while a root is split (HK-14)', () => {
  const BETA_UTIL2 = '/w/beta/util2.ts';

  /** Version files of beta's util under its old name, at either place of beta's split root. */
  function utilVersionFiles(h: Harness): string[] {
    return [rootIn(DATA, BETA), rootIn(NEXT, BETA)].flatMap((root) => versionFilesIn(h, root).filter((p) => /\/util_\d{14}\.ts$/.test(p)));
  }

  /** The split move (util T1 at /data2, util T2 at /data), read in the window it happened in or after a reload. */
  const windows: readonly { when: string; open: () => Promise<Harness> }[] = [
    { when: 'in the same window', open: () => splitMove(new Map()) },
    {
      when: 'after a reload',
      open: async () => {
        const state: WorkspaceState = new Map();
        return reload(await splitMove(state), state);
      },
    },
  ];

  for (const { when, open } of windows) {
    it(`HK-14 a rename while a root is split moves its versions in every place, ${when}`, async () => {
      const h = await open();
      await h.core.moveHistory(BETA_UTIL, BETA_UTIL2);
      assert.deepEqual(utilVersionFiles(h), [], 'a version file under the old name was left behind');
      assert.deepEqual(pathsOf(await h.core.listVersions(BETA_UTIL)), [], 'the old name still lists versions');
      assert.deepEqual(await texts(h, BETA_UTIL2), ['beta util 2', 'beta util 1']);
    });
  }
});

describe('HistoryCore: a rename while a move from folder mode to project mode is stopped part way (HK-14)', () => {
  const BETA_UTIL2 = '/w/beta/util2.ts';
  const BETA_HISTORY = `${BETA.root}/.history`;

  /**
   * Folder mode under /data, then a Move to project mode. Beta's `.history` exists already (empty), so its root moves
   * entry by entry, and stops after util T1 moved: util T2 and zeta stay under /data. Alpha moves whole.
   */
  async function splitToProjectMode(state: WorkspaceState): Promise<Harness> {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, journalPort(state));
    h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/src/main_${T1}.ts`, 'alpha main 1');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T1}.ts`, 'beta util 1');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T2}.ts`, 'beta util 2');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/zeta_${T1}.ts`, 'beta zeta');
    h.fs.mkdirOutside(BETA_HISTORY);
    h.fs.failNext('rename', (call) => call.path === `${rootIn(DATA, BETA)}/util_${T2}.ts`);
    h.fs.failNext('writeFile', isStagedCopyOf(`${BETA_HISTORY}/util_${T2}.ts`));
    h.settings = { ...h.settings, storageMode: 'project' };
    await h.core.applyStorageSettings(true).catch(() => undefined);
    assert.equal(h.fs.text(`${BETA_HISTORY}/util_${T1}.ts`), 'beta util 1', "setup: beta's first entry should have moved");
    assert.equal(h.fs.text(`${rootIn(DATA, BETA)}/util_${T2}.ts`), 'beta util 2', "setup: beta's second entry should have stayed");
    assert.equal(h.fs.isFile(`${BETA_HISTORY}/project.json`), false, 'setup: the move should not have put a project.json in .history');
    return h;
  }

  /** The split, read in the window it happened in or after a reload. */
  const windows: readonly { when: string; open: () => Promise<Harness> }[] = [
    { when: 'in the same window', open: () => splitToProjectMode(new Map()) },
    {
      when: 'after a reload',
      open: async () => {
        const state: WorkspaceState = new Map();
        return reload(await splitToProjectMode(state), state);
      },
    },
  ];

  for (const { when, open } of windows) {
    it(`HK-14 a rename while a root is split between the storage folder and .history writes no project.json into .history, ${when}`, async () => {
      const h = await open();
      await h.core.moveHistory(BETA_UTIL, BETA_UTIL2);
      assert.equal(h.fs.isFile(`${BETA_HISTORY}/project.json`), false, `files in .history: ${JSON.stringify(h.fs.filePaths(BETA_HISTORY))}`);
    });

    it(`HK-14 a rename while a root is split between the storage folder and .history lists every version under the new name, ${when}`, async () => {
      const h = await open();
      await h.core.moveHistory(BETA_UTIL, BETA_UTIL2);
      assert.deepEqual(await texts(h, BETA_UTIL2), ['beta util 2', 'beta util 1']);
      assert.deepEqual(pathsOf(await h.core.listVersions(BETA_UTIL)), [], 'the old name still lists versions');
    });
  }
});

describe('HistoryCore: a stored journal from before started and leftover existed (HK-14 guard)', () => {
  /**
   * A window after a reload whose stored journal has only `previous`, `next` and `done`: alpha's root moved to /data2,
   * beta's root and `_external` are still at /data. The settings already name /data2.
   */
  function legacyJournalWindow(): Harness {
    const state: WorkspaceState = new Map([
      [STATE_KEYS.pendingStorageMove, { previous: { mode: 'folder', folder: DATA }, next: { mode: 'folder', folder: NEXT }, done: [ALPHA.root] }],
    ]);
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: NEXT }, journalPort(state));
    h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`, 'alpha main 1');
    h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/src/main_${T2}.ts`, 'alpha main 2');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T1}.ts`, 'beta util 1');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T2}.ts`, 'beta util 2');
    h.fs.writeOutside(`${rootIn(DATA, BETA)}/zeta_${T1}.ts`, 'beta zeta');
    h.fs.writeOutside(`${DATA}/_external/tmp/todo_${T1}.txt`, 'outside');
    return h;
  }

  it('HK-14 reads a stored journal without started or leftover as the pending move it describes', () => {
    const h = legacyJournalWindow();
    assert.deepEqual(plain(h.core.pendingMove()), {
      previous: { mode: 'folder', folder: DATA },
      next: { mode: 'folder', folder: NEXT },
      moved: [rootIn(NEXT, ALPHA)],
      pending: [rootIn(DATA, BETA), `${DATA}/_external`],
      externalAt: `${DATA}/_external`,
    });
  });

  it('HK-14 lists every version where a stored journal without started or leftover places each root', async () => {
    const h = legacyJournalWindow();
    await assertSeedListed(h);
  });

  it('HK-14 does not read a root at the destination when a stored journal has no started list', () => {
    const h = legacyJournalWindow();
    const roots = h.core.storageRoots();
    assert.ok(roots.includes(rootIn(DATA, BETA)), JSON.stringify(roots));
    assert.ok(!roots.includes(rootIn(NEXT, BETA)), JSON.stringify(roots));
  });
});
