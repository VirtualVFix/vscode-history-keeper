// The parts of the storage port that go through `node:fs`, on real files in a temp folder: a read that stops at a bound
// (HK-37, HK-38).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readUpTo } from '../../../src/storage/localFiles';

describe('localFiles: readUpTo', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-keeper-local-')));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** A file in the temp folder holding `size` bytes counting up from 0, so a cut shows where it was made. */
  function fileOf(size: number): { readonly filePath: string; readonly bytes: Uint8Array } {
    const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251);
    const filePath = path.join(tempDir, 'data.bin');
    fs.writeFileSync(filePath, bytes);
    return { filePath, bytes };
  }

  it('HK-37: gives the first `limit` bytes of a larger file', async () => {
    const { filePath, bytes } = fileOf(200_000);
    assert.deepEqual(await readUpTo(filePath, 65_537), bytes.slice(0, 65_537));
  });

  it('HK-37: gives the whole of a file smaller than `limit`', async () => {
    const { filePath, bytes } = fileOf(1000);
    assert.deepEqual(await readUpTo(filePath, 1001), bytes);
  });

  it('HK-37: gives the whole of a file of exactly `limit` bytes', async () => {
    const { filePath, bytes } = fileOf(4096);
    assert.deepEqual(await readUpTo(filePath, 4096), bytes);
  });

  it('HK-37: gives nothing for a limit of 0', async () => {
    const { filePath } = fileOf(10);
    assert.equal((await readUpTo(filePath, 0)).byteLength, 0);
  });

  it('HK-37: gives nothing for an empty file', async () => {
    const { filePath } = fileOf(0);
    assert.equal((await readUpTo(filePath, 10)).byteLength, 0);
  });

  it('HK-37: rejects for a missing file', async () => {
    await assert.rejects(readUpTo(path.join(tempDir, 'missing.bin'), 10), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  });
});
