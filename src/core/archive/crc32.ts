// Table-driven CRC-32 with the zip polynomial. `zlib.crc32` needs Node 20.15, and VS Code 1.81 runs on Node 16.

/** The zip polynomial, bit-reversed for the right-shifting form below. */
const POLYNOMIAL = 0xedb88320;

const TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? POLYNOMIAL ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

/** CRC-32 of `data` as an unsigned number. Pass the result for the earlier bytes as `previous` to chain chunks. */
export function crc32(data: Uint8Array, previous = 0): number {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (const byte of data) {
    crc = (TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
