// burstGroupOf puts a changed path in the group whose burst detector counts it: the outermost workspace folder that
// contains it, so nested workspace folders count as one group under the outer one, or one group for every path outside
// the workspace folders. A build in one folder then can't drop the changes waiting in another.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { burstGroupOf } from '../../../src/core/rules/burst';

const P = path.posix;
const W = path.win32;

/** The name of the group of paths outside every workspace folder, as the burst warning says it. */
const OUTSIDE_NAME = 'files outside the workspace folders';

const APP = { name: 'app', root: '/w/app' };
const APP2 = { name: 'app2', root: '/w/app2' };
const DOCS = { name: 'docs', root: '/w/docs' };
const LIB = { name: 'lib', root: '/w/app/packages/lib' };

describe('burstGroupOf', () => {
  it('puts a path inside a workspace folder in that folder group, named after the folder', () => {
    assert.equal(burstGroupOf('/w/app/src/main.ts', [APP, DOCS], P).name, 'app');
  });

  it('gives two paths of the same folder the same group key', () => {
    const first = burstGroupOf('/w/app/src/main.ts', [APP, DOCS], P);
    const second = burstGroupOf('/w/app/README.md', [APP, DOCS], P);
    assert.equal(first.key, second.key);
  });

  it('gives paths of two different folders different group keys', () => {
    const app = burstGroupOf('/w/app/src/main.ts', [APP, DOCS], P);
    const docs = burstGroupOf('/w/docs/guide.md', [APP, DOCS], P);
    assert.equal(docs.name, 'docs');
    assert.notEqual(app.key, docs.key);
  });

  it('puts the folder root itself in that folder group', () => {
    assert.equal(burstGroupOf('/w/app', [APP, DOCS], P).name, 'app');
  });

  it('accepts a folder root written with a trailing separator', () => {
    assert.equal(burstGroupOf('/w/app/src/main.ts', [{ name: 'app', root: '/w/app/' }], P).name, 'app');
  });

  it('puts a path of a nested folder in the outer folder group, named after the outer folder, whatever the order of the folder list', () => {
    const inner = '/w/app/packages/lib/src/index.ts';
    assert.equal(burstGroupOf(inner, [APP, LIB], P).name, 'app');
    assert.equal(burstGroupOf(inner, [LIB, APP], P).name, 'app');
  });

  it('keeps a path of the outer folder that is not under the nested one in the outer folder', () => {
    assert.equal(burstGroupOf('/w/app/src/main.ts', [APP, LIB], P).name, 'app');
    assert.equal(burstGroupOf('/w/app/packages/other/a.ts', [LIB, APP], P).name, 'app');
  });

  it('gives a path of a nested folder and a path of its outer folder the same group key, whatever the order of the folder list', () => {
    for (const folders of [
      [APP, LIB],
      [LIB, APP],
    ]) {
      const inner = burstGroupOf('/w/app/packages/lib/a.ts', folders, P);
      const outer = burstGroupOf('/w/app/a.ts', folders, P);
      assert.equal(inner.key, outer.key, `different keys with the folders ${JSON.stringify(folders.map((folder) => folder.name))}`);
    }
  });

  it('puts a path of a folder nested two levels deep in the outermost folder group, whatever the order of the folder list', () => {
    const middle = { name: 'packages', root: '/w/app/packages' };
    const deep = '/w/app/packages/lib/src/index.ts';
    assert.equal(burstGroupOf(deep, [LIB, middle, APP], P).name, 'app');
    assert.equal(burstGroupOf(deep, [APP, LIB, middle], P).name, 'app');
    assert.equal(burstGroupOf(deep, [middle, APP, LIB], P).name, 'app');
  });

  it('gives a nested folder its own group when its outer folder is not a workspace folder', () => {
    assert.equal(burstGroupOf('/w/app/packages/lib/a.ts', [LIB, DOCS], P).name, 'lib');
  });

  it('gives a nested folder the same group key as the outer folder written with a trailing separator', () => {
    const outerWithSeparator = { name: 'app', root: '/w/app/' };
    const inner = burstGroupOf('/w/app/packages/lib/a.ts', [LIB, outerWithSeparator], P);
    const outer = burstGroupOf('/w/app/a.ts', [LIB, outerWithSeparator], P);
    assert.equal(inner.name, 'app');
    assert.equal(inner.key, outer.key);
  });

  it('puts a path outside every workspace folder in the outside group, named for the warning', () => {
    assert.equal(burstGroupOf('/elsewhere/notes.md', [APP, DOCS], P).name, OUTSIDE_NAME);
  });

  it('puts every path in the outside group when there are no workspace folders', () => {
    assert.equal(burstGroupOf('/w/app/src/main.ts', [], P).name, OUTSIDE_NAME);
  });

  it('gives two paths outside the workspace folders the same group key', () => {
    const first = burstGroupOf('/elsewhere/notes.md', [APP, DOCS], P);
    const second = burstGroupOf('/tmp/build/out.js', [APP, DOCS], P);
    assert.equal(first.key, second.key);
  });

  it('gives the outside group a key no workspace folder group has', () => {
    const outside = burstGroupOf('/elsewhere/notes.md', [APP, DOCS], P);
    const app = burstGroupOf('/w/app/a.ts', [APP, DOCS], P);
    const docs = burstGroupOf('/w/docs/a.md', [APP, DOCS], P);
    assert.notEqual(outside.key, app.key);
    assert.notEqual(outside.key, docs.key);
  });

  it('does not mix a folder with a sibling whose name starts with the same text', () => {
    const app = burstGroupOf('/w/app/a.ts', [APP, APP2], P);
    const app2 = burstGroupOf('/w/app2/a.ts', [APP, APP2], P);
    assert.equal(app.name, 'app');
    assert.equal(app2.name, 'app2');
    assert.notEqual(app.key, app2.key);
  });

  it('puts a path of a sibling with a shared name prefix outside when only the shorter folder is open', () => {
    assert.equal(burstGroupOf('/w/app2/a.ts', [APP], P).name, OUTSIDE_NAME);
  });

  it('gives two folders of the same name but different roots different group keys', () => {
    const first = { name: 'src', root: '/a/src' };
    const second = { name: 'src', root: '/b/src' };
    const one = burstGroupOf('/a/src/x.ts', [first, second], P);
    const other = burstGroupOf('/b/src/x.ts', [first, second], P);
    assert.equal(one.name, 'src');
    assert.equal(other.name, 'src');
    assert.notEqual(one.key, other.key);
  });

  it('keeps a folder name with non-ASCII letters as it is', () => {
    const folder = { name: 'café-проект', root: '/w/café-проект' };
    assert.equal(burstGroupOf('/w/café-проект/заметки.md', [folder], P).name, 'café-проект');
  });

  it('puts every path in the group of a folder at the file system root, even one inside another open folder', () => {
    const top = { name: 'top', root: '/' };
    assert.equal(burstGroupOf('/etc/hosts', [top, APP], P).name, 'top');
    assert.equal(burstGroupOf('/w/app/a.ts', [top, APP], P).name, 'top');
    assert.equal(burstGroupOf('/w/app/a.ts', [APP, top], P).name, 'top');
  });

  describe('case, as the containment rule has it', () => {
    it('compares posix paths with case: a path that differs only in case is outside', () => {
      assert.equal(burstGroupOf('/W/App/a.ts', [APP], P).name, OUTSIDE_NAME);
    });

    it('compares Windows paths without case', () => {
      const folder = { name: 'app', root: 'c:\\w\\app' };
      const upper = burstGroupOf('C:\\W\\App\\a.ts', [folder], W);
      const lower = burstGroupOf('c:\\w\\app\\b.ts', [folder], W);
      assert.equal(upper.name, 'app');
      assert.equal(upper.key, lower.key);
    });

    it('does not mix Windows siblings whose names start with the same text', () => {
      const app = { name: 'app', root: 'C:\\w\\app' };
      const app2 = { name: 'app2', root: 'C:\\w\\app2' };
      assert.equal(burstGroupOf('C:\\w\\app2\\a.ts', [app, app2], W).name, 'app2');
      assert.equal(burstGroupOf('C:\\w\\app2\\a.ts', [app], W).name, OUTSIDE_NAME);
    });

    it('puts a Windows path of a nested folder in the outer folder group, whatever the case of the roots', () => {
      const outer = { name: 'app', root: 'C:\\w\\app' };
      const inner = { name: 'lib', root: 'c:\\W\\App\\packages\\lib' };
      const nested = burstGroupOf('c:\\w\\app\\packages\\lib\\a.ts', [inner, outer], W);
      const top = burstGroupOf('C:\\w\\app\\a.ts', [inner, outer], W);
      assert.equal(nested.name, 'app');
      assert.equal(nested.key, top.key);
    });
  });
});
