// HistoryCore edge cases that lose or mislabel data when they go wrong: case-only renames, failed writes, paths that
// must not move or delete, guarded calls, moves between volumes and folder trees too deep to read.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName, rootHash } from '../../../src/core/storage/layout';
import type { ProjectInfo } from '../../../src/model';
import { MAX_SIDECAR_BYTES } from '../../../src/core/storage/sidecar';
import { FakeFileSystem } from './fakeFileSystem';
import { assertReadStopsAt, growBeforeRead } from './growingFiles';
import { ALPHA, ALPHA_HASH, BETA, BETA_HASH, DATA, NOW_STAMP, harness, pathsOf, plain, sidecarText, utf8 } from './helpers';

const T1 = '20261201090000';
const T2 = '20261202090000';
const HIST = '/w/alpha/.history';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });
const SRC = '/w/alpha/src/main.ts';
const V_NOW = `${HIST}/src/main_${NOW_STAMP}.ts`;

describe('HistoryCore.moveHistory: names that differ only in case', () => {
  it('renames the history folder of a folder renamed from Src to src, keeping every version and sidecar', async () => {
    const h = harness({ fs: new FakeFileSystem({ caseInsensitive: true }) });
    h.fs.writeOutside(`${HIST}/Src/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`${HIST}/Src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${HIST}/Src/deep/util_${T2}.ts`, 'util');
    h.fs.mkdirOutside('/w/alpha/src');
    await h.core.moveHistory('/w/alpha/Src', '/w/alpha/src');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`src/deep/util_${T2}.ts`, `src/main_${T1}.ts`, `src/main_${T1}.ts.meta.json`]);
    assert.equal(h.fs.text(`${HIST}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
  });

  it('keeps the history of a file renamed from Case.ts to case.ts, with its sidecar', async () => {
    const h = harness({ fs: new FakeFileSystem({ caseInsensitive: true }) });
    h.fs.writeOutside(`${HIST}/src/Case_${T1}.ts`, 'one');
    h.fs.writeOutside(`${HIST}/src/Case_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${HIST}/src/Case_${T2}.ts`, 'two');
    h.fs.writeOutside('/w/alpha/src/case.ts', 'renamed');
    await h.core.moveHistory('/w/alpha/src/Case.ts', '/w/alpha/src/case.ts');
    assert.deepEqual(h.fs.relativeFiles(`${HIST}/src`), [`case_${T1}.ts`, `case_${T1}.ts.meta.json`, `case_${T2}.ts`]);
    assert.equal(h.fs.text(`${HIST}/src/case_${T1}.ts.meta.json`), CHECKPOINT);
  });

  it('keeps every root and _external when only the case of the storage folder changes', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '/data/History' }, fs: new FakeFileSystem({ caseInsensitive: true }) });
    h.fs.writeOutside(`/data/History/alpha-${ALPHA_HASH}/project.json`, '{}');
    h.fs.writeOutside(`/data/History/alpha-${ALPHA_HASH}/src/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`/data/History/alpha-${ALPHA_HASH}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`/data/History/_external/tmp/todo_${T1}.txt`, 'outside');
    h.settings = { ...h.settings, storageFolder: '/data/history' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`/data/history/alpha-${ALPHA_HASH}/src/main_${T1}.ts`), 'main');
    assert.equal(h.fs.text(`/data/history/alpha-${ALPHA_HASH}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`/data/history/_external/tmp/todo_${T1}.txt`), 'outside');
    assert.equal(h.fs.filePaths().length, 4);
    assert.deepEqual(
      (await h.core.listVersions('/w/alpha/src/main.ts')).map((v) => v.timestamp),
      [T1],
    );
  });

  it('keeps the history when a rename onto an existing alias leaves the old folder non-empty', async () => {
    const h = harness({ fs: new FakeFileSystem({ caseInsensitive: true }) });
    h.fs.writeOutside(`${HIST}/Src/main_${T1}.ts`, 'main');
    // Nothing renamed the history folder yet, and the source folder is there under the new case.
    h.fs.mkdirOutside('/w/alpha/src');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/Src');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`Src/main_${T1}.ts`]);
  });

  it('merges two folders that differ only in case on a case-sensitive disk, losing nothing', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/Src/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${HIST}/src/b_${T1}.ts`, 'b');
    h.fs.mkdirOutside('/w/alpha/src');
    await h.core.moveHistory('/w/alpha/Src', '/w/alpha/src');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`src/a_${T1}.ts`, `src/b_${T1}.ts`]);
  });
});

describe('HistoryCore.saveVersion: a write that fails', () => {
  it('puts the sidecar of the same-second version back when the rename fails', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'beforeRestore', content: utf8('new'), force: true }));
    assert.equal(h.fs.text(V_NOW), 'checkpoint');
    assert.equal(h.fs.text(`${V_NOW}.meta.json`), CHECKPOINT);
    assert.deepEqual(h.fs.filePaths(HIST).filter((p) => p.endsWith('.hk-tmp')), []);
  });

  it('puts the sidecar back when the temp file write fails', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    h.fs.failNext('writeFile', (call) => call.path.endsWith('.hk-tmp'));
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'disk', content: utf8('new'), force: true }));
    assert.equal(h.fs.text(`${V_NOW}.meta.json`), CHECKPOINT);
    assert.deepEqual(h.fs.filePaths(HIST), [V_NOW, `${V_NOW}.meta.json`]);
  });

  it('leaves no sidecar and no temp file when nothing was at the name before', async () => {
    const h = harness();
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'agent note', source: 'agent', content: utf8('new') }));
    assert.deepEqual(h.fs.filePaths(HIST), []);
  });

  it('does not let a later plain save pick up a sidecar a failed save left', async () => {
    const h = harness();
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'agent note', content: utf8('new') }));
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('plain') });
    assert.equal((await h.core.listVersions(SRC))[0]?.kind, 'save');
  });

  it('leaves no sidecar behind when a replaced same-second version is gone because the rename failed after deleting it', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    h.fs.failRenameAfterDeletingTarget((call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'beforeRestore', content: utf8('new'), force: true }));
    assert.deepEqual(h.fs.filePaths(HIST), []);
  });

  it('leaves no old sidecar behind for a version without one when the rename failed after deleting the old version', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    h.fs.failRenameAfterDeletingTarget((call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'save', content: utf8('plain'), force: true }));
    assert.deepEqual(h.fs.filePaths(HIST), []);
  });

  it('keeps the old sidecar of a version that still exists when the rename fails', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'save', content: utf8('plain'), force: true }));
    assert.equal(h.fs.text(`${V_NOW}.meta.json`), CHECKPOINT);
  });

  it('puts the old sidecar back when a checkpoint that replaces its version fails at the rename', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'new note', content: utf8('new'), force: true }));
    assert.equal(h.fs.text(V_NOW), 'checkpoint');
    assert.equal(h.fs.text(`${V_NOW}.meta.json`), CHECKPOINT);
  });

  it('HK-38: reads the old sidecar only up to 64 KiB and one byte more, and leaves the default label when it grew past that and the rename fails', async () => {
    const h = harness();
    const sidecar = `${V_NOW}.meta.json`;
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(sidecar, CHECKPOINT);
    const grown = sidecarText({ kind: 'checkpoint', note: 'x'.repeat(MAX_SIDECAR_BYTES) });
    const growth = growBeforeRead(h.fs, (filePath) => filePath === sidecar, grown);
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'new note', content: utf8('new'), force: true }));
    assert.equal(growth.grownPath(), sidecar, 'setup: the old sidecar was never read');
    assertReadStopsAt(h.fs, sidecar, MAX_SIDECAR_BYTES + 1);
    assert.equal(h.fs.text(V_NOW), 'checkpoint');
    assert.equal(h.fs.isFile(sidecar), false, 'a sidecar was put back that is too large to be read as a label');
    assert.equal((await h.core.listVersions(SRC))[0]?.kind, 'save');
  });

  it('clears an orphan sidecar at the name of a plain save', async () => {
    const h = harness();
    h.fs.writeOutside(`${V_NOW}.meta.json`, CHECKPOINT);
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('plain') });
    assert.deepEqual(h.fs.filePaths(HIST), [V_NOW]);
  });
});

describe('HistoryCore: paths that must not move, list or delete', () => {
  it('moves nothing into a .history folder', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'one');
    h.fs.writeOutside(`${HIST}/inside.ts`, 'x');
    const before = h.fs.snapshot();
    await h.core.moveHistory(SRC, `${HIST}/inside.ts`);
    await h.core.moveHistory('/w/alpha/src', HIST);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.writeCalls(), []);
    assert.deepEqual(h.changes, []);
  });

  it('moves nothing from or to the root of a project', async () => {
    const h = harness();
    h.fs.writeOutside('/w/alpha/alpha_20261201090000', 'a file named like the folder');
    const before = h.fs.snapshot();
    await h.core.moveHistory('/w/alpha', '/w/alpha-renamed');
    await h.core.moveHistory('/w/other', '/w/beta');
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.writeCalls(), []);
    assert.deepEqual(h.changes, []);
  });

  for (const settings of [{}, { storageMode: 'folder' as const, storageFolder: DATA }]) {
    it(`saves nothing for the root of a project in ${settings.storageMode ?? 'project'} mode`, async () => {
      const h = harness({ settings });
      const outcome = await h.core.saveVersion('/w/alpha', { kind: 'checkpoint', content: utf8('x') });
      assert.deepEqual(outcome, { saved: false, reason: 'missing' });
      assert.deepEqual(h.fs.filePaths(), []);
      assert.deepEqual(h.changes, []);
    });
  }

  it('lists no versions for the root of a project', async () => {
    const h = harness();
    h.fs.writeOutside('/w/alpha/alpha_20261201090000', 'a file named like the folder');
    assert.deepEqual(await h.core.listVersions('/w/alpha'), []);
  });

  it('deletes no history for the root of a project', async () => {
    const h = harness();
    h.fs.writeOutside('/w/alpha/alpha_20261201090000', 'a file named like the folder');
    assert.equal(await h.core.deleteFileHistory('/w/alpha'), 0);
    assert.equal(h.fs.isFile('/w/alpha/alpha_20261201090000'), true);
  });
});

describe('HistoryCore: guarded calls', () => {
  // A store's folder name comes from the root its project.json names (HK-23), so the orphan's name is built from it.
  const OLD_ROOT = `${DATA}/${folderRootName('/w/old', path.posix)}`;

  it('relocate rejects in project mode and changes nothing', async () => {
    const h = harness({ settings: { storageFolder: DATA } });
    h.fs.writeOutside(`${OLD_ROOT}/a_${T1}.ts`, 'a');
    const before = h.fs.snapshot();
    await assert.rejects(h.core.relocate(OLD_ROOT, ALPHA), /relocate/i);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.changes, []);
  });

  for (const [label, oldRoot] of [
    ['_external', `${DATA}/_external`],
    ['a folder deeper in the storage folder', `${OLD_ROOT}/src`],
    ['the storage folder itself', DATA],
    ['a folder outside the storage folder', '/w/beta'],
    ['an open project', '/w/alpha'],
  ] as const) {
    it(`relocate rejects ${label} in folder mode and changes nothing`, async () => {
      const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
      h.fs.writeOutside(`${DATA}/_external/a_${T1}.ts`, 'a');
      h.fs.writeOutside(`${OLD_ROOT}/src/a_${T1}.ts`, 'a');
      h.fs.writeOutside('/w/beta/b.ts', 'b');
      const before = h.fs.snapshot();
      await assert.rejects(h.core.relocate(oldRoot, ALPHA));
      assert.deepEqual(h.fs.snapshot(), before);
    });
  }

  describe('relocate and the storage root of an open project', () => {
    const BETA_ROOT = `${DATA}/beta-${BETA_HASH}`;
    const folderHarness = () => harness({ settings: { storageMode: 'folder', storageFolder: DATA } });

    it('rejects the storage root of an open project and changes nothing', async () => {
      const h = folderHarness();
      h.fs.writeOutside(`${BETA_ROOT}/b_${T1}.ts`, 'beta history');
      const before = h.fs.snapshot();
      await assert.rejects(h.core.relocate(BETA_ROOT, ALPHA), /relocate/i);
      assert.deepEqual(h.fs.snapshot(), before);
      assert.deepEqual(h.changes, []);
    });

    it('rejects the storage root of an open project whose project.json names another project', async () => {
      const h = folderHarness();
      h.fs.writeOutside(`${BETA_ROOT}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }));
      h.fs.writeOutside(`${BETA_ROOT}/b_${T1}.ts`, 'beta history');
      const before = h.fs.snapshot();
      await assert.rejects(h.core.relocate(BETA_ROOT, ALPHA), /relocate/i);
      assert.deepEqual(h.fs.snapshot(), before);
    });

    it('rejects a folder without project.json and changes nothing', async () => {
      const h = folderHarness();
      h.fs.writeOutside(`${OLD_ROOT}/a_${T1}.ts`, 'a');
      const before = h.fs.snapshot();
      await assert.rejects(h.core.relocate(OLD_ROOT, ALPHA), /relocate/i);
      assert.deepEqual(h.fs.snapshot(), before);
    });

    it('rejects a folder whose project.json names an open project and changes nothing', async () => {
      const h = folderHarness();
      h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify(BETA));
      h.fs.writeOutside(`${OLD_ROOT}/a_${T1}.ts`, 'a');
      const before = h.fs.snapshot();
      await assert.rejects(h.core.relocate(OLD_ROOT, ALPHA), /relocate/i);
      assert.deepEqual(h.fs.snapshot(), before);
    });

    it('accepts every root orphanRoots lists, and no other', async () => {
      const h = folderHarness();
      h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }));
      h.fs.writeOutside(`${OLD_ROOT}/a_${T1}.ts`, 'a');
      h.fs.writeOutside(`${BETA_ROOT}/project.json`, JSON.stringify({ name: 'stale', root: '/w/stale' }));
      h.fs.writeOutside(`${DATA}/plain-22222222/a_${T1}.ts`, 'no project.json');
      h.fs.writeOutside(`${DATA}/open-33333333/project.json`, JSON.stringify(BETA));
      assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_ROOT, project: { name: 'old', root: '/w/old' } }]);
      for (const root of [BETA_ROOT, `${DATA}/plain-22222222`, `${DATA}/open-33333333`]) {
        await assert.rejects(h.core.relocate(root, ALPHA), /relocate/i, root);
      }
      await h.core.relocate(OLD_ROOT, { name: 'old', root: '/w/old' });
    });
  });

  it('deleteVersions skips a version that is not in a storage folder', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'the source');
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'one');
    const [stored] = await h.core.listVersions(SRC);
    assert.ok(stored);
    const stray = { ...stored, versionPath: SRC };
    await h.core.deleteVersions([stray, stored]);
    assert.equal(h.fs.text(SRC), 'the source');
    assert.equal(h.fs.isFile(stored.versionPath), false);
    assert.equal(h.log.warnings.length, 1);
  });
});

describe('HistoryCore: moves between volumes, where a rename fails', () => {
  const OTHER: ProjectInfo = { name: 'beta', root: '/vol2/beta' };
  const LEFT: ProjectInfo = { name: 'alpha', root: '/vol1/alpha' };

  function crossVolumeHarness(settings = {}) {
    return harness({ projects: [LEFT, OTHER], settings, fs: new FakeFileSystem({ volumes: ['/vol1', '/vol2'] }) });
  }

  it('moves the history of a file to a project on another volume by copying it', async () => {
    const h = crossVolumeHarness();
    h.fs.writeOutside(`/vol1/alpha/.history/src/main_${T1}.ts`, 'one');
    h.fs.writeOutside(`/vol1/alpha/.history/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside('/vol2/beta/src/main.ts', 'moved');
    await h.core.moveHistory('/vol1/alpha/src/main.ts', '/vol2/beta/src/main.ts');
    assert.equal(h.fs.text(`/vol2/beta/.history/src/main_${T1}.ts`), 'one');
    assert.equal(h.fs.text(`/vol2/beta/.history/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.isFile(`/vol1/alpha/.history/src/main_${T1}.ts`), false);
    assert.equal(h.fs.isFile(`/vol1/alpha/.history/src/main_${T1}.ts.meta.json`), false);
  });

  it('moves the history of a folder to a project on another volume entry by entry', async () => {
    const h = crossVolumeHarness();
    h.fs.writeOutside(`/vol1/alpha/.history/src/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`/vol1/alpha/.history/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`/vol1/alpha/.history/src/deep/er/util_${T2}.ts`, 'util');
    h.fs.mkdirOutside('/vol2/beta/imported');
    await h.core.moveHistory('/vol1/alpha/src', '/vol2/beta/imported');
    assert.deepEqual(h.fs.relativeFiles('/vol2/beta/.history'), [`imported/deep/er/util_${T2}.ts`, `imported/main_${T1}.ts`, `imported/main_${T1}.ts.meta.json`]);
    assert.deepEqual(h.fs.filePaths('/vol1/alpha/.history'), []);
    assert.equal(h.fs.isFolder('/vol1/alpha/.history/src'), false);
  });

  it('moves every root and _external to a storage folder on another volume', async () => {
    const h = crossVolumeHarness({ storageMode: 'folder', storageFolder: '/vol1/store' });
    const alphaRoot = `alpha-${rootHash(LEFT.root)}`;
    h.fs.writeOutside(`/vol1/store/${alphaRoot}/project.json`, '{}');
    h.fs.writeOutside(`/vol1/store/${alphaRoot}/src/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`/vol1/store/${alphaRoot}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`/vol1/store/_external/tmp/todo_${T1}.txt`, 'outside');
    h.settings = { ...h.settings, storageFolder: '/vol2/store' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`/vol2/store/${alphaRoot}/src/main_${T1}.ts`), 'main');
    assert.equal(h.fs.text(`/vol2/store/${alphaRoot}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`/vol2/store/_external/tmp/todo_${T1}.txt`), 'outside');
    assert.deepEqual(h.fs.filePaths('/vol1/store'), []);
  });

  it('merges into a folder that exists on the other volume, leaving a clashing version where it was (HK-06)', async () => {
    const h = crossVolumeHarness();
    h.fs.writeOutside(`/vol1/alpha/.history/src/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`/vol1/alpha/.history/src/c_${T1}.ts`, 'carried');
    h.fs.writeOutside(`/vol2/beta/.history/imported/a_${T1}.ts`, 'was there');
    h.fs.writeOutside(`/vol2/beta/.history/imported/b_${T1}.ts`, 'kept');
    h.fs.mkdirOutside('/vol2/beta/imported');
    await h.core.moveHistory('/vol1/alpha/src', '/vol2/beta/imported');
    assert.equal(h.fs.text(`/vol2/beta/.history/imported/a_${T1}.ts`), 'was there');
    assert.equal(h.fs.text(`/vol1/alpha/.history/src/a_${T1}.ts`), 'moved');
    assert.equal(h.fs.text(`/vol2/beta/.history/imported/b_${T1}.ts`), 'kept');
    assert.equal(h.fs.text(`/vol2/beta/.history/imported/c_${T1}.ts`), 'carried');
  });
});

describe('HistoryCore.listFiles: a folder tree that is too deep', () => {
  const deepPath = (levels: number): string => `${HIST}/${Array.from({ length: levels }, () => 'd').join('/')}`;

  it('reads a tree 20 levels deep', async () => {
    const h = harness();
    h.fs.writeOutside(`${deepPath(20)}/a_${T1}.ts`, 'a');
    assert.equal((await h.core.listFiles(ALPHA)).length, 1);
    assert.deepEqual(h.log.warnings, []);
  });

  it('stops below 64 levels with one warning, however many branches reach the cap', async () => {
    const h = harness();
    h.fs.writeOutside(`${deepPath(70)}/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${deepPath(30)}/x/${Array.from({ length: 50 }, () => 'e').join('/')}/b_${T1}.ts`, 'b');
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'main');
    const files = await h.core.listFiles(ALPHA);
    assert.deepEqual(pathsOf(files.flatMap((file) => file.versions)), [`${HIST}/src/main_${T1}.ts`]);
    assert.equal(h.log.warnings.length, 1, JSON.stringify(h.log.warnings));
  });
});
