// The store's shutdown cuts a lock wait short (HK-16): a save that already waits on a month's archive lock when
// `dispose` runs gives up within the 500 ms shutdown wait and keeps a plain version. Over the fake disk and the archive
// port bridge, on the archive layer's fake clock.
import * as assert from 'node:assert/strict';
import type { SaveOutcome } from '../../../src/contracts';
import { lockPathOf } from '../../../src/core/archive/names';
import { deferred, tornZipBytes, track, turns, until } from '../archive/lockTestKit';
import { NOW, SECOND, harness, savedVersion, stamp, utf8, type ArchiveHarness } from './helpers';

const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;

/** The default lock wait of 5 s, longer than the shutdown wait, and a lock that never goes stale in one test. */
const LONG_WAIT = { lockWaitMs: 5000, staleMs: 60_000 };
/** How long an archive write waits for a lock once the store shuts down. */
const SHUTDOWN_WAIT_MS = 500;
/** One poll pause at most: the harness's lockPollMs of 10 plus up to as much again. */
const POLL_PAUSE_MS = 20;
/** How long the save waits on the lock before the test disposes the store. */
const WAITED_BEFORE_DISPOSE_MS = 100;
/** How far `runArchiveClock` moves the archive clock at a time. */
const CLOCK_STEP_MS = 5;

/** Starts a save of `main.ts` with `text` at the store's clock, without waiting for it. */
function startSave(h: ArchiveHarness, text: string): { readonly promise: Promise<SaveOutcome>; readonly done: () => boolean } {
  return track(h.core.saveVersion(SRC, { kind: 'save', content: utf8(text), time: h.now }));
}

/** Yields until the archive clock has moved `ms` past `since`: a save blocked on a lock has been waiting that long. */
async function waitOnArchiveClock(h: ArchiveHarness, since: number, ms: number): Promise<void> {
  await until(() => h.archive.clock.time - since >= ms, `the save to wait ${ms} ms on the lock`);
}

/**
 * Moves the archive clock `CLOCK_STEP_MS` at a time, letting the store run between steps, until `done` holds or the clock
 * reaches `end`. For a wait that no pause of the store's own moves the clock through, such as one in the archive queue.
 */
async function runArchiveClock(h: ArchiveHarness, done: () => boolean, end: number): Promise<void> {
  while (!done() && h.archive.clock.time < end) {
    h.archive.clock.advance(CLOCK_STEP_MS);
    await turns(10);
  }
}

describe('HistoryCore archives: a lock wait cut short by dispose (HK-16)', () => {
  it('ends a save already waiting on a held month within the 500 ms shutdown wait and keeps a plain version', async () => {
    const h = harness({ archive: { tunables: LONG_WAIT } });
    h.archive.plantLock(ARCHIVE);
    const started = h.archive.clock.time;
    const saving = startSave(h, 'v1');
    await waitOnArchiveClock(h, started, WAITED_BEFORE_DISPOSE_MS);
    assert.equal(saving.done(), false, 'the save waits on the lock when dispose runs');
    h.core.dispose();
    const disposedAt = h.archive.clock.time;
    const outcome = savedVersion(await saving.promise);
    const waited = h.archive.clock.time - disposedAt;
    assert.ok(waited <= SHUTDOWN_WAIT_MS + POLL_PAUSE_MS, `the save waited ${waited} ms after dispose`);
    const plainPath = `${DIR}/main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`;
    assert.equal(outcome.version.versionPath, plainPath);
    assert.equal(h.fs.text(plainPath), 'v1');
    assert.deepEqual(
      h.log.warnings.filter((line) => line.startsWith('Kept a plain version of ')),
      [`Kept a plain version of ${SRC}: couldn't write to ${ARCHIVE} (lockTimeout).`],
    );
  });

  it('ends dispose() and flushHeld() within the 500 ms shutdown wait while a save already waits on a month another process holds', async () => {
    const h = harness({ settings: { mergeWindow: 60 }, archive: { tunables: LONG_WAIT } });
    // util.ts has a version held in its window; main.ts's first save is written at once and blocks on the lock.
    h.now = NOW;
    savedVersion(await h.core.saveVersion(UTIL, { kind: 'save', content: utf8('u1'), time: NOW }));
    h.now = NOW + 30 * SECOND;
    const held = await h.core.saveVersion(UTIL, { kind: 'save', content: utf8('u2'), time: h.now });
    assert.deepEqual(JSON.parse(JSON.stringify(held)), { saved: false, reason: 'deferred' });
    h.archive.plantLock(ARCHIVE);
    const started = h.archive.clock.time;
    const saving = startSave(h, 'm1');
    await waitOnArchiveClock(h, started, WAITED_BEFORE_DISPOSE_MS);
    assert.equal(saving.done(), false, 'the save waits on the lock when dispose runs');
    h.core.dispose();
    const disposedAt = h.archive.clock.time;
    const flushing = h.core.flushHeld();
    savedVersion(await saving.promise);
    await flushing;
    const waited = h.archive.clock.time - disposedAt;
    assert.ok(waited <= SHUTDOWN_WAIT_MS + POLL_PAUSE_MS, `the drain took ${waited} ms after dispose`);
    const at30 = stamp(2026, 12, 4, 12, 0, 30);
    assert.equal(h.fs.text(`${DIR}/main_${at30}.ts`), 'm1', 'the waiting save kept a plain version');
    assert.equal(h.fs.text(`${DIR}/util_${at30}.ts`), 'u2', 'the held version kept a plain version');
  });

  it("ends a save queued behind a listing's rebuild of another month within the 500 ms shutdown wait and keeps a plain version", async () => {
    const h = harness({ archive: { tunables: LONG_WAIT } });
    // November's archive is torn, so a listing rebuilds it under its lock, outside the core's write queue. The rebuild
    // stops at its first call on the archive while it holds the lock, until the gate opens.
    h.fs.writeOutside(NOVEMBER, tornZipBytes([{ name: 'src/main_20261120100000.ts', data: 'november' }]));
    const gate = deferred();
    let rebuildHeld = false;
    h.archive.files.before = async (call) => {
      if (!rebuildHeld && call.path === NOVEMBER && h.fs.isFile(lockPathOf(NOVEMBER))) {
        rebuildHeld = true;
        await gate.promise;
      }
    };
    const listing = track(h.core.listVersions(SRC));
    let saving: ReturnType<typeof startSave> | undefined;
    try {
      await until(() => rebuildHeld, "the listing's rebuild of November to hold its lock");
      h.core.dispose();
      const disposedAt = h.archive.clock.time;
      saving = startSave(h, 'v1');
      const save = saving;
      await runArchiveClock(h, () => save.done(), disposedAt + 2000);
      assert.ok(save.done(), `the save still waits ${h.archive.clock.time - disposedAt} ms after dispose`);
      const waited = h.archive.clock.time - disposedAt;
      assert.ok(waited <= SHUTDOWN_WAIT_MS + POLL_PAUSE_MS + CLOCK_STEP_MS, `the save waited ${waited} ms after dispose`);
      const plainPath = `${DIR}/main_${stamp(2026, 12, 4, 12, 0, 0)}.ts`;
      assert.equal(savedVersion(await save.promise).version.versionPath, plainPath);
      assert.equal(h.fs.text(plainPath), 'v1');
    } finally {
      gate.resolve();
      await listing.promise;
      await saving?.promise;
    }
  });
});
