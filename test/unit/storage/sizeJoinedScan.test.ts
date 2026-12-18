// HK-77: a save that joins a size check after the check's measure listed its folder adds bytes the measure never saw. When
// the measure and the joined bytes together cross the limit, the check queues a trim, which measures again in the queue,
// rather than recording the project as under the limit. A save the measure did see is not counted twice.
import * as assert from 'node:assert/strict';
import { track, until } from '../archive/lockTestKit';
import { NOW, NOW_STAMP, SECOND, harness, savedVersion, stamp } from './helpers';
import { LIB, LIB_DIR, ROOT, SRC, TURNS, holdFirstListing, limited, mainAt, save, seed, untilHeld, utilAt } from './sizeKit';

/** main.ts at Dec 1 10:00 and util.ts at Dec 1 09:00, the oldest version. */
const M1 = stamp(2026, 12, 1, 10);
const U1 = stamp(2026, 12, 1, 9);
/** The version a save of util.ts a second after NOW writes. */
const JOINED = utilAt(stamp(2026, 12, 4, 12, 0, 1));
const WRITTEN = mainAt(NOW_STAMP);

describe('HistoryCore: a save that joins a size check after its folder was listed (HK-77)', () => {
  it('trims once the joined save takes the project over: both new versions stay and the oldest goes, with no third save', async () => {
    const h = harness({ settings: limited(3500, 'oldestVersions') });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    // The measure lists lib before the save of util.ts writes there, and is held with that listing.
    const gate = holdFirstListing(h.fs, LIB_DIR);
    try {
      const first = track(save(h, SRC));
      await until(first.done, 'the save of main.ts', TURNS);
      await untilHeld(gate, 'the size measure listing lib');
      h.now = NOW + SECOND;
      const joined = track(save(h, LIB));
      await until(joined.done, 'the save of util.ts while the measure was held', TURNS);
    } finally {
      gate.open();
    }
    await h.core.whenIdle();
    assert.deepEqual(h.fs.filePaths(ROOT), [WRITTEN, mainAt(M1), JOINED].sort(), `trims: ${JSON.stringify(h.trims)}`);
  });

  it('removes nothing for a joined save the measure already saw: 4000 bytes under a 4500-byte limit stay whole', async () => {
    const h = harness({ settings: limited(4500, 'oldestVersions') });
    seed(h, mainAt(M1));
    seed(h, utilAt(U1));
    savedVersion(await save(h, SRC));
    // The measure lists the root and is held there; the save of util.ts writes into lib, which the measure lists after.
    const gate = holdFirstListing(h.fs, ROOT);
    try {
      await untilHeld(gate, 'the size measure listing the root');
      h.now = NOW + SECOND;
      savedVersion(await save(h, LIB));
    } finally {
      gate.open();
    }
    await h.core.whenIdle();
    assert.deepEqual(h.fs.filePaths(ROOT), [WRITTEN, mainAt(M1), utilAt(U1), JOINED].sort());
    assert.deepEqual(h.trims, []);
  });
});
