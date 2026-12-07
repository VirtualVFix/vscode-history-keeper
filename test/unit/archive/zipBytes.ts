// Hand-built zip bytes for the codec tests. Every field is written from a number, so a test can build archives our
// writer never makes (zip64, data descriptors, hostile records) and spell out golden bytes field by field against
// PKWARE's APPNOTE. Imports no codec module, so it is an independent oracle. Not a test file.
import * as assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { ARCHIVE_TUNABLES, ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveErrorKind, ArchiveHandle } from '../../../src/core/archive/ports';
import { MemoryArchiveFiles } from './memoryFiles';

/** Where the codec tests put their archive in the in-memory port. */
export const ARCHIVE_PATH = '/store/history-2026-12.zip';

/** The reader caps of the defaults, in the shape `readArchive` takes. */
export const DEFAULT_CAPS = {
  maxDirectoryBytes: ARCHIVE_TUNABLES.readMaxDirectoryBytes,
  maxEntries: ARCHIVE_TUNABLES.readMaxEntries,
  maxEntryBytes: ARCHIVE_TUNABLES.readMaxEntryBytes,
} as const;

/** Signatures from APPNOTE 4.3, plus our dead marker. */
export const SIG = {
  local: 0x04034b50,
  central: 0x02014b50,
  end: 0x06054b50,
  zip64End: 0x06064b50,
  zip64Locator: 0x07064b50,
  dataDescriptor: 0x08074b50,
  dead: 0xadde4b50,
} as const;

/** Our version made by: Unix (3), spec 3.0 (30). */
export const MADE_BY_UNIX = 0x031e;
/** A regular file with mode 0644, in the high half of the external attributes. */
export const REGULAR_FILE_ATTRIBUTES = (0o100644 << 16) >>> 0;
/** A symbolic link with mode 0777, in the high half of the external attributes. */
export const SYMLINK_ATTRIBUTES = (0o120777 << 16) >>> 0;
/** General purpose flag bit 11: the name is UTF-8. */
export const FLAG_UTF8 = 0x0800;
/** General purpose flag bit 3: sizes and CRC follow the data in a data descriptor. */
export const FLAG_DESCRIPTOR = 0x0008;
/** General purpose flag bit 0: encrypted. */
export const FLAG_ENCRYPTED = 0x0001;

// Field writers.

/** One byte. */
export function u8(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new RangeError(`u8 out of range: ${value}`);
  }
  return Uint8Array.of(value);
}

/** A little-endian uint16. */
export function u16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`u16 out of range: ${value}`);
  }
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

/** A little-endian uint32. */
export function u32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`u32 out of range: ${value}`);
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

/** A little-endian uint64. */
export function u64(value: number | bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
}

/** The parts one after another. */
export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** UTF-8 bytes of a string, as given (no normalization). */
export function utf8(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, 'utf8'));
}

/** Raw deflate at level 6, as a plain Uint8Array. */
export function deflate(data: Uint8Array): Uint8Array {
  return Uint8Array.from(deflateRawSync(data, { level: 6 }));
}

/** DOS time field (APPNOTE 4.4.6): hours, minutes, seconds / 2. */
export function dosTime(hours: number, minutes: number, seconds: number): number {
  return (hours << 11) | (minutes << 5) | (seconds >> 1);
}

/** DOS date field (APPNOTE 4.4.6): years since 1980, month 1-12, day 1-31. */
export function dosDate(year: number, month: number, day: number): number {
  return ((year - 1980) << 9) | (month << 5) | day;
}

/** The DOS date and time the raw builder uses by default: 2026-12-07 10:30:14. */
export const DEFAULT_DOS = { date: dosDate(2026, 12, 7), time: dosTime(10, 30, 14) } as const;

/** Local time in milliseconds, month 1-12. */
export function localMs(year: number, month: number, day: number, hours = 0, minutes = 0, seconds = 0): number {
  return new Date(year, month - 1, day, hours, minutes, seconds).getTime();
}

/**
 * CRC-32 as the tests' oracle, computed bit by bit with the reflected polynomial 0xEDB88320 and no table, so it shares
 * no algorithm with the product's table-driven one.
 */
export function referenceCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Extra fields.

/** Extended timestamp extra field (0x5455) with the modification time only: flags 1, uint32 seconds. */
export function extendedTimestamp(seconds: number): Uint8Array {
  return concat(u16(0x5455), u16(5), u8(1), u32(seconds));
}

/** Zip64 extended information extra field (0x0001) with these uint64 values, in APPNOTE 4.5.3 order. */
export function zip64Extra(values: readonly (number | bigint)[]): Uint8Array {
  return concat(u16(0x0001), u16(8 * values.length), ...values.map((v) => u64(v)));
}

/** A foreign extra field: the Unix UID/GID field (0x7875), version 1, 4-byte ids. */
export function unixOwnerExtra(uid = 501, gid = 20): Uint8Array {
  return concat(u16(0x7875), u16(11), u8(1), u8(4), u32(uid), u8(4), u32(gid));
}

// Records.

/** Fields of a local file header, APPNOTE 4.3.7. */
export interface LocalHeaderFields {
  readonly signature: number;
  readonly versionNeeded: number;
  readonly flags: number;
  readonly method: number;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly name: Uint8Array;
  readonly extra: Uint8Array;
  /** Overrides the length written for `name`. */
  readonly nameLength?: number;
  /** Overrides the length written for `extra`. */
  readonly extraLength?: number;
}

/** A local file header from its fields. */
export function localHeaderBytes(f: LocalHeaderFields): Uint8Array {
  return concat(
    u32(f.signature),
    u16(f.versionNeeded),
    u16(f.flags),
    u16(f.method),
    u16(f.dosTime),
    u16(f.dosDate),
    u32(f.crc32),
    u32(f.compressedSize),
    u32(f.size),
    u16(f.nameLength ?? f.name.length),
    u16(f.extraLength ?? f.extra.length),
    f.name,
    f.extra,
  );
}

/** Fields of a central directory record, APPNOTE 4.3.12. */
export interface CentralRecordFields {
  readonly signature: number;
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly flags: number;
  readonly method: number;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly name: Uint8Array;
  readonly extra: Uint8Array;
  readonly comment: Uint8Array;
  readonly diskStart: number;
  readonly internalAttributes: number;
  readonly externalAttributes: number;
  readonly offset: number;
}

/** A central directory record from its fields. */
export function centralRecordBytes(f: CentralRecordFields): Uint8Array {
  return concat(
    u32(f.signature),
    u16(f.versionMadeBy),
    u16(f.versionNeeded),
    u16(f.flags),
    u16(f.method),
    u16(f.dosTime),
    u16(f.dosDate),
    u32(f.crc32),
    u32(f.compressedSize),
    u32(f.size),
    u16(f.name.length),
    u16(f.extra.length),
    u16(f.comment.length),
    u16(f.diskStart),
    u16(f.internalAttributes),
    u32(f.externalAttributes),
    u32(f.offset),
    f.name,
    f.extra,
    f.comment,
  );
}

/** Fields of the end of central directory record, APPNOTE 4.3.16. */
export interface EndRecordFields {
  readonly disk: number;
  readonly directoryDisk: number;
  readonly entriesOnDisk: number;
  readonly entries: number;
  readonly directorySize: number;
  readonly directoryOffset: number;
  readonly comment: Uint8Array;
}

/** An end of central directory record from its fields. */
export function endRecordBytes(f: EndRecordFields): Uint8Array {
  return concat(
    u32(SIG.end),
    u16(f.disk),
    u16(f.directoryDisk),
    u16(f.entriesOnDisk),
    u16(f.entries),
    u32(f.directorySize),
    u32(f.directoryOffset),
    u16(f.comment.length),
    f.comment,
  );
}

/** Fields of the zip64 end of central directory record (version 1), APPNOTE 4.3.14. */
export interface Zip64EndFields {
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly disk: number;
  readonly directoryDisk: number;
  readonly entriesOnDisk: number | bigint;
  readonly entries: number | bigint;
  readonly directorySize: number | bigint;
  readonly directoryOffset: number | bigint;
}

/** A zip64 end of central directory record: 56 bytes. */
export function zip64EndBytes(f: Zip64EndFields): Uint8Array {
  return concat(
    u32(SIG.zip64End),
    u64(44),
    u16(f.versionMadeBy),
    u16(f.versionNeeded),
    u32(f.disk),
    u32(f.directoryDisk),
    u64(f.entriesOnDisk),
    u64(f.entries),
    u64(f.directorySize),
    u64(f.directoryOffset),
  );
}

/** A zip64 end of central directory locator, APPNOTE 4.3.15: 20 bytes. */
export function zip64LocatorBytes(zip64EndOffset: number, disk = 0, totalDisks = 1): Uint8Array {
  return concat(u32(SIG.zip64Locator), u32(disk), u64(zip64EndOffset), u32(totalDisks));
}

// A whole archive.

/** One entry for `buildArchive`. The defaults give a stored entry in our write subset, without an extra field. */
export interface RawEntry {
  readonly name: string | Uint8Array;
  /** The content. Default empty. */
  readonly data?: Uint8Array;
  /** 0 stores, 8 deflates `data` at level 6; any other value stores `data` as is under that method number. */
  readonly method?: number;
  /** The bytes after the local header, instead of the encoded `data`. Sizes still come from `data` unless overridden. */
  readonly payload?: Uint8Array;
  /** Default `FLAG_UTF8`. */
  readonly flags?: number;
  /** Default `MADE_BY_UNIX`. */
  readonly versionMadeBy?: number;
  /** Default `REGULAR_FILE_ATTRIBUTES`. */
  readonly externalAttributes?: number;
  /** Extra field bytes in both headers. Default none. */
  readonly extra?: Uint8Array;
  /** Sets flag bit 3, zeros CRC and sizes in the local header and writes a data descriptor after the data. */
  readonly descriptor?: 'signed' | 'unsigned' | 'zip64';
  /** 0xFFFFFFFF in both headers' sizes and the record's offset, the real values in zip64 extra fields. */
  readonly zip64?: boolean;
  /** Overrides of the local header alone, applied last. */
  readonly local?: Partial<LocalHeaderFields>;
  /** Overrides of the central record alone, applied last. */
  readonly central?: Partial<CentralRecordFields>;
  /** False: the entry's bytes are in the file, but it has no central record (a dead gap). Default true. */
  readonly inDirectory?: boolean;
  /** True: only a central record, no bytes in the file; give its offset in `central.offset`. */
  readonly recordOnly?: boolean;
}

/** Options for the archive around the entries. */
export interface BuildOptions {
  /** Bytes before the first entry. */
  readonly prefix?: Uint8Array;
  /** Bytes between the directory and the end record (or the zip64 end record). */
  readonly gap?: Uint8Array;
  /** Writes a zip64 end record and locator, with 0xFFFF and 0xFFFFFFFF in the end record. */
  readonly zip64End?: boolean;
  /** Overrides of the end record. */
  readonly end?: Partial<EndRecordFields>;
  /** Overrides of the zip64 end record. */
  readonly zip64EndFields?: Partial<Zip64EndFields>;
}

/** What `buildArchive` made, with the positions a test needs to build a variant. */
export interface BuiltArchive {
  readonly bytes: Uint8Array;
  /** Local header offset of each entry, in the order given (`recordOnly` entries: their record's offset). */
  readonly offsets: readonly number[];
  /** Length of each entry's bytes in the file: header, payload and descriptor. */
  readonly spans: readonly number[];
  readonly directoryOffset: number;
  readonly directorySize: number;
  /** Where the end record starts. */
  readonly endOffset: number;
}

/** Builds an archive from raw entries: prefix, entries, directory, optional gap, zip64 end records, end record. */
export function buildArchive(entries: readonly RawEntry[], options: BuildOptions = {}): BuiltArchive {
  const parts: Uint8Array[] = [];
  const records: Uint8Array[] = [];
  const offsets: number[] = [];
  const spans: number[] = [];
  const prefix = options.prefix ?? new Uint8Array(0);
  parts.push(prefix);
  let offset = prefix.length;
  for (const entry of entries) {
    const name = typeof entry.name === 'string' ? utf8(entry.name) : entry.name;
    const data = entry.data ?? new Uint8Array(0);
    const method = entry.method ?? 0;
    const payload = entry.payload ?? (method === 8 ? deflate(data) : data);
    const crc = referenceCrc32(data);
    const flags = (entry.flags ?? FLAG_UTF8) | (entry.descriptor === undefined ? 0 : FLAG_DESCRIPTOR);
    const extra = entry.extra ?? new Uint8Array(0);
    const zip64 = entry.zip64 === true;
    const entryOffset = entry.recordOnly === true ? (entry.central?.offset ?? 0) : offset;
    const local = localHeaderBytes({
      signature: SIG.local,
      versionNeeded: zip64 || entry.descriptor === 'zip64' ? 45 : 20,
      flags,
      method,
      dosTime: DEFAULT_DOS.time,
      dosDate: DEFAULT_DOS.date,
      crc32: entry.descriptor === undefined ? crc : 0,
      compressedSize: zip64 ? 0xffffffff : entry.descriptor === undefined ? payload.length : 0,
      size: zip64 ? 0xffffffff : entry.descriptor === undefined ? data.length : 0,
      name,
      extra: zip64 ? concat(zip64Extra([data.length, payload.length]), extra) : extra,
      ...entry.local,
    });
    let descriptor: Uint8Array = new Uint8Array(0);
    if (entry.descriptor === 'signed') {
      descriptor = concat(u32(SIG.dataDescriptor), u32(crc), u32(payload.length), u32(data.length));
    } else if (entry.descriptor === 'unsigned') {
      descriptor = concat(u32(crc), u32(payload.length), u32(data.length));
    } else if (entry.descriptor === 'zip64') {
      descriptor = concat(u32(SIG.dataDescriptor), u32(crc), u64(payload.length), u64(data.length));
    }
    if (entry.recordOnly !== true) {
      parts.push(local, payload, descriptor);
      offset += local.length + payload.length + descriptor.length;
    }
    offsets.push(entryOffset);
    spans.push(entry.recordOnly === true ? 0 : local.length + payload.length + descriptor.length);
    if (entry.inDirectory === false) {
      continue;
    }
    records.push(
      centralRecordBytes({
        signature: SIG.central,
        versionMadeBy: entry.versionMadeBy ?? MADE_BY_UNIX,
        versionNeeded: zip64 || entry.descriptor === 'zip64' ? 45 : 20,
        flags,
        method,
        dosTime: DEFAULT_DOS.time,
        dosDate: DEFAULT_DOS.date,
        crc32: crc,
        compressedSize: zip64 ? 0xffffffff : payload.length,
        size: zip64 ? 0xffffffff : data.length,
        name,
        extra: zip64 ? concat(zip64Extra([data.length, payload.length, entryOffset]), extra) : extra,
        comment: new Uint8Array(0),
        diskStart: 0,
        internalAttributes: 0,
        externalAttributes: entry.externalAttributes ?? REGULAR_FILE_ATTRIBUTES,
        offset: zip64 ? 0xffffffff : entryOffset,
        ...entry.central,
      }),
    );
  }
  const directoryOffset = offset;
  const directory = concat(...records);
  const directorySize = directory.length;
  parts.push(directory);
  offset += directorySize;
  const gap = options.gap ?? new Uint8Array(0);
  parts.push(gap);
  offset += gap.length;
  if (options.zip64End === true) {
    const zip64EndOffset = offset;
    parts.push(
      zip64EndBytes({
        versionMadeBy: MADE_BY_UNIX,
        versionNeeded: 45,
        disk: 0,
        directoryDisk: 0,
        entriesOnDisk: records.length,
        entries: records.length,
        directorySize,
        directoryOffset,
        ...options.zip64EndFields,
      }),
      zip64LocatorBytes(zip64EndOffset),
    );
    offset += 56 + 20;
  }
  const endOffset = offset;
  const zip64End = options.zip64End === true;
  parts.push(
    endRecordBytes({
      disk: 0,
      directoryDisk: 0,
      entriesOnDisk: zip64End ? 0xffff : records.length,
      entries: zip64End ? 0xffff : records.length,
      directorySize: zip64End ? 0xffffffff : directorySize,
      directoryOffset: zip64End ? 0xffffffff : directoryOffset,
      comment: new Uint8Array(0),
      ...options.end,
    }),
  );
  return { bytes: concat(...parts), offsets, spans, directoryOffset, directorySize, endOffset };
}

// Ports and assertions.

/** Puts the bytes at `path` in a fresh in-memory port and opens them for reading. */
export async function openBytes(bytes: Uint8Array, path = ARCHIVE_PATH): Promise<ArchiveHandle> {
  const files = new MemoryArchiveFiles();
  files.put(path, bytes);
  const handle = await files.openRead(path);
  if (handle === undefined) {
    throw new Error(`${path} did not open`);
  }
  return handle;
}

/** A handle that remembers the largest length it was asked to read, to check reads stay bounded. */
export interface MeasuredHandle extends ArchiveHandle {
  readonly largestRead: () => number;
}

/** Wraps a handle so a test can see the largest single read the code under test asked for. */
export function measureReads(handle: ArchiveHandle): MeasuredHandle {
  let largest = 0;
  return {
    path: handle.path,
    stamp: () => handle.stamp(),
    read: (position, length) => {
      largest = Math.max(largest, length);
      return handle.read(position, length);
    },
    write: (position, data) => handle.write(position, data),
    truncate: (length) => handle.truncate(length),
    sync: () => handle.sync(),
    close: () => handle.close(),
    largestRead: () => largest,
  };
}

/**
 * Wraps a handle so every read returns a view into a larger pooled Buffer, the way a port that reads into
 * `Buffer.allocUnsafe` memory can: the bytes sit at a nonzero offset of a buffer longer than the result.
 */
export function pooledReads(handle: ArchiveHandle): ArchiveHandle {
  return {
    path: handle.path,
    stamp: () => handle.stamp(),
    read: async (position, length) => {
      const bytes = await handle.read(position, length);
      const pool = Buffer.allocUnsafe(bytes.length + 128);
      pool.set(bytes, 64);
      return pool.subarray(64, 64 + bytes.length);
    },
    write: (position, data) => handle.write(position, data),
    truncate: (length) => handle.truncate(length),
    sync: () => handle.sync(),
    close: () => handle.close(),
  };
}

/** Asserts `bytes` owns its memory: no offset into a larger buffer, and a buffer of exactly its own length. */
export function assertStandalone(bytes: Uint8Array, label: string): void {
  assert.deepEqual(
    { byteOffset: bytes.byteOffset, bufferLength: bytes.buffer.byteLength },
    { byteOffset: 0, bufferLength: bytes.byteLength },
    `${label} is a view into a ${bytes.buffer.byteLength}-byte buffer at offset ${bytes.byteOffset}, not a standalone copy of its ${bytes.byteLength} bytes`,
  );
}

/** Awaits `promise` and asserts it rejects with an `ArchiveError` of `kind`. Returns the error. */
export async function rejectsWithKind(promise: Promise<unknown>, kind: ArchiveErrorKind): Promise<ArchiveError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ArchiveError, `expected ArchiveError '${kind}', got ${String(error)}`);
    assert.equal(error.kind, kind, `expected '${kind}', got '${error.kind}': ${error.message}`);
    return error;
  }
  return assert.fail(`expected ArchiveError '${kind}', but it resolved`);
}

/** Asserts two byte arrays hold the same bytes, whatever their class (Buffer or Uint8Array). */
export function assertBytes(actual: Uint8Array, expected: Uint8Array, label = 'bytes'): void {
  if (actual.length === expected.length && Buffer.compare(Buffer.from(actual), Buffer.from(expected)) === 0) {
    return;
  }
  let at = 0;
  while (at < actual.length && at < expected.length && actual[at] === expected[at]) {
    at += 1;
  }
  assert.fail(
    `${label}: lengths ${actual.length} and ${expected.length}, first difference at byte ${at}: ` +
      `${actual[at]?.toString(16) ?? 'end'} instead of ${expected[at]?.toString(16) ?? 'end'}`,
  );
}

/** A seeded generator of uint32 values (mulberry32), so random tests repeat exactly. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** Bytes from a seeded generator: they don't deflate smaller. */
export function noiseBytes(length: number, seed: number): Uint8Array {
  const next = seededRandom(seed);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = next() & 0xff;
  }
  return out;
}

/** Text that deflates well, `length` bytes. */
export function textBytes(length: number, seed = 1): Uint8Array {
  const words = ['history', 'keeper', 'version', 'archive', 'month', 'entry', 'local', 'header', 'save', 'restore'];
  const next = seededRandom(seed);
  let text = '';
  while (text.length < length) {
    text += `${words[next() % words.length] ?? 'x'}${next() % 7 === 0 ? '\n' : ' '}`;
  }
  return utf8(text.slice(0, length));
}
