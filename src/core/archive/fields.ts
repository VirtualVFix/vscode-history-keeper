// Field-level pieces of the zip format that the reader, recovery, the writer and the encoder all use: flag bits, markers,
// extra field blocks, zip64 values, byte ownership and capped inflating. Nothing here touches a file.
import { inflateRaw } from 'node:zlib';

/** General purpose flag bit 0: the entry is encrypted. */
export const FLAG_ENCRYPTED = 0x0001;
/** General purpose flag bit 3: CRC and sizes follow the data in a data descriptor. */
export const FLAG_DESCRIPTOR = 0x0008;
/** General purpose flag bit 11: the name is UTF-8. */
export const FLAG_UTF8 = 0x0800;
/** A 16-bit field that defers to the zip64 end record. */
export const MARKER_16 = 0xffff;
/** A 32-bit field that defers to a zip64 value. */
export const MARKER_32 = 0xffffffff;
/** Extra field id of the zip64 extended information. */
export const EXTRA_ZIP64 = 0x0001;
/** Extra field id of the extended timestamp. */
export const EXTRA_TIMESTAMP = 0x5455;

/** A DataView over exactly the bytes of `bytes`. */
export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A 64-bit field as a number; anything past 2^53 becomes Infinity, which no cap or file size allows. */
export function uint64(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(value);
}

/**
 * The bytes as a standalone Uint8Array: the same object when it already owns a buffer of exactly its length, else a copy.
 * A result that is a view into a larger or pooled buffer would pin that memory for as long as the caller keeps it.
 */
export function ownedBytes(bytes: Uint8Array): Uint8Array {
  const standalone = bytes.constructor === Uint8Array && bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength;
  return standalone ? bytes : new Uint8Array(bytes);
}

/** Raw deflate with the output held to `limit` bytes, so a zip bomb stops at the size its record claims. */
export function inflateLimited(compressed: Uint8Array, limit: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    inflateRaw(compressed, { maxOutputLength: Math.max(1, limit) }, (error, result) => (error === null ? resolve(result) : reject(error)));
  });
}

// Extra fields.

/** One block of an extra field: its id and data. */
export interface ExtraBlock {
  readonly id: number;
  readonly data: Uint8Array;
}

/** The blocks of an extra field, in order. A block that runs past the end ends the list. */
export function extraBlocks(extra: Uint8Array): ExtraBlock[] {
  const view = viewOf(extra);
  const blocks: ExtraBlock[] = [];
  for (let at = 0; at + 4 <= extra.length; ) {
    const size = view.getUint16(at + 2, true);
    const data = extra.subarray(at + 4, at + 4 + size);
    if (data.length < size) {
      break;
    }
    blocks.push({ id: view.getUint16(at, true), data });
    at += 4 + size;
  }
  return blocks;
}

/** The two extra fields the format code uses. */
export interface ExtraFields {
  /** The data of the zip64 field. */
  readonly zip64: Uint8Array | undefined;
  /** The modification time, in seconds since 1970. */
  readonly seconds: number | undefined;
}

/**
 * Takes the zip64 field and the modification time out of the extra field in `bytes[start, end)`, which is the whole array
 * when the range is left out. Walks the blocks as `extraBlocks` does but allocates nothing per block: the reader calls it
 * for every record of a directory.
 */
export function scanExtra(bytes: Uint8Array, start = 0, end = bytes.length): ExtraFields {
  let zip64: Uint8Array | undefined;
  let seconds: number | undefined;
  for (let at = start; at + 4 <= end; ) {
    const id = (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
    const size = (bytes[at + 2] ?? 0) | ((bytes[at + 3] ?? 0) << 8);
    const dataAt = at + 4;
    if (dataAt + size > end) {
      break;
    }
    if (id === EXTRA_ZIP64) {
      zip64 = bytes.subarray(dataAt, dataAt + size);
    } else if (id === EXTRA_TIMESTAMP && size >= 5 && ((bytes[dataAt] ?? 0) & 1) !== 0) {
      seconds = ((bytes[dataAt + 1] ?? 0) | ((bytes[dataAt + 2] ?? 0) << 8) | ((bytes[dataAt + 3] ?? 0) << 16) | ((bytes[dataAt + 4] ?? 0) << 24)) >>> 0;
    }
    at = dataAt + size;
  }
  return { zip64, seconds };
}

/**
 * Resolves the 32-bit fields of a central record against its zip64 field. Call it once per field in APPNOTE order (size,
 * compressed size, offset): a field that holds the marker takes the next 8-byte value, and keeps the marker when none is
 * left.
 */
export function zip64Resolver(data: Uint8Array | undefined): (value32: number) => number {
  let at = 0;
  return (value32) => {
    if (value32 !== MARKER_32 || data === undefined || at + 8 > data.length) {
      return value32;
    }
    const value = uint64(viewOf(data), at);
    at += 8;
    return value;
  };
}

/**
 * The sizes of a local header. Its zip64 field always carries both sizes, the original size first (APPNOTE 4.5.3), as soon
 * as either 32-bit field holds the marker. Without such a field the 32-bit values stand, marker included.
 */
export function localSizesOf(size32: number, compressedSize32: number, zip64: Uint8Array | undefined): { readonly size: number; readonly compressedSize: number } {
  if ((size32 !== MARKER_32 && compressedSize32 !== MARKER_32) || zip64 === undefined || zip64.length < 16) {
    return { size: size32, compressedSize: compressedSize32 };
  }
  const view = viewOf(zip64);
  return { size: uint64(view, 0), compressedSize: uint64(view, 8) };
}
