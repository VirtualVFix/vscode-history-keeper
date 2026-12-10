// HistoryCore listing, reading and deleting over the fake disk: listVersions, versionAt, readVersion, deleteVersions,
// deleteFileHistory, listFiles and purge.
import * as assert from 'node:assert/strict';
import type { Version } from '../../../src/model';
import { ALPHA, ALPHA_HASH, BETA, DATA, FALLBACK, harness, localTime, pathsOf, plain, sidecarText } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const DIR = '/w/alpha/.history/src';
const T1 = '20261201090000';
const T2 = '20261202090000';
const T3 = '20261203090000';

function mainAt(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

/** The only element, or a failed assertion. */
function only<T>(items: readonly T[]): T {
  assert.equal(items.length, 1, JSON.stringify(items));
  const [item] = items;
  assert.ok(item !== undefined);
  return item;
}

describe('HistoryCore.listVersions', () => {
  it('lists the versions of a file newest first', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T2), 'b');
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T3), 'c');
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [mainAt(T3), mainAt(T2), mainAt(T1)]);
  });

  it('reads the source, timestamp, local time and kind of each version', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    const listed = only(await h.core.listVersions(SRC));
    assert.deepEqual(plain(listed), { sourcePath: SRC, versionPath: mainAt(T1), timestamp: T1, time: localTime(2026, 12, 1, 9, 0, 0), kind: 'save' });
  });

  it('is empty when the file has no history', async () => {
    const h = harness();
    assert.deepEqual(await h.core.listVersions(SRC), []);
  });

  it('reads only the file version folder', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside('/w/alpha/.history/other_20261201090000.ts', 'x');
    h.fs.writeOutside(`${DIR}/deep/main_${T1}.ts`, 'x');
    await h.core.listVersions(SRC);
    assert.deepEqual(
      h.fs.callsOf('readDirectory').map((call) => call.path),
      [DIR],
    );
  });

  it('reads no file when the folder has no sidecar', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    await h.core.listVersions(SRC);
    assert.deepEqual(h.fs.callsOf('readFile', 'readFileUpTo'), []);
  });

  it('ignores names that are not versions of this file', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    for (const name of [
      'README.txt',
      `main_${T1}.js`,
      `mainx_${T1}.ts`,
      `xmain_${T1}.ts`,
      `main.test_${T1}.ts`,
      `main_${T2}.ts.meta.json`,
      `main_${T2}.ts.k3j9.hk-tmp`,
      `main_2026120109000.ts`,
      `main_${T1}`,
    ]) {
      h.fs.writeOutside(`${DIR}/${name}`, 'x');
    }
    h.fs.mkdirOutside(`${DIR}/main_${T3}.ts`);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [mainAt(T1)]);
  });

  for (const [source, versionName, decoyName] of [
    ['/w/alpha/app/[id].tsx', `[id]_${T1}.tsx`, `i_${T1}.tsx`],
    ['/w/alpha/app/(group)/page.tsx', `page_${T1}.tsx`, `pages_${T1}.tsx`],
    ['/w/alpha/app/{x}.ts', `{x}_${T1}.ts`, `x_${T1}.ts`],
    ['/w/alpha/app/*.ts', `*_${T1}.ts`, `anything_${T1}.ts`],
    ['/w/alpha/app/a+b(1).ts', `a+b(1)_${T1}.ts`, `aab1_${T1}.ts`],
    ['/w/alpha/app/a.b.ts', `a.b_${T1}.ts`, `axb_${T1}.ts`],
    ['/w/alpha/app/файл.ts', `файл_${T1}.ts`, `файлы_${T1}.ts`],
  ] as const) {
    it(`matches the name literally for ${source.slice('/w/alpha/app/'.length)}`, async () => {
      const h = harness();
      const versionPath = source.replace('/w/alpha/', '/w/alpha/.history/').replace(/[^/]+$/, versionName);
      h.fs.writeOutside(versionPath, 'x');
      h.fs.writeOutside(versionPath.slice(0, versionPath.length - versionName.length) + decoyName, 'decoy');
      assert.deepEqual(pathsOf(await h.core.listVersions(source)), [versionPath]);
    });
  }

  it('tells .env.local versions from .env versions', async () => {
    const h = harness();
    h.fs.writeOutside(`/w/alpha/.history/.env_${T1}.local`, 'local');
    h.fs.writeOutside(`/w/alpha/.history/.env_${T2}`, 'plain');
    assert.deepEqual(pathsOf(await h.core.listVersions('/w/alpha/.env.local')), [`/w/alpha/.history/.env_${T1}.local`]);
    assert.deepEqual(pathsOf(await h.core.listVersions('/w/alpha/.env')), [`/w/alpha/.history/.env_${T2}`]);
  });

  it('reads kind, note and source from the sidecar', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`${mainAt(T1)}.meta.json`, sidecarText({ kind: 'checkpoint', note: 'before refactor', source: 'agent' }));
    const listed = only(await h.core.listVersions(SRC));
    assert.equal(listed.kind, 'checkpoint');
    assert.equal(listed.note, 'before refactor');
    assert.equal(listed.source, 'agent');
  });

  it('reads a broken sidecar as a save and logs one warning naming it', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`${mainAt(T1)}.meta.json`, '{ not json');
    const listed = only(await h.core.listVersions(SRC));
    assert.equal(listed.kind, 'save');
    assert.equal(h.log.warnings.length, 1, JSON.stringify(h.log.warnings));
    assert.ok(h.log.warnings[0]?.includes(`main_${T1}.ts.meta.json`), h.log.warnings[0]);
  });

  it('reads a sidecar with an unknown kind as a save', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`${mainAt(T1)}.meta.json`, '{"kind":"snapshot"}');
    assert.equal(only(await h.core.listVersions(SRC)).kind, 'save');
  });

  it('does not list a sidecar whose version is gone', async () => {
    const h = harness();
    h.fs.writeOutside(`${mainAt(T1)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    assert.deepEqual(await h.core.listVersions(SRC), []);
  });

  it('lists the versions of an outside file from _external', async () => {
    const h = harness();
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/notes/todo_${T1}.txt`, 'x');
    assert.deepEqual(pathsOf(await h.core.listVersions('/tmp/notes/todo.txt')), [`${FALLBACK}/_external/tmp/notes/todo_${T1}.txt`]);
  });

  it('lists from the folder mode root in folder mode', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${DATA}/alpha-${ALPHA_HASH}/src/main_${T1}.ts`, 'x');
    h.fs.writeOutside(mainAt(T2), 'leftover');
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [`${DATA}/alpha-${ALPHA_HASH}/src/main_${T1}.ts`]);
  });
});

describe('HistoryCore.versionAt', () => {
  it('maps a version path back to its source', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    assert.deepEqual(plain(await h.core.versionAt(mainAt(T1))), {
      sourcePath: SRC,
      versionPath: mainAt(T1),
      timestamp: T1,
      time: localTime(2026, 12, 1, 9, 0, 0),
      kind: 'save',
    });
  });

  it('reads the sidecar', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`${mainAt(T1)}.meta.json`, sidecarText({ kind: 'disk', note: 'outside edit' }));
    const found = await h.core.versionAt(mainAt(T1));
    assert.equal(found?.kind, 'disk');
    assert.equal(found?.note, 'outside edit');
  });

  it('maps a dotfile version at the root of .history', async () => {
    const h = harness();
    h.fs.writeOutside(`/w/alpha/.history/.env_${T1}.local`, 'x');
    assert.equal((await h.core.versionAt(`/w/alpha/.history/.env_${T1}.local`))?.sourcePath, '/w/alpha/.env.local');
  });

  it('maps an _external version back to the outside file', async () => {
    const h = harness();
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/notes/todo_${T1}.txt`, 'x');
    assert.equal((await h.core.versionAt(`${FALLBACK}/_external/tmp/notes/todo_${T1}.txt`))?.sourcePath, '/tmp/notes/todo.txt');
  });

  it('maps a folder mode version back to the project file', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${DATA}/alpha-${ALPHA_HASH}/src/main_${T1}.ts`, 'x');
    assert.equal((await h.core.versionAt(`${DATA}/alpha-${ALPHA_HASH}/src/main_${T1}.ts`))?.sourcePath, SRC);
  });

  it('maps a version in a leftover .history in folder mode', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(mainAt(T1), 'x');
    assert.equal((await h.core.versionAt(mainAt(T1)))?.sourcePath, SRC);
  });

  for (const [label, filePath] of [
    ['a name that is not a version', `${DIR}/README.txt`],
    ['a sidecar', `${mainAt(T1)}.meta.json`],
    ['a temp file', `${mainAt(T1)}.k3j9.hk-tmp`],
    ['a missing version file', mainAt(T2)],
    ['a path outside every storage root', `/w/alpha/src/main_${T1}.ts`],
  ] as const) {
    it(`gives undefined for ${label}`, async () => {
      const h = harness();
      h.fs.writeOutside(mainAt(T1), 'a');
      h.fs.writeOutside(`${mainAt(T1)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
      h.fs.writeOutside(`${DIR}/README.txt`, 'x');
      h.fs.writeOutside(`${mainAt(T1)}.k3j9.hk-tmp`, 'x');
      h.fs.writeOutside(`/w/alpha/src/main_${T1}.ts`, 'x');
      assert.equal(await h.core.versionAt(filePath), undefined);
    });
  }
});

describe('HistoryCore.readVersion', () => {
  it('gives the bytes of a version', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), new Uint8Array([1, 2, 3]));
    const listed = only(await h.core.listVersions(SRC));
    assert.deepEqual(await h.core.readVersion(listed), new Uint8Array([1, 2, 3]));
  });

  it('rejects for a version that is gone', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    const listed = only(await h.core.listVersions(SRC));
    h.fs.deleteOutside(mainAt(T1));
    await assert.rejects(h.core.readVersion(listed));
  });
});

describe('HistoryCore.deleteVersions', () => {
  it('deletes the versions and their sidecars, leaving the others', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    h.fs.writeOutside(`${mainAt(T2)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    h.fs.writeOutside(mainAt(T3), 'c');
    const listed = await h.core.listVersions(SRC);
    await h.core.deleteVersions(listed.filter((v) => v.timestamp !== T3));
    assert.deepEqual(h.fs.filePaths(DIR), [mainAt(T3)]);
  });

  it('removes folders it emptied, up to but not including the storage root', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/deep/er/a_${T1}.ts`, 'a');
    const versions = await h.core.listVersions('/w/alpha/src/deep/er/a.ts');
    await h.core.deleteVersions(versions);
    assert.equal(h.fs.isFolder(`${DIR}/deep`), false);
    assert.equal(h.fs.isFolder(DIR), false);
    assert.equal(h.fs.isFolder('/w/alpha/.history'), true);
  });

  it('keeps a folder that still holds files', async () => {
    const h = harness();
    h.fs.writeOutside(`${DIR}/deep/a_${T1}.ts`, 'a');
    h.fs.writeOutside(`${DIR}/util_${T1}.ts`, 'u');
    await h.core.deleteVersions(await h.core.listVersions('/w/alpha/src/deep/a.ts'));
    assert.equal(h.fs.isFolder(`${DIR}/deep`), false);
    assert.equal(h.fs.isFolder(DIR), true);
    assert.equal(h.fs.isFile(`${DIR}/util_${T1}.ts`), true);
  });

  it('skips versions that are already gone', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    const listed = await h.core.listVersions(SRC);
    h.fs.deleteOutside(mainAt(T1));
    await h.core.deleteVersions(listed);
    assert.deepEqual(h.fs.filePaths('/w/alpha/.history'), []);
  });

  it('reports the touched source paths once', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    h.fs.writeOutside(`/w/beta/.history/src/util_${T1}.ts`, 'u');
    const versions: Version[] = [...(await h.core.listVersions(SRC)), ...(await h.core.listVersions('/w/beta/src/util.ts'))];
    await h.core.deleteVersions(versions);
    assert.equal(h.changes.length, 1);
    assert.deepEqual([...(h.changes[0]?.sourcePaths ?? [])].sort(), [SRC, '/w/beta/src/util.ts']);
  });
});

describe('HistoryCore.deleteFileHistory', () => {
  it('deletes every version and sidecar of the file and returns the count', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    h.fs.writeOutside(`${mainAt(T2)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    h.fs.writeOutside(`${DIR}/util_${T1}.ts`, 'u');
    assert.equal(await h.core.deleteFileHistory(SRC), 2);
    assert.deepEqual(h.fs.filePaths('/w/alpha/.history'), [`${DIR}/util_${T1}.ts`]);
  });

  it('returns 0 for a file without history', async () => {
    const h = harness();
    assert.equal(await h.core.deleteFileHistory(SRC), 0);
  });

  it('removes the folder it emptied', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    await h.core.deleteFileHistory(SRC);
    assert.equal(h.fs.isFolder(DIR), false);
    assert.equal(h.fs.isFolder('/w/alpha/.history'), true);
  });

  it('reports the source path', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    await h.core.deleteFileHistory(SRC);
    assert.deepEqual(plain(h.changes), [{ sourcePaths: [SRC] }]);
  });
});

describe('HistoryCore.listFiles', () => {
  it('groups versions by source file, each newest first', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'now');
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    h.fs.writeOutside('/w/alpha/LICENSE', 'l');
    h.fs.writeOutside(`/w/alpha/.history/LICENSE_${T1}`, 'l');
    const files = await h.core.listFiles(ALPHA);
    const main = files.find((f) => f.sourcePath === SRC);
    assert.ok(main);
    assert.deepEqual(pathsOf(main.versions), [mainAt(T2), mainAt(T1)]);
    assert.deepEqual(files.map((f) => f.sourcePath).sort(), ['/w/alpha/LICENSE', SRC]);
  });

  it('sorts files by their newest version, newest first', async () => {
    const h = harness();
    h.fs.writeOutside(`/w/alpha/.history/a_${T2}.ts`, 'a');
    h.fs.writeOutside(`/w/alpha/.history/b_${T3}.ts`, 'b');
    h.fs.writeOutside(`/w/alpha/.history/b_${T1}.ts`, 'b');
    h.fs.writeOutside(`${DIR}/c_${T1}.ts`, 'c');
    const files = await h.core.listFiles(ALPHA);
    assert.deepEqual(
      files.map((f) => f.sourcePath),
      ['/w/alpha/b.ts', '/w/alpha/a.ts', '/w/alpha/src/c.ts'],
    );
  });

  it('marks a file whose source is gone as deleted', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'here');
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`${DIR}/old_${T1}.ts`, 'gone');
    const files = await h.core.listFiles(ALPHA);
    assert.equal(files.find((f) => f.sourcePath === SRC)?.deleted, false);
    assert.equal(files.find((f) => f.sourcePath === '/w/alpha/src/old.ts')?.deleted, true);
  });

  it('sets the project of every file', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    assert.deepEqual(plain(only(await h.core.listFiles(ALPHA)).project), ALPHA);
  });

  it('ignores names that are not versions, sidecars and temp files', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`${mainAt(T1)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    h.fs.writeOutside(`${mainAt(T2)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    h.fs.writeOutside(`${mainAt(T3)}.k3j9.hk-tmp`, 'x');
    h.fs.writeOutside(`${DIR}/README.txt`, 'x');
    h.fs.writeOutside('/w/alpha/.history/README.md', 'x');
    const file = only(await h.core.listFiles(ALPHA));
    assert.equal(file.sourcePath, SRC);
    assert.deepEqual(pathsOf(file.versions), [mainAt(T1)]);
    assert.equal(file.versions[0]?.kind, 'checkpoint');
  });

  it('lists only the given project', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(`/w/beta/.history/src/util_${T1}.ts`, 'u');
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/x_${T1}.ts`, 'x');
    assert.deepEqual(
      (await h.core.listFiles(BETA)).map((f) => f.sourcePath),
      ['/w/beta/src/util.ts'],
    );
  });

  it('is empty for a project without history', async () => {
    const h = harness();
    assert.deepEqual(await h.core.listFiles(ALPHA), []);
  });

  it('walks the folder mode root and skips project.json', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    h.fs.writeOutside(`${root}/project.json`, JSON.stringify(ALPHA));
    h.fs.writeOutside(`${root}/src/main_${T1}.ts`, 'a');
    h.fs.writeOutside(mainAt(T2), 'leftover');
    const file = only(await h.core.listFiles(ALPHA));
    assert.deepEqual(pathsOf(file.versions), [`${root}/src/main_${T1}.ts`]);
  });
});

describe('HistoryCore.purge', () => {
  const OLD = '20261020120000';
  const RECENT = '20261201120000';

  it('drops versions older than daysLimit in every root and returns the count', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(mainAt(OLD), 'old');
    h.fs.writeOutside(mainAt(RECENT), 'recent');
    h.fs.writeOutside(`/w/beta/.history/src/util_${OLD}.ts`, 'old');
    h.fs.writeOutside(`${FALLBACK}/_external/tmp/notes/todo_${OLD}.txt`, 'old');
    assert.equal(await h.core.purge(), 3);
    assert.deepEqual(h.fs.filePaths(), [mainAt(RECENT)]);
  });

  it('keeps at most maxVersionsPerFile versions of each file', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.fs.writeOutside(mainAt(T1), 'a');
    h.fs.writeOutside(mainAt(T2), 'b');
    h.fs.writeOutside(`${DIR}/util_${T1}.ts`, 'u');
    assert.equal(await h.core.purge(), 1);
    assert.deepEqual(h.fs.filePaths(), [mainAt(T2), `${DIR}/util_${T1}.ts`]);
  });

  it('deletes the sidecars of the versions it drops', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(mainAt(OLD), 'old');
    h.fs.writeOutside(`${mainAt(OLD)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    h.fs.writeOutside(mainAt(RECENT), 'recent');
    await h.core.purge();
    assert.deepEqual(h.fs.filePaths(), [mainAt(RECENT)]);
  });

  it('removes folders it emptied but keeps the storage roots', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(`${DIR}/deep/a_${OLD}.ts`, 'old');
    h.fs.writeOutside(`/w/alpha/.history/LICENSE_${RECENT}`, 'l');
    await h.core.purge();
    assert.equal(h.fs.isFolder(DIR), false);
    assert.equal(h.fs.isFolder('/w/alpha/.history'), true);
  });

  it('drops nothing with daysLimit 0 and no count limit', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0 } });
    h.fs.writeOutside(mainAt('20000101000000'), 'ancient');
    assert.equal(await h.core.purge(), 0);
    assert.equal(h.fs.isFile(mainAt('20000101000000')), true);
  });

  it('leaves files that are not versions alone', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(`${DIR}/README.txt`, 'x');
    h.fs.writeOutside(`${mainAt(OLD)}.k3j9.hk-tmp`, 'x');
    h.fs.writeOutside(`${mainAt(OLD)}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    await h.core.purge();
    assert.equal(h.fs.isFile(`${DIR}/README.txt`), true);
  });

  it('does not touch roots of projects outside this window', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA, daysLimit: 30 } });
    h.fs.writeOutside(`${DATA}/gamma-12345678/project.json`, JSON.stringify({ name: 'gamma', root: '/w/gamma' }));
    h.fs.writeOutside(`${DATA}/gamma-12345678/a_${OLD}.ts`, 'old');
    h.fs.writeOutside(`${DATA}/alpha-${ALPHA_HASH}/src/main_${OLD}.ts`, 'old');
    assert.equal(await h.core.purge(), 1);
    assert.equal(h.fs.isFile(`${DATA}/gamma-12345678/a_${OLD}.ts`), true);
  });

  it('reports one change without paths when it deleted something', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(mainAt(OLD), 'old');
    h.fs.writeOutside(`/w/beta/.history/util_${OLD}.ts`, 'old');
    await h.core.purge();
    assert.deepEqual(plain(h.changes), [{}]);
  });

  it('reports nothing when it deleted nothing', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(mainAt(RECENT), 'recent');
    await h.core.purge();
    assert.deepEqual(h.changes, []);
  });

  it('uses the clock for the age', async () => {
    const h = harness({ settings: { daysLimit: 30 }, now: localTime(2027, 6, 1) });
    h.fs.writeOutside(mainAt(RECENT), 'recent at NOW, old by June');
    assert.equal(await h.core.purge(), 1);
  });
});
