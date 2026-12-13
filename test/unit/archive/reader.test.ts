// The reader on the in-memory port: round trips of what we write, the empty archive, entry fields and times, records
// against usable entries, the appendable flag and each reason it is false, live and dead bytes, the checks readEntryData
// and localSpan make against the local header, broken directories, zip64, data descriptors, the read caps, and the
// directory region (the file from the directory offset to its end) the hold cache compares.
import * as assert from 'node:assert/strict';
import { encodeDirectory, encodeEntry } from '../../../src/core/archive/format';
import type { CentralRecord } from '../../../src/core/archive/format';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveHandle } from '../../../src/core/archive/ports';
import { exceedsReadLimits, localSpan, readArchive, readEntryData } from '../../../src/core/archive/reader';
import type { ArchiveEntry, ParsedArchive, ReadCaps } from '../../../src/core/archive/reader';
import { MemoryArchiveFiles } from './memoryFiles';
import { ourArchive } from './ourArchive';
import {
  ARCHIVE_PATH,
  assertBytes,
  assertStandalone,
  buildArchive,
  concat,
  DEFAULT_CAPS,
  deflate,
  extendedTimestamp,
  FLAG_ENCRYPTED,
  FLAG_UTF8,
  localMs,
  noiseBytes,
  openBytes,
  pooledReads,
  referenceCrc32,
  rejectsWithKind,
  SIG,
  textBytes,
  u16,
  u32,
  u64,
  u8,
  unixOwnerExtra,
  utf8,
  zip64Extra,
  zip64LocatorBytes,
} from './zipBytes';
import type { RawEntry } from './zipBytes';

const MTIME = localMs(2026, 12, 7, 10, 30, 14);

/** Opens the bytes and parses them. */
async function parse(bytes: Uint8Array, caps: ReadCaps = DEFAULT_CAPS): Promise<{ handle: ArchiveHandle; archive: ParsedArchive }> {
  const handle = await openBytes(bytes);
  return { handle, archive: await readArchive(handle, caps) };
}

/** The entry with this name, or a failed assertion. */
function entryNamed(archive: ParsedArchive, name: string): ArchiveEntry {
  const entry = archive.entries.find((e) => e.name === name);
  assert.ok(entry !== undefined, `no entry ${name} in ${archive.entries.map((e) => e.name).join(', ')}`);
  return entry;
}

/** Parses the bytes and reads one entry's data. */
async function readNamed(bytes: Uint8Array, name: string, caps: ReadCaps = DEFAULT_CAPS): Promise<Uint8Array> {
  const { handle, archive } = await parse(bytes, caps);
  return readEntryData(handle, archive, entryNamed(archive, name), caps);
}

/** A copy of `bytes` with `part` written at `at`. */
function patch(bytes: Uint8Array, at: number, part: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy.set(part, at);
  return copy;
}

/** The archive's plain fields, for one deepEqual. */
function summary(archive: ParsedArchive): Record<string, unknown> {
  return {
    records: archive.records.length,
    entries: archive.entries.map((e) => e.name),
    skipped: archive.skipped.map((s) => ({ ...s })),
    fileSize: archive.fileSize,
    dataStart: archive.dataStart,
    directoryOffset: archive.directoryOffset,
    directorySize: archive.directorySize,
    appendable: archive.appendable,
    liveBytes: archive.liveBytes,
    deadBytes: archive.deadBytes,
  };
}

/** A record with its raw name as plain numbers, so records from different sources compare with deepEqual. */
function recordView(record: CentralRecord): Record<string, unknown> {
  return { ...record, rawName: [...record.rawName] };
}

/** The fields of an ArchiveEntry, whatever else the object carries. */
function entryView(entry: ArchiveEntry): Record<string, unknown> {
  const { name, method, crc32, compressedSize, size, offset, mtimeMs } = entry;
  return { name, method, crc32, compressedSize, size, offset, mtimeMs };
}

describe('archive reader: round trips', () => {
  it('reads back a stored entry', async () => {
    const data = noiseBytes(100, 1);
    const bytes = ourArchive([{ name: 'a.bin', data, mtimeMs: MTIME }]).bytes;
    const { archive } = await parse(bytes);
    assert.equal(entryNamed(archive, 'a.bin').method, 0);
    assertBytes(await readNamed(bytes, 'a.bin'), data);
  });

  it('reads back a deflated entry', async () => {
    const data = textBytes(4000);
    const bytes = ourArchive([{ name: 'a.txt', data, mtimeMs: MTIME }]).bytes;
    const { archive } = await parse(bytes);
    assert.equal(entryNamed(archive, 'a.txt').method, 8);
    assertBytes(await readNamed(bytes, 'a.txt'), data);
  });

  it('reads back an entry with empty data', async () => {
    const bytes = ourArchive([{ name: 'empty.txt', data: new Uint8Array(0), mtimeMs: MTIME }]).bytes;
    assertBytes(await readNamed(bytes, 'empty.txt'), new Uint8Array(0));
  });

  it('reads back a 1 MB entry that deflates', async () => {
    const data = textBytes(1024 * 1024, 9);
    assertBytes(await readNamed(ourArchive([{ name: 'big.txt', data, mtimeMs: MTIME }]).bytes, 'big.txt'), data);
  });

  it('reads back a 1 MB entry that is stored', async () => {
    const data = noiseBytes(1024 * 1024, 9);
    assertBytes(await readNamed(ourArchive([{ name: 'big.bin', data, mtimeMs: MTIME }]).bytes, 'big.bin'), data);
  });

  it('reads back UTF-8 names and their data, NFD names kept as written', async () => {
    const names = ['папка/файл.txt', '日本/テスト.md', 'emoji/😀.txt', 'café/résumé.txt'];
    const nfd = names[3] ?? '';
    assert.notEqual(nfd, nfd.normalize('NFC'), 'the last test name must be in NFD');
    const bytes = ourArchive(names.map((name, i) => ({ name, data: utf8(`content ${i}`), mtimeMs: MTIME }))).bytes;
    const { handle, archive } = await parse(bytes);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      names,
    );
    for (const [i, name] of names.entries()) {
      assertBytes(await readEntryData(handle, archive, entryNamed(archive, name), DEFAULT_CAPS), utf8(`content ${i}`), name);
    }
  });

  it('lists 200 entries in directory order and reads each', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      name: `f/${String(i).padStart(4, '0')}.txt`,
      data: i % 2 === 0 ? textBytes(100 + i, i) : noiseBytes(i, i),
      mtimeMs: MTIME,
    }));
    const { handle, archive } = await parse(ourArchive(items).bytes);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      items.map((i) => i.name),
    );
    for (const item of items) {
      assertBytes(await readEntryData(handle, archive, entryNamed(archive, item.name), DEFAULT_CAPS), item.data, item.name);
    }
  });

  it('reads back the records encodeEntry returned', async () => {
    const our = ourArchive([
      { name: 'a.txt', data: textBytes(500), mtimeMs: MTIME },
      { name: 'b/c.bin', data: noiseBytes(50, 2), mtimeMs: MTIME + 4000 },
    ]);
    const { archive } = await parse(our.bytes);
    assert.deepEqual(archive.records.map(recordView), our.records.map(recordView));
  });
});

describe('archive reader: empty archives', () => {
  it('reads a file of size 0 as an empty archive', async () => {
    const { archive } = await parse(new Uint8Array(0));
    assert.deepEqual(summary(archive), {
      records: 0,
      entries: [],
      skipped: [],
      fileSize: 0,
      dataStart: 0,
      directoryOffset: 0,
      directorySize: 0,
      appendable: true,
      liveBytes: 0,
      deadBytes: 0,
    });
  });

  it('reads an end record alone as an archive with no entries', async () => {
    const { archive } = await parse(encodeDirectory([], 0));
    assert.deepEqual(summary(archive), {
      records: 0,
      entries: [],
      skipped: [],
      fileSize: 22,
      dataStart: 0,
      directoryOffset: 0,
      directorySize: 0,
      appendable: true,
      liveBytes: 0,
      deadBytes: 0,
    });
  });
});

describe('archive reader: entries', () => {
  it('gives each entry its name, method, CRC, sizes, local header offset and time', async () => {
    const text = textBytes(2000);
    const noise = noiseBytes(10, 3);
    const bytes = ourArchive([
      { name: 'a.txt', data: text, mtimeMs: MTIME },
      { name: 'b.bin', data: noise, mtimeMs: MTIME + 2000 },
    ]).bytes;
    const { archive } = await parse(bytes);
    const deflated = deflate(text).length;
    assert.deepEqual(archive.entries.map(entryView), [
      { name: 'a.txt', method: 8, crc32: referenceCrc32(text), compressedSize: deflated, size: 2000, offset: 0, mtimeMs: MTIME },
      {
        name: 'b.bin',
        method: 0,
        crc32: referenceCrc32(noise),
        compressedSize: 10,
        size: 10,
        offset: 30 + 5 + 9 + deflated,
        mtimeMs: MTIME + 2000,
      },
    ]);
  });

  it('takes mtimeMs from the extended timestamp over the DOS time', async () => {
    const seconds = Date.UTC(2020, 0, 1, 0, 0, 1) / 1000;
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a'), extra: extendedTimestamp(seconds) }]).bytes);
    assert.equal(entryNamed(archive, 'a.txt').mtimeMs, seconds * 1000);
  });

  it('takes mtimeMs from the DOS time, in local time, when there is no extended timestamp', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a') }]).bytes);
    assert.equal(entryNamed(archive, 'a.txt').mtimeMs, localMs(2026, 12, 7, 10, 30, 14));
  });

  it('finds the extended timestamp after a foreign extra field', async () => {
    const seconds = Date.UTC(2021, 5, 6, 7, 8, 9) / 1000;
    const extra = concat(unixOwnerExtra(), extendedTimestamp(seconds));
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a'), extra }]).bytes);
    assert.equal(entryNamed(archive, 'a.txt').mtimeMs, seconds * 1000);
  });

  it('reads the modification time of a central timestamp whose flags also announce access time', async () => {
    const seconds = Date.UTC(2022, 1, 3, 4, 5, 7) / 1000;
    const centralExtra = concat(u16(0x5455), u16(5), u8(3), u32(seconds));
    const localExtra = concat(u16(0x5455), u16(9), u8(3), u32(seconds), u32(seconds + 60));
    const { archive } = await parse(
      buildArchive([{ name: 'a.txt', data: utf8('a'), local: { extra: localExtra }, central: { extra: centralExtra } }]).bytes,
    );
    assert.equal(entryNamed(archive, 'a.txt').mtimeMs, seconds * 1000);
  });

  it('keeps every record in records and only usable files in entries', async () => {
    const { archive } = await parse(
      buildArchive([
        { name: 'src/', externalAttributes: (0o040755 << 16) >>> 0 },
        { name: 'src/a.ts', data: utf8('a') },
        { name: '../x.ts', data: utf8('x') },
      ]).bytes,
    );
    assert.equal(archive.records.length, 3);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['src/a.ts'],
    );
    assert.deepEqual(
      archive.skipped.map((s) => ({ ...s })),
      [
        { rawName: 'src/', reason: 'folder' },
        { rawName: '../x.ts', reason: 'name' },
      ],
    );
  });

  it('gives a record whose name failed the checks an undefined name and keeps its raw bytes', async () => {
    const { archive } = await parse(buildArchive([{ name: 'ok.txt' }, { name: '../x.ts' }]).bytes);
    assert.equal(archive.records[0]?.name, 'ok.txt');
    assert.equal(archive.records[1]?.name, undefined);
    assertBytes(archive.records[1]?.rawName ?? new Uint8Array(0), utf8('../x.ts'), 'rawName');
  });
});

describe('archive reader: duplicate names', () => {
  for (const [label, later] of [
    ['encrypted', { flags: FLAG_UTF8 | FLAG_ENCRYPTED }],
    ['in method 99', { method: 99 }],
  ] as const) {
    it(`leaves a name out of entries when its last record is ${label}, though an earlier record of it is usable`, async () => {
      const entries: RawEntry[] = [
        { name: 'a.txt', data: utf8('first') },
        { name: 'a.txt', data: noiseBytes(40, 1), ...later },
        { name: 'b.txt', data: utf8('beta') },
      ];
      const { archive } = await parse(buildArchive(entries).bytes);
      assert.deepEqual(
        archive.entries.map((e) => e.name),
        ['b.txt'],
      );
      assert.deepEqual(
        archive.records.map((r) => r.name),
        ['a.txt', 'a.txt', 'b.txt'],
      );
    });
  }

  it('keeps the second of two usable records of one name in entries, and both in records', async () => {
    const built = buildArchive([
      { name: 'a.txt', data: utf8('first') },
      { name: 'b.txt', data: utf8('beta') },
      { name: 'a.txt', data: utf8('second') },
    ]);
    const { handle, archive } = await parse(built.bytes);
    const named = archive.entries.filter((e) => e.name === 'a.txt');
    assert.deepEqual(
      named.map((e) => e.offset),
      [built.offsets[2]],
    );
    assert.deepEqual(
      archive.records.map((r) => [r.name, r.offset]),
      [
        ['a.txt', built.offsets[0]],
        ['b.txt', built.offsets[1]],
        ['a.txt', built.offsets[2]],
      ],
    );
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), utf8('second'));
  });
});

describe('archive reader: results own their bytes', () => {
  /** Parses the bytes through a handle whose reads return views into larger pooled Buffers. */
  async function parsePooled(bytes: Uint8Array): Promise<{ handle: ArchiveHandle; archive: ParsedArchive }> {
    const handle = pooledReads(await openBytes(bytes));
    return { handle, archive: await readArchive(handle, DEFAULT_CAPS) };
  }

  it('gives every record a raw name that is a standalone copy, not a view into the read buffer', async () => {
    const { archive } = await parsePooled(
      buildArchive([{ name: 'a.txt', data: utf8('alpha') }, { name: 'папка/файл.txt', data: utf8('beta') }, { name: '../bad.txt' }]).bytes,
    );
    assert.equal(archive.records.length, 3);
    for (const record of archive.records) {
      assertStandalone(record.rawName, `rawName of ${String(record.name)}`);
    }
  });

  it('returns a stored entry’s data as a standalone copy, not a view into the read buffer', async () => {
    const data = noiseBytes(300, 2);
    const { handle, archive } = await parsePooled(ourArchive([{ name: 'a.bin', data, mtimeMs: MTIME }]).bytes);
    const entry = entryNamed(archive, 'a.bin');
    assert.equal(entry.method, 0);
    const read = await readEntryData(handle, archive, entry, DEFAULT_CAPS);
    assertBytes(read, data);
    assertStandalone(read, 'stored data');
  });

  it('returns a deflated entry’s data as a standalone copy', async () => {
    const data = textBytes(3000, 2);
    const { handle, archive } = await parsePooled(ourArchive([{ name: 'a.txt', data, mtimeMs: MTIME }]).bytes);
    const entry = entryNamed(archive, 'a.txt');
    assert.equal(entry.method, 8);
    const read = await readEntryData(handle, archive, entry, DEFAULT_CAPS);
    assertBytes(read, data);
    assertStandalone(read, 'inflated data');
  });
});

describe('archive reader: appendable', () => {
  it('is true for an archive we wrote', async () => {
    const { archive } = await parse(ourArchive([{ name: 'a.txt', data: textBytes(100), mtimeMs: MTIME }]).bytes);
    assert.equal(archive.appendable, true);
  });

  it('is true for a hand-built archive in our subset without any extra field', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a') }]).bytes);
    assert.equal(archive.appendable, true);
  });

  it('stays true with foreign extra fields', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a'), extra: unixOwnerExtra() }]).bytes);
    assert.equal(archive.appendable, true);
  });

  it('is false when a record has a data descriptor', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a') }, { name: 'b.txt', data: utf8('b'), descriptor: 'signed' }]).bytes);
    assert.equal(archive.appendable, false);
  });

  it('is false with a zip64 end record', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a') }], { zip64End: true }).bytes);
    assert.equal(archive.appendable, false);
  });

  it('is false with a zip64 extra field in a record', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a'), zip64: true }]).bytes);
    assert.equal(archive.appendable, false);
  });

  it('is false with bytes before the first entry', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a') }], { prefix: textBytes(64) }).bytes);
    assert.equal(archive.appendable, false);
  });

  it('is false with an end record comment', async () => {
    const { archive } = await parse(buildArchive([{ name: 'a.txt', data: utf8('a') }], { end: { comment: utf8('made elsewhere') } }).bytes);
    assert.equal(archive.appendable, false);
  });
});

describe('archive reader: sizes and offsets', () => {
  it('gives fileSize, directoryOffset and directorySize of an archive we wrote', async () => {
    const our = ourArchive([
      { name: 'a.txt', data: textBytes(300), mtimeMs: MTIME },
      { name: 'b.bin', data: noiseBytes(30, 1), mtimeMs: MTIME },
    ]);
    const { archive } = await parse(our.bytes);
    assert.deepEqual(
      [archive.fileSize, archive.directoryOffset, archive.directorySize],
      [our.bytes.length, our.directoryOffset, our.bytes.length - 22 - our.directoryOffset],
    );
  });

  it('gives dataStart 0 for an archive we wrote', async () => {
    const { archive } = await parse(ourArchive([{ name: 'a.txt', data: textBytes(300), mtimeMs: MTIME }]).bytes);
    assert.equal(archive.dataStart, 0);
  });

  it('gives dataStart at the first local header after bytes before it, and reads the entries there', async () => {
    const built = buildArchive(
      [
        { name: 'a.txt', data: utf8('first') },
        { name: 'b.txt', data: utf8('second') },
      ],
      { prefix: textBytes(64) },
    );
    const { handle, archive } = await parse(built.bytes);
    assert.equal(archive.dataStart, 64);
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('second'));
  });

  it('counts 30 + name + 9 + compressed size per record as live bytes', async () => {
    const text = textBytes(300);
    const { archive } = await parse(
      ourArchive([
        { name: 'a.txt', data: text, mtimeMs: MTIME },
        { name: 'bb.bin', data: noiseBytes(30, 1), mtimeMs: MTIME },
      ]).bytes,
    );
    assert.equal(archive.liveBytes, 30 + 5 + 9 + deflate(text).length + (30 + 6 + 9 + 30));
  });

  it('has no dead bytes in an archive we wrote', async () => {
    const our = ourArchive([
      { name: 'a.txt', data: textBytes(300), mtimeMs: MTIME },
      { name: 'b.bin', data: noiseBytes(30, 1), mtimeMs: MTIME },
    ]);
    const { archive } = await parse(our.bytes);
    assert.deepEqual([archive.liveBytes, archive.deadBytes], [our.directoryOffset, 0]);
  });

  it('counts an entry left out of the directory as dead bytes', async () => {
    const a = encodeEntry({ name: 'a.txt', data: textBytes(300), mtimeMs: MTIME }, 0);
    const b = encodeEntry({ name: 'b.txt', data: noiseBytes(200, 2), mtimeMs: MTIME }, a.bytes.length);
    const c = encodeEntry({ name: 'c.txt', data: noiseBytes(50, 3), mtimeMs: MTIME }, a.bytes.length + b.bytes.length);
    const end = a.bytes.length + b.bytes.length + c.bytes.length;
    const { archive } = await parse(concat(a.bytes, b.bytes, c.bytes, encodeDirectory([a.record, c.record], end)));
    assert.deepEqual([archive.liveBytes, archive.deadBytes], [a.bytes.length + c.bytes.length, b.bytes.length]);
  });

  it('reads the live entries around a dead-marked one', async () => {
    const a = encodeEntry({ name: 'a.txt', data: utf8('alpha'), mtimeMs: MTIME }, 0);
    const b = encodeEntry({ name: 'b.txt', data: utf8('beta'), mtimeMs: MTIME }, a.bytes.length);
    const c = encodeEntry({ name: 'c.txt', data: utf8('gamma'), mtimeMs: MTIME }, a.bytes.length + b.bytes.length);
    const end = a.bytes.length + b.bytes.length + c.bytes.length;
    const bytes = patch(concat(a.bytes, b.bytes, c.bytes, encodeDirectory([a.record, c.record], end)), a.bytes.length, u32(SIG.dead));
    const { handle, archive } = await parse(bytes);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['a.txt', 'c.txt'],
    );
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'c.txt'), DEFAULT_CAPS), utf8('gamma'));
    assert.equal(archive.deadBytes, b.bytes.length);
  });

  // Retention drops the oldest entries, which sit at offset 0: the archive must still start at 0 and stay appendable.
  for (const [label, marker] of [
    ['a dead marker', u32(SIG.dead)],
    ['a dead marker cut after its third byte', Uint8Array.of(0x50, 0x4b, 0xde, 0x04)],
    ['an intact local header left out of the directory', u32(SIG.local)],
  ] as const) {
    it(`starts the archive at 0 and keeps it appendable when the first entry is dropped and carries ${label}`, async () => {
      const a = encodeEntry({ name: 'a.txt', data: textBytes(300), mtimeMs: MTIME }, 0);
      const b = encodeEntry({ name: 'b.txt', data: utf8('beta'), mtimeMs: MTIME }, a.bytes.length);
      const end = a.bytes.length + b.bytes.length;
      const bytes = patch(concat(a.bytes, b.bytes, encodeDirectory([b.record], end)), 0, marker);
      const { handle, archive } = await parse(bytes);
      assert.deepEqual(
        [archive.dataStart, archive.appendable, archive.deadBytes, archive.entries.map((e) => e.name)],
        [0, true, a.bytes.length, ['b.txt']],
      );
      assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('beta'));
    });
  }

  it('never reports negative dead bytes when local headers are shorter than our estimate', async () => {
    const { archive } = await parse(
      buildArchive([
        { name: 'a.txt', data: utf8('alpha') },
        { name: 'b.txt', data: utf8('beta') },
      ]).bytes,
    );
    assert.deepEqual([archive.liveBytes, archive.deadBytes], [30 + 5 + 9 + 5 + (30 + 5 + 9 + 4), 0]);
  });

  /** Asserts dataStart and the byte counts are finite and dataStart lies within the entries. */
  function assertSaneStart(archive: ParsedArchive): void {
    assert.ok(Number.isFinite(archive.dataStart), `dataStart is ${archive.dataStart}`);
    assert.ok(archive.dataStart >= 0 && archive.dataStart <= archive.directoryOffset, `dataStart ${archive.dataStart} is past directoryOffset ${archive.directoryOffset}`);
    assert.ok(Number.isFinite(archive.deadBytes) && archive.deadBytes >= 0, `deadBytes is ${archive.deadBytes}`);
  }

  it('keeps dataStart finite and at most directoryOffset for a record with a zip64 offset of 2^60 behind a 4-byte prefix', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha'), central: { offset: 0xffffffff, extra: zip64Extra([2n ** 60n]) } }], {
      prefix: utf8('JUNK'),
    });
    const { archive } = await parse(built.bytes);
    assertSaneStart(archive);
    assert.deepEqual(
      archive.skipped.map((s) => ({ ...s })),
      [{ rawName: 'a.txt', reason: 'overlap' }],
    );
  });

  it('keeps dataStart at most directoryOffset for a record offset of 5000 with 26 bytes before the directory', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha'), recordOnly: true, central: { offset: 5000 } }], { prefix: textBytes(26) });
    assert.equal(built.directoryOffset, 26);
    const { archive } = await parse(built.bytes);
    assertSaneStart(archive);
    assert.deepEqual(
      archive.skipped.map((s) => ({ ...s })),
      [{ rawName: 'a.txt', reason: 'overlap' }],
    );
  });
});

describe('archive reader: readEntryData checks the local header', () => {
  const text = textBytes(600);
  const noise = noiseBytes(40, 4);
  /** a.txt deflated at 0, b.bin stored after it. */
  function twoEntries(): { bytes: Uint8Array; bOffset: number } {
    const our = ourArchive([
      { name: 'a.txt', data: text, mtimeMs: MTIME },
      { name: 'b.bin', data: noise, mtimeMs: MTIME },
    ]);
    return { bytes: our.bytes, bOffset: our.records[1]?.offset ?? 0 };
  }

  for (const [label, at, part] of [
    ['its name', 30, utf8('x')],
    ['its method', 8, u16(0)],
    ['its CRC', 14, u32(0x12345678)],
    ['its compressed size', 18, u32(1)],
    ['its size', 22, u32(1)],
    ['its signature (a dead marker)', 0, u32(SIG.dead)],
  ] as const) {
    it(`throws unreadable when the local header disagrees on ${label}`, async () => {
      const bytes = patch(twoEntries().bytes, at, part);
      await rejectsWithKind(readNamed(bytes, 'a.txt'), 'unreadable');
    });
  }

  it('throws unreadable when the data fails its CRC', async () => {
    const { bytes, bOffset } = twoEntries();
    const broken = patch(bytes, bOffset + 30 + 5 + 9 + 7, u8((noise[7] ?? 0) ^ 0xff));
    await rejectsWithKind(readNamed(broken, 'b.bin'), 'unreadable');
  });

  it('throws unreadable when a deflated entry fails to inflate', async () => {
    const broken = patch(twoEntries().bytes, 30 + 5 + 9, Uint8Array.of(0xff, 0xff, 0xff, 0xff));
    await rejectsWithKind(readNamed(broken, 'a.txt'), 'unreadable');
  });

  it('throws unreadable when the local extra length puts the data past the directory', async () => {
    const { bytes, bOffset } = twoEntries();
    await rejectsWithKind(readNamed(patch(bytes, bOffset + 28, u16(0xffff)), 'b.bin'), 'unreadable');
  });

  it('still reads the other entries of an archive with an unreadable entry', async () => {
    const bytes = patch(twoEntries().bytes, 30, utf8('x'));
    const { handle, archive } = await parse(bytes);
    await rejectsWithKind(readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), 'unreadable');
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.bin'), DEFAULT_CAPS), noise);
  });

  it('names the archive in an unreadable error', async () => {
    const error = await rejectsWithKind(readNamed(patch(twoEntries().bytes, 30, utf8('x')), 'a.txt'), 'unreadable');
    assert.equal(error.archivePath, ARCHIVE_PATH);
  });

  it('refuses to inflate past the maxEntryBytes it is given', async () => {
    const { handle, archive } = await parse(twoEntries().bytes);
    const caps = { ...DEFAULT_CAPS, maxEntryBytes: 100 };
    await rejectsWithKind(readEntryData(handle, archive, entryNamed(archive, 'a.txt'), caps), 'unreadable');
  });
});

describe('archive reader: localSpan', () => {
  it('gives our header length 30 + name + 9 and the data offset after it', async () => {
    const our = ourArchive([
      { name: 'a.txt', data: textBytes(300), mtimeMs: MTIME },
      { name: 'bb.bin', data: noiseBytes(20, 1), mtimeMs: MTIME },
    ]);
    const { handle, archive } = await parse(our.bytes);
    const record = archive.records[1];
    assert.ok(record !== undefined);
    assert.deepEqual({ ...(await localSpan(handle, archive, record)) }, { headerLength: 45, dataOffset: record.offset + 45 });
  });

  it('measures the local header with its own extra length, not the record’s', async () => {
    const localExtra = concat(unixOwnerExtra(), extendedTimestamp(1_700_000_000));
    const built = buildArchive([
      { name: 'a.txt', data: utf8('a') },
      { name: 'b.txt', data: utf8('b'), local: { extra: localExtra } },
    ]);
    const { handle, archive } = await parse(built.bytes);
    const record = archive.records[1];
    assert.ok(record !== undefined);
    const headerLength = 30 + 5 + localExtra.length;
    assert.deepEqual({ ...(await localSpan(handle, archive, record)) }, { headerLength, dataOffset: (built.offsets[1] ?? 0) + headerLength });
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('b'));
  });

  it('throws unreadable at a dead-marked local header', async () => {
    const bytes = patch(ourArchive([{ name: 'a.txt', data: utf8('a'), mtimeMs: MTIME }]).bytes, 0, u32(SIG.dead));
    const { handle, archive } = await parse(bytes);
    const record = archive.records[0];
    assert.ok(record !== undefined);
    await rejectsWithKind(localSpan(handle, archive, record), 'unreadable');
  });

  it('throws unreadable when the local header names another file', async () => {
    const bytes = patch(ourArchive([{ name: 'a.txt', data: utf8('a'), mtimeMs: MTIME }]).bytes, 30, utf8('z'));
    const { handle, archive } = await parse(bytes);
    const record = archive.records[0];
    assert.ok(record !== undefined);
    await rejectsWithKind(localSpan(handle, archive, record), 'unreadable');
  });
});

describe('archive reader: broken archives', () => {
  const our = (): { bytes: Uint8Array; directoryOffset: number } =>
    ourArchive([
      { name: 'a.txt', data: textBytes(300), mtimeMs: MTIME },
      { name: 'b.bin', data: noiseBytes(30, 1), mtimeMs: MTIME },
    ]);

  it('throws broken for bytes without an end record', async () => {
    await rejectsWithKind(parse(textBytes(500)), 'broken');
  });

  it('throws broken for a file of zeros', async () => {
    await rejectsWithKind(parse(new Uint8Array(100)), 'broken');
  });

  it('throws broken when the last byte of the end record is cut off', async () => {
    const { bytes } = our();
    await rejectsWithKind(parse(bytes.subarray(0, bytes.length - 1)), 'broken');
  });

  it('throws broken when the file ends inside the directory', async () => {
    const { bytes, directoryOffset } = our();
    await rejectsWithKind(parse(bytes.subarray(0, directoryOffset + 10)), 'broken');
  });

  it('throws broken when the directory does not end where the end record starts', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('a') }], { gap: Uint8Array.of(0, 0, 0, 0) });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken when the first record lacks the central signature', async () => {
    const { bytes, directoryOffset } = our();
    await rejectsWithKind(parse(patch(bytes, directoryOffset, u32(0x12345678))), 'broken');
  });

  it('throws broken when a later record lacks the central signature', async () => {
    const { bytes, directoryOffset } = our();
    const second = directoryOffset + 46 + 5 + 9;
    await rejectsWithKind(parse(patch(bytes, second, u32(SIG.local))), 'broken');
  });

  it('throws broken when the end record counts more records than the directory holds', async () => {
    const built = buildArchive([{ name: 'a.txt' }, { name: 'b.txt' }], { end: { entries: 3, entriesOnDisk: 3 } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken when the end record counts fewer records than the directory holds', async () => {
    const built = buildArchive([{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c.txt' }], { end: { entries: 2, entriesOnDisk: 2 } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('names the archive in a broken error', async () => {
    const error = await rejectsWithKind(parse(textBytes(500)), 'broken');
    assert.equal(error.archivePath, ARCHIVE_PATH);
  });

  it('passes a read error on as io, not broken', async () => {
    const files = new MemoryArchiveFiles();
    files.put(ARCHIVE_PATH, our().bytes);
    const handle = await files.openRead(ARCHIVE_PATH);
    assert.ok(handle !== undefined);
    files.failNext('read', new ArchiveError('io', ARCHIVE_PATH, 'The disk went away.'));
    await rejectsWithKind(readArchive(handle, DEFAULT_CAPS), 'io');
  });

  it('skips an end signature inside the comment whose lengths do not reach the end of the file', async () => {
    const fake = concat(u32(SIG.end), new Uint8Array(16), u16(0x1234), new Uint8Array(8));
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }], { end: { comment: fake } });
    const { handle, archive } = await parse(built.bytes);
    assert.deepEqual([archive.directoryOffset, archive.appendable], [built.directoryOffset, false]);
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), utf8('alpha'));
  });
});

describe('archive reader: zip64', () => {
  it('reads entries through a zip64 end record, locator and zip64 extra fields', async () => {
    const text = textBytes(5000);
    const noise = noiseBytes(300, 5);
    const built = buildArchive(
      [
        { name: 'a.txt', data: text, method: 8, zip64: true },
        { name: 'b.bin', data: noise, zip64: true },
      ],
      { zip64End: true },
    );
    const { handle, archive } = await parse(built.bytes);
    assert.deepEqual(
      archive.entries.map((e) => [e.name, e.offset, e.size, e.compressedSize]),
      [
        ['a.txt', 0, 5000, deflate(text).length],
        ['b.bin', built.offsets[1], 300, 300],
      ],
    );
    assert.deepEqual([archive.directoryOffset, archive.directorySize], [built.directoryOffset, built.directorySize]);
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), text, 'a.txt');
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.bin'), DEFAULT_CAPS), noise, 'b.bin');
  });

  it('reads a zip64 extra field that holds only the offset', async () => {
    const first = { name: 'a.txt', data: utf8('alpha') };
    const offset = buildArchive([first]).directoryOffset;
    const built = buildArchive([first, { name: 'b.txt', data: utf8('beta'), central: { offset: 0xffffffff, extra: zip64Extra([offset]) } }]);
    assert.equal(built.offsets[1], offset);
    const { handle, archive } = await parse(built.bytes);
    assert.equal(entryNamed(archive, 'b.txt').offset, offset);
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('beta'));
  });

  it('reads a zip64 end record over records without zip64 extra fields', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }, { name: 'b.txt', data: utf8('beta') }], { zip64End: true });
    const { handle, archive } = await parse(built.bytes);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['a.txt', 'b.txt'],
    );
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('beta'));
  });

  it('reads a local zip64 extra whose compressed size alone holds the marker, with both sizes in the extra', async () => {
    // APPNOTE 4.5.3: a local header's zip64 extra always carries both sizes, the original size first.
    const data = textBytes(3000, 5);
    const compressed = deflate(data).length;
    const built = buildArchive([
      { name: 'a.txt', data, method: 8, local: { compressedSize: 0xffffffff, size: 3000, extra: zip64Extra([3000, compressed]) } },
    ]);
    const { handle, archive } = await parse(built.bytes);
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), data);
    const record = archive.records[0];
    assert.ok(record !== undefined);
    assert.deepEqual({ ...(await localSpan(handle, archive, record)) }, { headerLength: 30 + 5 + 20, dataOffset: 30 + 5 + 20 });
  });

  it('reads a local zip64 extra whose size alone holds the marker, with both sizes in the extra', async () => {
    const data = textBytes(3000, 6);
    const compressed = deflate(data).length;
    const built = buildArchive([
      { name: 'a.txt', data, method: 8, local: { compressedSize: compressed, size: 0xffffffff, extra: zip64Extra([3000, compressed]) } },
    ]);
    assertBytes(await readNamed(built.bytes, 'a.txt'), data);
  });

  it('reads a local zip64 extra with both sizes marked under a plain central record, without a data descriptor, and stays appendable', async () => {
    // What Python's force_zip64 and zip -fz to a file write: zip64 in the local header only.
    const data = textBytes(3000, 7);
    const compressed = deflate(data).length;
    const built = buildArchive([
      { name: 'a.txt', data, method: 8, local: { compressedSize: 0xffffffff, size: 0xffffffff, extra: zip64Extra([3000, compressed]) } },
      { name: 'b.txt', data: utf8('beta') },
    ]);
    const { handle, archive } = await parse(built.bytes);
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), data, 'a.txt');
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('beta'), 'b.txt');
    const record = archive.records[0];
    assert.ok(record !== undefined);
    assert.deepEqual({ ...(await localSpan(handle, archive, record)) }, { headerLength: 30 + 5 + 20, dataOffset: 30 + 5 + 20 });
    assert.equal(archive.appendable, true);
  });

  for (const [label, pointsAt] of [
    ['a local header', 0],
    ['an offset past itself', 2 ** 40],
  ] as const) {
    it(`ignores locator-like bytes pointing at ${label} at the end of the last record’s comment when the end record has no zip64 marker`, async () => {
      const entries: RawEntry[] = [
        { name: 'a.txt', data: textBytes(200, 8) },
        { name: 'b.txt', data: utf8('beta'), central: { comment: concat(utf8('note '), zip64LocatorBytes(pointsAt)) } },
      ];
      const built = buildArchive(entries);
      const { handle, archive } = await parse(built.bytes);
      assert.deepEqual([archive.directoryOffset, archive.directorySize], [built.directoryOffset, built.directorySize]);
      assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), DEFAULT_CAPS), textBytes(200, 8), 'a.txt');
      assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('beta'), 'b.txt');
    });
  }

  for (const [label, pointsAt] of [
    ['past itself', (built: { endOffset: number }) => built.endOffset - 20],
    ['far past the end of the file', () => 2 ** 40],
    ['at a local header, not a zip64 end record', () => 0],
  ] as const) {
    it(`throws broken when a real zip64 locator points ${label} and the end record has zip64 markers`, async () => {
      const built = buildArchive(
        [
          { name: 'a.txt', data: textBytes(200, 9) },
          { name: 'b.txt', data: utf8('beta') },
        ],
        { zip64End: true },
      );
      const bytes = patch(built.bytes, built.endOffset - 20 + 8, u64(pointsAt(built)));
      await rejectsWithKind(parse(bytes), 'broken');
    });
  }
});

describe('archive reader: data descriptors', () => {
  it('reads a stored entry with a signed data descriptor through the directory values', async () => {
    const data = noiseBytes(64, 6);
    const built = buildArchive([{ name: 'a.bin', data, descriptor: 'signed' }, { name: 'b.txt', data: utf8('after') }]);
    const { handle, archive } = await parse(built.bytes);
    assert.deepEqual(entryView(entryNamed(archive, 'a.bin')), {
      name: 'a.bin',
      method: 0,
      crc32: referenceCrc32(data),
      compressedSize: 64,
      size: 64,
      offset: 0,
      mtimeMs: MTIME,
    });
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.bin'), DEFAULT_CAPS), data, 'a.bin');
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'b.txt'), DEFAULT_CAPS), utf8('after'), 'b.txt');
  });

  it('reads a deflated entry with an unsigned data descriptor', async () => {
    const data = textBytes(3000);
    const built = buildArchive([{ name: 'a.txt', data, method: 8, descriptor: 'unsigned' }]);
    assertBytes(await readNamed(built.bytes, 'a.txt'), data);
  });

  it('reads an entry with a zip64 data descriptor and 0xFFFFFFFF sizes in the local header', async () => {
    const data = textBytes(3000);
    const built = buildArchive([
      {
        name: '-',
        data,
        method: 8,
        descriptor: 'zip64',
        local: { compressedSize: 0xffffffff, size: 0xffffffff, extra: zip64Extra([0, 0]) },
      },
    ]);
    assertBytes(await readNamed(built.bytes, '-'), data);
  });

  it('checks the data against the directory CRC when the local header has none', async () => {
    const data = noiseBytes(64, 6);
    const built = buildArchive([{ name: 'a.bin', data, descriptor: 'signed' }]);
    const broken = patch(built.bytes, 30 + 5 + 3, u8((data[3] ?? 0) ^ 0x01));
    await rejectsWithKind(readNamed(broken, 'a.bin'), 'unreadable');
  });

  it('still checks the name of a data descriptor entry’s local header', async () => {
    const built = buildArchive([{ name: 'a.bin', data: noiseBytes(64, 6), descriptor: 'signed', local: { name: utf8('z.bin') } }]);
    await rejectsWithKind(readNamed(built.bytes, 'a.bin'), 'unreadable');
  });
});

describe('archive reader: caps', () => {
  const items = Array.from({ length: 4 }, (_, i) => ({ name: `f${i}.txt`, data: utf8(`file ${i}`), mtimeMs: MTIME }));

  it('reads an archive with exactly maxEntries records', async () => {
    const { archive } = await parse(ourArchive(items).bytes, { ...DEFAULT_CAPS, maxEntries: 4 });
    assert.equal(archive.entries.length, 4);
  });

  it('throws broken for one record more than maxEntries', async () => {
    await rejectsWithKind(parse(ourArchive(items).bytes, { ...DEFAULT_CAPS, maxEntries: 3 }), 'broken');
  });

  it('reads a directory of exactly maxDirectoryBytes', async () => {
    const our = ourArchive(items);
    const size = our.bytes.length - 22 - our.directoryOffset;
    const { archive } = await parse(our.bytes, { ...DEFAULT_CAPS, maxDirectoryBytes: size });
    assert.equal(archive.directorySize, size);
  });

  it('throws broken for a directory one byte over maxDirectoryBytes', async () => {
    const our = ourArchive(items);
    const size = our.bytes.length - 22 - our.directoryOffset;
    await rejectsWithKind(parse(our.bytes, { ...DEFAULT_CAPS, maxDirectoryBytes: size - 1 }), 'broken');
  });

  it('lists an entry of exactly maxEntryBytes and skips a larger one as size', async () => {
    const bytes = ourArchive([
      { name: 'small.bin', data: noiseBytes(100, 1), mtimeMs: MTIME },
      { name: 'big.bin', data: noiseBytes(101, 2), mtimeMs: MTIME },
    ]).bytes;
    const { archive } = await parse(bytes, { ...DEFAULT_CAPS, maxEntryBytes: 100 });
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['small.bin'],
    );
    assert.deepEqual(
      archive.skipped.map((s) => ({ ...s })),
      [{ rawName: 'big.bin', reason: 'size' }],
    );
  });

  it('HK-72: marks the broken error for one record more than maxEntries as over the read limits', async () => {
    const error = await rejectsWithKind(parse(ourArchive(items).bytes, { ...DEFAULT_CAPS, maxEntries: 3 }), 'broken');
    assert.equal(exceedsReadLimits(error), true);
  });

  it('HK-72: marks the broken error for a directory one byte over maxDirectoryBytes as over the read limits', async () => {
    const our = ourArchive(items);
    const size = our.bytes.length - 22 - our.directoryOffset;
    const error = await rejectsWithKind(parse(our.bytes, { ...DEFAULT_CAPS, maxDirectoryBytes: size - 1 }), 'broken');
    assert.equal(exceedsReadLimits(error), true);
  });

  const whole = (): { bytes: Uint8Array; directoryOffset: number } => ourArchive(items);
  for (const [label, damaged] of [
    ['a file that ends inside the directory', (): Uint8Array => whole().bytes.subarray(0, whole().directoryOffset + 10)],
    ['a first record without the central signature', (): Uint8Array => patch(whole().bytes, whole().directoryOffset, u32(0x12345678))],
    // Within every cap, but its count can't fit its bytes: damaged, not too big.
    ['an end record that counts more records than the directory holds', (): Uint8Array => buildArchive([{ name: 'a.txt' }, { name: 'b.txt' }], { end: { entries: 3, entriesOnDisk: 3 } }).bytes],
    // A torn size field: over maxDirectoryBytes, and past the end of the file. Damage, not a zip too big to read.
    ['an end record whose directory size is over the cap and runs past the end record', (): Uint8Array => buildArchive([{ name: 'a.txt' }, { name: 'b.txt' }], { end: { directorySize: 0x7fffffff } }).bytes],
  ] as const) {
    it(`HK-72: does not mark the broken error of ${label} as over the read limits`, async () => {
      const error = await rejectsWithKind(parse(damaged()), 'broken');
      assert.equal(exceedsReadLimits(error), false);
    });
  }

  it('HK-72: says no error is over the read limits that the cap check did not throw, whatever its kind and message', () => {
    const lookalike = new ArchiveError('broken', ARCHIVE_PATH, 'A directory of 4 records and 300 bytes is over the limits');
    assert.deepEqual(
      [lookalike, new Error('over the limits'), undefined, 'broken'].map((value) => exceedsReadLimits(value)),
      [false, false, false, false],
    );
  });

  it('measures maxEntryBytes against the inflated size, not the compressed size', async () => {
    const data = textBytes(5000);
    const bytes = ourArchive([{ name: 'a.txt', data, mtimeMs: MTIME }]).bytes;
    assert.ok(deflate(data).length < 1000);
    const { archive } = await parse(bytes, { ...DEFAULT_CAPS, maxEntryBytes: 1000 });
    assert.deepEqual(
      archive.skipped.map((s) => s.reason),
      ['size'],
    );
  });
});

describe('archive reader: other work runs while a large directory is decoded (HK-67)', () => {
  /** An archive we wrote with `count` empty entries. */
  function manyEntries(count: number): Uint8Array {
    return ourArchive(Array.from({ length: count }, (_, i) => ({ name: `f/${String(i).padStart(5, '0')}.txt`, data: new Uint8Array(0), mtimeMs: MTIME }))).bytes;
  }

  /** Reads `bytes` through the in-memory port, whose calls never leave the microtask queue, and says whether a macrotask queued at the start ran first. */
  async function macrotaskRanDuringRead(bytes: Uint8Array): Promise<{ ran: boolean; records: number }> {
    const handle = await openBytes(bytes);
    let ran = false;
    setImmediate(() => {
      ran = true;
    });
    const archive = await readArchive(handle, DEFAULT_CAPS);
    return { ran, records: archive.records.length };
  }

  it('HK-67: lets a macrotask queued before the read run before the read of a 5,000-record directory resolves', async () => {
    assert.deepEqual(await macrotaskRanDuringRead(manyEntries(5000)), { ran: true, records: 5000 });
  });

  it('HK-67: resolves the read of a 1,023-record directory with no macrotask turn, as before', async () => {
    assert.deepEqual(await macrotaskRanDuringRead(manyEntries(1023)), { ran: false, records: 1023 });
  });

  it('HK-67: yields in every pass over the records, not only while parsing: 4 passes of 5 turns for 5,120 records', async () => {
    const handle = await openBytes(manyEntries(5 * 1024));
    let turns = 0;
    let reading = true;
    // One count per turn of the event loop the read gives: the in-memory port never leaves the microtask queue.
    const tick = (): void => {
      if (reading) {
        turns += 1;
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    await readArchive(handle, DEFAULT_CAPS);
    reading = false;
    // Parsing, classifying, the overlap check and the scan for repeated names each yield after every 1,024 records.
    assert.ok(turns >= 20, `${turns} turns`);
  });
});

/**
 * The archive's directory region, or undefined when it has none. Typed with `| undefined` so these tests compile whether
 * the field is optional or not.
 */
function regionOf(archive: ParsedArchive): { readonly offset: number; readonly bytes: Uint8Array } | undefined {
  return archive.directoryRegion;
}

/** The end window the reader scans for the end record: the last 22 + 65,535 bytes of the file. */
const END_WINDOW = 22 + 0xffff;

describe('archive reader: the directory region', () => {
  /**
   * Parses `bytes` through reads that return views into larger buffers, and asserts the region is the file's bytes from
   * `directoryOffset` to the end, in a buffer of its own.
   */
  async function assertRegionIsFileEnd(bytes: Uint8Array, directoryOffset: number): Promise<void> {
    const archive = await readArchive(pooledReads(await openBytes(bytes)), DEFAULT_CAPS);
    assert.equal(archive.directoryOffset, directoryOffset, 'the reader finds the directory the fixture wrote');
    const region = regionOf(archive);
    assert.ok(region !== undefined, 'the archive has a directory region');
    assert.equal(region.offset, directoryOffset, 'the region starts at the directory offset');
    assertBytes(region.bytes, bytes.subarray(directoryOffset), 'the region is the file from the directory offset to its end');
    assertStandalone(region.bytes, 'the region bytes');
  }

  it('is the directory and the end record of a small archive, in a buffer of its own', async () => {
    const our = ourArchive([
      { name: 'a.txt', data: textBytes(300), mtimeMs: MTIME },
      { name: 'b.bin', data: noiseBytes(30, 1), mtimeMs: MTIME },
    ]);
    await assertRegionIsFileEnd(our.bytes, our.directoryOffset);
  });

  it('is the whole directory and the end record when the directory is over 64 KiB and the end window starts inside it', async () => {
    const items = Array.from({ length: 700 }, (_, i) => ({
      name: `big/${'n'.repeat(90)}${String(i).padStart(4, '0')}.txt`,
      data: new Uint8Array(0),
      mtimeMs: MTIME,
    }));
    const our = ourArchive(items);
    const windowStart = our.bytes.length - END_WINDOW;
    assert.ok(our.directoryOffset < windowStart && windowStart < our.bytes.length - 22, 'the end window starts inside the directory');
    await assertRegionIsFileEnd(our.bytes, our.directoryOffset);
  });

  it('reaches through a 65,535-byte end comment, the directory starting before the end window', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }, { name: 'b.txt', data: utf8('beta') }], { end: { comment: textBytes(0xffff, 4) } });
    assert.equal(built.bytes.length - END_WINDOW, built.endOffset, 'the end window starts at the end record');
    assert.equal(built.directoryOffset + built.directorySize, built.endOffset, 'the directory ends where the window starts');
    await assertRegionIsFileEnd(built.bytes, built.directoryOffset);
  });

  it('holds the zip64 end record and locator that sit between the directory and the window of a 65,535-byte end comment', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }, { name: 'b.txt', data: utf8('beta') }], {
      zip64End: true,
      end: { comment: textBytes(0xffff, 5) },
    });
    assert.equal(built.bytes.length - END_WINDOW, built.endOffset, 'the end window starts at the end record');
    assert.equal(built.endOffset - (built.directoryOffset + built.directorySize), 56 + 20, 'the zip64 records sit between the directory and the window');
    await assertRegionIsFileEnd(built.bytes, built.directoryOffset);
  });

  for (const [label, comment] of [
    ['', new Uint8Array(0)],
    [' and a 65,535-byte end comment', textBytes(0xffff, 6)],
  ] as const) {
    it(`holds foreign bytes between the directory and the end record of a file with bytes before its first entry${label}`, async () => {
      const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }, { name: 'b.txt', data: utf8('beta') }], {
        prefix: textBytes(40, 7),
        gap: textBytes(300, 8),
        end: { comment },
      });
      await assertRegionIsFileEnd(built.bytes, built.directoryOffset);
    });
  }
});

describe('archive reader: the directory region of a file that changes during the read', () => {
  it('holds the directory bytes the records were parsed from when the file changed after the end window was read', async () => {
    // Same names and data lengths, so both files have the same size, directory offset and directory size; only the CRCs differ.
    const before = buildArchive([{ name: 'a.txt', data: utf8('alpha!') }, { name: 'b.txt', data: utf8('bravo!') }]);
    const after = buildArchive([{ name: 'a.txt', data: utf8('ALPHA?') }, { name: 'b.txt', data: utf8('BRAVO?') }]);
    assert.deepEqual(
      [after.bytes.length, after.directoryOffset, after.directorySize],
      [before.bytes.length, before.directoryOffset, before.directorySize],
      'the two files share their layout',
    );
    const files = new MemoryArchiveFiles();
    files.put(ARCHIVE_PATH, before.bytes);
    const handle = await files.openRead(ARCHIVE_PATH);
    assert.ok(handle !== undefined);
    let reads = 0;
    files.before = async (op) => {
      if (op !== 'read') {
        return;
      }
      reads += 1;
      if (reads === 2) {
        // Another writer rewrites the file in place between the reader's first read (the end window) and its next.
        const writer = await files.openWrite(ARCHIVE_PATH);
        await writer.write(0, after.bytes);
        await writer.close();
      }
    };
    const archive = await readArchive(handle, DEFAULT_CAPS);
    assert.deepEqual(
      archive.records.map((r) => r.crc32),
      [referenceCrc32(utf8('ALPHA?')), referenceCrc32(utf8('BRAVO?'))],
      'the records come from the directory as it was after the change',
    );
    const region = regionOf(archive);
    assert.ok(region !== undefined, 'the archive has a directory region');
    assertBytes(
      region.bytes.subarray(0, archive.directorySize),
      after.bytes.subarray(after.directoryOffset, after.directoryOffset + after.directorySize),
      'the directory part of the region is the directory the records were parsed from',
    );
  });
});

describe('archive reader: the end of the file over maxDirectoryBytes', () => {
  it('reads an archive whose zip64 end record and locator, between the directory and the end window, pass maxDirectoryBytes', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }], { zip64End: true, end: { comment: textBytes(0xffff, 9) } });
    const caps = { ...DEFAULT_CAPS, maxDirectoryBytes: 60 };
    assert.ok(built.directorySize <= caps.maxDirectoryBytes, 'the directory itself is within the cap');
    assert.ok(built.endOffset - (built.directoryOffset + built.directorySize) > caps.maxDirectoryBytes, 'the bytes after it are over the cap');
    const { handle, archive } = await parse(built.bytes, caps);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['a.txt'],
    );
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), caps), utf8('alpha'));
  });

  it('reads an archive whose foreign bytes between the directory and the end window pass maxDirectoryBytes', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }], {
      prefix: textBytes(40, 10),
      gap: textBytes(500, 11),
      end: { comment: textBytes(0xffff, 12) },
    });
    const caps = { ...DEFAULT_CAPS, maxDirectoryBytes: 100 };
    assert.ok(built.directorySize <= caps.maxDirectoryBytes, 'the directory itself is within the cap');
    const { handle, archive } = await parse(built.bytes, caps);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['a.txt'],
    );
    assertBytes(await readEntryData(handle, archive, entryNamed(archive, 'a.txt'), caps), utf8('alpha'));
  });

  it('reads an archive whose directory, zip64 records and end window together pass maxDirectoryBytes, each within it', async () => {
    const built = buildArchive([{ name: 'a.txt', data: utf8('alpha') }], { zip64End: true, end: { comment: textBytes(0xffff, 13) } });
    const caps = { ...DEFAULT_CAPS, maxDirectoryBytes: 200 };
    assert.ok(built.endOffset - built.directoryOffset <= caps.maxDirectoryBytes, 'the directory and the zip64 records are within the cap');
    assert.ok(built.bytes.length - built.directoryOffset > caps.maxDirectoryBytes, 'the whole region is over it');
    const { archive } = await parse(built.bytes, caps);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['a.txt'],
    );
  });
});
