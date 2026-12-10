// HistoryCore.saveVersion decides retention and the same-second replace from file names (HK-29): a changed save on a
// file with many sidecars reads at most the newest version's sidecar, while merge protection, versions added by another
// program and the kinds and notes a listing shows stay right.
import * as assert from 'node:assert/strict';
import { FakeFileSystem } from './fakeFileSystem';
import { NOW, NOW_STAMP, SECOND, harness, savedVersion, sidecarText, stamp, utf8, type Harness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const DIR = '/w/alpha/.history/src';
const VERSIONS = 1000;
/** Most sidecars a changed save may read on the large fixture. */
const MAX_SIDECAR_READS = 2;
/**
 * Most real paths a changed save may resolve on the large fixture: the folders on the way and the few files it touches,
 * never one per listed entry.
 */
const MAX_REAL_PATHS = 20;
/**
 * How long a test on the 1,000-version fixture may take. Alone it takes about 50 ms, but late in a full unit run on
 * Node 22 one took over 2 s, mocha's default, with other test containers sharing the CPU: the fixture's cost grows with
 * what ran before it in the process, while the counts it checks stay the same.
 */
const LARGE_FIXTURE_TIMEOUT_MS = 30_000;

/** The version path of `main.ts` at a timestamp. */
function mainAt(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

/** The 14-digit timestamp of a time, from its local parts. */
function stampOf(time: number): string {
  const d = new Date(time);
  return stamp(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
}

/** The note the fixture gives the checkpoint at index `i` (0 is the oldest). */
function noteOf(i: number): string {
  return `checkpoint ${i}`;
}

/**
 * Writes `count` checkpoints of `main.ts`, each with a sidecar and a note, one every `step` ms, the newest `newestAge`
 * ms before `NOW`. Returns their version paths, oldest first.
 */
function writeCheckpoints(fs: FakeFileSystem, count: number, step: number, newestAge: number): string[] {
  const paths: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const versionPath = mainAt(stampOf(NOW - newestAge - (count - 1 - i) * step));
    fs.writeOutside(versionPath, `content ${i}`);
    fs.writeOutside(`${versionPath}.meta.json`, sidecarText({ kind: 'checkpoint', note: noteOf(i) }));
    paths.push(versionPath);
  }
  return paths;
}

/** The sidecars read since the call log was last cleared. */
function sidecarReads(h: Harness): string[] {
  return h.fs
    .callsOf('readFile', 'readFileUpTo')
    .map((call) => call.path)
    .filter((filePath) => filePath.endsWith('.meta.json'));
}

describe('HistoryCore.saveVersion: sidecar reads on a file with many versions (HK-29)', function () {
  this.timeout(LARGE_FIXTURE_TIMEOUT_MS);

  it(`HK-29: a changed save with no count limit reads at most ${MAX_SIDECAR_READS} of ${VERSIONS} sidecars`, async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0 } });
    writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 60 * SECOND);
    h.fs.writeOutside(SRC, 'changed text');
    h.fs.clearCalls();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    const reads = sidecarReads(h);
    assert.ok(reads.length <= MAX_SIDECAR_READS, `read ${reads.length} sidecars`);
  });

  it(`HK-29: a held save written at the end of the window reads at most ${MAX_SIDECAR_READS} of ${VERSIONS} sidecars`, async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0, mergeWindow: 60 } });
    writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 10 * SECOND);
    h.fs.writeOutside(SRC, 'first change');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW + 5 * SECOND;
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('changed text'), time: NOW + 5 * SECOND });
    h.fs.clearCalls();
    await h.timers.advanceTo(NOW + 60 * SECOND);
    assert.equal(h.fs.text(mainAt(stampOf(NOW + 5 * SECOND))), 'changed text');
    const reads = sidecarReads(h);
    assert.ok(reads.length <= MAX_SIDECAR_READS, `read ${reads.length} sidecars`);
  });

  it(`HK-29: a changed save that drops the oldest of ${VERSIONS} versions reads at most ${MAX_SIDECAR_READS} sidecars`, async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: VERSIONS } });
    const [oldest] = writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 60 * SECOND);
    assert.ok(oldest);
    h.fs.writeOutside(SRC, 'changed text');
    h.fs.clearCalls();
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    const reads = sidecarReads(h);
    assert.ok(reads.length <= MAX_SIDECAR_READS, `read ${reads.length} sidecars`);
    assert.equal(outcome.purged, 1);
    assert.equal(h.fs.isFile(oldest), false);
    assert.equal(h.fs.isFile(`${oldest}.meta.json`), false);
  });
});

describe('HistoryCore.saveVersion: what stays right with name-only retention (HK-29)', function () {
  this.timeout(LARGE_FIXTURE_TIMEOUT_MS);

  it('HK-29: a save inside the merge window does not replace a newest checkpoint with a note', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0, mergeWindow: 60 } });
    const paths = writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 10 * SECOND);
    const newest = paths[paths.length - 1];
    assert.ok(newest);
    h.fs.writeOutside(SRC, 'changed text');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.replaced, undefined);
    assert.equal(h.fs.text(newest), `content ${VERSIONS - 1}`);
    assert.deepEqual(JSON.parse(h.fs.text(`${newest}.meta.json`) ?? 'null'), { kind: 'checkpoint', note: noteOf(VERSIONS - 1) });
  });

  it("HK-29: the version written at the window's end keeps the plain save that opened the window", async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    writeCheckpoints(h.fs, 3, 60 * SECOND, 120 * SECOND);
    h.now = NOW - 10 * SECOND;
    h.fs.writeOutside(SRC, 'plain');
    const first = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW;
    assert.equal((await h.core.saveVersion(SRC, { kind: 'save', content: utf8('changed text'), time: NOW })).saved, false);
    await h.timers.advanceTo(NOW + 60 * SECOND);
    assert.equal(h.fs.text(first.version.versionPath), 'plain');
    assert.equal(h.fs.text(mainAt(NOW_STAMP)), 'changed text');
  });

  it('HK-29: retention counts a version another program added between two saves', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 2, skipUnchanged: false } });
    h.now = NOW - 60 * SECOND;
    h.fs.writeOutside(SRC, 'first');
    const first = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    const added = mainAt(stampOf(NOW - 30 * SECOND));
    h.fs.writeOutside(`${added}.meta.json`, sidecarText({ kind: 'checkpoint', note: 'from another window' }));
    h.fs.writeOutside(added, 'added');
    h.now = NOW;
    h.fs.writeOutside(SRC, 'second');
    const second = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(second.purged, 1);
    assert.equal(h.fs.isFile(first.version.versionPath), false);
    assert.deepEqual(h.fs.filePaths(DIR), [added, `${added}.meta.json`, mainAt(NOW_STAMP)].sort());
  });

  it('HK-29: a same-second save still replaces a version another program wrote at that name', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(NOW_STAMP), 'written outside');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('saved') }));
    assert.equal(outcome.replaced?.versionPath, mainAt(NOW_STAMP));
    assert.equal(h.fs.text(mainAt(NOW_STAMP)), 'saved');
  });

  it('HK-29: a same-second save reports the kind and note of the checkpoint it replaces', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(NOW_STAMP), 'checkpoint');
    h.fs.writeOutside(`${mainAt(NOW_STAMP)}.meta.json`, sidecarText({ kind: 'checkpoint', note: 'before refactor' }));
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('saved') }));
    assert.equal(outcome.replaced?.kind, 'checkpoint');
    assert.equal(outcome.replaced?.note, 'before refactor');
  });

  it('HK-29: listVersions after a save on the large fixture still gives each version its kind and note', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0 } });
    const paths = writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 60 * SECOND);
    h.fs.writeOutside(SRC, 'changed text');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    const listed = await h.core.listVersions(SRC);
    assert.equal(listed.length, VERSIONS + 1);
    assert.deepEqual(
      listed.slice(0, 3).map((v) => [v.versionPath, v.kind, v.note]),
      [
        [mainAt(NOW_STAMP), 'save', undefined],
        [paths[VERSIONS - 1], 'checkpoint', noteOf(VERSIONS - 1)],
        [paths[VERSIONS - 2], 'checkpoint', noteOf(VERSIONS - 2)],
      ],
    );
    const oldest = listed[listed.length - 1];
    assert.deepEqual([oldest?.versionPath, oldest?.kind, oldest?.note], [paths[0], 'checkpoint', noteOf(0)]);
  });
});

describe('HistoryCore.saveVersion: real paths resolved on a file with many versions (M2)', function () {
  this.timeout(LARGE_FIXTURE_TIMEOUT_MS);

  /** The real paths resolved since the call log was last cleared. */
  function realPathCalls(h: Harness): number {
    return h.fs.callsOf('realPath').length;
  }

  it(`M2: a changed save among ${VERSIONS} versions resolves at most ${MAX_REAL_PATHS} real paths`, async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0 } });
    writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 60 * SECOND);
    h.fs.writeOutside(SRC, 'changed text');
    h.fs.clearCalls();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    const resolved = realPathCalls(h);
    assert.ok(resolved <= MAX_REAL_PATHS, `resolved ${resolved} real paths`);
  });

  it(`M2: a changed save that drops the oldest of ${VERSIONS} versions resolves at most ${MAX_REAL_PATHS} real paths`, async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: VERSIONS } });
    writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 60 * SECOND);
    h.fs.writeOutside(SRC, 'changed text');
    h.fs.clearCalls();
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    const resolved = realPathCalls(h);
    assert.equal(outcome.purged, 1);
    assert.ok(resolved <= MAX_REAL_PATHS, `resolved ${resolved} real paths`);
  });

  it(`M2: listing the versions among ${VERSIONS} resolves at most ${MAX_REAL_PATHS} real paths`, async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 0 } });
    writeCheckpoints(h.fs, VERSIONS, 60 * SECOND, 60 * SECOND);
    h.fs.clearCalls();
    assert.equal((await h.core.listVersions(SRC)).length, VERSIONS);
    const resolved = realPathCalls(h);
    assert.ok(resolved <= MAX_REAL_PATHS, `resolved ${resolved} real paths`);
  });
});

describe('HistoryCore: a link to a file named like a version, inside the root (M2)', () => {
  const T_OLD = '20261001090000';
  const LINKED = mainAt(T_OLD);
  /** A file inside the same root that the link points to: nothing the guard would refuse. */
  const TARGET = '/w/alpha/.history/kept/data.bin';

  /** Project mode with one real version and a version-named link to a file in the same root. */
  function linkHarness(settings: Partial<Harness['settings']> = {}): Harness {
    const h = harness({ settings });
    h.fs.writeOutside(mainAt('20261203090000'), 'a real version');
    h.fs.writeOutside(TARGET, 'linked bytes');
    h.fs.symlink(LINKED, TARGET);
    h.fs.writeOutside(SRC, 'changed text');
    return h;
  }

  it('M2: listVersions does not list it', async () => {
    const h = linkHarness();
    assert.deepEqual(
      (await h.core.listVersions(SRC)).map((v) => v.versionPath),
      [mainAt('20261203090000')],
    );
  });

  it('M2: listFiles counts no version for it', async () => {
    const h = linkHarness();
    const files = await h.core.listFiles({ name: 'alpha', root: '/w/alpha' });
    assert.deepEqual(
      files.flatMap((file) => file.versions.map((v) => v.versionPath)),
      [mainAt('20261203090000')],
    );
  });

  it('M2: retention after a save leaves the link and the file it points to', async () => {
    const h = linkHarness({ daysLimit: 1, maxVersionsPerFile: 1 });
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.linkTarget(LINKED), TARGET);
    assert.equal(h.fs.text(TARGET), 'linked bytes');
  });

  it('M2: purge leaves the link and the file it points to', async () => {
    const h = linkHarness({ daysLimit: 1, maxVersionsPerFile: 1 });
    await h.core.purge();
    assert.equal(h.fs.linkTarget(LINKED), TARGET);
    assert.equal(h.fs.text(TARGET), 'linked bytes');
  });
});
