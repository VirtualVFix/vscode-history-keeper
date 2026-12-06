// HistoryCore.moveHistory over the fake disk: renamed files and folders, sidecars, clashes, other projects and `_external`.
import * as assert from 'node:assert/strict';
import { ALPHA_HASH, DATA, FALLBACK, harness, plain, sidecarText, type Harness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const HIST = '/w/alpha/.history';
const DIR = `${HIST}/src`;
const T1 = '20261201090000';
const T2 = '20261202090000';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

/** Two versions of main.ts, the first with a checkpoint sidecar, plus a neighbour that must not move. */
function seedMain(h: Harness): void {
  h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'one');
  h.fs.writeOutside(`${DIR}/main_${T1}.ts.meta.json`, CHECKPOINT);
  h.fs.writeOutside(`${DIR}/main_${T2}.ts`, 'two');
  h.fs.writeOutside(`${DIR}/main.test_${T1}.ts`, 'neighbour');
}

describe('HistoryCore.moveHistory: a file', () => {
  it('renames every version to the new name, sidecars included', async () => {
    const h = harness();
    seedMain(h);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`app_${T1}.ts`, `app_${T1}.ts.meta.json`, `app_${T2}.ts`, `main.test_${T1}.ts`]);
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts`), 'one');
    assert.equal(h.fs.text(`${DIR}/app_${T2}.ts`), 'two');
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts.meta.json`), CHECKPOINT);
  });

  it('lists the versions under the new path afterwards', async () => {
    const h = harness();
    seedMain(h);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    const versions = await h.core.listVersions('/w/alpha/src/app.ts');
    assert.deepEqual(
      versions.map((v) => [v.timestamp, v.kind, v.note]),
      [
        [T2, 'save', undefined],
        [T1, 'checkpoint', 'before refactor'],
      ],
    );
    assert.deepEqual(await h.core.listVersions(SRC), []);
  });

  it('takes the new extension', async () => {
    const h = harness();
    seedMain(h);
    h.fs.writeOutside('/w/alpha/src/main.js', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/main.js');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`main.test_${T1}.ts`, `main_${T1}.js`, `main_${T1}.js.meta.json`, `main_${T2}.js`]);
  });

  it('moves to another folder and removes the emptied old folder', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'one');
    h.fs.writeOutside('/w/alpha/lib/core/main.ts', 'moved');
    await h.core.moveHistory(SRC, '/w/alpha/lib/core/main.ts');
    assert.deepEqual(h.fs.filePaths(HIST), [`${HIST}/lib/core/main_${T1}.ts`]);
    assert.equal(h.fs.isFolder(DIR), false);
  });

  it('moves a dotfile to a name without extension', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/.env_${T1}.local`, 'x');
    h.fs.writeOutside('/w/alpha/ENV', 'renamed');
    await h.core.moveHistory('/w/alpha/.env.local', '/w/alpha/ENV');
    assert.deepEqual(h.fs.filePaths(HIST), [`${HIST}/ENV_${T1}`]);
  });

  it('moves the history when nothing is at the new path yet', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'one');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`app_${T1}.ts`]);
  });

  it('HK-06 leaves a clashing version without a sidecar where it is and keeps the destination version and its label', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/app_${T1}.ts`, 'was there');
    h.fs.writeOutside(`${DIR}/app_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`app_${T1}.ts`, `app_${T1}.ts.meta.json`, `main_${T1}.ts`]);
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts`), 'was there');
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${DIR}/main_${T1}.ts`), 'moved');
  });

  it('HK-06 leaves a clashing version with its sidecar where it is and keeps the destination sidecar', async () => {
    const h = harness();
    const moved = sidecarText({ kind: 'disk' });
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/main_${T1}.ts.meta.json`, moved);
    h.fs.writeOutside(`${DIR}/app_${T1}.ts`, 'was there');
    h.fs.writeOutside(`${DIR}/app_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts`), 'was there');
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${DIR}/main_${T1}.ts`), 'moved');
    assert.equal(h.fs.text(`${DIR}/main_${T1}.ts.meta.json`), moved);
  });

  it('keeps versions of the new name that do not clash', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/app_${T2}.ts`, 'older app');
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`app_${T1}.ts`, `app_${T2}.ts`]);
  });

  it('moves into another project', async () => {
    const h = harness();
    seedMain(h);
    h.fs.writeOutside('/w/beta/src/main.ts', 'moved');
    await h.core.moveHistory(SRC, '/w/beta/src/main.ts');
    assert.deepEqual(h.fs.relativeFiles('/w/beta/.history'), [`src/main_${T1}.ts`, `src/main_${T1}.ts.meta.json`, `src/main_${T2}.ts`]);
    assert.deepEqual(h.fs.relativeFiles(DIR), [`main.test_${T1}.ts`]);
  });

  it('moves a file that left every project into _external', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'one');
    h.fs.writeOutside('/tmp/main.ts', 'moved');
    await h.core.moveHistory(SRC, '/tmp/main.ts');
    assert.deepEqual(h.fs.filePaths(`${FALLBACK}/_external`), [`${FALLBACK}/_external/tmp/main_${T1}.ts`]);
    assert.deepEqual(h.fs.filePaths(HIST), []);
  });

  it('moves a file from _external into a project', async () => {
    const h = harness();
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/notes/todo_${T1}.txt`, 'x');
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/notes/todo_${T1}.txt.meta.json`, CHECKPOINT);
    h.fs.writeOutside('/w/alpha/todo.txt', 'moved in');
    await h.core.moveHistory('/tmp/notes/todo.txt', '/w/alpha/todo.txt');
    assert.deepEqual(h.fs.filePaths(HIST), [`${HIST}/todo_${T1}.txt`, `${HIST}/todo_${T1}.txt.meta.json`]);
    assert.deepEqual(h.fs.filePaths(`${FALLBACK}/_external`), []);
  });

  it('moves inside a folder mode root', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    h.fs.writeOutside(`${root}/src/main_${T1}.ts`, 'one');
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(h.fs.relativeFiles(`${root}/src`), [`app_${T1}.ts`]);
  });

  it('reports the old and the new path', async () => {
    const h = harness();
    seedMain(h);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(plain(h.changes), [{ sourcePaths: [SRC, '/w/alpha/src/app.ts'] }]);
  });

  it('does nothing when the old path is inside storage', async () => {
    const h = harness();
    seedMain(h);
    const before = h.fs.snapshot();
    await h.core.moveHistory(`${DIR}/main_${T1}.ts`, `${DIR}/x_${T1}.ts`);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.writeCalls(), []);
    assert.deepEqual(h.changes, []);
  });

  it('does nothing when the old and new path are the same', async () => {
    const h = harness();
    seedMain(h);
    h.fs.writeOutside(SRC, 'here');
    const before = h.fs.snapshot();
    await h.core.moveHistory(SRC, SRC);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(h.fs.writeCalls(), []);
    assert.deepEqual(h.changes, []);
  });
});

describe('HistoryCore.moveHistory: a folder', () => {
  /** History of /w/alpha/src with a nested folder and a sidecar. */
  function seedSrc(h: Harness): void {
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'main');
    h.fs.writeOutside(`${DIR}/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${DIR}/deep/er/util_${T2}.ts`, 'util');
    h.fs.mkdirOutside('/w/alpha/lib');
  }

  it('moves the folder history with nested folders and sidecars', async () => {
    const h = harness();
    seedSrc(h);
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`lib/deep/er/util_${T2}.ts`, `lib/main_${T1}.ts`, `lib/main_${T1}.ts.meta.json`]);
    assert.equal(h.fs.text(`${HIST}/lib/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.isFolder(DIR), false);
  });

  it('merges into a folder that already has history', async () => {
    const h = harness();
    seedSrc(h);
    h.fs.writeOutside(`${HIST}/lib/old_${T1}.ts`, 'old');
    h.fs.writeOutside(`${HIST}/lib/deep/other_${T1}.ts`, 'other');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.deepEqual(h.fs.relativeFiles(HIST), [
      `lib/deep/er/util_${T2}.ts`,
      `lib/deep/other_${T1}.ts`,
      `lib/main_${T1}.ts`,
      `lib/main_${T1}.ts.meta.json`,
      `lib/old_${T1}.ts`,
    ]);
    assert.equal(h.fs.isFolder(DIR), false);
  });

  it('HK-06 keeps the version that was there and leaves the clashing moved one in the old folder inside a merged folder', async () => {
    const h = harness();
    seedSrc(h);
    h.fs.writeOutside(`${HIST}/lib/deep/er/util_${T2}.ts`, 'was there');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.text(`${HIST}/lib/deep/er/util_${T2}.ts`), 'was there');
    assert.equal(h.fs.text(`${HIST}/src/deep/er/util_${T2}.ts`), 'util');
  });

  it('keeps a dotted folder name whole', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/pkg.old/a_${T1}.ts`, 'a');
    h.fs.mkdirOutside('/w/alpha/pkg.new');
    await h.core.moveHistory('/w/alpha/pkg.old', '/w/alpha/pkg.new');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`pkg.new/a_${T1}.ts`]);
  });

  it('moves a folder into a subfolder of another folder', async () => {
    const h = harness();
    seedSrc(h);
    h.fs.mkdirOutside('/w/alpha/packages/core/src');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/packages/core/src');
    assert.deepEqual(h.fs.relativeFiles(HIST), [
      `packages/core/src/deep/er/util_${T2}.ts`,
      `packages/core/src/main_${T1}.ts`,
      `packages/core/src/main_${T1}.ts.meta.json`,
    ]);
  });

  it('moves a folder history into another project', async () => {
    const h = harness();
    seedSrc(h);
    h.fs.mkdirOutside('/w/beta/imported');
    await h.core.moveHistory('/w/alpha/src', '/w/beta/imported');
    assert.deepEqual(h.fs.relativeFiles('/w/beta/.history'), [`imported/deep/er/util_${T2}.ts`, `imported/main_${T1}.ts`, `imported/main_${T1}.ts.meta.json`]);
    assert.deepEqual(h.fs.filePaths(HIST), []);
  });

  it('moves a folder history out to _external', async () => {
    const h = harness();
    seedSrc(h);
    h.fs.mkdirOutside('/tmp/src');
    await h.core.moveHistory('/w/alpha/src', '/tmp/src');
    assert.deepEqual(h.fs.relativeFiles(`${FALLBACK}/_external`), [`tmp/src/deep/er/util_${T2}.ts`, `tmp/src/main_${T1}.ts`, `tmp/src/main_${T1}.ts.meta.json`]);
  });

  it('moves a folder history when nothing is at the new path yet', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'main');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`lib/main_${T1}.ts`]);
  });

  it('reports one change without paths', async () => {
    const h = harness();
    seedSrc(h);
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.deepEqual(plain(h.changes), [{}]);
  });
});

describe('HistoryCore.moveHistory: names where a file and a folder clash', () => {
  const NAMED_LIKE_VERSION = `notes_${T1}.md`;

  it('keeps the version file of notes.md when a folder moves to a folder named like that version', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/${NAMED_LIKE_VERSION}`, 'notes history');
    h.fs.writeOutside(`${HIST}/${NAMED_LIKE_VERSION}.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${HIST}/x/a_${T1}.ts`, 'a');
    h.fs.mkdirOutside(`/w/alpha/${NAMED_LIKE_VERSION}`);
    await h.core.moveHistory('/w/alpha/x', `/w/alpha/${NAMED_LIKE_VERSION}`);
    assert.equal(h.fs.text(`${HIST}/${NAMED_LIKE_VERSION}`), 'notes history');
    assert.equal(h.fs.text(`${HIST}/${NAMED_LIKE_VERSION}.meta.json`), CHECKPOINT);
    assert.equal((await h.core.listVersions('/w/alpha/notes.md')).length, 1);
  });

  it('leaves the source history where it is, with one warning, when a folder clashes with a version file', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/${NAMED_LIKE_VERSION}`, 'notes history');
    h.fs.writeOutside(`${HIST}/x/a_${T1}.ts`, 'a');
    h.fs.mkdirOutside(`/w/alpha/${NAMED_LIKE_VERSION}`);
    await h.core.moveHistory('/w/alpha/x', `/w/alpha/${NAMED_LIKE_VERSION}`);
    assert.equal(h.fs.text(`${HIST}/x/a_${T1}.ts`), 'a');
    assert.equal(h.log.warnings.length, 1);
  });

  it('keeps a whole history folder when a version file of the same name moves onto it', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/x/${NAMED_LIKE_VERSION}`, 'notes history');
    h.fs.writeOutside(`${HIST}/y/${NAMED_LIKE_VERSION}/inner_${T2}.ts`, 'the history of a folder');
    h.fs.mkdirOutside('/w/alpha/y');
    await h.core.moveHistory('/w/alpha/x', '/w/alpha/y');
    assert.equal(h.fs.text(`${HIST}/y/${NAMED_LIKE_VERSION}/inner_${T2}.ts`), 'the history of a folder');
    assert.equal(h.fs.text(`${HIST}/x/${NAMED_LIKE_VERSION}`), 'notes history');
    assert.equal(h.log.warnings.length, 1);
  });

  it('keeps the sidecar of a version that stays behind with that version', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/x/${NAMED_LIKE_VERSION}`, 'notes history');
    h.fs.writeOutside(`${HIST}/x/${NAMED_LIKE_VERSION}.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${HIST}/y/${NAMED_LIKE_VERSION}/inner_${T2}.ts`, 'the history of a folder');
    h.fs.mkdirOutside('/w/alpha/y');
    await h.core.moveHistory('/w/alpha/x', '/w/alpha/y');
    assert.equal(h.fs.text(`${HIST}/x/${NAMED_LIKE_VERSION}.meta.json`), CHECKPOINT);
    assert.equal(h.fs.isFile(`${HIST}/y/${NAMED_LIKE_VERSION}.meta.json`), false, 'no orphan sidecar in the destination');
    assert.equal(h.log.warnings.length, 1);
  });

  it('keeps the history of a folder named like the new version of a file that moves', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/main_${T1}.ts`, 'one');
    h.fs.writeOutside(`${DIR}/app_${T1}.ts/inner_${T2}.ts`, 'the history of a folder');
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.equal(h.fs.text(`${DIR}/app_${T1}.ts/inner_${T2}.ts`), 'the history of a folder');
    assert.equal(h.fs.text(`${DIR}/main_${T1}.ts`), 'one');
    assert.equal(h.log.warnings.length, 1);
  });
});

describe('HistoryCore.moveHistory: a folder where a sidecar would go', () => {
  it('leaves a version with its sidecar when the new sidecar name is a folder', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/a_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${DIR}/b_${T1}.ts.meta.json/inner_${T2}.ts`, 'the history of a folder');
    h.fs.writeOutside('/w/alpha/src/b.ts', 'renamed');
    await h.core.moveHistory('/w/alpha/src/a.ts', '/w/alpha/src/b.ts');
    assert.equal(h.fs.text(`${DIR}/a_${T1}.ts`), 'moved');
    assert.equal(h.fs.text(`${DIR}/a_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts.meta.json/inner_${T2}.ts`), 'the history of a folder');
    assert.equal(h.log.warnings.length, 1);
  });

  it('leaves a version without a sidecar where it is when the new sidecar name is a folder', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/b_${T1}.ts.meta.json/inner_${T2}.ts`, 'the history of a folder');
    h.fs.writeOutside('/w/alpha/src/b.ts', 'renamed');
    await h.core.moveHistory('/w/alpha/src/a.ts', '/w/alpha/src/b.ts');
    assert.equal(h.fs.text(`${DIR}/a_${T1}.ts`), 'moved');
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts.meta.json/inner_${T2}.ts`), 'the history of a folder');
    assert.equal(h.log.warnings.length, 1);
  });

  it('keeps a folder named like the sidecar of a version that a folder merge moves without one', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/x/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${HIST}/y/a_${T1}.ts.meta.json/inner_${T2}.ts`, 'the history of a folder');
    h.fs.mkdirOutside('/w/alpha/y');
    await h.core.moveHistory('/w/alpha/x', '/w/alpha/y');
    assert.equal(h.fs.text(`${HIST}/y/a_${T1}.ts`), 'moved');
    assert.equal(h.fs.text(`${HIST}/y/a_${T1}.ts.meta.json/inner_${T2}.ts`), 'the history of a folder');
  });
});

describe('HistoryCore.moveHistory: a clash where a move would fail', () => {
  const LABEL = sidecarText({ kind: 'checkpoint', note: 'label' });

  it('HK-06 never tries to move a clashing version of a file, so the label at the new name survives', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/b_${T1}.ts`, 'kept');
    h.fs.writeOutside(`${DIR}/b_${T1}.ts.meta.json`, LABEL);
    h.fs.writeOutside('/w/alpha/src/b.ts', 'renamed');
    h.fs.failNext('rename', (call) => call.path === `${DIR}/a_${T1}.ts`);
    h.fs.failNext('readFile', (call) => call.path === `${DIR}/a_${T1}.ts`);
    await h.core.moveHistory('/w/alpha/src/a.ts', '/w/alpha/src/b.ts');
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts`), 'kept');
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts.meta.json`), LABEL);
    assert.equal(h.fs.text(`${DIR}/a_${T1}.ts`), 'moved');
  });

  it('HK-06 never tries to move a clashing version of a folder merge, so the label at the new name survives', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${HIST}/lib/a_${T1}.ts`, 'kept');
    h.fs.writeOutside(`${HIST}/lib/a_${T1}.ts.meta.json`, LABEL);
    h.fs.mkdirOutside('/w/alpha/lib');
    h.fs.failNext('rename', (call) => call.path === `${HIST}/src/a_${T1}.ts`);
    h.fs.failNext('readFile', (call) => call.path === `${HIST}/src/a_${T1}.ts`);
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.text(`${HIST}/lib/a_${T1}.ts`), 'kept');
    assert.equal(h.fs.text(`${HIST}/lib/a_${T1}.ts.meta.json`), LABEL);
    assert.equal(h.fs.text(`${HIST}/src/a_${T1}.ts`), 'moved');
  });

  it('HK-06 keeps the label of the version at the new name and leaves a clashing version without a sidecar where it is', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/b_${T1}.ts`, 'replaced');
    h.fs.writeOutside(`${DIR}/b_${T1}.ts.meta.json`, LABEL);
    h.fs.writeOutside('/w/alpha/src/b.ts', 'renamed');
    await h.core.moveHistory('/w/alpha/src/a.ts', '/w/alpha/src/b.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`a_${T1}.ts`, `b_${T1}.ts`, `b_${T1}.ts.meta.json`]);
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts`), 'replaced');
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts.meta.json`), LABEL);
  });

  it('HK-06 keeps the sidecar at the new name and the moved version with its own sidecar when versions clash', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/a_${T1}.ts`, 'moved');
    h.fs.writeOutside(`${DIR}/a_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${DIR}/b_${T1}.ts`, 'replaced');
    h.fs.writeOutside(`${DIR}/b_${T1}.ts.meta.json`, LABEL);
    h.fs.writeOutside('/w/alpha/src/b.ts', 'renamed');
    await h.core.moveHistory('/w/alpha/src/a.ts', '/w/alpha/src/b.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`a_${T1}.ts`, `a_${T1}.ts.meta.json`, `b_${T1}.ts`, `b_${T1}.ts.meta.json`]);
    assert.equal(h.fs.text(`${DIR}/b_${T1}.ts.meta.json`), LABEL);
    assert.equal(h.fs.text(`${DIR}/a_${T1}.ts.meta.json`), CHECKPOINT);
  });
});
