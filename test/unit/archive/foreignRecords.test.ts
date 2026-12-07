// rewriteArchive and records outside our write subset: such a record is copied byte for byte (its local header with its
// extra, its data and its data descriptor; its central record with only the offset changed, in place in a zip64 extra
// when that holds it). Its span is pinned from its own fields, the descriptor by matching CRC and sizes against the
// central record; a span that can't be pinned, or runs past the next record or the directory, makes the rewrite throw
// 'broken' and leave the archive alone. Our own usable entries are still written in our layout. One part runs the zip
// tools on an archive `zip` streamed with a password; a missing tool skips it with a logged reason.
import * as assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { encodeLocalHeader } from '../../../src/core/archive/format';
import { rewriteArchive, type RewritePlan } from '../../../src/core/archive/writer';
import { ARCHIVE, assertBytes, contents, namesOf, openBytes, rejectsWith, reread, type OpenHarness } from './writerHelpers';
import {
  FLAG_DESCRIPTOR,
  FLAG_ENCRYPTED,
  FLAG_UTF8,
  SIG,
  buildArchive,
  concat,
  localHeaderBytes,
  DEFAULT_DOS,
  noiseBytes,
  referenceCrc32,
  textBytes,
  u16,
  u32,
  u64,
  u8,
  unixOwnerExtra,
  utf8,
  zip64Extra,
  type RawEntry,
} from './zipBytes';
import { makeTempDir, removeTempDir, requireTool, runTool } from './zipTools';

// Reading the bytes back, independently of the reader.

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** One central record as it sits in a file. */
interface RawRecord {
  /** The whole record: fixed part, name, extra and comment. */
  readonly bytes: Uint8Array;
  readonly name: string;
  readonly flags: number;
  readonly extraLength: number;
  /** Of the local header: the 32-bit field, or the zip64 extra's value when the field holds 0xFFFFFFFF. */
  readonly offset: number;
  /** Where the offset is stored inside `bytes`, and in how many bytes. */
  readonly offsetAt: number;
  readonly offsetWidth: 4 | 8;
}

/** The central directory of a file that ends with an end record without a comment. */
interface RawDirectory {
  readonly records: readonly RawRecord[];
  readonly directoryOffset: number;
}

/** Where a zip64 extra field's offset value is inside a central record, for a record whose 32-bit offset is 0xFFFFFFFF. */
function zip64OffsetAt(record: Uint8Array, extraAt: number, extraLength: number): number {
  const view = viewOf(record);
  for (let at = extraAt; at + 4 <= extraAt + extraLength; ) {
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    if (id === 0x0001) {
      // APPNOTE 4.5.3: size, compressed size, offset, each present only when its 32-bit field holds the marker.
      const before = [24, 20].filter((field) => view.getUint32(field, true) === 0xffffffff).length;
      return at + 4 + 8 * before;
    }
    at += 4 + size;
  }
  return assert.fail('a record with the offset marker has no zip64 extra field');
}

/** Parses the directory the end record at the very end of `file` names. */
function directoryOf(file: Uint8Array): RawDirectory {
  const view = viewOf(file);
  const end = file.length - 22;
  assert.equal(view.getUint32(end, true), SIG.end, 'an end record without a comment closes the file');
  const count = view.getUint16(end + 10, true);
  const directoryOffset = view.getUint32(end + 16, true);
  const records: RawRecord[] = [];
  let at = directoryOffset;
  for (let i = 0; i < count; i += 1) {
    assert.equal(view.getUint32(at, true), SIG.central, `a central record at ${at}`);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const bytes = file.slice(at, at + 46 + nameLength + extraLength + commentLength);
    const record = viewOf(bytes);
    const offset32 = record.getUint32(42, true);
    const offsetAt = offset32 === 0xffffffff ? zip64OffsetAt(bytes, 46 + nameLength, extraLength) : 42;
    const offsetWidth = offset32 === 0xffffffff ? 8 : 4;
    records.push({
      bytes,
      name: Buffer.from(bytes.subarray(46, 46 + nameLength)).toString('utf8'),
      flags: record.getUint16(8, true),
      extraLength,
      offset: offsetWidth === 8 ? Number(record.getBigUint64(offsetAt, true)) : offset32,
      offsetAt,
      offsetWidth,
    });
    at += bytes.length;
  }
  return { records, directoryOffset };
}

/** The record whose raw name is `name`. */
function recordIn(directory: RawDirectory, name: string): RawRecord {
  const found = directory.records.find((r) => r.name === name);
  assert.ok(found !== undefined, `no central record ${name}`);
  return found;
}

/** Bytes from a record's local header to the next local header or the directory: the fixtures here have no gaps. */
function spanIn(directory: RawDirectory, record: RawRecord): number {
  const next = Math.min(directory.directoryOffset, ...directory.records.map((r) => r.offset).filter((o) => o > record.offset));
  return next - record.offset;
}

/** A central record with its offset zeroed, wherever it is stored. */
function withoutOffset(record: RawRecord): Uint8Array {
  const copy = Uint8Array.from(record.bytes);
  copy.fill(0, record.offsetAt, record.offsetAt + record.offsetWidth);
  return copy;
}

/**
 * Asserts that the record `name` of `before` is in `after` byte for byte: its local header, data and descriptor at the
 * offset its new central record gives, and that central record the same as before apart from the offset. Returns the
 * record before and after.
 */
function assertCopiedVerbatim(before: Uint8Array, after: Uint8Array, name: string): { readonly old: RawRecord; readonly copy: RawRecord } {
  const oldDirectory = directoryOf(before);
  const old = recordIn(oldDirectory, name);
  const span = spanIn(oldDirectory, old);
  const copy = recordIn(directoryOf(after), name);
  assertBytes(
    after.subarray(copy.offset, copy.offset + span),
    before.subarray(old.offset, old.offset + span),
    `${name}: local header, data and data descriptor at its new offset`,
  );
  assert.equal(copy.offsetWidth, old.offsetWidth, `${name}: the offset stays where it was stored`);
  assert.equal(copy.offsetAt, old.offsetAt, `${name}: the offset stays where it was stored`);
  assertBytes(withoutOffset(copy), withoutOffset(old), `${name}: the central record apart from the offset`);
  return { old, copy };
}

/** The archive after the rewrite, as bytes. */
function archiveBytes(h: OpenHarness): Uint8Array {
  const bytes = h.files.get(ARCHIVE);
  assert.ok(bytes !== undefined, 'the archive is there');
  return bytes;
}

/** Asserts the rewrite throws 'broken' and leaves the archive as it was: same bytes, same file, no write, no temp file. */
async function assertRefusedAsBroken(h: OpenHarness, plan: RewritePlan): Promise<void> {
  const before = archiveBytes(h);
  const ino = (await h.files.stamp(ARCHIVE))?.ino;
  const from = h.files.journal.length;
  await rejectsWith(rewriteArchive(h.ctx, h.archive, plan), 'broken');
  assertBytes(h.files.get(ARCHIVE), before, 'the archive is byte for byte as it was');
  assert.equal((await h.files.stamp(ARCHIVE))?.ino, ino, 'the archive is the same file');
  assert.deepEqual(
    h.files.paths().filter((p) => p !== ARCHIVE),
    [],
    'no temp file is left',
  );
  assert.deepEqual(
    h.files.journal.slice(from).filter((e) => e.ino === ino && e.kind !== 'sync'),
    [],
    'nothing is written to the archive',
  );
}

// Fixtures.

/** The name of a hand-built entry, as a string. */
function nameOf(entry: RawEntry): string {
  return typeof entry.name === 'string' ? entry.name : Buffer.from(entry.name).toString('utf8');
}

/** Our usable entry the rewrites drop, first in the file so every record after it moves. */
const DROPPED_NAME = 'src/drop_20261207100000.ts';
const DROPPED: RawEntry = { name: DROPPED_NAME, data: textBytes(200, 1), method: 8 };
/** Our usable entry that stays, last in the file. */
const KEPT: RawEntry = { name: 'src/keep_20261207100100.ts', data: textBytes(150, 2) };
const KEPT_NAME = 'src/keep_20261207100100.ts';

/** Hex of an entry's content, as `contents` gives it. */
function hexOf(entry: RawEntry): string {
  return Buffer.from(entry.data ?? new Uint8Array(0)).toString('hex');
}

/** An archive of DROPPED, the records given, then KEPT; opened for a rewrite. */
async function openWith(...middle: readonly RawEntry[]): Promise<OpenHarness> {
  return openBytes(buildArchive([DROPPED, ...middle, KEPT]).bytes);
}

/** Rewrites dropping DROPPED, and returns the archive bytes before and after. */
async function rewriteDroppingFirst(h: OpenHarness): Promise<{ readonly before: Uint8Array; readonly after: Uint8Array }> {
  const before = archiveBytes(h);
  await rewriteArchive(h.ctx, h.archive, { drop: [DROPPED_NAME] });
  return { before, after: archiveBytes(h) };
}

/** The shapes a data descriptor takes: with or without its signature, 32-bit or 64-bit sizes. */
type DescriptorShape = 'signed32' | 'unsigned32' | 'signed64' | 'unsigned64';

/** A data descriptor of a shape. */
function descriptorBytes(shape: DescriptorShape, crc: number, compressedSize: number, size: number): Uint8Array {
  const signature = shape.startsWith('signed') ? u32(SIG.dataDescriptor) : new Uint8Array(0);
  const sizes = shape.endsWith('64') ? concat(u64(compressedSize), u64(size)) : concat(u32(compressedSize), u32(size));
  return concat(signature, u32(crc), sizes);
}

/**
 * A record outside our subset (method 12, stored as is) with a data descriptor of `shape` after its data. Zero CRC and
 * sizes in the local header; for 64-bit shapes the local header holds 0xFFFFFFFF sizes and a zip64 extra, as `zip`
 * writes when it streams. The central record has the real values in 32-bit fields.
 */
function describedRecord(name: string, data: Uint8Array, shape: DescriptorShape): RawEntry {
  const wide = shape.endsWith('64');
  return {
    name,
    data,
    method: 12,
    flags: FLAG_UTF8 | FLAG_DESCRIPTOR,
    payload: concat(data, descriptorBytes(shape, referenceCrc32(data), data.length, data.length)),
    local: {
      versionNeeded: wide ? 45 : 20,
      crc32: 0,
      compressedSize: wide ? 0xffffffff : 0,
      size: wide ? 0xffffffff : 0,
      extra: wide ? zip64Extra([data.length, data.length]) : new Uint8Array(0),
    },
    central: { compressedSize: data.length },
  };
}

/** A ZipCrypto record (flag bit 0) with a signed data descriptor: a 12-byte encryption header and ciphertext as data. */
const ZIPCRYPTO: RawEntry = (() => {
  const data = textBytes(90, 3);
  return {
    name: 'private/token_20261207100200.env',
    data,
    payload: noiseBytes(12 + data.length, 4),
    flags: FLAG_UTF8 | FLAG_ENCRYPTED,
    descriptor: 'signed',
  };
})();
const ZIPCRYPTO_NAME = 'private/token_20261207100200.env';

describe('archive writer: rewriteArchive copies an encrypted record with a data descriptor', () => {
  it('keeps its local header, data and descriptor bytes and its central record apart from the offset', async () => {
    const h = await openWith(ZIPCRYPTO);
    assert.deepEqual(
      h.archive.skipped.map((s) => s.reason),
      ['encrypted'],
      'the fixture is skipped as encrypted',
    );
    const { before, after } = await rewriteDroppingFirst(h);
    const { old, copy } = assertCopiedVerbatim(before, after, ZIPCRYPTO_NAME);
    assert.ok(copy.offset < old.offset, 'the record moved up into the dropped entry');
  });

  it('still lists it as skipped for encryption after the rewrite', async () => {
    const h = await openWith(ZIPCRYPTO);
    await rewriteDroppingFirst(h);
    assert.deepEqual((await reread(h.files)).skipped, [{ rawName: ZIPCRYPTO_NAME, reason: 'encrypted' }]);
  });
});

describe('archive writer: rewriteArchive copies a record the zip tool streamed with a password', () => {
  const PASSWORD = 'secret';
  /** What `zip` reads from stdin: the entry `-`, encrypted, with a zip64 data descriptor. */
  const STREAMED = textBytes(300, 5);
  let dir = '';
  let original: Uint8Array = new Uint8Array(0);

  before(function () {
    requireTool(this, 'zip');
    dir = makeTempDir();
    writeFileSync(path.join(dir, 'first.txt'), 'the first file, dropped by the rewrite\n');
    // To stdout, so `zip` can't seek back: every entry gets a data descriptor, and `-` is read from stdin.
    const run = runTool('zip', ['-q', '-e', '-P', PASSWORD, '-', 'first.txt', '-'], { cwd: dir, input: STREAMED });
    assert.equal(run.status, 0, run.stderr);
    original = Uint8Array.from(run.stdout);
  });

  after(() => {
    if (dir !== '') {
      removeTempDir(dir);
    }
  });

  /** Writes bytes to a file in the temp folder for a tool to read. */
  function fileOf(name: string, bytes: Uint8Array): string {
    const file = path.join(dir, name);
    writeFileSync(file, bytes);
    return file;
  }

  /** The archive after a rewrite that drops `first.txt`, so the streamed record moves to the start. */
  async function rewritten(): Promise<Uint8Array> {
    const h = await openBytes(original);
    await rewriteArchive(h.ctx, h.archive, { drop: ['first.txt'] });
    return archiveBytes(h);
  }

  it('is encrypted with a data descriptor as the tool wrote it', () => {
    const streamed = recordIn(directoryOf(original), '-');
    assert.equal(streamed.flags & (FLAG_ENCRYPTED | FLAG_DESCRIPTOR), FLAG_ENCRYPTED | FLAG_DESCRIPTOR, 'flag bits 0 and 3');
  });

  it('keeps the streamed record byte for byte when the entry before it is dropped', async () => {
    const after = await rewritten();
    const { copy } = assertCopiedVerbatim(original, after, '-');
    assert.equal(copy.offset, 0, 'the record moved to the start');
    assert.deepEqual(
      directoryOf(after).records.map((r) => r.name),
      ['-'],
    );
  });

  it('gives an archive unzip -t accepts with the password, as it accepted the original', async function () {
    requireTool(this, 'unzip');
    const before = runTool('unzip', ['-t', '-P', PASSWORD, fileOf('before.zip', original)]);
    assert.equal(before.status, 0, `the original: ${before.stdout.toString('utf8')}${before.stderr}`);
    const after = runTool('unzip', ['-t', '-P', PASSWORD, fileOf('after.zip', await rewritten())]);
    assert.equal(after.status, 0, `the rewrite: ${after.stdout.toString('utf8')}${after.stderr}`);
  });

  it('gives an archive 7z t accepts with the password, as it accepted the original', async function () {
    requireTool(this, '7z');
    const before = runTool('7z', ['t', `-p${PASSWORD}`, fileOf('before-7z.zip', original)]);
    assert.equal(before.status, 0, `the original: ${before.stdout.toString('utf8')}${before.stderr}`);
    const after = runTool('7z', ['t', `-p${PASSWORD}`, fileOf('after-7z.zip', await rewritten())]);
    assert.equal(after.status, 0, `the rewrite: ${after.stdout.toString('utf8')}${after.stderr}`);
  });
});

describe('archive writer: rewriteArchive copies an AES-encrypted record', () => {
  /** The AES extra field (0x9901): vendor version 2, vendor "AE", strength 3 (256-bit), actual method 8. */
  const AES_EXTRA = concat(u16(0x9901), u16(7), u16(2), utf8('AE'), u8(3), u16(8));
  const data = textBytes(120, 6);
  const AES: RawEntry = {
    name: 'private/aes_20261207100300.bin',
    data,
    method: 99,
    flags: FLAG_UTF8 | FLAG_ENCRYPTED,
    extra: AES_EXTRA,
    // Salt (16 bytes for strength 3), password check (2), ciphertext, authentication code (10).
    payload: noiseBytes(16 + 2 + data.length + 10, 7),
    // The AE-2 vendor version leaves the CRC out.
    local: { crc32: 0 },
    central: { crc32: 0 },
  };

  it('keeps its local header with the 0x9901 extra, its data and its central extra byte for byte', async () => {
    const h = await openWith(AES);
    const { before, after } = await rewriteDroppingFirst(h);
    const { copy } = assertCopiedVerbatim(before, after, nameOf(AES));
    const nameLength = utf8(nameOf(AES)).length;
    assertBytes(after.subarray(copy.offset + 30 + nameLength, copy.offset + 30 + nameLength + AES_EXTRA.length), AES_EXTRA, 'the local extra');
    assertBytes(copy.bytes.subarray(46 + nameLength, 46 + nameLength + copy.extraLength), AES_EXTRA, 'the central extra');
  });

  it('still lists it as skipped for encryption after the rewrite', async () => {
    const h = await openWith(AES);
    await rewriteDroppingFirst(h);
    assert.deepEqual((await reread(h.files)).skipped, [{ rawName: nameOf(AES), reason: 'encrypted' }]);
  });
});

describe('archive writer: rewriteArchive copies a record without the UTF-8 flag', () => {
  const NAME = 'notes/cafe_20261207100400.txt';
  const UNICODE_NAME = 'notes/café_20261207100400.txt';
  /** The Unicode path extra field (0x7075): version 1, CRC-32 of the header's name, the UTF-8 name. */
  const UNICODE_EXTRA = concat(u16(0x7075), u16(1 + 4 + utf8(UNICODE_NAME).length), u8(1), u32(referenceCrc32(utf8(NAME))), utf8(UNICODE_NAME));
  const PLAIN: RawEntry = { name: NAME, data: textBytes(80, 8), flags: 0, extra: UNICODE_EXTRA };

  it('keeps the Unicode path extra in its local header and its central record', async () => {
    const h = await openWith(PLAIN);
    assert.ok(namesOf(h.archive).includes(NAME), 'the fixture is a usable entry');
    const { before, after } = await rewriteDroppingFirst(h);
    const { copy } = assertCopiedVerbatim(before, after, NAME);
    const nameLength = utf8(NAME).length;
    assertBytes(after.subarray(copy.offset + 30 + nameLength, copy.offset + 30 + nameLength + UNICODE_EXTRA.length), UNICODE_EXTRA, 'the local extra');
    assertBytes(copy.bytes.subarray(46 + nameLength, 46 + nameLength + copy.extraLength), UNICODE_EXTRA, 'the central extra');
  });

  it('still reads it under its header name with the same bytes after the rewrite', async () => {
    const h = await openWith(PLAIN);
    await rewriteDroppingFirst(h);
    assert.deepEqual(await contents(h.files), { [NAME]: hexOf(PLAIN), [KEPT_NAME]: hexOf(KEPT) });
  });
});

describe('archive writer: rewriteArchive pins a data descriptor of every shape', () => {
  for (const [shape, length] of [
    ['signed32', 16],
    ['unsigned32', 12],
    ['signed64', 24],
    ['unsigned64', 20],
  ] as const) {
    it(`copies a record with a ${length}-byte ${shape} descriptor exactly`, async () => {
      const record = describedRecord(`bin/${shape}_20261207100500.bin`, noiseBytes(64, 9), shape);
      const h = await openWith(record);
      const { before, after } = await rewriteDroppingFirst(h);
      const { copy } = assertCopiedVerbatim(before, after, nameOf(record));
      const descriptorAt = copy.offset + spanIn(directoryOf(before), recordIn(directoryOf(before), nameOf(record))) - length;
      assertBytes(
        after.subarray(descriptorAt, descriptorAt + length),
        descriptorBytes(shape, referenceCrc32(record.data ?? new Uint8Array(0)), 64, 64),
        'the descriptor ends the copied span',
      );
    });
  }
});

describe('archive writer: rewriteArchive throws broken for a span it cannot pin', () => {
  const data = noiseBytes(48, 10);
  const name = 'bin/unpinned_20261207100600.bin';
  const signed = describedRecord(name, data, 'signed32');

  for (const [label, record] of [
    ['its CRC differs from the central record', { ...signed, central: { compressedSize: data.length, crc32: (referenceCrc32(data) ^ 0x5a5a5a5a) >>> 0 } }],
    ['its size differs from the central record', { ...signed, central: { compressedSize: data.length, size: data.length + 1 } }],
    ['the compressed size puts it a byte early', { ...signed, central: { compressedSize: data.length - 1 } }],
    ['there is none after the data', { ...signed, payload: data }],
  ] as const satisfies readonly (readonly [string, RawEntry])[]) {
    it(`throws broken and leaves the archive alone when the descriptor can't be matched: ${label}`, async () => {
      await assertRefusedAsBroken(await openWith(record), { drop: [DROPPED_NAME] });
    });
  }

  it('throws broken and leaves the archive alone for the last record when there is no descriptor before the directory', async () => {
    const h = await openBytes(buildArchive([DROPPED, KEPT, { ...signed, payload: data }]).bytes);
    await assertRefusedAsBroken(h, { drop: [DROPPED_NAME] });
  });

  it('throws broken and leaves the archive alone for a rewrite that drops nothing', async () => {
    await assertRefusedAsBroken(await openWith({ ...signed, payload: data }), {});
  });
});

describe('archive writer: rewriteArchive throws broken for a span past the next record or the directory', () => {
  it('throws broken when a record with a descriptor holds the next record inside its data', async () => {
    const innerName = 'src/inner_20261207100700.ts';
    const innerData = textBytes(40, 11);
    const innerLocal = concat(
      localHeaderBytes({
        signature: SIG.local,
        versionNeeded: 20,
        flags: FLAG_UTF8,
        method: 0,
        dosTime: DEFAULT_DOS.time,
        dosDate: DEFAULT_DOS.date,
        crc32: referenceCrc32(innerData),
        compressedSize: innerData.length,
        size: innerData.length,
        name: utf8(innerName),
        extra: new Uint8Array(0),
      }),
      innerData,
    );
    const lead = noiseBytes(8, 12);
    const outer = describedRecord('bin/outer_20261207100700.bin', concat(lead, innerLocal, noiseBytes(8, 13)), 'signed32');
    const outerAt = buildArchive([DROPPED, outer]).offsets[1] ?? -1;
    const innerAt = outerAt + 30 + utf8(nameOf(outer)).length + lead.length;
    const inner: RawEntry = { name: innerName, data: innerData, recordOnly: true, central: { offset: innerAt } };
    const h = await openBytes(buildArchive([DROPPED, outer, inner, KEPT]).bytes);
    assert.ok(namesOf(h.archive).includes(innerName), 'the record inside is a usable entry of its own');
    await assertRefusedAsBroken(h, { drop: [DROPPED_NAME] });
  });

  it('throws broken when the only descriptor that matches is the start of the directory', async () => {
    // The directory starts with KEPT's record: signature 0x02014b50, then made by 40 and needed 0 (40 as a uint32),
    // then flags 0x0800 and method 0 (2048). Read as an unsigned 32-bit descriptor, those 12 bytes match the last
    // record's CRC and sizes, so its span would end inside the directory.
    const payload = noiseBytes(40, 14);
    const last: RawEntry = {
      name: 'bin/last_20261207100800.bin',
      data: payload,
      method: 12,
      flags: FLAG_UTF8 | FLAG_DESCRIPTOR,
      local: { crc32: 0, compressedSize: 0, size: 0 },
      central: { crc32: SIG.central, compressedSize: 40, size: 0x0800 },
    };
    const first: RawEntry = { ...KEPT, versionMadeBy: 40, central: { versionNeeded: 0 } };
    const h = await openBytes(buildArchive([first, DROPPED, last]).bytes);
    await assertRefusedAsBroken(h, { drop: [DROPPED_NAME] });
  });
});

describe('archive writer: rewriteArchive throws broken for a record whose local header is missing or disagrees', () => {
  // These replace the earlier rule that left such a record out of the rewrite.
  for (const [label, record] of [
    ['a usable entry whose local header is a dead marker', { name: 'src/gone_20261207100900.ts', data: textBytes(60, 15), local: { signature: SIG.dead } }],
    ['a usable entry whose local header names another file', { name: 'src/name_20261207100900.ts', data: textBytes(60, 16), local: { name: utf8('src/nome_20261207100900.ts') } }],
    ['a usable entry whose local header has another method', { name: 'src/meth_20261207100900.ts', data: textBytes(60, 17), local: { method: 8 } }],
    ['a record outside our subset whose local header is a dead marker', { name: 'bin/gone_20261207100900.bin', data: noiseBytes(60, 18), method: 12, local: { signature: SIG.dead } }],
  ] as const satisfies readonly (readonly [string, RawEntry])[]) {
    it(`throws broken and leaves the archive alone for ${label}`, async () => {
      await assertRefusedAsBroken(await openWith(record), { drop: [DROPPED_NAME] });
    });
  }
});

describe('archive writer: rewriteArchive moves a zip64 offset in place', () => {
  const ZIP64: RawEntry = { name: 'bin/wide_20261207101000.bin', data: noiseBytes(70, 19), method: 12, zip64: true };

  it("rewrites the offset in the record's zip64 extra and keeps everything else of the record", async () => {
    const h = await openWith(ZIP64);
    const { before, after } = await rewriteDroppingFirst(h);
    const { old, copy } = assertCopiedVerbatim(before, after, nameOf(ZIP64));
    assert.equal(old.offsetWidth, 8, 'the fixture keeps its offset in a zip64 extra');
    assert.equal(viewOf(copy.bytes).getUint32(42, true), 0xffffffff, 'the 32-bit offset field still holds the marker');
    assert.ok(copy.offset < old.offset, 'the zip64 extra holds the new, lower offset');
  });

  it('still lists it as skipped for its method after the rewrite', async () => {
    const h = await openWith(ZIP64);
    assert.deepEqual(h.archive.skipped, [{ rawName: nameOf(ZIP64), reason: 'method' }]);
    await rewriteDroppingFirst(h);
    assert.deepEqual((await reread(h.files)).skipped, [{ rawName: nameOf(ZIP64), reason: 'method' }]);
  });
});

describe('archive writer: rewriteArchive copies a record with a bad name', () => {
  const EVIL: RawEntry = { name: '../evil.txt', data: textBytes(30, 20), extra: unixOwnerExtra() };

  it('copies it byte for byte', async () => {
    const h = await openWith(EVIL);
    const { before, after } = await rewriteDroppingFirst(h);
    assertCopiedVerbatim(before, after, '../evil.txt');
  });

  it('still skips it for its name and keeps it out of the entries', async () => {
    const h = await openWith(EVIL);
    await rewriteDroppingFirst(h);
    const disk = await reread(h.files);
    assert.deepEqual(disk.skipped, [{ rawName: '../evil.txt', reason: 'name' }]);
    assert.deepEqual(namesOf(disk), [KEPT_NAME]);
  });
});

describe('archive writer: rewriteArchive with our entries and copied records together', () => {
  /** Our usable entry in another tool's layout: a foreign extra field, which a rewrite puts in our layout. */
  const OTHER_LAYOUT: RawEntry = { name: 'src/other_20261207101100.ts', data: textBytes(110, 21), method: 8, extra: unixOwnerExtra() };

  it('writes our usable entries in our layout and copies the foreign record as it was', async () => {
    const h = await openWith(OTHER_LAYOUT, ZIPCRYPTO);
    const { before, after } = await rewriteDroppingFirst(h);
    assertCopiedVerbatim(before, after, ZIPCRYPTO_NAME);
    const disk = await reread(h.files);
    for (const name of [nameOf(OTHER_LAYOUT), KEPT_NAME]) {
      const record = disk.records.find((r) => r.name === name);
      assert.ok(record !== undefined, `${name} is in the directory`);
      const header = encodeLocalHeader(record);
      assertBytes(after.subarray(record.offset, record.offset + header.length), header, `${name}: our local header`);
      assert.equal(recordIn(directoryOf(after), name).extraLength, 9, `${name}: our extra field alone in the central record`);
    }
    assert.deepEqual(await contents(h.files), { [nameOf(OTHER_LAYOUT)]: hexOf(OTHER_LAYOUT), [KEPT_NAME]: hexOf(KEPT) });
  });

  // The reader's rule: any record with flag bit 3 makes the archive not appendable, and a verbatim copy keeps the bit.
  it('stays not appendable while a copied record with a data descriptor is in it', async () => {
    const h = await openWith(OTHER_LAYOUT, ZIPCRYPTO);
    await rewriteDroppingFirst(h);
    const disk = await reread(h.files);
    assert.equal(disk.appendable, false);
    assert.equal(disk.fileSize, disk.directoryOffset + disk.directorySize + 22, 'the directory and end record still close the file');
  });

  it('is appendable once the rewrite drops the last record with a data descriptor', async () => {
    const h = await openWith(OTHER_LAYOUT, ZIPCRYPTO);
    await rewriteArchive(h.ctx, h.archive, { drop: [ZIPCRYPTO_NAME] });
    assert.equal((await reread(h.files)).appendable, true);
  });
});
