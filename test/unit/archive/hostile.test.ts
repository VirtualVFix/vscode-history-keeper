// Hostile archives: a zip bomb, sizes past the caps, records that overlap each other or the directory, directories past
// the end of the file or over the caps, over a million records, entries the reader must skip (symlinks, folders,
// encryption, unknown methods, bad names), local headers whose extra length moves the data into another entry, and a
// seeded mutation fuzz over two bases (ours, and one with zip64 records, a data descriptor and a foreign extra): the
// reader throws only ArchiveError, never returns wrong bytes and never asks the port for an unbounded read.
import * as assert from 'node:assert/strict';
import { constants as zlibConstants, deflateRawSync, inflateRawSync } from 'node:zlib';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveHandle } from '../../../src/core/archive/ports';
import { localSpan, readArchive, readEntryData } from '../../../src/core/archive/reader';
import type { ParsedArchive, ReadCaps } from '../../../src/core/archive/reader';
import { ourArchive } from './ourArchive';
import {
  assertBytes,
  buildArchive,
  concat,
  DEFAULT_CAPS,
  DEFAULT_DOS,
  FLAG_ENCRYPTED,
  FLAG_UTF8,
  localHeaderBytes,
  localMs,
  measureReads,
  noiseBytes,
  openBytes,
  referenceCrc32,
  rejectsWithKind,
  seededRandom,
  SIG,
  SYMLINK_ATTRIBUTES,
  textBytes,
  unixOwnerExtra,
  utf8,
  zip64Extra,
} from './zipBytes';
import type { RawEntry } from './zipBytes';

const MTIME = localMs(2026, 12, 7, 10, 30, 14);
/** The most one read may ask for: the whole file, or the end-record scan window with room to spare. */
const READ_BOUND = 256 * 1024;

/** Opens and parses the bytes. */
async function parse(bytes: Uint8Array, caps: ReadCaps = DEFAULT_CAPS): Promise<ParsedArchive> {
  return readArchive(await openBytes(bytes), caps);
}

/** Skipped entries as plain objects. */
function skippedOf(archive: ParsedArchive): { rawName: string; reason: string }[] {
  return archive.skipped.map((s) => ({ rawName: s.rawName, reason: s.reason }));
}

/**
 * Reads every listed entry and checks it gives back the bytes `expected` names for it, or throws `unreadable`. An
 * entry `expected` doesn't name must never read at all.
 */
async function assertNoWrongBytes(bytes: Uint8Array, expected: ReadonlyMap<string, Uint8Array>): Promise<void> {
  const handle = await openBytes(bytes);
  const archive = await readArchive(handle, DEFAULT_CAPS);
  for (const entry of archive.entries) {
    let data: Uint8Array;
    try {
      data = await readEntryData(handle, archive, entry, DEFAULT_CAPS);
    } catch (error) {
      assert.ok(error instanceof ArchiveError && error.kind === 'unreadable', `${entry.name}: ${String(error)}`);
      continue;
    }
    const want = expected.get(entry.name);
    assert.ok(want !== undefined, `${entry.name} read ${data.length} bytes, but it must not read at all`);
    assertBytes(data, want, entry.name);
  }
}

describe('archive hostile: zip bombs and sizes', () => {
  it('stops a zip bomb at its claimed size: unreadable, and peak memory stays far below the 1 GiB it inflates to', async function () {
    this.timeout(30000);
    // 1 MiB of zeros as a non-final deflate block run, repeated 1024 times, then an empty final block.
    const chunk = Uint8Array.from(deflateRawSync(new Uint8Array(1 << 20), { level: 9, finishFlush: zlibConstants.Z_SYNC_FLUSH }));
    const bomb = concat(...Array.from({ length: 1024 }, () => chunk), Uint8Array.of(0x03, 0x00));
    const built = buildArchive([{ name: 'bomb.txt', data: new Uint8Array(1000), method: 8, payload: bomb }]);
    const handle = await openBytes(built.bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    const entry = archive.entries[0];
    assert.ok(entry !== undefined && entry.size === 1000);
    const peakBefore = process.resourceUsage().maxRSS;
    await rejectsWithKind(readEntryData(handle, archive, entry, DEFAULT_CAPS), 'unreadable');
    const grownKb = process.resourceUsage().maxRSS - peakBefore;
    assert.ok(grownKb < 256 * 1024, `peak memory grew by ${Math.round(grownKb / 1024)} MB while reading a 1000-byte entry`);
  });

  it('stops a zip bomb at its claimed size in less time than inflating a sixteenth of the bomb takes', async function () {
    this.timeout(30000);
    const chunk = Uint8Array.from(deflateRawSync(new Uint8Array(1 << 20), { level: 9, finishFlush: zlibConstants.Z_SYNC_FLUSH }));
    const runOf = (chunks: number): Uint8Array => concat(...Array.from({ length: chunks }, () => chunk), Uint8Array.of(0x03, 0x00));
    const built = buildArchive([{ name: 'bomb.txt', data: new Uint8Array(1000), method: 8, payload: runOf(1024) }]);
    const handle = await openBytes(built.bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    const entry = archive.entries[0];
    assert.ok(entry !== undefined && entry.size === 1000);
    // Warm up the inflate path, so the timed read pays no first-call cost.
    await rejectsWithKind(readEntryData(handle, archive, entry, DEFAULT_CAPS), 'unreadable');
    const readStart = process.hrtime.bigint();
    await rejectsWithKind(readEntryData(handle, archive, entry, DEFAULT_CAPS), 'unreadable');
    const readMs = Number(process.hrtime.bigint() - readStart) / 1e6;
    // A full inflate of the first 64 of the 1024 chunks: 64 MiB, a sixteenth of what the whole bomb inflates to.
    const sixteenth = runOf(64);
    const inflateStart = process.hrtime.bigint();
    const inflated = inflateRawSync(sixteenth).length;
    const sixteenthMs = Number(process.hrtime.bigint() - inflateStart) / 1e6;
    assert.equal(inflated, 64 << 20);
    assert.ok(readMs < sixteenthMs, `the capped read took ${readMs.toFixed(1)} ms, inflating 64 MiB of the bomb took ${sixteenthMs.toFixed(1)} ms`);
  });

  it('throws unreadable for a deflate stream that ends before its claimed size', async () => {
    const data = textBytes(3000);
    const built = buildArchive([{ name: 'short.txt', data: new Uint8Array(5000), method: 8, payload: Uint8Array.from(deflateRawSync(data)) }]);
    const handle = await openBytes(built.bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    const entry = archive.entries[0];
    assert.ok(entry !== undefined);
    await rejectsWithKind(readEntryData(handle, archive, entry, DEFAULT_CAPS), 'unreadable');
  });

  it('throws unreadable for a stored entry whose two sizes differ', async () => {
    const data = utf8('stored bytes');
    const built = buildArchive([
      { name: 'odd.txt', data, local: { size: data.length + 4 }, central: { size: data.length + 4 } },
    ]);
    const handle = await openBytes(built.bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    const entry = archive.entries[0];
    assert.ok(entry !== undefined);
    await rejectsWithKind(readEntryData(handle, archive, entry, DEFAULT_CAPS), 'unreadable');
  });

  it('skips a record whose claimed size passes maxEntryBytes as size', async () => {
    const built = buildArchive([
      { name: 'ok.txt', data: utf8('fine') },
      { name: 'big.txt', data: new Uint8Array(5000), method: 8 },
    ]);
    const archive = await parse(built.bytes, { ...DEFAULT_CAPS, maxEntryBytes: 1000 });
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['ok.txt'],
    );
    assert.deepEqual(skippedOf(archive), [{ rawName: 'big.txt', reason: 'size' }]);
  });

  it('skips a record claiming almost 4 GiB under the default caps as size', async () => {
    // 0xFFFFFFFE: just under the zip64 marker value, so the record needs no zip64 extra field.
    const built = buildArchive([
      { name: 'ok.txt', data: utf8('fine') },
      { name: 'huge.txt', data: utf8('tiny'), local: { size: 0xfffffffe }, central: { size: 0xfffffffe } },
    ]);
    const archive = await parse(built.bytes);
    assert.deepEqual(skippedOf(archive), [{ rawName: 'huge.txt', reason: 'size' }]);
  });

  for (const field of ['size', 'compressedSize'] as const) {
    it(`takes a 32-bit ${field} of exactly 0xFFFFFFFF without a zip64 extra as written and skips the record as size`, async () => {
      const built = buildArchive([
        { name: 'ok.txt', data: utf8('fine') },
        { name: 'huge.txt', data: utf8('tiny'), local: { [field]: 0xffffffff }, central: { [field]: 0xffffffff } },
      ]);
      const archive = await parse(built.bytes);
      assert.deepEqual(skippedOf(archive), [{ rawName: 'huge.txt', reason: 'size' }]);
      assert.equal(archive.records[1]?.[field], 0xffffffff);
    });
  }
});

describe('archive hostile: overlapping records', () => {
  it('skips a record whose data runs into the next record as overlap', async () => {
    const built = buildArchive([
      { name: 'a.txt', data: utf8('alpha'), central: { compressedSize: 5 + 20 } },
      { name: 'b.txt', data: utf8('beta') },
    ]);
    const handle = await openBytes(built.bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    assert.deepEqual(skippedOf(archive), [{ rawName: 'a.txt', reason: 'overlap' }]);
    const entry = archive.entries.find((e) => e.name === 'b.txt');
    assert.ok(entry !== undefined);
    assertBytes(await readEntryData(handle, archive, entry, DEFAULT_CAPS), utf8('beta'));
  });

  it('skips a record whose data runs past the directory offset as overlap', async () => {
    const built = buildArchive([
      { name: 'a.txt', data: utf8('alpha') },
      { name: 'b.txt', data: utf8('beta'), central: { compressedSize: 400 } },
    ]);
    const archive = await parse(built.bytes);
    assert.deepEqual(skippedOf(archive), [{ rawName: 'b.txt', reason: 'overlap' }]);
  });

  it('skips the outer of two records pointing into each other and reads the inner one only as its own bytes', async () => {
    const innerData = utf8('inner data');
    const innerHeader = localHeaderBytes({
      signature: SIG.local,
      versionNeeded: 20,
      flags: FLAG_UTF8,
      method: 0,
      dosTime: DEFAULT_DOS.time,
      dosDate: DEFAULT_DOS.date,
      crc32: referenceCrc32(innerData),
      compressedSize: innerData.length,
      size: innerData.length,
      name: utf8('b.txt'),
      extra: new Uint8Array(0),
    });
    const outerData = concat(textBytes(40, 1), innerHeader, innerData, textBytes(40, 2));
    const innerOffset = 30 + 5 + 40;
    const bytes = buildArchive([
      { name: 'a.txt', data: outerData },
      { name: 'b.txt', data: innerData, recordOnly: true, central: { offset: innerOffset } },
    ]).bytes;
    const archive = await parse(bytes);
    assert.deepEqual(skippedOf(archive), [{ rawName: 'a.txt', reason: 'overlap' }]);
    await assertNoWrongBytes(bytes, new Map([['b.txt', innerData]]));
  });

  it('never reads another file’s bytes through a record pointing into the middle of its data', async () => {
    const data = textBytes(400, 3);
    const bytes = buildArchive([
      { name: 'a.txt', data },
      { name: 'b.txt', data: utf8('b'), recordOnly: true, central: { offset: 30 + 5 + 100 } },
    ]).bytes;
    await assertNoWrongBytes(bytes, new Map([['a.txt', data]]));
  });

  it('reads at most the record that matches when three records share one local header', async () => {
    const data = utf8('shared');
    const bytes = buildArchive([
      { name: 'a.txt', data },
      { name: 'b.txt', data, recordOnly: true, central: { offset: 0 } },
      { name: 'c.txt', data, recordOnly: true, central: { offset: 0 } },
    ]).bytes;
    await assertNoWrongBytes(bytes, new Map([['a.txt', data]]));
  });

  /**
   * a.txt at 0: 10 stored bytes after a 35-byte header, so b.txt starts at 45. a.txt's local header claims a 50-byte
   * extra field it doesn't have, which moves its data to 85, inside b.txt's data (80..130). a.txt's record carries the
   * CRC and sizes of b.txt's bytes 5..15, so only the position can tell the read is wrong.
   */
  function shiftedIntoNext(): { bytes: Uint8Array; bData: Uint8Array; bOffset: number } {
    const bData = noiseBytes(50, 7);
    const built = buildArchive([
      { name: 'a.txt', data: bData.slice(5, 15), payload: noiseBytes(10, 8), local: { extraLength: 50 } },
      { name: 'b.txt', data: bData },
    ]);
    return { bytes: built.bytes, bData, bOffset: built.offsets[1] ?? -1 };
  }

  it('never reads the next entry’s bytes through a local extra length that shifts the data into it', async () => {
    const { bytes, bData, bOffset } = shiftedIntoNext();
    assert.equal(bOffset, 45);
    const handle = await openBytes(bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    if (archive.entries.every((e) => e.name !== 'a.txt')) {
      assert.deepEqual(skippedOf(archive), [{ rawName: 'a.txt', reason: 'overlap' }]);
    }
    await assertNoWrongBytes(bytes, new Map([['b.txt', bData]]));
    const b = archive.entries.find((e) => e.name === 'b.txt');
    assert.ok(b !== undefined, 'b.txt is not listed');
    assertBytes(await readEntryData(handle, archive, b, DEFAULT_CAPS), bData, 'b.txt');
  });

  it('never gives localSpan a data span that runs into the next entry through a shifted local extra length', async () => {
    const { bytes, bOffset } = shiftedIntoNext();
    const handle = await openBytes(bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    const record = archive.records[0];
    assert.ok(record !== undefined && record.name === 'a.txt');
    let span: { readonly dataOffset: number } | undefined;
    try {
      span = await localSpan(handle, archive, record);
    } catch (error) {
      assert.ok(error instanceof ArchiveError && error.kind === 'unreadable', String(error));
    }
    if (span !== undefined) {
      assert.ok(span.dataOffset + record.compressedSize <= bOffset, `a.txt's data span ${span.dataOffset}..${span.dataOffset + record.compressedSize} runs into b.txt at ${bOffset}`);
    }
  });

  it('never reads the end record’s comment as data through a local extra length that shifts the data past the directory', async () => {
    // a.txt alone: header 35, data 10, directory 51 bytes at 45, end record at 96, comment at 118. The claimed extra
    // length moves a.txt's data onto the comment, which holds bytes that match a.txt's record.
    const comment = noiseBytes(10, 9);
    const built = buildArchive([{ name: 'a.txt', data: comment, payload: noiseBytes(10, 10), local: { extraLength: 96 + 22 - 35 } }], {
      end: { comment },
    });
    assert.equal(built.endOffset, 96);
    await assertNoWrongBytes(built.bytes, new Map());
  });

  it('skips a record with a zip64 offset of 2^60 as overlap, without throwing', async () => {
    const bytes = buildArchive([
      { name: 'a.txt', data: utf8('alpha') },
      { name: 'b.txt', data: utf8('beta'), recordOnly: true, central: { offset: 0xffffffff, extra: zip64Extra([2n ** 60n]) } },
    ]).bytes;
    const archive = await parse(bytes);
    assert.deepEqual(skippedOf(archive), [{ rawName: 'b.txt', reason: 'overlap' }]);
    await assertNoWrongBytes(bytes, new Map([['a.txt', utf8('alpha')]]));
  });
});

describe('archive hostile: directories', () => {
  const twoFiles: readonly RawEntry[] = [
    { name: 'a.txt', data: utf8('alpha') },
    { name: 'b.txt', data: utf8('beta') },
  ];

  it('throws broken when the directory offset is past the end of the file', async () => {
    const plain = buildArchive(twoFiles);
    const built = buildArchive(twoFiles, { end: { directoryOffset: plain.bytes.length + 100 } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken when the directory size runs past the end record', async () => {
    const plain = buildArchive(twoFiles);
    const built = buildArchive(twoFiles, { end: { directorySize: plain.directorySize + 40 } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken when a zip64 end record puts the directory past the end of the file', async () => {
    const built = buildArchive(twoFiles, { zip64End: true, zip64EndFields: { directoryOffset: 2n ** 40n } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken for a zip64 end record claiming over a million records', async () => {
    const built = buildArchive(twoFiles, { zip64End: true, zip64EndFields: { entries: 1_000_001, entriesOnDisk: 1_000_001 } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken, not a RangeError, for a zip64 end record claiming 2^52 records', async () => {
    const built = buildArchive(twoFiles, { zip64End: true, zip64EndFields: { entries: 2n ** 52n, entriesOnDisk: 2n ** 52n } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken for a zip64 end record claiming 2^63 records', async () => {
    const built = buildArchive(twoFiles, { zip64End: true, zip64EndFields: { entries: 2n ** 63n, entriesOnDisk: 2n ** 63n } });
    await rejectsWithKind(parse(built.bytes), 'broken');
  });

  it('throws broken for an end record claiming more records than maxEntries, without reading a large block', async () => {
    const built = buildArchive(twoFiles, { end: { entries: 0xffff, entriesOnDisk: 0xffff } });
    const handle = measureReads(await openBytes(built.bytes));
    await rejectsWithKind(readArchive(handle, { ...DEFAULT_CAPS, maxEntries: 10 }), 'broken');
    assert.ok(handle.largestRead() <= READ_BOUND, `asked for ${handle.largestRead()} bytes in one read`);
  });

  it('throws broken for a directory bigger than maxDirectoryBytes', async () => {
    const built = buildArchive(twoFiles);
    await rejectsWithKind(parse(built.bytes, { ...DEFAULT_CAPS, maxDirectoryBytes: built.directorySize - 1 }), 'broken');
  });

  it('throws broken for a zip64 directory size of 2^40 bytes without asking for it in one read', async () => {
    const built = buildArchive(twoFiles, { zip64End: true, zip64EndFields: { directorySize: 2n ** 40n } });
    const handle = measureReads(await openBytes(built.bytes));
    await rejectsWithKind(readArchive(handle, DEFAULT_CAPS), 'broken');
    assert.ok(handle.largestRead() <= READ_BOUND, `asked for ${handle.largestRead()} bytes in one read`);
  });
});

describe('archive hostile: entries the reader skips', () => {
  it('skips a symlink entry from a Unix maker as symlink', async () => {
    const archive = await parse(
      buildArchive([
        { name: 'link', data: utf8('../../etc/passwd'), externalAttributes: SYMLINK_ATTRIBUTES },
        { name: 'ok.txt', data: utf8('fine') },
      ]).bytes,
    );
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['ok.txt'],
    );
    assert.deepEqual(skippedOf(archive), [{ rawName: 'link', reason: 'symlink' }]);
  });

  it('lists an entry with symlink mode bits from a DOS maker as a file', async () => {
    const archive = await parse(
      buildArchive([{ name: 'notalink.txt', data: utf8('x'), externalAttributes: SYMLINK_ATTRIBUTES, versionMadeBy: 0x0014 }]).bytes,
    );
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['notalink.txt'],
    );
  });

  it('skips a folder entry as folder', async () => {
    const archive = await parse(
      buildArchive([
        { name: 'src/', externalAttributes: (0o040755 << 16) >>> 0 },
        { name: 'src/a.ts', data: utf8('a') },
      ]).bytes,
    );
    assert.deepEqual(skippedOf(archive), [{ rawName: 'src/', reason: 'folder' }]);
  });

  it('skips a Unix-made record with the folder mode as folder even without a trailing slash', async () => {
    const archive = await parse(
      buildArchive([
        { name: 'src', externalAttributes: (0o040755 << 16) >>> 0 },
        { name: 'ok.txt', data: utf8('fine') },
      ]).bytes,
    );
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['ok.txt'],
    );
    assert.deepEqual(skippedOf(archive), [{ rawName: 'src', reason: 'folder' }]);
  });

  it('skips an encrypted entry as encrypted', async () => {
    const archive = await parse(
      buildArchive([
        { name: 'secret.txt', data: noiseBytes(40, 1), flags: FLAG_UTF8 | FLAG_ENCRYPTED },
        { name: 'ok.txt', data: utf8('fine') },
      ]).bytes,
    );
    assert.deepEqual(skippedOf(archive), [{ rawName: 'secret.txt', reason: 'encrypted' }]);
  });

  for (const method of [12, 14, 1, 99]) {
    it(`skips an entry with method ${method} as method`, async () => {
      const archive = await parse(
        buildArchive([
          { name: 'other.bin', data: noiseBytes(40, 1), method },
          { name: 'ok.txt', data: utf8('fine') },
        ]).bytes,
      );
      assert.deepEqual(skippedOf(archive), [{ rawName: 'other.bin', reason: 'method' }]);
    });
  }

  it('skips every bad name as name, escaped, and lists the good names around them', async () => {
    const bad: readonly [Uint8Array, string, boolean][] = [
      [utf8('/etc/passwd'), '/etc/passwd', true],
      [utf8('a\\b.txt'), 'a\\b.txt', true],
      [utf8('C:/x.txt'), 'C:/x.txt', true],
      [utf8('notes.txt:secret'), 'notes.txt:secret', true],
      [utf8('../escape.txt'), '../escape.txt', true],
      [utf8('a/./b.txt'), 'a/./b.txt', true],
      [utf8('a//b.txt'), 'a//b.txt', true],
      [Uint8Array.of(0x61, 0x00, 0x62), 'a\\x00b', true],
      [Uint8Array.of(0x61, 0x0a, 0x62), 'a\\x0ab', true],
      [Uint8Array.of(0x61, 0x7f, 0x62), 'a\\x7fb', true],
      [utf8(`${'d/'.repeat(65)}f.txt`), `${'d/'.repeat(65)}f.txt`, true],
      [Uint8Array.of(0x61, 0xff, 0x62), 'a\\xffb', true],
      [Uint8Array.of(0x61, 0xc0, 0xaf, 0x62), 'a\\xc0\\xafb', true],
      [Uint8Array.of(0x63, 0x61, 0x66, 0xe9), 'caf\\xe9', false],
      [new Uint8Array(0), '', true],
    ];
    const entries: RawEntry[] = [
      { name: 'first.txt', data: utf8('first') },
      ...bad.map(([name, , flagged]): RawEntry => ({ name, data: utf8('bad'), flags: flagged ? FLAG_UTF8 : 0 })),
      { name: 'last.txt', data: utf8('last') },
    ];
    const bytes = buildArchive(entries).bytes;
    const handle = await openBytes(bytes);
    const archive = await readArchive(handle, DEFAULT_CAPS);
    assert.deepEqual(
      archive.entries.map((e) => e.name),
      ['first.txt', 'last.txt'],
    );
    assert.deepEqual(
      archive.skipped.map((s) => ({ rawName: s.rawName.toLowerCase(), reason: s.reason })),
      bad.map(([, escaped]) => ({ rawName: escaped.toLowerCase(), reason: 'name' })),
    );
    for (const entry of archive.entries) {
      assertBytes(await readEntryData(handle, archive, entry, DEFAULT_CAPS), utf8(entry.name === 'first.txt' ? 'first' : 'last'), entry.name);
    }
  });
});

/** A fuzz base: the archive's bytes, where its directory starts, and each entry's source bytes by name. */
interface FuzzBase {
  readonly bytes: Uint8Array;
  readonly directoryOffset: number;
  readonly sources: ReadonlyMap<string, Uint8Array>;
}

/**
 * A seeded mutation fuzz over one base archive: the reader throws only ArchiveError broken (readArchive) or unreadable
 * (readEntryData), never returns bytes other than the source of the entry's name, and never asks for an unbounded read.
 */
function describeMutationFuzz(title: string, cases: number, seed: number, makeBase: () => FuzzBase): void {
  describe(title, function () {
    this.timeout(60000);
    let findings: Findings | undefined;

    before(async () => {
      findings = await runFuzz(makeBase(), cases, seed);
    });

    /** The findings of the run, or a failed assertion when it didn't run. */
    function results(): Findings {
      assert.ok(findings !== undefined, 'the fuzz run did not finish');
      return findings;
    }

    it('reads every entry of the unmutated base back to its source bytes', async () => {
      const base = makeBase();
      const handle = await openBytes(base.bytes);
      const archive = await readArchive(handle, FUZZ_CAPS);
      assert.deepEqual(archive.entries.map((e) => e.name).sort(), [...base.sources.keys()].sort());
      for (const entry of archive.entries) {
        assertBytes(await readEntryData(handle, archive, entry, FUZZ_CAPS), base.sources.get(entry.name) ?? new Uint8Array(0), entry.name);
      }
    });

    it(`throws only ArchiveError broken from readArchive and unreadable from readEntryData on ${cases} mutated archives`, () => {
      assert.deepEqual(results().otherErrors.slice(0, 10), []);
    });

    it('never returns bytes other than the source of the entry’s name', () => {
      assert.deepEqual(results().wrongBytes.slice(0, 10), []);
    });

    it('never asks the port for more than the file size or 256 KiB in one read', () => {
      assert.deepEqual(results().bigReads.slice(0, 10), []);
    });

    it('parses some of the mutated archives, so the fuzz reaches readEntryData', () => {
      assert.ok(results().parsed > cases / 10, `only ${results().parsed} of ${cases} parsed`);
    });
  });
}

const FUZZ_CAPS: ReadCaps = { maxDirectoryBytes: 1 << 16, maxEntries: 64, maxEntryBytes: 1 << 16 };

/** What a fuzz run found, per kind of failure. */
interface Findings {
  otherErrors: string[];
  wrongBytes: string[];
  bigReads: string[];
  parsed: number;
}

/** One mutated copy: one to three flips, overwrites or a cut, half of them in the directory and end record. */
function mutate(base: Uint8Array, directoryOffset: number, next: () => number): Uint8Array {
  let bytes = Uint8Array.from(base);
  const count = 1 + (next() % 3);
  for (let i = 0; i < count && bytes.length > 0; i += 1) {
    const tail = Math.min(directoryOffset, bytes.length - 1);
    const at = next() % 2 === 0 ? tail + (next() % (bytes.length - tail)) : next() % bytes.length;
    switch (next() % 6) {
      case 0:
        bytes[at] = (bytes[at] ?? 0) ^ (1 << (next() % 8));
        break;
      case 1:
        bytes[at] = next() & 0xff;
        break;
      case 2:
        bytes.fill(0xff, at, at + 4);
        break;
      case 3:
        bytes.fill(0x00, at, at + 4);
        break;
      case 4:
        bytes[at] = next() & 0xff;
        if (at + 1 < bytes.length) {
          bytes[at + 1] = next() & 0xff;
        }
        break;
      default:
        bytes = bytes.slice(0, at);
        break;
    }
  }
  return bytes;
}

/** Reads each listed entry of one case: its source bytes or `unreadable`, nothing else. */
async function readEveryEntry(
  n: number,
  handle: ArchiveHandle,
  archive: ParsedArchive,
  sources: ReadonlyMap<string, Uint8Array>,
  found: Findings,
): Promise<void> {
  for (const entry of archive.entries) {
    try {
      const data = await readEntryData(handle, archive, entry, FUZZ_CAPS);
      const source = sources.get(entry.name);
      if (source === undefined || Buffer.compare(Buffer.from(data), Buffer.from(source)) !== 0) {
        found.wrongBytes.push(`case ${n}: ${entry.name} gave ${data.length} wrong bytes`);
      }
    } catch (error) {
      if (!(error instanceof ArchiveError && error.kind === 'unreadable')) {
        found.otherErrors.push(`case ${n}: readEntryData(${entry.name}) threw ${String(error)}`);
      }
    }
  }
}

/** Runs every case once and sorts what went wrong. */
async function runFuzz(base: FuzzBase, cases: number, seed: number): Promise<Findings> {
  const next = seededRandom(seed);
  const found: Findings = { otherErrors: [], wrongBytes: [], bigReads: [], parsed: 0 };
  for (let n = 0; n < cases; n += 1) {
    const bytes = mutate(base.bytes, base.directoryOffset, next);
    const handle = measureReads(await openBytes(bytes));
    let archive: ParsedArchive | undefined;
    try {
      archive = await readArchive(handle, FUZZ_CAPS);
      found.parsed += 1;
    } catch (error) {
      if (!(error instanceof ArchiveError && error.kind === 'broken')) {
        found.otherErrors.push(`case ${n}: readArchive threw ${String(error)}`);
      }
    }
    if (archive !== undefined) {
      await readEveryEntry(n, handle, archive, base.sources, found);
    }
    if (handle.largestRead() > Math.max(bytes.length, READ_BOUND)) {
      found.bigReads.push(`case ${n}: one read of ${handle.largestRead()} bytes from a ${bytes.length}-byte file`);
    }
  }
  return found;
}

describeMutationFuzz('archive hostile: mutation fuzz', 3000, 0x5eed, () => {
  const sources = new Map<string, Uint8Array>([
    ['alpha.txt', textBytes(600, 1)],
    ['beta/gamma.bin', noiseBytes(40, 2)],
    ['empty.txt', new Uint8Array(0)],
    ['delta/epsilon/zeta.md', textBytes(300, 3)],
    ['eta.dat', noiseBytes(100, 4)],
  ]);
  const base = ourArchive([...sources].map(([name, data]) => ({ name, data, mtimeMs: MTIME })));
  return { bytes: base.bytes, directoryOffset: base.directoryOffset, sources };
});

describeMutationFuzz('archive hostile: mutation fuzz over zip64, a data descriptor and a foreign extra', 3000, 0x64f0, () => {
  const sources = new Map<string, Uint8Array>([
    ['alpha.txt', textBytes(600, 11)],
    ['beta/gamma.bin', noiseBytes(40, 12)],
    ['signed.md', textBytes(300, 13)],
    ['foreign.dat', noiseBytes(100, 14)],
    ['empty.txt', new Uint8Array(0)],
  ]);
  const data = (name: string): Uint8Array => sources.get(name) ?? new Uint8Array(0);
  const built = buildArchive(
    [
      { name: 'alpha.txt', data: data('alpha.txt'), method: 8, zip64: true },
      { name: 'beta/gamma.bin', data: data('beta/gamma.bin'), zip64: true },
      { name: 'signed.md', data: data('signed.md'), method: 8, descriptor: 'signed' },
      { name: 'foreign.dat', data: data('foreign.dat'), extra: unixOwnerExtra() },
      { name: 'empty.txt', data: data('empty.txt'), zip64: true },
    ],
    { zip64End: true },
  );
  return { bytes: built.bytes, directoryOffset: built.directoryOffset, sources };
});
