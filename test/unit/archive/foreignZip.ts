// Hand-built archives in layouts our writer never makes (data descriptors, zip64 records), as other zip tools write
// them, for the rewrite tests. Data, CRC and method come from `encodeEntry`; the headers around them are built here.
// Not a test file.
import { encodeEntry, toDosDateTime, type NewEntry } from '../../../src/core/archive/format';

/** A growing little-endian byte buffer. */
class ByteSink {
  private readonly bytes: number[] = [];

  get length(): number {
    return this.bytes.length;
  }

  u16(value: number): this {
    this.bytes.push(value & 0xff, (value >>> 8) & 0xff);
    return this;
  }

  u32(value: number): this {
    const v = value >>> 0;
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }

  u64(value: number): this {
    return this.u32(value % 0x100000000).u32(Math.floor(value / 0x100000000));
  }

  raw(data: Uint8Array): this {
    for (const byte of data) {
      this.bytes.push(byte);
    }
    return this;
  }

  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** Which foreign layout to build. */
export type ForeignLayout = 'dataDescriptor' | 'zip64';

const UTF8_FLAG = 0x0800;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const FFFF = 0xffff;
const FFFFFFFF = 0xffffffff;
const REGULAR_FILE = (0o100644 << 16) >>> 0;

/**
 * An archive of `entries` in a layout outside our write subset. `dataDescriptor`: flag bit 3, zero CRC and sizes in the
 * local headers, a signed 16-byte descriptor after each entry's data. `zip64`: sizes and offsets as 0xFFFFFFFF with the
 * real values in zip64 extras, a zip64 end record and locator, and an end record of 0xFFFF / 0xFFFFFFFF fields.
 */
export function foreignArchive(entries: readonly NewEntry[], layout: ForeignLayout): Uint8Array {
  const zip64 = layout === 'zip64';
  const descriptor = layout === 'dataDescriptor';
  const out = new ByteSink();
  const central = new ByteSink();
  for (const item of entries) {
    const { record, bytes } = encodeEntry(item, 0);
    const data = bytes.subarray(bytes.length - record.compressedSize);
    const { date, time } = toDosDateTime(item.mtimeMs);
    const offset = out.length;
    const flags = UTF8_FLAG | (descriptor ? DATA_DESCRIPTOR_FLAG : 0);
    const needed = zip64 ? 45 : 20;

    out.u32(0x04034b50).u16(needed).u16(flags).u16(record.method).u16(time).u16(date);
    if (descriptor) {
      out.u32(0).u32(0).u32(0);
    } else if (zip64) {
      out.u32(record.crc32).u32(FFFFFFFF).u32(FFFFFFFF);
    } else {
      out.u32(record.crc32).u32(record.compressedSize).u32(record.size);
    }
    out.u16(record.rawName.length).u16(zip64 ? 20 : 0).raw(record.rawName);
    if (zip64) {
      out.u16(0x0001).u16(16).u64(record.size).u64(record.compressedSize);
    }
    out.raw(data);
    if (descriptor) {
      out.u32(0x08074b50).u32(record.crc32).u32(record.compressedSize).u32(record.size);
    }

    central
      .u32(0x02014b50)
      .u16(0x031e)
      .u16(needed)
      .u16(flags)
      .u16(record.method)
      .u16(time)
      .u16(date)
      .u32(record.crc32)
      .u32(zip64 ? FFFFFFFF : record.compressedSize)
      .u32(zip64 ? FFFFFFFF : record.size)
      .u16(record.rawName.length)
      .u16(zip64 ? 28 : 0)
      .u16(0)
      .u16(0)
      .u16(0)
      .u32(REGULAR_FILE)
      .u32(zip64 ? FFFFFFFF : offset)
      .raw(record.rawName);
    if (zip64) {
      central.u16(0x0001).u16(24).u64(record.size).u64(record.compressedSize).u64(offset);
    }
  }
  const directoryOffset = out.length;
  const directorySize = central.length;
  out.raw(central.toBytes());
  if (zip64) {
    const zip64End = out.length;
    out
      .u32(0x06064b50)
      .u64(44)
      .u16(0x031e)
      .u16(45)
      .u32(0)
      .u32(0)
      .u64(entries.length)
      .u64(entries.length)
      .u64(directorySize)
      .u64(directoryOffset);
    out.u32(0x07064b50).u32(0).u64(zip64End).u32(1);
    out.u32(0x06054b50).u16(0).u16(0).u16(FFFF).u16(FFFF).u32(FFFFFFFF).u32(FFFFFFFF).u16(0);
  } else {
    out.u32(0x06054b50).u16(0).u16(0).u16(entries.length).u16(entries.length).u32(directorySize).u32(directoryOffset).u16(0);
  }
  return out.toBytes();
}
