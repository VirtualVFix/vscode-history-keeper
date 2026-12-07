// The `landed` step of `Archives.update`: it runs once, under the lock, after the task's write passed the path check, so a
// caller (the intake's claims) never acts on a write that didn't land. On the in-memory port with a fake host.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import { RecordingLog, SMALL_TUNABLES, archiveError, utf8, zipBytes } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';

const ARCHIVE = '/store/history-2026-12.zip';
const LOCK = lockPathOf(ARCHIVE);
const ENTRY_TIME = Date.UTC(2026, 11, 7, 10, 0, 0);

interface Setup {
  readonly files: MemoryArchiveFiles;
  readonly archives: Archives;
}

/** An `Archives` on an in-memory disk that holds one archive. */
function setup(): Setup {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  files.put(ARCHIVE, zipBytes([{ name: 'src/a.ts', data: 'alpha' }]));
  const archives = new Archives({ files, host: new FakeHost(clock), log: new RecordingLog(), tunables: { ...SMALL_TUNABLES, conflictRetries: 2 } });
  return { files, archives };
}

describe('Archives.update: the landed step', () => {
  it('runs after the task, with the task value, and its answer is the value of the update', async () => {
    const s = setup();
    const steps: string[] = [];
    const value = await s.archives.update(
      ARCHIVE,
      async (w) => {
        steps.push('task');
        await w.append([{ name: 'src/b.ts', data: utf8('beta'), mtimeMs: ENTRY_TIME }], 'fail');
        return 'from the task';
      },
      async (fromTask) => {
        steps.push(`landed after "${fromTask}"`);
        return 'from the step';
      },
    );
    assert.deepEqual(steps, ['task', 'landed after "from the task"']);
    assert.equal(value, 'from the step');
  });

  it('runs after the check that the path still leads to the written file: when the file was swapped, the step runs on no attempt', async () => {
    const s = setup();
    let swaps = 0;
    s.files.before = (op, path) => {
      if (op === 'write' && path === ARCHIVE) {
        swaps += 1;
        s.files.put(ARCHIVE, zipBytes([{ name: `src/swap-${swaps}.ts`, data: 'x' }]));
      }
    };
    let landed = 0;
    await assert.rejects(
      s.archives.update(
        ARCHIVE,
        (w) => w.append([{ name: 'src/c.ts', data: utf8('gamma'), mtimeMs: ENTRY_TIME }], 'fail').then(() => 'done'),
        async (value) => {
          landed += 1;
          return value;
        },
      ),
      archiveError('moved'),
    );
    assert.equal(landed, 0);
  });

  it('does not run when the task throws', async () => {
    const s = setup();
    let landed = 0;
    await assert.rejects(
      s.archives.update(
        ARCHIVE,
        async () => {
          throw new Error('the task failed');
        },
        async (value: string) => {
          landed += 1;
          return value;
        },
      ),
      /the task failed/,
    );
    assert.equal(landed, 0);
  });

  it('runs under the lock, which is released after it', async () => {
    const s = setup();
    let lockedInStep: boolean | undefined;
    await s.archives.update(
      ARCHIVE,
      async () => 1,
      async (value) => {
        lockedInStep = s.files.has(LOCK);
        return value;
      },
    );
    assert.equal(lockedInStep, true);
    assert.equal(s.files.has(LOCK), false);
  });

  it('runs once when the task ran twice after a conflict, after the last run of the task', async () => {
    const s = setup();
    const steps: string[] = [];
    let runs = 0;
    await s.archives.update(
      ARCHIVE,
      async () => {
        runs += 1;
        steps.push(`task ${runs}`);
        if (runs === 1) {
          throw new ArchiveError('conflict', ARCHIVE, 'injected: another process wrote');
        }
        return runs;
      },
      async (value) => {
        steps.push('landed');
        return value;
      },
    );
    assert.deepEqual(steps, ['task 1', 'task 2', 'landed']);
  });

  it('does not check the path again when the step wrote nothing: an archive that was missing and stays so is no rerun', async () => {
    const s = setup();
    const missing = '/store/history-2026-11.zip';
    let tasks = 0;
    let landed = 0;
    await s.archives.update(
      missing,
      async () => {
        tasks += 1;
        return 'nothing written';
      },
      async (value) => {
        landed += 1;
        return value;
      },
    );
    assert.deepEqual({ tasks, landed }, { tasks: 1, landed: 1 });
    assert.equal(s.files.has(missing), false);
  });

  it('checks the path again after the step wrote: a swap during the step is a rerun of the task and the step', async () => {
    const s = setup();
    let swapped = false;
    let landed = 0;
    await s.archives.update(
      ARCHIVE,
      async (w) => w.directory.entries.length,
      async (value, w) => {
        landed += 1;
        if (!swapped) {
          swapped = true;
          s.files.before = (op, path) => {
            if (op === 'write' && path === ARCHIVE) {
              s.files.before = undefined;
              s.files.put(ARCHIVE, zipBytes([{ name: 'src/a.ts', data: 'alpha' }]));
            }
          };
        }
        await w.append([{ name: `src/step-${landed}.ts`, data: utf8('x'), mtimeMs: ENTRY_TIME }], 'fail');
        return value;
      },
    );
    assert.equal(landed, 2);
  });
});
