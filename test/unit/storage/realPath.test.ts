// resolveRealPath: the real path of a path that may not exist yet, over a stand-in for `fs.realpath`.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { resolveRealPath, UnresolvedPathError } from '../../../src/core/storage/realPath';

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
    const nothing = (): Promise<string> => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    assert.equal(await resolveRealPath('/a/b', path.posix, nothing), '/a/b');
  });
});

/**
 * A `realpath` for a disk where `/real/proj/loop` is a link loop: every path at or under it fails with `ELOOP`, so it
 * exists but can't be resolved. `/real/proj/locked` is a folder that can't be searched: paths under it fail with
 * `EACCES`. Everything else is as in `realpath` above.
 */
async function realpathWithUnresolved(target: string): Promise<string> {
  const under = (folder: string): boolean => target === folder || target.startsWith(folder + '/');
  if (under('/real/proj/loop')) {
    throw Object.assign(new Error(`ELOOP: ${target}`), { code: 'ELOOP' });
  }
  if (target.startsWith('/real/proj/locked/')) {
    throw Object.assign(new Error(`EACCES: ${target}`), { code: 'EACCES' });
  }
  if (target === '/real/proj/locked') {
    return target;
  }
  return realpath(target);
}

describe('resolveRealPath: a part that exists but cannot be resolved (HK-08)', () => {
  it('HK-08: rejects a path under a link loop instead of treating the loop as a missing name', async () => {
    await assert.rejects(resolveRealPath('/real/proj/loop/new', path.posix, realpathWithUnresolved));
  });

  it('HK-08: rejects a link loop itself instead of treating it as a missing name', async () => {
    await assert.rejects(resolveRealPath('/real/proj/loop', path.posix, realpathWithUnresolved));
  });

  it('HK-08: rejects a path whose lookup is denied instead of treating it as a missing name', async () => {
    await assert.rejects(resolveRealPath('/real/proj/locked/new', path.posix, realpathWithUnresolved));
  });

  it('HK-08: still resolves a plain new path next to a link loop', async () => {
    assert.equal(await resolveRealPath('/link/proj/fresh/name', path.posix, realpathWithUnresolved), '/real/proj/fresh/name');
  });
});

/** The answer of an `lstat` for an entry that is a plain folder or file. */
const plainEntry = { isSymbolicLink: (): boolean => false };
/** The answer of an `lstat` for a symbolic link. */
const linkEntry = { isSymbolicLink: (): boolean => true };

/** An `lstat` failure for a name that isn't there. */
function noEntry(target: string): Error {
  return Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
}

describe('resolveRealPath: an entry that appears or vanishes while it is looked up (HK-08)', () => {
  it('HK-08: resolves a folder that appears between the realpath and the lstat instead of refusing it', async () => {
    let created = false;
    // The folder is missing for the first realpath, and there when the lstat looks: another save created it meanwhile.
    const racing = async (target: string): Promise<string> => {
      if (target === '/real/proj/appears' && created) {
        return target;
      }
      return realpath(target);
    };
    const lstat = async (): Promise<typeof plainEntry> => {
      created = true;
      return plainEntry;
    };
    assert.equal(await resolveRealPath('/real/proj/appears', path.posix, racing, lstat), '/real/proj/appears');
  });

  it('HK-08: resolves a path under a folder that appears between the realpath and the lstat, keeping the rest', async () => {
    let created = false;
    const racing = async (target: string): Promise<string> => {
      if (target === '/real/proj/appears' && created) {
        return target;
      }
      return realpath(target);
    };
    const lstat = async (target: string): Promise<typeof plainEntry> => {
      if (target !== '/real/proj/appears') {
        throw noEntry(target);
      }
      created = true;
      return plainEntry;
    };
    assert.equal(await resolveRealPath('/real/proj/appears/new', path.posix, racing, lstat), '/real/proj/appears/new');
  });

  it('HK-08: treats a folder that vanishes again between the realpath and the lstat as missing', async () => {
    let looks = 0;
    // The first lstat finds the folder, the retry of the realpath misses it, and the next lstat finds nothing.
    const lstat = async (target: string): Promise<typeof plainEntry> => {
      looks += 1;
      if (looks > 1) {
        throw noEntry(target);
      }
      return plainEntry;
    };
    assert.equal(await resolveRealPath('/real/proj/gone/new', path.posix, realpath, lstat), '/real/proj/gone/new');
  });

  it('HK-08: rejects a link that still does not resolve on the retry', async () => {
    await assert.rejects(resolveRealPath('/real/proj/dangling', path.posix, realpath, async () => linkEntry));
  });

  it('HK-08: resolves a link whose target appears between the realpath and the lstat', async () => {
    let targetThere = false;
    const racing = async (target: string): Promise<string> => (target === '/real/proj/late' && targetThere ? '/real/proj' : realpath(target));
    const lstat = async (): Promise<typeof linkEntry> => {
      targetThere = true;
      return linkEntry;
    };
    assert.equal(await resolveRealPath('/real/proj/late', path.posix, racing, lstat), '/real/proj');
  });
});

/** An error with a Node error code, as `fs` throws them. */
function failure(code: string, target: string): Error {
  return Object.assign(new Error(`${code}: ${target}`), { code });
}

/** An `lstat` that finds a plain entry at each of `plain`, a link at each of `links`, and nothing anywhere else. */
function probeOf(plain: readonly string[], links: readonly string[] = []): (target: string) => Promise<typeof plainEntry> {
  return async (target) => {
    if (plain.includes(target)) {
      return plainEntry;
    }
    if (links.includes(target)) {
      return linkEntry;
    }
    throw noEntry(target);
  };
}

/** Whether `error` is the error resolveRealPath throws for a part that exists but can't be resolved. */
function isUnresolved(error: unknown): boolean {
  return error instanceof UnresolvedPathError;
}

describe('resolveRealPath: an entry that realpath keeps missing on every try (HK-08)', () => {
  // `/link/proj/flicker` isn't in the `realpath` stand-in, so every realpath of it fails with ENOENT.
  it("HK-08: resolves a plain entry that realpath keeps missing to its parent's real path and its name", async () => {
    assert.equal(await resolveRealPath('/link/proj/flicker', path.posix, realpath, probeOf(['/link/proj/flicker'])), '/real/proj/flicker');
  });

  it('HK-08: resolves a new path under a plain entry that realpath keeps missing, keeping the rest', async () => {
    assert.equal(
      await resolveRealPath('/link/proj/flicker/new', path.posix, realpath, probeOf(['/link/proj/flicker'])),
      '/real/proj/flicker/new',
    );
  });

  it('HK-08: still rejects a link that realpath keeps missing', async () => {
    await assert.rejects(resolveRealPath('/link/proj/ghost', path.posix, realpath, probeOf([], ['/link/proj/ghost'])), isUnresolved);
  });
});

describe('resolveRealPath: a realpath failure other than a missing name, with a probe (HK-08)', () => {
  for (const code of ['EACCES', 'EIO', 'EPERM']) {
    it(`HK-08: resolves a plain entry whose realpath fails with ${code} to its parent's real path and its name`, async () => {
      const failing = async (target: string): Promise<string> =>
        target === '/link/proj/odd' || target === '/real/proj/odd' ? Promise.reject(failure(code, target)) : realpath(target);
      assert.equal(await resolveRealPath('/link/proj/odd', path.posix, failing, probeOf(['/link/proj/odd'])), '/real/proj/odd');
    });
  }

  it('HK-08: resolves a new path under a plain entry whose realpath fails with EACCES, keeping the rest', async () => {
    const failing = async (target: string): Promise<string> =>
      target === '/link/proj/odd' || target === '/real/proj/odd' ? Promise.reject(failure('EACCES', target)) : realpath(target);
    assert.equal(await resolveRealPath('/link/proj/odd/new', path.posix, failing, probeOf(['/link/proj/odd'])), '/real/proj/odd/new');
  });

  it('HK-08: still rejects a link loop that lstat shows as a link', async () => {
    await assert.rejects(resolveRealPath('/real/proj/loop', path.posix, realpathWithUnresolved, probeOf([], ['/real/proj/loop'])), isUnresolved);
  });

  it('HK-08: still rejects a path under a link loop when lstat fails there with ELOOP', async () => {
    const lstat = async (target: string): Promise<typeof plainEntry> => {
      if (target.startsWith('/real/proj/loop/')) {
        throw failure('ELOOP', target);
      }
      return probeOf([], ['/real/proj/loop'])(target);
    };
    await assert.rejects(resolveRealPath('/real/proj/loop/new', path.posix, realpathWithUnresolved, lstat), isUnresolved);
  });

  it('HK-08: still rejects a denied lookup when lstat fails with EACCES too', async () => {
    const lstat = async (target: string): Promise<typeof plainEntry> => {
      if (target.startsWith('/real/proj/locked/')) {
        throw failure('EACCES', target);
      }
      return probeOf(['/real/proj/locked'])(target);
    };
    await assert.rejects(resolveRealPath('/real/proj/locked/new', path.posix, realpathWithUnresolved, lstat), isUnresolved);
  });
});
