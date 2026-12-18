// The size trim leaves gaps between its batches (review of 882c7d7, row SL): work queued while a pass runs gets its turn
// in the next gap, not after the whole pass. A save queued during a batch returns before the pass's last batch, and the
// pass still ends at its target with the survivors a control expects. That save's own size check joins or follows the
// pass in the same window: no second take of the size lock, no held-back or busy line. A storage switch queued during a
// batch ends the pass in the next gap: the size lock is released and the new root is untouched.
import * as assert from 'node:assert/strict';
import { lockPathOf } from '../../../src/core/archive/names';
import { TRIM_TARGET_RATIO } from '../../../src/core/storage/sizeTrim';
import type { SaveOutcome } from '../../../src/contracts';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { ALPHA, ALPHA_HASH, FALLBACK, harness, stamp, type ArchiveHarness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { LIB, NOVEMBER, ROOT, SRC, limited, mainAt, noise } from './sizeKit';

const OCTOBER = `${ROOT}/history-2026-10.zip`;
const P1 = mainAt(stamp(2026, 12, 1, 10));
const P2 = mainAt(stamp(2026, 12, 2, 10));
const KEEPER = mainAt(stamp(2026, 12, 3, 10));
/** Where alpha's history goes in folder mode. */
const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;

/** `count` entries of main.ts in `month` of 2026, from the 10th at 10:00, a day apart, 1000 bytes each. */
function monthEntries(month: number, count: number, seedBase: number): ZipItem[] {
  return Array.from({ length: count }, (_, index) => ({ name: `src/main_${stamp(2026, month, 10 + index, 10)}.ts`, data: noise(seedBase + index, 1000) }));
}

/** What happened during the pass, in order. */
type Happening = 'october batch' | 'november batch' | 'plain batch' | 'save written';

/** A scene of three batches and the record of what happened in it. */
interface ThreeBatches {
  readonly h: ArchiveHarness;
  readonly limit: number;
  readonly happenings: Happening[];
  /** Size lock creates in alpha's root. */
  readonly creates: () => number;
}

/**
 * October's and November's zips with two versions each (end-record comments, so every removal rewrites them), plain
 * main.ts at Dec 1, Dec 2 and Dec 3, 1000 bytes each, archives off, under a limit that asks for about 5400 bytes: Purge
 * picks October, November and main.ts at Dec 1, three batches. `duringFirstBatch` runs once, when the trim locks October
 * under the size lock; it may queue work, not wait for it. Records the batches, the writes of util.ts versions and the
 * size lock creates.
 */
async function threeBatches(duringFirstBatch: (h: ArchiveHarness) => void): Promise<ThreeBatches> {
  const h = harness({ settings: limited(0, 'oldestVersions', { storageArchive: 'off' }), archive: true });
  h.fs.writeOutside(OCTOBER, zipBytes(monthEntries(10, 2, 80), { comment: 'x' }));
  h.fs.writeOutside(NOVEMBER, zipBytes(monthEntries(11, 2, 90), { comment: 'x' }));
  [P1, P2, KEEPER].forEach((versionPath, index) => h.fs.writeOutside(versionPath, noise(index + 3, 1000)));
  const total = (await h.core.measureProject(ALPHA)).liveBytes;
  const limit = Math.ceil((total - 5400) / TRIM_TARGET_RATIO);
  h.settings = { ...h.settings, ...limited(limit, 'oldestVersions', { storageArchive: 'off' }) };
  const happenings: Happening[] = [];
  let creates = 0;
  let started = false;
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (call.op === 'createExclusive' && call.path === sizeLockPath(ROOT)) {
      creates += 1;
    }
    if (call.op === 'createExclusive' && call.path === lockPathOf(OCTOBER) && h.fs.isFile(sizeLockPath(ROOT))) {
      happenings.push('october batch');
      if (!started) {
        started = true;
        duringFirstBatch(h);
      }
    }
    if (call.op === 'createExclusive' && call.path === lockPathOf(NOVEMBER) && h.fs.isFile(sizeLockPath(ROOT))) {
      happenings.push('november batch');
    }
    await previous?.(call);
  };
  const isSaved = (filePath: string): boolean => filePath.startsWith(`${ROOT}/lib/util_`);
  const deleteFile = h.fs.deleteFile.bind(h.fs);
  h.fs.deleteFile = async (filePath: string) => {
    if (filePath === P1) {
      happenings.push('plain batch');
    }
    return deleteFile(filePath);
  };
  const rename = h.fs.rename.bind(h.fs);
  h.fs.rename = async (fromPath: string, toPath: string, overwrite?: boolean) => {
    if (fromPath === P1) {
      happenings.push('plain batch');
    }
    if (isSaved(toPath)) {
      happenings.push('save written');
    }
    return rename(fromPath, toPath, overwrite);
  };
  const writeFile = h.fs.writeFile.bind(h.fs);
  h.fs.writeFile = async (filePath: string, data: Uint8Array) => {
    if (isSaved(filePath)) {
      happenings.push('save written');
    }
    return writeFile(filePath, data);
  };
  const createNew = h.fs.createNew.bind(h.fs);
  h.fs.createNew = async (filePath: string, data: Uint8Array) => {
    if (isSaved(filePath)) {
      happenings.push('save written');
    }
    return createNew(filePath, data);
  };
  return { h, limit, happenings, creates: () => creates };
}

describe('HistoryCore: a save queued while a size trim runs (SL)', () => {
  /** `threeBatches` with a 10-byte save of util.ts queued during the first batch, after the Purge and that save. */
  async function saveDuringTrim(): Promise<ThreeBatches & { readonly outcome: SaveOutcome }> {
    let pending: Promise<SaveOutcome> | undefined;
    const scene = await threeBatches((h) => {
      pending = h.core.saveVersion(LIB, { kind: 'save', content: noise(77, 10) });
    });
    await scene.h.core.purge();
    assert.ok(pending !== undefined, 'setup: the trim never locked October under the size lock');
    const outcome = await pending;
    await scene.h.core.whenIdle();
    return { ...scene, outcome };
  }

  it("writes the save's version before the trim's last batch", async () => {
    const { happenings } = await saveDuringTrim();
    const written = happenings.indexOf('save written');
    const lastBatch = Math.max(happenings.lastIndexOf('october batch'), happenings.lastIndexOf('november batch'), happenings.lastIndexOf('plain batch'));
    assert.ok(written >= 0 && written < lastBatch, JSON.stringify(happenings));
  });

  it('still ends at its target, keeping exactly main.ts at Dec 2, the keeper and the saved version', async () => {
    const { h, limit, outcome } = await saveDuringTrim();
    assert.ok(outcome.saved, 'setup: the save wrote no version');
    const survivors = [...(await h.core.listVersions(SRC)), ...(await h.core.listVersions(LIB))].map((version) => version.versionPath).sort();
    const live = (await h.core.measureProject(ALPHA)).liveBytes;
    assert.deepEqual(
      { survivors, atTarget: live <= Math.floor(limit * TRIM_TARGET_RATIO) },
      { survivors: [P2, KEEPER, outcome.version.versionPath].sort(), atTarget: true },
    );
  });

  it("joins or follows the pass with the save's own size check: one size lock create, no busy or held-back line", async () => {
    const { h, creates } = await saveDuringTrim();
    const lockLines = [...h.log.infos, ...h.log.warnings].filter((line) => /busy|size lock|removed nothing/.test(line));
    assert.deepEqual({ creates: creates(), lockLines }, { creates: 1, lockLines: [] });
  });
});

describe('HistoryCore: a storage switch queued while a size trim runs (SL)', () => {
  /** `threeBatches` with a switch to folder mode queued during the first batch, after the Purge and the switch. */
  async function switchDuringTrim(): Promise<ThreeBatches> {
    let pending: Promise<unknown> | undefined;
    const scene = await threeBatches((h) => {
      h.settings = { ...h.settings, storageMode: 'folder' };
      pending = h.core.applyStorageSettings(true);
    });
    await scene.h.core.purge();
    assert.ok(pending !== undefined, 'setup: the trim never locked October under the size lock');
    await pending;
    await scene.h.core.whenIdle();
    return scene;
  }

  it('ends the pass in the next gap: November and main.ts at Dec 1 are not taken', async () => {
    const { h } = await switchDuringTrim();
    const november = (await h.archive.names(`${FOLDER_ROOT}/history-2026-11.zip`)) ?? (await h.archive.names(NOVEMBER)) ?? [];
    const p1 = h.fs.isFile(`${FOLDER_ROOT}/src/main_${stamp(2026, 12, 1, 10)}.ts`) || h.fs.isFile(P1);
    assert.deepEqual({ novemberEntries: november.length, p1 }, { novemberEntries: 2, p1: true });
  });

  it('releases the size lock and never takes one in the new root', async () => {
    const { h } = await switchDuringTrim();
    const newRootLocks = h.archive.files.callsOf('createExclusive').filter((call) => call.path === sizeLockPath(FOLDER_ROOT));
    assert.deepEqual(
      { oldLock: h.fs.isFile(sizeLockPath(ROOT)), newLock: h.fs.isFile(sizeLockPath(FOLDER_ROOT)), newRootLocks: newRootLocks.length },
      { oldLock: false, newLock: false, newRootLocks: 0 },
    );
  });
});
