// HK-89: the next save enforces the limits even when its bytes are unchanged. A store from before the limits holds 150
// versions of main.ts, over maxVersionsPerFile and over storage.maxSizeMB; a save of the bytes of the newest version writes
// nothing, and still runs that file's count retention (the newest is the one kept) and the size check. Purge on the same
// store ends with the same versions.
import * as assert from 'node:assert/strict';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import { harness, localTime, utf8, type Harness } from './helpers';
import { ROOT, SRC, limited } from './sizeKit';

const COUNT = 150;
const KEEP = 100;
const BYTES = 100;
/** Under 8000 bytes, the 100 versions count retention keeps (10,000 bytes) are trimmed to 7600 bytes: the newest 76. */
const LIMIT = 8000;
const AFTER_TRIM = 76;

/** The 14-digit local timestamp of `time`. */
function timestampOf(time: number): string {
  const date = new Date(time);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

/** The plain versions of main.ts, oldest first: one a minute from Nov 1, 00:00. */
const VERSIONS = Array.from({ length: COUNT }, (_, index) => `${ROOT}/src/main_${timestampOf(localTime(2026, 11, 1) + index * 60_000)}.ts`);

/** The bytes of the version at `index`, 100 of them. */
function bytesOf(index: number): string {
  return `version ${index}`.padEnd(BYTES, '.');
}

/** The legacy store: 150 versions of main.ts under maxVersionsPerFile 100, with `limitBytes` as the size limit. */
function legacyStore(limitBytes: number): Harness {
  const settings: Partial<StoreSettings> = { ...limited(limitBytes), maxVersionsPerFile: KEEP, skipUnchanged: true };
  const h = harness({ settings });
  VERSIONS.forEach((versionPath, index) => h.fs.writeOutside(versionPath, bytesOf(index)));
  return h;
}

/** A save of main.ts with the bytes of its newest version, and the wait for what it sets off. */
async function unchangedSave(h: Harness): Promise<Awaited<ReturnType<Harness['core']['saveVersion']>>> {
  const outcome = await h.core.saveVersion(SRC, { kind: 'save', content: utf8(bytesOf(COUNT - 1)) });
  await h.core.whenIdle();
  return outcome;
}

describe('HistoryCore: an unchanged save on a store over its limits (HK-89)', () => {
  it('writes no version (control)', async () => {
    const h = legacyStore(0);
    const outcome = await unchangedSave(h);
    assert.deepEqual({ saved: outcome.saved, reason: outcome.saved ? undefined : outcome.reason }, { saved: false, reason: 'unchanged' });
  });

  it("runs the file's count retention: the newest 100 versions stay", async () => {
    const h = legacyStore(0);
    await unchangedSave(h);
    assert.deepEqual(h.fs.filePaths(ROOT), VERSIONS.slice(COUNT - KEEP));
  });

  it('sets off the size trim: the newest 76 versions stay', async () => {
    const h = legacyStore(LIMIT);
    await unchangedSave(h);
    assert.equal(h.trims.length, 1, 'no size trim ran');
    assert.deepEqual(h.fs.filePaths(ROOT), VERSIONS.slice(COUNT - AFTER_TRIM));
  });
});

describe('HistoryCore: Purge on a store over its limits (HK-89 control)', () => {
  it('keeps the newest 76 versions, as the unchanged save does', async () => {
    const h = legacyStore(LIMIT);
    await h.core.purge();
    assert.deepEqual(h.fs.filePaths(ROOT), VERSIONS.slice(COUNT - AFTER_TRIM));
  });
});
