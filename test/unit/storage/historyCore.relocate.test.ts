// HistoryCore orphan roots and relocate over the fake disk: a partial relocate (HK-13), also one that falls back to
// moving entry by entry, the identity of a root that a
// move into another project creates (HK-15), and folders in the storage folder that are not history roots (HK-23).
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName } from '../../../src/core/storage/layout';
import type { ProjectInfo } from '../../../src/model';
import { ALPHA, ALPHA_HASH, BETA, BETA_HASH, DATA, harness, isStagedCopyOf, plain, sidecarText, type Harness } from './helpers';

const T1 = '20261201090000';
const T2 = '20261202090000';
const ALPHA_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
const BETA_ROOT = `${DATA}/beta-${BETA_HASH}`;
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

/** A closed project whose history root sits in the storage folder under its own name and hash. */
const OLD: ProjectInfo = { name: 'old', root: '/w/old' };
const OLD_ROOT = `${DATA}/${folderRootName(OLD.root, path.posix)}`;

/** The text of a `project.json` for `project`, as the store writes it. */
function identity(project: ProjectInfo): string {
  return JSON.stringify({ name: project.name, root: project.root }, null, 2) + '\n';
}

/** A harness in folder mode under /data. */
function folderMode(): Harness {
  return harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
}

/** The texts of the versions of a source file, newest first. */
async function texts(h: Harness, sourcePath: string): Promise<string[]> {
  const versions = await h.core.listVersions(sourcePath);
  return Promise.all(versions.map(async (v) => new TextDecoder().decode(await h.core.readVersion(v))));
}

describe('HistoryCore.relocate: an entry that conflicts by type (HK-13)', () => {
  // The old root mirrors a source folder named `notes_<T1>.md`; alpha's root has a version of notes.md by that name.
  const FOLDER_LIKE_VERSION = `notes_${T1}.md`;

  function seed(h: Harness): void {
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, identity(OLD));
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'old main');
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${OLD_ROOT}/${FOLDER_LIKE_VERSION}/inner_${T2}.ts`, 'history of a folder');
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, identity(ALPHA));
    h.fs.writeOutside(`${ALPHA_ROOT}/${FOLDER_LIKE_VERSION}`, 'a version of notes.md');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T2}.ts`, 'alpha main, newer');
  }

  it("HK-13 keeps the old root's project.json while a conflict leaves versions behind", async () => {
    const h = folderMode();
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.equal(h.fs.text(`${OLD_ROOT}/${FOLDER_LIKE_VERSION}/inner_${T2}.ts`), 'history of a folder');
    assert.equal(h.fs.text(`${OLD_ROOT}/project.json`), identity(OLD));
  });

  it('HK-13 still lists a partially relocated root as an orphan', async () => {
    const h = folderMode();
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_ROOT, project: OLD }]);
  });

  it("HK-13 a retry after the conflict is removed moves the rest and keeps both sides' history", async () => {
    const h = folderMode();
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    // The user deals with the conflict: the version of notes.md in alpha's root goes.
    h.fs.deleteOutside(`${ALPHA_ROOT}/${FOLDER_LIKE_VERSION}`);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(await texts(h, '/w/alpha/src/main.ts'), ['alpha main, newer', 'old main']);
    assert.deepEqual(await texts(h, `/w/alpha/${FOLDER_LIKE_VERSION}/inner.ts`), ['history of a folder']);
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.deepEqual(JSON.parse(h.fs.text(`${ALPHA_ROOT}/project.json`) ?? 'null'), ALPHA);
    assert.deepEqual(h.fs.filePaths(OLD_ROOT), []);
    assert.deepEqual(await h.core.orphanRoots(), []);
  });
});

describe('HistoryCore.relocate: a new root whose rename fails and whose entry by entry move stops (HK-13)', () => {
  /**
   * The old root with its project.json and a version in src/; alpha has no root yet. The rename of the whole root
   * fails, so relocate moves entry by entry, and src/ fails as well: its rename, the version's rename and its copy.
   */
  function seedAndFail(h: Harness): void {
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, identity(OLD));
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'old main');
    h.fs.failNext('rename', (call) => call.path === OLD_ROOT);
    h.fs.failNext('rename', (call) => call.path === `${OLD_ROOT}/src`);
    h.fs.failNext('rename', (call) => call.path === `${OLD_ROOT}/src/main_${T1}.ts`);
    h.fs.failNext('writeFile', isStagedCopyOf(`${ALPHA_ROOT}/src/main_${T1}.ts`));
  }

  it("HK-13 keeps the old root's project.json when a fallback move stops after the root rename failed", async () => {
    const h = folderMode();
    seedAndFail(h);
    assert.equal(h.fs.isFolder(ALPHA_ROOT), false, 'setup: alpha must have no root yet');
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.equal(h.fs.text(`${OLD_ROOT}/src/main_${T1}.ts`), 'old main', 'setup: the version should have stayed');
    assert.equal(h.fs.text(`${OLD_ROOT}/project.json`), identity(OLD));
  });

  it('HK-13 still lists the old root as an orphan when a fallback move stops after the root rename failed', async () => {
    const h = folderMode();
    seedAndFail(h);
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_ROOT, project: OLD }]);
  });
});

describe('HistoryCore.moveHistory: into a folder mode project without a root yet (HK-15)', () => {
  /** Alpha's folder mode history of src/main.ts; beta has no storage root. */
  function seed(h: Harness): void {
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, identity(ALPHA));
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${ALPHA_ROOT}/src/util_${T1}.ts`, 'util');
  }

  /** Beta, opened again from another path: its old root is no longer its storage root. */
  const MOVED_BETA: ProjectInfo = { name: 'beta', root: '/w/moved/beta' };

  it("HK-15 writes beta's project.json when a file history moves into beta", async () => {
    const h = folderMode();
    seed(h);
    h.fs.writeOutside('/w/beta/src/main.ts', 'moved in');
    await h.core.moveHistory('/w/alpha/src/main.ts', '/w/beta/src/main.ts');
    assert.equal(h.fs.text(`${BETA_ROOT}/src/main_${T1}.ts`), 'main');
    assert.deepEqual(JSON.parse(h.fs.text(`${BETA_ROOT}/project.json`) ?? 'null'), BETA);
  });

  it("HK-15 writes beta's project.json when a folder history moves into beta", async () => {
    const h = folderMode();
    seed(h);
    h.fs.mkdirOutside('/w/beta/imported');
    await h.core.moveHistory('/w/alpha/src', '/w/beta/imported');
    assert.equal(h.fs.text(`${BETA_ROOT}/imported/util_${T1}.ts`), 'util');
    assert.deepEqual(JSON.parse(h.fs.text(`${BETA_ROOT}/project.json`) ?? 'null'), BETA);
  });

  it("HK-15 keeps the project.json of a root that already has one", async () => {
    const h = folderMode();
    seed(h);
    const existing = JSON.stringify({ name: 'beta, as the user named it', root: '/w/beta' });
    h.fs.writeOutside(`${BETA_ROOT}/project.json`, existing);
    h.fs.writeOutside('/w/beta/src/main.ts', 'moved in');
    await h.core.moveHistory('/w/alpha/src/main.ts', '/w/beta/src/main.ts');
    assert.equal(h.fs.text(`${BETA_ROOT}/project.json`), existing);
  });

  it("HK-15 lists beta's root as an orphan once beta moved on disk before its next save", async () => {
    const h = folderMode();
    seed(h);
    h.fs.writeOutside('/w/beta/src/main.ts', 'moved in');
    await h.core.moveHistory('/w/alpha/src/main.ts', '/w/beta/src/main.ts');
    h.projects = [ALPHA, MOVED_BETA];
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: BETA_ROOT, project: BETA }]);
  });

  it('HK-15 relocates those snapshots to the path beta moved to', async () => {
    const h = folderMode();
    seed(h);
    h.fs.writeOutside('/w/beta/src/main.ts', 'moved in');
    await h.core.moveHistory('/w/alpha/src/main.ts', '/w/beta/src/main.ts');
    h.projects = [ALPHA, MOVED_BETA];
    await h.core.relocate(BETA_ROOT, MOVED_BETA);
    const versions = await h.core.listVersions('/w/moved/beta/src/main.ts');
    assert.deepEqual(
      versions.map((v) => [v.kind, v.note]),
      [['checkpoint', 'before refactor']],
    );
  });
});

describe('HistoryCore: a source folder named project.json in folder mode', () => {
  // The history of /w/alpha/project.json/ lives at <root>/project.json/, where the identity file would go.
  const IDENTITY_PATH = `${ALPHA_ROOT}/project.json`;

  /** Warnings that say the identity file is blocked by a folder. */
  function blockedWarnings(h: Harness): string[] {
    return h.log.warnings.filter((warning) => warning.includes(IDENTITY_PATH) && /Relocate Project/.test(warning));
  }

  it("warns once per root that project.json is a folder of the project's history and Relocate can't find it", async () => {
    const h = folderMode();
    h.fs.writeOutside('/w/alpha/project.json/data.txt', 'one');
    h.fs.writeOutside('/w/alpha/project.json/other.txt', 'two');
    await h.core.saveVersion('/w/alpha/project.json/data.txt', { kind: 'save' });
    await h.core.saveVersion('/w/alpha/project.json/other.txt', { kind: 'save' });
    assert.deepEqual(blockedWarnings(h), [
      `${IDENTITY_PATH} is a folder of your project's history, so the storage folder has no project.json. Relocate Project can't find this history after the project moves.`,
    ]);
  });

  it('keeps the history folder and writes no identity file when it warns', async () => {
    const h = folderMode();
    h.fs.writeOutside('/w/alpha/project.json/data.txt', 'one');
    await h.core.saveVersion('/w/alpha/project.json/data.txt', { kind: 'save' });
    assert.equal(h.fs.isFile(IDENTITY_PATH), false);
    assert.deepEqual(await texts(h, '/w/alpha/project.json/data.txt'), ['one']);
  });

  it('does not warn for a root that has its project.json', async () => {
    const h = folderMode();
    h.fs.writeOutside('/w/alpha/src/main.ts', 'main');
    await h.core.saveVersion('/w/alpha/src/main.ts', { kind: 'save' });
    assert.deepEqual(blockedWarnings(h), []);
  });
});

describe('HistoryCore orphan roots: folders that are not history roots (HK-23)', () => {
  /** A folder of another tool whose project.json names a root that doesn't give the folder's name. */
  const OTHER_TOOL = `${DATA}/other-tool`;
  /** The right base name with a hash that isn't the hash of the root it names. */
  const WRONG_HASH = `${DATA}/else-00000000`;
  /** A name built from its own root, but that root is relative. */
  const RELATIVE = `${DATA}/${folderRootName('relative/path', path.posix)}`;

  function seed(h: Harness): void {
    h.fs.writeOutside(`${OTHER_TOOL}/project.json`, JSON.stringify({ name: 'tool', root: '/somewhere/else' }));
    h.fs.writeOutside(`${OTHER_TOOL}/settings.ini`, 'not history');
    h.fs.writeOutside(`${OTHER_TOOL}/cache/blob_${T1}.bin`, 'looks like a version');
    h.fs.writeOutside(`${WRONG_HASH}/project.json`, JSON.stringify({ name: 'else', root: '/somewhere/else' }));
    h.fs.writeOutside(`${WRONG_HASH}/a_${T1}.ts`, 'not ours either');
    h.fs.writeOutside(`${RELATIVE}/project.json`, JSON.stringify({ name: 'rel', root: 'relative/path' }));
    h.fs.writeOutside(`${RELATIVE}/b_${T1}.ts`, 'relative root');
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, identity(OLD));
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'genuine');
  }

  it('HK-23 lists only roots whose name comes from the absolute root their project.json names', async () => {
    const h = folderMode();
    seed(h);
    assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_ROOT, project: OLD }]);
  });

  for (const [label, root] of [
    ['a folder whose name is not built from its root', OTHER_TOOL],
    ['a folder whose hash is not the hash of its root', WRONG_HASH],
    ['a folder whose project.json names a relative root', RELATIVE],
  ] as const) {
    it(`HK-23 relocate refuses ${label} and leaves its contents in place`, async () => {
      const h = folderMode();
      seed(h);
      const before = h.fs.snapshot();
      await assert.rejects(h.core.relocate(root, ALPHA));
      assert.deepEqual(h.fs.snapshot(), before);
    });
  }

  it('HK-23 relocate checks the name again when project.json changed after the listing', async () => {
    const h = folderMode();
    seed(h);
    assert.ok((await h.core.orphanRoots()).some((orphan) => orphan.root === OLD_ROOT));
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify({ name: 'else', root: '/somewhere/else' }));
    const before = h.fs.snapshot();
    await assert.rejects(h.core.relocate(OLD_ROOT, ALPHA));
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('HK-23 still relocates a genuine orphan root', async () => {
    const h = folderMode();
    seed(h);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(await texts(h, '/w/alpha/src/main.ts'), ['genuine']);
    assert.equal(h.fs.isFolder(OLD_ROOT), false);
    assert.equal(h.fs.text(`${OTHER_TOOL}/settings.ini`), 'not history');
  });
});
