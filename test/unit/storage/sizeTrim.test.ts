// selectSizeTrim picks the versions a size trim removes, by `storage.trimOrder`, never the version just written; and
// bytesToFree says how much a project over `storage.maxSizeMB` must lose to get a little under it.
import * as assert from 'node:assert/strict';
import { TRIM_TARGET_RATIO, bytesToFree, selectSizeTrim, type SizedFile, type SizedVersion } from '../../../src/core/storage/sizeTrim';
import type { TrimOrder, Version } from '../../../src/model';

/** A fixed start, so `at(n)` is `n` seconds after it. */
const BASE = Date.UTC(2026, 11, 1, 10, 0, 0);

/** The time `n` seconds after BASE. */
function at(n: number): number {
  return BASE + n * 1000;
}

const A = '/w/alpha/src/a.ts';
const B = '/w/alpha/src/b.ts';

/** A version of `sourcePath` at `at(n)`, named after its source and `n`, with `bytes` freed by removing it. */
function sized(sourcePath: string, n: number, bytes = 100, suffix = ''): SizedVersion {
  const stem = sourcePath.replace(/\.ts$/, '');
  const version: Version = {
    sourcePath,
    versionPath: `/w/alpha/.history${stem.slice('/w/alpha'.length)}_${String(n).padStart(3, '0')}${suffix}.ts`,
    timestamp: '00000000000000',
    time: at(n),
    kind: 'save',
  };
  return { version, bytes };
}

/** One file's history. */
function file(sourcePath: string, ...versions: SizedVersion[]): SizedFile {
  return { sourcePath, versions };
}

const a1 = sized(A, 1);
const b2 = sized(B, 2);
const a3 = sized(A, 3);
const b4 = sized(B, 4);
const a5 = sized(A, 5);

/** a.ts at 1, 3 and 5; b.ts at 2 and 4; 100 bytes each. */
function project(): SizedFile[] {
  return [file(A, a1, a3, a5), file(B, b2, b4)];
}

/** The version paths a pick drops, in the order it picked them. */
function dropped(pick: { readonly drop: readonly Version[] }): string[] {
  return pick.drop.map((version) => version.versionPath);
}

/** The version paths of sized versions, in order. */
function pathsOf(...versions: SizedVersion[]): string[] {
  return versions.map((entry) => entry.version.versionPath);
}

const ORDERS: readonly TrimOrder[] = ['oldestVersions', 'newestVersions', 'oldestFiles'];

describe('selectSizeTrim: oldestVersions', () => {
  it('picks the oldest versions of the project first, across files', () => {
    assert.deepEqual(dropped(selectSizeTrim(project(), 'oldestVersions', 250)), pathsOf(a1, b2, a3));
  });

  it('stops once it has freed freeAtLeast, and is not stuck when it freed exactly that', () => {
    const pick = selectSizeTrim(project(), 'oldestVersions', 200);
    assert.deepEqual(dropped(pick), pathsOf(a1, b2));
    assert.equal(pick.freed, 200);
    assert.equal(pick.stuck, false);
  });

  it('breaks a tie in time by versionPath, ascending', () => {
    const later = sized(A, 1, 100, 'b');
    const earlier = sized(A, 1, 100, 'a');
    const pick = selectSizeTrim([file(A, later, earlier, a5)], 'oldestVersions', 100);
    assert.deepEqual(dropped(pick), pathsOf(earlier));
  });
});

describe('selectSizeTrim: newestVersions', () => {
  it("picks the newest versions first, leaving each file's newest", () => {
    assert.deepEqual(dropped(selectSizeTrim(project(), 'newestVersions', 150)), pathsOf(a3, b2));
  });

  it("never picks a file's newest version, even when nothing else is left", () => {
    const pick = selectSizeTrim(project(), 'newestVersions', 10_000);
    assert.deepEqual(dropped(pick), pathsOf(a3, b2, a1));
    assert.equal(pick.stuck, true);
  });

  it('breaks a tie in time by versionPath, descending', () => {
    const first = sized(A, 2, 100, 'a');
    const second = sized(A, 2, 100, 'b');
    const pick = selectSizeTrim([file(A, first, second, a5)], 'newestVersions', 100);
    assert.deepEqual(dropped(pick), pathsOf(second));
  });

  it("keeps as a file's newest the one with the greater versionPath when two share the newest time", () => {
    const keptNewest = sized(A, 9, 100, 'b');
    const otherNewest = sized(A, 9, 100, 'a');
    const pick = selectSizeTrim([file(A, keptNewest, a1, otherNewest)], 'newestVersions', 10_000);
    assert.deepEqual(dropped(pick), pathsOf(otherNewest, a1));
  });

  it('keeps the only version of a file with one version', () => {
    const only = sized(B, 7);
    const pick = selectSizeTrim([file(A, a1, a3), file(B, only)], 'newestVersions', 10_000);
    assert.ok(!dropped(pick).includes(only.version.versionPath), JSON.stringify(dropped(pick)));
  });
});

describe('selectSizeTrim: oldestFiles', () => {
  it("removes the whole history of the file whose first version is oldest, even when part of it would be enough", () => {
    const pick = selectSizeTrim(project(), 'oldestFiles', 50);
    assert.deepEqual([...dropped(pick)].sort(), pathsOf(a1, a3, a5).sort());
    assert.equal(pick.freed, 300);
  });

  it('moves on to the next file when one whole file is not enough', () => {
    const pick = selectSizeTrim(project(), 'oldestFiles', 350);
    const paths = dropped(pick);
    assert.deepEqual([...paths].sort(), pathsOf(a1, a3, a5, b2, b4).sort());
    const lastOfA = Math.max(...pathsOf(a1, a3, a5).map((path) => paths.indexOf(path)));
    const firstOfB = Math.min(...pathsOf(b2, b4).map((path) => paths.indexOf(path)));
    assert.ok(lastOfA < firstOfB, `a.ts was not taken whole before b.ts: ${JSON.stringify(paths)}`);
  });

  it('orders files by their oldest version, not their newest', () => {
    const early = sized(A, 1);
    const late = sized(A, 100);
    const pick = selectSizeTrim([file(B, sized(B, 2), sized(B, 3)), file(A, late, early)], 'oldestFiles', 1);
    assert.deepEqual([...dropped(pick)].sort(), pathsOf(early, late).sort());
  });

  it('breaks a tie between files by sourcePath, ascending', () => {
    const m = '/w/alpha/m.ts';
    const z = '/w/alpha/z.ts';
    const pick = selectSizeTrim([file(z, sized(z, 1)), file(m, sized(m, 1))], 'oldestFiles', 1);
    assert.deepEqual(dropped(pick), pathsOf(sized(m, 1)));
  });

  it('keeps keepPath, drops the rest of its file, then goes on to the next file', () => {
    const pick = selectSizeTrim(project(), 'oldestFiles', 250, a5.version.versionPath);
    const paths = dropped(pick);
    assert.deepEqual([...paths].sort(), pathsOf(a1, a3, b2, b4).sort());
    assert.equal(pick.freed, 400);
  });

  it('skips a file listed with no versions', () => {
    const pick = selectSizeTrim([file('/w/alpha/empty.ts'), ...project()], 'oldestFiles', 50);
    assert.deepEqual([...dropped(pick)].sort(), pathsOf(a1, a3, a5).sort());
  });
});

describe('selectSizeTrim: the version just written and the edges', () => {
  /** For each order, the version that order would pick first. */
  const FIRST_PICK: Readonly<Record<TrimOrder, SizedVersion>> = { oldestVersions: a1, newestVersions: a3, oldestFiles: a1 };

  for (const order of ORDERS) {
    it(`never picks keepPath under ${order}, even when it would go first`, () => {
      const keep = FIRST_PICK[order].version.versionPath;
      const pick = selectSizeTrim(project(), order, 10_000, keep);
      assert.ok(!dropped(pick).includes(keep), JSON.stringify(dropped(pick)));
      assert.equal(pick.stuck, true);
    });
  }

  /** For each order, the two versions that order would pick first: the versions two saves of one size check wrote. */
  const FIRST_TWO: Readonly<Record<TrimOrder, readonly SizedVersion[]>> = {
    oldestVersions: [a1, b2],
    newestVersions: [a3, b2],
    oldestFiles: [a1, a3],
  };

  for (const order of ORDERS) {
    it(`keeps both paths of a keep set of two under ${order}, even when they would go first`, () => {
      const keep = new Set(pathsOf(...FIRST_TWO[order]));
      const pick = selectSizeTrim(project(), order, 10_000, keep);
      assert.deepEqual(
        dropped(pick).filter((path) => keep.has(path)),
        [],
        JSON.stringify(dropped(pick)),
      );
    });
  }

  it('picks with a keep set of one path as it does with that path alone', () => {
    const keep = a5.version.versionPath;
    for (const order of ORDERS) {
      assert.deepEqual(dropped(selectSizeTrim(project(), order, 250, new Set([keep]))), dropped(selectSizeTrim(project(), order, 250, keep)), order);
    }
  });

  it('keeps nothing back for an empty keep set', () => {
    assert.deepEqual(dropped(selectSizeTrim(project(), 'oldestVersions', 10_000, new Set<string>())), pathsOf(a1, b2, a3, b4, a5));
  });

  it('reports stuck when the versions a keep set holds back are what was needed', () => {
    const pick = selectSizeTrim([file(A, a1, a3)], 'oldestVersions', 200, new Set(pathsOf(a1, a3)));
    assert.deepEqual(pick, { drop: [], freed: 0, stuck: true });
  });

  it('reports stuck, with everything it may remove picked, when that is not enough', () => {
    const pick = selectSizeTrim(project(), 'oldestVersions', 10_000);
    assert.deepEqual(dropped(pick), pathsOf(a1, b2, a3, b4, a5));
    assert.equal(pick.freed, 500);
    assert.equal(pick.stuck, true);
  });

  it("reports stuck under newestVersions when only the version just written and each file's newest are left", () => {
    const pick = selectSizeTrim([file(A, a1, a5), file(B, b4)], 'newestVersions', 500, a5.version.versionPath);
    assert.deepEqual(dropped(pick), pathsOf(a1));
    assert.equal(pick.freed, 100);
    assert.equal(pick.stuck, true);
  });

  for (const order of ORDERS) {
    it(`picks nothing and is not stuck when freeAtLeast is 0, under ${order}`, () => {
      assert.deepEqual(selectSizeTrim(project(), order, 0), { drop: [], freed: 0, stuck: false });
    });
  }

  it('picks nothing and is not stuck when freeAtLeast is negative', () => {
    assert.deepEqual(selectSizeTrim(project(), 'oldestVersions', -5), { drop: [], freed: 0, stuck: false });
  });

  it('picks nothing and reports stuck for a project without versions', () => {
    assert.deepEqual(selectSizeTrim([], 'oldestVersions', 10), { drop: [], freed: 0, stuck: true });
  });

  it('reports freed as the sum of the bytes of what it picked', () => {
    const small = sized(A, 1, 10);
    const middle = sized(B, 2, 20);
    const big = sized(A, 3, 40);
    const pick = selectSizeTrim([file(A, small, big, sized(A, 9)), file(B, middle, sized(B, 8))], 'oldestVersions', 25);
    assert.deepEqual(dropped(pick), pathsOf(small, middle));
    assert.equal(pick.freed, 30);
  });

  it('ignores a keepPath that no file holds', () => {
    assert.deepEqual(dropped(selectSizeTrim(project(), 'oldestVersions', 100, '/w/alpha/.history/src/gone_001.ts')), pathsOf(a1));
  });

  it('gives the same pick whatever order the files and their versions come in', () => {
    const shuffled = [file(B, b4, b2), file(A, a5, a1, a3)];
    for (const order of ORDERS) {
      assert.deepEqual(dropped(selectSizeTrim(shuffled, order, 250)), dropped(selectSizeTrim(project(), order, 250)), order);
    }
  });
});

describe('bytesToFree', () => {
  it('trims to 95% of the limit', () => {
    assert.equal(TRIM_TARGET_RATIO, 0.95);
  });

  it('gives 0 for a project under the limit', () => {
    assert.equal(bytesToFree(900, 1000), 0);
  });

  it('gives 0 for a project exactly at the limit', () => {
    assert.equal(bytesToFree(1000, 1000), 0);
  });

  it('gives what brings a project one byte over the limit down to 95% of it', () => {
    assert.equal(bytesToFree(1001, 1000), 51);
  });

  it('gives what brings a project far over the limit down to 95% of it', () => {
    assert.equal(bytesToFree(5000, 1000), 4050);
  });

  it('rounds the target down to whole bytes', () => {
    assert.equal(bytesToFree(1002, 1001), 52);
  });

  it('gives 0 with the limit 0, which means no limit', () => {
    assert.equal(bytesToFree(10 ** 9, 0), 0);
  });

  it('gives 0 for an empty project with the limit 0', () => {
    assert.equal(bytesToFree(0, 0), 0);
  });

  it('gives 0 for a negative limit', () => {
    assert.equal(bytesToFree(5000, -1), 0);
  });
});
