// Builds small .vsix files (zip archives) for the release script tests, with no dependency. By default each entry is
// laid out the way the packager's zip library writes it: deflated, sizes and CRC left out of the local header and given
// in a data descriptor after the data, so only the central directory holds them up front. A reader that trusts the local
// header alone gets sizes of 0. Not a test file, so mocha skips it.
import { deflateRawSync } from 'node:zlib';

/** One file in the archive. */
export interface ZipEntry {
  /** The path in the archive, with `/`. */
  name: string;
  data: Buffer | string;
  /** `deflate` (default) or `store` (no compression). */
  method?: 'deflate' | 'store';
  /** Sizes and CRC in a data descriptor after the data (default), or in the local header. */
  descriptor?: boolean;
}

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of `data`, as zip stores it. */
export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) {
    c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** A fixed DOS date and time, so the same entries always give the same bytes. */
const DOS_TIME = (12 << 11) | (0 << 5);
const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 8;

/** A zip archive of `entries`, in order. */
export function zipOf(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.method === 'store' ? 0 : 8;
    const stored = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const descriptor = entry.descriptor ?? true;
    // Bit 11: the name is UTF-8. Bit 3: sizes and CRC follow the data.
    const flags = 0x0800 | (descriptor ? 0x0008 : 0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(descriptor ? 0 : crc, 14);
    local.writeUInt32LE(descriptor ? 0 : stored.length, 18);
    local.writeUInt32LE(descriptor ? 0 : raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const parts = [local, name, stored];
    if (descriptor) {
      const trailer = Buffer.alloc(16);
      trailer.writeUInt32LE(0x08074b50, 0);
      trailer.writeUInt32LE(crc, 4);
      trailer.writeUInt32LE(stored.length, 8);
      trailer.writeUInt32LE(raw.length, 12);
      parts.push(trailer);
    }
    const localBytes = Buffer.concat(parts);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));

    locals.push(localBytes);
    offset += localBytes.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, directory, end]);
}

/** Bytes that don't compress, so half of an archive that holds them is clearly not all of it. */
export const BUNDLE_BYTES = Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 7919 + ((i * i) >> 3)) & 0xff));

/** What to put in a crafted .vsix besides the usual packager files. */
export interface VsixOptions {
  /** How `extension/package.json` is compressed. Defaults to deflate. */
  manifestMethod?: 'deflate' | 'store';
  /** Entries added after the usual ones. */
  extra?: readonly ZipEntry[];
}

/**
 * A .vsix as the packager lays it out: `extension.vsixmanifest`, `[Content_Types].xml`, `extension/package.json` holding
 * `manifest` (an object is written as 2-space JSON, a string as it is, null leaves the entry out), and a bundle.
 */
export function vsixOf(manifest: unknown, options: VsixOptions = {}): Buffer {
  const entries: ZipEntry[] = [
    { name: 'extension.vsixmanifest', data: '<?xml version="1.0" encoding="utf-8"?>\n<PackageManifest Version="2.0.0"></PackageManifest>\n' },
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="utf-8"?>\n<Types></Types>\n' },
  ];
  if (manifest !== null) {
    const text = typeof manifest === 'string' ? manifest : `${JSON.stringify(manifest, null, 2)}\n`;
    entries.push({ name: 'extension/package.json', data: text, method: options.manifestMethod ?? 'deflate' });
  }
  entries.push({ name: 'extension/dist/extension.js', data: BUNDLE_BYTES, method: 'store' });
  entries.push(...(options.extra ?? []));
  return zipOf(entries);
}
