// HK-34: two names for one archive file, the state a hard-link publication leaves when it stops between linking the new
// name and unlinking the old one. Every change in place (append, drop, recovery) through one name must first give that
// name a file of its own, so the other name keeps its bytes, and two holds on the two names (two lock paths) each keep
// what they wrote. Runs on the in-memory port, whose `link` gives one inode two names, as on disk.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import type { NewEntry } from '../../../src/core/archive/archives';
import { RecordingLog, SMALL_TUNABLES, deferred, tornZipBytes, until, utf8, zipBytes } from './lockTestKit';
import type { ZipItem } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';
import { contents } from './writerHelpers';

/** The name the archive had before the interrupted move. */
const OLD = '/old-root/history-2026-12.zip';
/** The name the move linked it under. */
const NEW = '/new-root/history-2026-12.zip';
const ENTRY_TIME = Date.UTC(2026, 11, 7, 10, 0, 0);

/** An entry with text content: a `ZipItem` for the fixtures and the expected contents alike. */
interface TextItem extends ZipItem {
  readonly data: string;
}

const A: TextItem = { name: 'src/a.ts', data: 'alpha' };
const B: TextItem = { name: 'src/b.ts', data: 'beta' };

/** Name to hex bytes, the form `contents` gives. */
function hexOf(items: readonly TextItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items) {
    out[item.name] = Buffer.from(utf8(item.data)).toString('hex');
  }
  return out;
}

function newEntry(name: string, text: string): NewEntry {
  return { name, data: utf8(text), mtimeMs: ENTRY_TIME };
}

interface Shared {
  readonly clock: FakeClock;
  readonly files: MemoryArchiveFiles;
  /** The bytes both names had before the test acted. */
  readonly before: Uint8Array;
}

/** `bytes` at OLD, and NEW linked to the same inode: one file, two names, as an interrupted move leaves it. */
async function sharedArchive(bytes: Uint8Array): Promise<Shared> {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  files.put(OLD, bytes);
  await files.link(OLD, NEW);
  const oldStamp = await files.stamp(OLD);
  const newStamp = await files.stamp(NEW);
  assert.equal(oldStamp?.ino, newStamp?.ino, 'setup: both names lead to one inode');
  assert.equal(oldStamp?.links, 2, 'setup: the port reports two links');
  return { clock, files, before: Uint8Array.from(bytes) };
}

/** An `Archives` of one fake process on the shared files. */
function archivesOn(s: Shared, pid = 4242, others: readonly number[] = [], tokenPrefix = 'a'): Archives {
  return new Archives({
    files: s.files,
    host: new FakeHost(s.clock, pid, 'test-host', new Set(others), tokenPrefix),
    log: new RecordingLog(),
    tunables: SMALL_TUNABLES,
  });
}

/** Asserts the file at `path` still has exactly `expected`, compared as hex for a readable diff. */
function assertUnchanged(files: MemoryArchiveFiles, path: string, expected: Uint8Array): void {
  const now = files.get(path);
  assert.ok(now !== undefined, `${path} is missing`);
  assert.equal(Buffer.from(now).toString('hex'), Buffer.from(expected).toString('hex'), `${path} changed`);
}

describe('Archives: one archive file under two names (HK-34)', () => {
  it('HK-34: an append through one name leaves the other name with exactly its old bytes', async () => {
    const s = await sharedArchive(zipBytes([A, B]));
    await archivesOn(s).update(OLD, (w) => w.append([newEntry('src/c.ts', 'gamma')], 'fail'));
    assertUnchanged(s.files, NEW, s.before);
  });

  it('HK-34: an append through one of two names still lands under that name with the old entries', async () => {
    const s = await sharedArchive(zipBytes([A, B]));
    await archivesOn(s).update(OLD, (w) => w.append([newEntry('src/c.ts', 'gamma')], 'fail'));
    assert.deepEqual(await contents(s.files, OLD), hexOf([A, B, { name: 'src/c.ts', data: 'gamma' }]));
  });

  it('HK-34: after an append through one name the two names are separate files with one link each', async () => {
    const s = await sharedArchive(zipBytes([A, B]));
    await archivesOn(s).update(OLD, (w) => w.append([newEntry('src/c.ts', 'gamma')], 'fail'));
    const oldStamp = await s.files.stamp(OLD);
    const newStamp = await s.files.stamp(NEW);
    assert.notEqual(oldStamp?.ino, newStamp?.ino, 'the names lead to two inodes');
    assert.deepEqual([oldStamp?.links, newStamp?.links], [1, 1]);
  });

  it('HK-34: a drop through one name leaves the other name with exactly its old bytes', async () => {
    const s = await sharedArchive(zipBytes([A, B]));
    await archivesOn(s).update(OLD, (w) => w.drop([A.name]));
    assertUnchanged(s.files, NEW, s.before);
  });

  it('HK-34: a recovery through one name leaves the other name with exactly its torn bytes', async () => {
    const s = await sharedArchive(tornZipBytes([A, B]));
    const report = await archivesOn(s).recover(OLD);
    assert.ok(report !== undefined, 'the archive was rebuilt');
    assertUnchanged(s.files, NEW, s.before);
  });

  it('HK-34: two windows updating the two names at once each keep their own new entry and every old one', async () => {
    const s = await sharedArchive(zipBytes([A, B]));
    // Two processes on one host, each sees the other alive; each takes the lock of its own name, so both hold at once.
    const first = archivesOn(s, 4242, [5151], 'a');
    const second = archivesOn(s, 5151, [4242], 'b');
    const gate = deferred();
    let started = 0;
    const viaOld = first.update(OLD, async (w) => {
      started += 1;
      await gate.promise;
      await w.append([newEntry('src/x.ts', 'from the old name')], 'fail');
    });
    const viaNew = second.update(NEW, async (w) => {
      started += 1;
      await gate.promise;
      await w.append([newEntry('src/y.ts', 'from the new name')], 'fail');
    });
    try {
      await until(() => started >= 2, 'both holds to be inside their tasks');
    } finally {
      gate.resolve();
    }
    await Promise.all([viaOld, viaNew]);
    assert.deepEqual(
      { [OLD]: await contents(s.files, OLD), [NEW]: await contents(s.files, NEW) },
      {
        [OLD]: hexOf([A, B, { name: 'src/x.ts', data: 'from the old name' }]),
        [NEW]: hexOf([A, B, { name: 'src/y.ts', data: 'from the new name' }]),
      },
    );
  });
});
