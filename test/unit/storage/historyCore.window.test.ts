// HistoryCore's version window (`mergeWindow`) over the fake disk and fake timers: the first plain request of a file is
// written at once, later ones inside the window are held and the last one is written at the window's end. Each
// describe names the rule of the section plan it covers.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName } from '../../../src/core/storage/layout';
import type { SaveRequest } from '../../../src/contracts';
import type { ProjectInfo } from '../../../src/model';
import { ALPHA, ALPHA_HASH, DATA, NOW, SECOND, harness, plain, savedVersion, stamp, utf8, type Harness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
const DIR = '/w/alpha/.history/src';
/** The window of these tests, in seconds: the default. */
const W = 5;

/** The version path of `main.ts` at NOW plus `seconds` (under a minute). */
function mainAt(seconds: number, dir = DIR): string {
  return `${dir}/main_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`;
}

/** The version path of `util.ts` at NOW plus `seconds` (under a minute). */
function utilAt(seconds: number): string {
  return `${DIR}/util_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`;
}

/** A harness with the window on. */
function windowed(settings: Parameters<typeof harness>[0] = {}): Harness {
  return harness({ ...settings, settings: { mergeWindow: W, ...settings.settings } });
}

/** Moves the clock to `at` (ms) and asks for a version of `file` holding `text`, made at `at`. */
function request(h: Harness, at: number, text: string, extra: Partial<SaveRequest> = {}, file = SRC): ReturnType<Harness['core']['saveVersion']> {
  h.now = at;
  return h.core.saveVersion(file, { kind: 'save', content: utf8(text), time: at, ...extra });
}

/** The version files of `main.ts` (no sidecars), sorted. */
function mainVersions(h: Harness, dir = DIR): string[] {
  return h.fs.filePaths(dir).filter((p) => path.posix.basename(p).startsWith('main_') && !p.endsWith('.meta.json'));
}

const DEFERRED = { saved: false, reason: 'deferred' };

describe('HistoryCore window: the first version (rule 1)', () => {
  it('writes the first plain save at once', async () => {
    const h = windowed();
    savedVersion(await request(h, NOW, 'a'));
    assert.equal(h.fs.text(mainAt(0)), 'a');
  });

  it("starts the timer for the window's end, W seconds after the first version's whole second", async () => {
    const h = windowed();
    savedVersion(await request(h, NOW + 900, 'a'));
    assert.deepEqual(h.timers.dueTimes(), [NOW + W * SECOND]);
  });

  it('opens no window when the first save was skipped as unchanged', async () => {
    const h = windowed();
    h.fs.writeOutside(mainAt(0), 'a');
    h.now = NOW + 30 * SECOND;
    assert.deepEqual(plain(await request(h, NOW + 30 * SECOND, 'a')), { saved: false, reason: 'unchanged' });
    assert.equal(h.timers.pending(), 0);
    savedVersion(await request(h, NOW + 31 * SECOND, 'b'));
  });

  it('opens no window for a late disk version whose window is already over', async () => {
    const h = windowed();
    h.now = NOW;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'disk', content: utf8('a'), time: NOW - 10 * SECOND }));
    savedVersion(await request(h, NOW + 1 * SECOND, 'b', { kind: 'disk' }));
  });

  it('keeps the window of each file apart', async () => {
    const h = windowed();
    savedVersion(await request(h, NOW, 'main'));
    savedVersion(await request(h, NOW + 1 * SECOND, 'util', {}, UTIL));
    assert.equal(h.fs.text(utilAt(1)), 'util');
  });
});

describe('HistoryCore window: a plain request inside the window (rule 2)', () => {
  it('defers a save inside the window and writes nothing', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'b')), DEFERRED);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
    assert.equal(h.fs.text(mainAt(0)), 'a');
  });

  it('defers a disk change inside the window', async () => {
    const h = windowed();
    await request(h, NOW, 'a', { kind: 'disk' });
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'b', { kind: 'disk' })), DEFERRED);
  });

  it('defers a disk change inside a window that a save opened', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    assert.deepEqual(plain(await request(h, NOW + 1 * SECOND, 'b', { kind: 'disk' })), DEFERRED);
  });

  it('defers a save equal to the newest version instead of skipping it', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'a')), DEFERRED);
  });

  it('defers a disk change equal to the newest version instead of skipping it', async () => {
    const h = windowed();
    await request(h, NOW, 'a', { kind: 'disk' });
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'a', { kind: 'disk' })), DEFERRED);
  });

  it('defers a plain request one millisecond before the end', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    assert.deepEqual(plain(await request(h, NOW + W * SECOND - 1, 'b')), DEFERRED);
  });

  it('reports no change for a deferred request', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    const before = h.changes.length;
    await request(h, NOW + 2 * SECOND, 'b');
    assert.equal(h.changes.length, before);
  });

  it('is holding only while a request is held', async () => {
    const h = windowed();
    assert.equal(h.core.isHolding(), false);
    await request(h, NOW, 'a');
    assert.equal(h.core.isHolding(), false, 'an open window with nothing held is not holding');
    await request(h, NOW + 2 * SECOND, 'b');
    assert.equal(h.core.isHolding(), true);
  });
});

describe("HistoryCore window: the window's end with a held request (rule 3)", () => {
  it('writes the held save at the end under its own time', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2)]);
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.core.isHolding(), false);
  });

  it('writes nothing before the end', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await h.timers.advanceTo(NOW + W * SECOND - 1);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
  });

  it('writes only the last of several held saves', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 1 * SECOND, 'b');
    await request(h, NOW + 2 * SECOND, 'c');
    await request(h, NOW + 3 * SECOND, 'd');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(3)]);
    assert.equal(h.fs.text(mainAt(3)), 'd');
  });

  it('keeps the first and the last of ten saves within one window', async () => {
    const h = windowed();
    for (let i = 0; i < 10; i += 1) {
      await request(h, NOW + i * 450, `state ${i}`);
    }
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(4)]);
    assert.equal(h.fs.text(mainAt(0)), 'state 0');
    assert.equal(h.fs.text(mainAt(4)), 'state 9');
  });

  it('writes the held disk change with its disk sidecar', async () => {
    const h = windowed();
    await request(h, NOW, 'a', { kind: 'disk' });
    await request(h, NOW + 2 * SECOND, 'b', { kind: 'disk' });
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.deepEqual(JSON.parse(h.fs.text(`${mainAt(2)}.meta.json`) ?? 'null'), { kind: 'disk' });
  });

  it('writes the bytes it was given, not the file on disk at the end', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.fs.writeOutside(SRC, 'z');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });

  it('reads a held request without content from the file when it is written', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    h.fs.writeOutside(SRC, 'b');
    h.now = NOW + 2 * SECOND;
    assert.deepEqual(plain(await h.core.saveVersion(SRC, { kind: 'save', time: NOW + 2 * SECOND })), DEFERRED);
    h.fs.writeOutside(SRC, 'c');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'c');
  });

  it('reports the change when the held version is written', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    const before = h.changes.length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(plain(h.changes.slice(before)), [{ sourcePaths: [SRC] }]);
  });

  it('keeps no second version when the file was changed and changed back within the window', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 1 * SECOND, 'b');
    await request(h, NOW + 2 * SECOND, 'a');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
  });

  it('skips a held disk change equal to the newest version even with skipUnchanged off', async () => {
    const h = windowed({ settings: { skipUnchanged: false } });
    await request(h, NOW, 'a', { kind: 'disk' });
    await request(h, NOW + 1 * SECOND, 'b', { kind: 'disk' });
    await request(h, NOW + 2 * SECOND, 'a', { kind: 'disk' });
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
  });

  it('keeps nothing at the end when an exclude pattern took the file out meanwhile, and logs it at debug', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, exclude: [...h.settings.exclude, '**/src/**'] };
    const logged = h.log.debugs.length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
    const lines = h.log.debugs.slice(logged).filter((line) => line.includes(SRC));
    assert.equal(lines.length, 1, JSON.stringify(h.log.debugs));
    assert.equal(h.core.isHolding(), false);
  });

  it('keeps nothing at the end when enabled changed meanwhile', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, enabled: 'never' };
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
  });

  it('opens the next window from the end once the held version is written', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(plain(await request(h, NOW + 6 * SECOND, 'c')), DEFERRED);
    assert.deepEqual(h.timers.dueTimes(), [NOW + 2 * W * SECOND]);
    await h.timers.advanceTo(NOW + 2 * W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2), mainAt(6)]);
  });

  it('reads mergeWindow again for the next window', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, mergeWindow: 20 };
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(h.timers.dueTimes(), [NOW + 25 * SECOND]);
  });

  it('keeps the end of a window that is open when mergeWindow changes', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    h.settings = { ...h.settings, mergeWindow: 60 };
    await request(h, NOW + 2 * SECOND, 'b');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });

  it('goes idle after an end that wrote nothing', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'a');
    await h.timers.advanceTo(NOW + W * SECOND);
    savedVersion(await request(h, NOW + 6 * SECOND, 'b'));
  });
});

describe("HistoryCore window: the window's end with nothing held (rule 4)", () => {
  it('goes idle, so the next save is written at once', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.timers.pending(), 0);
    savedVersion(await request(h, NOW + 6 * SECOND, 'b'));
    assert.equal(h.fs.text(mainAt(6)), 'b');
  });
});

describe('HistoryCore window: a request at or after the end before its timer ran (rule 5)', () => {
  it('writes a save that arrives at the end at once when nothing is held', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    savedVersion(await request(h, NOW + W * SECOND, 'b'));
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(W)]);
  });

  it('writes the held save first, then holds the late save in the window that starts at the end', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    assert.deepEqual(plain(await request(h, NOW + 6 * SECOND, 'c')), DEFERRED);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2)]);
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });

  it('writes the late save at the end of the window that started at the old end, and nothing twice', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await request(h, NOW + 6 * SECOND, 'c');
    const before = h.changes.length;
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2), mainAt(6)]);
    assert.equal(h.fs.text(mainAt(6)), 'c');
    assert.equal(h.changes.length - before, 1, 'one more version written');
  });

  it('writes a save at once when even the window that started at the old end is over', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    savedVersion(await request(h, NOW + 2 * W * SECOND + 1, 'c'));
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2), mainAt(2 * W)]);
  });
});

describe('HistoryCore window: requests that are not plain (rule 6)', () => {
  const kinds: readonly { label: string; extra: Partial<SaveRequest> }[] = [
    { label: 'checkpoint', extra: { kind: 'checkpoint', force: true } },
    { label: 'safety version before a restore', extra: { kind: 'beforeRestore', force: true } },
    { label: 'original', extra: { kind: 'original' } },
    { label: 'save with a note', extra: { kind: 'save', note: 'kept by hand' } },
    { label: "agent's save", extra: { kind: 'save', source: 'agent' } },
    { label: 'disk change with a note', extra: { kind: 'disk', note: 'from a tool' } },
    { label: 'forced save', extra: { kind: 'save', force: true } },
  ];

  for (const { label, extra } of kinds) {
    it(`writes the held save and then the ${label} at once`, async () => {
      const h = windowed();
      await request(h, NOW, 'a');
      await request(h, NOW + 2 * SECOND, 'b');
      savedVersion(await request(h, NOW + 3 * SECOND, 'x', extra));
      assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2), mainAt(3)]);
      assert.equal(h.fs.text(mainAt(2)), 'b');
      assert.equal(h.fs.text(mainAt(3)), 'x');
      assert.equal(h.core.isHolding(), false);
    });
  }

  it('writes the held save before the checkpoint', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.fs.clearCalls();
    await request(h, NOW + 3 * SECOND, 'x', { kind: 'checkpoint', force: true });
    const renames = h.fs.callsOf('rename').map((call) => call.to);
    const held = renames.indexOf(mainAt(2));
    const checkpoint = renames.indexOf(mainAt(3));
    assert.ok(held >= 0 && checkpoint > held, JSON.stringify(renames));
  });

  it('writes a checkpoint inside a window with nothing held at once', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    savedVersion(await request(h, NOW + 2 * SECOND, 'x', { kind: 'checkpoint', force: true }));
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2)]);
  });

  it('leaves the file idle after a checkpoint, so the next save is written at once', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await request(h, NOW + 3 * SECOND, 'x', { kind: 'checkpoint', force: true });
    savedVersion(await request(h, NOW + 4 * SECOND, 'c'));
    assert.equal(h.fs.text(mainAt(4)), 'c');
  });

  it('writes nothing more at the old end after a checkpoint', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await request(h, NOW + 3 * SECOND, 'x', { kind: 'checkpoint', force: true });
    const before = h.changes.length;
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.equal(h.changes.length, before);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2), mainAt(3)]);
  });
});

describe('HistoryCore window: mergeWindow 0 (rule 7)', () => {
  it('keeps each of ten saves a second apart', async () => {
    const h = harness({ settings: { mergeWindow: 0 } });
    for (let i = 0; i < 10; i += 1) {
      savedVersion(await request(h, NOW + i * SECOND, `state ${i}`));
    }
    assert.equal(mainVersions(h).length, 10);
    assert.equal(h.timers.pending(), 0);
  });

  it('writes the held save first when mergeWindow drops to 0 inside a window, then the new save', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, mergeWindow: 0 };
    savedVersion(await request(h, NOW + 3 * SECOND, 'c'));
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(2), mainAt(3)]);
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.core.isHolding(), false);
  });

  it('holds nothing after mergeWindow dropped to 0', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    h.settings = { ...h.settings, mergeWindow: 0 };
    savedVersion(await request(h, NOW + 1 * SECOND, 'b'));
    savedVersion(await request(h, NOW + 2 * SECOND, 'c'));
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0), mainAt(1), mainAt(2)]);
  });
});

describe('HistoryCore window: flushHeld (rule 8)', () => {
  it('writes every held request now', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW, 'u1', {}, UTIL);
    await request(h, NOW + 2 * SECOND, 'b');
    await request(h, NOW + 2 * SECOND, 'u2', {}, UTIL);
    await h.core.flushHeld();
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.fs.text(utilAt(2)), 'u2');
    assert.equal(h.core.isHolding(), false);
  });

  it('leaves every file idle, so the next save is written at once', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await h.core.flushHeld();
    savedVersion(await request(h, NOW + 3 * SECOND, 'c'));
  });

  it('writes nothing more at the old end', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await h.core.flushHeld();
    const before = h.changes.length;
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.equal(h.changes.length, before);
  });

  it('resolves and writes nothing when nothing is held', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    const before = h.fs.snapshot();
    await h.core.flushHeld();
    assert.deepEqual(h.fs.snapshot(), before);
  });
});

describe('HistoryCore window: a move or delete of a held file writes the held version first (rule 8)', () => {
  it('moves the held version with a renamed file', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.fs.deleteOutside(SRC);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'b');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.deepEqual(h.fs.relativeFiles(DIR), [`app_${stamp(2026, 12, 4, 12, 0, 0)}.ts`, `app_${stamp(2026, 12, 4, 12, 0, 2)}.ts`]);
    assert.equal(h.fs.text(`${DIR}/app_${stamp(2026, 12, 4, 12, 0, 2)}.ts`), 'b');
    assert.equal(h.core.isHolding(), false);
  });

  it('writes nothing under the old name after a rename', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.fs.deleteOutside(SRC);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'b');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.deepEqual(mainVersions(h), []);
  });

  it('moves the held version with a renamed folder', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.fs.deleteOutside('/w/alpha/src');
    h.fs.writeOutside('/w/alpha/lib/main.ts', 'b');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.deepEqual(mainVersions(h, '/w/alpha/.history/lib'), [mainAt(0, '/w/alpha/.history/lib'), mainAt(2, '/w/alpha/.history/lib')]);
    assert.equal(h.fs.text(mainAt(2, '/w/alpha/.history/lib')), 'b');
    assert.deepEqual(mainVersions(h), []);
  });

  it('moves the held version with a storage switch that moves history', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    const moved = `${DATA}/alpha-${ALPHA_HASH}/src`;
    assert.deepEqual(mainVersions(h, moved), [mainAt(0, moved), mainAt(2, moved)]);
    assert.equal(h.fs.text(mainAt(2, moved)), 'b');
    assert.deepEqual(mainVersions(h), []);
    assert.equal(h.core.isHolding(), false);
  });

  it('writes the held version where the history is before a storage switch without a move', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(false);
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.core.isHolding(), false);
  });

  it('writes the held version before a relocate', async () => {
    const h = windowed({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const old: ProjectInfo = { name: 'old', root: '/w/old' };
    const oldRoot = `${DATA}/${folderRootName(old.root, path.posix)}`;
    h.fs.writeOutside(`${oldRoot}/project.json`, JSON.stringify(old, null, 2) + '\n');
    h.fs.writeOutside(`${oldRoot}/src/main_20261201090000.ts`, 'old main');
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    await h.core.relocate(oldRoot, ALPHA);
    const alphaDir = `${DATA}/alpha-${ALPHA_HASH}/src`;
    assert.equal(h.fs.text(mainAt(2, alphaDir)), 'b');
    assert.equal(h.fs.text(`${alphaDir}/main_20261201090000.ts`), 'old main');
    assert.equal(h.core.isHolding(), false);
  });

  it("deletes the held version with the file's history, and writes nothing later", async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    assert.equal(await h.core.deleteFileHistory(SRC), 2);
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.deepEqual(mainVersions(h), []);
    assert.equal(h.core.isHolding(), false);
  });
});

describe('HistoryCore window: dispose (rule 9)', () => {
  it('clears the timers', async () => {
    const h = windowed();
    await request(h, NOW, 'a');
    await request(h, NOW + 2 * SECOND, 'b');
    h.core.dispose();
    assert.equal(h.timers.pending(), 0);
  });
});

describe('HistoryCore window: the same second (rule 10)', () => {
  it("replaces the window's first version with a held one of the same second", async () => {
    const h = windowed();
    await request(h, NOW + 100, 'a');
    assert.deepEqual(plain(await request(h, NOW + 700, 'b')), DEFERRED);
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
    assert.equal(h.fs.text(mainAt(0)), 'b');
  });
});

describe('HistoryCore: the unchanged check of a disk change', () => {
  it('skips a disk change equal to the newest version with skipUnchanged off', async () => {
    const h = harness({ settings: { skipUnchanged: false } });
    h.fs.writeOutside(mainAt(0), 'same');
    assert.deepEqual(plain(await request(h, NOW + 10 * SECOND, 'same', { kind: 'disk' })), { saved: false, reason: 'unchanged' });
    assert.deepEqual(mainVersions(h), [mainAt(0)]);
  });

  it('skips a disk change equal to the newest version with skipUnchanged on', async () => {
    const h = harness();
    h.fs.writeOutside(mainAt(0), 'same');
    assert.deepEqual(plain(await request(h, NOW + 10 * SECOND, 'same', { kind: 'disk' })), { saved: false, reason: 'unchanged' });
  });

  it('keeps a save equal to the newest version with skipUnchanged off', async () => {
    const h = harness({ settings: { skipUnchanged: false } });
    h.fs.writeOutside(mainAt(0), 'same');
    savedVersion(await request(h, NOW + 10 * SECOND, 'same'));
  });

  it('keeps a disk change that differs from the newest version', async () => {
    const h = harness({ settings: { skipUnchanged: false } });
    h.fs.writeOutside(mainAt(0), 'old');
    savedVersion(await request(h, NOW + 10 * SECOND, 'new', { kind: 'disk' }));
  });
});
