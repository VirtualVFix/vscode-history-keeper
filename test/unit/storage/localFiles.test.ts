// The parts of the storage port that go through `node:fs`, on real files in a temp folder: a read that stops at a bound
// (HK-37, HK-38), and an exclusive create that removes after a failure only the file it made itself (HK-01).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNewFile, NODE_CREATE_STEPS, readUpTo, readUpToWith, type CreateSteps, type ReadSteps } from '../../../src/storage/localFiles';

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

describe('localFiles: readUpTo reads in bounded chunks, whatever the limit (HK-37)', () => {
  /** The largest buffer a read may be given: one chunk. */
  const CHUNK = 64 * 1024;

  /** A file the fake steps read from, and where the last read stopped. */
  interface FakeHandle {
    readonly data: Uint8Array;
    position: number;
    closed: boolean;
  }

  /** What one read asked for. */
  interface RecordedRead {
    readonly buffer: Uint8Array;
    readonly offset: number;
    readonly length: number;
    readonly returned: number;
  }

  /**
   * Steps over `data` in memory that record each read. `perRead` caps the bytes one read gives, as a short read from a
   * pipe or a network disk does.
   */
  function recordingSteps(data: Uint8Array, perRead = Number.POSITIVE_INFINITY): { steps: ReadSteps<FakeHandle>; reads: RecordedRead[]; handle: () => FakeHandle | undefined } {
    const reads: RecordedRead[] = [];
    let opened: FakeHandle | undefined;
    const steps: ReadSteps<FakeHandle> = {
      open: async () => {
        opened = { data, position: 0, closed: false };
        return opened;
      },
      read: async (handle, buffer, offset, length) => {
        const piece = handle.data.subarray(handle.position, handle.position + Math.min(length, perRead));
        buffer.set(piece, offset);
        handle.position += piece.byteLength;
        reads.push({ buffer, offset, length, returned: piece.byteLength });
        return piece.byteLength;
      },
      close: async (handle) => {
        handle.closed = true;
      },
    };
    return { steps, reads, handle: () => opened };
  }

  /** `size` bytes counting up from 0, so a cut or a misplaced piece shows. */
  function bytesOf(size: number): Uint8Array {
    return Uint8Array.from({ length: size }, (_, i) => i % 251);
  }

  /**
   * Fails unless every buffer a read was given is at most one chunk, and all the buffers together hold no more than what
   * was read and one chunk.
   */
  function assertBoundedBuffers(reads: readonly RecordedRead[]): void {
    const buffers = new Set(reads.map((read) => read.buffer));
    for (const buffer of buffers) {
      assert.ok(buffer.byteLength <= CHUNK, `a read was given a buffer of ${buffer.byteLength} bytes, over ${CHUNK}`);
    }
    const allocated = [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0);
    const read = reads.reduce((sum, recorded) => sum + recorded.returned, 0);
    assert.ok(allocated <= read + CHUNK, `buffers of ${allocated} bytes for ${read} bytes read`);
  }

  it('reads a tiny file with a 4 GiB limit through one chunk-sized buffer, and gives its bytes', async () => {
    const data = bytesOf(10);
    const { steps, reads, handle } = recordingSteps(data);
    assert.deepEqual(await readUpToWith('/tiny.bin', 4 * 1024 * 1024 * 1024, steps), data);
    assertBoundedBuffers(reads);
    assert.equal(reads.at(-1)?.returned, 0, 'the read stopped before the end of the file');
    assert.equal(handle()?.closed, true);
  });

  it('reads a file across chunk boundaries, in short reads too, and gives its bytes in order', async () => {
    const data = bytesOf(3 * CHUNK + 1234);
    for (const perRead of [Number.POSITIVE_INFINITY, 1000]) {
      const { steps, reads } = recordingSteps(data, perRead);
      assert.deepEqual(await readUpToWith('/across.bin', 1024 * 1024 * 1024, steps), data, `reads of at most ${perRead} bytes`);
      assertBoundedBuffers(reads);
    }
  });

  it('gives the whole of a file of exactly `limit` bytes, and asks for nothing past it', async () => {
    const limit = CHUNK + 4464;
    const data = bytesOf(limit);
    const { steps, reads } = recordingSteps(data);
    assert.deepEqual(await readUpToWith('/exact.bin', limit, steps), data);
    assertBoundedBuffers(reads);
    assert.equal(
      reads.reduce((sum, read) => sum + read.length, 0),
      limit,
      'the reads asked for more or less than the limit',
    );
  });

  it('gives the first `limit` bytes of a larger file, and asks for nothing past them', async () => {
    const limit = CHUNK + 4464;
    const data = bytesOf(3 * CHUNK);
    const { steps, reads } = recordingSteps(data);
    assert.deepEqual(await readUpToWith('/larger.bin', limit, steps), data.slice(0, limit));
    assertBoundedBuffers(reads);
    assert.equal(
      reads.reduce((sum, read) => sum + read.length, 0),
      limit,
      'the reads asked for more or less than the limit',
    );
  });
});

describe('localFiles: createNewFile (HK-01)', () => {
  let tempDir = '';
  let target = '';
  const DATA = new TextEncoder().encode('the version bytes');

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-keeper-create-')));
    target = path.join(tempDir, 'main_20261204110000.ts');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** An error with an errno code, as `node:fs` gives. */
  function errno(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: injected`), { code });
  }

  /** The real steps with `changes` in place of some. */
  function stepsWith(changes: Partial<CreateSteps>): CreateSteps {
    return { ...NODE_CREATE_STEPS, ...changes };
  }

  /** Whether the call rejected with the error whose code is `code`. */
  function withCode(code: string): (error: NodeJS.ErrnoException) => boolean {
    return (error) => error.code === code;
  }

  it('HK-01: creates the file with the bytes where nothing is', async () => {
    await createNewFile(target, DATA);
    assert.deepEqual(new Uint8Array(fs.readFileSync(target)), DATA);
  });

  it('HK-01: flushes the bytes before it returns', async () => {
    const calls: string[] = [];
    await createNewFile(
      target,
      DATA,
      stepsWith({
        write: async (handle, data) => {
          calls.push('write');
          await NODE_CREATE_STEPS.write(handle, data);
        },
        sync: async (handle) => {
          calls.push('sync');
          await NODE_CREATE_STEPS.sync(handle);
        },
        close: async (handle) => {
          calls.push('close');
          await NODE_CREATE_STEPS.close(handle);
        },
      }),
    );
    assert.deepEqual(calls, ['write', 'sync', 'close']);
  });

  it('HK-01: rejects with EEXIST and leaves a file at the name byte for byte', async () => {
    fs.writeFileSync(target, 'someone else');
    await assert.rejects(createNewFile(target, DATA), withCode('EEXIST'));
    assert.equal(fs.readFileSync(target, 'utf8'), 'someone else');
  });

  it('HK-01: rejects with EEXIST at a link and never writes through it', async function () {
    if (process.platform === 'win32') {
      // Creating a symbolic link needs a privilege there.
      this.skip();
    }
    const elsewhere = path.join(tempDir, 'elsewhere.txt');
    fs.writeFileSync(elsewhere, 'not ours');
    fs.symlinkSync(elsewhere, target);
    await assert.rejects(createNewFile(target, DATA), withCode('EEXIST'));
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'not ours');
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  });

  for (const [what, foreign] of [
    ['an empty file', ''],
    ['a file holding the start of the bytes', 'the ver'],
    ['a file holding all of the bytes', 'the version bytes'],
  ] as const) {
    it(`HK-01: keeps ${what} that another writer created while the open failed`, async () => {
      const steps = stepsWith({
        open: () => {
          fs.writeFileSync(target, foreign);
          return Promise.reject(errno('EACCES'));
        },
      });
      await assert.rejects(createNewFile(target, DATA, steps), withCode('EACCES'));
      assert.equal(fs.readFileSync(target, 'utf8'), foreign);
    });
  }

  it('HK-01: removes the file it created when the write fails, and rejects with that error', async () => {
    const steps = stepsWith({ write: () => Promise.reject(errno('ENOSPC')) });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('ENOSPC'));
    assert.equal(fs.existsSync(target), false);
  });

  it('HK-01: removes the file it created when a write stops part way', async () => {
    const steps = stepsWith({
      write: async (handle, data) => {
        await NODE_CREATE_STEPS.write(handle, data.subarray(0, 4));
        throw errno('ENOSPC');
      },
    });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('ENOSPC'));
    assert.equal(fs.existsSync(target), false);
  });

  it('HK-01: removes the file it created when the flush fails, and rejects with that error', async () => {
    const steps = stepsWith({ sync: () => Promise.reject(errno('EIO')) });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('EIO'));
    assert.equal(fs.existsSync(target), false);
  });

  it('HK-01: keeps the complete file when only closing it fails, and rejects with that error', async () => {
    const steps = stepsWith({
      close: async (handle) => {
        await NODE_CREATE_STEPS.close(handle);
        throw errno('EIO');
      },
    });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('EIO'));
    assert.deepEqual(new Uint8Array(fs.readFileSync(target)), DATA);
  });

  /**
   * The real steps, each logged by name in `calls` when it starts. A step named in `fail` rejects with that code instead
   * of running; a failing close still closes the handle first, so no descriptor is left open.
   */
  function recordedSteps(calls: string[], fail: Partial<Record<keyof CreateSteps, string>> = {}): CreateSteps {
    const step = async <T>(name: keyof CreateSteps, run: () => Promise<T>): Promise<T> => {
      calls.push(name);
      const code = fail[name];
      if (code === undefined) {
        return run();
      }
      if (name === 'close') {
        await run();
      }
      throw errno(code);
    };
    return {
      open: (filePath, flags, mode) => step('open', () => NODE_CREATE_STEPS.open(filePath, flags, mode)),
      identify: (handle) => step('identify', () => NODE_CREATE_STEPS.identify(handle)),
      write: (handle, data) => step('write', () => NODE_CREATE_STEPS.write(handle, data)),
      sync: (handle) => step('sync', () => NODE_CREATE_STEPS.sync(handle)),
      close: (handle) => step('close', () => NODE_CREATE_STEPS.close(handle)),
      identityAt: (filePath) => step('identityAt', () => NODE_CREATE_STEPS.identityAt(filePath)),
      unlink: (filePath) => step('unlink', () => NODE_CREATE_STEPS.unlink(filePath)),
    };
  }

  it('HK-01: after a failed write, compares the name with its file and unlinks it while the file is still open, and closes last', async () => {
    const calls: string[] = [];
    await assert.rejects(createNewFile(target, DATA, recordedSteps(calls, { write: 'ENOSPC' })), withCode('ENOSPC'));
    assert.deepEqual(calls, ['open', 'identify', 'write', 'identityAt', 'unlink', 'close']);
    assert.equal(fs.existsSync(target), false);
  });

  it('HK-01: after a failed flush, compares the name with its file and unlinks it while the file is still open, and closes last', async () => {
    const calls: string[] = [];
    await assert.rejects(createNewFile(target, DATA, recordedSteps(calls, { sync: 'EIO' })), withCode('EIO'));
    assert.deepEqual(calls, ['open', 'identify', 'write', 'sync', 'identityAt', 'unlink', 'close']);
    assert.equal(fs.existsSync(target), false);
  });

  it('HK-01: when only the close fails, neither looks at the name nor unlinks', async () => {
    const calls: string[] = [];
    await assert.rejects(createNewFile(target, DATA, recordedSteps(calls, { close: 'EIO' })), withCode('EIO'));
    assert.deepEqual(calls, ['open', 'identify', 'write', 'sync', 'close']);
    assert.equal(fs.existsSync(target), true);
  });

  it('HK-01: closes the file after a failed write even when the removal fails, and rejects with the write error', async () => {
    const calls: string[] = [];
    await assert.rejects(createNewFile(target, DATA, recordedSteps(calls, { write: 'ENOSPC', unlink: 'EPERM' })), withCode('ENOSPC'));
    assert.deepEqual(calls, ['open', 'identify', 'write', 'identityAt', 'unlink', 'close']);
  });

  it('HK-01: makes no step after a good write, flush and close but the close', async () => {
    const calls: string[] = [];
    await createNewFile(target, DATA, recordedSteps(calls));
    assert.deepEqual(calls, ['open', 'identify', 'write', 'sync', 'close']);
  });

  it('HK-01: keeps a file another writer put at the name after the failure, byte for byte, and leaves its own where it went', async () => {
    const moved = path.join(tempDir, 'ours-moved-away');
    const steps = stepsWith({
      sync: () => Promise.reject(errno('EIO')),
      identityAt: (filePath) => {
        // Another writer moves the created file aside and puts its own at the name, right before the look.
        fs.renameSync(filePath, moved);
        fs.writeFileSync(filePath, 'the ver');
        return NODE_CREATE_STEPS.identityAt(filePath);
      },
    });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('EIO'));
    assert.equal(fs.readFileSync(target, 'utf8'), 'the ver');
    assert.equal(fs.existsSync(moved), true);
  });

  it('HK-01: keeps the file when its identity could not be taken after the create', async () => {
    const steps = stepsWith({
      identify: () => Promise.reject(errno('EIO')),
      sync: () => Promise.reject(errno('EIO')),
    });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('EIO'));
    assert.equal(fs.existsSync(target), true);
  });

  it('HK-01: keeps the file when the name can not be looked at before the removal', async () => {
    const steps = stepsWith({
      sync: () => Promise.reject(errno('EIO')),
      identityAt: () => Promise.reject(errno('EACCES')),
    });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('EIO'));
    assert.equal(fs.existsSync(target), true);
  });

  it('HK-01: rejects with the write error when the removal fails too', async () => {
    const steps = stepsWith({
      write: () => Promise.reject(errno('ENOSPC')),
      unlink: () => Promise.reject(errno('EPERM')),
    });
    await assert.rejects(createNewFile(target, DATA, steps), withCode('ENOSPC'));
  });
});
