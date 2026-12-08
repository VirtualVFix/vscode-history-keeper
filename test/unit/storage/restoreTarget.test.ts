// The resolver behind Restore Version (HK-32): the version it writes holds the bytes the user was asked about.
import * as assert from 'node:assert/strict';
import { identityOf, matchesIdentity, resolveRestoreTarget, type CandidateStep } from '../../../src/core/storage/restoreTarget';

/** A version as the resolver sees one: a path and the bytes behind it. */
interface Entry {
  readonly versionPath: string;
}

const PICKED = '/h/src/a_20261201090000.ts';
const MOVED = '/h/history-2026-12.zip/src/a_20261201090000.ts';
const OTHER_PART = '/h/history-2026-12.p2.zip/src/a_20261201090000.ts';
const PICKED_BYTES = new TextEncoder().encode('picked π ≈ 3.14\n');
const OTHER_BYTES = new TextEncoder().encode('another revision of the same second\n');
/** The same size as `PICKED_BYTES` with other content, so only the CRC-32 tells them apart. */
const SAME_SIZE_BYTES = new TextEncoder().encode('PICKED π ≈ 3.14\n');

const identity = identityOf(PICKED, PICKED_BYTES);

/** A reader over `files`, a map of version path to bytes: a path not in it can't be read. Counts its reads. */
function reader(files: Record<string, Uint8Array>): { read: (entry: Entry) => Promise<Uint8Array>; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    read: (entry) => {
      reads.push(entry.versionPath);
      const bytes = files[entry.versionPath];
      return bytes === undefined ? Promise.reject(new Error('gone')) : Promise.resolve(bytes);
    },
  };
}

/** A step that finds `paths`. */
function finds(...paths: string[]): CandidateStep<Entry> {
  return () => Promise.resolve(paths.map((versionPath) => ({ versionPath })));
}

describe('identityOf and matchesIdentity', () => {
  it('records the path, the size and the CRC-32 of the bytes', () => {
    assert.equal(identityOf(PICKED, new TextEncoder().encode('123456789')).crc32, 0xcbf43926);
    assert.deepEqual({ path: identity.versionPath, size: identity.size }, { path: PICKED, size: PICKED_BYTES.byteLength });
  });

  it('matches the same bytes', () => {
    assert.equal(matchesIdentity(PICKED_BYTES.slice(), identity), true);
  });

  it('does not match bytes of another size', () => {
    assert.equal(matchesIdentity(OTHER_BYTES, identity), false);
  });

  it('does not match bytes of the same size with another CRC-32', () => {
    assert.equal(SAME_SIZE_BYTES.byteLength, PICKED_BYTES.byteLength, 'setup: the sizes differ');
    assert.equal(matchesIdentity(SAME_SIZE_BYTES, identity), false);
  });

  it('matches empty bytes with the identity of empty bytes', () => {
    assert.equal(matchesIdentity(new Uint8Array(0), identityOf(PICKED, new Uint8Array(0))), true);
  });
});

describe('resolveRestoreTarget', () => {
  it('takes the exact path when its bytes match, and returns the bytes it read', async () => {
    const { read } = reader({ [PICKED]: PICKED_BYTES });

    const resolved = await resolveRestoreTarget(identity, [finds(PICKED)], read);

    assert.equal(resolved?.version.versionPath, PICKED);
    assert.deepEqual(resolved?.bytes, PICKED_BYTES);
  });

  it('takes nothing when the exact path now holds another revision', async () => {
    const { read } = reader({ [PICKED]: OTHER_BYTES });

    assert.equal(await resolveRestoreTarget(identity, [finds(PICKED)], read), undefined);
  });

  it('takes nothing when the exact path now holds bytes of the same size and another CRC-32', async () => {
    const { read } = reader({ [PICKED]: SAME_SIZE_BYTES });

    assert.equal(await resolveRestoreTarget(identity, [finds(PICKED)], read), undefined);
  });

  it('takes a moved copy of the same bytes when the exact path is gone', async () => {
    const { read } = reader({ [MOVED]: PICKED_BYTES });

    const resolved = await resolveRestoreTarget(identity, [finds(), finds(MOVED)], read);

    assert.equal(resolved?.version.versionPath, MOVED);
    assert.deepEqual(resolved?.bytes, PICKED_BYTES);
  });

  it('skips a candidate of the same name with other bytes and takes a later one that matches', async () => {
    const { read } = reader({ [OTHER_PART]: OTHER_BYTES, [MOVED]: PICKED_BYTES });

    const resolved = await resolveRestoreTarget(identity, [finds(OTHER_PART, MOVED)], read);

    assert.equal(resolved?.version.versionPath, MOVED);
  });

  it('prefers the exact path to a later step that also matches', async () => {
    const { read } = reader({ [PICKED]: PICKED_BYTES, [MOVED]: PICKED_BYTES });

    const resolved = await resolveRestoreTarget(identity, [finds(PICKED), finds(MOVED)], read);

    assert.equal(resolved?.version.versionPath, PICKED);
  });

  it('takes nothing when no candidate holds the picked bytes', async () => {
    const { read } = reader({ [OTHER_PART]: OTHER_BYTES, [MOVED]: SAME_SIZE_BYTES });

    assert.equal(await resolveRestoreTarget(identity, [finds(PICKED), finds(OTHER_PART, MOVED)], read), undefined);
  });

  it('takes nothing when there are no candidates', async () => {
    const { read, reads } = reader({});

    assert.equal(await resolveRestoreTarget(identity, [finds(), finds()], read), undefined);
    assert.deepEqual(reads, []);
  });

  it('skips a candidate that can not be read and goes on to the next', async () => {
    const { read } = reader({ [MOVED]: PICKED_BYTES });

    const resolved = await resolveRestoreTarget(identity, [finds(PICKED, MOVED)], read);

    assert.equal(resolved?.version.versionPath, MOVED);
  });

  it('reads a version once when several steps name it', async () => {
    const { read, reads } = reader({ [PICKED]: OTHER_BYTES });

    await resolveRestoreTarget(identity, [finds(PICKED), finds(PICKED), finds(PICKED)], read);

    assert.deepEqual(reads, [PICKED]);
  });

  it('does not run a later step once an earlier one found a match', async () => {
    const { read } = reader({ [PICKED]: PICKED_BYTES });
    let laterRan = false;
    const later: CandidateStep<Entry> = () => {
      laterRan = true;
      return Promise.resolve([]);
    };

    await resolveRestoreTarget(identity, [finds(PICKED), later], read);

    assert.equal(laterRan, false);
  });

  it('resolves the identity of an empty version to an empty version', async () => {
    const empty = identityOf(PICKED, new Uint8Array(0));
    const { read } = reader({ [PICKED]: new Uint8Array(0) });

    const resolved = await resolveRestoreTarget(empty, [finds(PICKED)], read);

    assert.equal(resolved?.bytes.byteLength, 0);
  });
});
