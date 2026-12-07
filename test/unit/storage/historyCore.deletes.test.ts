// HistoryCore deletes only what it owns (HK-05): a folder at a version's or a sidecar's path stays, a stale or foreign
// version passed to `deleteVersions` stays, and pruning never takes a folder that gained an entry after it was listed.
import * as assert from 'node:assert/strict';
import { FakeFileSystem } from './fakeFileSystem';
import { NOW, NOW_STAMP, SECOND, harness, sidecarText, utf8 } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const HIST = '/w/alpha/.history';
const DIR = `${HIST}/src`;
const T1 = '20261201090000';
const T2 = '20261202090000';
/** More than 30 days before `NOW`, so the default `daysLimit` drops it. */
const T_OLD = '20261001090000';

/** The version path of `main.ts` at a timestamp. */
function mainAt(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

const V_NOW = mainAt(NOW_STAMP);
const UNRELATED = 'a file that is not history';

/** Puts a folder with one file in it at `folder`, as another program would. Returns the file's path. */
function folderWithFile(fs: FakeFileSystem, folder: string): string {
  const inner = `${folder}/keep.txt`;
  fs.writeOutside(inner, UNRELATED);
  return inner;
}

describe('FakeFileSystem: non-recursive deletes and outside changes in the middle of a call', () => {
  it('deleteFile removes a file', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    await fs.deleteFile('/d/a.txt');
    assert.equal(fs.isFile('/d/a.txt'), false);
  });

  it('deleteFile rejects at a folder and leaves it with everything in it', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/sub/a.txt', 'a');
    await assert.rejects(fs.deleteFile('/d/sub'), /EISDIR/);
    assert.equal(fs.text('/d/sub/a.txt'), 'a');
  });

  it('deleteFile removes a link to a file, not the file it points to', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/a.txt', 'a');
    fs.symlink('/d/link.txt', '/real/a.txt');
    await fs.deleteFile('/d/link.txt');
    assert.equal(fs.linkTarget('/d/link.txt'), undefined);
    assert.equal(fs.text('/real/a.txt'), 'a');
  });

  it('deleteFile does nothing where nothing is', async () => {
    const fs = new FakeFileSystem();
    await fs.deleteFile('/d/missing.txt');
    assert.deepEqual(fs.snapshot(), {});
  });

  it('deleteEmptyFolder removes an empty folder', async () => {
    const fs = new FakeFileSystem();
    fs.mkdirOutside('/d/empty');
    await fs.deleteEmptyFolder('/d/empty');
    assert.equal(fs.isFolder('/d/empty'), false);
    assert.equal(fs.isFolder('/d'), true);
  });

  it('deleteEmptyFolder rejects at a folder that holds a file and keeps it', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/full/a.txt', 'a');
    await assert.rejects(fs.deleteEmptyFolder('/d/full'), /ENOTEMPTY/);
    assert.equal(fs.text('/d/full/a.txt'), 'a');
  });

  it('deleteEmptyFolder rejects at a folder that holds only an empty folder', async () => {
    const fs = new FakeFileSystem();
    fs.mkdirOutside('/d/full/inner');
    await assert.rejects(fs.deleteEmptyFolder('/d/full'), /ENOTEMPTY/);
    assert.equal(fs.isFolder('/d/full/inner'), true);
  });

  it('deleteEmptyFolder rejects at a file and keeps it', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    await assert.rejects(fs.deleteEmptyFolder('/d/a.txt'), /ENOTDIR/);
    assert.equal(fs.text('/d/a.txt'), 'a');
  });

  it('onNext changes the disk right before the matched call runs, once', async () => {
    const fs = new FakeFileSystem();
    fs.mkdirOutside('/d/empty');
    let runs = 0;
    fs.onNext(['delete', 'deleteEmptyFolder'], (call) => call.path === '/d/empty', () => {
      runs += 1;
      fs.writeOutside('/d/empty/late.txt', 'late');
    });
    await assert.rejects(fs.deleteEmptyFolder('/d/empty'), /ENOTEMPTY/);
    await assert.rejects(fs.deleteEmptyFolder('/d/empty'), /ENOTEMPTY/);
    assert.equal(runs, 1);
    assert.equal(fs.text('/d/empty/late.txt'), 'late');
  });
});

describe('FakeFileSystem: which delete takes a link (L2)', () => {
  it('deleteFile rejects at a link to a folder and keeps the link and the folder', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/dir/a.txt', 'a');
    fs.symlink('/d/link', '/real/dir');
    await assert.rejects(fs.deleteFile('/d/link'), /EISDIR/);
    assert.equal(fs.linkTarget('/d/link'), '/real/dir');
    assert.equal(fs.text('/real/dir/a.txt'), 'a');
  });

  it('deleteEmptyFolder removes a link to a folder as the link, and the folder keeps what it holds', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/dir/a.txt', 'a');
    fs.symlink('/d/link', '/real/dir');
    await fs.deleteEmptyFolder('/d/link');
    assert.equal(fs.linkTarget('/d/link'), undefined);
    assert.equal(fs.text('/real/dir/a.txt'), 'a');
  });

  it('deleteEmptyFolder rejects at a link to a file and keeps the link and the file', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/a.txt', 'a');
    fs.symlink('/d/link.txt', '/real/a.txt');
    await assert.rejects(fs.deleteEmptyFolder('/d/link.txt'), /ENOTDIR/);
    assert.equal(fs.linkTarget('/d/link.txt'), '/real/a.txt');
    assert.equal(fs.text('/real/a.txt'), 'a');
  });
});

describe('FakeFileSystem: renames that must not overwrite (L3)', () => {
  it('rejects with EEXIST a rename onto a file when overwrite is false, and keeps both files', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    fs.writeOutside('/d/b.txt', 'b');
    await assert.rejects(fs.rename('/d/a.txt', '/d/b.txt', false), /EEXIST/);
    assert.equal(fs.text('/d/a.txt'), 'a');
    assert.equal(fs.text('/d/b.txt'), 'b');
  });

  it('rejects with EEXIST a rename onto a link when overwrite is false, and keeps the link', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/b.txt', 'b');
    fs.writeOutside('/d/a.txt', 'a');
    fs.symlink('/d/b.txt', '/real/b.txt');
    await assert.rejects(fs.rename('/d/a.txt', '/d/b.txt', false), /EEXIST/);
    assert.equal(fs.text('/d/a.txt'), 'a');
    assert.equal(fs.linkTarget('/d/b.txt'), '/real/b.txt');
  });

  it('rejects with EEXIST when a file arrives at the target right before a rename without overwrite', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    fs.onNext('rename', (call) => call.to === '/d/b.txt', () => fs.writeOutside('/d/b.txt', 'late'));
    await assert.rejects(fs.rename('/d/a.txt', '/d/b.txt', false), /EEXIST/);
    assert.equal(fs.text('/d/a.txt'), 'a');
    assert.equal(fs.text('/d/b.txt'), 'late');
  });

  it('renames onto a free path when overwrite is false', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    await fs.rename('/d/a.txt', '/d/b.txt', false);
    assert.deepEqual(fs.snapshot(), { '/d/b.txt': 'a' });
  });

  it('replaces the target when overwrite is true', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/a.txt', 'a');
    fs.writeOutside('/d/b.txt', 'b');
    await fs.rename('/d/a.txt', '/d/b.txt', true);
    assert.deepEqual(fs.snapshot(), { '/d/b.txt': 'a' });
  });

  it('renames a file to another case without overwrite on a case-insensitive disk', async () => {
    const fs = new FakeFileSystem({ caseInsensitive: true });
    fs.writeOutside('/d/Main.ts', 'a');
    await fs.rename('/d/Main.ts', '/d/main.ts', false);
    assert.deepEqual(fs.filePaths(), ['/d/main.ts']);
  });

  it('renames a folder to another case without overwrite on a case-insensitive disk', async () => {
    const fs = new FakeFileSystem({ caseInsensitive: true });
    fs.writeOutside('/d/Src/a.txt', 'a');
    await fs.rename('/d/Src', '/d/src', false);
    assert.deepEqual(fs.filePaths(), ['/d/src/a.txt']);
  });

  it('rejects with EEXIST a rename without overwrite between two files that differ only in case on a case-sensitive disk', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/d/Main.ts', 'upper');
    fs.writeOutside('/d/main.ts', 'lower');
    await assert.rejects(fs.rename('/d/Main.ts', '/d/main.ts', false), /EEXIST/);
    assert.equal(fs.text('/d/Main.ts'), 'upper');
    assert.equal(fs.text('/d/main.ts'), 'lower');
  });
});

describe('HistoryCore.saveVersion: a folder at a sidecar path (HK-05)', () => {
  it('HK-05: keeps a folder that sits at the sidecar path of a plain save\'s new version', async () => {
    const h = harness();
    const inner = folderWithFile(h.fs, `${V_NOW}.meta.json`);
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('saved') }).catch(() => undefined);
    assert.equal(h.fs.text(inner), UNRELATED);
  });

  it('HK-05: keeps a folder that sits at the sidecar path of a same-second version a plain save replaces', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'old');
    const inner = folderWithFile(h.fs, `${V_NOW}.meta.json`);
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('new') }).catch(() => undefined);
    assert.equal(h.fs.text(inner), UNRELATED);
  });

  it("HK-05: keeps a folder that sits at the sidecar path of a window's first version that the held version of the same second replaces", async () => {
    const h = harness({ settings: { mergeWindow: 5 } });
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('first'), time: NOW + 100 });
    const inner = folderWithFile(h.fs, `${V_NOW}.meta.json`);
    h.now = NOW + 700;
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('second'), time: NOW + 700 }).catch(() => undefined);
    await h.timers.advanceTo(NOW + 5 * SECOND);
    assert.equal(h.fs.text(inner), UNRELATED);
  });

  it('HK-05: keeps a folder that sits at the sidecar path of a version the count limit drops after a save', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.fs.writeOutside(mainAt(T1), 'old');
    const inner = folderWithFile(h.fs, `${mainAt(T1)}.meta.json`);
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('new') }).catch(() => undefined);
    assert.equal(h.fs.text(inner), UNRELATED);
  });
});

describe('HistoryCore.deleteVersions: what Delete Version may remove (HK-05)', () => {
  it('HK-05: keeps a folder that sits at the sidecar path of a deleted version', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'one');
    const inner = folderWithFile(h.fs, `${mainAt(T1)}.meta.json`);
    const [listed] = await h.core.listVersions(SRC);
    assert.ok(listed);
    await h.core.deleteVersions([listed]);
    assert.equal(h.fs.text(inner), UNRELATED);
  });

  it('HK-05: still deletes the version whose sidecar path holds a folder', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'one');
    folderWithFile(h.fs, `${mainAt(T1)}.meta.json`);
    const [listed] = await h.core.listVersions(SRC);
    assert.ok(listed);
    await h.core.deleteVersions([listed]);
    assert.equal(h.fs.isFile(mainAt(T1)), false);
  });

  it('HK-05: keeps a folder that now sits at the path of a stale selected version', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'one');
    const [stale] = await h.core.listVersions(SRC);
    assert.ok(stale);
    // Another window or program replaces the version with a folder after the selection was made.
    h.fs.deleteOutside(mainAt(T1));
    const inner = folderWithFile(h.fs, mainAt(T1));
    await h.core.deleteVersions([stale]);
    assert.equal(h.fs.text(inner), UNRELATED);
  });

  it('HK-05: keeps a version of another file that a selection names for this file', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'main');
    h.fs.writeOutside(`${DIR}/other_${T1}.ts`, 'other');
    const [listed] = await h.core.listVersions(SRC);
    assert.ok(listed);
    await h.core.deleteVersions([{ ...listed, versionPath: `${DIR}/other_${T1}.ts` }]);
    assert.equal(h.fs.text(`${DIR}/other_${T1}.ts`), 'other');
  });

  it('HK-05: keeps a version of the same name in another folder that a selection names for this file', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'main');
    h.fs.writeOutside(`${HIST}/lib/main_${T1}.ts`, 'lib main');
    const [listed] = await h.core.listVersions(SRC);
    assert.ok(listed);
    await h.core.deleteVersions([{ ...listed, versionPath: `${HIST}/lib/main_${T1}.ts` }]);
    assert.equal(h.fs.text(`${HIST}/lib/main_${T1}.ts`), 'lib main');
  });

  it('HK-05: keeps a file in a storage root whose name is not a version name', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'main');
    h.fs.writeOutside(`${DIR}/notes.txt`, 'notes');
    const [listed] = await h.core.listVersions(SRC);
    assert.ok(listed);
    await h.core.deleteVersions([{ ...listed, versionPath: `${DIR}/notes.txt` }]);
    assert.equal(h.fs.text(`${DIR}/notes.txt`), 'notes');
  });
});

describe('HistoryCore.purge: a folder at a sidecar path (HK-05)', () => {
  it('HK-05: keeps a folder that sits at the sidecar path of a version the purge drops', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T_OLD), 'old');
    const inner = folderWithFile(h.fs, `${mainAt(T_OLD)}.meta.json`);
    await h.core.purge();
    assert.equal(h.fs.text(inner), UNRELATED);
  });
});

describe('HistoryCore: pruning a folder that another window writes into (HK-05)', () => {
  const DEEP = `${HIST}/src/deep`;
  const LATE = `${DEEP}/main_${T2}.ts`;
  const LATE_SIDECAR = `${LATE}.meta.json`;
  const LATE_META = sidecarText({ kind: 'checkpoint', note: 'from another window' });

  /** Writes a checkpoint into `DEEP` right before the store deletes that folder, after it found it empty. */
  function checkpointBeforeFolderDelete(fs: FakeFileSystem): void {
    fs.onNext(['delete', 'deleteEmptyFolder'], (call) => call.path === DEEP, () => {
      fs.writeOutside(LATE_SIDECAR, LATE_META);
      fs.writeOutside(LATE, 'checkpoint bytes');
    });
  }

  it('HK-05: keeps a checkpoint written into a folder between Delete Version listing it empty and removing it', async () => {
    const h = harness();
    h.fs.writeOutside(`${DEEP}/main_${T1}.ts`, 'one');
    const [listed] = await h.core.listVersions('/w/alpha/src/deep/main.ts');
    assert.ok(listed);
    checkpointBeforeFolderDelete(h.fs);
    await h.core.deleteVersions([listed]);
    assert.equal(h.fs.text(LATE), 'checkpoint bytes');
    assert.equal(h.fs.text(LATE_SIDECAR), LATE_META);
  });

  it('HK-05: keeps a checkpoint written into a folder between the purge listing it empty and removing it', async () => {
    const h = harness();
    h.fs.writeOutside(`${DEEP}/main_${T_OLD}.ts`, 'old');
    checkpointBeforeFolderDelete(h.fs);
    await h.core.purge();
    assert.equal(h.fs.text(LATE), 'checkpoint bytes');
    assert.equal(h.fs.text(LATE_SIDECAR), LATE_META);
  });
});
