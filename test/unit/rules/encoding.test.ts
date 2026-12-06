// The encoding of a version's bytes: a byte order mark decides, else valid UTF-8, else unknown. Decoding drops the
// mark, encoding writes it, and the two give back the same text and the same encoding.
import * as assert from 'node:assert/strict';
import { decodeText, detectEncoding, encodeText, encodingLabel, type TextEncoding } from '../../../src/core/rules/encoding';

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

  it('decodes a UTF-16LE body of odd length without throwing, with a replacement character for the last byte', () => {
    assert.equal(decodeText(bytes(UTF16LE_BOM, utf16le('hi'), [0x21]), 'utf16le'), `hi${REPLACEMENT}`);
  });

  it('decodes a UTF-16BE body of odd length without throwing, with a replacement character for the last byte', () => {
    assert.equal(decodeText(bytes(UTF16BE_BOM, utf16be('hi'), [0x00]), 'utf16be'), `hi${REPLACEMENT}`);
  });

  it('decodes a view that starts partway into a larger buffer from its own first byte', () => {
    const whole = bytes(utf8('junk'), UTF16LE_BOM, utf16le(TEXT));
    assert.equal(decodeText(whole.subarray(4), 'utf16le'), TEXT);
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
