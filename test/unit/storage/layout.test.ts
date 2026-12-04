// Where history lives: the storage folder, folder mode root names, `_external` both ways, and paths back to sources.
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { StorageTarget } from '../../../src/contracts';
import {
  externalRelativeDir,
  externalRoot,
  externalSourceDir,
  folderRootName,
  isHistoryPath,
  isInside,
  locate,
  projectFor,
  projectStorageRoot,
  resolveStorageFolder,
  rootHash,
  splitStoragePath,
  storageRoots,
} from '../../../src/core/storage/layout';
import type { ProjectInfo } from '../../../src/model';
import { ALPHA, ALPHA_HASH, BETA, BETA_HASH, DATA, plain } from './helpers';

const P = path.posix;
const W = path.win32;

const PROJECT_MODE: StorageTarget = { mode: 'project', folder: DATA };
const FOLDER_MODE: StorageTarget = { mode: 'folder', folder: DATA };
const PROJECTS: readonly ProjectInfo[] = [ALPHA, BETA];
const ALPHA_FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
const TS = '20261120090000';

const OUTER: ProjectInfo = { name: 'mono', root: '/w/mono' };
const INNER: ProjectInfo = { name: 'app', root: '/w/mono/packages/app' };

describe('storage layout: resolveStorageFolder', () => {
  const home = '/home/u';
  const fallback = '/gs/history';

  it('uses the fallback for an empty setting, without a warning', () => {
    assert.deepEqual(plain(resolveStorageFolder('', home, fallback, P)), { folder: fallback });
  });

  it('uses the fallback for a blank setting, without a warning', () => {
    assert.deepEqual(plain(resolveStorageFolder('   ', home, fallback, P)), { folder: fallback });
  });

  it('expands ~ alone to home', () => {
    assert.equal(resolveStorageFolder('~', home, fallback, P).folder, home);
  });

  it('expands ~/x under home', () => {
    assert.deepEqual(plain(resolveStorageFolder('~/history', home, fallback, P)), { folder: '/home/u/history' });
  });

  it('keeps an absolute path', () => {
    assert.deepEqual(plain(resolveStorageFolder('/data/history', home, fallback, P)), { folder: '/data/history' });
  });

  it('trims spaces around the setting', () => {
    assert.equal(resolveStorageFolder('  /data/history  ', home, fallback, P).folder, '/data/history');
  });

  it('drops a trailing separator', () => {
    assert.equal(resolveStorageFolder('/data/history/', home, fallback, P).folder, '/data/history');
  });

  it('drops a trailing separator after ~ expansion', () => {
    assert.equal(resolveStorageFolder('~/history/', home, fallback, P).folder, '/home/u/history');
  });

  it('warns and uses the fallback for a relative path', () => {
    const resolved = resolveStorageFolder('history', home, fallback, P);
    assert.equal(resolved.folder, fallback);
    assert.equal(typeof resolved.warning, 'string');
    assert.ok((resolved.warning ?? '').length > 0);
  });

  it('warns for ~user, which it does not expand', () => {
    const resolved = resolveStorageFolder('~bob/history', home, fallback, P);
    assert.equal(resolved.folder, fallback);
    assert.ok(resolved.warning);
  });

  it('expands ~\\x with Windows separators', () => {
    assert.equal(resolveStorageFolder('~\\history', 'C:\\Users\\u', 'C:\\gs\\history', W).folder, 'C:\\Users\\u\\history');
  });

  it('drops a trailing backslash on Windows', () => {
    assert.equal(resolveStorageFolder('D:\\history\\', 'C:\\Users\\u', 'C:\\gs\\history', W).folder, 'D:\\history');
  });

  it('warns for a relative Windows path', () => {
    const resolved = resolveStorageFolder('history\\x', 'C:\\Users\\u', 'C:\\gs\\history', W);
    assert.equal(resolved.folder, 'C:\\gs\\history');
    assert.ok(resolved.warning);
  });
});

describe('storage layout: folderRootName', () => {
  it('is the base name and the root hash', () => {
    assert.equal(folderRootName('/w/alpha', P), `alpha-${ALPHA_HASH}`);
  });

  it('uses the first 8 hex characters of the SHA-1 of the root path', () => {
    const expected = createHash('sha1').update('/w/beta', 'utf8').digest('hex').slice(0, 8);
    assert.equal(expected, BETA_HASH);
    assert.equal(rootHash('/w/beta'), expected);
    assert.equal(folderRootName('/w/beta', P), `beta-${expected}`);
  });

  it('turns characters outside [A-Za-z0-9._-] into one dash per run', () => {
    assert.equal(folderRootName('/w/my project (2)', P), `my-project-2--${rootHash('/w/my project (2)')}`);
  });

  it('keeps letters, digits, dots, underscores and dashes', () => {
    assert.equal(folderRootName('/w/v1.2_final-X', P), `v1.2_final-X-${rootHash('/w/v1.2_final-X')}`);
  });

  it('replaces non-Latin letters', () => {
    assert.equal(folderRootName('/w/a проект b', P), `a-b-${rootHash('/w/a проект b')}`);
  });

  it('caps the base name at 50 characters', () => {
    const root = '/w/' + 'x'.repeat(60);
    assert.equal(folderRootName(root, P), `${'x'.repeat(50)}-${rootHash(root)}`);
  });

  it('uses project when the base name is empty', () => {
    assert.equal(folderRootName('/', P), `project-${rootHash('/')}`);
  });

  it('uses the last segment of a Windows root and hashes it with backslashes', () => {
    assert.equal(folderRootName('C:\\work\\my app', W), `my-app-${rootHash('C:\\work\\my app')}`);
  });

  it('gives different names to roots with the same base name', () => {
    assert.notEqual(folderRootName('/w/alpha', P), folderRootName('/x/alpha', P));
  });
});

describe('storage layout: roots', () => {
  it('puts a project root in <project>/.history in project mode', () => {
    assert.equal(projectStorageRoot(ALPHA, PROJECT_MODE, P), '/w/alpha/.history');
  });

  it('puts a project root in <folder>/<name>-<hash> in folder mode', () => {
    assert.equal(projectStorageRoot(ALPHA, FOLDER_MODE, P), ALPHA_FOLDER_ROOT);
  });

  it('uses Windows separators for a Windows project', () => {
    assert.equal(projectStorageRoot({ name: 'alpha', root: 'C:\\w\\alpha' }, { mode: 'project', folder: 'D:\\h' }, W), 'C:\\w\\alpha\\.history');
  });

  it('puts _external in the storage folder in project mode', () => {
    assert.equal(externalRoot(PROJECT_MODE, P), `${DATA}/_external`);
  });

  it('puts _external in the storage folder in folder mode', () => {
    assert.equal(externalRoot(FOLDER_MODE, P), `${DATA}/_external`);
  });

  it('lists each project root then _external in project mode', () => {
    assert.deepEqual(storageRoots(PROJECTS, PROJECT_MODE, P), ['/w/alpha/.history', '/w/beta/.history', `${DATA}/_external`]);
  });

  it('lists each project root then _external in folder mode', () => {
    assert.deepEqual(storageRoots(PROJECTS, FOLDER_MODE, P), [ALPHA_FOLDER_ROOT, `${DATA}/beta-${BETA_HASH}`, `${DATA}/_external`]);
  });

  it('lists only _external without projects', () => {
    assert.deepEqual(storageRoots([], FOLDER_MODE, P), [`${DATA}/_external`]);
  });
});

describe('storage layout: _external folders', () => {
  it('drops the leading / of a posix folder', () => {
    assert.equal(externalRelativeDir('/tmp/notes', P), 'tmp/notes');
  });

  it('keeps unicode segments of a posix folder', () => {
    assert.equal(externalRelativeDir('/home/ü/доки', P), 'home/ü/доки');
  });

  it('turns a Windows drive into an upper-case folder without the colon', () => {
    assert.equal(externalRelativeDir('c:\\x\\y', W), 'C\\x\\y');
  });

  it('keeps an upper-case drive letter', () => {
    assert.equal(externalRelativeDir('D:\\work', W), 'D\\work');
  });

  it('turns a UNC share into UNC\\server\\share', () => {
    assert.equal(externalRelativeDir('\\\\server\\share\\p', W), 'UNC\\server\\share\\p');
  });

  it('maps a posix relative folder back to the absolute folder', () => {
    assert.equal(externalSourceDir('tmp/notes', P), '/tmp/notes');
  });

  it('maps a drive folder back with its colon and a lower-case drive letter, as Uri.fsPath writes it', () => {
    assert.equal(externalSourceDir('C\\x\\y', W), 'c:\\x\\y');
  });

  it('maps UNC back to a UNC path', () => {
    assert.equal(externalSourceDir('UNC\\server\\share\\p', W), '\\\\server\\share\\p');
  });

  for (const dir of ['/tmp/notes', '/a', '/', '/home/ü/доки']) {
    it(`round trips the posix folder ${dir}`, () => {
      assert.equal(externalSourceDir(externalRelativeDir(dir, P), P), dir);
    });
  }

  for (const dir of ['c:\\x\\y', 'c:\\', '\\\\server\\share\\p', 'z:\\deep\\er\\path']) {
    it(`round trips the Windows folder ${dir}`, () => {
      assert.equal(externalSourceDir(externalRelativeDir(dir, W), W), dir);
    });
  }

  it('gives the same folder name for an upper-case and a lower-case drive letter', () => {
    assert.equal(externalRelativeDir('C:\\x', W), externalRelativeDir('c:\\x', W));
  });
});

describe('storage layout: isInside', () => {
  it('is true for the folder itself', () => {
    assert.equal(isInside('/a/b', '/a/b', P), true);
  });

  it('is true for a path inside', () => {
    assert.equal(isInside('/a/b/c/d.ts', '/a/b', P), true);
  });

  it('is false for a sibling that shares a prefix', () => {
    assert.equal(isInside('/a/bc', '/a/b', P), false);
  });

  it('is false for the parent', () => {
    assert.equal(isInside('/a', '/a/b', P), false);
  });

  it('works with Windows separators', () => {
    assert.equal(isInside('C:\\a\\b\\c', 'C:\\a\\b', W), true);
    assert.equal(isInside('C:\\a\\bc', 'C:\\a\\b', W), false);
  });
});

describe('storage layout: projectFor', () => {
  it('finds the project that holds the file', () => {
    assert.equal(projectFor(PROJECTS, '/w/beta/src/util.ts', P), BETA);
  });

  it('finds the project for its own root', () => {
    assert.equal(projectFor(PROJECTS, '/w/alpha', P), ALPHA);
  });

  it('picks the inner of two nested projects', () => {
    assert.equal(projectFor([OUTER, INNER], '/w/mono/packages/app/src/a.ts', P), INNER);
  });

  it('picks the inner project whatever the folder order', () => {
    assert.equal(projectFor([INNER, OUTER], '/w/mono/packages/app/src/a.ts', P), INNER);
  });

  it('picks the outer project for a file outside the inner one', () => {
    assert.equal(projectFor([OUTER, INNER], '/w/mono/README.md', P), OUTER);
  });

  it('does not match a sibling whose name starts with the root', () => {
    assert.equal(projectFor(PROJECTS, '/w/alphabet/a.ts', P), undefined);
  });

  it('is undefined without projects', () => {
    assert.equal(projectFor([], '/w/alpha/a.ts', P), undefined);
  });
});

describe('storage layout: locate', () => {
  it('locates a project file in project mode', () => {
    assert.deepEqual(plain(locate('/w/alpha/src/main.ts', PROJECTS, PROJECT_MODE, P)), {
      sourcePath: '/w/alpha/src/main.ts',
      project: ALPHA,
      storageRoot: '/w/alpha/.history',
      versionDir: '/w/alpha/.history/src',
      name: 'main',
      ext: '.ts',
    });
  });

  it('locates a file at the project root in the storage root itself', () => {
    const location = locate('/w/alpha/LICENSE', PROJECTS, PROJECT_MODE, P);
    assert.equal(location.versionDir, '/w/alpha/.history');
    assert.equal(location.name, 'LICENSE');
    assert.equal(location.ext, '');
  });

  it('splits a dotfile with a second dot like path.parse', () => {
    const location = locate('/w/alpha/.env.local', PROJECTS, PROJECT_MODE, P);
    assert.equal(location.name, '.env');
    assert.equal(location.ext, '.local');
  });

  it('splits a name with several dots at the last one', () => {
    const location = locate('/w/alpha/notes.v2.md', PROJECTS, PROJECT_MODE, P);
    assert.equal(location.name, 'notes.v2');
    assert.equal(location.ext, '.md');
  });

  it('locates a project file in folder mode', () => {
    assert.deepEqual(plain(locate('/w/alpha/src/main.ts', PROJECTS, FOLDER_MODE, P)), {
      sourcePath: '/w/alpha/src/main.ts',
      project: ALPHA,
      storageRoot: ALPHA_FOLDER_ROOT,
      versionDir: `${ALPHA_FOLDER_ROOT}/src`,
      name: 'main',
      ext: '.ts',
    });
  });

  for (const target of [PROJECT_MODE, FOLDER_MODE]) {
    it(`locates an outside file under _external in ${target.mode} mode`, () => {
      assert.deepEqual(plain(locate('/tmp/notes/todo.txt', PROJECTS, target, P)), {
        sourcePath: '/tmp/notes/todo.txt',
        storageRoot: `${DATA}/_external`,
        versionDir: `${DATA}/_external/tmp/notes`,
        name: 'todo',
        ext: '.txt',
      });
    });
  }

  it('locates an outside dotfile without extension', () => {
    const location = locate('/tmp/.bashrc', PROJECTS, PROJECT_MODE, P);
    assert.equal(location.versionDir, `${DATA}/_external/tmp`);
    assert.equal(location.name, '.bashrc');
    assert.equal(location.ext, '');
  });

  it('locates a file of the inner nested project in that project', () => {
    const location = locate('/w/mono/packages/app/src/a.ts', [OUTER, INNER], PROJECT_MODE, P);
    assert.equal(location.project, INNER);
    assert.equal(location.versionDir, '/w/mono/packages/app/.history/src');
  });

  it('locates an outside Windows file under _external\\C', () => {
    const location = locate('c:\\x\\a.ts', [], { mode: 'project', folder: 'D:\\hist' }, W);
    assert.equal(location.storageRoot, 'D:\\hist\\_external');
    assert.equal(location.versionDir, 'D:\\hist\\_external\\C\\x');
  });
});

describe('storage layout: isHistoryPath', () => {
  it('is true inside a project .history in project mode', () => {
    assert.equal(isHistoryPath(`/w/alpha/.history/src/main_${TS}.ts`, PROJECTS, PROJECT_MODE, P), true);
  });

  it('is true for the .history folder itself', () => {
    assert.equal(isHistoryPath('/w/alpha/.history', PROJECTS, PROJECT_MODE, P), true);
  });

  it('is true inside a leftover .history in folder mode', () => {
    assert.equal(isHistoryPath('/w/alpha/.history/src/x.ts', PROJECTS, FOLDER_MODE, P), true);
  });

  for (const target of [PROJECT_MODE, FOLDER_MODE]) {
    it(`is true anywhere in the storage folder in ${target.mode} mode`, () => {
      assert.equal(isHistoryPath(`${DATA}/other-12345678/a.ts`, PROJECTS, target, P), true);
      assert.equal(isHistoryPath(`${DATA}/_external/tmp/a_${TS}.ts`, PROJECTS, target, P), true);
    });
  }

  it('is false for a project source file', () => {
    assert.equal(isHistoryPath('/w/alpha/src/main.ts', PROJECTS, PROJECT_MODE, P), false);
  });

  it('is false for a folder that only starts with .history', () => {
    assert.equal(isHistoryPath('/w/alpha/.historyx/a.ts', PROJECTS, PROJECT_MODE, P), false);
  });

  it('is false for a folder that only starts with the storage folder path', () => {
    assert.equal(isHistoryPath('/data-old/a.ts', PROJECTS, PROJECT_MODE, P), false);
  });

  it('is false for a .history folder of a closed project', () => {
    assert.equal(isHistoryPath('/w/gamma/.history/a.ts', PROJECTS, PROJECT_MODE, P), false);
  });
});

describe('storage layout: splitStoragePath', () => {
  it('splits a version in a project .history', () => {
    assert.deepEqual(plain(splitStoragePath(`/w/alpha/.history/src/main_${TS}.ts`, PROJECTS, PROJECT_MODE, P)), {
      storageRoot: '/w/alpha/.history',
      project: ALPHA,
      sourceDir: '/w/alpha/src',
      fileName: `main_${TS}.ts`,
    });
  });

  it('maps a file directly in the root to the project root', () => {
    const split = splitStoragePath(`/w/alpha/.history/LICENSE_${TS}`, PROJECTS, PROJECT_MODE, P);
    assert.ok(split);
    assert.equal(split.sourceDir, '/w/alpha');
  });

  it('splits a version in a folder mode root', () => {
    assert.deepEqual(plain(splitStoragePath(`${ALPHA_FOLDER_ROOT}/src/main_${TS}.ts`, PROJECTS, FOLDER_MODE, P)), {
      storageRoot: ALPHA_FOLDER_ROOT,
      project: ALPHA,
      sourceDir: '/w/alpha/src',
      fileName: `main_${TS}.ts`,
    });
  });

  it('still splits project.json in a folder mode root', () => {
    const split = splitStoragePath(`${ALPHA_FOLDER_ROOT}/project.json`, PROJECTS, FOLDER_MODE, P);
    assert.ok(split);
    assert.equal(split.sourceDir, '/w/alpha');
    assert.equal(split.fileName, 'project.json');
  });

  it('splits a leftover .history in folder mode', () => {
    assert.deepEqual(plain(splitStoragePath(`/w/alpha/.history/src/main_${TS}.ts`, PROJECTS, FOLDER_MODE, P)), {
      storageRoot: '/w/alpha/.history',
      project: ALPHA,
      sourceDir: '/w/alpha/src',
      fileName: `main_${TS}.ts`,
    });
  });

  it('splits a version under _external without a project', () => {
    assert.deepEqual(plain(splitStoragePath(`${DATA}/_external/tmp/notes/todo_${TS}.txt`, PROJECTS, PROJECT_MODE, P)), {
      storageRoot: `${DATA}/_external`,
      sourceDir: '/tmp/notes',
      fileName: `todo_${TS}.txt`,
    });
  });

  it('maps a file directly in _external to /', () => {
    const split = splitStoragePath(`${DATA}/_external/x_${TS}`, PROJECTS, FOLDER_MODE, P);
    assert.ok(split);
    assert.equal(split.sourceDir, '/');
  });

  it('maps a Windows _external path back to the drive', () => {
    const split = splitStoragePath(`D:\\hist\\_external\\C\\x\\a_${TS}.ts`, [], { mode: 'project', folder: 'D:\\hist' }, W);
    assert.ok(split);
    assert.equal(split.sourceDir, 'c:\\x');
    assert.equal(split.fileName, `a_${TS}.ts`);
  });

  it('splits a version of the inner nested project in its own .history', () => {
    const split = splitStoragePath(`/w/mono/packages/app/.history/src/a_${TS}.ts`, [OUTER, INNER], PROJECT_MODE, P);
    assert.ok(split);
    assert.equal(split.project, INNER);
    assert.equal(split.sourceDir, '/w/mono/packages/app/src');
  });

  for (const [label, filePath, target] of [
    ['a source file', '/w/alpha/src/main.ts', PROJECT_MODE],
    ['a project .history root itself', '/w/alpha/.history', PROJECT_MODE],
    ['a folder mode root itself', ALPHA_FOLDER_ROOT, FOLDER_MODE],
    ['_external itself', `${DATA}/_external`, PROJECT_MODE],
    ['another project root in the storage folder', `${DATA}/other-12345678/a_${TS}.ts`, FOLDER_MODE],
    ['a folder mode root while in project mode', `${ALPHA_FOLDER_ROOT}/src/main_${TS}.ts`, PROJECT_MODE],
    ['a .history of a closed project', `/w/gamma/.history/a_${TS}.ts`, PROJECT_MODE],
    ['a path outside everything', `/elsewhere/a_${TS}.ts`, FOLDER_MODE],
  ] as const) {
    it(`is undefined for ${label}`, () => {
      assert.equal(splitStoragePath(filePath, PROJECTS, target, P), undefined);
    });
  }
});
