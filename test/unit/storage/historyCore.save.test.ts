// HistoryCore.saveVersion over the fake disk: names, content, skip rules, same-second replace, merge window, size limit,
// temp file then rename, sidecars, the per-file purge, project.json, outside files and the change it reports.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { assertReadStopsAt, growBeforeRead, GROWN } from './growingFiles';
import { ALPHA_HASH, DATA, FALLBACK, NOW, NOW_STAMP, SECOND, harness, localTime, plain, savedVersion, sidecarText, utf8 } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const DIR = '/w/alpha/.history/src';

/** The version path of `main.ts` at a timestamp. */
function mainAt(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

const V_NOW = mainAt(NOW_STAMP);

describe('HistoryCore.saveVersion: what it writes', () => {
  it('copies the source from disk to <versionDir>/<name>_<timestamp><ext>', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'v1');
  });

  it('returns the version it wrote', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(plain(outcome.version), { sourcePath: SRC, versionPath: V_NOW, timestamp: NOW_STAMP, time: NOW, kind: 'save' });
    assert.equal(outcome.replaced, undefined);
    assert.equal(outcome.purged, 0);
  });

  it('keeps request.content instead of the file on disk', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'on disk');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('given') }));
    assert.equal(h.fs.text(V_NOW), 'given');
  });

  it('does not read the source when content is given', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'on disk');
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('given') });
    assert.deepEqual(h.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === SRC), []);
  });

  it('saves request.content when the source file is missing', async () => {
    const h = harness();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'beforeRestore', content: utf8('restored') }));
    assert.equal(h.fs.text(V_NOW), 'restored');
  });

  it('keeps an empty file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, '');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(V_NOW), '');
  });

  it('keeps binary content byte for byte', async () => {
    const h = harness();
    const bytes = new Uint8Array([0, 255, 13, 10, 0xc3, 0x28]);
    h.fs.writeOutside(SRC, bytes);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(h.fs.bytes(V_NOW), bytes);
  });

  it('floors the clock to the second', async () => {
    const h = harness({ now: NOW + 789 });
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.version.time, NOW);
    assert.equal(outcome.version.timestamp, NOW_STAMP);
  });

  it('names the version after request.time', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'original', time: localTime(2026, 12, 1, 8, 30, 15) + 400 }));
    assert.equal(outcome.version.versionPath, mainAt('20261201083015'));
    assert.equal(outcome.version.time, localTime(2026, 12, 1, 8, 30, 15));
  });

  for (const [source, versionPath] of [
    ['/w/alpha/.env.local', `/w/alpha/.history/.env_${NOW_STAMP}.local`],
    ['/w/alpha/.gitignore', `/w/alpha/.history/.gitignore_${NOW_STAMP}`],
    ['/w/alpha/LICENSE', `/w/alpha/.history/LICENSE_${NOW_STAMP}`],
    ['/w/alpha/notes.v2.md', `/w/alpha/.history/notes.v2_${NOW_STAMP}.md`],
    ['/w/alpha/src/a.test.ts', `${DIR}/a.test_${NOW_STAMP}.ts`],
    ['/w/alpha/app/[id].tsx', `/w/alpha/.history/app/[id]_${NOW_STAMP}.tsx`],
    ['/w/alpha/документы/файл.md', `/w/alpha/.history/документы/файл_${NOW_STAMP}.md`],
  ] as const) {
    it(`names the version of ${path.posix.basename(source)} ${path.posix.basename(versionPath)}`, async () => {
      const h = harness();
      h.fs.writeOutside(source, 'x');
      const outcome = savedVersion(await h.core.saveVersion(source, { kind: 'save' }));
      assert.equal(outcome.version.versionPath, versionPath);
      assert.equal(h.fs.text(versionPath), 'x');
    });
  }

  it('saves into the beta project root for a beta file', async () => {
    const h = harness();
    h.fs.writeOutside('/w/beta/src/util.ts', 'u');
    const outcome = savedVersion(await h.core.saveVersion('/w/beta/src/util.ts', { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `/w/beta/.history/src/util_${NOW_STAMP}.ts`);
  });
});

describe('HistoryCore.saveVersion: temp file then rename', () => {
  it('writes a .hk-tmp file in the version folder and renames it to the version name', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    const writes = h.fs.callsOf('writeFile').filter((call) => call.path.startsWith(DIR + '/'));
    const temp = writes.find((call) => call.path.endsWith('.hk-tmp'));
    assert.ok(temp, `no temp write in ${JSON.stringify(writes)}`);
    assert.equal(path.posix.dirname(temp.path), DIR);
    assert.ok(path.posix.basename(temp.path).startsWith(`main_${NOW_STAMP}.ts.`), temp.path);
    const renames = h.fs.callsOf('rename');
    assert.ok(renames.some((call) => call.path === temp.path && call.to === V_NOW), JSON.stringify(renames));
  });

  it('never writes the version file directly', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.deepEqual(h.fs.callsOf('writeFile').filter((call) => call.path === V_NOW), []);
  });

  it('leaves no temp file behind', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'n' });
    assert.deepEqual(h.fs.filePaths().filter((p) => p.endsWith('.hk-tmp')), []);
  });

  it('rejects when the rename fails and leaves no version file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.isFile(V_NOW), false);
  });

  it('saves again after a failed save, so the write queue keeps going', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.failNext('rename', (call) => call.to === V_NOW);
    await assert.rejects(h.core.saveVersion(SRC, { kind: 'save' }));
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(V_NOW), 'v1');
  });

  it('ends two saves started together in the same second with one version and no temp file', async () => {
    const h = harness();
    const [first, second] = await Promise.all([
      h.core.saveVersion(SRC, { kind: 'save', content: utf8('one') }),
      h.core.saveVersion(SRC, { kind: 'save', content: utf8('two') }),
    ]);
    assert.ok(first.saved && second.saved);
    assert.deepEqual(h.fs.filePaths('/w/alpha/.history'), [V_NOW]);
    assert.equal(h.fs.text(V_NOW), 'two');
  });
});

describe('HistoryCore.saveVersion: same second', () => {
  it('replaces a version with the same timestamp', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.fs.writeOutside(SRC, 'v2');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(h.fs.filePaths('/w/alpha/.history'), [V_NOW]);
    assert.equal(h.fs.text(V_NOW), 'v2');
    assert.equal(outcome.replaced?.versionPath, V_NOW);
    assert.equal(outcome.purged, 0);
  });

  it('replaces within the same second even with mergeWindow 0 and force', async () => {
    const h = harness({ settings: { mergeWindow: 0 } });
    h.fs.writeOutside(V_NOW, 'old');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('new'), force: true }));
    assert.equal(outcome.replaced?.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'new');
  });

  it('removes the old sidecar when a plain save replaces a checkpoint', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, sidecarText({ kind: 'checkpoint', note: 'before refactor' }));
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('saved') }));
    assert.equal(outcome.replaced?.kind, 'checkpoint');
    assert.equal(outcome.version.kind, 'save');
    assert.equal(h.fs.isFile(`${V_NOW}.meta.json`), false);
    assert.equal(h.fs.text(V_NOW), 'saved');
  });

  it('writes the new sidecar when a checkpoint replaces a plain save', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'saved');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('checkpoint'), note: 'n' }));
    assert.equal(outcome.replaced?.kind, 'save');
    assert.deepEqual(JSON.parse(h.fs.text(`${V_NOW}.meta.json`) ?? 'null'), { kind: 'checkpoint', note: 'n' });
  });
});

describe('HistoryCore.saveVersion: skipUnchanged', () => {
  it('skips content equal to the newest version', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'same');
    h.fs.writeOutside(SRC, 'same');
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'unchanged' });
    assert.deepEqual(h.fs.filePaths(DIR), [mainAt('20261204110000')]);
  });

  it('skips a second save of the same file later on', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'same');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW + 10 * SECOND;
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'unchanged' });
  });

  it('compares with the newest version by time, not with older ones', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204100000'), 'older');
    h.fs.writeOutside(mainAt('20261204110000'), 'newer');
    h.fs.writeOutside(SRC, 'older');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
  });

  it('compares request.content when it is given', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'same');
    h.fs.writeOutside(SRC, 'different on disk');
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('same') })), { saved: false, reason: 'unchanged' });
  });

  it('HK-37: reads the newest version only up to the size of the content and one byte more, and saves when it grew after the stat', async () => {
    const h = harness();
    const newest = mainAt('20261204110000');
    h.fs.writeOutside(newest, 'same');
    const growth = growBeforeRead(h.fs, (filePath) => filePath === newest);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('same') }));
    assert.equal(growth.grownPath(), newest, 'setup: the newest version was never read');
    assertReadStopsAt(h.fs, newest, utf8('same').byteLength + 1);
    assert.equal(h.fs.text(newest), GROWN);
  });

  it('saves content of the same size with different bytes', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'abcd');
    h.fs.writeOutside(SRC, 'abce');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(V_NOW), 'abce');
  });

  it('does not read the newest version when the sizes differ', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'short');
    h.fs.writeOutside(SRC, 'a longer text');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(h.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === mainAt('20261204110000')), []);
  });

  it('saves equal content when skipUnchanged is off', async () => {
    const h = harness({ settings: { skipUnchanged: false } });
    h.fs.writeOutside(mainAt('20261204110000'), 'same');
    h.fs.writeOutside(SRC, 'same');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(V_NOW), 'same');
  });

  it('saves equal content with force', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'same');
    h.fs.writeOutside(SRC, 'same');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', force: true }));
    assert.equal(h.fs.text(V_NOW), 'same');
  });

  it('reads the setting on every save', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'same');
    h.fs.writeOutside(SRC, 'same');
    assert.equal((await h.core.saveVersion(SRC, { kind: 'save' })).saved, false);
    h.settings = { ...h.settings, skipUnchanged: false };
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
  });
});

// The window's rules one by one are in historyCore.window.test.ts. These are what a single save sees of it.
describe('HistoryCore.saveVersion: mergeWindow', () => {
  it('defers a save inside the window and keeps the first version as it was', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    h.fs.writeOutside(SRC, 'v1');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW + 30 * SECOND;
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v2'), time: NOW + 30 * SECOND })), { saved: false, reason: 'deferred' });
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW]);
    assert.equal(h.fs.text(V_NOW), 'v1');
  });

  it('writes the deferred save at the end of the window beside the first version', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    h.fs.writeOutside(SRC, 'v1');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW + 30 * SECOND;
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v2'), time: NOW + 30 * SECOND });
    await h.timers.advanceTo(NOW + 60 * SECOND);
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW, mainAt('20261204120030')]);
    assert.equal(h.fs.text(mainAt('20261204120030')), 'v2');
  });

  it('writes a save after the window at once', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    await h.timers.advanceTo(NOW + 60 * SECOND);
    h.fs.writeOutside(SRC, 'v2');
    const second = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(second.replaced, undefined);
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW, mainAt('20261204120100')]);
  });

  it('keeps every save with mergeWindow 0', async () => {
    const h = harness({ settings: { mergeWindow: 0 } });
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    h.now = NOW + 1 * SECOND;
    h.fs.writeOutside(SRC, 'v2');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW, mainAt('20261204120001')]);
  });

  it('writes a forced save inside the window at once and replaces nothing', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    h.fs.writeOutside(SRC, 'v1');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW + 5 * SECOND;
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v2'), force: true }));
    assert.equal(outcome.replaced, undefined);
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW, mainAt('20261204120005')]);
  });

  it('writes a save right after a checkpoint at once and keeps the checkpoint', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('checkpoint'), force: true }));
    h.now = NOW + 5 * SECOND;
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v2') }));
    assert.equal(outcome.replaced, undefined);
    assert.equal(h.fs.text(V_NOW), 'checkpoint');
    assert.equal(h.fs.isFile(`${V_NOW}.meta.json`), true);
  });

  it('writes a save that has a note inside the window at once', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    h.fs.writeOutside(SRC, 'v1');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.now = NOW + 5 * SECOND;
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v2'), note: 'kept' }));
    assert.equal(outcome.replaced, undefined);
    assert.equal(h.fs.text(V_NOW), 'v1');
  });

  it('writes a deferred disk change at the end with its own sidecar, beside the first disk version', async () => {
    const h = harness({ settings: { mergeWindow: 60 } });
    savedVersion(await h.core.saveVersion(SRC, { kind: 'disk', content: utf8('disk 1') }));
    h.now = NOW + 5 * SECOND;
    assert.equal((await h.core.saveVersion(SRC, { kind: 'disk', content: utf8('disk 2'), time: NOW + 5 * SECOND })).saved, false);
    await h.timers.advanceTo(NOW + 60 * SECOND);
    const second = mainAt('20261204120005');
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW, `${V_NOW}.meta.json`, second, `${second}.meta.json`]);
    assert.equal(h.fs.text(V_NOW), 'disk 1');
    assert.equal(h.fs.text(second), 'disk 2');
    assert.equal(JSON.parse(h.fs.text(`${second}.meta.json`) ?? 'null').kind, 'disk');
  });
});

describe('HistoryCore.saveVersion: size limit', () => {
  const MB = 1024 * 1024;

  it('skips a file bigger than maxFileSizeMB', async () => {
    const h = harness({ settings: { maxFileSizeMB: 1 } });
    h.fs.writeOutside(SRC, new Uint8Array(MB + 1));
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'tooLarge' });
    assert.deepEqual(h.fs.filePaths('/w/alpha/.history'), []);
  });

  it('saves a file of exactly maxFileSizeMB', async () => {
    const h = harness({ settings: { maxFileSizeMB: 1 } });
    h.fs.writeOutside(SRC, new Uint8Array(MB));
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
  });

  it('applies a fractional limit', async () => {
    const h = harness({ settings: { maxFileSizeMB: 0.5 } });
    h.fs.writeOutside(SRC, new Uint8Array(600 * 1024));
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'tooLarge' });
  });

  it('checks the size from the stat before reading the file', async () => {
    const h = harness({ settings: { maxFileSizeMB: 1 } });
    h.fs.writeOutside(SRC, new Uint8Array(MB + 1));
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.deepEqual(h.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === SRC), []);
  });

  it('HK-37: reads a file that grew past maxFileSizeMB after the stat only up to the limit and one byte more, and skips it as tooLarge', async () => {
    const h = harness({ settings: { maxFileSizeMB: 1 } });
    h.fs.writeOutside(SRC, new Uint8Array(MB));
    const growth = growBeforeRead(h.fs, (filePath) => filePath === SRC, new Uint8Array(MB + 64 * 1024));
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'tooLarge' });
    assert.equal(growth.grownPath(), SRC, 'setup: the file was never read');
    assertReadStopsAt(h.fs, SRC, MB + 1);
    assert.deepEqual(h.fs.filePaths('/w/alpha/.history'), []);
  });

  it('HK-37: reads a file that grew past a fractional maxFileSizeMB only up to the limit and one byte more', async () => {
    const h = harness({ settings: { maxFileSizeMB: 0.5 } });
    h.fs.writeOutside(SRC, new Uint8Array(MB / 2));
    growBeforeRead(h.fs, (filePath) => filePath === SRC, new Uint8Array(MB));
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'tooLarge' });
    assertReadStopsAt(h.fs, SRC, MB / 2 + 1);
  });

  it('skips too large content even with force', async () => {
    const h = harness({ settings: { maxFileSizeMB: 1 } });
    h.fs.writeOutside(SRC, new Uint8Array(MB + 1));
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'checkpoint', force: true })), { saved: false, reason: 'tooLarge' });
  });

  it('skips too large request.content', async () => {
    const h = harness({ settings: { maxFileSizeMB: 1 } });
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'beforeRestore', content: new Uint8Array(MB + 1) })), { saved: false, reason: 'tooLarge' });
  });

  it('saves any size with maxFileSizeMB 0', async () => {
    const h = harness({ settings: { maxFileSizeMB: 0 } });
    h.fs.writeOutside(SRC, new Uint8Array(8 * MB));
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
  });
});

describe('HistoryCore.saveVersion: skipped sources', () => {
  it('reports a missing source as missing', async () => {
    const h = harness();
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save' })), { saved: false, reason: 'missing' });
    assert.deepEqual(h.fs.filePaths(), []);
  });

  it('reports a folder as missing', async () => {
    const h = harness();
    h.fs.mkdirOutside('/w/alpha/src/lib');
    assert.deepEqual(plain(await h.core.saveVersion('/w/alpha/src/lib', { kind: 'save' })), { saved: false, reason: 'missing' });
  });

  it('refuses a file inside a project .history', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'v1');
    const before = h.fs.snapshot();
    assert.deepEqual(plain(await h.core.saveVersion(V_NOW, { kind: 'save' })), { saved: false, reason: 'insideStorage' });
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('refuses a file inside the storage folder, even with content', async () => {
    const h = harness();
    assert.deepEqual(plain(await h.core.saveVersion(`${FALLBACK}/_external/tmp/a_${NOW_STAMP}.ts`, { kind: 'save', content: utf8('x') })), {
      saved: false,
      reason: 'insideStorage',
    });
    assert.deepEqual(h.fs.filePaths(), []);
  });

  it('refuses a file in a leftover .history in folder mode', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    assert.deepEqual(plain(await h.core.saveVersion('/w/alpha/.history/notes.md', { kind: 'save', content: utf8('x') })), {
      saved: false,
      reason: 'insideStorage',
    });
  });

  it('reports nothing when it keeps nothing', async () => {
    const h = harness();
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.deepEqual(h.changes, []);
  });
});

describe('HistoryCore.saveVersion: sidecars', () => {
  const SIDECAR = `${V_NOW}.meta.json`;

  it('writes no sidecar for a plain save', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.isFile(SIDECAR), false);
  });

  it('writes the kind for a checkpoint as pretty JSON', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'checkpoint' });
    assert.equal(h.fs.text(SIDECAR), '{\n  "kind": "checkpoint"\n}\n');
  });

  for (const kind of ['original', 'disk', 'beforeRestore'] as const) {
    it(`writes a sidecar for kind ${kind}`, async () => {
      const h = harness();
      h.fs.writeOutside(SRC, 'v1');
      const outcome = savedVersion(await h.core.saveVersion(SRC, { kind, force: true }));
      assert.equal(outcome.version.kind, kind);
      assert.deepEqual(JSON.parse(h.fs.text(SIDECAR) ?? 'null'), { kind });
    });
  }

  it('writes a sidecar for a save with a note', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', note: 'kept by hand' }));
    assert.equal(outcome.version.note, 'kept by hand');
    assert.deepEqual(JSON.parse(h.fs.text(SIDECAR) ?? 'null'), { kind: 'save', note: 'kept by hand' });
  });

  it('writes a sidecar for a save with a source', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', source: 'agent' }));
    assert.equal(outcome.version.source, 'agent');
    assert.deepEqual(JSON.parse(h.fs.text(SIDECAR) ?? 'null'), { kind: 'save', source: 'agent' });
  });

  it('writes no sidecar for a save with a blank note', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save', note: '   ' });
    assert.equal(h.fs.isFile(SIDECAR), false);
  });

  it('writes note and source of a checkpoint', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'before refactor', source: 'agent' });
    assert.deepEqual(JSON.parse(h.fs.text(SIDECAR) ?? 'null'), { kind: 'checkpoint', note: 'before refactor', source: 'agent' });
  });

  it('writes the sidecar before the version appears', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'checkpoint' });
    const sidecarWrite = h.fs.calls.findIndex((call) => (call.op === 'writeFile' || call.op === 'rename') && (call.to ?? call.path) === SIDECAR);
    const versionRename = h.fs.calls.findIndex((call) => call.op === 'rename' && call.to === V_NOW);
    assert.ok(sidecarWrite >= 0 && versionRename >= 0, JSON.stringify(h.fs.calls));
    assert.ok(sidecarWrite < versionRename, JSON.stringify(h.fs.calls));
  });
});

describe('HistoryCore.saveVersion: purge after the save', () => {
  it('deletes versions older than daysLimit by the timestamp in the name', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(mainAt('20261020120000'), 'old');
    h.fs.writeOutside(mainAt('20261124120000'), 'recent');
    h.fs.writeOutside(SRC, 'v3');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.purged, 1);
    assert.deepEqual(h.fs.filePaths(DIR), [mainAt('20261124120000'), V_NOW]);
  });

  it('ignores the modification time of old versions', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    // An old name with a fresh mtime goes; a recent name with an old mtime stays.
    h.fs.writeOutside(mainAt('20261020120000'), 'copied lately', NOW);
    h.fs.writeOutside(mainAt('20261124120000'), 'copied long ago', localTime(2020, 1, 1));
    h.fs.writeOutside(SRC, 'v3');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(h.fs.filePaths(DIR), [mainAt('20261124120000'), V_NOW]);
  });

  it('keeps every version with daysLimit 0', async () => {
    const h = harness({ settings: { daysLimit: 0 } });
    h.fs.writeOutside(mainAt('20200101000000'), 'ancient');
    h.fs.writeOutside(SRC, 'v2');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.purged, 0);
    assert.deepEqual(h.fs.filePaths(DIR), [mainAt('20200101000000'), V_NOW]);
  });

  it('keeps at most maxVersionsPerFile versions', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 2 } });
    h.fs.writeOutside(mainAt('20261201000000'), 'a');
    h.fs.writeOutside(mainAt('20261202000000'), 'b');
    h.fs.writeOutside(mainAt('20261203000000'), 'c');
    h.fs.writeOutside(SRC, 'd');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.purged, 2);
    assert.deepEqual(h.fs.filePaths(DIR), [mainAt('20261203000000'), V_NOW]);
  });

  it('never deletes the version it just wrote, even when it is older than daysLimit', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(SRC, 'original');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'original', time: localTime(2025, 1, 1, 9, 0, 0) }));
    assert.equal(outcome.purged, 0);
    assert.equal(h.fs.text(mainAt('20250101090000')), 'original');
  });

  it('never deletes the version it just wrote under maxVersionsPerFile 1, even when a newer one exists', async () => {
    const h = harness({ settings: { daysLimit: 0, maxVersionsPerFile: 1 } });
    h.fs.writeOutside(mainAt('20261204110000'), 'newer');
    h.fs.writeOutside(SRC, 'original');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'original', time: localTime(2026, 12, 4, 10, 0, 0) }));
    assert.equal(outcome.purged, 1);
    assert.deepEqual(h.fs.filePaths(DIR).filter((p) => !p.endsWith('.meta.json')), [mainAt('20261204100000')]);
  });

  it('deletes the sidecars of purged versions', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(mainAt('20261020120000'), 'old');
    h.fs.writeOutside(`${mainAt('20261020120000')}.meta.json`, sidecarText({ kind: 'checkpoint' }));
    h.fs.writeOutside(SRC, 'v2');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(h.fs.filePaths(DIR), [V_NOW]);
  });

  it('purges only the saved file, not its neighbours', async () => {
    const h = harness({ settings: { daysLimit: 30 } });
    h.fs.writeOutside(`${DIR}/util_20261020120000.ts`, 'old util');
    h.fs.writeOutside(`${DIR}/main.test_20261020120000.ts`, 'old test');
    h.fs.writeOutside(SRC, 'v1');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.isFile(`${DIR}/util_20261020120000.ts`), true);
    assert.equal(h.fs.isFile(`${DIR}/main.test_20261020120000.ts`), true);
  });

  it('reads the limits on every save', async () => {
    const h = harness({ settings: { daysLimit: 0 } });
    h.fs.writeOutside(mainAt('20200101000000'), 'ancient');
    h.fs.writeOutside(SRC, 'v2');
    await h.core.saveVersion(SRC, { kind: 'save' });
    h.settings = { ...h.settings, daysLimit: 30 };
    h.now = NOW + SECOND;
    h.fs.writeOutside(SRC, 'v3');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.purged, 1);
    assert.equal(h.fs.isFile(mainAt('20200101000000')), false);
  });
});

describe('HistoryCore.saveVersion: change report', () => {
  it('reports the source path once after a save', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.deepEqual(plain(h.changes), [{ sourcePaths: [SRC] }]);
  });

  it('reports nothing for an unchanged save', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt('20261204110000'), 'same');
    h.fs.writeOutside(SRC, 'same');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.deepEqual(h.changes, []);
  });
});

describe('HistoryCore.saveVersion: folder mode', () => {
  const ROOT = `${DATA}/alpha-${ALPHA_HASH}`;

  it('writes the version under <folder>/<name>-<hash>', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `${ROOT}/src/main_${NOW_STAMP}.ts`);
    assert.equal(h.fs.text(`${ROOT}/src/main_${NOW_STAMP}.ts`), 'v1');
    assert.equal(h.fs.isFolder('/w/alpha/.history'), false);
  });

  it('writes project.json with the name and root as pretty JSON', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    const text = h.fs.text(`${ROOT}/project.json`);
    assert.ok(text !== undefined, 'no project.json');
    assert.deepEqual(JSON.parse(text), { name: 'alpha', root: '/w/alpha' });
    assert.ok(text.includes('\n  "name": "alpha"'), text);
  });

  it('leaves an existing project.json alone', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(`${ROOT}/project.json`, '{"name":"alpha","root":"/w/alpha","kept":true}');
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.text(`${ROOT}/project.json`), '{"name":"alpha","root":"/w/alpha","kept":true}');
  });

  it('expands ~ in the storage folder', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '~/hist' } });
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `/home/u/hist/alpha-${ALPHA_HASH}/src/main_${NOW_STAMP}.ts`);
  });

  it('uses the fallback folder when the storage folder is empty', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: '' } });
    h.fs.writeOutside(SRC, 'v1');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `${FALLBACK}/alpha-${ALPHA_HASH}/src/main_${NOW_STAMP}.ts`);
  });

  it('writes no project.json in project mode', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    await h.core.saveVersion(SRC, { kind: 'save' });
    assert.equal(h.fs.isFile('/w/alpha/.history/project.json'), false);
  });
});

describe('HistoryCore.saveVersion: files outside every project', () => {
  const OUTSIDE = '/tmp/notes/todo.txt';

  it('saves under the fallback _external in project mode when the storage folder is empty', async () => {
    const h = harness();
    h.fs.writeOutside(OUTSIDE, 'todo');
    const outcome = savedVersion(await h.core.saveVersion(OUTSIDE, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `${FALLBACK}/_external/tmp/notes/todo_${NOW_STAMP}.txt`);
    assert.equal(h.fs.text(outcome.version.versionPath), 'todo');
  });

  it('saves under the set folder _external in project mode', async () => {
    const h = harness({ settings: { storageFolder: DATA } });
    h.fs.writeOutside(OUTSIDE, 'todo');
    const outcome = savedVersion(await h.core.saveVersion(OUTSIDE, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `${DATA}/_external/tmp/notes/todo_${NOW_STAMP}.txt`);
  });

  it('saves under the set folder _external in folder mode', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(OUTSIDE, 'todo');
    const outcome = savedVersion(await h.core.saveVersion(OUTSIDE, { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `${DATA}/_external/tmp/notes/todo_${NOW_STAMP}.txt`);
  });

  it('writes no project.json in _external', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    h.fs.writeOutside(OUTSIDE, 'todo');
    await h.core.saveVersion(OUTSIDE, { kind: 'save' });
    assert.equal(h.fs.isFile(`${DATA}/_external/project.json`), false);
  });

  it('saves under _external in a window without folders', async () => {
    const h = harness({ projects: [] });
    h.fs.writeOutside('/w/alpha/src/main.ts', 'v1');
    const outcome = savedVersion(await h.core.saveVersion('/w/alpha/src/main.ts', { kind: 'save' }));
    assert.equal(outcome.version.versionPath, `${FALLBACK}/_external/w/alpha/src/main_${NOW_STAMP}.ts`);
  });
});
