// appendEntries: appends in place, replaces at the tail and in the middle, name and capacity checks, and the check
// against the file before every write. Runs on MemoryArchiveFiles; one test runs `unzip -t` on the result.
import * as assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { encodeEntry } from '../../../src/core/archive/format';
import { ArchiveError } from '../../../src/core/archive/ports';
import { appendEntries } from '../../../src/core/archive/writer';
import { MemoryArchiveFiles } from './memoryFiles';
import {
  ARCHIVE,
  DEAD_BYTES,
  MTIME,
  assertBytes,
  assertGuardedChanges,
  assertMatchesDisk,
  buildArchive,
  changes,
  concat,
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
  writesOf,
} from './writerHelpers';
import { makeTempDir, removeTempDir, requireTool, runTool } from './zipTools';

const A = entry('src/a_20261207100000.ts', repeated('export const a = 1;\n', 20));
const B = entry('src/b_20261207100100.ts', noise(120, 2));
const C = entry('docs/c_20261207100200.md', '# C\n');
const D = entry('src/d_20261207100300.ts', repeated('const d = 4;\n', 15));
const E = entry('src/e_20261207100400.ts', noise(40, 5));
const VERSION = entry('src/v_20261207103000.ts', repeated('let v = 1;\n', 12));
const SIDECAR = entry('src/v_20261207103000.ts.json', '{"kind":"checkpoint","note":"before refactor"}');

describe('archive writer: appendEntries into an empty archive', () => {
  it('writes the first entries at offset 0 in one write, then syncs', async () => {
    const h = await openBytes(new Uint8Array(0));
    await appendEntries(h.ctx, h.archive, [A, B], 'fail');
    const journal = journalOf(h.files);
    assert.deepEqual(kinds(journal), ['write', 'sync']);
    assert.equal(writesOf(journal)[0]?.position, 0);
  });

  it('makes the first entries readable', async () => {
    const h = await openBytes(new Uint8Array(0));
    await appendEntries(h.ctx, h.archive, [A, B], 'fail');
    assert.deepEqual(await contents(h.files), expected([A, B]));
  });

  it('returns the archive as it is now on disk', async () => {
    const h = await openBytes(new Uint8Array(0));
    const { archive } = await appendEntries(h.ctx, h.archive, [A, B], 'fail');
    await assertMatchesDisk(h.files, archive);
  });

  it('reports every item as written, in item order', async () => {
    const h = await openBytes(new Uint8Array(0));
    const { result } = await appendEntries(h.ctx, h.archive, [B, A], 'fail');
    assert.deepEqual(
      { written: [...result.written], replaced: [...result.replaced], kept: [...result.kept] },
      { written: [B.name, A.name], replaced: [], kept: [] },
    );
  });
});

describe('archive writer: appendEntries onto an existing archive', () => {
  it('keeps the old entries at their offsets', async () => {
    const h = await openEntries([A, B, C]);
    const { archive } = await appendEntries(h.ctx, h.archive, [D], 'fail');
    for (const old of h.archive.entries) {
      assert.equal(entryOf(archive, old.name).offset, old.offset, old.name);
    }
  });

  it('leaves every byte before the old directory as it was', async () => {
    const built = buildArchive([A, B, C]);
    const h = await openBytes(built.bytes);
    await appendEntries(h.ctx, h.archive, [D], 'fail');
    const after = h.files.get(ARCHIVE);
    assert.ok(after !== undefined);
    assertBytes(after.subarray(0, built.directoryOffset), built.bytes.subarray(0, built.directoryOffset));
  });

  it('makes the old and the new entries readable', async () => {
    const h = await openEntries([A, B, C]);
    await appendEntries(h.ctx, h.archive, [D, E], 'fail');
    assert.deepEqual(await contents(h.files), expected([A, B, C, D, E]));
  });

  it('writes entries, directory and end record in one write at the old directory offset, then syncs', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await appendEntries(h.ctx, h.archive, [D], 'fail');
    const journal = journalOf(h.files, mark);
    assert.deepEqual(kinds(journal), ['write', 'sync']);
    assert.equal(writesOf(journal)[0]?.position, h.archive.directoryOffset);
  });

  it('puts the directory right after the new entries and the end record right after the directory', async () => {
    const h = await openEntries([A, B, C]);
    await appendEntries(h.ctx, h.archive, [D], 'fail');
    const disk = await reread(h.files);
    const newEntryLength = encodeEntry(D, h.archive.directoryOffset).bytes.length;
    assert.equal(disk.directoryOffset, h.archive.directoryOffset + newEntryLength);
    assert.equal(disk.fileSize, disk.directoryOffset + disk.directorySize + 22);
    assert.equal(disk.deadBytes, 0);
  });

  it('gives the same bytes as an archive built with the new entries from the start', async () => {
    const h = await openEntries([A, B, C]);
    await appendEntries(h.ctx, h.archive, [D, E], 'fail');
    assertBytes(h.files.get(ARCHIVE), buildArchive([A, B, C, D, E]).bytes);
  });

  it('writes a version and its sidecar in one write and one sync', async () => {
    const h = await openEntries([A, B]);
    const mark = h.files.journal.length;
    await appendEntries(h.ctx, h.archive, [VERSION, SIDECAR], 'replace');
    assert.deepEqual(kinds(journalOf(h.files, mark)), ['write', 'sync']);
    assert.deepEqual(await contents(h.files), expected([A, B, VERSION, SIDECAR]));
  });

  it('returns the archive as it is now on disk', async () => {
    const h = await openEntries([A, B, C]);
    const { archive } = await appendEntries(h.ctx, h.archive, [D, E], 'fail');
    await assertMatchesDisk(h.files, archive);
  });

  it('takes the next append with the archive it returned, without a read in between', async () => {
    const h = await openEntries([A]);
    const first = await appendEntries(h.ctx, h.archive, [B], 'fail');
    const second = await appendEntries(h.ctx, first.archive, [C], 'fail');
    await assertMatchesDisk(h.files, second.archive);
    assert.deepEqual(await contents(h.files), expected([A, B, C]));
  });

  it('does not touch other files', async () => {
    const h = await openEntries([A]);
    const before = h.files.paths();
    await appendEntries(h.ctx, h.archive, [B], 'fail');
    assert.deepEqual(h.files.paths(), before);
    assert.deepEqual(
      changes(h.files).filter((e) => e.path !== ARCHIVE),
      [],
    );
  });
});

describe('archive writer: appendEntries encoding', () => {
  it('deflates data that deflate shrinks', async () => {
    const h = await openBytes(new Uint8Array(0));
    const { archive } = await appendEntries(h.ctx, h.archive, [A], 'fail');
    const written = entryOf(archive, A.name);
    assert.equal(written.method, 8);
    assert.ok(written.compressedSize < written.size, `${written.compressedSize} < ${written.size}`);
  });

  it('stores data that deflate does not shrink', async () => {
    const h = await openBytes(new Uint8Array(0));
    const { archive } = await appendEntries(h.ctx, h.archive, [B], 'fail');
    const written = entryOf(archive, B.name);
    assert.equal(written.method, 0);
    assert.equal(written.compressedSize, B.data.length);
  });

  it('stores an empty file and reads it back empty', async () => {
    const empty = entry('src/empty_20261207100000.ts', new Uint8Array(0));
    const h = await openBytes(new Uint8Array(0));
    const { archive } = await appendEntries(h.ctx, h.archive, [empty], 'fail');
    assert.equal(entryOf(archive, empty.name).method, 0);
    assert.deepEqual(await contents(h.files), expected([empty]));
  });

  it("keeps the entry's modification time", async () => {
    const timed = entry('src/t_20261207103007.ts', 'x', MTIME + 7000);
    const h = await openBytes(new Uint8Array(0));
    const { archive } = await appendEntries(h.ctx, h.archive, [timed], 'fail');
    assert.equal(entryOf(archive, timed.name).mtimeMs, MTIME + 7000);
    assert.equal(entryOf(await reread(h.files), timed.name).mtimeMs, MTIME + 7000);
  });

  it('keeps a non-ASCII name and its bytes', async () => {
    const unicode = entry('src/ünïcödé/文件 名_20261207100000.ts', 'const s = "héllo";\n');
    const h = await openBytes(new Uint8Array(0));
    await appendEntries(h.ctx, h.archive, [unicode], 'fail');
    assert.deepEqual(await contents(h.files), expected([unicode]));
  });
});

describe('archive writer: appendEntries with a name that exists', () => {
  it('throws nameTaken for fail and writes nothing', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry(C.name, 'other')], 'fail'), 'nameTaken');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('throws nameTaken for fail even when the bytes are the same', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [C], 'fail'), 'nameTaken');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('writes none of the items when one of them fails the name check', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [D, entry(C.name, 'other')], 'fail'), 'nameTaken');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('keeps an entry with the same bytes for keepIfSame and neither writes nor syncs', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    const { result } = await appendEntries(h.ctx, h.archive, [entry(C.name, C.data)], 'keepIfSame');
    assert.deepEqual(
      { written: [...result.written], replaced: [...result.replaced], kept: [...result.kept] },
      { written: [], replaced: [], kept: [C.name] },
    );
    assert.deepEqual(h.files.journal.slice(mark), []);
  });

  it('returns the archive unchanged when keepIfSame kept every item', async () => {
    const h = await openEntries([A, B, C]);
    const { archive } = await appendEntries(h.ctx, h.archive, [B, C], 'keepIfSame');
    await assertMatchesDisk(h.files, archive);
    assert.deepEqual(namesOf(archive), [A.name, B.name, C.name]);
  });

  it('keeps the same-bytes item and writes the others for keepIfSame', async () => {
    const h = await openEntries([A, B, C]);
    const { archive, result } = await appendEntries(h.ctx, h.archive, [C, D], 'keepIfSame');
    assert.deepEqual([...result.kept], [C.name]);
    assert.deepEqual([...result.written], [D.name]);
    assert.equal(entryOf(archive, C.name).offset, entryOf(h.archive, C.name).offset);
    assert.deepEqual(await contents(h.files), expected([A, B, C, D]));
  });

  it('throws nameTaken for keepIfSame with other bytes of the same size and writes nothing', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry(C.name, '# D\n')], 'keepIfSame'), 'nameTaken');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('throws nameTaken for keepIfSame with other bytes of another size and writes nothing', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry(C.name, '# C, longer\n')], 'keepIfSame'), 'nameTaken');
    assert.deepEqual(changes(h.files, mark), []);
  });
});

describe('archive writer: appendEntries replacing the tail', () => {
  const shorter = entry(C.name, '#\n');
  const longer = entry(C.name, repeated('# C again, longer\n', 30));

  for (const [label, item] of [
    ['a shorter', shorter],
    ['a longer', longer],
  ] as const) {
    it(`truncates to the old entry's offset, then writes ${label} entry there in one write and syncs`, async () => {
      const h = await openEntries([A, B, C]);
      const offset = entryOf(h.archive, C.name).offset;
      const mark = h.files.journal.length;
      await appendEntries(h.ctx, h.archive, [item], 'replace');
      const journal = journalOf(h.files, mark);
      assert.deepEqual(kinds(journal), ['truncate', 'write', 'sync']);
      const truncate = journal[0];
      assert.ok(truncate !== undefined && truncate.kind === 'truncate');
      assert.equal(truncate.length, offset);
      assert.equal(writesOf(journal)[0]?.position, offset);
    });

    it(`leaves no dead bytes after replacing with ${label} entry`, async () => {
      const h = await openEntries([A, B, C]);
      const { archive } = await appendEntries(h.ctx, h.archive, [item], 'replace');
      assert.equal(archive.deadBytes, 0);
      const disk = await reread(h.files);
      assert.equal(disk.deadBytes, 0);
      assert.equal(h.files.get(ARCHIVE)?.length, disk.directoryOffset + disk.directorySize + 22);
      assertBytes(h.files.get(ARCHIVE), buildArchive([A, B, item]).bytes);
    });
  }

  it('makes the new bytes readable under the old name', async () => {
    const h = await openEntries([A, B, C]);
    await appendEntries(h.ctx, h.archive, [shorter], 'replace');
    assert.deepEqual(await contents(h.files), expected([A, B, shorter]));
  });

  it('reports the name as replaced and written', async () => {
    const h = await openEntries([A, B, C]);
    const { result } = await appendEntries(h.ctx, h.archive, [shorter], 'replace');
    assert.deepEqual([...result.replaced], [C.name]);
    assert.deepEqual([...result.written], [C.name]);
    assert.deepEqual([...result.kept], []);
  });

  it('replaces the last two entries, a version and its sidecar, the same way', async () => {
    const h = await openEntries([A, B, VERSION, SIDECAR]);
    const version2 = entry(VERSION.name, repeated('let v = 2;\n', 12));
    const sidecar2 = entry(SIDECAR.name, '{"kind":"checkpoint","note":"after"}');
    const offset = entryOf(h.archive, VERSION.name).offset;
    const mark = h.files.journal.length;
    const { archive } = await appendEntries(h.ctx, h.archive, [version2, sidecar2], 'replace');
    const journal = journalOf(h.files, mark);
    assert.deepEqual(kinds(journal), ['truncate', 'write', 'sync']);
    const truncate = journal[0];
    assert.ok(truncate !== undefined && truncate.kind === 'truncate');
    assert.equal(truncate.length, offset);
    assert.equal(writesOf(journal)[0]?.position, offset);
    assert.equal(archive.deadBytes, 0);
    assert.deepEqual(await contents(h.files), expected([A, B, version2, sidecar2]));
  });

  it('replaces a tail entry and appends a new one in the same write', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await appendEntries(h.ctx, h.archive, [shorter, D], 'replace');
    assert.deepEqual(kinds(journalOf(h.files, mark)), ['truncate', 'write', 'sync']);
    assert.deepEqual(await contents(h.files), expected([A, B, shorter, D]));
  });

  it('returns the archive as it is now on disk', async () => {
    const h = await openEntries([A, B, C]);
    const { archive } = await appendEntries(h.ctx, h.archive, [shorter], 'replace');
    await assertMatchesDisk(h.files, archive);
  });
});

describe('archive writer: appendEntries replacing an entry that is not at the tail', () => {
  const B2 = entry(B.name, noise(90, 9));

  it('appends the new entry and leaves the old record out of the directory', async () => {
    const h = await openEntries([A, B, C]);
    const { archive } = await appendEntries(h.ctx, h.archive, [B2], 'replace');
    assert.deepEqual([...namesOf(archive)].sort(), [A.name, B.name, C.name].sort());
    assert.ok(entryOf(archive, B.name).offset >= h.archive.directoryOffset, 'the new entry comes after the old ones');
    assert.deepEqual(await contents(h.files), expected([A, C, B2]));
  });

  it('marks the old local header dead and leaves the rest of the old entry as it was', async () => {
    const built = buildArchive([A, B, C]);
    const h = await openBytes(built.bytes);
    const old = entryOf(h.archive, B.name);
    await appendEntries(h.ctx, h.archive, [B2], 'replace');
    const after = h.files.get(ARCHIVE);
    assert.ok(after !== undefined);
    assertBytes(after.subarray(old.offset, old.offset + 4), DEAD_BYTES);
    const end = old.offset + spanOf(new TextEncoder().encode(B.name).length, old.compressedSize);
    assertBytes(after.subarray(old.offset + 4, end), built.bytes.subarray(old.offset + 4, end));
  });

  it('syncs after the append and again after the dead marker', async () => {
    const h = await openEntries([A, B, C]);
    const mark = h.files.journal.length;
    await appendEntries(h.ctx, h.archive, [B2], 'replace');
    const journal = journalOf(h.files, mark);
    assert.deepEqual(kinds(journal), ['write', 'sync', 'write', 'sync']);
    const [append, marker] = writesOf(journal);
    assert.equal(append?.position, h.archive.directoryOffset);
    assert.equal(marker?.position, entryOf(h.archive, B.name).offset);
    assertBytes(marker?.data, DEAD_BYTES);
  });

  it('counts the old entry as dead bytes', async () => {
    const h = await openEntries([A, B, C]);
    const old = entryOf(h.archive, B.name);
    const { archive } = await appendEntries(h.ctx, h.archive, [B2], 'replace');
    const span = spanOf(new TextEncoder().encode(B.name).length, old.compressedSize);
    assert.equal(archive.deadBytes, span);
    assert.equal((await reread(h.files)).deadBytes, span);
  });

  it('reports the name as replaced and written', async () => {
    const h = await openEntries([A, B, C]);
    const { result } = await appendEntries(h.ctx, h.archive, [B2], 'replace');
    assert.deepEqual([...result.replaced], [B.name]);
    assert.deepEqual([...result.written], [B.name]);
  });

  it('replaces a middle entry and a tail entry in one call without losing either', async () => {
    const h = await openEntries([A, B, C]);
    const C2 = entry(C.name, '# C2\n');
    await appendEntries(h.ctx, h.archive, [B2, C2], 'replace');
    assert.deepEqual(await contents(h.files), expected([A, B2, C2]));
  });

  it('returns the archive as it is now on disk', async () => {
    const h = await openEntries([A, B, C]);
    const { archive } = await appendEntries(h.ctx, h.archive, [B2], 'replace');
    await assertMatchesDisk(h.files, archive);
  });
});

describe('archive writer: appendEntries name checks', () => {
  for (const [existing, added] of [
    ['src/a.ts', 'src/a.ts/x'],
    ['src/a.ts/x', 'src/a.ts'],
    ['src/a.ts/x/y.ts', 'src/a.ts'],
    ['src', 'src/b.ts'],
  ] as const) {
    it(`throws nameTaken for ${added} against the existing ${existing}, even with replace`, async () => {
      const h = await openEntries([entry(existing, 'old')]);
      const mark = h.files.journal.length;
      await rejectsWith(appendEntries(h.ctx, h.archive, [entry(added, 'new')], 'replace'), 'nameTaken');
      assert.deepEqual(changes(h.files, mark), []);
    });
  }

  for (const pair of [
    ['src/a.ts', 'src/a.ts/x'],
    ['src/a.ts/x', 'src/a.ts'],
  ] as const) {
    it(`throws nameTaken for ${pair[0]} and ${pair[1]} in the same call`, async () => {
      const h = await openEntries([A]);
      const mark = h.files.journal.length;
      await rejectsWith(
        appendEntries(h.ctx, h.archive, [entry(pair[0], 'one'), entry(pair[1], 'two')], 'replace'),
        'nameTaken',
      );
      assert.deepEqual(changes(h.files, mark), []);
    });
  }

  it('throws nameTaken for the same name twice in one call, even with replace', async () => {
    const h = await openEntries([A]);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry('src/x.ts', 'one'), entry('src/x.ts', 'two')], 'replace'), 'nameTaken');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('accepts names that share a prefix without a folder boundary', async () => {
    const h = await openEntries([entry('src/a.ts', 'a')]);
    const items = [entry('src/a.tsx', 'b'), entry('src/a.ts.json', 'c'), entry('src/a', 'd')];
    await appendEntries(h.ctx, h.archive, items, 'fail');
    assert.deepEqual(await contents(h.files), expected([entry('src/a.ts', 'a'), ...items]));
  });

  for (const [label, name] of [
    ['an empty name', ''],
    ['a leading slash', '/etc/passwd'],
    ['a backslash', 'src\\a.ts'],
    ['a drive letter', 'C:/a.ts'],
    ['a colon', 'src/a.ts:stream'],
    ['a dot segment', 'src/./a.ts'],
    ['a dot-dot segment', 'src/../a.ts'],
    ['an empty segment', 'src//a.ts'],
    ['a trailing slash', 'src/'],
    ['a NUL', 'src/a\u0000.ts'],
    ['a control character', 'src/a\u0007.ts'],
    ['a DEL', 'src/a\u007f.ts'],
    ['65 folder levels', `${'d/'.repeat(65)}a.ts`],
  ] as const) {
    it(`throws badName for ${label} and writes nothing`, async () => {
      const h = await openEntries([A]);
      const mark = h.files.journal.length;
      await rejectsWith(appendEntries(h.ctx, h.archive, [entry(name, 'x')], 'fail'), 'badName');
      assert.deepEqual(changes(h.files, mark), []);
    });
  }

  it('accepts 64 folder levels', async () => {
    const deep = entry(`${'d/'.repeat(64)}a.ts`, 'x');
    const h = await openEntries([A]);
    await appendEntries(h.ctx, h.archive, [deep], 'fail');
    assert.deepEqual(await contents(h.files), expected([A, deep]));
  });
});

describe('archive writer: appendEntries capacity', () => {
  it('throws full when the records and the new items pass maxEntries, and writes nothing', async () => {
    const h = await openEntries([A, B], { tunables: { maxEntries: 3 } });
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [C, D], 'fail'), 'full');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('takes items up to maxEntries exactly', async () => {
    const h = await openEntries([A, B], { tunables: { maxEntries: 3 } });
    await appendEntries(h.ctx, h.archive, [C], 'fail');
    assert.deepEqual(await contents(h.files), expected([A, B, C]));
  });

  for (const [label, replaced] of [
    ['at the tail', C],
    ['in the middle', B],
  ] as const) {
    it(`takes a same-second replace ${label} on an archive at maxEntries, counting the records after the write`, async () => {
      const h = await openEntries([A, B, C], { tunables: { maxEntries: 3 } });
      const item = entry(replaced.name, 'same second, new bytes');
      await appendEntries(h.ctx, h.archive, [item], 'replace');
      assert.deepEqual(await contents(h.files), expected([A, B, C].map((e) => (e.name === item.name ? item : e))));
    });
  }

  it('throws full for a replace that also adds a new entry past maxEntries, and writes nothing', async () => {
    const h = await openEntries([A, B, C], { tunables: { maxEntries: 3 } });
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry(C.name, 'new c'), D], 'replace'), 'full');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('throws full when the new file would pass maxBytes, and writes nothing', async () => {
    const newSize = buildArchive([A, B, C]).bytes.length;
    const h = await openEntries([A, B], { tunables: { maxBytes: newSize - 1 } });
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [C], 'fail'), 'full');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('takes an append that makes the file exactly maxBytes', async () => {
    const newSize = buildArchive([A, B, C]).bytes.length;
    const h = await openEntries([A, B], { tunables: { maxBytes: newSize } });
    await appendEntries(h.ctx, h.archive, [C], 'fail');
    assert.equal(h.files.get(ARCHIVE)?.length, newSize);
  });

  it('throws tooLarge for one item over maxEntryBytes, and writes nothing', async () => {
    const h = await openEntries([A], { tunables: { maxEntryBytes: 100 } });
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry('src/big.ts', noise(101, 3))], 'fail'), 'tooLarge');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('throws tooLarge for data that deflates small but is over maxEntryBytes', async () => {
    const h = await openEntries([A], { tunables: { maxEntryBytes: 100 } });
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [entry('src/big.ts', repeated('x', 101))], 'fail'), 'tooLarge');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('takes an item of exactly maxEntryBytes', async () => {
    const item = entry('src/edge.ts', noise(100, 4));
    const h = await openEntries([A], { tunables: { maxEntryBytes: 100 } });
    await appendEntries(h.ctx, h.archive, [item], 'fail');
    assert.deepEqual(await contents(h.files), expected([A, item]));
  });
});

describe('archive writer: appendEntries checks the file before writing', () => {
  it('throws conflict when another handle appended since the read, and writes nothing', async () => {
    const first = await openEntries([A, B]);
    const second = await openOn(first.files);
    await appendEntries(second.ctx, second.archive, [C], 'fail');
    const mark = first.files.journal.length;
    await rejectsWith(appendEntries(first.ctx, first.archive, [D], 'fail'), 'conflict');
    assert.deepEqual(changes(first.files, mark), []);
    assert.deepEqual(await contents(first.files), expected([A, B, C]));
  });

  it('throws conflict when the end record names another directory offset at the same size, and writes nothing', async () => {
    const h = await openEntries([A, B]);
    const other = await h.files.openWrite(ARCHIVE);
    const size = h.archive.fileSize;
    await other.write(size - 6, u32Bytes(h.archive.directoryOffset + 1));
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [C], 'fail'), 'conflict');
    assert.deepEqual(changes(h.files, mark), []);
    assert.equal(h.files.get(ARCHIVE)?.length, size);
  });

  it('throws conflict when the file shrank since the read, and writes nothing', async () => {
    const h = await openEntries([A, B]);
    const other = await h.files.openWrite(ARCHIVE);
    await other.truncate(h.archive.fileSize - 1);
    const mark = h.files.journal.length;
    await rejectsWith(appendEntries(h.ctx, h.archive, [C], 'fail'), 'conflict');
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('checks the file after beforeWrite returns', async () => {
    const files = new MemoryArchiveFiles();
    const built = buildArchive([A, B]);
    files.put(ARCHIVE, built.bytes);
    const other = await files.openWrite(ARCHIVE);
    let grown = false;
    const h = await openOn(files, {
      // Another writer gets in while the lock is checked.
      beforeWrite: async () => {
        if (!grown) {
          grown = true;
          await other.write(built.bytes.length, Uint8Array.of(0));
        }
      },
    });
    await rejectsWith(appendEntries(h.ctx, h.archive, [C], 'fail'), 'conflict');
    assertBytes(files.get(ARCHIVE), concat([built.bytes, Uint8Array.of(0)]), 'only the other writer wrote');
  });

  it('calls beforeWrite before every write of a replace in the middle', async () => {
    const h = await openEntries([A, B, C]);
    await appendEntries(h.ctx, h.archive, [entry(B.name, 'new b')], 'replace');
    assert.equal(assertGuardedChanges(h.files, h.beforeWrites), 2, 'the append and the marker');
  });

  it('calls beforeWrite before the truncate and write of a tail replace', async () => {
    const h = await openEntries([A, B, C]);
    await appendEntries(h.ctx, h.archive, [entry(C.name, 'new c')], 'replace');
    assert.equal(assertGuardedChanges(h.files, h.beforeWrites), 2, 'the truncate and the write');
  });

  it('stops when beforeWrite throws, and writes nothing', async () => {
    const lost = new ArchiveError('conflict', ARCHIVE, 'The lock is gone.');
    const h = await openEntries([A, B], {
      beforeWrite: async () => {
        throw lost;
      },
    });
    const mark = h.files.journal.length;
    await assert.rejects(appendEntries(h.ctx, h.archive, [C], 'fail'), (error: unknown) => error === lost);
    assert.deepEqual(changes(h.files, mark), []);
  });

  it('refuses an archive that is not appendable and writes nothing', async () => {
    const h = await openEntries([A, B]);
    const mark = h.files.journal.length;
    await assert.rejects(appendEntries(h.ctx, { ...h.archive, appendable: false }, [C], 'fail'));
    assert.deepEqual(changes(h.files, mark), []);
  });
});

describe('archive writer: appendEntries interop', function () {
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

  it('gives an archive that passes unzip -t after appends and both kinds of replace', async () => {
    const h = await openBytes(new Uint8Array(0));
    let { archive } = await appendEntries(h.ctx, h.archive, [A, B], 'fail');
    ({ archive } = await appendEntries(h.ctx, archive, [C, VERSION, SIDECAR], 'fail'));
    ({ archive } = await appendEntries(h.ctx, archive, [entry(B.name, noise(77, 8))], 'replace'));
    ({ archive } = await appendEntries(h.ctx, archive, [entry(SIDECAR.name, '{"kind":"save"}')], 'replace'));
    const bytes = h.files.get(ARCHIVE);
    assert.ok(bytes !== undefined);
    const file = path.join(dir, 'append.zip');
    writeFileSync(file, bytes);
    const run = runTool('unzip', ['-t', file]);
    assert.equal(run.status, 0, `${run.stdout.toString('utf8')}${run.stderr}`);
    assert.ok(archive.deadBytes > 0);
  });
});
