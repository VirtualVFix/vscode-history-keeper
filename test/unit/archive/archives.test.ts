// `Archives`, the one entry point of the archive layer, on the in-memory port with a fake host: the lock-free read with
// its stamp cache and its one re-read, and the update hold with its lock, queue, reruns, recovery and normalization.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import type { ArchiveDirectory, NewEntry, RecoveryReport } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import {
  HookedFiles,
  RecordingLog,
  SMALL_TUNABLES,
  archiveError,
  crc32,
  deferred,
  textOf,
  tornZipBytes,
  turns,
  until,
  utf8,
  zipBytes,
  zipLayout,
} from './lockTestKit';
import type { ZipItem } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';
import type { MemorySpan } from './memoryFiles';
import { FLAG_ENCRYPTED, FLAG_UTF8, buildArchive, noiseBytes, textBytes } from './zipBytes';
import type { BuiltArchive } from './zipBytes';

const ARCHIVE = '/store/history-2026-12.zip';
const OTHER_ARCHIVE = '/store/history-2026-11.zip';
const LOCK = lockPathOf(ARCHIVE);
const ENTRY_TIME = Date.UTC(2026, 11, 7, 10, 0, 0);

const A: ZipItem = { name: 'src/a.ts', data: 'alpha' };
const B: ZipItem = { name: 'src/b.ts', data: 'beta' };
const OTHER: ZipItem = { name: 'src/other.ts', data: 'written by another process' };

interface Setup {
  readonly clock: FakeClock;
  /** The disk. Its hooks see every call, the test's own included. */
  readonly files: MemoryArchiveFiles;
  /** The port `archives` uses: the disk with hooks and stamp mapping that only `archives` sees. */
  readonly port: HookedFiles;
  readonly host: FakeHost;
  readonly log: RecordingLog;
  readonly reports: RecoveryReport[];
  readonly archives: Archives;
}

/** An `Archives` on a fresh in-memory port. */
function setup(tunables: Partial<ArchiveTunables> = {}): Setup {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  const port = new HookedFiles(files);
  const host = new FakeHost(clock);
  const log = new RecordingLog();
  const reports: RecoveryReport[] = [];
  const archives = new Archives({
    files: port,
    host,
    log,
    tunables: { ...SMALL_TUNABLES, ...tunables },
    onRecovered: (report: RecoveryReport) => reports.push(report),
  });
  return { clock, files, port, host, log, reports, archives };
}

function entry(name: string, text: string): NewEntry {
  return { name, data: utf8(text), mtimeMs: ENTRY_TIME };
}

function names(directory: ArchiveDirectory | undefined): string[] {
  assert.ok(directory !== undefined, 'the archive exists');
  return directory.entries.map((e) => e.name);
}

/** Counts calls of `op` on `path` from now on, through the memory port's `before` hook. */
function countOps(files: MemoryArchiveFiles, op: string, path: string): () => number {
  let count = 0;
  files.before = (seen, seenPath) => {
    if (seen === op && seenPath === path) {
      count += 1;
    }
  };
  return () => count;
}

/** Another writer that ignores the lock: overwrites the archive in place, on the same inode. */
async function writeInPlace(files: MemoryArchiveFiles, bytes: Uint8Array): Promise<void> {
  const handle = await files.openWrite(ARCHIVE);
  await handle.truncate(0);
  await handle.write(0, bytes);
  await handle.close();
}

/** The writes of the journal, without syncs and truncates. */
function writes(files: MemoryArchiveFiles): { ino: bigint; path: string }[] {
  return files.journal.filter((e) => e.kind === 'write').map((e) => ({ ino: e.ino, path: e.path }));
}

/** Asserts the hold is over: no lock file, no timer, no open handle. */
function assertReleased(s: Setup): void {
  assert.equal(s.files.has(LOCK), false, 'the lock file is gone');
  assert.equal(s.clock.liveTimers, 0, 'the heartbeat is stopped');
  assert.equal(s.files.openHandles, 0, 'every handle is closed');
}

/** Waits in real time, a few ms at a go, until `condition` holds, for code driven by real timers; fails after about a second. */
async function waitReally(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe('Archives.read', () => {
  it('returns undefined for a missing archive', async () => {
    const s = setup();
    assert.equal(await s.archives.read(ARCHIVE), undefined);
  });

  it('returns the entries and the stamp of the file', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A, B]));
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(directory?.stamp, await s.files.stamp(ARCHIVE));
    assert.equal(directory?.full, false);
    assert.equal(directory?.appendable, true);
    assert.equal(s.files.openHandles, 0);
  });

  it('serves a second read from the cache while the stamp is unchanged', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const opens = countOps(s.files, 'openRead', ARCHIVE);
    await s.archives.read(ARCHIVE);
    const second = await s.archives.read(ARCHIVE);
    assert.equal(opens(), 1);
    assert.deepEqual(names(second), ['src/a.ts']);
  });

  it('reads again when the mtime changed', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const opens = countOps(s.files, 'openRead', ARCHIVE);
    await s.archives.read(ARCHIVE);
    s.files.setMtime(ARCHIVE, s.clock.time + 1000);
    await s.archives.read(ARCHIVE);
    assert.equal(opens(), 2);
  });

  it('reads again when the inode changed with the same size and mtime', async () => {
    const s = setup();
    const mtime = s.clock.time;
    s.files.put(ARCHIVE, zipBytes([A]), mtime);
    const opens = countOps(s.files, 'openRead', ARCHIVE);
    await s.archives.read(ARCHIVE);
    s.files.put(ARCHIVE, zipBytes([A]), mtime);
    await s.archives.read(ARCHIVE);
    assert.equal(opens(), 2);
  });

  it('reads again when the size changed on the same inode with the same mtime', async () => {
    const s = setup();
    const mtime = s.clock.time;
    s.files.put(ARCHIVE, zipBytes([A]), mtime);
    await s.archives.read(ARCHIVE);
    await writeInPlace(s.files, zipBytes([A, B]));
    s.files.setMtime(ARCHIVE, mtime);
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/b.ts']);
  });

  it('reads again when only the device changed', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const opens = countOps(s.files, 'openRead', ARCHIVE);
    await s.archives.read(ARCHIVE);
    s.port.mapStamp = (stamp) => ({ ...stamp, dev: stamp.dev + 1n });
    await s.archives.read(ARCHIVE);
    assert.equal(opens(), 2);
  });

  it('never writes and never takes the lock', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const creates = countOps(s.files, 'createExclusive', LOCK);
    await s.archives.read(ARCHIVE);
    assert.deepEqual(s.files.journal, []);
    assert.equal(creates(), 0);
    assert.deepEqual(s.files.paths(), [ARCHIVE]);
  });

  it('throws broken for a torn archive without writing, locking or repairing it', async () => {
    const s = setup();
    const torn = tornZipBytes([A, B]);
    s.files.put(ARCHIVE, torn);
    const creates = countOps(s.files, 'createExclusive', LOCK);
    await assert.rejects(s.archives.read(ARCHIVE), archiveError('broken'));
    assert.deepEqual(s.files.journal, []);
    assert.equal(creates(), 0);
    assert.deepEqual(s.files.paths(), [ARCHIVE], 'no lock, damaged copy or temp file');
    assert.deepEqual(s.files.get(ARCHIVE), torn);
    assert.equal(s.files.openHandles, 0);
    assert.deepEqual(s.reports, []);
  });

  it('reads a broken directory exactly once more after brokenRetryMs, then throws broken', async () => {
    const s = setup();
    s.files.put(ARCHIVE, tornZipBytes([A]));
    const opens = countOps(s.files, 'openRead', ARCHIVE);
    const start = s.clock.time;
    await assert.rejects(s.archives.read(ARCHIVE), archiveError('broken'));
    assert.equal(opens(), 2);
    assert.ok(s.clock.time - start >= SMALL_TUNABLES.brokenRetryMs, `paused ${s.clock.time - start} ms`);
  });

  it('returns the directory when the one re-read finds the archive whole again', async () => {
    const s = setup();
    s.files.put(ARCHIVE, tornZipBytes([A]));
    let opens = 0;
    s.files.before = (op, path) => {
      if (op === 'openRead' && path === ARCHIVE) {
        opens += 1;
        if (opens === 2) {
          // The writer that tore it finished its append meanwhile.
          s.files.put(ARCHIVE, zipBytes([A, B]));
        }
      }
    };
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/b.ts']);
    assert.equal(s.files.openHandles, 0);
  });
});

describe('Archives.readEntry', () => {
  it('returns the bytes of an entry', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A, B]));
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/b.ts')), 'beta');
    assert.equal(s.files.openHandles, 0);
  });

  it('never writes', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    await s.archives.readEntry(ARCHIVE, 'src/a.ts');
    assert.deepEqual(s.files.journal, []);
    assert.deepEqual(s.files.paths(), [ARCHIVE]);
  });

  it('returns the right bytes after another instance rewrote the archive and moved its entries', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A, B, OTHER]));
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/other.ts')), 'written by another process');
    const otherWindow = new Archives({
      files: s.files,
      host: new FakeHost(s.clock, 5353, 'host-b', new Set(), 'b'),
      log: new RecordingLog(),
      tunables: SMALL_TUNABLES,
    });
    await otherWindow.update(ARCHIVE, (w) => w.rewrite({ drop: ['src/a.ts'] }));
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/other.ts')), 'written by another process');
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/b.ts')), 'beta');
    assert.equal(s.files.openHandles, 0);
  });

  it('still returns the right bytes after another process moved the entries under an unchanged stamp', async () => {
    const s = setup();
    // Same name lengths and data lengths, so both orders give the same file size.
    const one: ZipItem = { name: 'one.txt', data: 'first!' };
    const two: ZipItem = { name: 'two.txt', data: 'second' };
    const mtime = s.clock.time;
    s.files.put(ARCHIVE, zipBytes([one, two]), mtime);
    await s.archives.read(ARCHIVE);
    const cached = await s.files.stamp(ARCHIVE);
    await writeInPlace(s.files, zipBytes([two, one]));
    s.files.setMtime(ARCHIVE, mtime);
    assert.deepEqual(await s.files.stamp(ARCHIVE), cached, 'the setup keeps the stamp');
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'one.txt')), 'first!');
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'two.txt')), 'second');
    assert.equal(s.files.openHandles, 0);
  });

  it('throws unreadable for an entry whose bytes fail their CRC and still reads the others', async () => {
    const s = setup();
    const layout = zipLayout([A, B]);
    const bytes = Uint8Array.from(layout.bytes);
    const dataOfB = (layout.offsets[1] ?? 0) + 30 + utf8(B.name).length;
    bytes[dataOfB] = (bytes[dataOfB] ?? 0) ^ 0xff;
    s.files.put(ARCHIVE, bytes);
    await assert.rejects(s.archives.readEntry(ARCHIVE, 'src/b.ts'), archiveError('unreadable'));
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/a.ts')), 'alpha');
    assert.deepEqual(s.files.journal, []);
  });
});

describe('Archives.update: the hold', () => {
  it('appends through the writer and returns the value of the task', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const value = await s.archives.update(ARCHIVE, async (w) => {
      const result = await w.append([entry('src/c.ts', 'gamma')], 'fail');
      return { result, answer: 42 };
    });
    assert.equal(value.answer, 42);
    assert.deepEqual(value.result, { written: ['src/c.ts'], replaced: [], kept: [] });
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/c.ts']);
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/c.ts')), 'gamma');
    assertReleased(s);
  });

  it('creates the archive when it is missing', async () => {
    const s = setup();
    await s.archives.update(ARCHIVE, (w) => w.append([entry('src/c.ts', 'gamma')], 'fail'));
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/c.ts']);
    assertReleased(s);
  });

  it('gives the task the current directory and lets it read entries', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A, B]));
    const seen = await s.archives.update(ARCHIVE, async (w) => ({ names: names(w.directory), a: textOf(await w.readEntry('src/a.ts')) }));
    assert.deepEqual(seen, { names: ['src/a.ts', 'src/b.ts'], a: 'alpha' });
  });

  it('shows a write in w.directory right after it', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const after = await s.archives.update(ARCHIVE, async (w) => {
      await w.append([entry('src/c.ts', 'gamma')], 'fail');
      return { names: names(w.directory), size: w.directory.stamp.size };
    });
    assert.deepEqual(after.names, ['src/a.ts', 'src/c.ts']);
    assert.equal(after.size, s.files.get(ARCHIVE)?.length);
  });

  it('holds the lock during the task and releases it after', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const during = await s.archives.update(ARCHIVE, async () => {
      const bytes = s.files.get(LOCK);
      return bytes === undefined ? undefined : (JSON.parse(textOf(bytes)) as { pid: unknown; host: unknown });
    });
    assert.ok(during !== undefined, 'the lock file exists during the task');
    assert.equal(during.pid, s.host.pid);
    assert.equal(during.host, s.host.host);
    assertReleased(s);
  });

  it('releases the lock and closes the handle when the task throws, and passes the error on', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const failure = new Error('the task failed');
    await assert.rejects(
      s.archives.update(ARCHIVE, async () => {
        throw failure;
      }),
      (error: unknown) => error === failure,
    );
    assertReleased(s);
  });

  it('throws lockTimeout without running the task while another process keeps the lock', async () => {
    const s = setup({ lockWaitMs: 300 });
    s.files.put(ARCHIVE, zipBytes([A]));
    const other = utf8(JSON.stringify({ pid: 61, host: 'host-c', token: 'cccccccccccccccc', time: s.clock.time }));
    s.files.put(LOCK, other);
    let runs = 0;
    await assert.rejects(
      s.archives.update(ARCHIVE, async () => {
        runs += 1;
      }),
      archiveError('lockTimeout'),
    );
    assert.equal(runs, 0);
    assert.deepEqual(s.files.get(LOCK), other);
    assert.equal(s.files.openHandles, 0);
  });

  it('deletes the archive under the lock with deleteArchive, and a read afterwards finds nothing', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    await s.archives.read(ARCHIVE);
    const lockedAtUnlink: boolean[] = [];
    s.files.before = (op, path) => {
      if (op === 'unlink' && path === ARCHIVE) {
        lockedAtUnlink.push(s.files.has(LOCK));
      }
    };
    await s.archives.update(ARCHIVE, (w) => w.deleteArchive());
    assert.deepEqual(lockedAtUnlink, [true]);
    assert.equal(s.files.has(ARCHIVE), false);
    assert.equal(await s.archives.read(ARCHIVE), undefined);
    assertReleased(s);
  });
});

describe('Archives.update: one hold at a time', () => {
  it('throws nested for an update of the same archive inside a task', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const value = await s.archives.update(ARCHIVE, async () => {
      await assert.rejects(
        s.archives.update(ARCHIVE, async () => 'inner'),
        archiveError('nested'),
      );
      return 'outer';
    });
    assert.equal(value, 'outer');
    assertReleased(s);
  });

  it('throws nested for an update of another archive inside a task, after an await', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    await s.archives.update(ARCHIVE, async () => {
      await turns(2);
      await assert.rejects(
        s.archives.update(OTHER_ARCHIVE, async () => 'inner'),
        archiveError('nested'),
      );
    });
    assert.equal(s.files.has(OTHER_ARCHIVE), false);
  });

  it('does not count an update started from a promise made inside an earlier task, after that task ended, as nested', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const gate = deferred();
    let later: Promise<unknown> | undefined;
    await s.archives.update(ARCHIVE, async () => {
      // The continuation is created inside the task, so it carries the task's async context with it.
      later = failureOf(gate.promise.then(() => s.archives.update(ARCHIVE, async (w) => names(w.directory))));
    });
    gate.resolve();
    assert.ok(later !== undefined, 'the task made the promise');
    assert.equal(await later, undefined, 'the later update ran');
    assertReleased(s);
  });

  it('does not count an update started from a timer set inside an earlier task, after that task ended, as nested', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    let outerEnded = false;
    let later: Promise<unknown> | undefined;
    await s.archives.update(ARCHIVE, async () => {
      // The timer is set inside the task and fires again until the update that set it has ended.
      const startWhenFree = (): void => {
        if (!outerEnded) {
          setTimeout(startWhenFree, 1);
          return;
        }
        later = failureOf(s.archives.update(ARCHIVE, async (w) => names(w.directory)));
      };
      setTimeout(startWhenFree, 1);
    });
    outerEnded = true;
    await waitReally(() => later !== undefined, 'the update started from the timer');
    assert.equal(await later, undefined, 'the later update ran');
    assertReleased(s);
  });

  it('runs updates of one instance one after another, in the order they were called', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const gate = deferred();
    const events: string[] = [];
    const lockTries = countOps(s.files, 'createExclusive', LOCK);
    const first = s.archives.update(ARCHIVE, async () => {
      events.push('1 start');
      await gate.promise;
      events.push('1 end');
    });
    const second = s.archives.update(ARCHIVE, async () => {
      events.push('2 start');
    });
    const third = s.archives.update(ARCHIVE, async () => {
      events.push('3 start');
    });
    await until(() => events.includes('1 start'), 'the first task');
    await turns(20);
    assert.deepEqual(events, ['1 start']);
    assert.equal(lockTries(), 1, 'the queued updates do not try the lock while the first holds it');
    gate.resolve();
    await Promise.all([first, second, third]);
    assert.deepEqual(events, ['1 start', '1 end', '2 start', '3 start']);
    assertReleased(s);
  });

  it('starts an update of another archive only after the current hold ends', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    s.files.put(OTHER_ARCHIVE, zipBytes([B]));
    const gate = deferred();
    const events: string[] = [];
    const first = s.archives.update(ARCHIVE, async () => {
      events.push('december');
      await gate.promise;
      events.push('december done');
    });
    const second = s.archives.update(OTHER_ARCHIVE, async () => {
      events.push('november');
    });
    await until(() => events.includes('december'), 'the first task');
    await turns(20);
    assert.deepEqual(events, ['december']);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(events, ['december', 'december done', 'november']);
  });

  it('goes on with the queue after a task throws', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const first = s.archives.update(ARCHIVE, async () => {
      throw new Error('first failed');
    });
    const second = s.archives.update(ARCHIVE, async () => 'second ran');
    await assert.rejects(first, /first failed/);
    assert.equal(await second, 'second ran');
    assertReleased(s);
  });
});

describe('Archives.update: reruns', () => {
  it('reruns the task with a fresh directory when another writer appended between our read and our write', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const seen: string[][] = [];
    const result = await s.archives.update(ARCHIVE, async (w) => {
      seen.push(names(w.directory));
      if (seen.length === 1) {
        // A writer that ignores the lock gets in after our directory read.
        await writeInPlace(s.files, zipBytes([A, OTHER]));
      }
      return w.append([entry('src/c.ts', 'gamma')], 'fail');
    });
    assert.deepEqual(seen, [['src/a.ts'], ['src/a.ts', 'src/other.ts']]);
    assert.deepEqual(result.written, ['src/c.ts']);
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/other.ts', 'src/c.ts']);
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/other.ts')), 'written by another process');
    assertReleased(s);
  });

  it('throws conflict after conflictRetries reruns and writes nothing of its own', async () => {
    const s = setup({ conflictRetries: 2 });
    s.files.put(ARCHIVE, zipBytes([A]));
    const intruders: ZipItem[] = [A];
    let runs = 0;
    await assert.rejects(
      s.archives.update(ARCHIVE, async (w) => {
        runs += 1;
        intruders.push({ name: `src/intruder-${runs}.ts`, data: `run ${runs}` });
        await writeInPlace(s.files, zipBytes(intruders));
        return w.append([entry('src/c.ts', 'gamma')], 'fail');
      }),
      archiveError('conflict'),
    );
    assert.equal(runs, 3);
    assert.deepEqual(s.files.get(ARCHIVE), zipBytes(intruders));
    assertReleased(s);
  });

  it('reruns the task on the new file when the archive was replaced during the hold, and never writes the old inode again', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const oldIno = (await s.files.stamp(ARCHIVE))?.ino;
    let newIno: bigint | undefined;
    s.files.before = async (op, path) => {
      if (op === 'write' && path === ARCHIVE && newIno === undefined) {
        // Another process renames its own file over the archive just as our first write starts.
        s.files.put(ARCHIVE, zipBytes([A, OTHER]));
        newIno = (await s.files.stamp(ARCHIVE))?.ino;
      }
    };
    const runStarts: number[] = [];
    const seen: string[][] = [];
    await s.archives.update(ARCHIVE, async (w) => {
      runStarts.push(s.files.journal.length);
      seen.push(names(w.directory));
      return w.append([entry('src/c.ts', 'gamma')], 'fail');
    });
    assert.ok(newIno !== undefined && newIno !== oldIno, 'the archive was replaced');
    assert.equal(runStarts.length, 2, 'the task ran again');
    assert.deepEqual(seen[1], ['src/a.ts', 'src/other.ts']);
    const fromRerun = s.files.journal.slice(runStarts[1] ?? 0).filter((e) => e.kind === 'write');
    assert.ok(fromRerun.length > 0, 'the rerun wrote');
    assert.ok(
      fromRerun.every((e) => e.ino === newIno),
      'every write of the rerun went to the new file',
    );
    const all = writes(s.files);
    const firstToNew = all.findIndex((e) => e.ino === newIno);
    assert.ok(
      all.slice(firstToNew).every((e) => e.ino !== oldIno),
      'the old inode got no write once the new file was in use',
    );
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/other.ts', 'src/c.ts']);
    assertReleased(s);
  });

  it('throws moved when the archive is replaced in every run', async () => {
    const s = setup({ conflictRetries: 2 });
    s.files.put(ARCHIVE, zipBytes([A]));
    let swaps = 0;
    s.files.before = (op, path) => {
      if (op === 'write' && path === ARCHIVE) {
        swaps += 1;
        s.files.put(ARCHIVE, zipBytes([A, { name: `src/swap-${swaps}.ts`, data: 'x' }]));
      }
    };
    let runs = 0;
    await assert.rejects(
      s.archives.update(ARCHIVE, async (w) => {
        runs += 1;
        return w.append([entry(`src/c-${runs}.ts`, 'gamma')], 'fail');
      }),
      archiveError('moved'),
    );
    assert.equal(runs, 3);
    assertReleased(s);
  });
});

describe('Archives.update: recovery and normalization', () => {
  it('recovers a torn archive before the task runs: damaged copy, onRecovered and one log line', async () => {
    const s = setup();
    const torn = tornZipBytes([A, B]);
    s.files.put(ARCHIVE, torn);
    const linesBefore = s.log.visibleLines;
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, ['src/a.ts', 'src/b.ts']);
    assert.equal(s.reports.length, 1);
    const report = s.reports[0];
    assert.ok(report !== undefined);
    assert.equal(report.archivePath, ARCHIVE);
    assert.equal(report.kept, 2);
    assert.deepEqual(report.dropped, []);
    assert.match(report.damagedCopy, /^\/store\/history-2026-12\.zip\.[0-9a-f]{16}\.hk-damaged$/);
    assert.deepEqual(s.files.get(report.damagedCopy), torn, 'the damaged copy holds the torn bytes');
    const lines = [...s.log.infos, ...s.log.warnings, ...s.log.errors];
    assert.equal(s.log.visibleLines - linesBefore, 1);
    assert.ok(
      lines.some((line) => line.includes('history-2026-12.zip')),
      'the line names the archive',
    );
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/b.ts']);
    assertReleased(s);
  });

  it('throws broken and leaves the archive as it was when no local header is at offset 0', async () => {
    const s = setup();
    const junk = utf8('this is not a zip archive at all, not even a torn one');
    s.files.put(ARCHIVE, junk);
    let runs = 0;
    await assert.rejects(
      s.archives.update(ARCHIVE, async () => {
        runs += 1;
      }),
      archiveError('broken'),
    );
    assert.equal(runs, 0);
    assert.deepEqual(s.files.get(ARCHIVE), junk);
    assertReleased(s);
  });

  it('rewrites a foreign archive into our subset once, before the first append', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A, B], { comment: 'made by another tool' }));
    let tempRenames = 0;
    s.files.before = (op, path) => {
      if (op === 'rename' && path.endsWith('.hk-tmp')) {
        tempRenames += 1;
      }
    };
    await s.archives.update(ARCHIVE, async (w) => {
      assert.equal(w.directory.appendable, false);
      await w.append([entry('src/c.ts', 'gamma')], 'fail');
      await w.append([entry('src/d.ts', 'delta')], 'fail');
    });
    assert.equal(tempRenames, 1);
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
    assert.equal(directory?.appendable, true);
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/b.ts')), 'beta');
    assertReleased(s);
  });

  it('rewrites a foreign archive once before the first drop', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A, B], { comment: 'made by another tool' }));
    let tempRenames = 0;
    s.files.before = (op, path) => {
      if (op === 'rename' && path.endsWith('.hk-tmp')) {
        tempRenames += 1;
      }
    };
    await s.archives.update(ARCHIVE, (w) => w.drop(['src/a.ts']));
    assert.equal(tempRenames, 1);
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), ['src/b.ts']);
    assert.equal(directory?.appendable, true);
  });

  it('leaves a foreign archive as it is for a task that only reads', async () => {
    const s = setup();
    const foreign = zipBytes([A, B], { comment: 'made by another tool' });
    s.files.put(ARCHIVE, foreign);
    const text = await s.archives.update(ARCHIVE, async (w) => textOf(await w.readEntry('src/a.ts')));
    assert.equal(text, 'alpha');
    assert.deepEqual(s.files.get(ARCHIVE), foreign);
    assert.deepEqual(s.files.journal, []);
    assert.deepEqual(s.files.paths(), [ARCHIVE]);
  });
});

describe('Archives: capacity', () => {
  it('flags the directory full at maxEntries entries', async () => {
    const s = setup({ maxEntries: 2 });
    s.files.put(ARCHIVE, zipBytes([A, B]));
    assert.equal((await s.archives.read(ARCHIVE))?.full, true);
    assert.equal(await s.archives.update(ARCHIVE, async (w) => w.directory.full), true);
  });

  it('does not flag the directory full below maxEntries', async () => {
    const s = setup({ maxEntries: 3 });
    s.files.put(ARCHIVE, zipBytes([A, B]));
    assert.equal((await s.archives.read(ARCHIVE))?.full, false);
  });

  it('flags the directory full at maxBytes and not one byte below', async () => {
    const bytes = zipBytes([A, B]);
    const atLimit = setup({ maxBytes: bytes.length });
    atLimit.files.put(ARCHIVE, bytes);
    assert.equal((await atLimit.archives.read(ARCHIVE))?.full, true);
    const below = setup({ maxBytes: bytes.length + 1 });
    below.files.put(ARCHIVE, bytes);
    assert.equal((await below.archives.read(ARCHIVE))?.full, false);
  });

  it('throws full for an append past maxEntries, writes nothing and does not rerun the task', async () => {
    const s = setup({ maxEntries: 2 });
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    let runs = 0;
    await assert.rejects(
      s.archives.update(ARCHIVE, async (w) => {
        runs += 1;
        return w.append([entry('src/c.ts', 'gamma')], 'fail');
      }),
      archiveError('full'),
    );
    assert.equal(runs, 1);
    assert.deepEqual(writes(s.files), []);
    assert.deepEqual(s.files.get(ARCHIVE), bytes);
    assertReleased(s);
  });
});

describe('Archives: I/O failures', () => {
  it('surfaces a failed open as io and releases the lock', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    s.files.failNext('openWrite', new ArchiveError('io', ARCHIVE, 'Permission denied.', denied), ARCHIVE);
    await assert.rejects(
      s.archives.update(ARCHIVE, async () => 'ran'),
      archiveError('io'),
    );
    assertReleased(s);
  });

  it('wraps a raw error from the port as io with the error as its cause, and releases the lock', async () => {
    const s = setup();
    s.files.put(ARCHIVE, zipBytes([A]));
    const raw = Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
    s.files.failNext('write', raw, ARCHIVE);
    await assert.rejects(
      s.archives.update(ARCHIVE, (w) => w.append([entry('src/c.ts', 'gamma')], 'fail')),
      (error: unknown) => {
        archiveError('io')(error);
        assert.ok(error instanceof Error);
        assert.equal(error.cause, raw);
        return true;
      },
    );
    assertReleased(s);
  });
});

describe('Archives.recover', () => {
  it('returns undefined and writes nothing for an archive that reads fine', async () => {
    const s = setup();
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    assert.equal(await s.archives.recover(ARCHIVE), undefined);
    assert.deepEqual(s.files.journal, []);
    assert.deepEqual(s.files.paths(), [ARCHIVE]);
    assert.deepEqual(s.files.get(ARCHIVE), bytes);
    assert.deepEqual(s.reports, []);
    assertReleased(s);
  });

  it('repairs a torn archive under the lock and returns the report', async () => {
    const s = setup();
    const torn = tornZipBytes([A, B]);
    s.files.put(ARCHIVE, torn);
    const lockedAtWrite: boolean[] = [];
    s.files.before = (op, path) => {
      if ((op === 'write' || op === 'truncate') && path === ARCHIVE) {
        lockedAtWrite.push(s.files.has(LOCK));
      }
    };
    const report = await s.archives.recover(ARCHIVE);
    assert.ok(report !== undefined);
    assert.equal(report.archivePath, ARCHIVE);
    assert.equal(report.kept, 2);
    assert.deepEqual(s.files.get(report.damagedCopy), torn);
    assert.ok(lockedAtWrite.length > 0, 'the archive was written');
    assert.ok(
      lockedAtWrite.every((held) => held),
      'every write happened under the lock',
    );
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts', 'src/b.ts']);
    assertReleased(s);
  });
});

describe('Archives.update: empty files', () => {
  it('keeps an empty archive it did not create when the task only reads', async () => {
    const s = setup();
    s.files.put(ARCHIVE, new Uint8Array(0));
    const ino = (await s.files.stamp(ARCHIVE))?.ino;
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, []);
    const after = await s.files.stamp(ARCHIVE);
    assert.ok(after !== undefined, 'the empty archive is still there');
    assert.equal(after.ino, ino, 'it is the same file');
    assert.equal(after.size, 0);
    assertReleased(s);
  });

  it('keeps an empty archive it did not create when the task throws', async () => {
    const s = setup();
    s.files.put(ARCHIVE, new Uint8Array(0));
    const ino = (await s.files.stamp(ARCHIVE))?.ino;
    const failure = new Error('the task failed');
    await assert.rejects(
      s.archives.update(ARCHIVE, async () => {
        throw failure;
      }),
      (error: unknown) => error === failure,
    );
    const after = await s.files.stamp(ARCHIVE);
    assert.ok(after !== undefined, 'the empty archive is still there');
    assert.equal(after.ino, ino, 'it is the same file');
    assert.equal(after.size, 0);
    assertReleased(s);
  });

  it('leaves nothing behind when the task only reads a missing archive', async () => {
    const s = setup();
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, []);
    assert.equal(s.files.has(ARCHIVE), false);
    assert.equal(await s.archives.read(ARCHIVE), undefined);
    assertReleased(s);
  });

  it('leaves nothing behind when the task on a missing archive throws', async () => {
    const s = setup();
    await assert.rejects(
      s.archives.update(ARCHIVE, async () => {
        throw new Error('the task failed');
      }),
      /the task failed/,
    );
    assert.equal(s.files.has(ARCHIVE), false);
    assertReleased(s);
  });
});

// An archive with an encrypted record that has a data descriptor: a rewrite copies that record byte for byte, flag bit 3
// included, so the archive stays outside the layout we append to in place. Its one usable entry is stored, so its bytes
// show in the file as they are.
const USABLE_NAME = 'usable.txt';
const USABLE_TEXT = 'the usable entry of an archive with a sealed record, 7f3a9c';
const SEALED_NAME = 'private/sealed.env';

/** The archive described above, and the bytes of the sealed record: local header, encrypted data and descriptor. */
function sealedArchive(): { readonly bytes: Uint8Array; readonly sealed: Uint8Array } {
  const hidden = utf8('the plain text the encrypted record hides');
  const built = buildArchive([
    { name: SEALED_NAME, data: hidden, payload: noiseBytes(12 + hidden.length, 31), flags: FLAG_UTF8 | FLAG_ENCRYPTED, descriptor: 'signed' },
    { name: USABLE_NAME, data: utf8(USABLE_TEXT) },
  ]);
  const at = built.offsets[0] ?? 0;
  const span = built.spans[0] ?? 0;
  return { bytes: built.bytes, sealed: built.bytes.slice(at, at + span) };
}

/** Where `needle` first occurs in `haystack`, or -1. */
function indexOfBytes(haystack: Uint8Array | undefined, needle: Uint8Array): number {
  return haystack === undefined ? -1 : Buffer.from(haystack).indexOf(Buffer.from(needle));
}

/** Writes and truncates through a handle opened on the archive's own path: in-place changes, not a temp file's. */
function inPlaceChanges(files: MemoryArchiveFiles): { kind: string; ino: bigint; position?: number; data?: Uint8Array }[] {
  return files.journal
    .filter((e) => e.path === ARCHIVE && e.kind !== 'sync')
    .map((e) => (e.kind === 'write' ? { kind: e.kind, ino: e.ino, position: e.position, data: e.data } : { kind: e.kind, ino: e.ino }));
}

/** The error a promise rejects with, or undefined when it resolves. */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe('Archives.update: an archive a rewrite leaves outside our append layout', () => {
  it('starts from an archive the reader skips one record of and does not count appendable', async () => {
    const s = setup();
    s.files.put(ARCHIVE, sealedArchive().bytes);
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), [USABLE_NAME]);
    assert.deepEqual(directory?.skipped, [{ rawName: SEALED_NAME, reason: 'encrypted' }]);
    assert.equal(directory?.appendable, false);
  });

  it('reports full from read for such an archive before any rewrite, from its directory alone', async () => {
    const s = setup();
    const { bytes } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    const directory = await s.archives.read(ARCHIVE);
    assert.equal(directory?.full, true);
    assert.deepEqual(s.files.get(ARCHIVE), bytes, 'read left the original as it was');
  });

  it('shows the task w.directory as full before it writes anything', async () => {
    const s = setup();
    const { bytes } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    const full = await s.archives.update(ARCHIVE, async (w) => w.directory.full);
    assert.equal(full, true);
    assert.deepEqual(s.files.get(ARCHIVE), bytes, 'a task that only looks leaves the archive as it was');
    assertReleased(s);
  });

  it('refuses an append with full and a message that gives the reason, not the capacity, and does not rerun the task', async () => {
    const s = setup();
    s.files.put(ARCHIVE, sealedArchive().bytes);
    let runs = 0;
    const error = await failureOf(
      s.archives.update(ARCHIVE, async (w) => {
        runs += 1;
        return w.append([entry('src/c.ts', 'gamma')], 'fail');
      }),
    );
    archiveError('full')(error);
    assert.ok(error instanceof ArchiveError);
    assert.doesNotMatch(error.message, /would pass/, 'the message is not the capacity one');
    assert.match(error.message, /descriptor|zip64|in place|appendable|layout/i, 'the message says why');
    assert.equal(runs, 1);
    assertReleased(s);
  });

  it('keeps the archive as the normalization rewrite left it when it refuses the append', async () => {
    const s = setup();
    const { bytes, sealed } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    await assert.rejects(
      s.archives.update(ARCHIVE, (w) => w.append([entry('src/c.ts', 'gamma')], 'fail')),
      archiveError('full'),
    );
    const after = s.files.get(ARCHIVE);
    assert.ok(indexOfBytes(after, sealed) >= 0, 'the sealed record is in the file byte for byte');
    assert.equal(indexOfBytes(after, utf8('src/c.ts')), -1, 'nothing of the refused entry is in the file');
    assert.deepEqual(inPlaceChanges(s.files), [], 'no write or truncate in place on the archive');
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), [USABLE_NAME]);
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, USABLE_NAME)), USABLE_TEXT);
    assertReleased(s);
  });

  it('shows the task w.directory as full once the rewrite left the archive outside our append layout', async () => {
    const s = setup();
    s.files.put(ARCHIVE, sealedArchive().bytes);
    const seen = await s.archives.update(ARCHIVE, async (w) => {
      const error = await failureOf(w.append([entry('src/c.ts', 'gamma')], 'fail'));
      return { error, appendable: w.directory.appendable, full: w.directory.full };
    });
    archiveError('full')(seen.error);
    assert.equal(seen.appendable, false);
    assert.equal(seen.full, true);
  });

  it('reports full from read for an archive a rewrite left outside our append layout', async () => {
    const s = setup();
    s.files.put(ARCHIVE, sealedArchive().bytes);
    await s.archives.update(ARCHIVE, async (w) => {
      await failureOf(w.append([entry('src/c.ts', 'gamma')], 'fail'));
    });
    const directory = await s.archives.read(ARCHIVE);
    assert.equal(directory?.appendable, false);
    assert.equal(directory?.full, true);
  });

  it('drops the usable entry through a rewrite that replaces the file, keeps the sealed record and writes no dead marker', async () => {
    const s = setup();
    const { bytes, sealed } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    const ino = (await s.files.stamp(ARCHIVE))?.ino;
    await s.archives.update(ARCHIVE, (w) => w.drop([USABLE_NAME]));
    const after = s.files.get(ARCHIVE);
    assert.equal(indexOfBytes(after, utf8(USABLE_TEXT)), -1, 'the dropped entry bytes are gone from the file');
    assert.equal(indexOfBytes(after, utf8(USABLE_NAME)), -1, 'the dropped entry name is gone from the file');
    assert.ok(indexOfBytes(after, sealed) >= 0, 'the sealed record is in the file byte for byte');
    assert.equal(indexOfBytes(after, Uint8Array.of(0x50, 0x4b, 0xde, 0xad)), -1, 'no dead marker in the file');
    assert.notEqual((await s.files.stamp(ARCHIVE))?.ino, ino, 'a new file replaced the archive');
    assert.deepEqual(inPlaceChanges(s.files), [], 'no directory-only drop or dead marker on the archive');
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), []);
    assert.deepEqual(directory?.skipped, [{ rawName: SEALED_NAME, reason: 'encrypted' }]);
    assertReleased(s);
  });
});

// An archive whose one record outside our subset (method 12) keeps its sizes and offset in zip64 extras, with no data
// descriptor: a rewrite copies that record byte for byte, zip64 extra included, so the archive stays outside our append
// layout. Its one usable entry is plain.
const WIDE_NAME = 'bin/wide.bz2';

/** The archive described above. */
function wideForeignArchive(): Uint8Array {
  return buildArchive([
    { name: WIDE_NAME, data: noiseBytes(70, 41), method: 12, zip64: true },
    { name: USABLE_NAME, data: utf8(USABLE_TEXT) },
  ]).bytes;
}

describe('Archives: full for a record outside the entries that keeps a zip64 extra', () => {
  it('reports full from read for such an archive before any rewrite, from its directory alone', async () => {
    const s = setup();
    const bytes = wideForeignArchive();
    s.files.put(ARCHIVE, bytes);
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), [USABLE_NAME], 'the fixture has one usable entry');
    assert.deepEqual(directory?.skipped, [{ rawName: WIDE_NAME, reason: 'method' }], 'the fixture skips the zip64 record');
    assert.equal(directory?.full, true);
    assert.deepEqual(s.files.get(ARCHIVE), bytes, 'read left the original as it was');
  });

  it('shows the task w.directory as full before it writes anything', async () => {
    const s = setup();
    const bytes = wideForeignArchive();
    s.files.put(ARCHIVE, bytes);
    const full = await s.archives.update(ARCHIVE, async (w) => w.directory.full);
    assert.equal(full, true);
    assert.deepEqual(s.files.get(ARCHIVE), bytes, 'a task that only looks leaves the archive as it was');
    assertReleased(s);
  });

  it('does not report full for an archive of usable entries only, one of them with a zip64 extra', async () => {
    const s = setup();
    s.files.put(
      ARCHIVE,
      buildArchive([
        { name: 'src/wide.ts', data: utf8('a usable entry with zip64 sizes'), zip64: true },
        { name: USABLE_NAME, data: utf8(USABLE_TEXT) },
      ]).bytes,
    );
    const directory = await s.archives.read(ARCHIVE);
    assert.deepEqual(names(directory), ['src/wide.ts', USABLE_NAME], 'both entries are usable');
    assert.equal(directory?.appendable, false, 'the zip64 extra keeps it outside our layout until a rewrite');
    assert.equal(directory?.full, false);
  });
});

describe('Archives.update: drops in place', () => {
  it('drops an entry of an appendable archive in place: a dead marker on its own file, no temp file, no rename', async () => {
    const s = setup();
    const layout = zipLayout([A, B]);
    s.files.put(ARCHIVE, layout.bytes);
    const ino = (await s.files.stamp(ARCHIVE))?.ino;
    let tempRenames = 0;
    s.files.before = (op, path) => {
      if (op === 'rename' && path.endsWith('.hk-tmp')) {
        tempRenames += 1;
      }
    };
    await s.archives.update(ARCHIVE, (w) => w.drop(['src/a.ts']));
    assert.equal(tempRenames, 0);
    assert.equal((await s.files.stamp(ARCHIVE))?.ino, ino, 'the archive is the same file');
    const changes = inPlaceChanges(s.files);
    assert.ok(
      changes.every((c) => c.ino === ino),
      'every change went to the archive file',
    );
    assert.ok(
      changes.some((c) => c.kind === 'write' && c.position === layout.offsets[0] && c.data !== undefined && Buffer.from(c.data).equals(Buffer.of(0x50, 0x4b, 0xde, 0xad))),
      'a dead marker on the dropped local header',
    );
    assert.deepEqual(
      s.files.journal.filter((e) => e.path.endsWith('.hk-tmp')),
      [],
      'no temp file was written',
    );
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/b.ts']);
    assertReleased(s);
  });
});

/** An archive another tool wrote: readable, outside our append layout only for its comment, so a rewrite fixes it. */
function commentedArchive(): Uint8Array {
  return zipBytes([A, B], { comment: 'made by another tool' });
}

/** Asserts an update changed nothing on disk: the archive's bytes, no write to any file, no other file left. */
function assertUntouched(s: Setup, bytes: Uint8Array): void {
  assert.deepEqual(s.files.get(ARCHIVE), bytes, 'the archive is as it was');
  assert.deepEqual(writes(s.files), [], 'nothing was written to any file');
  assert.deepEqual(s.files.paths(), [ARCHIVE], 'no temp file, no damaged copy, no lock left');
}

describe('Archives.update: a drop of names the archive does not hold', () => {
  it('resolves and writes nothing for an unknown name on an archive another tool wrote', async () => {
    const s = setup();
    const bytes = commentedArchive();
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, (w) => w.drop(['src/absent.ts']));
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('resolves and writes nothing for an empty list on an archive another tool wrote', async () => {
    const s = setup();
    const bytes = commentedArchive();
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, (w) => w.drop([]));
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('resolves and writes nothing for an unknown name on an archive a rewrite cannot bring into our append layout', async () => {
    const s = setup();
    const { bytes } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, (w) => w.drop(['src/absent.ts']));
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('resolves and writes nothing for an unknown name on an appendable archive', async () => {
    const s = setup();
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, (w) => w.drop(['src/absent.ts']));
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('resolves and writes nothing for an empty list on an appendable archive', async () => {
    const s = setup();
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, (w) => w.drop([]));
    assertUntouched(s, bytes);
    assertReleased(s);
  });
});

/** An append result as plain arrays, for deepEqual. */
function plainResult(result: { written: readonly string[]; replaced: readonly string[]; kept: readonly string[] }): Record<string, string[]> {
  return { written: [...result.written], replaced: [...result.replaced], kept: [...result.kept] };
}

describe('Archives.update: an append that has nothing to write', () => {
  it('returns the result and writes nothing when keepIfSame keeps every item of an archive another tool wrote', async () => {
    const s = setup();
    const bytes = commentedArchive();
    s.files.put(ARCHIVE, bytes);
    const result = await s.archives.update(ARCHIVE, (w) => w.append([entry('src/a.ts', 'alpha'), entry('src/b.ts', 'beta')], 'keepIfSame'));
    assert.deepEqual(plainResult(result), { written: [], replaced: [], kept: ['src/a.ts', 'src/b.ts'] });
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('returns the result without full and writes nothing when keepIfSame keeps every item of an archive a rewrite cannot bring into our append layout', async () => {
    const s = setup();
    const { bytes } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    const result = await s.archives.update(ARCHIVE, (w) => w.append([entry(USABLE_NAME, USABLE_TEXT)], 'keepIfSame'));
    assert.deepEqual(plainResult(result), { written: [], replaced: [], kept: [USABLE_NAME] });
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('writes nothing for an empty item list on an archive another tool wrote', async () => {
    const s = setup();
    const bytes = commentedArchive();
    s.files.put(ARCHIVE, bytes);
    const result = await s.archives.update(ARCHIVE, (w) => w.append([], 'fail'));
    assert.deepEqual(plainResult(result), { written: [], replaced: [], kept: [] });
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('writes nothing and throws no full for an empty item list on an archive a rewrite cannot bring into our append layout', async () => {
    const s = setup();
    const { bytes } = sealedArchive();
    s.files.put(ARCHIVE, bytes);
    const result = await s.archives.update(ARCHIVE, (w) => w.append([], 'fail'));
    assert.deepEqual(plainResult(result), { written: [], replaced: [], kept: [] });
    assertUntouched(s, bytes);
    assertReleased(s);
  });

  it('writes nothing for an empty item list on an appendable archive', async () => {
    const s = setup();
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    const result = await s.archives.update(ARCHIVE, (w) => w.append([], 'fail'));
    assert.deepEqual(plainResult(result), { written: [], replaced: [], kept: [] });
    assertUntouched(s, bytes);
    assertReleased(s);
  });
});

// The directory cache in a hold is checked by the file's directory region, not by the clock: a cached directory is used
// only when the stamp matches and one read of the bytes from the directory offset to the end of the file (central
// records, any zip64 end record and locator, end record, comment) gives the bytes it cached. These tests never depend on
// how much time passed.
//
// Two entries whose names and data have the same lengths, so replacing the second at the tail keeps the file size. The
// replacing write's mtime is set back to the cached one: the stamp can't tell the two files apart, as on a file system
// whose mtime granularity is coarser than the time between the writes.
const ONE = 'one.txt';
const TWO = 'two.txt';
const MINUTE = 60_000;

/** Another process on the same disk: a second `Archives` with its own host. */
function otherProcess(s: Setup, pid = 5353, hostName = 'host-b', tokenPrefix = 'b'): Archives {
  return new Archives({
    files: s.files,
    host: new FakeHost(s.clock, pid, hostName, new Set(), tokenPrefix),
    log: new RecordingLog(),
    tunables: SMALL_TUNABLES,
  });
}

/** Appends `items` through `archives`. */
async function appendAll(archives: Archives, items: readonly NewEntry[]): Promise<void> {
  await archives.update(ARCHIVE, (w) => w.append(items, 'fail'));
}

/** [one, two]: names and data of the same lengths. */
function oneAndTwo(): NewEntry[] {
  return [entry(ONE, 'first!'), entry(TWO, 'second')];
}

/** Appends [one, two] through `archives`. */
async function appendOneAndTwo(archives: Archives): Promise<void> {
  await appendAll(archives, oneAndTwo());
}

/**
 * The directory region a hold checks: from the directory offset the end record names (the zip64 end record's, when a
 * locator right before the end record points at one) to the end of the file. Worked out from the bytes alone.
 */
function directoryRegionOf(bytes: Uint8Array | undefined): MemorySpan {
  assert.ok(bytes !== undefined, 'the archive exists');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let endAt = bytes.length - 22;
  while (endAt >= 0 && !(view.getUint32(endAt, true) === 0x06054b50 && endAt + 22 + view.getUint16(endAt + 20, true) === bytes.length)) {
    endAt -= 1;
  }
  assert.ok(endAt >= 0, 'the file has an end record');
  let offset = view.getUint32(endAt + 16, true);
  const locatorAt = endAt - 20;
  if (locatorAt >= 0 && view.getUint32(locatorAt, true) === 0x07064b50) {
    const zip64EndAt = Number(view.getBigUint64(locatorAt + 8, true));
    assert.equal(view.getUint32(zip64EndAt, true), 0x06064b50, 'the locator points at a zip64 end record');
    offset = Number(view.getBigUint64(zip64EndAt + 48, true));
  }
  return { position: offset, length: bytes.length - offset };
}

/**
 * From the last central record (the end record when the directory is empty) to the end of the file, in an archive with
 * an end record and no comment: what a check of the last record alone would compare.
 */
function lastRecordOnwardsOf(bytes: Uint8Array | undefined): MemorySpan {
  assert.ok(bytes !== undefined, 'the archive exists');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const endAt = bytes.length - 22;
  assert.equal(view.getUint32(endAt, true), 0x06054b50, 'the file ends with an end record without a comment');
  let last = endAt;
  for (let at = view.getUint32(endAt + 16, true); at < endAt; at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)) {
    last = at;
  }
  return { position: last, length: bytes.length - last };
}

/** The bytes of `span` in `bytes`. */
function bytesIn(bytes: Uint8Array | undefined, span: MemorySpan): Uint8Array {
  assert.ok(bytes !== undefined, 'the archive exists');
  return bytes.slice(span.position, span.position + span.length);
}

/** The spans of every handle read of the archive from now on, through the memory port's `before` hook. */
function recordReads(files: MemoryArchiveFiles): MemorySpan[] {
  const spans: MemorySpan[] = [];
  files.before = (op, path, span) => {
    if (op === 'read' && path === ARCHIVE && span !== undefined) {
      spans.push({ position: span.position, length: span.length });
    }
  };
  return spans;
}

/** How this instance came to cache the directory of an archive of `items` before another process changes it. */
interface CacheStart {
  readonly label: string;
  cache(s: Setup, items: readonly NewEntry[]): Promise<void>;
}

/** Another process wrote the items; a minute later this instance read the archive lock-free, which cached it. */
const LOCK_FREE_READ_START: CacheStart = {
  label: 'cached by a lock-free read 60 s after the file was written',
  cache: async (s, items) => {
    await appendAll(otherProcess(s), items);
    s.clock.advance(MINUTE);
    await s.archives.read(ARCHIVE);
  },
};

const CACHE_STARTS: readonly CacheStart[] = [
  {
    label: 'cached by its own append, no time passing',
    cache: (s, items) => appendAll(s.archives, items),
  },
  {
    label: 'cached by its own append, 60 s before',
    cache: async (s, items) => {
      await appendAll(s.archives, items);
      s.clock.advance(MINUTE);
    },
  },
  {
    label: 'cached by a hold that only read the file, 60 s after it was written',
    cache: async (s, items) => {
      await appendAll(otherProcess(s), items);
      s.clock.advance(MINUTE);
      await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    },
  },
  LOCK_FREE_READ_START,
];

/**
 * This instance caches the directory of [one, two] as `start` says; another process (a second `Archives` on the same
 * disk) replaces `two` at the tail with new bytes of the same size; the mtime is set back to the cached one.
 */
async function replacedUnderSameStamp(s: Setup, start: CacheStart): Promise<void> {
  await start.cache(s, oneAndTwo());
  const cached = await s.files.stamp(ARCHIVE);
  assert.ok(cached !== undefined);
  const before = s.files.get(ARCHIVE);
  await otherProcess(s).update(ARCHIVE, (w) => w.append([entry(TWO, 'SECOND')], 'replace'));
  s.files.setMtime(ARCHIVE, cached.mtimeMs);
  assert.deepEqual(await s.files.stamp(ARCHIVE), cached, 'the setup keeps the stamp');
  assert.notDeepEqual(s.files.get(ARCHIVE), before, 'the bytes did change');
}

const ONE_READ_OF_THE_REGION = 'one read: the directory region, from the directory offset to the end of the file';

describe('Archives.update: the directory cache in a hold, when nothing changed', () => {
  it('uses the directory its own append cached in the next hold, with one read of the directory region and no time passing', async () => {
    const s = setup();
    await appendOneAndTwo(s.archives);
    const region = directoryRegionOf(s.files.get(ARCHIVE));
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, [ONE, TWO]);
    assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  it('uses the directory its own append cached in the next hold 60 s later, with one read of the directory region', async () => {
    const s = setup();
    await appendOneAndTwo(s.archives);
    const region = directoryRegionOf(s.files.get(ARCHIVE));
    s.clock.advance(MINUTE);
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, [ONE, TWO]);
    assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  it('uses the directory a lock-free read cached in the next hold, with one read of the directory region', async () => {
    const s = setup();
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    await s.archives.read(ARCHIVE);
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(reads, [directoryRegionOf(bytes)], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  it('uses the directory a hold that only read cached in the next hold, with one read of the directory region', async () => {
    const s = setup();
    const bytes = zipBytes([A, B]);
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(reads, [directoryRegionOf(bytes)], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  it('caches an archive of only an end record and checks the end record in the next hold', async () => {
    const s = setup();
    const bytes = zipBytes([]);
    assert.equal(bytes.length, 22, 'the fixture is one end record');
    s.files.put(ARCHIVE, bytes);
    await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, []);
    assert.deepEqual(directoryRegionOf(bytes), { position: 0, length: 22 }, 'the region of an empty directory is the end record');
    assert.deepEqual(reads, [{ position: 0, length: 22 }], 'one read: the end record');
    assertReleased(s);
  });

  it('checks the end record in the next hold after this instance dropped every entry', async () => {
    const s = setup();
    await appendOneAndTwo(s.archives);
    await s.archives.update(ARCHIVE, (w) => w.drop([ONE, TWO]));
    const size = s.files.get(ARCHIVE)?.length ?? 0;
    assert.ok(size > 22, 'the dead entries stay in the file');
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, []);
    assert.deepEqual(directoryRegionOf(s.files.get(ARCHIVE)), { position: size - 22, length: 22 }, 'the region of an empty directory is the end record');
    assert.deepEqual(reads, [{ position: size - 22, length: 22 }], 'one read: the end record');
    assertReleased(s);
  });

  it('reads the directory region once in the next hold after this instance dropped one of two entries: the remaining record and the end record', async () => {
    const s = setup();
    await appendOneAndTwo(s.archives);
    await s.archives.update(ARCHIVE, (w) => w.drop([ONE]));
    const bytes = s.files.get(ARCHIVE);
    const region = directoryRegionOf(bytes);
    assert.equal(region.length, 46 + utf8(TWO).length + 9 + 22, 'the region holds the record of two and the end record');
    assert.equal(region.position + region.length, bytes?.length, 'the region ends at the end of the file');
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, [TWO]);
    assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  // Archives another tool wrote, which a hold that only reads leaves as they are: the region reaches past the end record's
  // fixed part to the end of the file.
  for (const [label, options] of [
    ['through the end record comment', { end: { comment: utf8('made by another tool') } }],
    ['through the zip64 end record, its locator and the end record', { zip64End: true }],
  ] as const) {
    it(`reads the directory region once in the next hold, from the directory offset ${label} to the end of the file`, async () => {
      const s = setup();
      const built = buildArchive(
        [
          { name: 'src/a.ts', data: utf8('alpha') },
          { name: 'src/b.ts', data: utf8('beta') },
        ],
        options,
      );
      const region = { position: built.directoryOffset, length: built.bytes.length - built.directoryOffset };
      assert.deepEqual(directoryRegionOf(built.bytes), region, 'the helper finds the directory offset the fixture wrote');
      s.files.put(ARCHIVE, built.bytes);
      await s.archives.update(ARCHIVE, async (w) => names(w.directory));
      const reads = recordReads(s.files);
      const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
      assert.deepEqual(seen, ['src/a.ts', 'src/b.ts']);
      assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
      assert.deepEqual(s.files.get(ARCHIVE), built.bytes, 'holds that only read leave the archive as it was');
      assertReleased(s);
    });
  }
});

describe('Archives.update: the directory cache in a hold, after a same-size change under the same stamp', () => {
  for (const start of CACHE_STARTS) {
    it(`reads an entry another process replaced with its new bytes after this instance appends (${start.label})`, async () => {
      const s = setup();
      await replacedUnderSameStamp(s, start);
      await s.archives.update(ARCHIVE, (w) => w.append([entry('three.txt', 'third')], 'fail'));
      assert.equal(textOf(await s.archives.readEntry(ARCHIVE, TWO)), 'SECOND');
      assertReleased(s);
    });

    it(`leaves every entry readable after this instance appends (${start.label})`, async () => {
      const s = setup();
      await replacedUnderSameStamp(s, start);
      await s.archives.update(ARCHIVE, (w) => w.append([entry('three.txt', 'third')], 'fail'));
      const fresh = otherProcess(s, 6464, 'host-c', 'c');
      const directory = await fresh.read(ARCHIVE);
      assert.deepEqual(names(directory), [ONE, TWO, 'three.txt']);
      const failures: string[] = [];
      for (const name of names(directory)) {
        const error = await failureOf(fresh.readEntry(ARCHIVE, name));
        if (error !== undefined) {
          failures.push(`${name}: ${String(error)}`);
        }
      }
      assert.deepEqual(failures, [], 'no entry is broken');
    });

    it(`gives the next hold's task the new bytes of the replaced entry (${start.label})`, async () => {
      const s = setup();
      await replacedUnderSameStamp(s, start);
      const text = await s.archives.update(ARCHIVE, async (w) => textOf(await w.readEntry(TWO)));
      assert.equal(text, 'SECOND');
      assertReleased(s);
    });
  }

  it('reads the directory region, finds it changed and reads the directory from the file, for a directory a lock-free read cached', async () => {
    const s = setup();
    await replacedUnderSameStamp(s, LOCK_FREE_READ_START);
    const region = directoryRegionOf(s.files.get(ARCHIVE));
    const reads = recordReads(s.files);
    const crc = await s.archives.update(ARCHIVE, async (w) => w.directory.entries.find((e) => e.name === TWO)?.crc32);
    assert.equal(crc, crc32(utf8('SECOND')), 'the directory shows the replaced entry');
    assert.deepEqual(reads[0], region, 'the first read is the directory region check');
    assert.ok(reads.length > 1, 'then the hold read the directory');
    assertReleased(s);
  });
});

// A tail replace of two entries in one append, by another process: `b` gets other bytes of the same size (stored, as
// small data always is, so its compressed size is its size), `c` is written again byte for byte (same name, data and
// mtime second). The file keeps its size, `c`'s record and the end record keep their bytes, and the mtime is set back:
// only `b`'s record in the middle of the directory differs. A check of the last record alone can't see that.
const NAME_A = 'a.txt';
const NAME_B = 'b.txt';
const NAME_C = 'c.txt';
const B_BEFORE = 'bravo!';
const B_AFTER = 'BRAVO?';

/** [a, b, c], all three stored. */
function abc(): NewEntry[] {
  return [entry(NAME_A, 'alpha!'), entry(NAME_B, B_BEFORE), entry(NAME_C, 'charlie')];
}

/**
 * This instance caches the directory of [a, b, c] as `start` says; another process replaces b and c at the tail in one
 * append, b with new bytes of the same size and c with its own bytes; the mtime is set back to the cached one. Asserts
 * the change is invisible to the stamp and to the last record and end record.
 */
async function middleRecordChangedUnderSameTail(s: Setup, start: CacheStart): Promise<void> {
  await start.cache(s, abc());
  const cached = await s.files.stamp(ARCHIVE);
  assert.ok(cached !== undefined);
  const before = s.files.get(ARCHIVE);
  const lastBefore = lastRecordOnwardsOf(before);
  const replaced = await otherProcess(s).update(ARCHIVE, (w) => w.append([entry(NAME_B, B_AFTER), entry(NAME_C, 'charlie')], 'replace'));
  assert.deepEqual([...replaced.replaced], [NAME_B, NAME_C], 'the other process replaced b and c');
  s.files.setMtime(ARCHIVE, cached.mtimeMs);
  const after = s.files.get(ARCHIVE);
  assert.deepEqual(await s.files.stamp(ARCHIVE), cached, 'the setup keeps the stamp');
  assert.notDeepEqual(after, before, 'the bytes did change');
  assert.deepEqual(lastRecordOnwardsOf(after), lastBefore, 'the last record starts at the same offset');
  assert.deepEqual(bytesIn(after, lastBefore), bytesIn(before, lastBefore), 'the last record and the end record are the same bytes');
  assert.notDeepEqual(bytesIn(after, directoryRegionOf(after)), bytesIn(before, directoryRegionOf(before)), 'the directory region did change');
}

describe('Archives.update: the directory cache in a hold, after a tail replace that kept the last record', () => {
  for (const start of CACHE_STARTS) {
    it(`gives the next hold's task the new bytes of the entry replaced in the middle of the directory (${start.label})`, async () => {
      const s = setup();
      await middleRecordChangedUnderSameTail(s, start);
      const text = await s.archives.update(ARCHIVE, async (w) => textOf(await w.readEntry(NAME_B)));
      assert.equal(text, B_AFTER);
      assertReleased(s);
    });

    it(`leaves every entry readable, b with its new bytes, after this instance appends (${start.label})`, async () => {
      const s = setup();
      await middleRecordChangedUnderSameTail(s, start);
      await s.archives.update(ARCHIVE, (w) => w.append([entry('d.txt', 'delta')], 'fail'));
      const fresh = otherProcess(s, 6464, 'host-c', 'c');
      const directory = await fresh.read(ARCHIVE);
      assert.deepEqual(names(directory), [NAME_A, NAME_B, NAME_C, 'd.txt']);
      const texts: Record<string, string> = {};
      const failures: string[] = [];
      for (const name of names(directory)) {
        try {
          texts[name] = textOf(await fresh.readEntry(ARCHIVE, name));
        } catch (error) {
          failures.push(`${name}: ${String(error)}`);
        }
      }
      assert.deepEqual(failures, [], 'no entry is broken');
      assert.deepEqual(texts, { [NAME_A]: 'alpha!', [NAME_B]: B_AFTER, [NAME_C]: 'charlie', 'd.txt': 'delta' });
      assertReleased(s);
    });
  }
});

/** The dead marker as it sits in the file. */
const DEAD_MARKER = Uint8Array.of(0x50, 0x4b, 0xde, 0xad);

describe('Archives.update: the directory cache in a hold, after this instance replaced entries', () => {
  it('reads the directory region once in the next hold after its own tail replace', async () => {
    const s = setup();
    await appendOneAndTwo(s.archives);
    await s.archives.update(ARCHIVE, (w) => w.append([entry(TWO, 'second, and longer now')], 'replace'));
    const bytes = s.files.get(ARCHIVE);
    assert.equal(indexOfBytes(bytes, DEAD_MARKER), -1, 'a tail replace leaves no dead marker');
    const region = directoryRegionOf(bytes);
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, [ONE, TWO]);
    assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  it('reads the directory region once in the next hold after its own replace of an entry that is not the last, which marks the old one dead after the directory write', async () => {
    const s = setup();
    await appendOneAndTwo(s.archives);
    await s.archives.update(ARCHIVE, (w) => w.append([entry(ONE, 'first, and longer now')], 'replace'));
    const bytes = s.files.get(ARCHIVE);
    assert.equal(indexOfBytes(bytes, DEAD_MARKER), 0, 'the old entry at offset 0 is marked dead');
    const region = directoryRegionOf(bytes);
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, [TWO, ONE]);
    assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });

  it('reads the directory region once in the next hold after its own replace of a name with several records, which shrinks the file', async () => {
    const s = setup();
    const copies: ZipItem[] = [1, 2, 3, 4].map((i) => ({ name: 'src/a.ts', data: `alpha, copy ${i}` }));
    s.files.put(ARCHIVE, zipBytes([...copies, B]));
    const sizeBefore = s.files.get(ARCHIVE)?.length ?? 0;
    await s.archives.update(ARCHIVE, (w) => w.append([entry('src/a.ts', 'a')], 'replace'));
    const bytes = s.files.get(ARCHIVE);
    assert.ok((bytes?.length ?? Infinity) < sizeBefore, 'the file got shorter');
    const region = directoryRegionOf(bytes);
    const reads = recordReads(s.files);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, ['src/b.ts', 'src/a.ts']);
    assert.deepEqual(reads, [region], ONE_READ_OF_THE_REGION);
    assertReleased(s);
  });
});

/**
 * a.txt and b.txt, plus a record of c.txt that has no bytes in the file and whose local header offset lies 4 KiB past the
 * end of the file. Appendable: only a crafted file has such a record.
 */
function strayRecordArchive(): Uint8Array {
  const build = (offset: number): Uint8Array =>
    buildArchive([
      { name: 'a.txt', data: utf8('alpha') },
      { name: 'b.txt', data: utf8('bravo') },
      { name: 'c.txt', data: utf8('charlie'), recordOnly: true, central: { offset } },
    ]).bytes;
  return build(build(0).length + 4096);
}

describe('Archives.update: after a drop of a record whose local header offset is past the end of the file', () => {
  it('appends in the next hold without a conflict rerun, and every entry reads', async () => {
    const s = setup();
    s.files.put(ARCHIVE, strayRecordArchive());
    const start = await otherProcess(s, 6464, 'host-c', 'c').read(ARCHIVE);
    assert.deepEqual(names(start), ['a.txt', 'b.txt'], 'the reader lists the two real entries');
    assert.deepEqual(
      start?.records.map((r) => r.name),
      ['a.txt', 'b.txt', 'c.txt'],
    );
    assert.equal(start?.appendable, true, 'the crafted archive is appendable');
    await s.archives.update(ARCHIVE, (w) => w.drop(['c.txt']));
    let runs = 0;
    const result = await s.archives.update(ARCHIVE, async (w) => {
      runs += 1;
      return w.append([entry('d.txt', 'delta')], 'fail');
    });
    assert.deepEqual(plainResult(result), { written: ['d.txt'], replaced: [], kept: [] });
    assert.equal(runs, 1, 'the task ran once: no conflict rerun');
    const fresh = otherProcess(s, 7575, 'host-d', 'd');
    assert.deepEqual(names(await fresh.read(ARCHIVE)), ['a.txt', 'b.txt', 'd.txt']);
    const texts: Record<string, string> = {};
    for (const name of ['a.txt', 'b.txt', 'd.txt']) {
      texts[name] = textOf(await fresh.readEntry(ARCHIVE, name));
    }
    assert.deepEqual(texts, { 'a.txt': 'alpha', 'b.txt': 'bravo', 'd.txt': 'delta' });
    assertReleased(s);
  });

  it('leaves a file a fresh read takes whole, ending at its end record', async () => {
    const s = setup();
    s.files.put(ARCHIVE, strayRecordArchive());
    await s.archives.update(ARCHIVE, (w) => w.drop(['c.txt']));
    const bytes = s.files.get(ARCHIVE);
    const region = directoryRegionOf(bytes);
    assert.equal(region.position + region.length, bytes?.length);
    const directory = await otherProcess(s, 7575, 'host-d', 'd').read(ARCHIVE);
    assert.ok(directory !== undefined, 'the archive exists');
    assert.deepEqual(names(directory), ['a.txt', 'b.txt']);
    assert.equal(directory.fileSize, bytes?.length);
    assert.equal(directory.directoryOffset + directory.directorySize + 22, bytes?.length, 'the file ends at the end record');
  });
});

/**
 * A readMaxDirectoryBytes under the 76 bytes of the zip64 records, over the 54-byte directory, and over the 63 bytes our
 * own layout gives that directory, so a recovery or rewrite would not fail on the cap itself.
 */
const CAP_UNDER_THE_GAP = 70;
/** A readMaxDirectoryBytes over the directory and the zip64 records, under the whole region with the 65,535-byte comment. */
const CAP_UNDER_THE_REGION = 200;

/**
 * One entry, a zip64 end record and locator, and an end record with a 65,535-byte comment: the end window the reader
 * scans starts at the end record, so the 76 bytes of the zip64 records lie between the directory and the window.
 */
function zip64WithLongComment(): BuiltArchive {
  const built = buildArchive([{ name: 'src/a.ts', data: utf8('alpha') }], { zip64End: true, end: { comment: textBytes(0xffff, 21) } });
  assert.ok(built.directorySize <= CAP_UNDER_THE_GAP, 'the directory is within both caps');
  assert.equal(built.endOffset - (built.directoryOffset + built.directorySize), 76, 'the zip64 records lie between the directory and the end record');
  assert.ok(built.bytes.length - built.directoryOffset > CAP_UNDER_THE_REGION, 'the whole region is over both caps');
  return built;
}

describe('Archives: an archive whose end of the file passes readMaxDirectoryBytes', () => {
  it('reads it lock-free when the bytes between the directory and the end window pass the cap', async () => {
    const s = setup({ readMaxDirectoryBytes: CAP_UNDER_THE_GAP });
    const built = zip64WithLongComment();
    s.files.put(ARCHIVE, built.bytes);
    assert.deepEqual(names(await s.archives.read(ARCHIVE)), ['src/a.ts']);
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/a.ts')), 'alpha');
    assert.deepEqual(s.files.journal, []);
  });

  it('gives a hold its directory without recovering or writing it when the bytes between the directory and the end window pass the cap', async () => {
    const s = setup({ readMaxDirectoryBytes: CAP_UNDER_THE_GAP });
    const built = zip64WithLongComment();
    s.files.put(ARCHIVE, built.bytes);
    const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
    assert.deepEqual(seen, ['src/a.ts']);
    assert.deepEqual(s.reports, [], 'no recovery');
    assert.deepEqual(s.files.get(ARCHIVE), built.bytes, 'the archive is as it was');
    assertReleased(s);
  });

  for (const [capLabel, cap] of [
    ['the bytes between the directory and the end window pass readMaxDirectoryBytes', CAP_UNDER_THE_GAP],
    ['only the whole directory region passes readMaxDirectoryBytes', CAP_UNDER_THE_REGION],
  ] as const) {
    for (const [startLabel, start] of [
      ['a hold that only read it', (s: Setup) => s.archives.update(ARCHIVE, async (w) => names(w.directory))],
      ['a lock-free read', (s: Setup) => s.archives.read(ARCHIVE)],
    ] as const) {
      it(`reads the directory from the file in the next hold after ${startLabel}, when ${capLabel}`, async () => {
        const s = setup({ readMaxDirectoryBytes: cap });
        const built = zip64WithLongComment();
        s.files.put(ARCHIVE, built.bytes);
        await start(s);
        const reads = recordReads(s.files);
        const seen = await s.archives.update(ARCHIVE, async (w) => names(w.directory));
        assert.deepEqual(seen, ['src/a.ts']);
        assert.ok(
          reads.some((r) => r.position === built.directoryOffset && r.length === built.directorySize),
          `the hold read the directory itself, not only a cached region; reads: ${JSON.stringify(reads)}`,
        );
        assert.deepEqual(s.files.get(ARCHIVE), built.bytes, 'the archive is as it was');
        assertReleased(s);
      });
    }
  }
});

describe('Archives: empty archives', () => {
  it('lets a second empty archive of one instance take a name an append gave the first one', async () => {
    const s = setup();
    await s.archives.update(ARCHIVE, (w) => w.append([entry('src/same.ts', 'one')], 'fail'));
    const result = await s.archives.update(OTHER_ARCHIVE, (w) => w.append([entry('src/same.ts', 'two')], 'fail'));
    assert.deepEqual(plainResult(result), { written: ['src/same.ts'], replaced: [], kept: [] });
    assert.equal(textOf(await s.archives.readEntry(OTHER_ARCHIVE, 'src/same.ts')), 'two');
    assert.equal(textOf(await s.archives.readEntry(ARCHIVE, 'src/same.ts')), 'one');
  });

  it('lets a third empty archive take a folder of a name appended to two empty archives at the same time', async () => {
    const s = setup();
    const second = new Archives({ files: s.files, host: new FakeHost(s.clock, 5353, 'host-b', new Set(), 'b'), log: new RecordingLog(), tunables: SMALL_TUNABLES });
    const gate = deferred();
    let firstAtWrite = false;
    s.port.before = async (op, path) => {
      if (op === 'write' && path === ARCHIVE && !firstAtWrite) {
        // The first append has planned against its empty directory; the second runs its whole append meanwhile.
        firstAtWrite = true;
        await gate.promise;
      }
    };
    const first = s.archives.update(ARCHIVE, (w) => w.append([entry('src/same.ts', 'one')], 'fail'));
    await until(() => firstAtWrite, 'the first append at its write');
    const other = await second.update(OTHER_ARCHIVE, (w) => w.append([entry('src/same.ts', 'two')], 'fail'));
    gate.resolve();
    const one = await first;
    assert.deepEqual(plainResult(one), { written: ['src/same.ts'], replaced: [], kept: [] });
    assert.deepEqual(plainResult(other), { written: ['src/same.ts'], replaced: [], kept: [] });
    const third = await s.archives.update('/store/history-2026-10.zip', (w) => w.append([entry('src/same.ts/inner.ts', 'three')], 'fail'));
    assert.deepEqual(plainResult(third), { written: ['src/same.ts/inner.ts'], replaced: [], kept: [] });
  });
});
