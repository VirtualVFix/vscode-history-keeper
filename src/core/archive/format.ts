// The record layouts of our write subset (PKWARE APPNOTE 4.3), as bytes. Everything here is little-endian.
import { deflateRawSync } from 'node:zlib';
import { crc32 } from './crc32';
import { EXTRA_TIMESTAMP, FLAG_DESCRIPTOR, FLAG_UTF8, viewOf } from './fields';
import { MAX_NAME_BYTES } from './names';

/** Record signatures, plus our dead marker: a local header signature no zip tool writes. */
export const SIGNATURE = {
  local: 0x04034b50,
  central: 0x02014b50,
  end: 0x06054b50,
  zip64End: 0x06064b50,
  zip64Locator: 0x07064b50,
  dataDescriptor: 0x08074b50,
  dead: 0xadde4b50,
} as const;

/** A dead marker cut after three bytes: `50 4B DE` over the `04` of the local signature. */
const TORN_DEAD_SIGNATURE = 0x04de4b50;

/** Fixed part of a local header. */
export const LOCAL_HEADER_LENGTH = 30;
/** Fixed part of a central record. */
export const CENTRAL_HEADER_LENGTH = 46;
/** An end record without a comment. */
export const END_LENGTH = 22;
/** Our local extra field: the extended timestamp, 4 bytes of header and 5 of data. */
export const LOCAL_EXTRA_LENGTH = 9;

const VERSION_NEEDED = 20;
/** Unix (3) in the high byte, spec 3.0 (30) in the low byte. */
const VERSION_MADE_BY = 0x031e;
/** A regular file with mode 0644 in the high half. */
const FILE_ATTRIBUTES = (0o100644 << 16) >>> 0;
const UINT32_MAX = 0xffffffff;
/** The most records an end record without zip64 can count. */
const MAX_RECORDS = 0xffff;
/** 1980-01-01 00:00:00, the first time DOS can tell. */
const DOS_FIRST = { date: (1 << 5) | 1, time: 0 } as const;
/** 2107-12-31 23:59:58, the last time DOS can tell. */
const DOS_LAST = { date: (127 << 9) | (12 << 5) | 31, time: (23 << 11) | (59 << 5) | 29 } as const;

/** One directory record as read or written. Raw fields are kept so a rewrite copies records it can't read. */
export interface CentralRecord {
  readonly rawName: Uint8Array;
  /** Undefined when the name failed the checks. */
  readonly name: string | undefined;
  readonly flags: number;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  /** Of the local header. */
  readonly offset: number;
  /** The extended timestamp when present, else the DOS time (local). */
  readonly mtimeMs: number;
  readonly versionMadeBy: number;
  readonly externalAttributes: number;
}

/** A file to write. */
export interface NewEntry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly mtimeMs: number;
}

/** An entry as bytes (local header, name, extra, data) with its directory record. */
export interface EncodedEntry {
  readonly bytes: Uint8Array;
  readonly record: CentralRecord;
}

/** Whether the first four bytes of a file start an entry we wrote: a local header, a dead marker or a torn one. */
export function startsEntry(bytes: Uint8Array): boolean {
  if (bytes.length < 4) {
    return false;
  }
  const signature = viewOf(bytes).getUint32(0, true);
  return signature === SIGNATURE.local || signature === SIGNATURE.dead || signature === TORN_DEAD_SIGNATURE;
}

/** A value that must fit a 32-bit field. We never write zip64, so a larger one is a bug in the caller. */
function uint32(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new RangeError(`${what} does not fit a 32-bit zip field: ${value}`);
  }
  return value;
}

function checkedNameLength(rawName: Uint8Array): number {
  if (rawName.length > MAX_NAME_BYTES) {
    throw new RangeError(`A name of ${rawName.length} bytes does not fit a zip record`);
  }
  return rawName.length;
}

/** The bytes one record takes in our directory. */
export function centralRecordLength(record: CentralRecord): number {
  return CENTRAL_HEADER_LENGTH + checkedNameLength(record.rawName) + LOCAL_EXTRA_LENGTH;
}

/** The bytes one record's entry takes in our layout: local header, name, our extra and the compressed data. */
export function localEntryLength(record: CentralRecord): number {
  return LOCAL_HEADER_LENGTH + record.rawName.length + LOCAL_EXTRA_LENGTH + record.compressedSize;
}

/** The whole seconds our extended timestamp stores for a time: clamped to what its 32 bits hold, 0 for no valid time. */
export function timestampSeconds(mtimeMs: number): number {
  return Number.isFinite(mtimeMs) ? Math.min(Math.max(Math.floor(mtimeMs / 1000), 0), UINT32_MAX) : 0;
}

/** The extended timestamp extra field: id, data size 5, flags 1 (modification time), seconds since 1970 in UTC. */
function writeTimestampExtra(view: DataView, at: number, mtimeMs: number): void {
  view.setUint16(at, EXTRA_TIMESTAMP, true);
  view.setUint16(at + 2, 5, true);
  view.setUint8(at + 4, 1);
  view.setUint32(at + 5, timestampSeconds(mtimeMs), true);
}

/** DOS date and time of a time in local time, clamped to 1980-01-01 00:00:00 .. 2107-12-31 23:59:58. */
export function toDosDateTime(ms: number): { readonly date: number; readonly time: number } {
  const date = new Date(ms);
  const year = date.getFullYear();
  // Negated so an invalid date (NaN year) clamps to the first time too.
  if (!(year >= 1980)) {
    return { ...DOS_FIRST };
  }
  if (year > 2107) {
    return { ...DOS_LAST };
  }
  return {
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
  };
}

/** The local time in milliseconds a DOS date and time stand for. */
export function fromDosDateTime(date: number, time: number): number {
  return new Date(
    1980 + (date >> 9),
    ((date >> 5) & 0x0f) - 1,
    date & 0x1f,
    time >> 11,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  ).getTime();
}

/**
 * The fields a local header (from byte 4) and a central record (from byte 6) lay out the same way: version needed,
 * flags, method, DOS time and date, CRC, sizes, name and extra lengths.
 */
function writeSharedFields(view: DataView, at: number, record: CentralRecord, nameLength: number): void {
  const dos = toDosDateTime(record.mtimeMs);
  view.setUint16(at, VERSION_NEEDED, true);
  // Our local headers never have a data descriptor, so neither header may announce one.
  view.setUint16(at + 2, record.flags & ~FLAG_DESCRIPTOR, true);
  view.setUint16(at + 4, record.method, true);
  view.setUint16(at + 6, dos.time, true);
  view.setUint16(at + 8, dos.date, true);
  view.setUint32(at + 10, uint32(record.crc32, 'CRC'), true);
  view.setUint32(at + 14, uint32(record.compressedSize, 'Compressed size'), true);
  view.setUint32(at + 18, uint32(record.size, 'Size'), true);
  view.setUint16(at + 22, nameLength, true);
  view.setUint16(at + 24, LOCAL_EXTRA_LENGTH, true);
}

/** The name and our extra field, which follow the fixed part of both headers. */
function writeNameAndExtra(bytes: Uint8Array, view: DataView, at: number, record: CentralRecord): void {
  bytes.set(record.rawName, at);
  writeTimestampExtra(view, at + record.rawName.length, record.mtimeMs);
}

/** Our local header for a record whose data is copied raw: sizes in the header, no data descriptor, our extra. */
export function encodeLocalHeader(record: CentralRecord): Uint8Array {
  const nameLength = checkedNameLength(record.rawName);
  const bytes = new Uint8Array(LOCAL_HEADER_LENGTH + nameLength + LOCAL_EXTRA_LENGTH);
  const view = viewOf(bytes);
  view.setUint32(0, SIGNATURE.local, true);
  writeSharedFields(view, 4, record, nameLength);
  writeNameAndExtra(bytes, view, LOCAL_HEADER_LENGTH, record);
  return bytes;
}

/** Encodes one entry for writing at `offset`. Deflates (level 6) only when that is smaller than storing. */
export function encodeEntry(entry: NewEntry, offset: number): EncodedEntry {
  const rawName = Uint8Array.from(Buffer.from(entry.name, 'utf8'));
  const deflated = deflateRawSync(entry.data, { level: 6 });
  const method = deflated.length < entry.data.length ? 8 : 0;
  const data: Uint8Array = method === 8 ? deflated : entry.data;
  const record: CentralRecord = {
    rawName,
    name: entry.name,
    flags: FLAG_UTF8,
    method,
    crc32: crc32(entry.data),
    compressedSize: data.length,
    size: entry.data.length,
    offset,
    mtimeMs: entry.mtimeMs,
    versionMadeBy: VERSION_MADE_BY,
    externalAttributes: FILE_ATTRIBUTES,
  };
  const header = encodeLocalHeader(record);
  const bytes = new Uint8Array(header.length + data.length);
  bytes.set(header, 0);
  bytes.set(data, header.length);
  return { bytes, record };
}

/** Writes one central record at `at` and returns its length. */
function writeCentralRecord(bytes: Uint8Array, view: DataView, at: number, record: CentralRecord): number {
  const nameLength = checkedNameLength(record.rawName);
  view.setUint32(at, SIGNATURE.central, true);
  view.setUint16(at + 4, record.versionMadeBy, true);
  writeSharedFields(view, at + 6, record, nameLength);
  // Comment length, disk number and internal attributes stay 0.
  view.setUint32(at + 38, record.externalAttributes >>> 0, true);
  view.setUint32(at + 42, uint32(record.offset, 'Offset'), true);
  writeNameAndExtra(bytes, view, at + CENTRAL_HEADER_LENGTH, record);
  return centralRecordLength(record);
}

/** One central record in our layout, as bytes. */
export function encodeCentralRecord(record: CentralRecord): Uint8Array {
  const bytes = new Uint8Array(centralRecordLength(record));
  writeCentralRecord(bytes, viewOf(bytes), 0, record);
  return bytes;
}

/** An end record without a comment, for `count` records of `directorySize` bytes at `directoryOffset`. */
export function encodeEndRecord(count: number, directorySize: number, directoryOffset: number): Uint8Array {
  if (count > MAX_RECORDS) {
    throw new RangeError(`${count} records do not fit an end record without zip64`);
  }
  const bytes = new Uint8Array(END_LENGTH);
  const view = viewOf(bytes);
  view.setUint32(0, SIGNATURE.end, true);
  // Disk numbers and the comment length stay 0.
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, uint32(directorySize, 'Directory size'), true);
  view.setUint32(16, uint32(directoryOffset, 'Directory offset'), true);
  return bytes;
}

/** The central records in order, then the end record. */
export function encodeDirectory(records: readonly CentralRecord[], directoryOffset: number): Uint8Array {
  const directorySize = records.reduce((sum, record) => sum + centralRecordLength(record), 0);
  const bytes = new Uint8Array(directorySize + END_LENGTH);
  const view = viewOf(bytes);
  let at = 0;
  for (const record of records) {
    at += writeCentralRecord(bytes, view, at, record);
  }
  bytes.set(encodeEndRecord(records.length, directorySize, directoryOffset), at);
  return bytes;
}
