// HK-83: a storage switch marks every size check in flight stale, not only the pending ones, so a drain or a dispose that
// came first can't hide a check from it. A trim planned before the switch never runs against the new place: the history
// there waits for its own save or Purge.
import * as assert from 'node:assert/strict';
import { track, until } from '../archive/lockTestKit';
import { ALPHA_HASH, FALLBACK, NOW, SECOND, harness, stamp, type Harness } from './helpers';
import { gateFolderLooks, type FolderGate } from './intakeFakes';
import { LIB_DIR, ROOT, SRC, TURNS, holdFirstListing, limited, mainAt, save, seed, untilHeld, utilAt } from './sizeKit';

const OTHER = '/w/alpha/other/x.ts';
const OTHER_DIR = `${ROOT}/other`;
const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;
const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);
const U1 = stamp(2026, 12, 1, 9);
const U2 = stamp(2026, 12, 3, 11);
/** main.ts at M1 to M3, util.ts at U1 and U2, other/x.ts at Dec 3 14:00: 6000 bytes, over a 5000-byte limit. */
const SEEDED = [...[M1, M2, M3].map(mainAt), ...[U1, U2].map(utilAt), `${OTHER_DIR}/x_${stamp(2026, 12, 3, 14)}.ts`];
/** History already in the folder-mode place, 6000 bytes, which no save of this window has touched yet. */
const DESTINATION = [1, 2, 3, 4, 5, 6].map((day) => `${FOLDER_ROOT}/lib/util_${stamp(2026, 11, day, 9)}.ts`);

/**
 * A save of main.ts sets off a check whose measure is held at lib. A save of other/x.ts holds the write queue, the switch
 * to folder mode without a move (Keep Both) queues behind it, and then the measure ends over the limit and queues its trim
 * behind the switch. Then `stop` runs (a drain or a dispose), and only after it does the queue go on.
 */
async function trimPlannedBehindKeepBoth(stop: (h: Harness) => void): Promise<Harness> {
  const h = harness({ settings: limited(5000) });
  for (const versionPath of [...SEEDED, ...DESTINATION]) {
    seed(h, versionPath);
  }
  const lib = gateFolderLooks(h.fs, LIB_DIR);
  let queue: FolderGate | undefined;
  try {
    const first = track(save(h, SRC));
    await until(first.done, 'the save of main.ts', TURNS);
    await untilHeld(lib, 'the size measure listing lib');
    const holding = holdFirstListing(h.fs, OTHER_DIR);
    queue = holding;
    track(save(h, OTHER));
    await untilHeld(holding, 'the save of other/x.ts holding the write queue');
    h.now = NOW + SECOND;
    h.settings = { ...h.settings, storageMode: 'folder' };
    const switched = track(h.core.applyStorageSettings(false));
    lib.open();
    // The measure ends over the limit and queues its trim behind the switch.
    await settle();
    assert.equal(switched.done(), false, 'setup: the switch ran before the queue was let go');
    stop(h);
    holding.open();
    await until(switched.done, 'the switch to folder mode', TURNS);
  } finally {
    lib.open();
    queue?.open();
  }
  await h.core.whenIdle();
  return h;
}

/** Lets the measure run out and queue its trim. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 200; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('HistoryCore: a size trim planned before Keep Both, with a drain or a dispose in between (HK-83)', () => {
  it('leaves the history at the new place alone when a drain began before the queue went on', async () => {
    const h = await trimPlannedBehindKeepBoth((draining) => {
      track(draining.core.flushHeld());
    });
    assert.deepEqual(
      DESTINATION.filter((versionPath) => !h.fs.isFile(versionPath)),
      [],
      `trims: ${JSON.stringify(h.trims)}`,
    );
  });

  it('leaves the history at the new place alone when the store was disposed before the queue went on', async () => {
    const h = await trimPlannedBehindKeepBoth((disposing) => {
      disposing.core.dispose();
    });
    assert.deepEqual(
      DESTINATION.filter((versionPath) => !h.fs.isFile(versionPath)),
      [],
      `trims: ${JSON.stringify(h.trims)}`,
    );
  });
});
