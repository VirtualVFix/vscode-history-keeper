// Which version file an editor's resource stands for: a history document, or a plain file inside a storage root.
import * as assert from 'node:assert/strict';
import { HISTORY_SCHEME } from '../../../src/constants';
import { versionPathOfResource, type ResourceLike } from '../../../src/core/tree/resourceVersion';

const STORAGE = '/p/.history';
const VERSION = `${STORAGE}/src/main_20261121100000.ts`;

/** A storage check that takes every path under `/p/.history/` as history. */
function inStorage(path: string): boolean {
  return path.startsWith(`${STORAGE}/`);
}

/** A resource with `scheme` and `fsPath`. */
function resource(scheme: string, fsPath: string): ResourceLike {
  return { scheme, fsPath };
}

describe('versionPathOfResource', () => {
  it('gives the path of a historykeeper: document', () => {
    assert.equal(versionPathOfResource(resource(HISTORY_SCHEME, VERSION), inStorage), VERSION);
  });

  it('gives the path of a historykeeper: document even when the storage check says it is not history', () => {
    assert.equal(
      versionPathOfResource(resource(HISTORY_SCHEME, VERSION), () => false),
      VERSION,
    );
  });

  it('gives the path of a file: resource inside a storage root', () => {
    assert.equal(versionPathOfResource(resource('file', VERSION), inStorage), VERSION);
  });

  it('gives the path of a file: resource inside a storage root even when its name is no version name', () => {
    const readme = `${STORAGE}/README.md`;
    assert.equal(versionPathOfResource(resource('file', readme), inStorage), readme);
  });

  it('passes the file: path to the storage check', () => {
    const asked: string[] = [];
    versionPathOfResource(resource('file', VERSION), (path) => {
      asked.push(path);
      return true;
    });
    assert.deepEqual(asked, [VERSION]);
  });

  it('gives undefined for a file: resource outside every storage root', () => {
    assert.equal(versionPathOfResource(resource('file', '/p/src/main.ts'), inStorage), undefined);
  });

  it('gives undefined for a file: resource next to a storage root with a similar name', () => {
    assert.equal(versionPathOfResource(resource('file', '/p/.history-old/src/main_20261121100000.ts'), inStorage), undefined);
  });

  it('gives the path of a file: resource with spaces and non-ASCII letters inside a storage root', () => {
    const path = `${STORAGE}/src/café ünï_20261121100000.ts`;
    assert.equal(versionPathOfResource(resource('file', path), inStorage), path);
  });

  for (const scheme of ['untitled', 'output', 'git', 'vscode-notebook-cell', 'vscode-userdata']) {
    it(`gives undefined for a resource with the ${scheme} scheme, even with a path inside a storage root`, () => {
      assert.equal(versionPathOfResource(resource(scheme, VERSION), inStorage), undefined);
    });
  }

  it('gives undefined for a resource with an empty scheme', () => {
    assert.equal(versionPathOfResource(resource('', VERSION), inStorage), undefined);
  });
});
