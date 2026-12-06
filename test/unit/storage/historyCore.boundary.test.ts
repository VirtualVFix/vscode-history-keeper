// HistoryCore stays inside the physical folder of each storage root (HK-08). A link inside a root that leads out of it
// is refused for writes, reads, listings and deletes, with one warning per refused path. A link at or above a root is a
// configured alias and keeps working. Every link here points into the fake disk of the test itself.
import * as assert from 'node:assert/strict';
import { FakeFileSystem } from './fakeFileSystem';
import { ALPHA_HASH, NOW, NOW_STAMP, SECOND, harness, sidecarText, utf8, type Harness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const HIST = '/w/alpha/.history';
/** Lexically inside the alpha root, physically `/elsewhere/data` once linked. */
const DIR = `${HIST}/src`;
const ELSEWHERE = '/elsewhere';
const OUTSIDE_DIR = `${ELSEWHERE}/data`;
const T1 = '20261201090000';
const T2 = '20261202090000';

/** The version path of `main.ts` at a timestamp, in the lexical version folder. */
function mainAt(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

/** The files under `folder` with their text. */
function filesUnder(fs: FakeFileSystem, folder: string): Record<string, string> {
  const all = fs.snapshot();
  return Object.fromEntries(Object.entries(all).filter(([filePath]) => filePath.startsWith(folder + '/')));
}

/**
 * Project mode, with `/w/alpha/.history/src` a link to `/elsewhere/data`. That folder holds an unrelated file and two
 * files whose names read as versions of `src/main.ts`, one with a sidecar. The source file has new text.
 */
function escapingHarness(settings: Partial<Harness['settings']> = {}): Harness {
  const h = harness({ settings });
  h.fs.writeOutside(`${OUTSIDE_DIR}/unrelated.txt`, 'not history');
  h.fs.writeOutside(`${OUTSIDE_DIR}/main_${T1}.ts`, 'looks like a version');
  h.fs.writeOutside(`${OUTSIDE_DIR}/main_${T2}.ts`, 'looks like another version');
  h.fs.writeOutside(`${OUTSIDE_DIR}/main_${T2}.ts.meta.json`, sidecarText({ kind: 'checkpoint', note: 'not ours' }));
  h.fs.mkdirOutside(HIST);
  h.fs.symlink(DIR, OUTSIDE_DIR);
  h.fs.writeOutside(SRC, 'new text');
  return h;
}

/** The warnings that name `somePath`. */
function warningsAbout(h: Harness, somePath: string): string[] {
  return h.log.warnings.filter((message) => message.includes(somePath));
}

describe('FakeFileSystem: links to files', () => {
  it('lists a link to a file as a fileLink, and reads and writes reach the file it points to', async () => {
    const fs = new FakeFileSystem();
    fs.writeOutside('/real/a.txt', 'a');
    fs.symlink('/d/link.txt', '/real/a.txt');
    assert.deepEqual(await fs.readDirectory('/d'), [['link.txt', 'fileLink']]);
    assert.equal((await fs.stat('/d/link.txt'))?.type, 'file');
    assert.equal(new TextDecoder().decode(await fs.readFile('/d/link.txt')), 'a');
    await fs.writeFile('/d/link.txt', utf8('b'));
    assert.equal(fs.text('/real/a.txt'), 'b');
    assert.equal(await fs.realPath('/d/link.txt'), '/real/a.txt');
  });

  it('lists a link to a missing file as a symlink', async () => {
    const fs = new FakeFileSystem();
    fs.symlink('/d/dead.txt', '/real/missing.txt');
    assert.deepEqual(await fs.readDirectory('/d'), [['dead.txt', 'symlink']]);
    assert.equal(await fs.stat('/d/dead.txt'), undefined);
  });
});

describe('HistoryCore: a folder inside a storage root that links out of it (HK-08)', () => {
  it('HK-08: an ordinary save writes nothing into the folder the link leads to', async () => {
    const h = escapingHarness();
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.saveVersion(SRC, { kind: 'save' }).catch(() => undefined);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it('HK-08: a save whose version folder leads out of the root rejects', async () => {
    const h = escapingHarness();
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'save' }));
  });

  it('HK-08: a checkpoint with a note writes no sidecar into the folder the link leads to', async () => {
    const h = escapingHarness();
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'before refactor', content: utf8('checkpoint') }).catch(() => undefined);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it('HK-08: retention after a save deletes none of the version-like files the link leads to', async () => {
    const h = escapingHarness({ daysLimit: 0, maxVersionsPerFile: 1 });
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.saveVersion(SRC, { kind: 'save' }).catch(() => undefined);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it('HK-08: Delete Version removes nothing reached through the link', async () => {
    const h = escapingHarness();
    const before = filesUnder(h.fs, ELSEWHERE);
    const throughLink = { sourcePath: SRC, versionPath: mainAt(T1), timestamp: T1, time: NOW - 3 * 24 * 3600 * SECOND, kind: 'save' as const };
    await h.core.deleteVersions([throughLink]).catch(() => undefined);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it('HK-08: Delete File History removes nothing reached through the link', async () => {
    const h = escapingHarness();
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.deleteFileHistory(SRC).catch(() => 0);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it('HK-08: lists none of the files the link leads to as versions', async () => {
    const h = escapingHarness();
    const listed = await h.core.listVersions(SRC).catch(() => []);
    assert.deepEqual(listed, []);
  });

  it('HK-08: logs a warning that names the refused path', async () => {
    const h = escapingHarness();
    await h.core.saveVersion(SRC, { kind: 'save' }).catch(() => undefined);
    assert.ok(warningsAbout(h, DIR).length > 0, `expected a warning about ${DIR}, got ${JSON.stringify(h.log.warnings)}`);
  });

  it('HK-08: logs the refusal once for two saves through the same folder', async () => {
    const h = escapingHarness();
    await h.core.saveVersion(SRC, { kind: 'save' }).catch(() => undefined);
    h.now = NOW + 5 * SECOND;
    h.fs.writeOutside(SRC, 'newer text');
    await h.core.saveVersion(SRC, { kind: 'save' }).catch(() => undefined);
    assert.equal(warningsAbout(h, DIR).length, 1, JSON.stringify(h.log.warnings));
  });
});

describe('HistoryCore: links that keep working (HK-08)', () => {
  it('HK-08: saves and lists through a .history folder that is itself a link', async () => {
    const h = harness();
    h.fs.mkdirOutside('/store/alpha-history');
    h.fs.symlink(HIST, '/store/alpha-history');
    h.fs.writeOutside(SRC, 'text');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.text(`/store/alpha-history/src/main_${NOW_STAMP}.ts`), 'text');
    assert.deepEqual(
      (await h.core.listVersions(SRC)).map((v) => v.versionPath),
      [mainAt(NOW_STAMP)],
    );
  });

  it('HK-08: saves and lists through a storage folder that is a link, in folder mode', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '/data' } });
    h.fs.mkdirOutside('/mnt/store');
    h.fs.symlink('/data', '/mnt/store');
    h.fs.writeOutside(SRC, 'text');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.text(`/mnt/store/alpha-${ALPHA_HASH}/src/main_${NOW_STAMP}.ts`), 'text');
    assert.deepEqual(
      (await h.core.listVersions(SRC)).map((v) => v.versionPath),
      [`/data/alpha-${ALPHA_HASH}/src/main_${NOW_STAMP}.ts`],
    );
  });

  it('HK-08: saves a file outside every project through a storage folder that is a link', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '/data' } });
    h.fs.mkdirOutside('/mnt/store');
    h.fs.symlink('/data', '/mnt/store');
    h.fs.writeOutside('/tmp/notes.txt', 'notes');
    await h.core.saveVersion('/tmp/notes.txt', { kind: 'save' });
    assert.equal(h.fs.text(`/mnt/store/_external/tmp/notes_${NOW_STAMP}.txt`), 'notes');
    assert.equal((await h.core.listVersions('/tmp/notes.txt')).length, 1);
  });

  it('HK-08: saves through a project root whose parent folder is a link', async () => {
    const h = harness();
    h.fs.mkdirOutside('/real/w/alpha');
    h.fs.symlink('/w', '/real/w');
    h.fs.writeOutside(SRC, 'text');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.text(`/real/w/alpha/.history/src/main_${NOW_STAMP}.ts`), 'text');
  });

  it('HK-08: saves through a link inside the root that stays inside the root', async () => {
    const h = harness();
    h.fs.mkdirOutside(`${HIST}/moved-src`);
    h.fs.symlink(DIR, `${HIST}/moved-src`);
    h.fs.writeOutside(SRC, 'text');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.text(`${HIST}/moved-src/main_${NOW_STAMP}.ts`), 'text');
    assert.equal((await h.core.listVersions(SRC)).length, 1);
  });

  it('HK-08: logs no warning for a configured alias', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '/data' } });
    h.fs.mkdirOutside('/mnt/store');
    h.fs.symlink('/data', '/mnt/store');
    h.fs.writeOutside(SRC, 'text');
    await h.core.saveVersion(SRC, { kind: 'save' });
    await h.core.listVersions(SRC);
    assert.deepEqual(h.log.warnings, []);
  });
});

describe('HistoryCore: a file inside a storage root that links out of it (HK-08)', () => {
  const SECRET = `${ELSEWHERE}/secret.txt`;
  const SECRET_META = `${ELSEWHERE}/secret.meta.json`;

  /** Project mode with a real version folder. Files outside it hold bytes the store must not touch. */
  function leafHarness(settings: Partial<Harness['settings']> = {}): Harness {
    const h = harness({ settings });
    h.fs.writeOutside(SECRET, 'outside bytes');
    h.fs.writeOutside(SECRET_META, sidecarText({ kind: 'checkpoint', note: 'outside note' }));
    h.fs.mkdirOutside(DIR);
    h.fs.writeOutside(SRC, 'new text');
    return h;
  }

  it('HK-08: a checkpoint writes no sidecar through a sidecar path that links to a file outside', async () => {
    const h = leafHarness();
    h.fs.symlink(`${mainAt(NOW_STAMP)}.meta.json`, SECRET_META);
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'mine', content: utf8('checkpoint') }).catch(() => undefined);
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
  });

  it('HK-08: does not list a version-named link to a file outside the root', async () => {
    const h = leafHarness();
    h.fs.symlink(mainAt(T1), SECRET);
    const listed = await h.core.listVersions(SRC).catch(() => []);
    assert.deepEqual(listed.map((v) => v.versionPath), []);
  });

  it('HK-08: readVersion of a version-named link to a file outside does not return its bytes', async () => {
    const h = leafHarness();
    h.fs.symlink(mainAt(T1), SECRET);
    const linked = { sourcePath: SRC, versionPath: mainAt(T1), timestamp: T1, time: NOW - 3 * 24 * 3600 * SECOND, kind: 'save' as const };
    const bytes = await h.core.readVersion(linked).catch(() => undefined);
    assert.notDeepEqual(bytes, utf8('outside bytes'));
  });

  it('HK-08: retention leaves a version-named link to a file outside alone', async () => {
    const h = leafHarness({ daysLimit: 0, maxVersionsPerFile: 1 });
    h.fs.symlink(mainAt(T1), SECRET);
    await h.core.saveVersion(SRC, { kind: 'save' }).catch(() => undefined);
    assert.equal(h.fs.linkTarget(mainAt(T1)), SECRET);
    assert.equal(h.fs.text(SECRET), 'outside bytes');
  });

  it('HK-08: does not take a version\'s kind or note from a sidecar that links to a file outside', async () => {
    const h = leafHarness();
    h.fs.writeOutside(mainAt(T1), 'a real version');
    h.fs.symlink(`${mainAt(T1)}.meta.json`, SECRET_META);
    const listed = await h.core.listVersions(SRC).catch(() => []);
    assert.ok(listed.every((v) => v.note !== 'outside note'), JSON.stringify(listed));
  });
});
