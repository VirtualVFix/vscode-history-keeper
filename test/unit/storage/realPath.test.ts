// resolveRealPath: the real path of a path that may not exist yet, over a stand-in for `fs.realpath`.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { resolveRealPath } from '../../../src/core/storage/realPath';

/** A `realpath` for a disk where `/link` points to `/real` and only these folders exist. */
async function realpath(target: string): Promise<string> {
  const existing = new Set(['/', '/real', '/real/proj', '/link']);
  const resolved = target === '/link' || target.startsWith('/link/') ? '/real' + target.slice('/link'.length) : target;
  if (!existing.has(resolved)) {
    throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
  }
  return resolved;
}

describe('resolveRealPath', () => {
  it('resolves a link in a path that exists', async () => {
    assert.equal(await resolveRealPath('/link/proj', path.posix, realpath), '/real/proj');
  });

  it('resolves the nearest existing parent of a path that does not exist and keeps the rest', async () => {
    assert.equal(await resolveRealPath('/link/proj/new/deeper', path.posix, realpath), '/real/proj/new/deeper');
  });

  it('gives a path that does not exist under a plain folder back as it is', async () => {
    assert.equal(await resolveRealPath('/nowhere/at/all', path.posix, realpath), '/nowhere/at/all');
  });

  it('gives the path back when nothing in it resolves, not even the root', async () => {
    const nothing = (): Promise<string> => Promise.reject(new Error('EIO'));
    assert.equal(await resolveRealPath('/a/b', path.posix, nothing), '/a/b');
  });
});
