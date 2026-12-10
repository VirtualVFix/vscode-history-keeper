// A file that grows between the stat that measured it and the read (HK-37, HK-38): the read must ask for, and get, no
// more than the measured size (or the size limit) and one byte.
import * as assert from 'node:assert/strict';
import type { FakeFileSystem } from './fakeFileSystem';

/** Far more than any file a test seeds: what a file that kept growing could hold by the time it is read. */
export const GROWN = 'x'.repeat(256 * 1024);

/** What `growBeforeRead` did: the path it grew, once it has. */
export interface Growth {
  readonly grownPath: () => string | undefined;
}

/**
 * Replaces the file with `grown`, once, right before the first read (whole or bounded) of a path `match` accepts: after
 * any stat of it. Keeps the file's mtime, so a quiet check made before the read still holds.
 */
export function growBeforeRead(fs: FakeFileSystem, match: (filePath: string) => boolean, grown: string | Uint8Array = GROWN): Growth {
  let target: string | undefined;
  let grownPath: string | undefined;
  fs.onNext(
    ['readFile', 'readFileUpTo'],
    (call) => {
      if (!match(call.path)) {
        return false;
      }
      target = call.path;
      return true;
    },
    () => {
      if (target !== undefined) {
        grownPath = target;
        fs.writeOutside(target, grown, fs.mtimeOf(target));
      }
    },
  );
  return { grownPath: () => grownPath };
}

/**
 * Replaces each file of `grown` with its new text, all at once and once, right before the first read (whole or bounded)
 * of any of them: after the stats that measured them. With `limit`, only a bounded read that asks for that many bytes
 * counts, so an earlier read with another purpose (a listing's) doesn't set it off. Keeps each file's mtime. For two
 * files compared with each other that both grow. Gives whether the growth happened.
 */
export function growAllBeforeRead(fs: FakeFileSystem, grown: ReadonlyMap<string, string>, limit?: number): () => boolean {
  let done = false;
  fs.onNext(
    ['readFile', 'readFileUpTo'],
    (call) => grown.has(call.path) && (limit === undefined || call.limit === limit),
    () => {
      done = true;
      for (const [filePath, text] of grown) {
        fs.writeOutside(filePath, text, fs.mtimeOf(filePath));
      }
    },
  );
  return () => done;
}

/**
 * Fails unless every read of `filePath` stopped at `limit` bytes: none read the file whole, at least one ran, each asked
 * for at most `limit`, and none gave more.
 */
export function assertReadStopsAt(fs: FakeFileSystem, filePath: string, limit: number): void {
  assert.deepEqual(
    fs.callsOf('readFile').filter((call) => call.path === filePath),
    [],
    `${filePath} was read whole`,
  );
  const reads = fs.boundedReadsOf(filePath);
  assert.ok(reads.length > 0, `${filePath} was never read with a bound`);
  for (const read of reads) {
    assert.ok(read.limit <= limit, `a read of ${filePath} asked for ${read.limit} bytes, over ${limit}`);
    assert.ok(read.returned <= limit, `a read of ${filePath} gave ${read.returned} bytes, over ${limit}`);
  }
}
