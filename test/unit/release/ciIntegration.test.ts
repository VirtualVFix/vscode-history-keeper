// Drives scripts/ci-integration.mjs, the runner CI uses for the integration tests, against a fake test command
// passed after `--` (see fakeIntegration.ts). A fake `npm` sits first on PATH in every run, so a script that
// falls back to its default command never starts a real VS Code from a unit test.
import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  assertCiScriptExists,
  CI_INTEGRATION_SCRIPT,
  envWithFakeNpm,
  installFakeIntegration,
  installFakeNpm,
  killIfCommandHas,
  recordedPids,
  READDIR_LINE,
  STABLE_UTILITY_WORKER_LINES,
  STABLE_WATCHER_RESTART_LINE,
  waitUntilGone,
  WATCHER_CRASH_LINE,
  WATCHER_RESTART_LINE,
  WATCHER_SHUTDOWN_LINE,
  type FakeAttempt,
  type FakeIntegration,
  type FakeNpm,
} from './fakeIntegration';

const ROOT = path.resolve(__dirname, '../../../..');

// ---------------------------------------------------------------------------------------------
// Running the script.

/** What a run of the script did. */
interface ScriptRun {
  /** The exit code, or null when it ended by a signal or the test had to kill it. */
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Both streams in the order they arrived. */
  output: string;
  /** Milliseconds from the start to the exit. */
  exitedAfter: number;
  /** Milliseconds from the start to the arrival of the first chunk that completes `text`, or undefined. */
  firstSeen(text: string): number | undefined;
}

interface RunOptions {
  /** Called once the script started; the run waits for it. */
  whileRunning?: (child: ChildProcess) => Promise<void>;
  /** The test kills the script after this long. */
  killAfterMs?: number;
  /** Reads nothing from the script's stderr for this long after the start, so what the script writes there backs up. */
  holdStderrMs?: number;
}

/** How the script process ended. */
interface ScriptExit {
  status: number | null;
  signal: NodeJS.Signals | null;
  exitedAfter: number;
}

/** Temp folders and script PIDs of the current test, for afterEach. */
const tempDirs: string[] = [];
const scriptPids: number[] = [];

/** A new temp folder that afterEach removes. */
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'history-keeper-ci-integration-'));
  tempDirs.push(dir);
  return dir;
}

/** The fake npm every run of this file puts first on PATH. */
let fakeNpm: FakeNpm | undefined;

/** The fake npm of the current test, installed on first use. */
function npm(): FakeNpm {
  if (fakeNpm === undefined) {
    fakeNpm = installFakeNpm(makeTempDir());
  }
  return fakeNpm;
}

/** Runs `node scripts/ci-integration.mjs <args>` from the repo root, collecting both streams as they arrive. */
async function runScript(args: readonly string[], options: RunOptions = {}): Promise<ScriptRun> {
  assertCiScriptExists();
  const started = Date.now();
  const child = spawn(process.execPath, [CI_INTEGRATION_SCRIPT, ...args], { cwd: ROOT, env: envWithFakeNpm(npm()), stdio: ['ignore', 'pipe', 'pipe'] });
  if (child.pid !== undefined) {
    scriptPids.push(child.pid);
  }
  let stdout = '';
  let stderr = '';
  let output = '';
  const arrivals: Array<{ end: number; at: number }> = [];
  const take = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (stream === 'stdout') {
      stdout += text;
    } else {
      stderr += text;
    }
    output += text;
    arrivals.push({ end: output.length, at: Date.now() - started });
  };
  child.stdout.on('data', take('stdout'));
  child.stderr.on('data', take('stderr'));
  let stderrHold: NodeJS.Timeout | undefined;
  if (options.holdStderrMs !== undefined) {
    child.stderr.pause();
    stderrHold = setTimeout(() => child.stderr.resume(), options.holdStderrMs);
  }
  const ended = new Promise<ScriptExit>((resolve) => {
    let exit: ScriptExit | undefined;
    // A process the script left behind can hold its pipes open, so 'close' may never come: settle soon after 'exit'.
    child.on('exit', (status, signal) => {
      const exited = { status, signal, exitedAfter: Date.now() - started };
      exit = exited;
      setTimeout(() => resolve(exited), 1000);
    });
    child.on('close', (status, signal) => resolve(exit ?? { status, signal, exitedAfter: Date.now() - started }));
  });
  const killer = setTimeout(() => child.kill('SIGKILL'), options.killAfterMs ?? 8000);
  try {
    if (options.whileRunning) {
      await options.whileRunning(child);
    }
    const { status, signal, exitedAfter } = await ended;
    return {
      status,
      signal,
      stdout,
      stderr,
      output,
      exitedAfter,
      firstSeen: (text) => {
        const at = output.indexOf(text);
        if (at < 0) {
          return undefined;
        }
        return arrivals.find((a) => a.end >= at + text.length)?.at;
      },
    };
  } finally {
    clearTimeout(killer);
    if (stderrHold !== undefined) {
      // A run that ended before the hold did leaves the pipe paused; reading it lets the pipe close.
      clearTimeout(stderrHold);
      child.stderr.resume();
    }
  }
}

/** Runs the script against `fake` with `options` before the `--`. */
function runWithFake(fake: FakeIntegration, options: readonly string[] = [], runOptions: RunOptions = {}): Promise<ScriptRun> {
  return runScript([...options, '--', ...fake.command], runOptions);
}

/** A new fake test command in its own temp folder. */
function fakeWith(plan: readonly FakeAttempt[]): FakeIntegration {
  return installFakeIntegration(makeTempDir(), plan);
}

/** The options CI passes on the 1.81.0 leg. */
const RERUN = ['--code-version', '1.81.0', '--rerun-on-watcher-crash'];

// ---------------------------------------------------------------------------------------------
// Reading the output.

/** `text` split into lines. */
function linesOf(text: string): string[] {
  return text.split(/\r?\n/);
}

/** Every `::warning` workflow command the run printed, on either stream. */
function warnings(run: ScriptRun): string[] {
  return linesOf(run.output).filter((line) => line.startsWith('::warning'));
}

/** The attempt count line: `ci-integration: <n> attempt(s) on VS Code <v>: ...`. */
const SUMMARY = /^ci-integration: (\d+) attempt(?:s|\(s\))? on VS Code (\S+?):/;

/** The run's summary line with its count and version. Fails unless there is exactly one, last on its stream. */
function summaryOf(run: ScriptRun): { line: string; attempts: number; version: string } {
  const found = linesOf(run.output).filter((line) => SUMMARY.test(line));
  assert.equal(found.length, 1, `expected one summary line like "ci-integration: 1 attempt on VS Code stable: ...", got:\n${run.output}`);
  const line = found[0] ?? '';
  const stream = run.stdout.includes(line) ? run.stdout : run.stderr;
  const last = linesOf(stream)
    .filter((l) => l.trim() !== '')
    .pop();
  assert.equal(last, line, `the summary line must be the last line the script prints, got:\n${stream}`);
  const match = SUMMARY.exec(line);
  return { line, attempts: Number(match?.[1]), version: match?.[2] ?? '' };
}

/** Fails unless the script exited with `code`. */
function assertExit(run: ScriptRun, code: number): void {
  assert.equal(run.status, code, `exit ${run.status} (signal ${run.signal}), expected ${code}:\n${run.output}`);
}

/** Fails unless the script exited by itself with a non-zero code. */
function assertRefused(run: ScriptRun): void {
  assert.ok(run.status !== 0 && run.status !== null, `expected a non-zero exit, got ${run.status}:\n${run.output}`);
}

/** Fails when the run printed any `::warning`. */
function assertNoWarning(run: ScriptRun): void {
  assert.deepEqual(warnings(run), [], `no ::warning expected:\n${run.output}`);
}

/** The one warning a rerun prints. Fails unless there is exactly one, on stdout, in the documented form. */
function theWarning(run: ScriptRun): string {
  const found = warnings(run);
  assert.equal(found.length, 1, `expected exactly one ::warning line, got:\n${run.output}`);
  const warning = found[0] ?? '';
  assert.ok(linesOf(run.stdout).includes(warning), `GitHub reads workflow commands from stdout; the warning was on stderr:\n${warning}`);
  assert.match(warning, /^::warning title=VS Code file watcher crashed::\S/, warning);
  assert.ok(!warning.includes('\u001b'), `the warning must not carry terminal color codes: ${JSON.stringify(warning)}`);
  return warning;
}

const PASS: FakeAttempt = { stdout: '  355 passing (3m)\n', exitCode: 0 };
const FAIL: FakeAttempt = { stdout: '  354 passing (3m)\n  1 failing\n', exitCode: 1 };
const CRASH_AND_FAIL: FakeAttempt = { stdout: `${WATCHER_CRASH_LINE}${WATCHER_RESTART_LINE}  341 passing (4m)\n  14 failing\n`, exitCode: 1 };

// ---------------------------------------------------------------------------------------------

describe('scripts/ci-integration.mjs', function () {
  // Each test starts node a few times; groups that wait out a time limit or a leftover process raise this.
  this.timeout(10_000);

  afterEach(() => {
    for (const dir of tempDirs) {
      for (const { pid } of recordedPids(dir)) {
        killIfCommandHas(pid, dir);
      }
    }
    for (const pid of scriptPids) {
      killIfCommandHas(pid, CI_INTEGRATION_SCRIPT);
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
    scriptPids.length = 0;
    fakeNpm = undefined;
  });

  describe('HK-30: one attempt', () => {
    it('HK-30: a passing run takes one attempt, exits 0 and prints no warning', async () => {
      const fake = fakeWith([PASS, PASS]);
      const run = await runWithFake(fake);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
      assert.equal(summaryOf(run).attempts, 1);
    });

    it('HK-30: the last line names the attempt count and the VS Code version', async () => {
      const run = await runWithFake(fakeWith([PASS]), ['--code-version', '1.81.0']);
      assertExit(run, 0);
      const summary = summaryOf(run);
      assert.equal(summary.attempts, 1, summary.line);
      assert.equal(summary.version, '1.81.0', summary.line);
      assert.match(summary.line, /\battempt 1\b/, summary.line);
    });

    it('HK-30: the version in the last line is stable when no --code-version is given', async () => {
      const run = await runWithFake(fakeWith([PASS]));
      assert.equal(summaryOf(run).version, 'stable');
    });

    it("HK-30: a failure without the watcher crash fails at once with the test command's exit code, even with --rerun-on-watcher-crash", async () => {
      const fake = fakeWith([{ ...FAIL, exitCode: 7 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 7);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
      assert.equal(summaryOf(run).attempts, 1);
    });

    it("HK-30: 'readdir with filetypes failed' lines alone are not a watcher crash", async () => {
      const fake = fakeWith([{ stdout: `${READDIR_LINE}${READDIR_LINE}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 1);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
    });

    it("HK-30: 'Watcher shutdown because watched path got deleted' lines alone are not a watcher crash", async () => {
      const fake = fakeWith([{ stdout: `${WATCHER_SHUTDOWN_LINE}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 1);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
    });

    it('HK-30: a crash of another utility process is not a file watcher crash', async () => {
      const other = "\u001b[91m[main 2026-12-05T18:24:29.578Z]\u001b[0m [UtilityProcess id: 2, type: extensionHost, pid: 1930]: crashed with code 11 and reason 'crashed'\n";
      const fake = fakeWith([{ stdout: `${other}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 1);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
    });

    it("HK-30: stable VS Code's '[UtilityProcessWorker]: terminated unexpectedly' lines alone, which don't name the process, are not a watcher crash", async () => {
      const fake = fakeWith([{ stdout: `${STABLE_UTILITY_WORKER_LINES}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 1);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
    });

    it("HK-30: without --rerun-on-watcher-crash a watcher crash and a failure take one attempt with the test command's exit code", async () => {
      const fake = fakeWith([{ ...CRASH_AND_FAIL, exitCode: 5 }, PASS]);
      const run = await runWithFake(fake, ['--code-version', 'stable']);
      assertExit(run, 5);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
      assert.equal(summaryOf(run).attempts, 1);
    });

    it('HK-30: a watcher crash in an attempt that passed does not rerun', async () => {
      const fake = fakeWith([{ stdout: `${WATCHER_CRASH_LINE}${WATCHER_RESTART_LINE}  355 passing (4m)\n`, exitCode: 0 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 1);
      assertNoWarning(run);
    });

    it('HK-30: a test command killed by a signal the script did not send exits 1', async () => {
      const fake = fakeWith([{ stdout: 'about to die\n', signal: 'SIGTERM' }]);
      const run = await runWithFake(fake);
      assertExit(run, 1);
      assert.equal(fake.attempts(), 1);
    });
  });

  describe('HK-30: one rerun after a watcher crash', () => {
    it('HK-30: a watcher crash and failure, then a pass, exits 0 after two attempts', async () => {
      const fake = fakeWith([CRASH_AND_FAIL, PASS, { ...FAIL, exitCode: 9 }]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
      const summary = summaryOf(run);
      assert.equal(summary.attempts, 2, summary.line);
      assert.match(summary.line, /\battempt 1\b.*\battempt 2\b/, summary.line);
    });

    it('HK-30: a rerun prints exactly one ::warning naming the file watcher crash and the failed attempt', async () => {
      const run = await runWithFake(fakeWith([CRASH_AND_FAIL, PASS]), RERUN);
      const warning = theWarning(run);
      assert.match(warning, /\[UtilityProcess id: 1, type: fileWatcher, pid: 1926\]: crashed with code 11\b/, warning);
      assert.match(warning, /\bfail\w*/i, `the warning must say the attempt failed: ${warning}`);
    });

    it('HK-30: a rerun says why it runs again before the warning', async () => {
      const run = await runWithFake(fakeWith([CRASH_AND_FAIL, PASS]), RERUN);
      const lines = linesOf(run.output);
      const warningAt = lines.findIndex((line) => line.startsWith('::warning'));
      const whyAt = lines.findIndex(
        (line) => line.startsWith('ci-integration:') && !SUMMARY.test(line) && /\b(re-?run\w*|again|retry\w*)\b/i.test(line) && /\bwatcher\b/i.test(line),
      );
      assert.ok(whyAt >= 0, `no "ci-integration: ..." line says it runs again because of the file watcher:\n${run.output}`);
      assert.ok(warningAt < 0 || whyAt < warningAt, `the reason must come before the warning:\n${run.output}`);
    });

    it("HK-30: a watcher crash on both attempts exits with the second attempt's code and never runs a third", async () => {
      const fake = fakeWith([CRASH_AND_FAIL, { ...CRASH_AND_FAIL, exitCode: 3 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 3);
      assert.equal(fake.attempts(), 2);
      assert.equal(summaryOf(run).attempts, 2);
      theWarning(run);
    });

    it("HK-30: VS Code 1.81's 'restarting watcher after error: terminated by itself unexpectedly' line alone counts as a watcher crash", async () => {
      const fake = fakeWith([{ stdout: `${WATCHER_RESTART_LINE}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
      assert.match(theWarning(run), /restarting watcher after error: terminated by itself unexpectedly/);
    });

    it("HK-30: stable VS Code's 'restarting watcher after unexpected error: terminated by itself unexpectedly' line alone counts as a watcher crash", async () => {
      const fake = fakeWith([{ stdout: `${STABLE_WATCHER_RESTART_LINE}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
      assert.match(theWarning(run), /restarting watcher after unexpected error: terminated by itself unexpectedly/);
    });

    it('HK-30: the crash line counts with color codes inside it', async () => {
      const colored = "\u001b[91m[UtilityProcess id: 1, type: fileWatcher, pid: 1527]:\u001b[0m crashed with code 10 and reason 'crashed'\n";
      const fake = fakeWith([{ stdout: `${colored}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
    });

    it('HK-30: a crash line written in two pieces counts', async () => {
      const pieces = ['[main 2026-12-05T18:08:59.157Z] [UtilityProcess id: 1, type: fileWatcher, pid: 1842]: cra', "shed with code 10 and reason 'crashed'\n", '  1 failing\n'];
      const fake = fakeWith([{ stdout: pieces, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
    });

    it('HK-30: a crash line on stderr counts', async () => {
      const fake = fakeWith([{ stderr: WATCHER_CRASH_LINE, stdout: '  1 failing\n', exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
    });

    it('HK-30: a crash with a negative code counts', async () => {
      const negative = "[UtilityProcess id: 1, type: fileWatcher, pid: 1768]: crashed with code -1 and reason 'crashed'\n";
      const fake = fakeWith([{ stdout: `${negative}  1 failing\n`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
    });
  });

  describe('HK-30: time limit per attempt', function () {
    // Tests that count the fake's helpers give them 4 s to start, so a busy machine still starts all three.
    this.timeout(15_000);

    it('HK-30: a frozen attempt is stopped at the time limit, says it froze and exits 124', async () => {
      const fake = fakeWith([{ stdout: '  12 passing\n', hang: true }, PASS]);
      const run = await runWithFake(fake, [...RERUN, '--time-limit-seconds', '4']);
      assertExit(run, 124);
      assert.equal(fake.attempts(), 1, 'a freeze without the watcher crash must not rerun');
      assertNoWarning(run);
      const froze = linesOf(run.output).find((line) => /^ci-integration: attempt 1 froze: no result after .+; killed \d+ process/.test(line));
      assert.ok(froze, `no "ci-integration: attempt 1 froze: no result after <limit>; killed <k> processes" line:\n${run.output}`);
      const killed = Number(/killed (\d+)/.exec(froze)?.[1]);
      assert.ok(killed >= 3, `the fake, its child and its grandchild make 3 processes, the line says ${killed}: ${froze}`);
      assert.match(summaryOf(run).line, /\bfroze\b/);
    });

    it('HK-30: a frozen attempt leaves none of its processes behind, the grandchild in its own process group included', async () => {
      const fake = fakeWith([{ hang: true }]);
      const run = await runWithFake(fake, ['--time-limit-seconds', '4']);
      assertExit(run, 124);
      const recorded = fake.pids().filter((p) => p.attempt === 1);
      assert.deepEqual(
        recorded.map((p) => p.role).sort(),
        ['child', 'fake', 'grandchild'],
        `the fake did not start its helpers in time: ${JSON.stringify(recorded)}`,
      );
      const alive = await waitUntilGone(recorded.map((p) => p.pid));
      assert.deepEqual(alive, [], `still running after the script exited: ${JSON.stringify(recorded.filter((p) => alive.includes(p.pid)))}`);
    });

    it('HK-30: a watcher crash then a freeze reruns, and a passing rerun exits 0 with a warning that says it froze', async () => {
      const fake = fakeWith([{ stdout: WATCHER_CRASH_LINE, hang: true }, PASS, { ...FAIL, exitCode: 9 }]);
      const run = await runWithFake(fake, [...RERUN, '--time-limit-seconds', '2']);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
      assert.equal(summaryOf(run).attempts, 2);
      assert.match(theWarning(run), /\b(froze|frozen|time limit)\b/i);
    });

    it("HK-30: the frozen first attempt's processes are gone after a rerun", async () => {
      const fake = fakeWith([{ stdout: WATCHER_CRASH_LINE, hang: true }, PASS]);
      const run = await runWithFake(fake, [...RERUN, '--time-limit-seconds', '4']);
      assertExit(run, 0);
      const first = fake.pids().filter((p) => p.attempt === 1);
      assert.equal(first.length, 3, `the fake did not start its helpers in time: ${JSON.stringify(first)}`);
      const alive = await waitUntilGone(first.map((p) => p.pid));
      assert.deepEqual(alive, [], `attempt 1 left these running: ${JSON.stringify(first.filter((p) => alive.includes(p.pid)))}`);
    });

    it('HK-30: the time limit applies to each attempt, not to the whole run', async () => {
      const slowCrash: FakeAttempt = { stdout: `${WATCHER_CRASH_LINE}  1 failing\n`, delayMs: 1500, exitCode: 1 };
      const slowPass: FakeAttempt = { ...PASS, delayMs: 1500 };
      const fake = fakeWith([slowCrash, slowPass]);
      const run = await runWithFake(fake, [...RERUN, '--time-limit-seconds', '3']);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
    });

    it('HK-30: the time limit does not fire after the command exited, while a process it left behind still holds the output', async () => {
      // In its own process group the leftover survives the kill at the command's exit and holds the pipes past
      // the 3 s limit, so only a script that ignores the limit after the exit passes.
      const fake = fakeWith([{ ...PASS, delayMs: 1800, leftover: 'own-group' }]);
      const run = await runWithFake(fake, ['--time-limit-seconds', '3'], { killAfterMs: 9000 });
      assertExit(run, 0);
      assert.deepEqual(
        linesOf(run.output).filter((line) => /\bfroze\b/.test(line)),
        [],
        `the command exited 0 before the 3 s limit, so the attempt passed:\n${run.output}`,
      );
      assert.equal(summaryOf(run).attempts, 1);
    });

    it('HK-30: each of 12 freezes at once exits 124 with the froze line and the summary and no error, even when its process group is all dead by the final kill', async function () {
      // The fake dies first and its 24 helpers in their own groups after it, so by the last kill of the fake's
      // process group that group often holds only zombies; about 4 runs in 10 hit that on an idle Mac. A script
      // that catches the resulting error still exits 124, so each run must also print no "could not stop" line.
      this.timeout(30_000);
      const runs = await Promise.all(
        Array.from({ length: 12 }, () => runWithFake(fakeWith([{ hang: true, helpers: 24 }]), ['--time-limit-seconds', '1'], { killAfterMs: 20_000 })),
      );
      const problems: string[] = [];
      runs.forEach((run, index) => {
        const lines = linesOf(run.output);
        const found: string[] = [];
        if (run.status !== 124) {
          found.push(`exit ${run.status} (signal ${run.signal}), expected 124`);
        }
        if (!lines.some((line) => /^ci-integration: attempt 1 froze: no result after .+; killed \d+ process/.test(line))) {
          found.push('no "ci-integration: attempt 1 froze: ..." line');
        }
        if (run.stderr.includes('could not stop')) {
          found.push('a "could not stop" line on stderr');
        }
        if (!lines.some((line) => SUMMARY.test(line) && /\bfroze\b/.test(line))) {
          found.push('no summary line that says it froze');
        }
        if (/\bError:|^\s+at\s/m.test(run.stderr)) {
          found.push('an error or stack trace on stderr');
        }
        if (found.length > 0) {
          problems.push(`run ${index + 1}: ${found.join('; ')}\n${run.output}`);
        }
      });
      assert.ok(problems.length === 0, `${problems.length} of ${runs.length} freezes went wrong:\n${problems.join('\n')}`);
    });
  });

  describe('HK-30: a process left behind holding the output', function () {
    // The leftover lives 60 s; a script that waits for it is killed by the runner after 6 to 9 s.
    this.timeout(15_000);

    /** The PID of the leftover the fake started on `attempt`. */
    function leftoverPid(fake: FakeIntegration, attempt: number): number {
      const found = fake.pids().find((p) => p.attempt === attempt && p.role === 'leftover');
      assert.ok(found, `attempt ${attempt} recorded no leftover: ${JSON.stringify(fake.pids())}`);
      return found.pid;
    }

    /** Fails unless the script exited within 4 s, so it did not wait for the 60 s leftover. */
    function assertDidNotWait(run: ScriptRun): void {
      assert.ok(run.exitedAfter < 4000, `the script exited after ${run.exitedAfter} ms; it must not wait for the leftover`);
    }

    it('HK-30: a command that exits 0 but leaves a process holding its output ends the script within 4 s with exit 0 and the summary', async () => {
      const fake = fakeWith([{ ...PASS, leftover: 'same-group' }]);
      const run = await runWithFake(fake, [], { killAfterMs: 6000 });
      assertExit(run, 0);
      assertDidNotWait(run);
      assert.equal(summaryOf(run).attempts, 1);
    });

    it('HK-30: a leftover in its own process group does not keep the script running either', async () => {
      const fake = fakeWith([{ ...PASS, leftover: 'own-group' }]);
      const run = await runWithFake(fake, [], { killAfterMs: 6000 });
      assertExit(run, 0);
      assertDidNotWait(run);
      assert.equal(summaryOf(run).attempts, 1);
    });

    it("HK-30: a failing command that leaves a process holding its output exits with the command's code", async () => {
      const fake = fakeWith([{ ...FAIL, exitCode: 7, leftover: 'same-group' }]);
      const run = await runWithFake(fake, [], { killAfterMs: 6000 });
      assertExit(run, 7);
      assertDidNotWait(run);
    });

    it('HK-30: the process left holding the output is gone once the script exits', async () => {
      const fake = fakeWith([{ ...PASS, leftover: 'same-group' }]);
      const run = await runWithFake(fake, [], { killAfterMs: 6000 });
      const pid = leftoverPid(fake, 1);
      const alive = await waitUntilGone([pid], 1000);
      assert.deepEqual(alive, [], `the leftover ${pid} still runs after the script ended (exit ${run.status}, signal ${run.signal})`);
      assertExit(run, 0);
    });

    it("HK-30: before a rerun, the first attempt's leftover holding the output is gone", async () => {
      const fake = fakeWith([{ ...CRASH_AND_FAIL, leftover: 'same-group' }, PASS]);
      const run = await runWithFake(fake, RERUN, { killAfterMs: 9000 });
      const pid = leftoverPid(fake, 1);
      const seen = fake.sightings().find((s) => s.seenBy === 2 && s.pid === pid);
      assert.ok(seen, `attempt 2 never started, or did not look at attempt 1's leftover:\n${run.output}`);
      assert.equal(seen.alive, false, `attempt 1's leftover ${pid} still ran when attempt 2 started`);
      assertExit(run, 0);
      assert.equal(fake.attempts(), 2);
    });
  });

  describe("HK-30: the script's own lines after output without a final newline", function () {
    this.timeout(15_000);

    it('HK-30: the summary starts a line of its own when the output ends without a newline', async () => {
      const run = await runWithFake(fakeWith([{ stdout: 'partial', exitCode: 0 }]));
      assertExit(run, 0);
      assert.ok(linesOf(run.stdout).includes('partial'), `"partial" must stay on a line of its own:\n${JSON.stringify(run.stdout)}`);
      assert.equal(summaryOf(run).attempts, 1);
    });

    it('HK-30: the froze line starts a line of its own when the frozen output ends without a newline', async () => {
      const run = await runWithFake(fakeWith([{ stdout: 'partial', hang: true }]), ['--time-limit-seconds', '2']);
      assertExit(run, 124);
      const lines = linesOf(run.stdout);
      assert.ok(lines.includes('partial'), `"partial" must stay on a line of its own:\n${JSON.stringify(run.stdout)}`);
      assert.ok(
        lines.some((line) => line.startsWith('ci-integration: attempt 1 froze')),
        `no line starts with "ci-integration: attempt 1 froze":\n${JSON.stringify(run.stdout)}`,
      );
      summaryOf(run);
    });

    it("HK-30: the rerun's reason and ::warning start lines of their own when the first attempt's output ends without a newline", async () => {
      const fake = fakeWith([{ stdout: `${WATCHER_CRASH_LINE}  1 failing`, exitCode: 1 }, PASS]);
      const run = await runWithFake(fake, RERUN);
      assertExit(run, 0);
      const lines = linesOf(run.stdout);
      assert.ok(lines.includes('  1 failing'), `"  1 failing" must stay on a line of its own:\n${JSON.stringify(run.stdout)}`);
      assert.ok(
        lines.some((line) => line.startsWith('ci-integration: attempt 1') && /\bwatcher\b/i.test(line)),
        `no line starts with "ci-integration: attempt 1 ..." and gives the watcher as the reason:\n${JSON.stringify(run.stdout)}`,
      );
      theWarning(run);
    });
  });

  describe('HK-30: output', () => {
    it("HK-30: the test command's stdout and stderr both reach the script's output", async () => {
      const run = await runWithFake(fakeWith([{ stdout: 'out-marker ünïcødé ✓\n', stderr: 'err-marker ✗ ошибка\n', exitCode: 0 }]));
      assertExit(run, 0);
      assert.ok(run.output.includes('out-marker ünïcødé ✓'), `stdout text missing:\n${run.output}`);
      assert.ok(run.output.includes('err-marker ✗ ошибка'), `stderr text missing:\n${run.output}`);
    });

    it('HK-30: output is passed on while the attempt runs, not only when it ends', async () => {
      const run = await runWithFake(fakeWith([{ stdout: 'early-marker\n', delayMs: 1500, exitCode: 0 }]));
      assertExit(run, 0);
      const seen = run.firstSeen('early-marker');
      assert.ok(seen !== undefined, `the marker never arrived:\n${run.output}`);
      assert.ok(seen < run.exitedAfter - 1000, `the marker arrived at ${seen} ms, the script exited at ${run.exitedAfter} ms`);
    });

    it("HK-30: all of the test command's stderr reaches the script's stderr when the reader is slow, not only what fit before the script exited", async () => {
      // 1 MiB in numbered lines, far more than a pipe holds, so most of it waits in the script while stderr is held.
      const expected = Array.from({ length: 1024 }, (_, i) => `${String(i).padStart(6, '0')} ${'x'.repeat(1016)}\n`).join('');
      const run = await runWithFake(fakeWith([{ stderr: expected, stdout: 'small-stdout-marker\n', exitCode: 0 }]), [], { holdStderrMs: 1000 });
      assertExit(run, 0);
      assert.ok(run.stdout.includes('small-stdout-marker'), `stdout text missing:\n${run.stdout}`);
      const lastLine = run.stderr.trimEnd().split('\n').pop() ?? '';
      assert.ok(
        run.stderr === expected,
        `the script's stderr has ${run.stderr.length} of ${expected.length} characters; the last line that arrived starts ${JSON.stringify(lastLine.slice(0, 12))}`,
      );
    });
  });

  describe('HK-30: the default command', () => {
    it('HK-30: without a command after --, it runs npm run test:integration -- --code-version with the given version', async () => {
      const run = await runScript(RERUN);
      assertExit(run, 0);
      assert.deepEqual(npm().calls(), [['run', 'test:integration', '--', '--code-version', '1.81.0']]);
    });

    it('HK-30: without --code-version, the default command gets --code-version stable', async () => {
      const run = await runScript([]);
      assertExit(run, 0);
      assert.deepEqual(npm().calls(), [['run', 'test:integration', '--', '--code-version', 'stable']]);
    });
  });

  describe('HK-30: a cancelled run', () => {
    it("HK-30: SIGTERM to the script kills the test command's processes and exits 143", async () => {
      const fake = fakeWith([{ hang: true }]);
      const run = await runWithFake(fake, ['--time-limit-seconds', '60'], {
        whileRunning: async (child) => {
          const deadline = Date.now() + 5000;
          while (fake.pids().length < 3 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          child.kill('SIGTERM');
        },
      });
      assertExit(run, 143);
      const recorded = fake.pids();
      assert.equal(recorded.length, 3, `the fake did not start its helpers in time: ${JSON.stringify(recorded)}`);
      const alive = await waitUntilGone(recorded.map((p) => p.pid));
      assert.deepEqual(alive, [], `still running after the script exited: ${JSON.stringify(recorded.filter((p) => alive.includes(p.pid)))}`);
    });
  });

  // Where `ps` is denied, the cleanup above can't check a command line and kills nothing. Every process the fake
  // starts must then end on its own once the process that guards it is gone, checked with kill(pid, 0) only.
  describe('test hygiene: fake processes end on their own once their guard process is gone', function () {
    this.timeout(20_000);

    /** A stand-in parent: reads one JSON command line on stdin, starts it with no stdio, then stays alive. */
    const PARENT_SOURCE = [
      "'use strict';",
      "const { spawn } = require('child_process');",
      "let input = '';",
      "process.stdin.on('data', (chunk) => {",
      '  input += chunk;',
      "  const end = input.indexOf('\\n');",
      '  if (end < 0) return;',
      '  const [command, ...args] = JSON.parse(input.slice(0, end));',
      "  spawn(command, args, { stdio: 'ignore' });",
      '  process.stdin.pause();',
      '});',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n');

    it('test hygiene: once the guard process is SIGKILLed, the fake, its child, grandchild, helpers and leftover are all gone within 5 s', async () => {
      const dir = makeTempDir();
      const parentScript = path.join(dir, 'stand-in-parent.cjs');
      writeFileSync(parentScript, PARENT_SOURCE);
      const parent = spawn(process.execPath, [parentScript], { stdio: ['pipe', 'ignore', 'ignore'] });
      const parentExit = new Promise<void>((resolve) => parent.on('exit', () => resolve()));
      try {
        assert.ok(parent.pid !== undefined, 'the stand-in parent did not start');
        const fake = installFakeIntegration(dir, [{ hang: true, helpers: 2, leftover: 'own-group' }], { guardPid: parent.pid });
        parent.stdin.write(`${JSON.stringify(fake.command)}\n`);
        const deadline = Date.now() + 5000;
        while (fake.pids().length < 6 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const recorded = fake.pids();
        assert.deepEqual(
          recorded.map((p) => p.role).sort(),
          ['child', 'fake', 'grandchild', 'helper', 'helper', 'leftover'],
          `the fake did not start all its processes in time: ${JSON.stringify(recorded)}`,
        );
        parent.kill('SIGKILL');
        // Reaped, so kill(pid, 0) on the guard fails: a zombie still counts as alive.
        await parentExit;
        const alive = await waitUntilGone(recorded.map((p) => p.pid), 5000);
        assert.deepEqual(alive, [], `still running 5 s after the guard was gone: ${JSON.stringify(recorded.filter((p) => alive.includes(p.pid)))}`);
      } finally {
        if (parent.exitCode === null && parent.signalCode === null) {
          parent.kill('SIGKILL');
        }
      }
    });
  });

  describe('HK-30: usage', () => {
    it('HK-30: an unknown option exits non-zero without running the test command', async () => {
      const fake = fakeWith([PASS]);
      const run = await runWithFake(fake, ['--rerun-on-watcher-crsh']);
      assertRefused(run);
      assert.equal(fake.attempts(), 0);
    });

    for (const [label, value] of [
      ['zero', '0'],
      ['not a number', 'abc'],
      ['negative', '-5'],
    ] as const) {
      it(`HK-30: a time limit that is ${label} (${value}) is refused without running the test command`, async () => {
        const fake = fakeWith([PASS]);
        const run = await runWithFake(fake, ['--time-limit-seconds', value]);
        assertRefused(run);
        assert.equal(fake.attempts(), 0);
      });
    }

    it('HK-30: --time-limit-seconds without a value is refused without running npm', async () => {
      const run = await runScript(['--time-limit-seconds']);
      assertRefused(run);
      assert.deepEqual(npm().calls(), []);
    });
  });
});
