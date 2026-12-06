// HistoryCore storage target: layout calls, the target and settings, storage switches with and without moving,
// orphan roots, relocate, and what a change on disk means for listeners.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName } from '../../../src/core/storage/layout';
import { ALPHA, ALPHA_HASH, BETA, BETA_HASH, DATA, FALLBACK, harness, plain, sidecarText, type Harness } from './helpers';
import type { ProjectInfo } from '../../../src/model';

const T1 = '20261201090000';
const T2 = '20261202090000';
const ALPHA_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
/** The storage root of the closed project `/w/old`, named from its root as the store names it. */
const OLD_ROOT_DIR = `${DATA}/${folderRootName('/w/old', path.posix)}`;
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

describe('HistoryCore layout calls', () => {
  it('reads the projects on every call', () => {
    const h = harness();
    assert.deepEqual(h.core.projects(), [ALPHA, BETA]);
    const gamma: ProjectInfo = { name: 'gamma', root: '/w/gamma' };
    h.projects = [gamma];
    assert.deepEqual(h.core.projects(), [gamma]);
    assert.equal(h.core.projectFor('/w/gamma/a.ts'), gamma);
    assert.equal(h.core.locate('/w/gamma/a.ts').versionDir, '/w/gamma/.history');
  });

  it('finds the inner of two nested projects', () => {
    const outer: ProjectInfo = { name: 'mono', root: '/w/mono' };
    const inner: ProjectInfo = { name: 'app', root: '/w/mono/packages/app' };
    const h = harness({ projects: [outer, inner] });
    assert.equal(h.core.projectFor('/w/mono/packages/app/src/a.ts'), inner);
    assert.equal(h.core.locate('/w/mono/packages/app/src/a.ts').storageRoot, '/w/mono/packages/app/.history');
  });

  it('locates under the target in use', () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.equal(h.core.locate('/w/alpha/src/main.ts').versionDir, `${ALPHA_ROOT}/src`);
    assert.equal(h.core.locate('/tmp/a.ts').versionDir, `${DATA}/_external/tmp`);
  });

  it('lists the storage roots in use', () => {
    const h = harness();
    assert.deepEqual(h.core.storageRoots(), ['/w/alpha/.history', '/w/beta/.history', `${FALLBACK}/_external`]);
  });

  it('knows history paths in .history folders and the storage folder', () => {
    const h = harness();
    assert.equal(h.core.isHistoryPath(`/w/alpha/.history/src/main_${T1}.ts`), true);
    assert.equal(h.core.isHistoryPath(`${FALLBACK}/anything`), true);
    assert.equal(h.core.isHistoryPath('/w/alpha/src/main.ts'), false);
  });
});

describe('HistoryCore target', () => {
  it('starts in project mode with the fallback folder when storage.folder is empty', () => {
    const h = harness();
    assert.deepEqual(plain(h.core.target), { mode: 'project', folder: FALLBACK });
  });

  it('starts with the expanded storage folder', () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '~/hist/' } });
    assert.deepEqual(plain(h.core.target), { mode: 'folder', folder: '/home/u/hist' });
  });

  it('uses the fallback and warns once for a relative storage folder', () => {
    const h = harness({ settings: { storageFolder: 'hist' } });
    assert.equal(h.core.target.folder, FALLBACK);
    h.core.targetFromSettings();
    h.core.storageSettingsChanged();
    assert.equal(h.log.warnings.length, 1, JSON.stringify(h.log.warnings));
  });

  it('warns again for a different unusable storage folder', () => {
    const h = harness({ settings: { storageFolder: 'hist' } });
    h.core.targetFromSettings();
    h.settings = { ...h.settings, storageFolder: 'other' };
    h.core.targetFromSettings();
    assert.equal(h.log.warnings.length, 2, JSON.stringify(h.log.warnings));
  });

  it('keeps the target when the settings change, until applyStorageSettings', () => {
    const h = harness();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    assert.deepEqual(plain(h.core.target), { mode: 'project', folder: FALLBACK });
    assert.equal(h.core.locate('/w/alpha/src/main.ts').storageRoot, '/w/alpha/.history');
    assert.deepEqual(plain(h.core.targetFromSettings()), { mode: 'folder', folder: DATA });
  });
});

describe('HistoryCore.storageSettingsChanged', () => {
  it('is false when nothing changed', () => {
    const h = harness();
    assert.equal(h.core.storageSettingsChanged(), false);
  });

  it('is true after a mode change', () => {
    const h = harness();
    h.settings = { ...h.settings, storageMode: 'folder' };
    assert.equal(h.core.storageSettingsChanged(), true);
  });

  it('is true after a folder change', () => {
    const h = harness();
    h.settings = { ...h.settings, storageFolder: DATA };
    assert.equal(h.core.storageSettingsChanged(), true);
  });

  it('is false when the folder only differs by spaces, a trailing slash or ~', () => {
    const h = harness({ settings: { storageFolder: '/home/u/hist' } });
    for (const same of [' /home/u/hist ', '/home/u/hist/', '~/hist']) {
      h.settings = { ...h.settings, storageFolder: same };
      assert.equal(h.core.storageSettingsChanged(), false, same);
    }
  });

  it('is false when only other settings changed', () => {
    const h = harness();
    h.settings = { ...h.settings, daysLimit: 1, maxVersionsPerFile: 3, mergeWindow: 9, skipUnchanged: false, maxFileSizeMB: 0 };
    assert.equal(h.core.storageSettingsChanged(), false);
  });

  it('is false again after applyStorageSettings', async () => {
    const h = harness();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(false);
    assert.equal(h.core.storageSettingsChanged(), false);
  });
});

describe('HistoryCore.applyStorageSettings', () => {
  /** Project mode history of alpha and beta, and an outside file, under the fallback folder. */
  function seedProjectMode(h: Harness): void {
    h.fs.writeOutside(`/w/alpha/.history/src/main_${T1}.ts`, 'alpha main');
    h.fs.writeOutside(`/w/alpha/.history/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`/w/beta/.history/util_${T1}.ts`, 'beta util');
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/todo_${T1}.txt`, 'outside');
  }

  /** Folder mode history of alpha, an outside file and another window's root, under /data. */
  function seedFolderMode(h: Harness): void {
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'alpha main');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${DATA}/_external/tmp/todo_${T1}.txt`, 'outside');
    h.fs.writeOutside(`${DATA}/gamma-12345678/project.json`, JSON.stringify({ name: 'gamma', root: '/w/gamma' }));
    h.fs.writeOutside(`${DATA}/gamma-12345678/a_${T1}.ts`, 'gamma');
  }

  it('switches the target without moving anything when move is false', async () => {
    const h = harness();
    seedProjectMode(h);
    const before = h.fs.snapshot();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(false);
    assert.deepEqual(plain(h.core.target), { mode: 'folder', folder: DATA });
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(plain(h.changes), [{}]);
  });

  it('saves to the new target afterwards', async () => {
    const h = harness();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(false);
    h.fs.writeOutside('/w/alpha/src/main.ts', 'v1');
    const outcome = await h.core.saveVersion('/w/alpha/src/main.ts', { kind: 'save' });
    assert.ok(outcome.saved);
    assert.ok(outcome.version.versionPath.startsWith(`${ALPHA_ROOT}/src/`), outcome.version.versionPath);
  });

  it('moves project .history folders into folder mode roots with project.json and sidecars', async () => {
    const h = harness();
    seedProjectMode(h);
    h.settings = { ...h.settings, storageMode: 'folder' };
    await h.core.applyStorageSettings(true);
    const alphaRoot = `${FALLBACK}/alpha-${ALPHA_HASH}`;
    const betaRoot = `${FALLBACK}/beta-${BETA_HASH}`;
    assert.equal(h.fs.text(`${alphaRoot}/src/main_${T1}.ts`), 'alpha main');
    assert.equal(h.fs.text(`${alphaRoot}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${betaRoot}/util_${T1}.ts`), 'beta util');
    assert.deepEqual(JSON.parse(h.fs.text(`${alphaRoot}/project.json`) ?? 'null'), ALPHA);
    assert.deepEqual(JSON.parse(h.fs.text(`${betaRoot}/project.json`) ?? 'null'), BETA);
  });

  it('removes the .history folders it moved out of', async () => {
    const h = harness();
    seedProjectMode(h);
    h.settings = { ...h.settings, storageMode: 'folder' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.isFolder('/w/alpha/.history'), false);
    assert.equal(h.fs.isFolder('/w/beta/.history'), false);
  });

  it('leaves _external where it is when only the mode changes', async () => {
    const h = harness();
    seedProjectMode(h);
    h.settings = { ...h.settings, storageMode: 'folder' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${FALLBACK}/_external/tmp/todo_${T1}.txt`), 'outside');
    assert.deepEqual(
      h.fs.writeCalls().filter((call) => call.path.startsWith(`${FALLBACK}/_external`)),
      [],
    );
  });

  it('moves folder mode roots back into .history folders', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seedFolderMode(h);
    h.settings = { ...h.settings, storageMode: 'project' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`/w/alpha/.history/src/main_${T1}.ts`), 'alpha main');
    assert.equal(h.fs.text(`/w/alpha/.history/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.isFile(`${ALPHA_ROOT}/src/main_${T1}.ts`), false);
  });

  it('merges into a destination that already has history', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seedFolderMode(h);
    h.fs.writeOutside(`/w/alpha/.history/src/main_${T2}.ts`, 'leftover');
    h.fs.writeOutside(`/w/alpha/.history/LICENSE_${T2}`, 'leftover');
    h.settings = { ...h.settings, storageMode: 'project' };
    await h.core.applyStorageSettings(true);
    const versions = h.fs.relativeFiles('/w/alpha/.history').filter((p) => !p.endsWith('project.json'));
    assert.deepEqual(versions, [`LICENSE_${T2}`, `src/main_${T1}.ts`, `src/main_${T1}.ts.meta.json`, `src/main_${T2}.ts`]);
  });

  it('moves folder mode roots and _external to a new folder', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seedFolderMode(h);
    h.settings = { ...h.settings, storageFolder: '/data2' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`/data2/alpha-${ALPHA_HASH}/src/main_${T1}.ts`), 'alpha main');
    assert.equal(h.fs.text(`/data2/alpha-${ALPHA_HASH}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.deepEqual(JSON.parse(h.fs.text(`/data2/alpha-${ALPHA_HASH}/project.json`) ?? 'null'), ALPHA);
    assert.equal(h.fs.text(`/data2/_external/tmp/todo_${T1}.txt`), 'outside');
    assert.equal(h.fs.isFile(`${ALPHA_ROOT}/src/main_${T1}.ts`), false);
    assert.equal(h.fs.isFile(`${DATA}/_external/tmp/todo_${T1}.txt`), false);
  });

  it('merges _external into an existing _external in the new folder', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seedFolderMode(h);
    h.fs.writeOutside(`/data2/_external/other/x_${T1}.ts`, 'already there');
    h.settings = { ...h.settings, storageFolder: '/data2' };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(h.fs.relativeFiles('/data2/_external'), [`other/x_${T1}.ts`, `tmp/todo_${T1}.txt`]);
  });

  it('leaves roots of projects outside this window in the old folder', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seedFolderMode(h);
    h.settings = { ...h.settings, storageFolder: '/data2' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${DATA}/gamma-12345678/a_${T1}.ts`), 'gamma');
    assert.equal(h.fs.isFolder('/data2/gamma-12345678'), false);
  });

  it('moves _external but leaves .history alone on a folder change in project mode', async () => {
    const h = harness();
    seedProjectMode(h);
    h.settings = { ...h.settings, storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${DATA}/_external/tmp/todo_${T1}.txt`), 'outside');
    assert.equal(h.fs.isFile(`${FALLBACK}/_external/tmp/todo_${T1}.txt`), false);
    assert.equal(h.fs.text(`/w/alpha/.history/src/main_${T1}.ts`), 'alpha main');
  });

  it('reports one change without paths after a move', async () => {
    const h = harness();
    seedProjectMode(h);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(plain(h.changes), [{}]);
  });

  it('sets the new target after a move', async () => {
    const h = harness();
    seedProjectMode(h);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(plain(h.core.target), { mode: 'folder', folder: DATA });
    assert.deepEqual(
      (await h.core.listVersions('/w/alpha/src/main.ts')).map((v) => v.versionPath),
      [`${ALPHA_ROOT}/src/main_${T1}.ts`],
    );
  });
});

describe('HistoryCore.orphanRoots', () => {
  /** The folder of the closed project `/w/old`: named like its root, as a root the store wrote is. */
  const OLD_DIR = OLD_ROOT_DIR;

  /** An orphan root, alpha's own root, a broken one, one without project.json, and _external with a project.json. */
  function seed(h: Harness): void {
    h.fs.writeOutside(`${OLD_DIR}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }, null, 2));
    h.fs.writeOutside(`${OLD_DIR}/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA));
    h.fs.writeOutside(`${DATA}/broken-00000000/project.json`, '{ not json');
    h.fs.writeOutside(`${DATA}/norootfield-11111111/project.json`, JSON.stringify({ name: 'x' }));
    h.fs.writeOutside(`${DATA}/plain-22222222/a_${T1}.ts`, 'no project.json');
    h.fs.writeOutside(`${DATA}/_external/project.json`, JSON.stringify({ name: 'ext', root: '/w/ext' }));
    h.fs.writeOutside(`${DATA}/loose-file.json`, JSON.stringify({ name: 'loose', root: '/w/loose' }));
  }

  it('lists folder mode roots whose project.json names no open project', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_DIR, project: { name: 'old', root: '/w/old' } }]);
  });

  it('skips a root whose project.json names an open project even under another folder name', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${DATA}/copied-99999999/project.json`, JSON.stringify(ALPHA));
    assert.deepEqual(await h.core.orphanRoots(), []);
  });

  it('skips the storage root of an open project, which is the only folder its root can name', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA));
    assert.deepEqual(await h.core.orphanRoots(), []);
  });

  it('is empty in project mode', async () => {
    const h = harness({ settings: { storageMode: 'project', storageFolder: DATA } });
    seed(h);
    assert.deepEqual(await h.core.orphanRoots(), []);
  });

  it('is empty when the storage folder does not exist', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.deepEqual(await h.core.orphanRoots(), []);
  });
});

describe('HistoryCore.relocate', () => {
  const OLD_ROOT = OLD_ROOT_DIR;

  function seed(h: Harness): void {
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }));
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
  }

  it("moves the root to the project's name and hash with its sidecars", async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts`), 'main');
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.isFolder(OLD_ROOT), false);
  });

  it('rewrites project.json for the project', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(JSON.parse(h.fs.text(`${ALPHA_ROOT}/project.json`) ?? 'null'), ALPHA);
  });

  it('merges into a root the project already has', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA));
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T2}.ts`, 'newer');
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(h.fs.relativeFiles(ALPHA_ROOT), ['project.json', `src/main_${T1}.ts`, `src/main_${T1}.ts.meta.json`, `src/main_${T2}.ts`]);
    assert.deepEqual(JSON.parse(h.fs.text(`${ALPHA_ROOT}/project.json`) ?? 'null'), ALPHA);
  });

  it('refuses a root that is a link, as orphanRoots does not list it', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside('/shared/old/project.json', JSON.stringify({ name: 'old', root: '/w/old' }));
    h.fs.writeOutside('/shared/old/a_' + T1 + '.ts', 'a');
    h.fs.mkdirOutside(DATA);
    h.fs.symlink(OLD_ROOT, '/shared/old');
    assert.deepEqual(await h.core.orphanRoots(), []);
    await assert.rejects(h.core.relocate(OLD_ROOT, ALPHA), /not the root of a project that is closed/);
    assert.equal(h.fs.linkTarget(OLD_ROOT), '/shared/old');
    assert.equal(h.fs.isFile(`${ALPHA_ROOT}/project.json`), false);
  });

  it('accepts exactly the roots that orphanRoots lists', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    for (const orphan of await h.core.orphanRoots()) {
      await h.core.relocate(orphan.root, ALPHA);
    }
    assert.equal(h.fs.isFolder(OLD_ROOT), false);
  });

  it('makes the history show for the project', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(
      (await h.core.listFiles(ALPHA)).map((f) => f.sourcePath),
      ['/w/alpha/src/main.ts'],
    );
    assert.deepEqual(await h.core.orphanRoots(), []);
  });

  it('reports one change without paths', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(plain(h.changes), [{}]);
  });
});

describe("HistoryCore orphan roots while a pending move puts an open project's root elsewhere (L6)", () => {
  /** The folder named after beta's root in /data, the folder the pending move started from. */
  const BETA_NAMED = `${DATA}/${folderRootName(BETA.root, path.posix)}`;

  /**
   * Folder mode with a pending move from /data to /data2 in which beta's root already moved, so beta's root sits in
   * /data2. /data still holds a folder named after beta's root, with a `project.json` that names beta: another window
   * wrote it, or it was left behind.
   */
  function pendingHarness(): Harness {
    const journal = {
      previous: { mode: 'folder', folder: DATA },
      next: { mode: 'folder', folder: '/data2' },
      done: [BETA.root],
      elsewhere: {},
    };
    const h = harness({
      settings: { storageMode: 'folder', storageFolder: '/data2' },
      moveJournal: { read: () => journal, write: () => Promise.resolve() },
    });
    h.fs.writeOutside(`${BETA_NAMED}/project.json`, JSON.stringify(BETA, null, 2) + '\n');
    h.fs.writeOutside(`${BETA_NAMED}/util_${T1}.ts`, 'beta util');
    return h;
  }

  it('L6 does not list it as an orphan root, because beta is open', async () => {
    const h = pendingHarness();
    assert.equal(h.core.target.folder, DATA, 'setup: the pending move should start from /data');
    assert.deepEqual(await h.core.orphanRoots(), []);
  });

  it('L6 relocate rejects it and leaves its contents in place', async () => {
    const h = pendingHarness();
    await assert.rejects(h.core.relocate(BETA_NAMED, ALPHA), /not the root of a project that is closed/);
    assert.equal(h.fs.text(`${BETA_NAMED}/util_${T1}.ts`), 'beta util');
    assert.equal(h.fs.isFolder(ALPHA_ROOT), false);
  });
});

describe('HistoryCore.changeFor', () => {
  for (const [label, changedPath, expected] of [
    ['a version in .history', `/w/alpha/.history/src/main_${T1}.ts`, { sourcePaths: ['/w/alpha/src/main.ts'] }],
    ['a sidecar in .history', `/w/alpha/.history/src/main_${T1}.ts.meta.json`, { sourcePaths: ['/w/alpha/src/main.ts'] }],
    ['a dotfile version at the root of .history', `/w/beta/.history/.env_${T1}.local`, { sourcePaths: ['/w/beta/.env.local'] }],
    ['a version in _external', `${FALLBACK}/_external/tmp/notes/todo_${T1}.txt`, { sourcePaths: ['/tmp/notes/todo.txt'] }],
    ['a folder in .history', '/w/alpha/.history/src', {}],
    ['a file in .history that is not a version', '/w/alpha/.history/src/README.txt', {}],
    ['a storage root itself', '/w/alpha/.history', {}],
    ['a temp file', `/w/alpha/.history/src/main_${T1}.ts.k3j9.hk-tmp`, undefined],
    ['a source file', '/w/alpha/src/main.ts', undefined],
    ['a path outside everything', '/elsewhere/main_20261201090000.ts', undefined],
  ] as const) {
    it(`maps ${label} in project mode`, () => {
      const h = harness();
      assert.deepEqual(plain(h.core.changeFor(changedPath)), expected === undefined ? undefined : plain(expected));
    });
  }

  it('maps a version in a folder mode root to its source', () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.deepEqual(plain(h.core.changeFor(`${ALPHA_ROOT}/src/main_${T1}.ts`)), { sourcePaths: ['/w/alpha/src/main.ts'] });
  });

  it('ignores project.json in a folder mode root', () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.equal(h.core.changeFor(`${ALPHA_ROOT}/project.json`), undefined);
  });

  it('ignores a root of a project outside this window', () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.equal(h.core.changeFor(`${DATA}/gamma-12345678/a_${T1}.ts`), undefined);
  });
});
