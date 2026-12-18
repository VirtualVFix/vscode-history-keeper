// HK-85: a size trim whose forced compaction fails leaves the zip owing that compaction. Its live bytes fit the limit, its
// bytes on disk don't. The next eligible pass, once HELD_BACK_RETRY_MS has passed, or a Purge, compacts it: the disk total
// comes under the limit, no version is deleted to get there, and nothing is owed afterwards.
import * as assert from 'node:assert/strict';
import { HELD_BACK_RETRY_MS } from '../../../src/core/storage/rootSizes';
import { ALPHA, NOW, SECOND, harness, localTime, savedVersion, type ArchiveHarness } from './helpers';
import { LIB, NOVEMBER, ROOT, SRC, limited, noise, save } from './sizeKit';

/** November's versions of main.ts, one a day from Nov 1 to Nov 5, 1000 raw bytes each. */
const NOVEMBER_DAYS = [1, 2, 3, 4, 5];

/** What a compaction of `archivePath` ends with: a rename of the rewritten file onto it. */
function compactions(h: ArchiveHarness, archivePath: string): number {
  return h.archive.files.callsOf('rename').filter((call) => call.to === archivePath).length;
}

/** The archive's entry names, sorted, and the plain files of the root: what the history holds. */
async function holdings(h: ArchiveHarness): Promise<{ readonly entries: string[]; readonly plain: string[] }> {
  return { entries: ((await h.archive.names(NOVEMBER)) ?? []).sort(), plain: h.fs.filePaths(ROOT).filter((filePath) => !filePath.endsWith('.zip')) };
}

/**
 * November's zip of five saves, made in November with archives on. Then archives go off, and a save of main.ts at NOW
 * (1000 plain bytes) takes the project 300 bytes over the limit: the trim drops the oldest entry in place, and the forced
 * compaction after it fails once at its last step. Live bytes then fit; the zip's dead bytes keep the disk over.
 */
async function compactionFailedOnce(): Promise<{ readonly h: ArchiveHarness; readonly limit: number }> {
  const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'monthly' }), archive: true });
  for (const day of NOVEMBER_DAYS) {
    h.now = localTime(2026, 11, day, 10);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: noise(day, 1000) }));
  }
  h.now = NOW;
  const before = (await h.core.measureProject(ALPHA)).liveBytes;
  const limit = before + 1000 - 300;
  h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
  h.archive.files.failWhere('rename', (call) => call.to === NOVEMBER);
  savedVersion(await save(h, SRC, 1000, 'n'));
  await h.core.whenIdle();
  await h.core.flushHeld();
  const entries = (await h.archive.names(NOVEMBER)) ?? [];
  assert.equal(entries.length, NOVEMBER_DAYS.length - 1, `setup: the trim did not drop one entry: ${JSON.stringify(entries)}`);
  assert.ok(
    h.log.warnings.some((line) => line.startsWith(`Couldn't compact ${NOVEMBER}`)),
    `setup: the compaction did not fail: ${JSON.stringify(h.log.warnings)}`,
  );
  const { liveBytes, diskBytes } = await h.core.measureProject(ALPHA);
  assert.ok(liveBytes <= limit && diskBytes > limit, `setup: live ${liveBytes}, disk ${diskBytes}, limit ${limit}`);
  h.archive.files.clearCalls();
  return { h, limit };
}

describe('HistoryCore: a zip that owes a compaction after a size trim (HK-85)', () => {
  /** A save of util.ts once HELD_BACK_RETRY_MS has passed: it may set off the next pass. */
  async function nextEligibleSave(h: ArchiveHarness, after = HELD_BACK_RETRY_MS + SECOND): Promise<void> {
    h.now += after;
    // A fill of its own per second of the clock: two of these saves never hold the same bytes, which skipUnchanged would skip.
    const fill = String.fromCharCode(0x61 + (Math.floor(h.now / SECOND) % 26));
    savedVersion(await save(h, LIB, 10, fill));
    await h.core.whenIdle();
    await h.core.flushHeld();
  }

  it('compacts it at the next pass after HELD_BACK_RETRY_MS: the disk total comes under the limit', async () => {
    const { h, limit } = await compactionFailedOnce();
    await nextEligibleSave(h);
    const { diskBytes } = await h.core.measureProject(ALPHA);
    assert.ok(diskBytes <= limit, `${diskBytes} bytes on disk over a limit of ${limit}`);
  });

  it('deletes no version to get there at that pass: the same versions stay, and the new one', async () => {
    const { h } = await compactionFailedOnce();
    const before = await holdings(h);
    await nextEligibleSave(h);
    const after = await holdings(h);
    assert.deepEqual(after.entries, before.entries);
    assert.deepEqual(
      after.plain.filter((filePath) => !filePath.startsWith(`${ROOT}/lib/`)),
      before.plain,
    );
  });

  it('owes nothing once that pass compacted: a save 31 s later rewrites nothing', async () => {
    const { h, limit } = await compactionFailedOnce();
    await nextEligibleSave(h);
    assert.ok((await h.core.measureProject(ALPHA)).diskBytes <= limit, 'the pass did not compact the zip');
    h.archive.files.clearCalls();
    await nextEligibleSave(h);
    assert.equal(compactions(h, NOVEMBER), 0);
  });

  it('is compacted by a Purge: the disk total comes under the limit', async () => {
    const { h, limit } = await compactionFailedOnce();
    await h.core.purge();
    await h.core.whenIdle();
    const { diskBytes } = await h.core.measureProject(ALPHA);
    assert.ok(diskBytes <= limit, `${diskBytes} bytes on disk over a limit of ${limit}`);
  });

  it('deletes no version in that Purge', async () => {
    const { h } = await compactionFailedOnce();
    const before = await holdings(h);
    const purged = await h.core.purge();
    assert.deepEqual({ purged, holdings: await holdings(h) }, { purged: 0, holdings: before });
  });

  it('owes nothing after that Purge: the next pass after HELD_BACK_RETRY_MS rewrites nothing', async () => {
    const { h, limit } = await compactionFailedOnce();
    await h.core.purge();
    assert.ok((await h.core.measureProject(ALPHA)).diskBytes <= limit, 'the Purge did not compact the zip');
    h.archive.files.clearCalls();
    await nextEligibleSave(h);
    assert.equal(compactions(h, NOVEMBER), 0);
  });
});
