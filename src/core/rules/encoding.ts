// The text encoding of a version's bytes: found from a byte order mark whose body decodes losslessly, or from valid
// UTF-8, so a version is never read or written back in the wrong encoding.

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

/** The UTF-16 code unit at byte `index` of `body`, low byte first. */
function unitAt(body: Uint8Array, index: number): number {
  return (body[index] ?? 0) | ((body[index + 1] ?? 0) << 8);
}

/** Whether `unit` is a UTF-16 high (leading) surrogate. */
function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/** Whether `unit` is a UTF-16 low (trailing) surrogate. */
function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** Whether `body` is little-endian UTF-16 that decodes without a replacement: an even length and every surrogate paired. */
function isValidUtf16le(body: Uint8Array): boolean {
  if (body.length % 2 !== 0) {
    return false;
  }
  for (let index = 0; index < body.length; index += 2) {
    const unit = unitAt(body, index);
    if (isLowSurrogate(unit)) {
      return false;
    }
    if (isHighSurrogate(unit)) {
      // The pair's second unit is skipped, so a low surrogate is never read on its own.
      if (index + 2 >= body.length || !isLowSurrogate(unitAt(body, index + 2))) {
        return false;
      }
      index += 2;
    }
  }
  return true;
}

/** An encoding that has a byte order mark. */
type MarkedEncoding = Exclude<TextEncoding, 'utf8'>;

/** The encoding that a byte order mark at the start of `bytes` names, or undefined when there is no mark. */
function markedEncoding(bytes: Uint8Array): MarkedEncoding | undefined {
  if (startsWith(bytes, UTF8_BOM)) {
    return 'utf8bom';
  }
  if (startsWith(bytes, UTF16LE_BOM)) {
    return 'utf16le';
  }
  return startsWith(bytes, UTF16BE_BOM) ? 'utf16be' : undefined;
}

/** Whether the bytes after the mark of `bytes` decode in `encoding` with no replacement character. */
function hasLosslessBody(bytes: Uint8Array, encoding: MarkedEncoding): boolean {
  switch (encoding) {
    case 'utf8bom':
      return isValidUtf8(skip(bytes, UTF8_BOM.length));
    case 'utf16le':
      return isValidUtf16le(skip(bytes, UTF16LE_BOM.length));
    case 'utf16be':
      return isValidUtf16le(swapBytes(skip(bytes, UTF16BE_BOM.length)));
  }
}

/**
 * The encoding of `bytes`: a byte order mark decides when the body after it decodes losslessly, else valid UTF-8
 * (empty included) is `utf8`. Undefined when the encoding can't be told safely: Latin-1 bytes, a mark over a body that
 * would need a replacement character, or bytes with a NUL and no mark, which VS Code reads as UTF-16 or as binary,
 * never as UTF-8.
 */
export function detectEncoding(bytes: Uint8Array): TextEncoding | undefined {
  const marked = markedEncoding(bytes);
  if (marked !== undefined) {
    return hasLosslessBody(bytes, marked) ? marked : undefined;
  }
  return !bytes.includes(0x00) && isValidUtf8(bytes) ? 'utf8' : undefined;
}

/** `bytes` without its first `count` bytes, as a view that starts at its own first byte. */
function skip(bytes: Uint8Array, count: number): Uint8Array {
  return bytes.subarray(Math.min(count, bytes.length));
}

/**
 * The text of `bytes` read in `encoding`, without the byte order mark. Lossless for bytes that `detectEncoding` named
 * `encoding`; any other bytes decode with U+FFFD in place of what can't be read.
 */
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

/** A copy of `body` with each pair of bytes swapped, so big-endian UTF-16 reads as little endian. A last odd byte stays. */
function swapBytes(body: Uint8Array): Uint8Array {
  const swapped = new Uint8Array(body.length);
  for (let i = 0; i + 1 < body.length; i += 2) {
    swapped[i] = body[i + 1] ?? 0;
    swapped[i + 1] = body[i] ?? 0;
  }
  if (body.length % 2 === 1) {
    swapped[body.length - 1] = body[body.length - 1] ?? 0;
  }
  return swapped;
}

/** UTF-16BE text of `body`: swapped to little endian, which every Node build decodes. A last odd byte decodes as U+FFFD. */
function decodeUtf16be(body: Uint8Array): string {
  return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(swapBytes(body));
}

/**
 * The text of `bytes` for reading only. Bytes that `detectEncoding` names show as their exact text. Bytes with a mark
 * that don't decode losslessly still show in the marked encoding, with U+FFFD for what can't be read, so a diff of
 * them reads. Any other bytes show as UTF-8 with U+FFFD for bad bytes.
 */
export function displayText(bytes: Uint8Array): string {
  return decodeText(bytes, detectEncoding(bytes) ?? markedEncoding(bytes) ?? 'utf8');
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
