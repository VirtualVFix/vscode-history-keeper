// What a rewrite does with the records it keeps. A record outside our write subset is copied byte for byte: its local
// header, data and data descriptor, and its central record with only the offset changed. A record in our layout, or one the
// rewrite renames, or a usable entry whose descriptor or zip64 fields our layout can't hold, is written again in our layout.
// Where a copied record's bytes end is pinned from its own fields; a span that can't be pinned throws 'broken', never
// guessed at. Nothing here writes.
import { EXTRA_TIMESTAMP, FLAG_DESCRIPTOR, MARKER_32, extraBlocks, scanExtra, uint64, viewOf } from './fields';
import { CENTRAL_HEADER_LENGTH, SIGNATURE } from './format';
import type { CentralRecord } from './format';
import { ArchiveError } from './ports';
import type { ArchiveHandle } from './ports';
import { broken, nextRecordOffset, readLocalHeader } from './reader';
import type { LocalHeader, ParsedArchive } from './reader';

/** A kept record, copied as it is: where its bytes start, how many there are, and its central record as it was. */
export interface VerbatimRecord {
  readonly kind: 'verbatim';
  /** Its offset is where the bytes are in the old file. */
  readonly record: CentralRecord;
  /** Local header, data and data descriptor. */
  readonly length: number;
  readonly central: Uint8Array;
}

/** A kept record written again in our layout: our headers, its compressed bytes from `dataOffset` in the old file. */
export interface NormalizedRecord {
  readonly kind: 'normalized';
  /** Under the name it will have. */
  readonly record: CentralRecord;
  readonly dataOffset: number;
}

/** What a rewrite does with one kept record. */
export type KeptRecord = VerbatimRecord | NormalizedRecord;

/** Where fields sit in a central record (APPNOTE 4.3.12). */
const NAME_LENGTH_AT = 28;
const EXTRA_LENGTH_AT = 30;
const COMMENT_LENGTH_AT = 32;
const OFFSET_AT = 42;
const SIZE_AT = 24;
const COMPRESSED_SIZE_AT = 20;

/** Extra blocks that need no copying: the times and owners another tool added, which our layout leaves out. */
const DROPPABLE_EXTRAS: ReadonlySet<number> = new Set([
  EXTRA_TIMESTAMP,
  // Unix owner extra, 0x7875, and the older 0x5855.
  0x7875,
  0x5855,
]);

// Central records as they sit in the file.

/** The central records of `archive` as raw bytes, in the order of `archive.records`. Throws 'conflict' when the file isn't the one that was read. */
export async function readCentralRecords(handle: ArchiveHandle, archive: ParsedArchive): Promise<Uint8Array[]> {
  const bytes = await handle.read(archive.directoryOffset, archive.directorySize);
  const view = viewOf(bytes);
  const changed = (): ArchiveError => new ArchiveError('conflict', handle.path, 'The directory of the archive is not the one it had when it was read');
  const raws: Uint8Array[] = [];
  let at = 0;
  for (const record of archive.records) {
    if (at + CENTRAL_HEADER_LENGTH > bytes.length || view.getUint32(at, true) !== SIGNATURE.central) {
      throw changed();
    }
    const nameLength = view.getUint16(at + NAME_LENGTH_AT, true);
    const length = CENTRAL_HEADER_LENGTH + nameLength + view.getUint16(at + EXTRA_LENGTH_AT, true) + view.getUint16(at + COMMENT_LENGTH_AT, true);
    const name = bytes.subarray(at + CENTRAL_HEADER_LENGTH, at + CENTRAL_HEADER_LENGTH + nameLength);
    if (at + length > bytes.length || Buffer.compare(name, record.rawName) !== 0) {
      throw changed();
    }
    raws.push(bytes.subarray(at, at + length));
    at += length;
  }
  return raws;
}

function centralExtraOf(raw: Uint8Array): Uint8Array {
  const view = viewOf(raw);
  const start = CENTRAL_HEADER_LENGTH + view.getUint16(NAME_LENGTH_AT, true);
  return raw.subarray(start, start + view.getUint16(EXTRA_LENGTH_AT, true));
}

function centralHasComment(raw: Uint8Array): boolean {
  return viewOf(raw).getUint16(COMMENT_LENGTH_AT, true) > 0;
}

/**
 * A copy of a raw central record with its local header offset set to `offset`: in the 32-bit field, or in the zip64 extra
 * when the field holds the marker. A zip64 extra holds only the fields that are marked, size and compressed size first.
 */
export function withOffset(raw: Uint8Array, offset: number): Uint8Array {
  const copy = Uint8Array.from(raw);
  const view = viewOf(copy);
  if (view.getUint32(OFFSET_AT, true) !== MARKER_32) {
    if (offset >= MARKER_32) {
      throw new RangeError(`An offset of ${offset} does not fit a 32-bit zip field`);
    }
    view.setUint32(OFFSET_AT, offset, true);
    return copy;
  }
  const zip64 = scanExtra(centralExtraOf(copy)).zip64;
  const marked = [SIZE_AT, COMPRESSED_SIZE_AT].filter((field) => view.getUint32(field, true) === MARKER_32).length;
  if (zip64 === undefined || zip64.length < 8 * (marked + 1)) {
    throw new RangeError('A record with an offset marker has no zip64 offset to move');
  }
  view.setBigUint64(zip64.byteOffset - copy.byteOffset + 8 * marked, BigInt(offset), true);
  return copy;
}

// Spans.

/** The shapes a data descriptor takes: with or without the signature, with 32-bit or 64-bit sizes. */
const DESCRIPTOR_SHAPES: readonly { readonly signed: boolean; readonly wide: boolean; readonly length: number }[] = [
  { signed: true, wide: false, length: 16 },
  { signed: false, wide: false, length: 12 },
  { signed: true, wide: true, length: 24 },
  { signed: false, wide: true, length: 20 },
];

/** Whether the bytes at the start of `bytes` are a descriptor of this shape that carries the record's CRC and sizes. */
function descriptorMatches(bytes: Uint8Array, shape: (typeof DESCRIPTOR_SHAPES)[number], record: CentralRecord): boolean {
  if (bytes.length < shape.length) {
    return false;
  }
  const view = viewOf(bytes);
  const crcAt = shape.signed ? 4 : 0;
  if (shape.signed && view.getUint32(0, true) !== SIGNATURE.dataDescriptor) {
    return false;
  }
  const sizesAt = crcAt + 4;
  const compressedSize = shape.wide ? uint64(view, sizesAt) : view.getUint32(sizesAt, true);
  const size = shape.wide ? uint64(view, sizesAt + 8) : view.getUint32(sizesAt + 4, true);
  return view.getUint32(crcAt, true) === record.crc32 && compressedSize === record.compressedSize && size === record.size;
}

/**
 * The length of the data descriptor after `dataEnd`. A shape matches when its CRC and sizes are the record's and it ends
 * at or before `limit`. When several match, the one that ends exactly at `limit` decides.
 */
async function descriptorLength(handle: ArchiveHandle, record: CentralRecord, dataEnd: number, limit: number): Promise<number> {
  const widest = Math.max(...DESCRIPTOR_SHAPES.map((shape) => shape.length));
  const bytes = await handle.read(dataEnd, Math.max(0, Math.min(widest, limit - dataEnd)));
  const fits = DESCRIPTOR_SHAPES.filter((shape) => dataEnd + shape.length <= limit && descriptorMatches(bytes, shape, record));
  const [only] = fits;
  if (fits.length === 1 && only !== undefined) {
    return only.length;
  }
  const exact = fits.filter((shape) => dataEnd + shape.length === limit);
  const [last] = exact;
  if (exact.length === 1 && last !== undefined) {
    return last.length;
  }
  throw broken(handle, `The data descriptor of the record at ${record.offset} can't be pinned: ${fits.length} candidates match before the next record`);
}

/** The local header of a record. Throws 'broken' when it is missing or disagrees with the record, or its data would pass the next record. */
async function checkedLocalHeader(handle: ArchiveHandle, archive: ParsedArchive, record: CentralRecord, withExtra: boolean): Promise<LocalHeader> {
  try {
    return await readLocalHeader(handle, archive, record, withExtra);
  } catch (error) {
    if (error instanceof ArchiveError && error.kind === 'unreadable') {
      throw broken(handle, `The record at ${record.offset} has no local header that agrees with it: ${error.message}`);
    }
    throw error;
  }
}

/** Where the bytes of a record end: its data, then its data descriptor when it has one. Throws 'broken' when the descriptor can't be pinned. */
async function spanEnd(handle: ArchiveHandle, archive: ParsedArchive, record: CentralRecord, local: LocalHeader): Promise<number> {
  const dataEnd = local.dataOffset + record.compressedSize;
  if (((record.flags | local.flags) & FLAG_DESCRIPTOR) === 0) {
    return dataEnd;
  }
  return dataEnd + (await descriptorLength(handle, record, dataEnd, nextRecordOffset(archive, record.offset)));
}

// Which records are copied.

/** Whether an extra field holds nothing but blocks our layout may leave out. */
function onlyDroppableExtras(extra: Uint8Array): boolean {
  const blocks = extraBlocks(extra);
  return blocks.reduce((sum, block) => sum + 4 + block.data.length, 0) === extra.length && blocks.every((block) => DROPPABLE_EXTRAS.has(block.id));
}

/**
 * Whether a usable entry is better written again in our layout than copied: it has a data descriptor or a zip64 field,
 * which would keep the archive from being appended to, or its extras and comment are only what our layout leaves out.
 */
function isWrittenAgain(record: CentralRecord, central: Uint8Array, local: LocalHeader): boolean {
  const centralExtra = centralExtraOf(central);
  if (((record.flags | local.flags) & FLAG_DESCRIPTOR) !== 0 || scanExtra(centralExtra).zip64 !== undefined || scanExtra(local.extra).zip64 !== undefined) {
    return true;
  }
  return !centralHasComment(central) && onlyDroppableExtras(centralExtra) && onlyDroppableExtras(local.extra);
}

/** The records that are usable entries, by identity: what the reader lists, found again among the records. */
function usableRecordsOf(archive: ParsedArchive): ReadonlySet<CentralRecord> {
  const listed = new Set(archive.entries.map((entry) => `${entry.offset}:${entry.name}`));
  return new Set(archive.records.filter((record) => record.name !== undefined && listed.has(`${record.offset}:${record.name}`)));
}

/**
 * What a rewrite does with each record it keeps, in directory order. A record named in `dropping` is gone; one named in
 * `renames` is written again under its new name. Throws 'broken' for a kept record whose local header is missing or
 * disagrees, or whose bytes can't be pinned or run past the next record or the directory; nothing has been written then.
 */
export async function planKeptRecords(
  handle: ArchiveHandle,
  archive: ParsedArchive,
  dropping: ReadonlySet<string>,
  renames: ReadonlyMap<string, string> | undefined,
): Promise<KeptRecord[]> {
  const centrals = await readCentralRecords(handle, archive);
  const usable = usableRecordsOf(archive);
  const kept: KeptRecord[] = [];
  for (const [index, record] of archive.records.entries()) {
    if (record.name !== undefined && dropping.has(record.name)) {
      continue;
    }
    const central = centrals[index];
    if (central === undefined) {
      throw new ArchiveError('conflict', handle.path, 'The directory of the archive is not the one it had when it was read');
    }
    const newName = record.name === undefined ? undefined : renames?.get(record.name);
    const isUsable = usable.has(record);
    // Only a usable entry's extra field is judged, so only its extra is read.
    const local = await checkedLocalHeader(handle, archive, record, isUsable && newName === undefined);
    if (newName !== undefined) {
      const renamed = { ...record, rawName: Uint8Array.from(Buffer.from(newName, 'utf8')), name: newName };
      kept.push({ kind: 'normalized', record: renamed, dataOffset: local.dataOffset });
    } else if (isUsable && isWrittenAgain(record, central, local)) {
      kept.push({ kind: 'normalized', record, dataOffset: local.dataOffset });
    } else {
      kept.push({ kind: 'verbatim', record, length: (await spanEnd(handle, archive, record, local)) - record.offset, central });
    }
  }
  return kept;
}
