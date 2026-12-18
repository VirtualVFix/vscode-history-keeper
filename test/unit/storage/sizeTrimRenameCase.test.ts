// Review of the size trim (N3): on a volume that folds case, a rename event may spell the old path in another case than
// the save did; it is still the same file or folder. The save a size check protects follows that rename to the new name,
// so the trim, run more than a minute after the save, out of the recent-save grace, still keeps the saved version.
import * as assert from 'node:assert/strict';
import { FakeFileSystem } from './fakeFileSystem';
import { NOW, SECOND, harness, savedVersion, stamp, utf8, type ArchiveHarness } from './helpers';
import { ROOT, SRC, limited, mainAt, seed, utilAt, versionsHolding } from './sizeKit';

/** main.ts at Dec 1 10:00: main.ts is the oldest file of the project, so `oldestFiles` takes it first. */
const M1 = stamp(2026, 12, 1, 10);
/** util.ts at Dec 3 11:00. */
const U2 = stamp(2026, 12, 3, 11);
/** Past the recent-save grace of a save at NOW. */
const LATER = NOW + 61 * SECOND;
const CODE_DIR = '/w/alpha/code';
const IN_CODE = `${CODE_DIR}/main.ts`;

/**
 * On a disk and volume that fold case: main.ts at M1 and util.ts at U2, plain, under a 2500-byte limit in `oldestFiles`.
 * A save of main.ts takes the project to 3000 bytes; before its trim runs, the folder `from` (src, in some spelling) is
 * renamed to /w/alpha/code. The trim takes the oldest file whole, so only the check's protection keeps the saved version.
 */
async function renamedFolder(from: string): Promise<{ readonly h: ArchiveHarness; readonly content: Uint8Array }> {
  const h = harness({
    fs: new FakeFileSystem({ caseInsensitive: true }),
    settings: limited(2500, 'oldestFiles', { storageArchive: 'off' }),
    archive: { volumeOf: async () => ({ foldsCase: true, foldsUnicode: false }) },
  });
  seed(h, mainAt(M1));
  seed(h, utilAt(U2));
  const content = utf8('n'.repeat(1000));
  savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
  h.now = LATER;
  h.fs.writeOutside(IN_CODE, 'the source after the rename\n');
  await h.core.moveHistory(from, CODE_DIR);
  await h.core.whenIdle();
  return { h, content };
}

describe('HistoryCore: a size trim after a rename spelled in another case (N3)', () => {
  it('keeps the saved version when the rename spells the folder as the save did (control)', async () => {
    const { h, content } = await renamedFolder('/w/alpha/src');
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${JSON.stringify(h.fs.filePaths(ROOT))}`);
    assert.equal((await versionsHolding(h, IN_CODE, content)).length, 1, JSON.stringify(h.fs.filePaths(ROOT)));
  });

  it('keeps the saved version when the rename spells the folder in another case than the save did', async () => {
    const { h, content } = await renamedFolder('/w/alpha/SRC');
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${JSON.stringify(h.fs.filePaths(ROOT))}`);
    assert.equal((await versionsHolding(h, IN_CODE, content)).length, 1, JSON.stringify(h.fs.filePaths(ROOT)));
  });
});
