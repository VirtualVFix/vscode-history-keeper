// Third review, row R3-N4: Purge waits for another window's size lock without holding the write queue. It tries the lock
// once inside a slice; while the lock is busy it waits outside the queue and tries again in a new slice, until the lock
// wait (`lockWaitMs`) runs out. So a save queued during the wait returns within a slice, before the other window frees the
// lock. Purge still trims when the lock is freed within the wait; when it isn't, Purge's whole wait stays within the lock
// wait (plus what one last try may take) and it skips the size part with today's line.
import * as assert from 'node:assert/strict';
import type { ArchiveLock } from '../../../src/core/archive/lock';
import type { SaveOutcome } from '../../../src/contracts';
import { harness, savedVersion, stamp, type ArchiveHarness } from './helpers';
import { sizeLockArchiveName, sizeLockPath } from './roundTwoApi';
import { LIB, ROOT, limited, mainAt, noise, seed, utilAt } from './sizeKit';

const SIZE_ARCHIVE = `${ROOT}/${sizeLockArchiveName()}`;
/** The plain versions: 4000 bytes under a 2500-byte limit, so Purge takes two or more of them. */
const VERSIONS = [mainAt(stamp(2026, 12, 1, 10)), mainAt(stamp(2026, 12, 2, 10)), mainAt(stamp(2026, 12, 3, 10)), utilAt(stamp(2026, 12, 1, 9))];
const SKIP_LINE = 'Purge left the size limit of the history of alpha alone: another window is trimming it. Run Purge again in a little while.';

/** What one Purge against another window's size lock did, on the archive clock (ms after Purge started). */
interface LockedPurge {
  readonly h: ArchiveHarness;
  readonly removed: number;
  readonly outcome: SaveOutcome;
  /** When Purge returned. */
  readonly purgeEndedAt: number;
  /** When the save queued during the wait returned. */
  readonly savedAt: number;
  /** Whether the other window still held the lock when the save returned. */
  readonly savedWhileHeld: boolean;
  /** When the other window freed its lock; undefined when it never did. */
  readonly freedAt: number | undefined;
}

/**
 * The plain versions under the limit, with the size lock of alpha's root held by another window (a real lock of the
 * second window's archive layer, heartbeat and all). Purge starts; at its first try of the lock, a 10-byte save of
 * util.ts is queued. With `freeAfterMs`, the other window frees the lock at Purge's first try that many ms (archive clock)
 * after Purge started, within the lock wait; without, it holds the lock until the test is done.
 */
async function purgeAgainstHeldLock(freeAfterMs: number | undefined): Promise<LockedPurge> {
  const h = harness({ settings: limited(2500, 'oldestVersions', { storageArchive: 'off' }), archive: true });
  VERSIONS.forEach((versionPath) => seed(h, versionPath));
  const other: ArchiveLock = await h.archive.otherWindow().lockOnly(SIZE_ARCHIVE, 'once');
  const { clock } = h.archive;
  const start = clock.time;
  let freed = false;
  let freedAt: number | undefined;
  let pending: Promise<SaveOutcome> | undefined;
  let savedAt = Number.NaN;
  let savedWhileHeld = false;
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (call.op === 'createExclusive' && call.path === sizeLockPath(ROOT)) {
      if (pending === undefined) {
        pending = h.core.saveVersion(LIB, { kind: 'save', content: noise(70, 10) });
        void pending.then(
          () => {
            savedAt = clock.time - start;
            savedWhileHeld = !freed;
          },
          () => undefined,
        );
      }
      if (freeAfterMs !== undefined && !freed && clock.time - start >= freeAfterMs) {
        freed = true;
        freedAt = clock.time - start;
        await other.release();
      }
    }
    await previous?.(call);
  };
  try {
    const removed = await h.core.purge();
    const purgeEndedAt = clock.time - start;
    assert.ok(pending !== undefined, 'setup: Purge never tried the size lock');
    const outcome = savedVersion(await pending);
    await h.core.whenIdle();
    return { h, removed, outcome, purgeEndedAt, savedAt, savedWhileHeld, freedAt };
  } finally {
    if (!freed) {
      await other.release();
    }
  }
}

/** The lock wait of the harness. */
function lockWaitOf(h: ArchiveHarness): number {
  return h.archive.tunables.lockWaitMs ?? 0;
}

describe('HistoryCore: a save queued while Purge waits for another window to free the size lock (R3-N4)', () => {
  /** Half the harness's lock wait of 200 ms: freed well within it. */
  const FREE_AFTER_MS = 100;

  it('returns before the other window frees the lock', async () => {
    const run = await purgeAgainstHeldLock(FREE_AFTER_MS);
    assert.ok(run.freedAt !== undefined, 'setup: the other window never freed the lock');
    assert.deepEqual({ savedWhileHeld: run.savedWhileHeld }, { savedWhileHeld: true }, `saved at ${run.savedAt} ms, the lock freed at ${run.freedAt} ms`);
  });

  it('still lets Purge trim once the lock is freed within the lock wait', async () => {
    const run = await purgeAgainstHeldLock(FREE_AFTER_MS);
    assert.ok(run.freedAt !== undefined, 'setup: the other window never freed the lock');
    assert.deepEqual(
      { trims: run.h.trims.length, removedSome: run.removed > 0, skipLines: run.h.log.infos.filter((line) => line === SKIP_LINE).length },
      { trims: 1, removedSome: true, skipLines: 0 },
    );
  });
});

describe('HistoryCore: a save queued while Purge waits for a size lock that stays held (R3-N4)', () => {
  it('returns within a slice, long before the lock wait runs out', async () => {
    const run = await purgeAgainstHeldLock(undefined);
    // One slice tries the lock once: a pause of the poll at most, never the lock wait.
    const slice = 2 * (run.h.archive.tunables.lockPollMs ?? 0);
    assert.ok(run.savedAt <= slice, `the save returned ${run.savedAt} ms after Purge started; a slice takes at most ${slice} ms, the lock wait ${lockWaitOf(run.h)} ms`);
  });

  it('keeps Purge waiting no longer than the lock wait in all, and no shorter', async () => {
    const run = await purgeAgainstHeldLock(undefined);
    const { lockPollMs = 0, heartbeatMs = 0 } = run.h.archive.tunables;
    // What the lock layer allows past the deadline: one more try after a pause that began just before it.
    const most = lockWaitOf(run.h) + 2 * lockPollMs + 2 * heartbeatMs;
    assert.ok(run.purgeEndedAt >= lockWaitOf(run.h) && run.purgeEndedAt <= most, `Purge waited ${run.purgeEndedAt} ms; the lock wait is ${lockWaitOf(run.h)} ms, at most ${most} ms`);
  });

  it("skips the size part with today's line and removes nothing", async () => {
    const run = await purgeAgainstHeldLock(undefined);
    assert.deepEqual(
      { removed: run.removed, skipLines: run.h.log.infos.filter((line) => line === SKIP_LINE).length, versionsLeft: VERSIONS.filter((versionPath) => run.h.fs.isFile(versionPath)).length },
      { removed: 0, skipLines: 1, versionsLeft: VERSIONS.length },
    );
  });
});
