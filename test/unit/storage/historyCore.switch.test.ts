// HistoryCore storage switches that stop halfway (HK-14): an I/O error on the second of two projects, a reload of the
// window, the retry, `_external` shared with other windows, and a second settings change before the retry. Also moves
// into a destination root that is a link (M1), destinations that are links to files outside the root (M1), versions
// that arrive at a destination after it was listed (L3), projects closed while a move is pending (L7), also with their
// folder gone, and where `pendingMove` says each root sits after a second Move stopped too.
import * as assert from 'node:assert/strict';
import { STATE_KEYS } from '../../../src/constants';
import type { MoveReport, PendingMove } from '../../../src/contracts';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import type { ProjectInfo } from '../../../src/model';
import type { FakeFileSystem } from './fakeFileSystem';
import { ALPHA, ALPHA_HASH, BETA, BETA_HASH, DATA, harness, isStagedCopyOf, sidecarText, utf8, type Harness } from './helpers';

const T1 = '20261201090000';
const NEXT = '/data2';
const THIRD = '/data3';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

const ALPHA_FILE = '/w/alpha/src/main.ts';
const BETA_FILE = '/w/beta/util.ts';
const OUTSIDE_FILE = '/tmp/todo.txt';

/** A project's folder mode root under `folder`. */
function rootIn(folder: string, project: ProjectInfo): string {
  return `${folder}/${project === ALPHA ? `alpha-${ALPHA_HASH}` : `beta-${BETA_HASH}`}`;
}

/** What a window keeps across reloads: VS Code's workspace state, as plain keys and values. */
type WorkspaceState = Map<string, unknown>;

/**
 * A window's core over `fs` with these settings and workspace state, as the extension builds it at activation. Every
 * core in this file, the first one and the reloaded ones, is built here.
 */
function openWindow(fs: FakeFileSystem | undefined, settings: Partial<StoreSettings>, state: WorkspaceState): Harness {
  // Workspace state keeps JSON: what the core writes is copied, so a reloaded core can't share objects with the old one.
  const moveJournal = {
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
  return harness({ ...(fs === undefined ? {} : { fs }), settings, moveJournal });
}

/** The same window after a reload: a new core over the same disk, the settings as they are now, the same state. */
function reload(h: Harness, state: WorkspaceState): Harness {
  return openWindow(h.fs, h.settings, state);
}

/** Folder mode history of alpha and beta and one outside file under /data. */
function seed(h: Harness): void {
  h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
  h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/src/main_${T1}.ts`, 'alpha main');
  h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
  h.fs.writeOutside(`${rootIn(DATA, BETA)}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
  h.fs.writeOutside(`${rootIn(DATA, BETA)}/util_${T1}.ts`, 'beta util');
  h.fs.writeOutside(`${DATA}/_external/tmp/todo_${T1}.txt`, 'outside');
}

/** Makes every way of moving beta's root to `to` fail with an ordinary I/O error, once. */
function failBetaMove(h: Harness, to: string): void {
  const from = rootIn(DATA, BETA);
  const target = rootIn(to, BETA);
  // The folder rename, then the rename of its version and the copy the move falls back to.
  h.fs.failNext('rename', (call) => call.path === from);
  h.fs.failNext('rename', (call) => call.path === `${from}/util_${T1}.ts`);
  h.fs.failNext('writeFile', isStagedCopyOf(`${target}/util_${T1}.ts`));
}

/** Starts a window in folder mode under /data, then switches to /data2 with Move, which fails on beta. */
async function interruptedMove(state: WorkspaceState): Promise<Harness> {
  const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, state);
  seed(h);
  failBetaMove(h, NEXT);
  h.settings = { ...h.settings, storageFolder: NEXT };
  await h.core.applyStorageSettings(true).catch(() => undefined);
  return h;
}

/** The texts of the versions of a source file, newest first. */
async function texts(h: Harness, sourcePath: string): Promise<string[]> {
  const versions = await h.core.listVersions(sourcePath);
  return Promise.all(versions.map(async (v) => new TextDecoder().decode(await h.core.readVersion(v))));
}

/** Version files (not project.json) left under a folder. */
function versionFilesIn(h: Harness, folder: string): string[] {
  return h.fs.filePaths(folder).filter((p) => !p.endsWith('/project.json'));
}

describe('HistoryCore.applyStorageSettings: a move that fails on the second project (HK-14)', () => {
  it("HK-14 lists both projects' history in the same window right after the failed move", async () => {
    const h = await interruptedMove(new Map());
    assert.deepEqual(
      (await h.core.listFiles(ALPHA)).map((f) => f.sourcePath),
      [ALPHA_FILE],
    );
    assert.deepEqual(
      (await h.core.listFiles(BETA)).map((f) => f.sourcePath),
      [BETA_FILE],
    );
  });

  it("HK-14 lists both projects' history after a reload with the new settings", async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await interruptedMove(state), state);
    assert.deepEqual(
      (await reloaded.core.listFiles(ALPHA)).map((f) => f.sourcePath),
      [ALPHA_FILE],
    );
    assert.deepEqual(
      (await reloaded.core.listFiles(BETA)).map((f) => f.sourcePath),
      [BETA_FILE],
    );
    assert.deepEqual(await texts(reloaded, ALPHA_FILE), ['alpha main']);
    assert.deepEqual(await texts(reloaded, BETA_FILE), ['beta util']);
  });

  it('HK-14 reports the unfinished move as a storage settings change after a reload', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await interruptedMove(state), state);
    assert.equal(reloaded.core.storageSettingsChanged(), true);
  });

  it('HK-14 a retry after a reload finishes the move without overwriting a snapshot saved meanwhile', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await interruptedMove(state), state);
    reloaded.now += 60_000;
    const saved = await reloaded.core.saveVersion(BETA_FILE, { kind: 'save', content: utf8('beta, saved after the reload') });
    assert.ok(saved.saved);
    await reloaded.core.applyStorageSettings(true);
    assert.deepEqual(await texts(reloaded, BETA_FILE), ['beta, saved after the reload', 'beta util']);
    assert.deepEqual(await texts(reloaded, ALPHA_FILE), ['alpha main']);
    assert.equal(reloaded.fs.text(`${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.deepEqual(versionFilesIn(reloaded, rootIn(DATA, BETA)), []);
    assert.deepEqual(versionFilesIn(reloaded, rootIn(DATA, ALPHA)), []);
    assert.equal(reloaded.core.storageSettingsChanged(), false);
  });
});

describe('HistoryCore.applyStorageSettings: _external shared with other windows (HK-14)', () => {
  it('HK-14 counts _external that another window already moved as done and loses nothing', async () => {
    const state: WorkspaceState = new Map();
    const h = await interruptedMove(state);
    // Another window with the same settings moved `_external` before this one retried.
    h.fs.deleteOutside(`${DATA}/_external`);
    h.fs.writeOutside(`${NEXT}/_external/tmp/todo_${T1}.txt`, 'outside');
    const reloaded = reload(h, state);
    await reloaded.core.applyStorageSettings(true);
    assert.deepEqual(await texts(reloaded, OUTSIDE_FILE), ['outside']);
    assert.equal(reloaded.core.storageSettingsChanged(), false);
  });

  it('HK-14 merges _external when both folders hold versions, keeping both sides of a clash', async () => {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, new Map());
    h.fs.writeOutside(`${DATA}/_external/tmp/todo_${T1}.txt`, 'this window');
    h.fs.writeOutside(`${DATA}/_external/tmp/plan_${T1}.txt`, 'only here');
    h.fs.writeOutside(`${NEXT}/_external/tmp/todo_${T1}.txt`, 'another window');
    h.fs.writeOutside(`${NEXT}/_external/tmp/todo_${T1}.txt.meta.json`, CHECKPOINT);
    h.settings = { ...h.settings, storageFolder: NEXT };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${NEXT}/_external/tmp/todo_${T1}.txt`), 'another window');
    assert.equal(h.fs.text(`${NEXT}/_external/tmp/todo_${T1}.txt.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${NEXT}/_external/tmp/plan_${T1}.txt`), 'only here');
    assert.equal(h.fs.text(`${DATA}/_external/tmp/todo_${T1}.txt`), 'this window');
  });
});

describe('HistoryCore.applyStorageSettings: a third folder after an interrupted move (HK-14)', () => {
  /** Every history of the seed, read from the third folder. */
  async function assertAllInThird(h: Harness): Promise<void> {
    assert.deepEqual(await texts(h, ALPHA_FILE), ['alpha main']);
    assert.deepEqual(await texts(h, BETA_FILE), ['beta util']);
    assert.deepEqual(await texts(h, OUTSIDE_FILE), ['outside']);
    assert.equal(h.fs.text(`${rootIn(THIRD, ALPHA)}/src/main_${T1}.ts`), 'alpha main');
    assert.equal(h.fs.text(`${rootIn(THIRD, ALPHA)}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${rootIn(THIRD, BETA)}/util_${T1}.ts`), 'beta util');
    assert.deepEqual(versionFilesIn(h, DATA), []);
    assert.deepEqual(versionFilesIn(h, NEXT), []);
  }

  it('HK-14 a Move to a third folder in the same window takes done roots from the next folder and pending ones from the previous', async () => {
    const h = await interruptedMove(new Map());
    h.settings = { ...h.settings, storageFolder: THIRD };
    assert.equal(h.core.storageSettingsChanged(), true);
    await h.core.applyStorageSettings(true);
    await assertAllInThird(h);
  });

  it('HK-14 a Move to a third folder after a reload takes done roots from the next folder and pending ones from the previous', async () => {
    const state: WorkspaceState = new Map();
    const reloaded = reload(await interruptedMove(state), state);
    reloaded.settings = { ...reloaded.settings, storageFolder: THIRD };
    assert.equal(reloaded.core.storageSettingsChanged(), true);
    await reloaded.core.applyStorageSettings(true);
    await assertAllInThird(reloaded);
  });
});

/** The report of a Move to the folder the settings name now, or undefined when the move rejected. */
async function moveNow(h: Harness): Promise<MoveReport | undefined> {
  return h.core.applyStorageSettings(true).catch(() => undefined);
}

/** The warnings about a refused path: the guard's own words. */
function refusals(h: Harness): string[] {
  return h.log.warnings.filter((message) => message.startsWith('Refused'));
}

const T2 = '20261202090000';
const T3 = '20261203090000';
const ALPHA_JSON = JSON.stringify(ALPHA, null, 2) + '\n';

describe("HistoryCore.applyStorageSettings: a destination project root that is a link (M1)", () => {
  /** The folder `<next>/alpha-<hash>` points to: alpha's history kept elsewhere, by another window or the user. */
  const SHARED = '/shared/alpha-hist';
  const OLD_CLASH = `${rootIn(DATA, ALPHA)}/src/main_${T1}.ts`;

  /**
   * Folder mode under /data with two versions of alpha, then the settings changed to /data2, whose alpha root is a link
   * to /shared/alpha-hist. That folder already holds alpha's history: a version only it has, and one with the same name
   * as an old one but other bytes.
   */
  function linkedRootWindow(): Harness {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, new Map());
    h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/project.json`, ALPHA_JSON);
    h.fs.writeOutside(OLD_CLASH, 'alpha main');
    h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/src/main_${T3}.ts`, 'only at the old place');
    h.fs.writeOutside(`${SHARED}/project.json`, ALPHA_JSON);
    h.fs.writeOutside(`${SHARED}/src/main_${T1}.ts`, 'same name, other bytes');
    h.fs.writeOutside(`${SHARED}/src/main_${T2}.ts`, 'only behind the link');
    h.fs.symlink(rootIn(NEXT, ALPHA), SHARED);
    h.settings = { ...h.settings, storageFolder: NEXT };
    return h;
  }

  it('M1 keeps the link at the destination root, pointing where it did', async () => {
    const h = linkedRootWindow();
    await moveNow(h);
    assert.equal(h.fs.linkTarget(rootIn(NEXT, ALPHA)), SHARED);
  });

  it('M1 merges the old versions into the folder the link points to', async () => {
    const h = linkedRootWindow();
    await moveNow(h);
    assert.equal(h.fs.text(`${SHARED}/src/main_${T3}.ts`), 'only at the old place');
    assert.equal(h.fs.text(`${SHARED}/src/main_${T2}.ts`), 'only behind the link');
  });

  it('M1 leaves the clashing version at the old place and keeps the one behind the link', async () => {
    const h = linkedRootWindow();
    const report = await moveNow(h);
    assert.equal(h.fs.text(OLD_CLASH), 'alpha main');
    assert.equal(h.fs.text(`${SHARED}/src/main_${T1}.ts`), 'same name, other bytes');
    assert.deepEqual(report?.left, [OLD_CLASH]);
  });

  it('M1 refuses nothing on the way', async () => {
    const h = linkedRootWindow();
    await moveNow(h);
    assert.deepEqual(refusals(h), []);
  });

  it("M1 lists alpha's whole history from behind the link after the move", async () => {
    const h = linkedRootWindow();
    await moveNow(h);
    assert.deepEqual(await texts(h, ALPHA_FILE), ['only at the old place', 'only behind the link', 'same name, other bytes']);
  });
});

describe('HistoryCore.applyStorageSettings: a destination _external that is a link (M1)', () => {
  const SHARED_EXT = '/shared/ext';
  const OLD_CLASH = `${DATA}/_external/tmp/todo_${T1}.txt`;

  /** Folder mode under /data with outside history, then /data2, whose `_external` is a link to /shared/ext. */
  function linkedExternalWindow(): Harness {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, new Map());
    h.fs.writeOutside(OLD_CLASH, 'this window');
    h.fs.writeOutside(`${DATA}/_external/tmp/plan_${T1}.txt`, 'only at the old place');
    h.fs.writeOutside(`${SHARED_EXT}/tmp/todo_${T1}.txt`, 'another window');
    h.fs.writeOutside(`${SHARED_EXT}/tmp/notes_${T2}.txt`, 'only behind the link');
    h.fs.symlink(`${NEXT}/_external`, SHARED_EXT);
    h.settings = { ...h.settings, storageFolder: NEXT };
    return h;
  }

  it('M1 keeps the link at the destination _external, pointing where it did', async () => {
    const h = linkedExternalWindow();
    await moveNow(h);
    assert.equal(h.fs.linkTarget(`${NEXT}/_external`), SHARED_EXT);
  });

  it('M1 merges the old outside history into the folder the link points to', async () => {
    const h = linkedExternalWindow();
    await moveNow(h);
    assert.equal(h.fs.text(`${SHARED_EXT}/tmp/plan_${T1}.txt`), 'only at the old place');
    assert.equal(h.fs.text(`${SHARED_EXT}/tmp/notes_${T2}.txt`), 'only behind the link');
  });

  it('M1 leaves the clashing outside version at the old place and keeps the one behind the link', async () => {
    const h = linkedExternalWindow();
    const report = await moveNow(h);
    assert.equal(h.fs.text(OLD_CLASH), 'this window');
    assert.equal(h.fs.text(`${SHARED_EXT}/tmp/todo_${T1}.txt`), 'another window');
    assert.deepEqual(report?.left, [OLD_CLASH]);
  });

  it('M1 refuses nothing on the way to the linked _external', async () => {
    const h = linkedExternalWindow();
    await moveNow(h);
    assert.deepEqual(refusals(h), []);
  });
});

describe('HistoryCore: a version name at a destination that is a link to a file outside the root (M1)', () => {
  const SECRET = '/elsewhere/secret.ts';

  it('M1 a storage switch leaves the version at the old place, the outside file and the link as they were', async () => {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, new Map());
    const from = `${rootIn(DATA, ALPHA)}/src/main_${T1}.ts`;
    const to = `${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`;
    h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/project.json`, ALPHA_JSON);
    h.fs.writeOutside(from, 'alpha main');
    h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/project.json`, ALPHA_JSON);
    h.fs.writeOutside(SECRET, 'outside bytes');
    h.fs.symlink(to, SECRET);
    h.settings = { ...h.settings, storageFolder: NEXT };
    await moveNow(h);
    assert.equal(h.fs.text(from), 'alpha main');
    assert.equal(h.fs.text(SECRET), 'outside bytes');
    assert.equal(h.fs.linkTarget(to), SECRET);
  });

  it('M1 moveHistory leaves the version at the old place, the outside file and the link as they were', async () => {
    const h = harness();
    const from = `/w/alpha/.history/src/main_${T1}.ts`;
    const to = `/w/alpha/.history/src/renamed_${T1}.ts`;
    h.fs.writeOutside(from, 'alpha main');
    h.fs.writeOutside(SECRET, 'outside bytes');
    h.fs.symlink(to, SECRET);
    h.fs.writeOutside('/w/alpha/src/renamed.ts', 'renamed source');
    await h.core.moveHistory(ALPHA_FILE, '/w/alpha/src/renamed.ts').catch(() => undefined);
    assert.equal(h.fs.text(from), 'alpha main');
    assert.equal(h.fs.text(SECRET), 'outside bytes');
    assert.equal(h.fs.linkTarget(to), SECRET);
  });
});

describe('HistoryCore: a version that arrives at a move destination after it was listed (L3)', () => {
  const FROM = `${rootIn(DATA, ALPHA)}/src/main_${T1}.ts`;
  const TO = `${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`;

  /**
   * Folder mode under /data with one version of alpha, then /data2, where alpha's root and `src` folder already exist,
   * so the move merges folder by folder. Another window writes a version at the destination name right before the
   * version's rename runs: after the merge listed the destination folder.
   */
  function lateWriteWindow(withSidecar: boolean): Harness {
    const h = openWindow(undefined, { storageMode: 'folder', storageFolder: DATA }, new Map());
    h.fs.writeOutside(`${rootIn(DATA, ALPHA)}/project.json`, ALPHA_JSON);
    h.fs.writeOutside(FROM, 'alpha main');
    if (withSidecar) {
      h.fs.writeOutside(`${FROM}.meta.json`, CHECKPOINT);
    }
    h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/project.json`, ALPHA_JSON);
    h.fs.writeOutside(`${rootIn(NEXT, ALPHA)}/src/other_${T2}.ts`, 'already there');
    h.fs.onNext('rename', (call) => call.path === FROM && call.to === TO, () => h.fs.writeOutside(TO, 'late'));
    h.settings = { ...h.settings, storageFolder: NEXT };
    return h;
  }

  it('L3 keeps the late version with its bytes', async () => {
    const h = lateWriteWindow(false);
    await moveNow(h);
    assert.equal(h.fs.text(TO), 'late');
  });

  it('L3 leaves the moved version at its old place', async () => {
    const h = lateWriteWindow(false);
    await moveNow(h);
    assert.equal(h.fs.text(FROM), 'alpha main');
  });

  it('L3 reports the version that stayed as left and names it in the log', async () => {
    const h = lateWriteWindow(false);
    const report = await moveNow(h);
    assert.deepEqual(report?.left, [FROM]);
    assert.ok(
      h.log.warnings.some((message) => message.includes(FROM)),
      JSON.stringify(h.log.warnings),
    );
  });

  it('L3 gives the late version no label from the version that stayed, and keeps that one whole', async () => {
    const h = lateWriteWindow(true);
    await moveNow(h);
    assert.equal(h.fs.text(TO), 'late');
    assert.equal(h.fs.isFile(`${TO}.meta.json`), false);
    assert.equal(h.fs.text(FROM), 'alpha main');
    assert.equal(h.fs.text(`${FROM}.meta.json`), CHECKPOINT);
  });

  it('L3 moveHistory keeps a version that arrives at the new name right before the rename, and the old one stays', async () => {
    const h = harness();
    const from = `/w/alpha/.history/src/main_${T1}.ts`;
    const to = `/w/alpha/.history/src/renamed_${T1}.ts`;
    h.fs.writeOutside(from, 'alpha main');
    h.fs.writeOutside('/w/alpha/src/renamed.ts', 'renamed source');
    h.fs.onNext('rename', (call) => call.path === from && call.to === to, () => h.fs.writeOutside(to, 'late'));
    await h.core.moveHistory(ALPHA_FILE, '/w/alpha/src/renamed.ts').catch(() => undefined);
    assert.equal(h.fs.text(to), 'late');
    assert.equal(h.fs.text(from), 'alpha main');
  });
});

describe('HistoryCore.applyStorageSettings: a project closed while a move is pending (L7)', () => {
  it('L7 finds the history of a project reopened after another Move, where its root had already moved', async () => {
    const h = await interruptedMove(new Map());
    // Alpha's root sits in /data2 now. Alpha is closed (its folder is still there), and the next Move goes to a third
    // folder without it.
    h.fs.mkdirOutside(ALPHA.root);
    h.projects = [BETA];
    h.settings = { ...h.settings, storageFolder: THIRD };
    await h.core.applyStorageSettings(true);
    h.projects = [ALPHA, BETA];
    assert.deepEqual(await texts(h, ALPHA_FILE), ['alpha main']);
  });

  it('L7 finds the history of a project reopened after another Move and a reload, where its root had already moved', async () => {
    const state: WorkspaceState = new Map();
    const h = await interruptedMove(state);
    h.fs.mkdirOutside(ALPHA.root);
    h.projects = [BETA];
    h.settings = { ...h.settings, storageFolder: THIRD };
    await h.core.applyStorageSettings(true);
    // The reloaded window has both projects open again.
    const reloaded = reload(h, state);
    assert.deepEqual(await texts(reloaded, ALPHA_FILE), ['alpha main']);
  });

  it("L7 still moves the open projects' history to the third folder", async () => {
    const h = await interruptedMove(new Map());
    h.fs.mkdirOutside(ALPHA.root);
    h.projects = [BETA];
    h.settings = { ...h.settings, storageFolder: THIRD };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${rootIn(THIRD, BETA)}/util_${T1}.ts`), 'beta util');
    assert.equal(h.fs.text(`${THIRD}/_external/tmp/todo_${T1}.txt`), 'outside');
  });
});

describe('HistoryCore.applyStorageSettings: a project closed while a move is pending, whose folder is gone (L7)', () => {
  const ALPHA_VERSION = `${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`;

  /**
   * The interrupted move, then alpha (whose root already sits in /data2) is closed. Its folder is deleted unless
   * `keepFolder`, which the fake disk shows by having no /w/alpha at all.
   */
  async function closedAlpha(keepFolder: boolean): Promise<Harness> {
    const h = await interruptedMove(new Map());
    if (keepFolder) {
      h.fs.mkdirOutside(ALPHA.root);
    }
    assert.equal(h.fs.isFolder(ALPHA.root), keepFolder, 'setup: alpha folder');
    assert.equal(h.fs.text(ALPHA_VERSION), 'alpha main', "setup: alpha's root should sit in /data2");
    h.projects = [BETA];
    return h;
  }

  /** The calls that wrote anything at or under `folder`. */
  function writesUnder(h: Harness, folder: string): string[] {
    const inside = (p: string | undefined): boolean => p !== undefined && (p === folder || p.startsWith(folder + '/'));
    return h.fs
      .writeCalls()
      .filter((call) => inside(call.path) || inside(call.to))
      .map((call) => `${call.op} ${call.path}${call.to === undefined ? '' : ` -> ${call.to}`}`);
  }

  /** Log lines (info or warning) written since `since` that name alpha's folder or its storage root. */
  function linesNamingAlpha(h: Harness, since: { infos: number; warnings: number }): string[] {
    return [...h.log.infos.slice(since.infos), ...h.log.warnings.slice(since.warnings)].filter(
      (line) => line.includes(ALPHA.root) || line.includes(rootIn(NEXT, ALPHA)),
    );
  }

  it('L7 leaves the root of a closed project whose folder is gone where it is on a Move to project mode', async () => {
    const h = await closedAlpha(false);
    h.settings = { ...h.settings, storageMode: 'project' };
    await moveNow(h);
    assert.equal(h.fs.text(ALPHA_VERSION), 'alpha main');
    assert.equal(h.fs.text(`${ALPHA_VERSION}.meta.json`), CHECKPOINT);
  });

  it('L7 creates nothing under the missing folder of a closed project on a Move to project mode', async () => {
    const h = await closedAlpha(false);
    h.settings = { ...h.settings, storageMode: 'project' };
    h.fs.clearCalls();
    await moveNow(h);
    assert.deepEqual(writesUnder(h, ALPHA.root), []);
    assert.equal(h.fs.isFolder(`${ALPHA.root}/.history`), false);
    assert.equal(h.fs.isFolder(ALPHA.root), false);
  });

  it('L7 moves the root of a closed project whose folder is gone to the third folder on a Move to folder mode', async () => {
    const h = await closedAlpha(false);
    h.settings = { ...h.settings, storageFolder: THIRD };
    await moveNow(h);
    assert.equal(h.fs.text(`${rootIn(THIRD, ALPHA)}/src/main_${T1}.ts`), 'alpha main');
    assert.equal(h.fs.isFile(ALPHA_VERSION), false);
    assert.equal(h.fs.text(`${rootIn(THIRD, BETA)}/util_${T1}.ts`), 'beta util');
  });

  it('L7 logs one line naming the closed project whose root it left in place', async () => {
    const h = await closedAlpha(false);
    h.settings = { ...h.settings, storageMode: 'project' };
    const since = { infos: h.log.infos.length, warnings: h.log.warnings.length };
    await moveNow(h);
    const lines = linesNamingAlpha(h, since);
    assert.equal(lines.length, 1, JSON.stringify(lines));
  });

  it('L7 still moves the root of a closed project whose folder exists on a Move to project mode', async () => {
    const h = await closedAlpha(true);
    h.settings = { ...h.settings, storageMode: 'project' };
    await moveNow(h);
    assert.equal(h.fs.text(`${ALPHA.root}/.history/src/main_${T1}.ts`), 'alpha main');
    assert.equal(h.fs.text(`${ALPHA.root}/.history/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.isFile(ALPHA_VERSION), false);
  });
});

describe('HistoryCore.pendingMove: each root where it sits after a second Move also stopped (HK-14)', () => {
  /**
   * The Move from /data to /data2 that stops at beta (alpha moved), then a Move to /data3 that stops right at alpha,
   * which still sits in /data2: its root's rename and the folder the fallback creates both fail.
   */
  async function twoStoppedMoves(state: WorkspaceState): Promise<Harness> {
    const h = await interruptedMove(state);
    h.fs.failNext('rename', (call) => call.path === rootIn(NEXT, ALPHA));
    h.fs.failNext('createDirectory', (call) => call.path === rootIn(THIRD, ALPHA));
    h.settings = { ...h.settings, storageFolder: THIRD };
    await moveNow(h);
    assert.equal(h.fs.text(`${rootIn(NEXT, ALPHA)}/src/main_${T1}.ts`), 'alpha main', "setup: alpha's root should still sit in /data2");
    return h;
  }

  /** The pending move of `h`, or a failed assertion. */
  function pendingOf(h: Harness): PendingMove {
    const pending = h.core.pendingMove();
    assert.ok(pending !== undefined, 'the move should be pending');
    return pending;
  }

  it('HK-14 names a pending root that the first Move left in /data2 at its place there', async () => {
    const pending = pendingOf(await twoStoppedMoves(new Map()));
    assert.ok(pending.pending.includes(rootIn(NEXT, ALPHA)), JSON.stringify(pending));
    assert.ok(!pending.pending.includes(rootIn(DATA, ALPHA)), JSON.stringify(pending));
  });

  it('HK-14 names the pending roots that never moved at their place in /data', async () => {
    const pending = pendingOf(await twoStoppedMoves(new Map()));
    assert.ok(pending.pending.includes(rootIn(DATA, BETA)), JSON.stringify(pending));
    assert.ok(pending.pending.includes(`${DATA}/_external`), JSON.stringify(pending));
    assert.deepEqual(pending.moved, []);
  });

  it('HK-14 gives where _external sits directly', async () => {
    const pending = pendingOf(await twoStoppedMoves(new Map()));
    assert.equal(pending.externalAt, `${DATA}/_external`);
  });

  it('HK-14 names each root at its place after a reload too', async () => {
    const state: WorkspaceState = new Map();
    const pending = pendingOf(reload(await twoStoppedMoves(state), state));
    assert.ok(pending.pending.includes(rootIn(NEXT, ALPHA)), JSON.stringify(pending));
    assert.equal(pending.externalAt, `${DATA}/_external`);
  });

  it('HK-14 names the roots the second Move did move under /data3, and _external where it stopped', async () => {
    const h = await interruptedMove(new Map());
    // This time alpha and beta reach /data3, and `_external` fails: its rename and the fallback's folder.
    h.fs.failNext('rename', (call) => call.path === `${DATA}/_external`);
    h.fs.failNext('createDirectory', (call) => call.path === `${THIRD}/_external`);
    h.settings = { ...h.settings, storageFolder: THIRD };
    await moveNow(h);
    const pending = pendingOf(h);
    assert.deepEqual(pending.moved, [rootIn(THIRD, ALPHA), rootIn(THIRD, BETA)]);
    assert.deepEqual(pending.pending, [`${DATA}/_external`]);
    assert.equal(pending.externalAt, `${DATA}/_external`);
  });
});
