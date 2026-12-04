// Save and purge rules: byte comparison, which versions a purge drops, which version a save merges into, and sorting.
import * as assert from 'node:assert/strict';
import { mergeTarget, newestFirst, sameBytes, selectPurge, type PurgeLimits } from '../../../src/core/storage/rules';
import { VERSION_KINDS } from '../../../src/model';
import { DAY, NOW, SECOND, pathsOf, utf8, version } from './helpers';

const NO_LIMITS: PurgeLimits = { daysLimit: 0, maxVersionsPerFile: 0 };

describe('storage rules: sameBytes', () => {
  it('is true for equal bytes', () => {
    assert.equal(sameBytes(utf8('hello'), utf8('hello')), true);
  });

  it('is true for two empty arrays', () => {
    assert.equal(sameBytes(new Uint8Array(0), new Uint8Array(0)), true);
  });

  it('is false for different sizes', () => {
    assert.equal(sameBytes(utf8('hello'), utf8('hello!')), false);
  });

  it('is false for the same size with a different byte', () => {
    assert.equal(sameBytes(utf8('hello'), utf8('hellp')), false);
  });

  it('is false when only the last byte differs', () => {
    const a = new Uint8Array(4096);
    const b = new Uint8Array(4096);
    b[4095] = 1;
    assert.equal(sameBytes(a, b), false);
  });
});

describe('storage rules: selectPurge', () => {
  const old40 = version('/h/main_40.ts', NOW - 40 * DAY);
  const old31 = version('/h/main_31.ts', NOW - 31 * DAY);
  const old29 = version('/h/main_29.ts', NOW - 29 * DAY);
  const old1 = version('/h/main_01.ts', NOW - 1 * DAY);
  const fresh = version('/h/main_00.ts', NOW);

  it('drops nothing with no limits', () => {
    assert.deepEqual(selectPurge([old40, old31, old29, fresh], NOW, NO_LIMITS), []);
  });

  it('drops nothing from an empty list', () => {
    assert.deepEqual(selectPurge([], NOW, { daysLimit: 30, maxVersionsPerFile: 1 }), []);
  });

  it('drops versions older than daysLimit days', () => {
    assert.deepEqual(pathsOf(selectPurge([fresh, old29, old31, old40], NOW, { daysLimit: 30, maxVersionsPerFile: 0 })), [old40.versionPath, old31.versionPath]);
  });

  it('keeps a version exactly daysLimit days old', () => {
    const edge = version('/h/edge.ts', NOW - 30 * DAY);
    assert.deepEqual(selectPurge([edge], NOW, { daysLimit: 30, maxVersionsPerFile: 0 }), []);
  });

  it('drops a version one millisecond past daysLimit days', () => {
    const past = version('/h/past.ts', NOW - 30 * DAY - 1);
    assert.deepEqual(pathsOf(selectPurge([past], NOW, { daysLimit: 30, maxVersionsPerFile: 0 })), [past.versionPath]);
  });

  it('drops nothing by age when daysLimit is 0', () => {
    const ancient = version('/h/ancient.ts', NOW - 4000 * DAY);
    assert.deepEqual(selectPurge([ancient, fresh], NOW, { daysLimit: 0, maxVersionsPerFile: 0 }), []);
  });

  it('keeps the newest maxVersionsPerFile versions', () => {
    assert.deepEqual(pathsOf(selectPurge([old29, fresh, old1, old31], NOW, { daysLimit: 0, maxVersionsPerFile: 2 })), [old31.versionPath, old29.versionPath]);
  });

  it('drops nothing by count when maxVersionsPerFile is 0', () => {
    assert.deepEqual(selectPurge([old1, old29, fresh], NOW, { daysLimit: 0, maxVersionsPerFile: 0 }), []);
  });

  it('drops nothing when there are no more versions than the limit', () => {
    assert.deepEqual(selectPurge([old1, fresh], NOW, { daysLimit: 0, maxVersionsPerFile: 2 }), []);
  });

  it('applies both limits at once, listing each dropped version once', () => {
    const dropped = selectPurge([fresh, old1, old29, old31, old40], NOW, { daysLimit: 30, maxVersionsPerFile: 2 });
    assert.deepEqual(pathsOf(dropped), [old40.versionPath, old31.versionPath, old29.versionPath]);
  });

  it('returns the dropped versions oldest first whatever the input order', () => {
    const dropped = selectPurge([old31, fresh, old40, old29], NOW, { daysLimit: 0, maxVersionsPerFile: 1 });
    assert.deepEqual(pathsOf(dropped), [old40.versionPath, old31.versionPath, old29.versionPath]);
  });

  it('breaks a time tie by versionPath, keeping the greater one', () => {
    const a = version('/h/a.ts', NOW);
    const b = version('/h/b.ts', NOW);
    assert.deepEqual(pathsOf(selectPurge([b, a], NOW, { daysLimit: 0, maxVersionsPerFile: 1 })), [a.versionPath]);
  });

  it('never drops the version at keepPath, however old', () => {
    assert.deepEqual(pathsOf(selectPurge([old40, old31, fresh], NOW, { daysLimit: 30, maxVersionsPerFile: 0 }, old40.versionPath)), [old31.versionPath]);
  });

  it('counts the kept version toward maxVersionsPerFile', () => {
    // The oldest is kept, so only one more fits under a limit of 2: the newest.
    const dropped = selectPurge([old40, old29, old1, fresh], NOW, { daysLimit: 0, maxVersionsPerFile: 2 }, old40.versionPath);
    assert.deepEqual(pathsOf(dropped), [old29.versionPath, old1.versionPath]);
  });

  it('keeps only the kept version under a limit of 1', () => {
    const dropped = selectPurge([old1, fresh, old40], NOW, { daysLimit: 0, maxVersionsPerFile: 1 }, old40.versionPath);
    assert.deepEqual(pathsOf(dropped), [old1.versionPath, fresh.versionPath]);
  });

  it('ignores a keepPath that is not in the list', () => {
    assert.deepEqual(pathsOf(selectPurge([old40, fresh], NOW, { daysLimit: 30, maxVersionsPerFile: 0 }, '/h/missing.ts')), [old40.versionPath]);
  });

  it('does not change the input array', () => {
    const input = [fresh, old40, old1];
    selectPurge(input, NOW, { daysLimit: 30, maxVersionsPerFile: 1 });
    assert.deepEqual(pathsOf(input), [fresh.versionPath, old40.versionPath, old1.versionPath]);
  });
});

describe('storage rules: mergeTarget', () => {
  const newest = version('/h/main_a.ts', NOW);

  it('is undefined without a newest version', () => {
    assert.equal(mergeTarget(undefined, 'save', undefined, NOW + 5 * SECOND, 60), undefined);
  });

  it('is undefined when the window is 0', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW + 1 * SECOND, 0), undefined);
  });

  it('gives the newest for a save inside the window', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW + 30 * SECOND, 60), newest);
  });

  it('gives the newest for a save at the same time', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW, 60), newest);
  });

  it('gives the newest just before the window ends', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW + 60 * SECOND - 1, 60), newest);
  });

  it('is undefined exactly at the end of the window', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW + 60 * SECOND, 60), undefined);
  });

  it('is undefined outside the window', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW + 120 * SECOND, 60), undefined);
  });

  it('is undefined for a time before the newest', () => {
    assert.equal(mergeTarget(newest, 'save', undefined, NOW - 1 * SECOND, 60), undefined);
  });

  it('folds a disk version into a disk version', () => {
    const disk = version('/h/main_d.ts', NOW, 'disk');
    assert.equal(mergeTarget(disk, 'disk', undefined, NOW + 5 * SECOND, 60), disk);
  });

  it('does not fold a save into a disk version', () => {
    const disk = version('/h/main_d.ts', NOW, 'disk');
    assert.equal(mergeTarget(disk, 'save', undefined, NOW + 5 * SECOND, 60), undefined);
  });

  it('does not fold a disk version into a save', () => {
    assert.equal(mergeTarget(newest, 'disk', undefined, NOW + 5 * SECOND, 60), undefined);
  });

  for (const kind of VERSION_KINDS.filter((k) => k !== 'save' && k !== 'disk')) {
    it(`never merges away a newest ${kind}`, () => {
      const kept = version('/h/main_k.ts', NOW, kind);
      assert.equal(mergeTarget(kept, 'save', undefined, NOW + 5 * SECOND, 60), undefined);
    });

    it(`never merges a new ${kind} into the newest save`, () => {
      assert.equal(mergeTarget(newest, kind, undefined, NOW + 5 * SECOND, 60), undefined);
    });
  }

  it('does not merge a save that has a note', () => {
    assert.equal(mergeTarget(newest, 'save', 'kept by hand', NOW + 5 * SECOND, 60), undefined);
  });

  it('does not merge into a newest version that has a note', () => {
    const noted = version('/h/main_n.ts', NOW, 'save', 'kept by hand');
    assert.equal(mergeTarget(noted, 'save', undefined, NOW + 5 * SECOND, 60), undefined);
  });
});

describe('storage rules: newestFirst', () => {
  it('sorts by time, newest first', () => {
    const a = version('/h/a.ts', NOW - 2 * DAY);
    const b = version('/h/b.ts', NOW);
    const c = version('/h/c.ts', NOW - DAY);
    assert.deepEqual(pathsOf(newestFirst([a, b, c])), ['/h/b.ts', '/h/c.ts', '/h/a.ts']);
  });

  it('sorts a time tie by versionPath descending', () => {
    assert.deepEqual(pathsOf(newestFirst([version('/h/a.ts', NOW), version('/h/c.ts', NOW), version('/h/b.ts', NOW)])), ['/h/c.ts', '/h/b.ts', '/h/a.ts']);
  });

  it('returns a new array and leaves the input alone', () => {
    const input = [version('/h/a.ts', NOW - DAY), version('/h/b.ts', NOW)];
    const sorted = newestFirst(input);
    assert.notEqual(sorted, input);
    assert.deepEqual(pathsOf(input), ['/h/a.ts', '/h/b.ts']);
  });
});
