// mayServeMoved: whether the content provider serves the archived entry for a plain version path the sweep or the
// migration moved. It serves it when it served nothing for that document yet, or when the entry has the size and CRC-32
// of the bytes it served before.
import * as assert from 'node:assert/strict';
import { mayServeMoved } from '../../../src/documents/servedBytes';

describe('mayServeMoved', () => {
  it('serves the entry when nothing was served yet, as for an editor restored after a reload', () => {
    assert.equal(mayServeMoved(undefined, { size: 12, crc32: 0x1234abcd }), true);
  });

  it('serves the entry when its size and CRC-32 are those of the bytes served before', () => {
    assert.equal(mayServeMoved({ size: 12, crc32: 0x1234abcd }, { size: 12, crc32: 0x1234abcd }), true);
  });

  it('serves an empty entry when an empty file was served before', () => {
    assert.equal(mayServeMoved({ size: 0, crc32: 0 }, { size: 0, crc32: 0 }), true);
  });

  it('serves an entry whose CRC-32 has the top bit set when the same one was served', () => {
    assert.equal(mayServeMoved({ size: 3, crc32: 0xffffffff }, { size: 3, crc32: 0xffffffff }), true);
  });

  it('does not serve an entry of another size', () => {
    assert.equal(mayServeMoved({ size: 12, crc32: 0x1234abcd }, { size: 13, crc32: 0x1234abcd }), false);
  });

  it('does not serve an entry of the same size with another CRC-32', () => {
    assert.equal(mayServeMoved({ size: 12, crc32: 0x1234abcd }, { size: 12, crc32: 0x1234abce }), false);
  });

  it('does not serve an entry whose size and CRC-32 both differ', () => {
    assert.equal(mayServeMoved({ size: 12, crc32: 0x1234abcd }, { size: 5, crc32: 7 }), false);
  });

  it('does not serve a non-empty entry where an empty file was served before', () => {
    assert.equal(mayServeMoved({ size: 0, crc32: 0 }, { size: 4, crc32: 0 }), false);
  });
});
