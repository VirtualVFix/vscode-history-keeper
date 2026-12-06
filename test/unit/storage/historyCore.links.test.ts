// HistoryCore with symbolic links in the storage folders: a folder reached under two paths, and links inside a root.
import * as assert from 'node:assert/strict';
import { FakeFileSystem } from './fakeFileSystem';
import { ALPHA, ALPHA_HASH, harness, sidecarText, type Harness } from './helpers';

const T1 = '20261201090000';
const T2 = '20261202090000';
const T3 = '20261203090000';
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });
const HIST = '/w/alpha/.history';
const ALPHA_ROOT = `/real/alpha-${ALPHA_HASH}`;

describe('FakeFileSystem: links and renames, as the VS Code adapter behaves', () => {
  it('deletes the target of a rename onto a path that reaches the source through a link', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/a.txt', 'a');
    fs.symlink('/link', '/real');
    await assert.rejects(fs.rename('/real/a.txt', '/link/a.txt'), /ENOENT/);
    assert.equal(fs.isFile('/real/a.txt'), false);
  });

  it('replaces a file at the target by deleting it first', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    fs.writeOutside('/d/b.txt', 'b');
    await fs.rename('/d/a.txt', '/d/b.txt');
    assert.deepEqual(fs.snapshot(), { '/d/b.txt': 'a' });
  });

  it('keeps the source when two paths differ only in case, as on a case-insensitive disk', async () => {
    const fs = new FakeFileSystem({ caseInsensitive: true });
    fs.writeOutside('/d/Case.txt', 'a');
    await fs.rename('/d/Case.txt', '/d/case.txt');
    assert.deepEqual(fs.snapshot(), { '/d/case.txt': 'a' });
  });

  it('reports a link as a symlink in a listing, and a path through it as the folder it points to', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/a.txt', 'a');
    fs.symlink('/d/link', '/real');
    assert.deepEqual(await fs.readDirectory('/d'), [['link', 'symlink']]);
    assert.deepEqual(await fs.readDirectory('/d/link'), [['a.txt', 'file']]);
    assert.equal((await fs.stat('/d/link'))?.type, 'directory');
    assert.equal(await fs.realPath('/d/link/new/b.txt'), '/real/new/b.txt');
  });

  it('renames and deletes a link itself, not what it points to', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/a.txt', 'a');
    fs.symlink('/d/link', '/real');
    await fs.rename('/d/link', '/e/moved');
    assert.equal(fs.linkTarget('/e/moved'), '/real');
    assert.equal(fs.linkTarget('/d/link'), undefined);
    // A link to a folder goes as the link, whatever the folder holds.
    await fs.deleteEmptyFolder('/e/moved');
    assert.equal(fs.linkTarget('/e/moved'), undefined);
    assert.equal(fs.text('/real/a.txt'), 'a');
  });
});

describe('HistoryCore.applyStorageSettings: a storage folder switched to a link to itself', () => {
  /** Folder mode history in /real, and /link pointing at it. */
  function linkedHarness(): Harness {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '/real' } });
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'alpha main');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`/real/_external/tmp/todo_${T1}.txt`, 'outside');
    h.fs.symlink('/link', '/real');
    return h;
  }

  it('keeps every version, sidecar and project.json', async () => {
    const h = linkedHarness();
    const before = h.fs.snapshot();
    h.settings = { ...h.settings, storageFolder: '/link' };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('switches the target to the link', async () => {
    const h = linkedHarness();
    h.settings = { ...h.settings, storageFolder: '/link' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.core.target.folder, '/link');
    assert.equal((await h.core.listVersions('/w/alpha/src/main.ts')).length, 1);
  });

  it('keeps the history when the link is the folder it came from', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '/link' } });
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'alpha main');
    h.fs.symlink('/link', '/real');
    const before = h.fs.snapshot();
    h.settings = { ...h.settings, storageFolder: '/real' };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('keeps a project .history that a new storage folder reaches through a link', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'alpha main');
    h.fs.symlink('/store', HIST);
    const before = h.fs.snapshot();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: '/store' };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.equal(h.core.target.mode, 'folder');
  });
});

describe('HistoryCore.moveHistory: two open project paths that reach one folder', () => {
  const LINKED = { name: 'linked', root: '/w/link' };

  function linkedHarness(): Harness {
    const h = harness({ projects: [ALPHA, LINKED] });
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'one');
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.symlink('/w/link', '/w/alpha');
    return h;
  }

  it('keeps the versions and sidecars of a file moved to its own path through the link', async () => {
    const h = linkedHarness();
    const before = h.fs.snapshot();
    await h.core.moveHistory('/w/alpha/src/main.ts', '/w/link/src/main.ts');
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('keeps the history of a folder moved to its own path through the link', async () => {
    const h = linkedHarness();
    const before = h.fs.snapshot();
    await h.core.moveHistory('/w/alpha/src', '/w/link/src');
    assert.deepEqual(h.fs.snapshot(), before);
  });
});

describe('HistoryCore: a symbolic link inside a storage root', () => {
  it('lists no phantom files for a link back to the root', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${HIST}/x/b_${T1}.ts`, 'b');
    h.fs.symlink(`${HIST}/x/back`, HIST);
    const files = await h.core.listFiles(ALPHA);
    assert.deepEqual(files.map((file) => file.sourcePath).sort(), ['/w/alpha/a.ts', '/w/alpha/x/b.ts']);
    assert.deepEqual(h.log.warnings, []);
  });

  it('reads two links back to the root without looping', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${HIST}/x/b_${T1}.ts`, 'b');
    h.fs.mkdirOutside(`${HIST}/y`);
    h.fs.symlink(`${HIST}/x/back`, HIST);
    h.fs.symlink(`${HIST}/y/back`, HIST);
    assert.equal((await h.core.listFiles(ALPHA)).length, 2);
    assert.equal(await h.core.purge(), 0);
  });

  it('purges only what the limits drop, whatever a link back to the root shows', async () => {
    const h = harness({ settings: { maxVersionsPerFile: 2 } });
    for (const stamp of [T1, T2, T3]) {
      h.fs.writeOutside(`${HIST}/a_${stamp}.ts`, stamp);
    }
    h.fs.writeOutside(`${HIST}/x/b_${T1}.ts`, 'b');
    h.fs.symlink(`${HIST}/x/back`, HIST);
    assert.equal(await h.core.purge(), 1);
    assert.deepEqual(h.fs.relativeFiles(HIST), [`a_${T2}.ts`, `a_${T3}.ts`, `x/b_${T1}.ts`]);
  });

  it('moves the link itself with the history of a folder, without following it', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${HIST}/lib/b_${T1}.ts`, 'b');
    h.fs.writeOutside('/elsewhere/c.txt', 'not history');
    h.fs.symlink(`${HIST}/src/shared`, '/elsewhere');
    h.fs.mkdirOutside('/w/alpha/lib');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.linkTarget(`${HIST}/lib/shared`), '/elsewhere');
    assert.equal(h.fs.text('/elsewhere/c.txt'), 'not history');
    assert.deepEqual(h.fs.relativeFiles(HIST), [`lib/a_${T1}.ts`, `lib/b_${T1}.ts`]);
  });

  it('does not replace a link with a folder when a folder is moved onto it', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/shared/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${HIST}/lib/b_${T1}.ts`, 'b');
    h.fs.writeOutside('/elsewhere/c.txt', 'not history');
    h.fs.symlink(`${HIST}/lib/shared`, '/elsewhere');
    h.fs.mkdirOutside('/w/alpha/lib');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.linkTarget(`${HIST}/lib/shared`), '/elsewhere');
    assert.equal(h.fs.text('/elsewhere/c.txt'), 'not history');
    assert.equal(h.fs.isFile(`${HIST}/src/shared/a_${T1}.ts`), true, 'the history left in the source folder');
    assert.equal(h.log.warnings.length, 1);
  });
});

describe('HistoryCore.moveHistory: a move that the link guard stops', () => {
  const LINKED = { name: 'linked', root: '/w/link' };

  function linkedHarness(): Harness {
    const h = harness({ projects: [ALPHA, LINKED] });
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'one');
    h.fs.symlink('/w/link', '/w/alpha');
    return h;
  }

  it('warns once, naming both folders, when a folder moves to its own path through a link', async () => {
    const h = linkedHarness();
    await h.core.moveHistory('/w/alpha/src', '/w/link/src');
    assert.equal(h.log.warnings.length, 1);
    assert.match(h.log.warnings[0] ?? '', /\/w\/alpha\/\.history\/src.*\/w\/link\/\.history\/src.*link/);
  });

  it('warns once, naming both files, when a file moves to its own path through a link', async () => {
    const h = linkedHarness();
    h.fs.writeOutside(`${HIST}/src/main_${T2}.ts`, 'two');
    await h.core.moveHistory('/w/alpha/src/main.ts', '/w/link/src/main.ts');
    assert.equal(h.log.warnings.length, 1);
    assert.match(h.log.warnings[0] ?? '', /\/w\/alpha\/src\/main\.ts.*\/w\/link\/src\/main\.ts.*link/);
  });
});

describe('HistoryCore.applyStorageSettings: a storage root that is a link', () => {
  const NEW_ROOT = `/store/alpha-${ALPHA_HASH}`;

  /** alpha's .history is a link to /shared/hist, which holds the history. */
  function linkedRootHarness(): Harness {
    const h = harness();
    h.fs.writeOutside(`/shared/hist/src/main_${T1}.ts`, 'one');
    h.fs.writeOutside(`/shared/hist/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`/shared/hist/top_${T2}.ts`, 'top');
    h.fs.symlink(HIST, '/shared/hist');
    return h;
  }

  it('moves the contents of the link into the new root and not the link itself', async () => {
    const h = linkedRootHarness();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: '/store' };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(h.fs.relativeFiles(NEW_ROOT), ['project.json', `src/main_${T1}.ts`, `src/main_${T1}.ts.meta.json`, `top_${T2}.ts`]);
    assert.equal(h.fs.linkTarget(NEW_ROOT), undefined, 'the new root is a folder, not the link');
    assert.equal((await h.core.listVersions('/w/alpha/src/main.ts')).length, 1);
  });

  it('removes the link and leaves the folder it pointed to, empty', async () => {
    const h = linkedRootHarness();
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: '/store' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.linkTarget(HIST), undefined);
    assert.equal(h.fs.isFolder('/shared/hist'), true);
    assert.deepEqual(h.fs.relativeFiles('/shared/hist'), []);
  });

  it('merges into a new root that already has history', async () => {
    const h = linkedRootHarness();
    h.fs.writeOutside(`${NEW_ROOT}/src/main_${T2}.ts`, 'newer');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: '/store' };
    await h.core.applyStorageSettings(true);
    assert.deepEqual(h.fs.relativeFiles(NEW_ROOT), [
      'project.json',
      `src/main_${T1}.ts`,
      `src/main_${T1}.ts.meta.json`,
      `src/main_${T2}.ts`,
      `top_${T2}.ts`,
    ]);
    assert.equal(h.fs.linkTarget(HIST), undefined);
  });

  it('keeps the link when something in it stays behind', async () => {
    const h = linkedRootHarness();
    h.fs.writeOutside(`${NEW_ROOT}/top_${T2}.ts/inner_${T1}.ts`, 'a folder in the way');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: '/store' };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.linkTarget(HIST), '/shared/hist');
    assert.equal(h.fs.text(`/shared/hist/top_${T2}.ts`), 'top');
  });
});

describe('FakeFileSystem: a link whose target is missing', () => {
  it('reports no entry for a path through the dead link and lists the link as a symlink', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/p/keep.txt', 'k');
    fs.symlink('/p/dead', '/nowhere');
    assert.equal(await fs.stat('/p/dead'), undefined);
    assert.deepEqual(
      (await fs.readDirectory('/p')).filter(([name]) => name === 'dead'),
      [['dead', 'symlink']],
    );
  });
});
