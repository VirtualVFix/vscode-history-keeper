// HK-87: at a root whose size this window knows, just under the limit, a save adds what it really added: an archived save
// its compressed entry and records, a same-second overwrite nothing more than the bytes it replaced. Fifty compressible
// archived saves, or fifty overwrites in one second, cause at most one whole-root listing. A save that really takes the
// project over the limit still sets off its size pass.
import * as assert from 'node:assert/strict';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import { ALPHA, NOW, SECOND, harness, savedVersion, stamp, type ArchiveHarness } from './helpers';
import { LIB_DIR, SRC, limited, mainAt, noise, save, seed, utilAt } from './sizeKit';

const U1 = stamp(2026, 12, 1, 9);
const M1 = stamp(2026, 12, 1, 10);
const SAVES = 50;

/** How many times the lib folder was listed since the call log was cleared: once per whole-root listing (saves of main.ts don't list it). */
function libListings(h: ArchiveHarness): number {
  return h.fs.callsOf('readDirectory').filter((call) => call.path === LIB_DIR).length;
}

/**
 * util.ts at U1 and main.ts at M1, 1000 bytes each, in `archive` mode, and a first save of main.ts at NOW that has the
 * root measured. Then the limit becomes what the project weighs plus `marginBytes`, and the call log is cleared.
 */
async function warmRoot(archive: StoreSettings['storageArchive'], marginBytes: number): Promise<ArchiveHarness> {
  const h = harness({ settings: limited(64 * 1024 * 1024, 'oldestVersions', { storageArchive: archive }), archive: true });
  seed(h, utilAt(U1));
  seed(h, mainAt(M1));
  savedVersion(await save(h, SRC, 1000, 'f'));
  await h.core.whenIdle();
  assert.ok(libListings(h) >= 1, 'setup: the first save did not measure the root');
  const weight = (await h.core.measureProject(ALPHA)).liveBytes;
  h.settings = { ...h.settings, ...limited(weight + marginBytes, 'oldestVersions', { storageArchive: archive }) };
  h.fs.clearCalls();
  return h;
}

describe('HistoryCore: saves at a warm root just under the limit (HK-87)', () => {
  it('lists the whole root at most once over 50 compressible archived saves', async () => {
    const h = await warmRoot('monthly', 20_000);
    for (let index = 1; index <= SAVES; index++) {
      h.now = NOW + index * SECOND;
      savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: new TextEncoder().encode(`save ${index}\n${'a'.repeat(8000)}`) }));
      await h.core.whenIdle();
    }
    assert.deepEqual(h.trims, [], 'setup: the saves took the project over the limit');
    assert.ok(libListings(h) <= 1, `${libListings(h)} whole-root listings`);
  });

  it('lists the whole root at most once over 50 saves of new bytes within one second', async () => {
    const h = await warmRoot('off', 5000);
    h.now = NOW + SECOND;
    for (let index = 1; index <= SAVES; index++) {
      savedVersion(await save(h, SRC, 2000, String.fromCharCode(64 + (index % 26) + 1)));
      await h.core.whenIdle();
    }
    assert.deepEqual(h.trims, [], 'setup: the saves took the project over the limit');
    assert.ok(libListings(h) <= 1, `${libListings(h)} whole-root listings`);
  });

  it('still sets off one size pass, which trims, for a save that really takes the project over the limit (control)', async () => {
    const h = await warmRoot('off', 5000);
    h.now = NOW + SECOND;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(87, 8000) }));
    await h.core.whenIdle();
    assert.equal(h.trims.length, 1);
  });
});
