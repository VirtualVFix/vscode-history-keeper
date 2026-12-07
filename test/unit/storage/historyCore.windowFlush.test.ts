// HistoryCore's version window over the fake disk and fake timers: when held versions get written. Shutdown, where VS
// Code disposes the store right after `deactivate` started its flush without waiting for it; which held request wins
// when an older one arrives late, and a late one made before the newest version the window wrote; `isHolding` while a
// held version is on its way to disk; which held versions a move or a delete of one file or folder writes first; and a
// held version that would land on a version of the same second that isn't plain.
import * as assert from 'node:assert/strict';
import type { SaveRequest } from '../../../src/contracts';
import { FakeFileSystem } from './fakeFileSystem';
import { settle } from './fakeTimers';
import { NOW, SECOND, harness, plain, savedVersion, sidecarText, stamp, utf8, type Harness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
/** A file in the same folder that a rename of main.ts overwrites. */
const APP = '/w/alpha/src/app.ts';
/** A file in a sibling folder whose name starts with `src`: not under `/w/alpha/src`. */
const OTHER = '/w/alpha/src2/other.ts';
const DIR = '/w/alpha/.history/src';
const OTHER_DIR = '/w/alpha/.history/src2';
/** The window of these tests, in seconds: the default. */
const W = 5;
const END = NOW + W * SECOND;
const DEFERRED = { saved: false, reason: 'deferred' };

/** The version path of `<name>.ts` at NOW plus `seconds` (under a minute) in `dir`. */
function versionAt(name: string, seconds: number, dir = DIR): string {
  return `${dir}/${name}_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`;
}

/** The version path of `main.ts` at NOW plus `seconds`. */
function mainAt(seconds: number, dir = DIR): string {
  return versionAt('main', seconds, dir);
}

/** The version path of `util.ts` at NOW plus `seconds`. */
function utilAt(seconds: number, dir = DIR): string {
  return versionAt('util', seconds, dir);
}

/** The version path of `app.ts` at NOW plus `seconds`. */
function appAt(seconds: number): string {
  return versionAt('app', seconds);
}

/** The version path of `other.ts` at NOW plus `seconds`. */
function otherAt(seconds: number): string {
  return versionAt('other', seconds, OTHER_DIR);
}

/** The version files (no sidecars) in `dir` whose name starts with `<name>_`, sorted. */
function versionsNamed(h: Harness, name: string, dir = DIR): string[] {
  return h.fs.relativeFiles(dir).filter((file) => file.startsWith(`${name}_`) && !file.endsWith('.meta.json'));
}

/** A fake disk whose next write of a matching path waits until the test lets it go on, so the write queue stays busy. */
class GatedFileSystem extends FakeFileSystem {
  private gate: { readonly match: (filePath: string) => boolean; readonly opened: Promise<void>; readonly reached: () => void } | undefined;

  /** Holds the next `writeFile` whose path `match` accepts. Returns a promise that settles once it waits, and its release. */
  holdNextWrite(match: (filePath: string) => boolean): { readonly reached: Promise<void>; readonly release: () => void } {
    let release = (): void => undefined;
    let markReached = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      markReached = resolve;
    });
    this.gate = { match, opened, reached: markReached };
    return { reached, release };
  }

  override async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    const gate = this.gate;
    if (gate !== undefined && gate.match(filePath)) {
      this.gate = undefined;
      gate.reached();
      await gate.opened;
    }
    return super.writeFile(filePath, data);
  }
}

/** A harness with the window on, over a gated disk. */
function windowed(): { readonly h: Harness; readonly fs: GatedFileSystem } {
  const fs = new GatedFileSystem();
  return { h: harness({ fs, settings: { mergeWindow: W } }), fs };
}

/** Moves the clock to `at` (ms) and asks for a version of `file` holding `text`, made at `at`. */
function request(h: Harness, at: number, text: string, extra: Partial<SaveRequest> = {}, file = SRC): ReturnType<Harness['core']['saveVersion']> {
  return requestMade(h, at, at, text, extra, file);
}

/** Moves the clock to `arrives` (ms) and asks for a version of `file` holding `text`, made at `made`. */
function requestMade(h: Harness, arrives: number, made: number, text: string, extra: Partial<SaveRequest> = {}, file = SRC): ReturnType<Harness['core']['saveVersion']> {
  h.now = arrives;
  return h.core.saveVersion(file, { kind: 'save', content: utf8(text), time: made, ...extra });
}

/** Writes `first` of `file` at NOW, which opens its window, and holds `held` made 2 s later. */
async function holdOne(h: Harness, first: string, held: string, file = SRC): Promise<void> {
  savedVersion(await request(h, NOW, first, {}, file));
  assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, held, {}, file)), DEFERRED, `setup: ${file} held nothing`);
}

describe('HistoryCore window: shutdown, dispose right after flushHeld (rule 9)', () => {
  it('writes the held version when dispose comes while flushHeld is pending', async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    const flushed = h.core.flushHeld();
    h.core.dispose();
    await flushed;
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });

  it('writes the held versions of every file when dispose comes while flushHeld is pending', async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    await holdOne(h, 'u1', 'u2', UTIL);
    const flushed = h.core.flushHeld();
    h.core.dispose();
    await flushed;
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.fs.text(utilAt(2)), 'u2');
  });

  it('writes the held version when flushHeld comes after dispose', async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    h.core.dispose();
    await h.core.flushHeld();
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });

  it('lets no timer write after dispose', async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    h.core.dispose();
    assert.equal(h.timers.pending(), 0);
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`]);
  });

  it('writes two plain saves after dispose at once and starts no timer', async () => {
    const { h } = windowed();
    h.core.dispose();
    savedVersion(await request(h, NOW, 'a'));
    savedVersion(await request(h, NOW + 1 * SECOND, 'b'));
    assert.equal(h.timers.pending(), 0);
    assert.equal(h.fs.text(mainAt(1)), 'b');
  });

  it('opens no new window after dispose for a file whose window was open', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    h.core.dispose();
    savedVersion(await request(h, NOW + 2 * SECOND, 'c'));
    savedVersion(await request(h, NOW + 3 * SECOND, 'd'));
    assert.equal(h.timers.pending(), 0);
    assert.equal(h.fs.text(mainAt(3)), 'd');
  });

  it('opens no window for a save that was being written when dispose came', async () => {
    const { h, fs } = windowed();
    const gate = fs.holdNextWrite((filePath) => filePath.startsWith(utilAt(0)));
    const saving = request(h, NOW, 'u1', {}, UTIL);
    await gate.reached;
    h.core.dispose();
    gate.release();
    savedVersion(await saving);
    assert.equal(h.timers.pending(), 0);
    savedVersion(await request(h, NOW + 1 * SECOND, 'u2', {}, UTIL));
  });

  it('opens no new window when a window end queued before dispose runs after it, and keeps the held version', async () => {
    const { h, fs } = windowed();
    await holdOne(h, 'a', 'b');
    // A checkpoint of another file keeps the queue busy (and opens no window itself) while the timer of main.ts fires.
    const gate = fs.holdNextWrite((filePath) => filePath.startsWith(utilAt(3)));
    const busy = request(h, NOW + 3 * SECOND, 'u', { kind: 'checkpoint', force: true }, UTIL);
    await gate.reached;
    await h.timers.advanceTo(END);
    h.core.dispose();
    gate.release();
    savedVersion(await busy);
    await settle();
    assert.equal(h.timers.pending(), 0);
    await h.core.flushHeld();
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });
});

describe('HistoryCore window: an older request does not replace a newer held one (rule 2)', () => {
  it('keeps the held save when a disk change made before it arrives later', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    assert.deepEqual(plain(await request(h, NOW + 3 * SECOND, 'b')), DEFERRED);
    assert.deepEqual(plain(await requestMade(h, NOW + 4 * SECOND, NOW + 1 * SECOND, 'older', { kind: 'disk' })), DEFERRED);
    assert.equal(h.core.isHolding(), true);
    await h.timers.advanceTo(END);
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`, `main_${stamp(2026, 12, 4, 12, 0, 3)}.ts`]);
    assert.equal(h.fs.text(mainAt(3)), 'b');
  });

  it('writes the newer held save, not the older late one, on flushHeld', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 3 * SECOND, 'b');
    await requestMade(h, NOW + 4 * SECOND, NOW + 1 * SECOND, 'older', { kind: 'disk' });
    await h.core.flushHeld();
    assert.equal(h.fs.isFile(mainAt(1)), false, 'the older request was written');
    assert.equal(h.fs.text(mainAt(3)), 'b');
  });

  it('keeps the held save when a request made one millisecond before it arrives later', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 3 * SECOND, 'b');
    assert.deepEqual(plain(await requestMade(h, NOW + 4 * SECOND, NOW + 3 * SECOND - 1, 'older')), DEFERRED);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.isFile(mainAt(2)), false, 'the older request was written');
    assert.equal(h.fs.text(mainAt(3)), 'b');
  });

  it('replaces the held save with a request made at the same time that arrives later', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 3 * SECOND, 'b');
    assert.deepEqual(plain(await requestMade(h, NOW + 4 * SECOND, NOW + 3 * SECOND, 'same time', { kind: 'disk' })), DEFERRED);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(mainAt(3)), 'same time');
  });

  it('replaces the held save with a request made after it', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await requestMade(h, NOW + 3 * SECOND, NOW + 2 * SECOND, 'b');
    assert.deepEqual(plain(await requestMade(h, NOW + 4 * SECOND, NOW + 3 * SECOND, 'c')), DEFERRED);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.isFile(mainAt(2)), false, 'the replaced request was written');
    assert.equal(h.fs.text(mainAt(3)), 'c');
  });
});

describe('HistoryCore window: isHolding while the held version is written (rule 8)', () => {
  it('stays holding until the held version written at the end of the window is on disk', async () => {
    const { h, fs } = windowed();
    await holdOne(h, 'a', 'b');
    const gate = fs.holdNextWrite((filePath) => filePath.startsWith(mainAt(2)));
    await h.timers.advanceTo(END);
    await gate.reached;
    assert.equal(h.core.isHolding(), true, 'not holding while the held version is being written');
    gate.release();
    await settle();
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.core.isHolding(), false);
  });

  it('stays holding until the held version written by flushHeld is on disk', async () => {
    const { h, fs } = windowed();
    await holdOne(h, 'a', 'b');
    const gate = fs.holdNextWrite((filePath) => filePath.startsWith(mainAt(2)));
    const flushed = h.core.flushHeld();
    await gate.reached;
    assert.equal(h.core.isHolding(), true, 'not holding while the held version is being written');
    gate.release();
    await flushed;
    assert.equal(h.fs.text(mainAt(2)), 'b');
    assert.equal(h.core.isHolding(), false);
  });
});

describe('HistoryCore window: a move or delete writes only the held versions it touches (rule 8)', () => {
  it("writes and deletes the held version of a file whose history is deleted, and leaves another file's held", async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    await holdOne(h, 'u1', 'u2', UTIL);
    assert.equal(await h.core.deleteFileHistory(SRC), 2);
    assert.deepEqual(versionsNamed(h, 'main'), []);
    assert.equal(h.fs.isFile(utilAt(2)), false, "the other file's held version was written by the delete");
    assert.equal(h.core.isHolding(), true);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(utilAt(2)), 'u2');
  });

  it("writes the held version of a renamed file and leaves another file's held", async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    await holdOne(h, 'u1', 'u2', UTIL);
    h.fs.deleteOutside(SRC);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'b');
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts');
    assert.equal(h.fs.text(versionAt('app', 2)), 'b');
    assert.equal(h.fs.isFile(utilAt(2)), false, "the other file's held version was written by the rename");
    assert.equal(h.core.isHolding(), true);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(utilAt(2)), 'u2');
  });

  it('writes the held versions of the files in a renamed folder and leaves a file outside it held', async () => {
    const { h } = windowed();
    await holdOne(h, 'a', 'b');
    await holdOne(h, 'u1', 'u2', UTIL);
    await holdOne(h, 'o1', 'o2', OTHER);
    h.fs.deleteOutside('/w/alpha/src');
    h.fs.writeOutside('/w/alpha/lib/main.ts', 'b');
    h.fs.writeOutside('/w/alpha/lib/util.ts', 'u2');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    const lib = '/w/alpha/.history/lib';
    assert.equal(h.fs.text(mainAt(2, lib)), 'b');
    assert.equal(h.fs.text(utilAt(2, lib)), 'u2');
    assert.equal(h.fs.isFile(otherAt(2)), false, 'the held version of a file outside the folder was written by the rename');
    assert.equal(h.core.isHolding(), true);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(otherAt(2)), 'o2');
  });

  it('writes the held version of the file a rename overwrites before the move', async () => {
    const { h } = windowed();
    // main.ts: first version at 0 s, `b` held at 2 s. app.ts: first version at 1 s, `p2` held at 3 s.
    savedVersion(await request(h, NOW, 'a'));
    savedVersion(await request(h, NOW + 1 * SECOND, 'p1', {}, APP));
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'b')), DEFERRED, 'setup: main.ts held nothing');
    assert.deepEqual(plain(await request(h, NOW + 3 * SECOND, 'p2', {}, APP)), DEFERRED, 'setup: app.ts held nothing');
    h.now = NOW + 4 * SECOND;
    h.fs.deleteOutside(SRC);
    h.fs.writeOutside(APP, 'b');
    await h.core.moveHistory(SRC, APP);
    assert.equal(h.fs.text(appAt(3)), 'p2', 'the held version of the overwritten file was not written by the rename');
    assert.equal(h.core.isHolding(), false);
  });

  it('writes the held version of the file a rename overwrites under its own second, apart from the moved history', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    savedVersion(await request(h, NOW + 1 * SECOND, 'p1', {}, APP));
    await request(h, NOW + 2 * SECOND, 'b');
    await request(h, NOW + 3 * SECOND, 'p2', {}, APP);
    h.now = NOW + 4 * SECOND;
    h.fs.deleteOutside(SRC);
    h.fs.writeOutside(APP, 'b');
    await h.core.moveHistory(SRC, APP);
    await h.timers.advanceTo(NOW + 30 * SECOND);
    assert.deepEqual(
      versionsNamed(h, 'app'),
      [0, 1, 2, 3].map((seconds) => `app_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`),
    );
    assert.deepEqual([0, 1, 2, 3].map((seconds) => h.fs.text(appAt(seconds))), ['a', 'p1', 'b', 'p2']);
  });
});

/** A sidecar as an agent writes it next to a version file of its own. */
const AGENT_META = sidecarText({ kind: 'checkpoint', note: 'before the agent refactor ✓', source: 'agent' });

/** Puts a version of main.ts at NOW plus `seconds` on the disk, as another writer would, with `meta` as its sidecar when given. */
function putVersion(h: Harness, seconds: number, text: string, meta?: string): void {
  h.fs.writeOutside(mainAt(seconds), text);
  if (meta !== undefined) {
    h.fs.writeOutside(mainAt(seconds) + '.meta.json', meta);
  }
}

/** The debug lines that name `versionPath`. */
function debugsNaming(h: Harness, versionPath: string): string[] {
  return h.log.debugs.filter((line) => line.includes(versionPath));
}

describe('HistoryCore window: a held version never replaces a version of the same second that is not plain (rule 10)', () => {
  it("leaves an agent's checkpoint of the same second alone at the window's end and writes no held version", async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND + 400, 'b')), DEFERRED);
    putVersion(h, 2, 'agent text', AGENT_META);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(mainAt(2)), 'agent text');
    assert.equal(h.fs.text(mainAt(2) + '.meta.json'), AGENT_META);
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`, `main_${stamp(2026, 12, 4, 12, 0, 2)}.ts`]);
  });

  it("logs one debug line naming the agent's version the held one would have replaced", async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND + 400, 'b');
    putVersion(h, 2, 'agent text', AGENT_META);
    await h.timers.advanceTo(END);
    assert.equal(debugsNaming(h, mainAt(2)).length, 1, `debug lines: ${JSON.stringify(h.log.debugs)}`);
  });

  it("leaves an agent's checkpoint of the same second alone on flushHeld and writes no held version", async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND + 400, 'b');
    putVersion(h, 2, 'agent text', AGENT_META);
    await h.core.flushHeld();
    assert.equal(h.fs.text(mainAt(2)), 'agent text');
    assert.equal(h.fs.text(mainAt(2) + '.meta.json'), AGENT_META);
    assert.equal(debugsNaming(h, mainAt(2)).length, 1, `debug lines: ${JSON.stringify(h.log.debugs)}`);
    assert.equal(h.core.isHolding(), false);
  });

  it("leaves an agent's checkpoint of the same second alone when a checkpoint writes the held version first", async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND + 400, 'b');
    putVersion(h, 2, 'agent text', AGENT_META);
    savedVersion(await request(h, NOW + 3 * SECOND, 'c', { kind: 'checkpoint', force: true }));
    assert.equal(h.fs.text(mainAt(2)), 'agent text');
    assert.equal(h.fs.text(mainAt(2) + '.meta.json'), AGENT_META);
    assert.equal(h.fs.text(mainAt(3)), 'c');
  });

  const notPlain: readonly { readonly label: string; readonly meta: Record<string, unknown> }[] = [
    { label: 'a checkpoint', meta: { kind: 'checkpoint' } },
    { label: 'an original', meta: { kind: 'original' } },
    { label: 'a safety version', meta: { kind: 'beforeRestore' } },
    { label: 'a save with a note', meta: { kind: 'save', note: 'kept by hand' } },
    { label: "an agent's save", meta: { kind: 'save', source: 'agent' } },
    { label: 'a disk change with a note', meta: { kind: 'disk', note: 'ünïcødé note' } },
  ];
  for (const { label, meta } of notPlain) {
    it(`leaves ${label} of the same second alone at the window's end`, async () => {
      const { h } = windowed();
      savedVersion(await request(h, NOW, 'a'));
      await request(h, NOW + 2 * SECOND + 400, 'b');
      putVersion(h, 2, 'kept', sidecarText(meta));
      await h.timers.advanceTo(END);
      assert.equal(h.fs.text(mainAt(2)), 'kept');
      assert.equal(h.fs.text(mainAt(2) + '.meta.json'), sidecarText(meta));
    });
  }

  it('still replaces a plain disk version of the same second that the window wrote first', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW + 100, 'a', { kind: 'disk' }));
    assert.deepEqual(plain(await request(h, NOW + 700, 'b', { kind: 'disk' })), DEFERRED);
    await h.timers.advanceTo(END);
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`]);
    assert.equal(h.fs.text(mainAt(0)), 'b');
  });

  it('writes the held version when the version of another second is not plain', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND + 400, 'b');
    putVersion(h, 1, 'agent text', AGENT_META);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(mainAt(1)), 'agent text');
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });
});

describe('HistoryCore window: a late request made before the newest version the window wrote (rule 2)', () => {
  it('drops a late disk change made before the held version written at the end, and keeps that version', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    assert.deepEqual(plain(await request(h, NOW + 4600, 'b')), DEFERRED);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(mainAt(4)), 'b', 'setup: the held save was not written at the end');
    assert.deepEqual(plain(await requestMade(h, NOW + 6300, NOW + 4300, 'late', { kind: 'disk' })), DEFERRED);
    assert.equal(h.core.isHolding(), false, 'the late request is held');
    await h.timers.advanceTo(NOW + 2 * W * SECOND);
    assert.equal(h.fs.text(mainAt(4)), 'b');
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`, `main_${stamp(2026, 12, 4, 12, 0, 4)}.ts`]);
  });

  it('drops a late disk change made before the held version written at the end, on flushHeld too', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 4600, 'b');
    await h.timers.advanceTo(END);
    await requestMade(h, NOW + 6300, NOW + 4300, 'late', { kind: 'disk' });
    await h.core.flushHeld();
    assert.equal(h.fs.text(mainAt(4)), 'b');
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`, `main_${stamp(2026, 12, 4, 12, 0, 4)}.ts`]);
  });

  it('drops a late disk change made before the leading version that opened the window, and keeps that version', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW + 600, 'a'));
    assert.deepEqual(plain(await requestMade(h, NOW + 1300, NOW + 300, 'late', { kind: 'disk' })), DEFERRED);
    assert.equal(h.core.isHolding(), false, 'the late request is held');
    await h.timers.advanceTo(END);
    assert.deepEqual(versionsNamed(h, 'main'), [`main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`]);
    assert.equal(h.fs.text(mainAt(0)), 'a');
  });

  it('keeps the held save when a late disk change made before the leading version arrives after it', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW + 600, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    assert.deepEqual(plain(await requestMade(h, NOW + 3 * SECOND, NOW + 300, 'late', { kind: 'disk' })), DEFERRED);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(mainAt(0)), 'a');
    assert.equal(h.fs.text(mainAt(2)), 'b');
  });

  it('still holds a disk change made after the leading version, in its second', async () => {
    const { h } = windowed();
    savedVersion(await request(h, NOW + 300, 'a'));
    assert.deepEqual(plain(await requestMade(h, NOW + 1300, NOW + 600, 'newer', { kind: 'disk' })), DEFERRED);
    assert.equal(h.core.isHolding(), true);
    await h.timers.advanceTo(END);
    assert.equal(h.fs.text(mainAt(0)), 'newer');
  });
});
