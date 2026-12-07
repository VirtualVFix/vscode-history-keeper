// The record layouts: golden bytes of a two-entry archive (one deflated, one stored) spelled out field by field after
// PKWARE's APPNOTE 4.3.7 (local header), 4.3.12 (central record), 4.3.16 (end record) and the extended timestamp extra
// field (0x5455); the local header written for a raw copy; DOS date and time.
import * as assert from 'node:assert/strict';
import {
  CENTRAL_HEADER_LENGTH,
  encodeDirectory,
  encodeEntry,
  encodeLocalHeader,
  END_LENGTH,
  fromDosDateTime,
  LOCAL_EXTRA_LENGTH,
  LOCAL_HEADER_LENGTH,
  SIGNATURE,
  toDosDateTime,
} from '../../../src/core/archive/format';
import type { CentralRecord, EncodedEntry } from '../../../src/core/archive/format';
import { inflateRawSync } from 'node:zlib';
import { assertBytes, concat, deflate, dosDate, dosTime, localMs, referenceCrc32, u16, u32, u8, utf8 } from './zipBytes';

/** 2026-12-07 10:30:14 local time: an even second, so the DOS time holds it exactly. */
const MTIME = localMs(2026, 12, 7, 10, 30, 14);
const MTIME_SECONDS = Math.floor(MTIME / 1000);
const DOS_TIME = dosTime(10, 30, 14);
const DOS_DATE = dosDate(2026, 12, 7);

/** 300 bytes that deflate to far fewer. */
const TEXT = utf8('history keeper '.repeat(20));
const TEXT_NAME = utf8('notes.txt');
/** Three bytes: their deflate stream is longer than they are, so they are stored. */
const RANDOM3 = Uint8Array.of(0x8f, 0x13, 0xe7);
const RANDOM3_NAME = utf8('bin/x.dat');

/** The extended timestamp extra field we write: header id 0x5455, data size 5, flags 1 (mtime), mtime in seconds. */
function expectedExtra(seconds: number): Uint8Array {
  return concat(
    u16(0x5455), // header id: extended timestamp
    u16(5), // data size
    u8(1), // flags: modification time present
    u32(seconds), // modification time, seconds since 1970 UTC
  );
}

/** Our local file header (APPNOTE 4.3.7), every field from a number. */
function expectedLocalHeader(f: { method: number; crc: number; compressedSize: number; size: number; name: Uint8Array }): Uint8Array {
  return concat(
    u32(0x04034b50), // local file header signature
    u16(20), // version needed to extract: 2.0
    u16(0x0800), // general purpose bit flag: bit 11, UTF-8 name
    u16(f.method), // compression method
    u16(DOS_TIME), // last mod file time
    u16(DOS_DATE), // last mod file date
    u32(f.crc), // crc-32
    u32(f.compressedSize), // compressed size
    u32(f.size), // uncompressed size
    u16(f.name.length), // file name length
    u16(9), // extra field length
    f.name,
    expectedExtra(MTIME_SECONDS),
  );
}

/** Our central directory record (APPNOTE 4.3.12), every field from a number. */
function expectedCentralRecord(f: {
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  name: Uint8Array;
  offset: number;
}): Uint8Array {
  return concat(
    u32(0x02014b50), // central file header signature
    u16(0x031e), // version made by: Unix, spec 3.0
    u16(20), // version needed to extract: 2.0
    u16(0x0800), // general purpose bit flag: UTF-8 name
    u16(f.method), // compression method
    u16(DOS_TIME), // last mod file time
    u16(DOS_DATE), // last mod file date
    u32(f.crc), // crc-32
    u32(f.compressedSize), // compressed size
    u32(f.size), // uncompressed size
    u16(f.name.length), // file name length
    u16(9), // extra field length
    u16(0), // file comment length
    u16(0), // disk number start
    u16(0), // internal file attributes
    u32(0x81a40000), // external file attributes: 0o100644 << 16, a regular file with mode 0644
    u32(f.offset), // relative offset of local header
    f.name,
    expectedExtra(MTIME_SECONDS),
  );
}

/** The end of central directory record (APPNOTE 4.3.16), every field from a number. */
function expectedEndRecord(entries: number, directorySize: number, directoryOffset: number): Uint8Array {
  return concat(
    u32(0x06054b50), // end of central dir signature
    u16(0), // number of this disk
    u16(0), // disk where the central directory starts
    u16(entries), // central directory records on this disk
    u16(entries), // total central directory records
    u32(directorySize), // size of the central directory
    u32(directoryOffset), // offset of the start of the central directory
    u16(0), // comment length
  );
}

describe('archive format: constants', () => {
  it('names the zip signatures and our dead marker', () => {
    assert.deepEqual(
      { ...SIGNATURE },
      {
        local: 0x04034b50,
        central: 0x02014b50,
        end: 0x06054b50,
        zip64End: 0x06064b50,
        zip64Locator: 0x07064b50,
        dataDescriptor: 0x08074b50,
        dead: 0xadde4b50,
      },
    );
  });

  it('gives the fixed record lengths and our local extra length', () => {
    assert.deepEqual(
      [LOCAL_HEADER_LENGTH, CENTRAL_HEADER_LENGTH, END_LENGTH, LOCAL_EXTRA_LENGTH],
      [30, 46, 22, 9],
    );
  });

  it('writes the dead marker as the bytes 50 4B DE AD', () => {
    assertBytes(u32(SIGNATURE.dead), Uint8Array.of(0x50, 0x4b, 0xde, 0xad));
  });
});

describe('archive format: golden bytes of a two-entry archive', () => {
  const deflated = deflate(TEXT);

  /** The archive under test, encoded inside each test so a throwing encoder fails tests, not the whole run. */
  function golden(): { first: EncodedEntry; second: EncodedEntry; directoryOffset: number; directory: Uint8Array } {
    const first = encodeEntry({ name: 'notes.txt', data: TEXT, mtimeMs: MTIME }, 0);
    const second = encodeEntry({ name: 'bin/x.dat', data: RANDOM3, mtimeMs: MTIME }, first.bytes.length);
    const directoryOffset = first.bytes.length + second.bytes.length;
    return { first, second, directoryOffset, directory: encodeDirectory([first.record, second.record], directoryOffset) };
  }

  it('has test data where deflate saves bytes for the text and not for the three bytes', () => {
    assert.ok(deflated.length < TEXT.length);
    assert.ok(deflate(RANDOM3).length >= RANDOM3.length);
  });

  it('encodes the deflated entry as local header, name, extended timestamp, deflate level 6 data', () => {
    const { first } = golden();
    const expected = concat(
      expectedLocalHeader({ method: 8, crc: referenceCrc32(TEXT), compressedSize: deflated.length, size: TEXT.length, name: TEXT_NAME }),
      deflated,
    );
    assertBytes(first.bytes, expected, 'first entry');
  });

  it('stores data whose deflate stream is not smaller, with method 0', () => {
    const { second } = golden();
    const expected = concat(
      expectedLocalHeader({ method: 0, crc: referenceCrc32(RANDOM3), compressedSize: 3, size: 3, name: RANDOM3_NAME }),
      RANDOM3,
    );
    assertBytes(second.bytes, expected, 'second entry');
  });

  it('encodes the central records in order, each pointing at its local header, then the end record', () => {
    const { first, directoryOffset, directory } = golden();
    const records = concat(
      expectedCentralRecord({
        method: 8,
        crc: referenceCrc32(TEXT),
        compressedSize: deflated.length,
        size: TEXT.length,
        name: TEXT_NAME,
        offset: 0,
      }),
      expectedCentralRecord({
        method: 0,
        crc: referenceCrc32(RANDOM3),
        compressedSize: 3,
        size: 3,
        name: RANDOM3_NAME,
        offset: first.bytes.length,
      }),
    );
    const expected = concat(records, expectedEndRecord(2, records.length, directoryOffset));
    assertBytes(directory, expected, 'directory');
  });

  it('gives the first entry 30 + name + 9 + data bytes', () => {
    const { first } = golden();
    assert.equal(first.bytes.length, 30 + TEXT_NAME.length + 9 + deflated.length);
  });

  it('returns the record of the deflated entry with every field', () => {
    const { first } = golden();
    const { rawName, ...rest } = first.record;
    assertBytes(rawName, TEXT_NAME, 'rawName');
    assert.deepEqual(rest, {
      name: 'notes.txt',
      flags: 0x0800,
      method: 8,
      crc32: referenceCrc32(TEXT),
      compressedSize: deflated.length,
      size: TEXT.length,
      offset: 0,
      mtimeMs: MTIME,
      versionMadeBy: 0x031e,
      externalAttributes: 0x81a40000,
    });
  });

  it('returns the record of the stored entry at the offset it was given', () => {
    const { first, second } = golden();
    const { rawName, ...rest } = second.record;
    assertBytes(rawName, RANDOM3_NAME, 'rawName');
    assert.deepEqual(rest, {
      name: 'bin/x.dat',
      flags: 0x0800,
      method: 0,
      crc32: referenceCrc32(RANDOM3),
      compressedSize: 3,
      size: 3,
      offset: first.bytes.length,
      mtimeMs: MTIME,
      versionMadeBy: 0x031e,
      externalAttributes: 0x81a40000,
    });
  });

  it('writes deflate data that inflates back to the source bytes', () => {
    const { first } = golden();
    const data = first.bytes.subarray(30 + TEXT_NAME.length + 9);
    assertBytes(inflateRawSync(data), TEXT, 'inflated');
  });
});

describe('archive format: encodeEntry', () => {
  it('stores empty data with method 0, sizes 0 and CRC 0', () => {
    const encoded = encodeEntry({ name: 'empty.txt', data: new Uint8Array(0), mtimeMs: MTIME }, 0);
    assertBytes(
      encoded.bytes,
      expectedLocalHeader({ method: 0, crc: 0, compressedSize: 0, size: 0, name: utf8('empty.txt') }),
      'empty entry',
    );
  });

  it('writes the UTF-8 byte length of a non-ASCII name', () => {
    const name = 'папка/файл.txt';
    const encoded = encodeEntry({ name, data: RANDOM3, mtimeMs: MTIME }, 0);
    assertBytes(encoded.bytes, concat(expectedLocalHeader({ method: 0, crc: referenceCrc32(RANDOM3), compressedSize: 3, size: 3, name: utf8(name) }), RANDOM3));
    assertBytes(encoded.record.rawName, utf8(name), 'rawName');
  });

  it('writes an NFD name as given, without normalizing it', () => {
    const nfd = 'café.txt';
    assert.notEqual(nfd, nfd.normalize('NFC'), 'the test name must be in NFD');
    const encoded = encodeEntry({ name: nfd, data: RANDOM3, mtimeMs: MTIME }, 0);
    assertBytes(encoded.record.rawName, utf8(nfd), 'rawName');
    assert.equal(encoded.record.name, nfd);
  });

  it('keeps the offset it was given in the record', () => {
    assert.equal(encodeEntry({ name: 'a.txt', data: RANDOM3, mtimeMs: MTIME }, 123456).record.offset, 123456);
  });

  it('writes the extended timestamp in UTC seconds and the DOS time in local time', () => {
    const mtime = localMs(2027, 1, 2, 3, 4, 6);
    const encoded = encodeEntry({ name: 'a', data: new Uint8Array(0), mtimeMs: mtime }, 0);
    const view = new DataView(encoded.bytes.buffer, encoded.bytes.byteOffset, encoded.bytes.byteLength);
    assert.equal(view.getUint16(10, true), dosTime(3, 4, 6), 'DOS time');
    assert.equal(view.getUint16(12, true), dosDate(2027, 1, 2), 'DOS date');
    assert.equal(view.getUint32(30 + 1 + 5, true), Math.floor(mtime / 1000), 'extended timestamp');
  });

  /** The extended timestamp seconds, DOS date and DOS time of an entry named 'a', and its record's mtimeMs. */
  function timesOf(mtimeMs: number): { seconds: number; dosDate: number; dosTime: number; recordMtimeMs: number } {
    const encoded = encodeEntry({ name: 'a', data: new Uint8Array(0), mtimeMs }, 0);
    const view = new DataView(encoded.bytes.buffer, encoded.bytes.byteOffset, encoded.bytes.byteLength);
    return {
      seconds: view.getUint32(30 + 1 + 5, true),
      dosDate: view.getUint16(12, true),
      dosTime: view.getUint16(10, true),
      recordMtimeMs: encoded.record.mtimeMs,
    };
  }

  it('clamps a negative mtime to 0 seconds in the extended timestamp and keeps the given mtimeMs in the record', () => {
    const mtime = -86_400_000 * 365;
    assert.deepEqual(timesOf(mtime), { seconds: 0, dosDate: dosDate(1980, 1, 1), dosTime: 0, recordMtimeMs: mtime });
  });

  it('clamps an mtime of 2^32 seconds or later to 0xFFFFFFFF seconds and keeps the given mtimeMs in the record', () => {
    for (const mtime of [2 ** 32 * 1000, 2 ** 33 * 1000 + 123]) {
      const times = timesOf(mtime);
      assert.deepEqual([times.seconds, times.recordMtimeMs], [0xffffffff, mtime], String(mtime));
    }
  });

  it('writes the last second that fits, 0xFFFFFFFF, as it is', () => {
    assert.equal(timesOf(0xffffffff * 1000 + 999).seconds, 0xffffffff);
  });

  it('writes 0 seconds and the DOS time 1980-01-01 00:00:00 for a NaN mtime, and keeps NaN in the record', () => {
    const times = timesOf(Number.NaN);
    assert.deepEqual([times.seconds, times.dosDate, times.dosTime], [0, dosDate(1980, 1, 1), 0]);
    assert.ok(Number.isNaN(times.recordMtimeMs), `record mtimeMs is ${times.recordMtimeMs}`);
  });

  it('throws for a name of 65536 UTF-8 bytes, one more than a zip record holds', () => {
    assert.throws(() => encodeEntry({ name: 'a'.repeat(0x10000), data: RANDOM3, mtimeMs: MTIME }, 0));
  });

  it('encodes a name of exactly 65535 bytes', () => {
    const encoded = encodeEntry({ name: 'a'.repeat(0xffff), data: RANDOM3, mtimeMs: MTIME }, 0);
    assert.equal(new DataView(encoded.bytes.buffer, encoded.bytes.byteOffset).getUint16(26, true), 0xffff);
  });
});

describe('archive format: encodeDirectory', () => {
  it('writes only an end record for no records', () => {
    assertBytes(encodeDirectory([], 0), expectedEndRecord(0, 0, 0), 'empty directory');
  });

  it('names the directory offset it was given in the end record', () => {
    assertBytes(encodeDirectory([], 4096), expectedEndRecord(0, 0, 4096), 'end record');
  });

  it('throws for 65536 records, one more than an end record without zip64 counts', () => {
    const record = encodeEntry({ name: 'a.txt', data: RANDOM3, mtimeMs: MTIME }, 0).record;
    assert.throws(() => encodeDirectory(new Array<CentralRecord>(0x10000).fill(record), 0));
  });

  it('counts 65535 records in the end record', () => {
    const record = encodeEntry({ name: 'a', data: new Uint8Array(0), mtimeMs: MTIME }, 0).record;
    const directory = encodeDirectory(new Array<CentralRecord>(0xffff).fill(record), 0);
    const end = new DataView(directory.buffer, directory.byteOffset + directory.length - END_LENGTH, END_LENGTH);
    assert.deepEqual([end.getUint16(8, true), end.getUint16(10, true)], [0xffff, 0xffff]);
  });
});

describe('archive format: encodeLocalHeader', () => {
  const record: CentralRecord = {
    rawName: utf8('a.txt'),
    name: 'a.txt',
    flags: 0x0808,
    method: 8,
    crc32: 0x12345678,
    compressedSize: 100,
    size: 300,
    offset: 4096,
    mtimeMs: MTIME,
    versionMadeBy: 0x0314,
    externalAttributes: 0,
  };

  it('clears the data descriptor flag and carries the CRC and sizes of the record', () => {
    assertBytes(
      encodeLocalHeader(record),
      expectedLocalHeader({ method: 8, crc: 0x12345678, compressedSize: 100, size: 300, name: utf8('a.txt') }),
      'local header',
    );
  });

  it('is 30 + name + 9 bytes long', () => {
    assert.equal(encodeLocalHeader(record).length, 30 + 5 + 9);
  });

  it('copies the raw name bytes of a record whose name failed the checks', () => {
    const raw = Uint8Array.of(0x61, 0x01, 0xff);
    const header = encodeLocalHeader({ ...record, rawName: raw, name: undefined, flags: 0x0800, method: 0 });
    assertBytes(header.subarray(30, 33), raw, 'name bytes');
    assert.equal(new DataView(header.buffer, header.byteOffset).getUint16(26, true), 3, 'name length');
  });
});

describe('archive format: DOS date and time', () => {
  it('encodes local 2026-12-07 10:30:14', () => {
    assert.deepEqual(toDosDateTime(MTIME), { date: DOS_DATE, time: DOS_TIME });
  });

  it('drops an odd second to the even second below', () => {
    assert.deepEqual(toDosDateTime(localMs(2026, 12, 7, 10, 30, 15)), { date: DOS_DATE, time: DOS_TIME });
  });

  it('drops milliseconds', () => {
    assert.deepEqual(toDosDateTime(MTIME + 999), { date: DOS_DATE, time: DOS_TIME });
  });

  it('decodes to local time in milliseconds', () => {
    assert.equal(fromDosDateTime(DOS_DATE, DOS_TIME), MTIME);
  });

  for (const [label, time] of [
    ['the start of 1980', localMs(1980, 1, 1, 0, 0, 0)],
    ['a leap day', localMs(2028, 2, 29, 23, 59, 58)],
    ['the last even second of 2107', localMs(2107, 12, 31, 23, 59, 58)],
    ['a summer day', localMs(2026, 7, 15, 12, 0, 0)],
  ] as const) {
    it(`round trips ${label}`, () => {
      const { date, time: dos } = toDosDateTime(time);
      assert.equal(fromDosDateTime(date, dos), time);
    });
  }

  it('round trips to the even second at or below the time', () => {
    const time = localMs(2026, 3, 4, 5, 6, 7) + 500;
    const { date, time: dos } = toDosDateTime(time);
    assert.equal(fromDosDateTime(date, dos), localMs(2026, 3, 4, 5, 6, 6));
  });

  it('clamps a time before 1980 to 1980-01-01 00:00:00', () => {
    assert.deepEqual(toDosDateTime(localMs(1975, 6, 1, 12, 0, 0)), { date: dosDate(1980, 1, 1), time: 0 });
  });

  it('clamps the epoch to 1980-01-01 00:00:00', () => {
    assert.deepEqual(toDosDateTime(0), { date: dosDate(1980, 1, 1), time: 0 });
  });

  it('clamps a time after 2107 to 2107-12-31 23:59:58', () => {
    assert.deepEqual(toDosDateTime(localMs(2200, 1, 1, 0, 0, 0)), { date: dosDate(2107, 12, 31), time: dosTime(23, 59, 58) });
  });
});
