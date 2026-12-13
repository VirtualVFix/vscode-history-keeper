// Reads a zip archive through the file port. The file is untrusted: every length is checked against the caps and the
// file size before anything is read or allocated, and the only errors out are ArchiveError `broken` (the directory),
// `unreadable` (one entry) and the port's own `io`.
import { crc32 } from './crc32';
import {
  FLAG_DESCRIPTOR,
  FLAG_ENCRYPTED,
  MARKER_16,
  MARKER_32,
  inflateLimited,
  localSizesOf,
  ownedBytes,
  scanExtra,
  uint64,
  viewOf,
  zip64Resolver,
} from './fields';
import { CENTRAL_HEADER_LENGTH, END_LENGTH, fromDosDateTime, LOCAL_EXTRA_LENGTH, LOCAL_HEADER_LENGTH, SIGNATURE, startsEntry } from './format';
import type { CentralRecord } from './format';
import { checkEntryNameIn, escapeName } from './names';
import { ArchiveError } from './ports';
import type { ArchiveHandle } from './ports';

/** Limits a read holds to, whatever the file claims. */
export interface ReadCaps {
  readonly maxDirectoryBytes: number;
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
}

/** Why a record is not a usable entry. */
export type SkipReason = 'name' | 'symlink' | 'folder' | 'method' | 'encrypted' | 'overlap' | 'size';

/** A record the reader left out. */
export interface SkippedEntry {
  /** Escaped with `escapeName`. */
  readonly rawName: string;
  readonly reason: SkipReason;
}

/** A usable regular file of the archive. */
export interface ArchiveEntry {
  readonly name: string;
  readonly method: 0 | 8;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly offset: number;
  readonly mtimeMs: number;
}

/**
 * The file's bytes from the directory offset to the end of the file (central records, any zip64 end record and locator, the
 * end record and its comment), and where they start. A hold compares them with the file before it trusts a cached
 * directory: a write that keeps the file size and the stamp can still change any record, and the region holds them all.
 * Internal to the archive layer, for that check only.
 */
export interface ArchiveDirectoryRegion {
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/** Bytes of the file and where they start. */
interface FileBytes {
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/** An archive's directory and what is derived from it. */
export interface ParsedArchive {
  /** Every record, in directory order. */
  readonly records: readonly CentralRecord[];
  /** Usable regular files, in directory order. A name that repeats keeps its last record. */
  readonly entries: readonly ArchiveEntry[];
  readonly skipped: readonly SkippedEntry[];
  readonly fileSize: number;
  /** Lowest local header offset; 0 for ours, for a file that starts with an entry, and for an empty archive. */
  readonly dataStart: number;
  readonly directoryOffset: number;
  readonly directorySize: number;
  /**
   * The end of the file, from the directory offset on. Internal to the archive layer: the hold's cache check uses it, callers
   * don't. Missing when the region is over `caps.maxDirectoryBytes`; such an archive parses as any other and is never cached.
   */
  readonly directoryRegion?: ArchiveDirectoryRegion;
  /** In our write subset, so append and drop may write in place. */
  readonly appendable: boolean;
  /**
   * A record that is not an entry has a data descriptor (flag bit 3) or a zip64 extra. A rewrite copies such a record byte
   * for byte, so the archive stays outside our append layout after it. Judged from the directory alone.
   */
  readonly foreignLayout: boolean;
  /** Sum over records of local header, name, our extra and compressed data. */
  readonly liveBytes: number;
  /** Bytes between the first entry and the directory that no record accounts for. */
  readonly deadBytes: number;
}

const ZIP64_END_LENGTH = 56;
const ZIP64_LOCATOR_LENGTH = 20;
const MADE_BY_UNIX = 3;
const MODE_TYPE_MASK = 0o170000;
const MODE_SYMLINK = 0o120000;
const MODE_FOLDER = 0o040000;

/** An ArchiveError `broken` about the file `handle` is open on. */
export function broken(handle: ArchiveHandle, message: string): ArchiveError {
  return new ArchiveError('broken', handle.path, message);
}

function unreadable(handle: ArchiveHandle, message: string, cause?: unknown): ArchiveError {
  return new ArchiveError('unreadable', handle.path, message, cause);
}

/** The errors the directory cap check threw. A set of the objects, so a lookalike error from anywhere else is not one. */
const OVER_READ_LIMITS = new WeakSet<object>();

/**
 * Whether `error` is the one `readArchive` threw because a directory has more records or bytes than the read caps allow.
 * It is kind `broken` like a torn directory, so the store treats both the same; a count can tell them apart with this.
 */
export function exceedsReadLimits(error: unknown): boolean {
  return typeof error === 'object' && error !== null && OVER_READ_LIMITS.has(error);
}

/** How many records the directory decoding handles before it gives other work a turn. */
const RECORDS_PER_TURN = 1024;

/** Lets the event loop run its other callbacks: a directory of tens of thousands of records takes long enough to be felt. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Exactly `length` bytes from `position`; a shorter file throws an ArchiveError of `kind`. */
async function readExactly(handle: ArchiveHandle, position: number, length: number, kind: 'broken' | 'unreadable'): Promise<Uint8Array> {
  if (length === 0) {
    return new Uint8Array(0);
  }
  const bytes = await handle.read(position, length);
  if (bytes.length < length) {
    throw new ArchiveError(kind, handle.path, `The file ends ${length - bytes.length} bytes early at ${position}`);
  }
  return bytes;
}

// The end of the file: end record, zip64 locator and zip64 end record.

interface DirectoryLocation {
  readonly count: number;
  readonly size: number;
  readonly offset: number;
  /** Where the directory must end: the zip64 end record when there is one, else the end record. */
  readonly end: number;
  readonly zip64: boolean;
  readonly commentLength: number;
  /** The last bytes of the file, already read to find the end record. */
  readonly window: FileBytes;
}

/** The fields of an end record, as written. */
interface EndRecord {
  /** Where the record starts in the file. */
  readonly at: number;
  readonly count: number;
  readonly size: number;
  readonly offset: number;
  readonly commentLength: number;
  /** The last bytes of the file, from where the search for this record began. */
  readonly window: FileBytes;
}

/** Scans back from the end of the file for an end record whose comment reaches the end of the file exactly. */
async function findEndRecord(handle: ArchiveHandle, fileSize: number): Promise<EndRecord> {
  const span = Math.min(fileSize, END_LENGTH + 0xffff);
  const bytes = await readExactly(handle, fileSize - span, span, 'broken');
  const view = viewOf(bytes);
  for (let at = bytes.length - END_LENGTH; at >= 0; at -= 1) {
    const commentLength = view.getUint16(at + 20, true);
    if (view.getUint32(at, true) === SIGNATURE.end && at + END_LENGTH + commentLength === bytes.length) {
      return {
        at: fileSize - span + at,
        count: view.getUint16(at + 10, true),
        size: view.getUint32(at + 12, true),
        offset: view.getUint32(at + 16, true),
        commentLength,
        window: { offset: fileSize - span, bytes },
      };
    }
  }
  throw broken(handle, 'No end of central directory record');
}

/** The fields of a zip64 end record that the end record may defer to. */
interface Zip64EndRecord {
  readonly at: number;
  readonly count: number;
  readonly size: number;
  readonly offset: number;
}

/** The zip64 end record a locator points at, or why it is none. */
async function readZip64EndRecord(handle: ArchiveHandle, locator: DataView, locatorAt: number): Promise<Zip64EndRecord | string> {
  const at = uint64(locator, 8);
  if (!(at + ZIP64_END_LENGTH <= locatorAt)) {
    return 'The zip64 end record is out of place';
  }
  const bytes = await handle.read(at, ZIP64_END_LENGTH);
  const record = viewOf(bytes);
  if (bytes.length < ZIP64_END_LENGTH || record.getUint32(0, true) !== SIGNATURE.zip64End) {
    return 'The zip64 locator does not point at a zip64 end record';
  }
  return { at, count: uint64(record, 32), size: uint64(record, 40), offset: uint64(record, 48) };
}

/**
 * The zip64 end record a locator right before the end record points at, or undefined when there is none. Bytes that look
 * like a locator are only believed when the end record defers to a zip64 field or they lead to a real zip64 end record: a
 * comment can end in any bytes.
 */
async function findZip64EndRecord(handle: ArchiveHandle, end: EndRecord): Promise<Zip64EndRecord | undefined> {
  if (end.at < ZIP64_LOCATOR_LENGTH) {
    return undefined;
  }
  const locatorAt = end.at - ZIP64_LOCATOR_LENGTH;
  const bytes = await handle.read(locatorAt, ZIP64_LOCATOR_LENGTH);
  const locator = viewOf(bytes);
  if (bytes.length !== ZIP64_LOCATOR_LENGTH || locator.getUint32(0, true) !== SIGNATURE.zip64Locator) {
    return undefined;
  }
  const found = await readZip64EndRecord(handle, locator, locatorAt);
  if (typeof found !== 'string') {
    return found;
  }
  if (end.count === MARKER_16 || end.size === MARKER_32 || end.offset === MARKER_32) {
    throw broken(handle, found);
  }
  return undefined;
}

/** The directory as the end record and, for the fields it marks, the zip64 end record name it. */
function directoryLocation(end: EndRecord, zip64End: Zip64EndRecord | undefined): DirectoryLocation {
  if (zip64End === undefined) {
    return { count: end.count, size: end.size, offset: end.offset, end: end.at, zip64: false, commentLength: end.commentLength, window: end.window };
  }
  return {
    count: end.count === MARKER_16 ? zip64End.count : end.count,
    size: end.size === MARKER_32 ? zip64End.size : end.size,
    offset: end.offset === MARKER_32 ? zip64End.offset : end.offset,
    end: zip64End.at,
    zip64: true,
    commentLength: end.commentLength,
    window: end.window,
  };
}

/** Finds the directory from the end record, and from the zip64 end record when a locator points at one. */
async function locateDirectory(handle: ArchiveHandle, fileSize: number, caps: ReadCaps): Promise<DirectoryLocation> {
  const end = await findEndRecord(handle, fileSize);
  const location = directoryLocation(end, await findZip64EndRecord(handle, end));
  const { count, size, offset } = location;
  // The structure first: an end record whose numbers don't fit the file is damage, whatever size it claims, so only a
  // directory that is otherwise consistent is marked as over the read limits.
  if (count * CENTRAL_HEADER_LENGTH > size) {
    throw broken(handle, `A directory of ${count} records can't fit in ${size} bytes`);
  }
  if (!(offset + size <= location.end)) {
    throw broken(handle, 'The directory runs past the end record');
  }
  if (count > caps.maxEntries || size > caps.maxDirectoryBytes) {
    const error = broken(handle, `A directory of ${count} records and ${size} bytes is over the limits`);
    OVER_READ_LIMITS.add(error);
    throw error;
  }
  return location;
}

// The directory.

interface ParsedDirectory {
  readonly records: CentralRecord[];
  /** The records that have a zip64 extra field; none for the archives we write. */
  readonly zip64Records: CentralRecord[];
}

/** The record whose fixed part starts at `at` and whose name and extra field have the given lengths. A zip64 record is also added to `zip64Records`. */
function parseRecord(bytes: Buffer, view: DataView, at: number, nameLength: number, extraLength: number, zip64Records: CentralRecord[]): CentralRecord {
  const nameAt = at + CENTRAL_HEADER_LENGTH;
  // A standalone copy, so a record doesn't keep the whole directory buffer alive.
  const rawName = new Uint8Array(nameLength);
  for (let i = 0; i < nameLength; i += 1) {
    rawName[i] = bytes[nameAt + i] ?? 0;
  }
  const extra = scanExtra(bytes, nameAt + nameLength, nameAt + nameLength + extraLength);
  let size = view.getUint32(at + 24, true);
  let compressedSize = view.getUint32(at + 20, true);
  let offset = view.getUint32(at + 42, true);
  if (extra.zip64 !== undefined) {
    const resolve = zip64Resolver(extra.zip64);
    size = resolve(size);
    compressedSize = resolve(compressedSize);
    offset = resolve(offset);
  }
  const flags = view.getUint16(at + 8, true);
  const checked = checkEntryNameIn(bytes, nameAt, nameAt + nameLength);
  const mtimeMs = extra.seconds === undefined ? fromDosDateTime(view.getUint16(at + 14, true), view.getUint16(at + 12, true)) : extra.seconds * 1000;
  const record: CentralRecord = {
    rawName,
    name: checked.ok ? checked.name : undefined,
    flags,
    method: view.getUint16(at + 10, true),
    crc32: view.getUint32(at + 16, true),
    size,
    compressedSize,
    offset,
    mtimeMs,
    versionMadeBy: view.getUint16(at + 4, true),
    externalAttributes: view.getUint32(at + 38, true),
  };
  if (extra.zip64 !== undefined) {
    zip64Records.push(record);
  }
  return record;
}

/** Parses `count` records that fill `bytes` to the last byte. */
async function parseDirectory(handle: ArchiveHandle, directory: Uint8Array, count: number): Promise<ParsedDirectory> {
  const bytes = Buffer.from(directory.buffer, directory.byteOffset, directory.length);
  const view = viewOf(bytes);
  const records: CentralRecord[] = [];
  const zip64Records: CentralRecord[] = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + CENTRAL_HEADER_LENGTH > bytes.length || view.getUint32(at, true) !== SIGNATURE.central) {
      throw broken(handle, `No central directory record at directory byte ${at}`);
    }
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const length = CENTRAL_HEADER_LENGTH + nameLength + extraLength + view.getUint16(at + 32, true);
    if (at + length > bytes.length) {
      throw broken(handle, `The directory record at byte ${at} runs past the directory`);
    }
    records.push(parseRecord(bytes, view, at, nameLength, extraLength, zip64Records));
    at += length;
    if ((i + 1) % RECORDS_PER_TURN === 0) {
      await nextTurn();
    }
  }
  if (at !== bytes.length) {
    throw broken(handle, `The directory has ${bytes.length - at} bytes after its ${count} records`);
  }
  return { records, zip64Records };
}

// What each record is.

/** The Unix file mode of a record from a Unix maker; other makers' attribute bits mean something else. */
function unixMode(record: CentralRecord): number | undefined {
  return record.versionMadeBy >> 8 === MADE_BY_UNIX ? (record.externalAttributes >>> 16) & MODE_TYPE_MASK : undefined;
}

/** Why a record can't be listed, from the record alone. Overlap needs the other records and is judged after. */
function skipReasonOf(record: CentralRecord, caps: ReadCaps): SkipReason | undefined {
  const mode = unixMode(record);
  if (record.rawName[record.rawName.length - 1] === 0x2f || mode === MODE_FOLDER) {
    return 'folder';
  }
  if (mode === MODE_SYMLINK) {
    return 'symlink';
  }
  if (record.name === undefined) {
    return 'name';
  }
  if ((record.flags & FLAG_ENCRYPTED) !== 0) {
    return 'encrypted';
  }
  if (record.method !== 0 && record.method !== 8) {
    return 'method';
  }
  return record.size > caps.maxEntryBytes || record.compressedSize > caps.maxEntryBytes ? 'size' : undefined;
}

/**
 * The record indices by ascending local header offset, or undefined when the directory order already is that (it is for
 * every archive we write, so the sort is skipped). Plain comparisons, because an offset can be Infinity and Infinity -
 * Infinity is NaN.
 */
function indicesByOffset(records: readonly CentralRecord[]): number[] | undefined {
  let previous = -Infinity;
  let ascending = true;
  for (const { offset } of records) {
    if (offset < previous) {
      ascending = false;
      break;
    }
    previous = offset;
  }
  if (ascending) {
    return undefined;
  }
  const offsetOf = (index: number): number => records[index]?.offset ?? Infinity;
  return records.map((_, index) => index).sort((a, b) => (offsetOf(a) < offsetOf(b) ? -1 : offsetOf(a) > offsetOf(b) ? 1 : 0));
}

/**
 * Which records' data would run into the next record's local header or into the directory. The span is a lower bound:
 * a header, the name and the compressed bytes, without any extra field or descriptor. Records at the same offset don't
 * overlap each other here; only the one whose local header names it can read (readEntryData checks the name).
 */
async function overlappingRecords(records: readonly CentralRecord[], directoryOffset: number): Promise<boolean[]> {
  const overlaps: boolean[] = new Array<boolean>(records.length).fill(false);
  const order = indicesByOffset(records);
  let limit = directoryOffset;
  let groupOffset = Infinity;
  // Highest offset first.
  for (let k = records.length - 1; k >= 0; k -= 1) {
    if ((records.length - k) % RECORDS_PER_TURN === 0) {
      await nextTurn();
    }
    const index = order === undefined ? k : (order[k] ?? k);
    const record = records[index];
    if (record === undefined) {
      continue;
    }
    if (record.offset !== groupOffset) {
      // The group above is done: its offset is the limit for this and every lower group.
      limit = Math.min(limit, groupOffset);
      groupOffset = record.offset;
    }
    overlaps[index] = groupOffset + LOCAL_HEADER_LENGTH + record.rawName.length + record.compressedSize > limit;
  }
  return overlaps;
}

interface Classified {
  readonly entries: ArchiveEntry[];
  readonly skipped: SkippedEntry[];
}

/** The index of the last record of each name, or undefined when no name repeats (the usual case, which then needs no lookups). */
async function lastIndexOfRepeatedNames(records: readonly CentralRecord[]): Promise<Map<string, number> | undefined> {
  const seen = new Set<string>();
  let repeats = false;
  for (const [index, { name }] of records.entries()) {
    if ((index + 1) % RECORDS_PER_TURN === 0) {
      await nextTurn();
    }
    if (name !== undefined) {
      const before = seen.size;
      seen.add(name);
      if (seen.size === before) {
        repeats = true;
        break;
      }
    }
  }
  if (!repeats) {
    return undefined;
  }
  const lastOfName = new Map<string, number>();
  for (const [index, record] of records.entries()) {
    if ((index + 1) % RECORDS_PER_TURN === 0) {
      await nextTurn();
    }
    if (record.name !== undefined) {
      lastOfName.set(record.name, index);
    }
  }
  return lastOfName;
}

/**
 * Sorts the records into usable entries and skipped ones. The last record of a name decides: when it is unusable the name
 * is not an entry, whatever an earlier record of it looks like.
 */
async function classify(records: readonly CentralRecord[], directoryOffset: number, caps: ReadCaps): Promise<Classified> {
  const overlaps = await overlappingRecords(records, directoryOffset);
  const lastOfName = await lastIndexOfRepeatedNames(records);
  const entries: ArchiveEntry[] = [];
  const skipped: SkippedEntry[] = [];
  for (const [index, record] of records.entries()) {
    const reason = skipReasonOf(record, caps) ?? (overlaps[index] === true ? 'overlap' : undefined);
    if (reason !== undefined) {
      skipped.push({ rawName: escapeName(record.rawName), reason });
    } else if (record.name !== undefined && (lastOfName === undefined || lastOfName.get(record.name) === index)) {
      entries.push({
        name: record.name,
        method: record.method === 0 ? 0 : 8,
        crc32: record.crc32,
        compressedSize: record.compressedSize,
        size: record.size,
        offset: record.offset,
        mtimeMs: record.mtimeMs,
      });
    }
    if ((index + 1) % RECORDS_PER_TURN === 0) {
      await nextTurn();
    }
  }
  return { entries, skipped };
}

/**
 * Where the entries start: the lowest local header offset, and never past the directory. Retention drops the oldest
 * entries, so the first record can sit past offset 0 with a dead entry before it: a file that starts with an entry
 * signature (or a dead marker, torn or whole) still starts at 0.
 */
async function findDataStart(handle: ArchiveHandle, records: readonly CentralRecord[], directoryOffset: number): Promise<number> {
  let lowest = directoryOffset;
  for (const record of records) {
    lowest = Math.min(lowest, record.offset);
  }
  if (lowest === 0 || records.length === 0) {
    return 0;
  }
  return startsEntry(await handle.read(0, 4)) ? 0 : lowest;
}

/** The bytes the records' entries take as we write them. */
function liveBytesOf(records: readonly CentralRecord[]): number {
  let sum = 0;
  for (const r of records) {
    // `localEntryLength` written out: this runs once per record of every directory read, and the 30,000-entry cold
    // read benchmark came out slower with the call.
    sum += LOCAL_HEADER_LENGTH + r.rawName.length + LOCAL_EXTRA_LENGTH + r.compressedSize;
  }
  return sum;
}

/**
 * Whether a record that is not an entry (by local header offset) has a data descriptor or a zip64 extra: a rewrite copies
 * it byte for byte, so the archive can't be made appendable.
 */
function keepsForeignLayout(records: readonly CentralRecord[], entries: readonly ArchiveEntry[], zip64Records: readonly CentralRecord[]): boolean {
  if (records.length === entries.length) {
    return false;
  }
  const candidates = [...zip64Records, ...records.filter((r) => (r.flags & FLAG_DESCRIPTOR) !== 0)];
  if (candidates.length === 0) {
    return false;
  }
  const usable = new Set(entries.map((e) => e.offset));
  return candidates.some((r) => !usable.has(r.offset));
}

/**
 * What a file of size 0 reads as: an archive with nothing in it. A new one each time, because the writer keeps an index of
 * names for each `records` array, and two archives must not share it.
 */
export function emptyArchive(): ParsedArchive {
  return {
    records: [],
    entries: [],
    skipped: [],
    fileSize: 0,
    dataStart: 0,
    directoryOffset: 0,
    directorySize: 0,
    directoryRegion: { offset: 0, bytes: new Uint8Array(0) },
    appendable: true,
    foreignLayout: false,
    liveBytes: 0,
    deadBytes: 0,
  };
}

/**
 * The file's bytes from the directory offset to the end, put together from what is already in memory: the directory bytes
 * the records were parsed from, then what lies between the directory and the end window (read, when there is any: a zip64
 * end record and locator, or other bytes, with a long comment pushing the window past them), then the window from the
 * directory's end. The window was read before the directory, so its copy of the directory is never used: the region and
 * the records come from the same read. Undefined when the gap, or the whole region, is over the directory cap, so a hostile
 * file can't make a cache hold more than the caps allow; the gap is not read then, and the archive just isn't cached.
 */
async function readDirectoryRegion(
  handle: ArchiveHandle,
  where: DirectoryLocation,
  directory: Uint8Array,
  caps: ReadCaps,
): Promise<ArchiveDirectoryRegion | undefined> {
  const { window } = where;
  const afterDirectory = where.offset + where.size;
  const gapLength = Math.max(0, window.offset - afterDirectory);
  // A copy below, so the region doesn't keep the window or the directory buffer alive.
  const rest = window.bytes.subarray(Math.max(0, afterDirectory - window.offset));
  if (gapLength > caps.maxDirectoryBytes || directory.length + gapLength + rest.length > caps.maxDirectoryBytes) {
    return undefined;
  }
  const gap = await readExactly(handle, afterDirectory, gapLength, 'broken');
  const bytes = new Uint8Array(directory.length + gap.length + rest.length);
  bytes.set(directory, 0);
  bytes.set(gap, directory.length);
  bytes.set(rest, directory.length + gap.length);
  return { offset: where.offset, bytes };
}

/** Parses the end record (zip64 too) and the directory. Size 0 is an empty archive. Throws ArchiveError 'broken' when it doesn't parse, 'io' on read errors. */
export async function readArchive(handle: ArchiveHandle, caps: ReadCaps): Promise<ParsedArchive> {
  const { size: fileSize } = await handle.stamp();
  if (fileSize === 0) {
    return emptyArchive();
  }
  const where = await locateDirectory(handle, fileSize, caps);
  const bytes = await readExactly(handle, where.offset, where.size, 'broken');
  const { records, zip64Records } = await parseDirectory(handle, bytes, where.count);
  const zip64Extra = zip64Records.length > 0;
  const dataStart = await findDataStart(handle, records, where.offset);
  const gap = where.end - (where.offset + where.size);
  if (gap !== 0 && dataStart === 0) {
    throw broken(handle, `The directory ends ${gap} bytes before the end record`);
  }
  const { entries, skipped } = await classify(records, where.offset, caps);
  const directoryRegion = await readDirectoryRegion(handle, where, bytes, caps);
  const liveBytes = liveBytesOf(records);
  const descriptor = records.some((r) => (r.flags & FLAG_DESCRIPTOR) !== 0);
  // Written so a NaN from Infinity - Infinity (hostile sizes) reads as 0.
  const unaccounted = where.offset - dataStart - liveBytes;
  return {
    records,
    entries,
    skipped,
    fileSize,
    dataStart,
    directoryOffset: where.offset,
    directorySize: where.size,
    ...(directoryRegion === undefined ? {} : { directoryRegion }),
    appendable: !descriptor && !where.zip64 && !zip64Extra && dataStart === 0 && where.commentLength === 0 && gap === 0,
    foreignLayout: keepsForeignLayout(records, entries, zip64Records),
    liveBytes,
    deadBytes: unaccounted > 0 ? unaccounted : 0,
  };
}

// Entries.

/** What a local header must agree with: the fields a record and an entry have in common. */
interface LocalExpectation {
  readonly rawName: Uint8Array;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly offset: number;
}

/** A local header an entry or record points at, once it agrees with its record. */
export interface LocalHeader {
  readonly headerLength: number;
  readonly dataOffset: number;
  /** The general purpose flags of the local header itself. */
  readonly flags: number;
  /** The local extra field; empty unless the caller asked for it or sizes needed it. */
  readonly extra: Uint8Array;
}

/** Local header offsets of an archive's records, ascending and without repeats, kept for as long as the records are. */
const OFFSETS_OF = new WeakMap<readonly CentralRecord[], readonly number[]>();

function sortedOffsets(records: readonly CentralRecord[]): readonly number[] {
  let offsets = OFFSETS_OF.get(records);
  if (offsets === undefined) {
    offsets = [...new Set(records.map((record) => record.offset))].filter((offset) => Number.isFinite(offset)).sort((a, b) => a - b);
    OFFSETS_OF.set(records, offsets);
  }
  return offsets;
}

/**
 * Where the bytes of the record at `offset` must end: the offset of the next record after it, or the directory. Records
 * at one offset share a local header, so only a higher offset ends it.
 */
export function nextRecordOffset(archive: ParsedArchive, offset: number): number {
  const offsets = sortedOffsets(archive.records);
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((offsets[middle] ?? Infinity) > offset) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return Math.min(offsets[low] ?? Infinity, archive.directoryOffset);
}

/**
 * Reads the local header an entry or record points at, checks it agrees, and says where its data starts. The data must end
 * before the next record's offset, so a local extra length can't move a read or a copy into another entry. The extra is
 * read only when sizes in it are needed or `wantExtra` says so. Throws 'unreadable'.
 */
export async function readLocalHeader(handle: ArchiveHandle, archive: ParsedArchive, expected: LocalExpectation, wantExtra: boolean): Promise<LocalHeader> {
  const nameLength = expected.rawName.length;
  const limit = nextRecordOffset(archive, expected.offset);
  if (!(expected.offset + LOCAL_HEADER_LENGTH + nameLength <= limit)) {
    throw unreadable(handle, `The local header at ${expected.offset} is outside the entries`);
  }
  const head = await readExactly(handle, expected.offset, LOCAL_HEADER_LENGTH + nameLength, 'unreadable');
  const view = viewOf(head);
  if (view.getUint32(0, true) !== SIGNATURE.local) {
    throw unreadable(handle, `No local header at ${expected.offset}`);
  }
  if (view.getUint16(26, true) !== nameLength || Buffer.compare(head.subarray(LOCAL_HEADER_LENGTH), expected.rawName) !== 0) {
    throw unreadable(handle, `The local header at ${expected.offset} names another file`);
  }
  if (view.getUint16(8, true) !== expected.method) {
    throw unreadable(handle, `The local header at ${expected.offset} has another method`);
  }
  const extraLength = view.getUint16(28, true);
  const headerLength = LOCAL_HEADER_LENGTH + nameLength + extraLength;
  const dataOffset = expected.offset + headerLength;
  if (!(dataOffset + expected.compressedSize <= limit)) {
    throw unreadable(handle, `The data of the entry at ${expected.offset} runs into the next entry or the directory`);
  }
  const flags = view.getUint16(6, true);
  const size32 = view.getUint32(22, true);
  const compressedSize32 = view.getUint32(18, true);
  // With a data descriptor the local header holds no CRC or sizes; the directory's values are the ones that count.
  const checksSizes = (flags & FLAG_DESCRIPTOR) === 0;
  const needsExtra = wantExtra || (checksSizes && (size32 === MARKER_32 || compressedSize32 === MARKER_32));
  const extra = needsExtra ? await readExactly(handle, expected.offset + LOCAL_HEADER_LENGTH + nameLength, extraLength, 'unreadable') : new Uint8Array(0);
  if (checksSizes) {
    const sizes = localSizesOf(size32, compressedSize32, scanExtra(extra).zip64);
    if (view.getUint32(14, true) !== expected.crc32 || sizes.size !== expected.size || sizes.compressedSize !== expected.compressedSize) {
      throw unreadable(handle, `The local header at ${expected.offset} disagrees with the directory`);
    }
  }
  return { headerLength, dataOffset, flags, extra };
}

/** One entry's bytes: local header agrees with the record (name bytes, method, sizes unless bit 3, CRC unless bit 3), data inside the file and before the directory, inflate capped at min(size, caps.maxEntryBytes), CRC checked. Throws ArchiveError 'unreadable'. */
export async function readEntryData(handle: ArchiveHandle, archive: ParsedArchive, entry: ArchiveEntry, caps: ReadCaps): Promise<Uint8Array> {
  if (entry.size > caps.maxEntryBytes || entry.compressedSize > caps.maxEntryBytes) {
    throw unreadable(handle, `${entry.name} is larger than ${caps.maxEntryBytes} bytes`);
  }
  const { dataOffset } = await readLocalHeader(handle, archive, { ...entry, rawName: Buffer.from(entry.name, 'utf8') }, false);
  const stored = await readExactly(handle, dataOffset, entry.compressedSize, 'unreadable');
  let data: Uint8Array;
  try {
    data = entry.method === 0 ? stored : await inflateLimited(stored, entry.size);
  } catch (cause) {
    throw unreadable(handle, `${entry.name} does not inflate`, cause);
  }
  if (data.length !== entry.size) {
    throw unreadable(handle, `${entry.name} has ${data.length} bytes, not the ${entry.size} its record says`);
  }
  if (crc32(data) !== entry.crc32) {
    throw unreadable(handle, `${entry.name} fails its CRC`);
  }
  return ownedBytes(data);
}

/** Where a record's data starts and its local header's length (reads the local header). Throws 'unreadable' when the header is missing or disagrees, or its data would run past the next record's offset. */
export async function localSpan(
  handle: ArchiveHandle,
  archive: ParsedArchive,
  record: CentralRecord,
): Promise<{ readonly headerLength: number; readonly dataOffset: number }> {
  const { headerLength, dataOffset } = await readLocalHeader(handle, archive, record, false);
  return { headerLength, dataOffset };
}
