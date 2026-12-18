// HK-81: a labeled checkpoint held twice, as an archived entry and as a plain copy with the same bytes and the same label,
// is one version to the size trim, as it is to the list. Under newestVersions it is the newest version of its file and
// stays, through a Purge and through the trim a save to another file sets off. A plain version and an entry of the same
// name with different labels are two versions, and the trim never takes both.
import * as assert from 'node:assert/strict';
import type { Version } from '../../../src/model';
import { harness, sidecarText, stamp, type ArchiveHarness } from './helpers';
import { DECEMBER, LIB, SRC, limited, mainAt, noise, save } from './sizeKit';

const META = '.meta.json';
const CHECKPOINT = stamp(2026, 12, 1, 10);
const ENTRY = `src/main_${CHECKPOINT}.ts`;
const BYTES = noise(81, 1000);

/** The label a sidecar of a checkpoint with `note` holds. */
function checkpointLabel(note: string): string {
  return sidecarText({ kind: 'checkpoint', note });
}

/**
 * main.ts at CHECKPOINT twice: an entry of December's zip with its sidecar entry, and a plain copy of the same bytes with
 * a sidecar file. The entry is labeled `archivedNote`, the copy `plainNote`. Under a 100-byte limit and newestVersions.
 */
function heldTwice(archivedNote: string, plainNote: string): ArchiveHarness {
  const h = harness({ settings: limited(100, 'newestVersions', { storageArchive: 'monthly' }), archive: true });
  h.archive.plant(DECEMBER, [
    { name: ENTRY, data: BYTES },
    { name: ENTRY + META, data: checkpointLabel(archivedNote) },
  ]);
  h.fs.writeOutside(mainAt(CHECKPOINT), BYTES);
  h.fs.writeOutside(mainAt(CHECKPOINT) + META, checkpointLabel(plainNote));
  return h;
}

/** The kind and note of each listed version of main.ts, sorted by note. */
async function labelsOfMain(h: ArchiveHarness): Promise<{ kind: string; note: string | undefined }[]> {
  const versions: readonly Version[] = await h.core.listVersions(SRC);
  return versions.map((version) => ({ kind: version.kind, note: version.note })).sort((a, b) => ((a.note ?? '') < (b.note ?? '') ? -1 : 1));
}

describe('HistoryCore: a labeled checkpoint held as an entry and a plain copy, under newestVersions (HK-81)', () => {
  it('lists the checkpoint once before anything runs', async () => {
    const h = heldTwice('before refactor', 'before refactor');
    assert.deepEqual(await labelsOfMain(h), [{ kind: 'checkpoint', note: 'before refactor' }]);
  });

  it('still lists the checkpoint, with its label, after a Purge', async () => {
    const h = heldTwice('before refactor', 'before refactor');
    await h.core.purge();
    assert.deepEqual(await labelsOfMain(h), [{ kind: 'checkpoint', note: 'before refactor' }]);
  });

  it('still lists the checkpoint, with its label, after a save to another file sets off a trim', async () => {
    const h = heldTwice('before refactor', 'before refactor');
    await save(h, LIB, 1000);
    await h.core.whenIdle();
    assert.deepEqual(await labelsOfMain(h), [{ kind: 'checkpoint', note: 'before refactor' }]);
  });
});

describe('HistoryCore: an entry and a plain version of the same name with different labels (HK-81 control)', () => {
  it('lists them as two versions', async () => {
    const h = heldTwice('after review', 'before refactor');
    assert.deepEqual(await labelsOfMain(h), [
      { kind: 'checkpoint', note: 'after review' },
      { kind: 'checkpoint', note: 'before refactor' },
    ]);
  });

  it('keeps at least one of them through a Purge, each with its own label', async () => {
    const h = heldTwice('after review', 'before refactor');
    await h.core.purge();
    const left = await labelsOfMain(h);
    assert.ok(left.length >= 1, 'the Purge took both');
    for (const label of left) {
      assert.ok(label.note === 'after review' || label.note === 'before refactor', `a version lost its label: ${JSON.stringify(label)}`);
    }
  });
});
