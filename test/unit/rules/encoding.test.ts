// The encoding of a version's bytes: a byte order mark decides when the body after it decodes losslessly, else valid
// UTF-8, else unknown. Decoding drops the mark, encoding writes it, and the two give back the same text and the same
// encoding. displayText shows any bytes, lossless or not, for reading only.
import * as assert from 'node:assert/strict';
import { decodeText, detectEncoding, displayText, encodeText, encodingLabel, type TextEncoding } from '../../../src/core/rules/encoding';

/** Text with a Latin letter, a symbol from the BMP, a character outside it (a surrogate pair) and a CRLF. */
const TEXT = 'héllo ✓ 𝄞\r\n';
const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];
/** U+FFFD, what a decoder puts in place of bytes it can't read. */
const REPLACEMENT = String.fromCharCode(0xfffd);
const ALL: readonly TextEncoding[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be'];

/** A plain `Uint8Array` (not a Buffer) of `parts`, joined. */
function bytes(...parts: readonly (readonly number[] | Uint8Array)[]): Uint8Array {
  return new Uint8Array(parts.flatMap((part) => [...part]));
}

/** `text` as UTF-16LE code units, no mark. */
function utf16le(text: string): number[] {
  return [...Buffer.from(text, 'utf16le')];
}

/** `text` as UTF-16BE code units, no mark. */
function utf16be(text: string): number[] {
  const le = utf16le(text);
  const be: number[] = [];
  for (let i = 0; i + 1 < le.length; i += 2) {
    be.push(le[i + 1] ?? 0, le[i] ?? 0);
  }
  return be;
}

/** `text` as UTF-8, no mark. */
function utf8(text: string): number[] {
  return [...Buffer.from(text, 'utf8')];
}

describe('detectEncoding', () => {
  it('reads UTF-16LE from the FF FE mark', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le(TEXT))), 'utf16le');
  });

  it('reads UTF-16BE from the FE FF mark', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be(TEXT))), 'utf16be');
  });

  it('reads UTF-8 with a mark from the EF BB BF mark', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, utf8(TEXT))), 'utf8bom');
  });

  it('reads a file that holds only a UTF-8 mark as UTF-8 with a mark', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM)), 'utf8bom');
  });

  it('reads a file that holds only a UTF-16LE mark as UTF-16LE', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM)), 'utf16le');
  });

  it('reads a file that holds only a UTF-16BE mark as UTF-16BE', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM)), 'utf16be');
  });

  it('reads an empty file as UTF-8', () => {
    assert.equal(detectEncoding(new Uint8Array(0)), 'utf8');
  });

  it('reads plain ASCII as UTF-8', () => {
    assert.equal(detectEncoding(bytes(utf8('const a = 1;\n'))), 'utf8');
  });

  it('reads valid UTF-8 with non-ASCII text and no mark as UTF-8', () => {
    assert.equal(detectEncoding(bytes(utf8(TEXT))), 'utf8');
  });

  it('gives undefined for Latin-1 bytes that are not valid UTF-8', () => {
    assert.equal(detectEncoding(bytes([0x63, 0x61, 0x66, 0xe9, 0x0a])), undefined);
  });

  it('gives undefined for a lone 0xE9 byte', () => {
    assert.equal(detectEncoding(bytes([0xe9])), undefined);
  });

  it('gives undefined for UTF-8 cut off in the middle of a character', () => {
    assert.equal(detectEncoding(bytes(utf8('ok '), [0xe2, 0x9c])), undefined);
  });

  it('gives undefined for an encoded surrogate, which UTF-8 does not allow', () => {
    assert.equal(detectEncoding(bytes([0x61, 0xed, 0xa0, 0x80])), undefined);
  });

  it('gives undefined for an overlong UTF-8 form', () => {
    assert.equal(detectEncoding(bytes([0xc0, 0xaf])), undefined);
  });

  // VS Code reads a file without a mark that holds NUL bytes as UTF-16 or as binary, never as UTF-8.
  it('gives undefined for UTF-16LE text without a mark', () => {
    assert.equal(detectEncoding(new Uint8Array(Buffer.from('hi there\n', 'utf16le'))), undefined);
  });

  it('gives undefined for UTF-16BE text without a mark', () => {
    assert.equal(detectEncoding(bytes(utf16be('hi there\n'))), undefined);
  });

  it('gives undefined for ASCII text without a mark that holds one NUL byte', () => {
    assert.equal(detectEncoding(bytes(utf8('const a'), [0x00], utf8(' = 1;\n'))), undefined);
  });

  it('gives undefined for a file that holds only a NUL byte', () => {
    assert.equal(detectEncoding(bytes([0x00])), undefined);
  });

  it('still reads UTF-16LE text with a mark as UTF-16LE, NUL bytes and all', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le('hi there\n'))), 'utf16le');
  });

  it('still reads UTF-16BE text with a mark as UTF-16BE, NUL bytes and all', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be('hi there\n'))), 'utf16be');
  });

  it('still reads UTF-8 with a mark that holds a NUL byte as UTF-8 with a mark', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, utf8('a'), [0x00], utf8('b\n'))), 'utf8bom');
  });

  it('reads the bytes of a view that starts partway into a larger buffer, not the whole buffer', () => {
    const whole = bytes([0xe9, 0xe9], UTF16LE_BOM, utf16le('hi'));
    assert.equal(detectEncoding(whole.subarray(2)), 'utf16le');
  });
});

// HK-02: a mark names the encoding only when the body after it decodes losslessly with a fatal decoder. Anything else
// is unknown, so restore never turns a bad byte into U+FFFD and writes that back.
describe('detectEncoding: a mark counts only when the body after it decodes losslessly', () => {
  // The odd-length cases with text before the last byte are under decodeText, where they replaced the old U+FFFD tests.
  it('HK-02: gives undefined for a UTF-16LE mark followed by a single byte', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, [0x41])), undefined);
  });

  it('HK-02: gives undefined for a UTF-16BE mark followed by a single byte', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, [0x41])), undefined);
  });

  it('HK-02: gives undefined for a UTF-16LE body with a high surrogate followed by a plain character', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le('a'), [0x00, 0xd8], utf16le('b'))), undefined);
  });

  it('HK-02: gives undefined for a UTF-16LE body that ends with a high surrogate', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le('ab'), [0x3d, 0xd8])), undefined);
  });

  it('HK-02: gives undefined for a UTF-16LE body with a low surrogate that no high one comes before', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le('a'), [0x1e, 0xdd], utf16le('b'))), undefined);
  });

  it('HK-02: gives undefined for a UTF-16BE body with a high surrogate followed by a plain character', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be('a'), [0xd8, 0x00], utf16be('b'))), undefined);
  });

  it('HK-02: gives undefined for a UTF-16BE body that ends with a high surrogate', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be('ab'), [0xd8, 0x3d])), undefined);
  });

  it('HK-02: gives undefined for a UTF-16BE body with a low surrogate that no high one comes before', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be('a'), [0xdd, 0x1e], utf16be('b'))), undefined);
  });

  it('HK-02: gives undefined for a UTF-8 mark followed by a Latin-1 byte that is not valid UTF-8', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, utf8('caf'), [0xe9, 0x0a])), undefined);
  });

  it('HK-02: gives undefined for a UTF-8 mark followed by UTF-8 cut off in the middle of a character', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, utf8('ok '), [0xe2, 0x9c])), undefined);
  });

  it('HK-02: gives undefined for a UTF-8 mark followed by an overlong UTF-8 form', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, [0xc0, 0xaf])), undefined);
  });

  it('HK-02: gives undefined for a UTF-8 mark followed by an encoded surrogate', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, [0x61, 0xed, 0xa0, 0x80])), undefined);
  });

  it('HK-02: still reads UTF-16LE when the body ends with a whole surrogate pair', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le('a 𝄞'))), 'utf16le');
  });

  it('HK-02: still reads UTF-16BE when the body ends with a whole surrogate pair', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be('a 𝄞'))), 'utf16be');
  });

  it('HK-02: still reads UTF-8 with a mark when the body is valid UTF-8 with an astral character', () => {
    assert.equal(detectEncoding(bytes(UTF8_BOM, utf8('a 𝄞'))), 'utf8bom');
  });

  it('HK-02: checks only the bytes of a view, not a bad byte in the larger buffer after it', () => {
    const whole = bytes(UTF16LE_BOM, utf16le('hi'), [0x21]);
    assert.equal(detectEncoding(whole.subarray(0, whole.length - 1)), 'utf16le');
  });
});

describe('decodeText', () => {
  it('decodes UTF-16LE with non-ASCII text and an astral character exactly, without the mark', () => {
    assert.equal(decodeText(bytes(UTF16LE_BOM, utf16le(TEXT)), 'utf16le'), TEXT);
  });

  it('decodes UTF-16BE exactly, without the mark', () => {
    assert.equal(decodeText(bytes(UTF16BE_BOM, utf16be(TEXT)), 'utf16be'), TEXT);
  });

  it('decodes UTF-8 with a mark and drops the mark', () => {
    assert.equal(decodeText(bytes(UTF8_BOM, utf8(TEXT)), 'utf8bom'), TEXT);
  });

  it('decodes plain ASCII as it is', () => {
    assert.equal(decodeText(bytes(utf8('const a = 1;\n')), 'utf8'), 'const a = 1;\n');
  });

  it('decodes plain UTF-8 with non-ASCII text exactly', () => {
    assert.equal(decodeText(bytes(utf8(TEXT)), 'utf8'), TEXT);
  });

  it('decodes an empty file to an empty string', () => {
    assert.equal(decodeText(new Uint8Array(0), 'utf8'), '');
  });

  it('decodes a file that holds only a mark to an empty string', () => {
    assert.equal(decodeText(bytes(UTF8_BOM), 'utf8bom'), '');
    assert.equal(decodeText(bytes(UTF16LE_BOM), 'utf16le'), '');
    assert.equal(decodeText(bytes(UTF16BE_BOM), 'utf16be'), '');
  });

  // HK-02: an odd-length UTF-16 body used to decode here with U+FFFD for its last byte. Such bytes are unknown now
  // (see the HK-02 detectEncoding tests), so decodeText never gets them: restore copies them as they are.
  it('HK-02: calls a UTF-16LE snapshot with a body of odd length unknown, so restore never decodes it', () => {
    assert.equal(detectEncoding(bytes(UTF16LE_BOM, utf16le('hi'), [0x21])), undefined);
  });

  it('HK-02: calls a UTF-16BE snapshot with a body of odd length unknown, so restore never decodes it', () => {
    assert.equal(detectEncoding(bytes(UTF16BE_BOM, utf16be('hi'), [0x00])), undefined);
  });

  it('decodes a view that starts partway into a larger buffer from its own first byte', () => {
    const whole = bytes(utf8('junk'), UTF16LE_BOM, utf16le(TEXT));
    assert.equal(decodeText(whole.subarray(4), 'utf16le'), TEXT);
  });
});

// HK-02: what a history document shows. Lossless bytes show their exact text. Bytes that start with a UTF-16 mark but
// are not lossless still show in the marked byte order, U+FFFD for the bad bytes, so a diff reads. Any other unknown
// bytes show as UTF-8 with replacement characters.
describe('displayText', () => {
  it('HK-02: shows UTF-16LE with a mark as its exact text, without the mark', () => {
    assert.equal(displayText(bytes(UTF16LE_BOM, utf16le(TEXT))), TEXT);
  });

  it('HK-02: shows UTF-16BE with a mark as its exact text, without the mark', () => {
    assert.equal(displayText(bytes(UTF16BE_BOM, utf16be(TEXT))), TEXT);
  });

  it('HK-02: shows UTF-8 with a mark as its exact text, without the mark', () => {
    assert.equal(displayText(bytes(UTF8_BOM, utf8(TEXT))), TEXT);
  });

  it('HK-02: shows plain UTF-8 as its exact text', () => {
    assert.equal(displayText(bytes(utf8(TEXT))), TEXT);
  });

  it('HK-02: shows an empty file as an empty string', () => {
    assert.equal(displayText(new Uint8Array(0)), '');
  });

  it('HK-02: shows a file that holds only a UTF-16LE mark as an empty string', () => {
    assert.equal(displayText(bytes(UTF16LE_BOM)), '');
  });

  it('HK-02: shows a UTF-16LE body of odd length in little-endian order with U+FFFD for the last byte', () => {
    assert.equal(displayText(bytes(UTF16LE_BOM, utf16le('hi'), [0x21])), `hi${REPLACEMENT}`);
  });

  it('HK-02: shows a UTF-16BE body of odd length in big-endian order with U+FFFD for the last byte', () => {
    assert.equal(displayText(bytes(UTF16BE_BOM, utf16be('hi'), [0x00])), `hi${REPLACEMENT}`);
  });

  it('HK-02: shows a UTF-16LE mark followed by a single byte as one U+FFFD', () => {
    assert.equal(displayText(bytes(UTF16LE_BOM, [0x41])), REPLACEMENT);
  });

  it('HK-02: shows a UTF-16LE body with an unpaired high surrogate in little-endian order with U+FFFD in its place', () => {
    assert.equal(displayText(bytes(UTF16LE_BOM, utf16le('a'), [0x00, 0xd8], utf16le('b'))), `a${REPLACEMENT}b`);
  });

  it('HK-02: shows a UTF-16BE body with an unpaired high surrogate in big-endian order with U+FFFD in its place', () => {
    assert.equal(displayText(bytes(UTF16BE_BOM, utf16be('a'), [0xd8, 0x00], utf16be('b'))), `a${REPLACEMENT}b`);
  });

  it('HK-02: shows a UTF-16BE body with a lone low surrogate in big-endian order with U+FFFD in its place', () => {
    assert.equal(displayText(bytes(UTF16BE_BOM, utf16be('a'), [0xdd, 0x1e], utf16be('b'))), `a${REPLACEMENT}b`);
  });

  it('HK-02: shows Latin-1 bytes without a mark as UTF-8 with U+FFFD for the bad byte', () => {
    assert.equal(displayText(bytes([0x63, 0x61, 0x66, 0xe9, 0x0a])), `caf${REPLACEMENT}\n`);
  });

  it('HK-02: shows ASCII text without a mark that holds a NUL byte as UTF-8, NUL and all', () => {
    assert.equal(displayText(bytes(utf8('a'), [0x00], utf8('b\n'))), 'a\u0000b\n');
  });

  // Whether the UTF-8 mark itself shows as U+FEFF is left open: only the body is pinned.
  it('HK-02: shows a UTF-8 mark followed by invalid UTF-8 as UTF-8 with U+FFFD for the bad byte', () => {
    const shown = displayText(bytes(UTF8_BOM, utf8('caf'), [0xe9, 0x0a]));
    const body = shown.startsWith(String.fromCharCode(0xfeff)) ? shown.slice(1) : shown;
    assert.equal(body, `caf${REPLACEMENT}\n`);
  });

  it('HK-02: shows the bytes of a view that starts partway into a larger buffer from its own first byte', () => {
    const whole = bytes(utf8('junk'), UTF16LE_BOM, utf16le('hi'), [0x21]);
    assert.equal(displayText(whole.subarray(4)), `hi${REPLACEMENT}`);
  });
});

describe('encodeText', () => {
  it('writes UTF-8 without a mark', () => {
    assert.deepEqual([...encodeText(TEXT, 'utf8')], utf8(TEXT));
  });

  it('writes UTF-8 with the EF BB BF mark first', () => {
    assert.deepEqual([...encodeText(TEXT, 'utf8bom')], [...UTF8_BOM, ...utf8(TEXT)]);
  });

  it('writes UTF-16LE with the FF FE mark first', () => {
    assert.deepEqual([...encodeText(TEXT, 'utf16le')], [...UTF16LE_BOM, ...utf16le(TEXT)]);
  });

  it('writes UTF-16BE with the FE FF mark first, high byte first', () => {
    assert.deepEqual([...encodeText(TEXT, 'utf16be')], [...UTF16BE_BOM, ...utf16be(TEXT)]);
  });

  it('writes an empty text as no bytes in UTF-8', () => {
    assert.equal(encodeText('', 'utf8').length, 0);
  });

  it('writes an empty text as the mark alone in the encodings that have one', () => {
    assert.deepEqual([...encodeText('', 'utf8bom')], UTF8_BOM);
    assert.deepEqual([...encodeText('', 'utf16le')], UTF16LE_BOM);
    assert.deepEqual([...encodeText('', 'utf16be')], UTF16BE_BOM);
  });

  for (const encoding of ALL) {
    it(`gives back ${encoding} when the written bytes are detected`, () => {
      assert.equal(detectEncoding(encodeText(TEXT, encoding)), encoding);
    });

    it(`gives back the same non-ASCII text with an astral character when ${encoding} bytes are decoded`, () => {
      assert.equal(decodeText(encodeText(TEXT, encoding), encoding), TEXT);
    });
  }
});

describe('encodingLabel', () => {
  const labels: readonly (readonly [TextEncoding | undefined, string])[] = [
    ['utf8', 'UTF-8'],
    ['utf8bom', 'UTF-8 with BOM'],
    ['utf16le', 'UTF-16 LE'],
    ['utf16be', 'UTF-16 BE'],
    [undefined, 'an unknown encoding'],
  ];
  for (const [encoding, label] of labels) {
    it(`names ${encoding ?? 'undefined'} "${label}"`, () => {
      assert.equal(encodingLabel(encoding), label);
    });
  }
});
