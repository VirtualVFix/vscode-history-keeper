// HK-36 at the store: a save whose entry would push the month's central directory past the reader's budget goes on in
// the month's next part, so every part the store writes cold-opens and lists all its versions. Long file names make the
// directory grow while the count and size stay far under the writer's limits.
import * as assert from 'node:assert/strict';
import { CENTRAL_HEADER_LENGTH, LOCAL_EXTRA_LENGTH } from '../../../src/core/archive/format';
import { NOW, SECOND, harness, pathsOf, savedVersion, stamp, utf8, type ArchiveHarness } from './helpers';

const ROOT = '/w/alpha/.history';
const PART_1 = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;

/** A source file name long enough that each of its entries adds a large record to the directory. */
const LONG_BASE = 'n'.repeat(120);
const SRC = `/w/alpha/src/${LONG_BASE}.ts`;

/** The entry name of the long file at NOW plus `seconds` (under a minute). */
function entryAt(seconds: number): string {
  return `src/${LONG_BASE}_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`;
}

/** One directory record of ours for one of these entries. */
const RECORD_BYTES = CENTRAL_HEADER_LENGTH + utf8(entryAt(0)).length + LOCAL_EXTRA_LENGTH;
/** Exactly three records fit; a fourth passes the budget. */
const BUDGET = 3 * RECORD_BYTES;

/** A harness with archives on and the small directory budget. Count and size limits stay at their defaults. */
function budgeted(): ArchiveHarness {
  return harness({ archive: { tunables: { readMaxDirectoryBytes: BUDGET } } });
}

/** Moves the store's clock to NOW plus `seconds` and saves the long file with `text`. */
function saveAt(h: ArchiveHarness, seconds: number, text: string): ReturnType<ArchiveHarness['core']['saveVersion']> {
  const at = NOW + seconds * SECOND;
  h.now = at;
  return h.core.saveVersion(SRC, { kind: 'save', content: utf8(text), time: at });
}

/** Four saves of the long file, one second apart. */
async function fourSaves(h: ArchiveHarness): Promise<void> {
  for (const seconds of [0, 1, 2, 3]) {
    savedVersion(await saveAt(h, seconds, `v${seconds}`));
  }
}

describe('HistoryCore archives: the directory budget of a month (HK-36)', () => {
  it('HK-36: a save whose entry would pass the directory budget goes on in part 2 of the month', async () => {
    const h = budgeted();
    await fourSaves(h);
    assert.deepEqual(
      { [PART_1]: await h.archive.names(PART_1), [PART_2]: await h.archive.names(PART_2) },
      { [PART_1]: [entryAt(0), entryAt(1), entryAt(2)], [PART_2]: [entryAt(3)] },
    );
  });

  it('HK-36: returns the version with its path through part 2 when part 1 has no directory room', async () => {
    const h = budgeted();
    for (const seconds of [0, 1, 2]) {
      savedVersion(await saveAt(h, seconds, `v${seconds}`));
    }
    const outcome = savedVersion(await saveAt(h, 3, 'v3'));
    assert.equal(outcome.version.versionPath, `${PART_2}/${entryAt(3)}`);
  });

  it('HK-36: both parts of a month that rolled over the directory budget cold-open with the content of each version', async () => {
    const h = budgeted();
    await fourSaves(h);
    const texts = [
      await h.archive.text(PART_1, entryAt(0)),
      await h.archive.text(PART_1, entryAt(1)),
      await h.archive.text(PART_1, entryAt(2)),
      await h.archive.text(PART_2, entryAt(3)),
    ];
    assert.deepEqual(texts, ['v0', 'v1', 'v2', 'v3']);
  });

  it('HK-36: lists every version of a month that rolled over the directory budget', async () => {
    const h = budgeted();
    await fourSaves(h);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [
      `${PART_2}/${entryAt(3)}`,
      `${PART_1}/${entryAt(2)}`,
      `${PART_1}/${entryAt(1)}`,
      `${PART_1}/${entryAt(0)}`,
    ]);
  });
});
