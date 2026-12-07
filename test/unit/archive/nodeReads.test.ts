// What `read` on a `NodeArchiveFiles` handle returns: bytes that own their memory, not a view into a pooled or
// oversized Buffer, so a caller that keeps a result (a raw name, an entry's data) never pins or shares other memory.
import * as assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ArchiveHandle } from '../../../src/core/archive/ports';
import { NodeArchiveFiles } from '../../../src/storage/archiveFiles';
import { assertBytes, assertStandalone, noiseBytes } from './zipBytes';
import { makeTempDir, removeTempDir } from './zipTools';

describe('NodeArchiveFiles: reads own their bytes', () => {
  const files = new NodeArchiveFiles();
  const content = noiseBytes(10000, 21);
  let dir = '';
  let handle: ArchiveHandle | undefined;

  beforeEach(async () => {
    dir = makeTempDir('hk-node-reads-');
    const file = path.join(dir, 'history-2026-12.zip');
    writeFileSync(file, content);
    handle = await files.openRead(file);
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    removeTempDir(dir);
  });

  /** The open handle, or a failed assertion. */
  function opened(): ArchiveHandle {
    assert.ok(handle !== undefined, 'the test file did not open');
    return handle;
  }

  for (const [label, position, length] of [
    ['a small read', 100, 22],
    ['a 4-byte read at 0', 0, 4],
    ['a read of 4000 bytes', 3000, 4000],
    ['a large read', 0, 10000],
  ] as const) {
    it(`returns ${label} as a Uint8Array whose buffer is exactly its own length`, async () => {
      const bytes = await opened().read(position, length);
      assertBytes(bytes, content.subarray(position, position + length), label);
      assertStandalone(bytes, label);
    });
  }

  it('returns a read cut short by the end of the file as a Uint8Array whose buffer is exactly its own length', async () => {
    const bytes = await opened().read(9990, 50);
    assertBytes(bytes, content.subarray(9990), 'short read');
    assertStandalone(bytes, 'short read');
  });

  it('returns a read far past the length of the file as a Uint8Array whose buffer is exactly its own length', async () => {
    const bytes = await opened().read(0, 100000);
    assert.equal(bytes.length, content.length);
    assertStandalone(bytes, 'read of 100000 bytes from a 10000-byte file');
  });
});
