// HK-88: Relocate and a storage move forget what this window knew of the size of every root they touched. A root measured
// before history was moved into it is measured again on the next save, within the five minutes a measure is trusted, and
// trimmed to the limit with the new version kept. Both for a Relocate into a measured root and for a move back to a target
// whose root was measured before.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName } from '../../../src/core/storage/layout';
import { ALPHA, ALPHA_HASH, DATA, FALLBACK, NOW, SECOND, harness, savedVersion, stamp, type Harness } from './helpers';
import { ROOT, SRC, limited, save, seed } from './sizeKit';

const U1 = stamp(2026, 12, 1, 9);
const M1 = stamp(2026, 12, 1, 10);
/** The versions moved in: three of 2000 bytes, older than everything else. */
const MOVED = [stamp(2026, 11, 20, 9), stamp(2026, 11, 21, 9), stamp(2026, 11, 22, 9)];
/** The small save after the move, ten seconds after the save that measured the root. */
const SMALL = stamp(2026, 12, 4, 12, 0, 10);
const LIMIT = 5000;

/** The lib folder of a root: listed by a whole-root measure, not by a save of main.ts. */
function libListings(h: Harness, root: string): number {
  return h.fs.callsOf('readDirectory').filter((call) => call.path === `${root}/lib`).length;
}

/**
 * In `root`: util.ts at U1 and main.ts at M1 (1000 bytes each), and a save of main.ts at NOW (1000 bytes) that measures
 * the root: 3000 bytes, under the limit.
 */
async function warm(h: Harness, root: string): Promise<void> {
  seed(h, `${root}/lib/util_${U1}.ts`);
  seed(h, `${root}/src/main_${M1}.ts`);
  savedVersion(await save(h, SRC));
  await h.core.whenIdle();
  assert.ok(libListings(h, root) >= 1, 'setup: the save did not measure the root');
}

/**
 * A save of 100 bytes of main.ts ten seconds after NOW, once history moved in, and the wait for its size check. A save of
 * main.ts lists the src folder only, so a listing of lib after it is the measure's.
 */
async function smallSave(h: Harness): Promise<void> {
  h.fs.clearCalls();
  h.now = NOW + 10 * SECOND;
  savedVersion(await save(h, SRC, 100, 'x'));
  await h.core.whenIdle();
}

/** What `root` holds after the trim: util.ts at U1, main.ts at M1, NOW and the small save; the moved versions went. */
function expectedSurvivors(root: string): string[] {
  return [`${root}/lib/util_${U1}.ts`, `${root}/src/main_${M1}.ts`, `${root}/src/main_${stamp(2026, 12, 4, 12)}.ts`, `${root}/src/main_${SMALL}.ts`].sort();
}

/** The version files in `root`: what `filePaths` finds, less the root's `project.json`. */
function versionFiles(h: Harness, root: string): string[] {
  return h.fs.filePaths(root).filter((filePath) => !filePath.endsWith('/project.json'));
}

describe('HistoryCore: a save within 5 minutes after Relocate brought history into a measured root (HK-88)', () => {
  const DATA_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const OLD_ROOT = `${DATA}/${folderRootName('/w/old', path.posix)}`;

  /** alpha in folder mode under DATA, measured at 3000 bytes; then Relocate brings 6000 bytes of an old project's history in. */
  async function relocatedIntoWarmRoot(): Promise<Harness> {
    const h = harness({ settings: limited(LIMIT, 'oldestVersions', { storageMode: 'folder', storageFolder: DATA }) });
    h.fs.writeOutside(`${DATA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    await warm(h, DATA_ROOT);
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }));
    MOVED.forEach((timestamp) => seed(h, `${OLD_ROOT}/src/main_${timestamp}.ts`, 2000));
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.equal(versionFiles(h, DATA_ROOT).length, 6, 'setup: the relocate did not bring the old versions in');
    return h;
  }

  it('measures the root again', async () => {
    const h = await relocatedIntoWarmRoot();
    await smallSave(h);
    assert.ok(libListings(h, DATA_ROOT) >= 1, 'the small save was not followed by a measure of the root');
  });

  it('trims the moved versions and keeps the new one', async () => {
    const h = await relocatedIntoWarmRoot();
    await smallSave(h);
    assert.deepEqual(versionFiles(h, DATA_ROOT), expectedSurvivors(DATA_ROOT));
  });
});

describe('HistoryCore: a save within 5 minutes after a storage move back to a measured root (HK-88)', () => {
  const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;

  /**
   * alpha in project mode, measured at 3000 bytes; a move to folder mode, 6000 bytes of history written there by another
   * window, and a move back to project mode: into the root measured at first.
   */
  async function movedBackIntoWarmRoot(): Promise<Harness> {
    const h = harness({ settings: limited(LIMIT, 'oldestVersions') });
    await warm(h, ROOT);
    h.settings = { ...h.settings, storageMode: 'folder' };
    await h.core.applyStorageSettings(true);
    MOVED.forEach((timestamp) => seed(h, `${FOLDER_ROOT}/src/main_${timestamp}.ts`, 2000));
    h.settings = { ...h.settings, storageMode: 'project' };
    await h.core.applyStorageSettings(true);
    assert.equal(versionFiles(h, ROOT).length, 6, 'setup: the move back did not bring every version to the project root');
    return h;
  }

  it('measures the root again', async () => {
    const h = await movedBackIntoWarmRoot();
    await smallSave(h);
    assert.ok(libListings(h, ROOT) >= 1, 'the small save was not followed by a measure of the root');
  });

  it('trims the moved versions and keeps the new one', async () => {
    const h = await movedBackIntoWarmRoot();
    await smallSave(h);
    assert.deepEqual(versionFiles(h, ROOT), expectedSurvivors(ROOT));
  });
});
