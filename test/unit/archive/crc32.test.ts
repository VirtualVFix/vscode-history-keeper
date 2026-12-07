// CRC-32 (the zip polynomial): known vectors, chaining chunks through `previous`, views into larger buffers, and a
// large buffer against an independent bitwise implementation.
import * as assert from 'node:assert/strict';
import { crc32 } from '../../../src/core/archive/crc32';
import { noiseBytes, referenceCrc32, utf8 } from './zipBytes';

describe('archive crc32: known vectors', () => {
  it('gives 0xCBF43926 for "123456789"', () => {
    assert.equal(crc32(utf8('123456789')), 0xcbf43926);
  });

  it('gives 0 for empty data', () => {
    assert.equal(crc32(new Uint8Array(0)), 0);
  });

  it('gives 0x414FA339 for the quick brown fox sentence', () => {
    assert.equal(crc32(utf8('The quick brown fox jumps over the lazy dog')), 0x414fa339);
  });

  it('gives 0xD202EF8D for one zero byte', () => {
    assert.equal(crc32(Uint8Array.of(0)), 0xd202ef8d);
  });

  it('gives 0xFFFFFFFF for four 0xFF bytes', () => {
    assert.equal(crc32(Uint8Array.of(0xff, 0xff, 0xff, 0xff)), 0xffffffff);
  });

  it('returns an unsigned value when the top bit is set', () => {
    const value = crc32(utf8('123456789'));
    assert.ok(value > 0x7fffffff, `expected an unsigned 32-bit value, got ${value}`);
  });
});

describe('archive crc32: chaining', () => {
  const data = utf8('history keeper keeps every saved version of a file');

  for (const split of [0, 1, 7, 25, data.length - 1, data.length]) {
    it(`gives the one-pass value when chained at byte ${split}`, () => {
      const first = crc32(data.subarray(0, split));
      assert.equal(crc32(data.subarray(split), first), crc32(data));
    });
  }

  it('gives the one-pass value when chained over many small chunks', () => {
    const big = noiseBytes(10000, 7);
    let value = 0;
    for (let at = 0; at < big.length; at += 333) {
      value = crc32(big.subarray(at, at + 333), value);
    }
    assert.equal(value, crc32(big));
  });

  it('returns previous unchanged for empty data', () => {
    assert.equal(crc32(new Uint8Array(0), 0xcbf43926), 0xcbf43926);
  });

  it('treats previous 0 as a fresh start', () => {
    assert.equal(crc32(utf8('123456789'), 0), 0xcbf43926);
  });
});

describe('archive crc32: buffers', () => {
  it('reads only the bytes of a view, not the whole underlying buffer', () => {
    const backing = utf8('xx123456789yy');
    assert.equal(crc32(backing.subarray(2, 11)), 0xcbf43926);
  });

  it('accepts a Buffer', () => {
    assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
  });

  it('has a bitwise reference CRC-32 that gives the known vectors', () => {
    assert.deepEqual(
      [referenceCrc32(utf8('123456789')), referenceCrc32(new Uint8Array(0)), referenceCrc32(Uint8Array.of(0))],
      [0xcbf43926, 0, 0xd202ef8d],
    );
  });

  it('matches an independent bitwise CRC-32 on a 3 MB buffer', () => {
    const big = noiseBytes(3 * 1024 * 1024, 42);
    assert.equal(crc32(big), referenceCrc32(big));
  });
});
