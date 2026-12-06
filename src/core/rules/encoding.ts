// The text encoding of a version's bytes: found from a byte order mark or from valid UTF-8, so a version is never read
// or written back in the wrong encoding.

/** An encoding History Keeper can read and write a version in. */
export type TextEncoding = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be';

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;
const UTF16LE_BOM = [0xff, 0xfe] as const;
const UTF16BE_BOM = [0xfe, 0xff] as const;

/** Whether `bytes` starts with `mark`. */
function startsWith(bytes: Uint8Array, mark: readonly number[]): boolean {
  return mark.every((byte, index) => bytes[index] === byte);
}

/** Whether `bytes` is valid UTF-8: the decoder is fatal, so overlong forms, surrogates and cut characters throw. */
function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The encoding of `bytes`: a byte order mark decides, else valid UTF-8 (empty included) is `utf8`. Undefined when
 * the encoding can't be told safely, such as Latin-1 bytes, or bytes with a NUL and no mark, which VS Code reads as
 * UTF-16 or as binary, never as UTF-8.
 */
export function detectEncoding(bytes: Uint8Array): TextEncoding | undefined {
  if (startsWith(bytes, UTF8_BOM)) {
    return 'utf8bom';
  }
  if (startsWith(bytes, UTF16LE_BOM)) {
    return 'utf16le';
  }
  if (startsWith(bytes, UTF16BE_BOM)) {
    return 'utf16be';
  }
  return !bytes.includes(0x00) && isValidUtf8(bytes) ? 'utf8' : undefined;
}

/** `bytes` without its first `count` bytes, as a view that starts at its own first byte. */
function skip(bytes: Uint8Array, count: number): Uint8Array {
  return bytes.subarray(Math.min(count, bytes.length));
}

/** The text of `bytes` read in `encoding`, without the byte order mark. */
export function decodeText(bytes: Uint8Array, encoding: TextEncoding): string {
  switch (encoding) {
    case 'utf8':
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    case 'utf8bom':
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(startsWith(bytes, UTF8_BOM) ? skip(bytes, 3) : bytes);
    case 'utf16le':
      return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(startsWith(bytes, UTF16LE_BOM) ? skip(bytes, 2) : bytes);
    case 'utf16be':
      return decodeUtf16be(startsWith(bytes, UTF16BE_BOM) ? skip(bytes, 2) : bytes);
  }
}

/** UTF-16BE text of `body`: swapped to little endian, which every Node build decodes. A last odd byte stays and decodes as U+FFFD. */
function decodeUtf16be(body: Uint8Array): string {
  const swapped = new Uint8Array(body.length);
  for (let i = 0; i + 1 < body.length; i += 2) {
    swapped[i] = body[i + 1] ?? 0;
    swapped[i + 1] = body[i] ?? 0;
  }
  if (body.length % 2 === 1) {
    swapped[body.length - 1] = body[body.length - 1] ?? 0;
  }
  return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(swapped);
}

/** `text` written in `encoding`, with the byte order mark for `utf8bom`, `utf16le` and `utf16be`. */
export function encodeText(text: string, encoding: TextEncoding): Uint8Array {
  switch (encoding) {
    case 'utf8':
      return new TextEncoder().encode(text);
    case 'utf8bom':
      return withMark(UTF8_BOM, new TextEncoder().encode(text));
    case 'utf16le':
      return withMark(UTF16LE_BOM, utf16Units(text, true));
    case 'utf16be':
      return withMark(UTF16BE_BOM, utf16Units(text, false));
  }
}

/** The UTF-16 code units of `text` as bytes, low byte first for little endian. */
function utf16Units(text: string, littleEndian: boolean): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < text.length; i++) {
    view.setUint16(i * 2, text.charCodeAt(i), littleEndian);
  }
  return out;
}

/** `body` behind `mark`, as one array. */
function withMark(mark: readonly number[], body: Uint8Array): Uint8Array {
  const out = new Uint8Array(mark.length + body.length);
  out.set(mark, 0);
  out.set(body, mark.length);
  return out;
}

/** The name of an encoding as messages show it, such as `UTF-16 LE`, or `an unknown encoding` for undefined. */
export function encodingLabel(encoding: TextEncoding | undefined): string {
  switch (encoding) {
    case 'utf8':
      return 'UTF-8';
    case 'utf8bom':
      return 'UTF-8 with BOM';
    case 'utf16le':
      return 'UTF-16 LE';
    case 'utf16be':
      return 'UTF-16 BE';
    case undefined:
      return 'an unknown encoding';
  }
}
