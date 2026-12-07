// The lock between real processes: child processes (lockChild.js) append to one archive in a temp folder through the
// Node port. With the lock nothing is lost; without it (the control) appends race. A lock left by a dead process on
// this host is broken. Every child watches this process's PID and has a hard limit; the hooks kill what is left of
// them by PID and check they are gone.
import * as assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Archives } from '../../../src/core/archive/archives';
import type { ArchiveDirectory } from '../../../src/core/archive/archives';
import { lockPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { childEntryName, childEntryText } from './lockChild';
import type { LockChildReport } from './lockChild';
import { RecordingLog, textOf } from './lockTestKit';
import { hasTool, makeTempDir, removeTempDir, runTool } from './zipTools';

/** The compiled child script, next to this compiled test. */
const CHILD_SCRIPT = path.join(__dirname, 'lockChild.js');
const APPENDS_PER_CHILD = 200;
/** For the children that append under the lock: a wait long enough for heavy contention, short polls. */
const CONTENDED_TUNABLES = { lockWaitMs: 20000, lockPollMs: 2 };

interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Whether `pid` exists. A process that exists but isn't ours (EPERM) counts as alive. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Waits up to `timeoutMs` for the PIDs to be gone and returns the ones still alive. */
async function waitUntilGone(pids: readonly number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    alive = alive.filter(isAlive);
  }
  return alive;
}

/** The report a child printed as its last line. */
function reportOf(result: ChildResult): LockChildReport {
  const line = result.stdout.trim().split('\n').pop() ?? '';
  assert.ok(line.startsWith('{'), `the child printed a report; stdout: ${result.stdout} stderr: ${result.stderr}`);
  return JSON.parse(line) as LockChildReport;
}

/** The expected entry names of writers 1..writers, sorted. */
function expectedNames(writers: number, count: number): string[] {
  const out: string[] = [];
  for (let writer = 1; writer <= writers; writer++) {
    for (let index = 0; index < count; index++) {
      out.push(childEntryName(writer, index));
    }
  }
  return out.sort();
}

/** Reads an archive from this process: its entries whose bytes are right, or broken when it doesn't read. */
async function survey(archivePath: string, writers: number): Promise<{ broken: boolean; right: number; total: number }> {
  const archives = new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: new RecordingLog() });
  let directory: ArchiveDirectory | undefined;
  try {
    directory = await archives.read(archivePath);
  } catch (error) {
    if (error instanceof ArchiveError && error.kind === 'broken') {
      return { broken: true, right: 0, total: 0 };
    }
    throw error;
  }
  assert.ok(directory !== undefined, 'the archive exists');
  let right = 0;
  for (const entry of directory.entries) {
    const match = /^w(\d+)\/entry-(\d+)\.txt$/.exec(entry.name);
    if (match === null || Number(match[1]) < 1 || Number(match[1]) > writers) {
      continue;
    }
    try {
      const text = textOf(await archives.readEntry(archivePath, entry.name));
      if (text === childEntryText(Number(match[1]), Number(match[2]))) {
        right += 1;
      }
    } catch (error) {
      if (!(error instanceof ArchiveError)) {
        throw error;
      }
    }
  }
  return { broken: false, right, total: directory.entries.length };
}

describe('Archive lock between processes', function () {
  this.timeout(30000);
  let dir = '';
  const started: ChildProcess[] = [];

  /** Starts lockChild.js with this guard PID (this process by default) and collects its output. */
  function startChild(args: readonly string[], guardPid = process.pid): { readonly child: ChildProcess; readonly done: Promise<ChildResult> } {
    const child = spawn(process.execPath, [CHILD_SCRIPT, String(guardPid), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    started.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const done = new Promise<ChildResult>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    return { child, done };
  }

  /** Runs `writers` children that append without the lock, and reads what is left. */
  async function raceWithoutLock(archiveName: string, writers: number): Promise<{ broken: boolean; right: number; expected: number }> {
    const archivePath = path.join(dir, archiveName);
    const children = [];
    for (let writer = 1; writer <= writers; writer++) {
      children.push(startChild(['nolock', archivePath, String(writer), String(APPENDS_PER_CHILD)]));
    }
    const results = await Promise.all(children.map((c) => c.done));
    for (const result of results) {
      // A child that crashed would make the control pass for the wrong reason.
      assert.equal(result.code, 0, `a control child ended with ${String(result.code)}: ${result.stderr}`);
      const report = reportOf(result);
      assert.equal(report.ok + report.failed, APPENDS_PER_CHILD);
    }
    const found = await survey(archivePath, writers);
    return { broken: found.broken, right: found.right, expected: writers * APPENDS_PER_CHILD };
  }

  beforeEach(() => {
    dir = makeTempDir('hk-processes-');
  });

  afterEach(async () => {
    for (const child of started) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    const pids = started.map((child) => child.pid).filter((pid): pid is number => pid !== undefined);
    started.length = 0;
    const alive = await waitUntilGone(pids, 5000);
    removeTempDir(dir);
    assert.deepEqual(alive, [], 'every child process exited');
  });

  it('keeps all 600 entries of three processes appending 200 each with the lock, every byte right', async function () {
    this.timeout(30000);
    const archivePath = path.join(dir, 'history-2026-12.zip');
    const children = [1, 2, 3].map((writer) =>
      startChild(['lock', archivePath, String(writer), String(APPENDS_PER_CHILD), JSON.stringify(CONTENDED_TUNABLES)]),
    );
    const results = await Promise.all(children.map((c) => c.done));
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      const report = reportOf(result);
      assert.equal(report.failed, 0, `writer ${report.writer} failed: ${report.errors.join(', ')}`);
      assert.equal(report.ok, APPENDS_PER_CHILD);
    }
    const archives = new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: new RecordingLog() });
    const directory = await archives.read(archivePath);
    assert.ok(directory !== undefined);
    assert.deepEqual(directory.entries.map((e) => e.name).sort(), expectedNames(3, APPENDS_PER_CHILD));
    const found = await survey(archivePath, 3);
    assert.equal(found.right, 3 * APPENDS_PER_CHILD, 'every entry has the bytes its writer wrote');
    assert.deepEqual(fs.readdirSync(dir), ['history-2026-12.zip'], 'no lock, staged, temp or damaged file left');
    if (hasTool('unzip')) {
      const run = runTool('unzip', ['-t', archivePath]);
      assert.equal(run.status, 0, `unzip -t: ${run.stderr}${run.stdout.toString('utf8')}`);
    } else {
      console.log('      unzip -t skipped: unzip is not installed');
    }
  });

  it('loses or breaks entries when the same processes append without the lock (the control)', async function () {
    this.timeout(30000);
    // Three writers that ignore the lock race between their directory read and their write, so entries go missing or
    // the archive breaks. A fast machine could by chance run the three one after another; then one retry with six
    // writers, which can't plausibly all miss each other.
    let outcome = await raceWithoutLock('history-2026-10.zip', 3);
    if (!outcome.broken && outcome.right === outcome.expected) {
      outcome = await raceWithoutLock('history-2026-11.zip', 6);
    }
    assert.ok(outcome.broken || outcome.right < outcome.expected, `kept all ${outcome.expected} entries without the lock`);
  });

  it('breaks a lock left by a dead process on this host and gets the lock at once', async function () {
    this.timeout(15000);
    const archivePath = path.join(dir, 'history-2026-12.zip');
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10000 });
    assert.equal(dead.status, 0);
    assert.equal(isAlive(dead.pid), false);
    const owner = { pid: dead.pid, host: os.hostname(), token: 'deadbeefdeadbeef', time: Date.now() };
    fs.writeFileSync(lockPathOf(archivePath), JSON.stringify(owner));
    // The lock is fresh and the wait is shorter than the default stale limit, so only the dead-PID rule can free it.
    const result = await startChild(['lock', archivePath, '1', '1', JSON.stringify({ lockWaitMs: 4000 })]).done;
    assert.equal(result.code, 0, result.stderr);
    const report = reportOf(result);
    assert.equal(report.ok, 1, report.errors.join(', '));
    const found = await survey(archivePath, 1);
    assert.equal(found.right, 1);
    assert.deepEqual(fs.readdirSync(dir), ['history-2026-12.zip'], 'the stale lock and its staged name are gone');
  });

  it('waits on a fresh lock naming another host, even with a PID that does not run here, and times out', async function () {
    this.timeout(15000);
    const archivePath = path.join(dir, 'history-2026-12.zip');
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10000 });
    const lock = JSON.stringify({ pid: dead.pid, host: `${os.hostname()}-elsewhere`, token: 'deadbeefdeadbeef', time: Date.now() });
    fs.writeFileSync(lockPathOf(archivePath), lock);
    const result = await startChild(['lock', archivePath, '1', '1', JSON.stringify({ lockWaitMs: 1000 })]).done;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(reportOf(result).errors, ['lockTimeout']);
    assert.equal(fs.readFileSync(lockPathOf(archivePath), 'utf8'), lock, 'the lock is left as it was');
  });

  it('a child exits on its own once its guard process is gone', async function () {
    this.timeout(10000);
    const guard = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { stdio: 'ignore' });
    started.push(guard);
    const guardGone = new Promise<void>((resolve) => guard.on('close', () => resolve()));
    assert.ok(guard.pid !== undefined);
    const idle = startChild(['idle', path.join(dir, 'history-2026-12.zip')], guard.pid);
    await guardGone;
    const goneAt = Date.now();
    const result = await idle.done;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(Date.now() - goneAt < 3000, `the child took ${Date.now() - goneAt} ms after its guard ended`);
  });
});
