// dropEntries: a directory-only drop, then dead markers on the dropped local headers, with the same check against the
// file before every write as an append. Runs on MemoryArchiveFiles; one test runs `unzip -t` on the result.
import * as assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ParsedArchive } from '../../../src/core/archive/reader';
import { appendEntries, dropEntries } from '../../../src/core/archive/writer';
import {
  ARCHIVE,
  DEAD_BYTES,
  assertBytes,
  assertGuardedChanges,
  assertMatchesDisk,
  buildArchive,
  changes,
  contents,
  entry,
  entryOf,
  expected,
  journalOf,
  kinds,
  namesOf,
  noise,
  openBytes,
  openEntries,
  openOn,
  rejectsWith,
  repeated,
  reread,
  spanOf,
  u32Bytes,
  utf8,
  writesOf,
} from './writerHelpers';
import { buildArchive as buildRawArchive } from './zipBytes';
import { makeTempDir, removeTempDir, requireTool, runTool } from './zipTools';

const A = entry('src/a_20261207100000.ts', repeated('export const a = 1;\n', 20));
const B = entry('src/b_20261207100100.ts', noise(120, 2));
const C = entry('docs/c_20261207100200.md', '# C\n');
const D = entry('src/d_20261207100300.ts', repeated('const d = 4;\n', 15));
const E = entry('src/e_20261207100400.ts', noise(40, 5));

/** The bytes a dropped entry leaves in the file. */
function spanOfEntry(name: string, compressedSize: number): number {
  return spanOf(utf8(name).length, compressedSize);
}

describe('archive writer: dropEntries', () => {
  it('takes the dropped names out of the directory', async () => {
    const h = await openEntries([A, B, C, D]);
    const archive = await dropEntries(h.ctx, h.archive, [B.name, C.name]);
    assert.deepEqual(namesOf(archive), [A.name, D.name]);
    assert.deepEqual(namesOf(await reread(h.files)), [A.name, D.name]);
  });

  it('keeps the other entries with their bytes and offsets', async () => {
    const h = await openEntries([A, B, C, D]);
    const archive = await dropEntries(h.ctx, h.archive, [B.name, C.name]);
    assert.deepEqual(await contents(h.files), expected([A, D]));
    for (const name of [A.name, D.name]) {
      assert.equal(entryOf(archive, name).offset, entryOf(h.archive, name).offset, name);
    }
  });

  it('marks the dropped local headers dead and leaves the rest of their bytes as they were', async () => {
    const built = buildArchive([A, B, C, D]);
    const h = await openBytes(built.bytes);
    await dropEntries(h.ctx, h.archive, [B.name, C.name]);
    const after = h.files.get(ARCHIVE);
    assert.ok(after !== undefined);
    for (const item of [B, C]) {
      const old = entryOf(h.archive, item.name);
      const end = old.offset + spanOfEntry(item.name, old.compressedSize);
      assertBytes(after.subarray(old.offset, old.offset + 4), DEAD_BYTES, `${item.name} marker`);
      assertBytes(after.subarray(old.offset + 4, end), built.bytes.subarray(old.offset + 4, end), `${item.name} rest`);
    }
  });

  it('truncates to the directory offset, writes the directory, syncs, then writes the dead markers and syncs again', async () => {
    const h = await openEntries([A, B, C, D]);
    const mark = h.files.journal.length;
    await dropEntries(h.ctx, h.archive, [B.name, C.name]);
    const journal = journalOf(h.files, mark);
    // Truncating first means a torn directory write never sits in front of the old end record.
    assert.deepEqual(kinds(journal), ['truncate', 'write', 'sync', 'write', 'write', 'sync']);
    const truncate = journal[0];
    assert.ok(truncate !== undefined && truncate.kind === 'truncate');
    assert.equal(truncate.length, h.archive.directoryOffset);
    const [directory, ...markers] = writesOf(journal);
    assert.equal(directory?.position, h.archive.directoryOffset);
    assert.deepEqual(
      markers.map((m) => m.position).sort((x, y) => x - y),
      [entryOf(h.archive, B.name).offset, entryOf(h.archive, C.name).offset].sort((x, y) => x - y),
    );
    for (const marker of markers) {
      assertBytes(marker.data, DEAD_BYTES);
    }
  });

  it('ends the file right after the new directory', async () => {
    const h = await openEntries([A, B, C, D]);
    await dropEntries(h.ctx, h.archive, [B.name]);
    const disk = await reread(h.files);
    assert.equal(h.files.get(ARCHIVE)?.length, disk.directoryOffset + disk.directorySize + 22);
    assert.equal(disk.directoryOffset, h.archive.directoryOffset);
  });

  it("grows deadBytes by the dropped entries' bytes", async () => {
    const h = await openEntries([A, B, C, D]);
    const dropped = [B, C].reduce((sum, item) => sum + spanOfEntry(item.name, entryOf(h.archive, item.name).compressedSize), 0);
    const archive = await dropEntries(h.ctx, h.archive, [B.name, C.name]);
    assert.equal(archive.deadBytes, h.archive.deadBytes + dropped);
    assert.equal((await reread(h.files)).deadBytes, h.archive.deadBytes + dropped);
  });

  it('ignores names that are not in the archive', async () => {
    const h = await openEntries([A, B, C]);
    const archive = await dropEntries(h.ctx, h.archive, [B.name, 'src/nope.ts', '']);
    assert.deepEqual(namesOf(archive), [A.name, C.name]);
    assert.deepEqual(await contents(h.files), expected([A, C]));
  });

  it('neither writes nor syncs when no name is in the archive', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    const archive = await dropEntries(h.ctx, h.archive, ['src/nope.ts']);
    assert.deepEqual(h.files.journal.slice(mark), []);
    assert.deepEqual(namesOf(archive), [A.name, B.name, C.name]);
  });

  it('drops a name given twice once', async () => {
    const h = await openEntries([A, B, C]);
    const archive = await dropEntries(h.ctx, h.archive, [B.name, B.name]);
    assert.deepEqual(namesOf(archive), [A.name, C.name]);
    await assertMatchesDisk(h.files, archive);
  });

  it('drops only the exact name, not a name it is a prefix of', async () => {
    const h = await openEntries([entry('src/a.ts', 'a'), entry('src/a.tsx', 'b')]);
    const archive = await dropEntries(h.ctx, h.archive, ['src/a.ts']);
    assert.deepEqual(namesOf(archive), ['src/a.tsx']);
  });

  it('leaves a valid archive with an empty directory after dropping every entry', async () => {
    const h = await openEntries([A, B, C]);
    const archive = await dropEntries(h.ctx, h.archive, [A.name, B.name, C.name]);
    const disk = await reread(h.files);
    assert.deepEqual(namesOf(disk), []);
    assert.equal(disk.records.length, 0);
    assert.equal(disk.deadBytes, h.archive.directoryOffset);
    assert.equal(h.files.get(ARCHIVE)?.length, h.archive.directoryOffset + 22);
    assert.deepEqual(namesOf(archive), []);
  });

  it('keeps the archive appendable after dropping its first entry', async () => {
    const h = await openEntries([A, B, C]);
    const archive = await dropEntries(h.ctx, h.archive, [A.name]);
    assert.equal(archive.appendable, true);
    assert.equal((await reread(h.files)).appendable, true);
  });

  it('counts a dropped first entry as dead bytes', async () => {
    const h = await openEntries([A, B, C]);
    const span = spanOfEntry(A.name, entryOf(h.archive, A.name).compressedSize);
    const archive = await dropEntries(h.ctx, h.archive, [A.name]);
    assert.equal(archive.deadBytes, span);
    assert.equal((await reread(h.files)).deadBytes, span);
  });

  it('takes an append with the archive it returned', async () => {
    const h = await openEntries([A, B, C, D]);
    const dropped = await dropEntries(h.ctx, h.archive, [B.name]);
    const { archive } = await appendEntries(h.ctx, dropped, [E], 'fail');
    await assertMatchesDisk(h.files, archive);
    assert.deepEqual(await contents(h.files), expected([A, C, D, E]));
  });

  it('returns the archive as it is now on disk', async () => {
    const h = await openEntries([A, B, C, D]);
    const archive = await dropEntries(h.ctx, h.archive, [B.name, D.name]);
    await assertMatchesDisk(h.files, archive);
  });
});

describe('archive writer: dropEntries checks the file before writing', () => {
  it('throws conflict when another handle appended since the read, and writes nothing', async () => {
    const first = await openEntries([A, B, C]);
    const second = await openOn(first.files);
    await appendEntries(second.ctx, second.archive, [D], 'fail');
    const mark = first.files.journal.length;
    await rejectsWith(dropEntries(first.ctx, first.archive, [B.name]), 'conflict');
    assert.deepEqual(changes(first.files, mark), []);
    assert.deepEqual(await contents(first.files), expected([A, B, C, D]));
  });

  it('throws conflict when the end record names another directory offset at the same size, and writes nothing', async () => {
    const h = await openEntries([A, B, C]);
    const other = await h.files.openWrite(ARCHIVE);
    await other.write(h.archive.fileSize - 6, u32Bytes(h.archive.directoryOffset + 1));
    const mark = h.files.journal.length;
    await rejectsWith(dropEntries(h.ctx, h.archive, [B.name]), 'conflict');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('calls beforeWrite before the truncate and directory write, and again before the markers', async () => {
    const h = await openEntries([A, B, C, D]);
    await dropEntries(h.ctx, h.archive, [B.name, C.name]);
    assert.equal(assertGuardedChanges(h.files, h.beforeWrites), 4, 'the truncate, the directory and two markers');
  });

  it('stops when beforeWrite throws, and writes nothing', async () => {
    const lost = new ArchiveError('conflict', ARCHIVE, 'The lock is gone.');
    const h = await openEntries([A, B, C], {
      beforeWrite: async () => {
        throw lost;
      },
    });
    const mark = h.files.journal.length;
    await assert.rejects(dropEntries(h.ctx, h.archive, [B.name]), (error: unknown) => error === lost);
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('refuses an archive that is not appendable and writes nothing', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await assert.rejects(dropEntries(h.ctx, { ...h.archive, appendable: false }, [B.name]));
    assert.deepEqual(changes(h.files, mark), []);
  });
});

/** Where a crafted record's local header offset points, from the layout of the archive around it. */
type StrayOffset = (layout: { readonly directoryOffset: number; readonly fileSize: number }) => number;

/**
 * a.txt and b.txt, stored as another tool writes them in our subset, then a record of c.txt that has no bytes in the
 * file and whose local header offset is `at`: appendable, and only a crafted file has such a record.
 */
function strayRecordArchive(at: StrayOffset): Uint8Array {
  const build = (offset: number): { bytes: Uint8Array; directoryOffset: number } =>
    buildRawArchive([
      { name: 'a.txt', data: utf8('alpha') },
      { name: 'b.txt', data: utf8('bravo') },
      { name: 'c.txt', data: utf8('charlie'), recordOnly: true, central: { offset } },
    ]);
  // The record's offset doesn't change the layout, so a first build tells where things are.
  const probe = build(0);
  return build(at({ directoryOffset: probe.directoryOffset, fileSize: probe.bytes.length })).bytes;
}

/** The returned archive's directory region, or undefined when it has none; compiles whether the field is optional or not. */
function regionOf(archive: ParsedArchive): { readonly offset: number; readonly bytes: Uint8Array } | undefined {
  return archive.directoryRegion;
}

const STRAY_OFFSETS: readonly (readonly [string, StrayOffset])[] = [
  ['at the directory offset', ({ directoryOffset }) => directoryOffset],
  ['inside the directory', ({ directoryOffset }) => directoryOffset + 10],
  ['two bytes before the directory, so a marker would reach into it', ({ directoryOffset }) => directoryOffset - 2],
  ['past the end of the file', ({ fileSize }) => fileSize + 4096],
];

describe('archive writer: dropEntries of a record whose local header offset is not before the directory', () => {
  for (const [label, at] of STRAY_OFFSETS) {
    it(`writes nothing but the directory at or past the directory offset for a record ${label}`, async () => {
      const h = await openBytes(strayRecordArchive(at));
      assert.equal(h.archive.appendable, true, 'the crafted archive is appendable');
      assert.deepEqual(
        h.archive.records.map((r) => r.name),
        ['a.txt', 'b.txt', 'c.txt'],
      );
      const directoryOffset = h.archive.directoryOffset;
      const mark = h.files.journal.length;
      await dropEntries(h.ctx, h.archive, ['c.txt']);
      const [directoryWrite, ...later] = writesOf(journalOf(h.files, mark));
      assert.equal(directoryWrite?.position, directoryOffset, 'the first write is the directory');
      const reaching = later.filter((w) => w.position + w.data.length > directoryOffset);
      assert.deepEqual(
        reaching.map((w) => w.position),
        [],
        `no write after the directory reaches past ${directoryOffset}`,
      );
    });

    it(`leaves the file ending at its end record, with the other entries readable, after dropping a record ${label}`, async () => {
      const h = await openBytes(strayRecordArchive(at));
      const archive = await dropEntries(h.ctx, h.archive, ['c.txt']);
      const length = h.files.get(ARCHIVE)?.length;
      assert.equal(archive.fileSize, length, 'the returned archive has the size of the file');
      const disk = await reread(h.files);
      assert.equal(length, disk.directoryOffset + disk.directorySize + 22, 'the file ends at the end record');
      assert.equal(disk.directoryOffset, h.archive.directoryOffset);
      assert.deepEqual(await contents(h.files), expected([entry('a.txt', 'alpha'), entry('b.txt', 'bravo')]));
    });

    it(`returns an archive whose directory region reaches the end of the file after dropping a record ${label}`, async () => {
      const h = await openBytes(strayRecordArchive(at));
      const archive = await dropEntries(h.ctx, h.archive, ['c.txt']);
      const region = regionOf(archive);
      assert.ok(region !== undefined, 'the archive the writer returns has a directory region');
      assert.equal(region.offset + region.bytes.length, h.files.get(ARCHIVE)?.length, 'the region ends where the file ends');
    });
  }

  it('still marks the other dropped entries dead when it skips a record past the end of the file', async () => {
    const h = await openBytes(strayRecordArchive(({ fileSize }) => fileSize + 4096));
    const bOffset = entryOf(h.archive, 'b.txt').offset;
    await dropEntries(h.ctx, h.archive, ['b.txt', 'c.txt']);
    const after = h.files.get(ARCHIVE);
    assert.ok(after !== undefined);
    assertBytes(after.subarray(bOffset, bOffset + 4), DEAD_BYTES, 'b.txt is marked dead');
    const disk = await reread(h.files);
    assert.equal(after.length, disk.directoryOffset + disk.directorySize + 22, 'the file ends at the end record');
    assert.deepEqual(namesOf(disk), ['a.txt']);
  });
});

describe('archive writer: dropEntries interop', function () {
  let dir = '';

  before(function () {
    requireTool(this, 'unzip');
    dir = makeTempDir();
  });

  after(() => {
    if (dir !== '') {
      removeTempDir(dir);
    }
  });

  it('gives an archive that passes unzip -t after a drop', async () => {
    const h = await openEntries([A, B, C, D, E]);
    await dropEntries(h.ctx, h.archive, [A.name, C.name]);
    const bytes = h.files.get(ARCHIVE);
    assert.ok(bytes !== undefined);
    const file = path.join(dir, 'drop.zip');
    writeFileSync(file, bytes);
    const run = runTool('unzip', ['-t', file]);
    assert.equal(run.status, 0, `${run.stdout.toString('utf8')}${run.stderr}`);
  });
});
