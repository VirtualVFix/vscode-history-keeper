// A fake integration test command and a fake `npm` for driving scripts/ci-integration.mjs in the unit tests.
// The fake test command reads what to do on each attempt from a plan file and counts its attempts in a file
// next to it, so one fake can crash on attempt 1 and pass on attempt 2. A hanging attempt starts a child and a
// grandchild in its own process group, the way VS Code starts its helpers, and records every PID so a test can
// check the script killed them all. An attempt can also leave a process behind that holds the script's pipes
// after the fake exits, and each later attempt notes which earlier PIDs still ran when it started. Every process the
// fake starts, the leftover and the `sh` helpers included, watches a guard PID (by default the process that installed
// the fake, the mocha run) and exits on its own once the guard is gone, with a 10 minute limit in case the PID is
// reused. So a run that is killed leaves nothing behind, and the script under test still has to kill the trees itself
// while the guard is alive. Shared by ciIntegration.test.ts and workflows.test.ts; not a test file.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../..');

/** The script under test. */
export const CI_INTEGRATION_SCRIPT = path.join(ROOT, 'scripts', 'ci-integration.mjs');

/** Fails the test with a readable message when the script is missing. */
export function assertCiScriptExists(): void {
  assert.ok(existsSync(CI_INTEGRATION_SCRIPT), `${path.relative(ROOT, CI_INTEGRATION_SCRIPT)} does not exist`);
}

const ESC = '\u001b';

/** The file watcher crash line as VS Code 1.81's main process prints it, color codes included. */
export const WATCHER_CRASH_LINE = `${ESC}[91m[main 2026-12-05T18:24:29.578Z]${ESC}[0m [UtilityProcess id: 1, type: fileWatcher, pid: 1926]: crashed with code 11 and reason 'crashed'\n`;

/** The line VS Code 1.81's file watcher client prints when it restarts after the crash. */
export const WATCHER_RESTART_LINE = '[File Watcher (universal)] restarting watcher after error: terminated by itself unexpectedly with code 11, signal: unknown\n';

/** The line stable VS Code (1.149) prints when its file watcher process died and the client restarts it. */
export const STABLE_WATCHER_RESTART_LINE =
  '[File Watcher (universal)] restarting watcher after unexpected error: terminated by itself unexpectedly with code 5, signal: unknown (ETERM)\n';

/**
 * The lines stable VS Code prints just before STABLE_WATCHER_RESTART_LINE: the main process's, color codes included,
 * then the same text again. They don't say which utility process ended, so alone they are no file watcher crash.
 */
export const STABLE_UTILITY_WORKER_LINES = `${ESC}[91m[main 2026-12-06T06:57:58.501Z]${ESC}[0m [UtilityProcessWorker]: terminated unexpectedly with code 5, signal: unknown\n[UtilityProcessWorker]: terminated unexpectedly with code 5, signal: unknown\n`;

/** A line that green runs print too. */
export const READDIR_LINE =
  "[node.js fs] readdir with filetypes failed with error:  Error: ENOENT: no such file or directory, scandir '/Users/runner/work/vscode-history-keeper/vscode-history-keeper/.vscode-test/fixtures/multi/beta/.history/hk-dir-afd23558'\n";

/** Another line that green runs print too. */
export const WATCHER_SHUTDOWN_LINE =
  '[File Watcher (parcel)] Watcher shutdown because watched path got deleted (path: /private/var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T/hk-outside-write-external-Eyxmha)\n';

/** What the fake test command does on one attempt. */
export interface FakeAttempt {
  /** Written to stdout. A list is written piece by piece, 100 ms apart. */
  stdout?: string | string[];
  /** Written to stderr before stdout. */
  stderr?: string;
  /** Waits this long after the output before it ends. */
  delayMs?: number;
  /** The exit code once the output is written. Defaults to 0. */
  exitCode?: number;
  /** Ends by sending itself this signal instead of exiting. */
  signal?: 'SIGTERM' | 'SIGKILL';
  /**
   * Starts a child, which starts a grandchild in its own process group, then hangs. All three ignore SIGTERM and
   * SIGINT, so only SIGKILL ends them, or the end of the guard process.
   */
  hang?: boolean;
  /**
   * With `hang`, also starts this many `sh` processes, each in its own process group, that ignore SIGTERM and
   * SIGINT and run until killed or until the guard process is gone. A kill of the whole tree then has more
   * processes to signal after the fake itself.
   */
  helpers?: number;
  /**
   * Starts a process that inherits the fake's stdout and stderr, ignores SIGTERM and SIGINT and lives 60 s, or until
   * the guard process is gone, then goes on as planned and exits without waiting for it: a helper that outlives the
   * test command and holds the script's pipes. `same-group` keeps it in the fake's process group, `own-group` gives
   * it its own.
   */
  leftover?: 'same-group' | 'own-group';
}

/** Which process of an attempt a recorded PID belongs to. */
export type FakeRole = 'fake' | 'child' | 'grandchild' | 'leftover' | 'helper';

/** What a later attempt found when it started: whether a PID an earlier attempt recorded was still running. */
export interface FakeSighting {
  /** The attempt that looked. */
  seenBy: number;
  /** The earlier attempt the PID belongs to. */
  attempt: number;
  role: FakeRole;
  pid: number;
  /** False for a zombie or a PID that no longer exists. */
  alive: boolean;
}

/** One PID the fake recorded. */
export interface FakePid {
  /** 1-based attempt number. */
  attempt: number;
  role: FakeRole;
  pid: number;
}

/** A fake test command installed in a folder. */
export interface FakeIntegration {
  /** The folder it lives in; every process it starts has this path on its command line. */
  dir: string;
  /** The command to pass to the script after `--`. */
  command: string[];
  /** How many times the fake started. */
  attempts(): number;
  /** Every PID the fake and its helpers recorded, in the order they started. */
  pids(): FakePid[];
  /** What each attempt after the first found, as it started, about the PIDs of the attempts before it. */
  sightings(): FakeSighting[];
}

/** Where a Node source gets the guard watcher. */
const GUARD_MARKER = '// GUARD_WATCH';

/** The placeholder for the guard PID in every source and in the helpers' shell command. */
const GUARD_PID_MARKER = '__GUARD_PID__';

/** How many seconds a process lives at most, in case the guard's PID is reused by another process. */
const HARD_LIMIT_SECONDS = 600;

// The timers are unref'd so they never keep a process alive that would end anyway. ESRCH means the guard is gone;
// EPERM means it exists but isn't ours, which still counts as alive.
const GUARD_WATCH = String.raw`const GUARD_PID = ${GUARD_PID_MARKER};
function guardAlive() {
  try {
    process.kill(GUARD_PID, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}
setInterval(() => {
  if (!guardAlive()) process.exit(0);
}, 250).unref();
setTimeout(() => process.exit(0), ${HARD_LIMIT_SECONDS * 1000}).unref();`;

/** Puts the guard watcher and the guard PID into a Node source. */
function withGuard(source: string, guardPid: number): string {
  return source.replace(GUARD_MARKER, () => GUARD_WATCH).split(GUARD_PID_MARKER).join(String(guardPid));
}

// Plain CommonJS, run by the node that runs the tests.
const FAKE_SOURCE = String.raw`'use strict';
${GUARD_MARKER}
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const dir = __dirname;
const countFile = path.join(dir, 'attempts');
const pidsFile = path.join(dir, 'pids');
const attempt = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
fs.writeFileSync(countFile, String(attempt));
lookAtEarlierAttempts();
fs.appendFileSync(pidsFile, attempt + ' fake ' + process.pid + '\n');
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
const spec = plan[attempt - 1];
if (spec === undefined || spec === null) {
  process.stderr.write('fake integration: unexpected attempt ' + attempt + '\n');
  process.exitCode = 99;
} else {
  run(spec);
}
// A zombie counts as gone: it holds no pipe and its parent just hasn't reaped it yet.
function running(pid) {
  try {
    const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return stat !== '' && !stat.startsWith('Z');
  } catch {
    return false;
  }
}
function lookAtEarlierAttempts() {
  if (!fs.existsSync(pidsFile)) return;
  let seen = '';
  for (const line of fs.readFileSync(pidsFile, 'utf8').split('\n')) {
    const match = /^(\d+) (\w+) (\d+)$/.exec(line.trim());
    if (match && Number(match[1]) < attempt) {
      seen += attempt + ' ' + match[1] + ' ' + match[2] + ' ' + match[3] + ' ' + (running(Number(match[3])) ? 'alive' : 'gone') + '\n';
    }
  }
  fs.appendFileSync(path.join(dir, 'seen'), seen);
}
function run(spec) {
  if (spec.leftover) {
    const leftover = spawn(process.execPath, [path.join(dir, 'fake-leftover.cjs')], { stdio: 'inherit', detached: spec.leftover === 'own-group' });
    fs.appendFileSync(pidsFile, attempt + ' leftover ' + leftover.pid + '\n');
    leftover.unref();
  }
  if (spec.hang) {
    process.on('SIGTERM', () => {});
    process.on('SIGINT', () => {});
    spawn(process.execPath, [path.join(dir, 'fake-child.cjs'), String(attempt)], { stdio: 'inherit' });
    // The folder is the shell's $0, so it is on the command line a cleanup checks before a kill.
    for (let i = 0; i < (spec.helpers || 0); i++) {
      // It leaves once the guard is gone or after the hard limit, like the Node processes.
      const loop = 'trap "" TERM INT; n=0; while kill -0 ' + GUARD_PID + ' 2>/dev/null && [ $n -lt ${HARD_LIMIT_SECONDS} ]; do sleep 1; n=$((n+1)); done';
      const helper = spawn('/bin/sh', ['-c', loop, dir], { stdio: 'inherit', detached: true });
      fs.appendFileSync(pidsFile, attempt + ' helper ' + helper.pid + '\n');
    }
    setInterval(() => {}, 1000);
  }
  if (spec.stderr) process.stderr.write(spec.stderr);
  const pieces = spec.stdout === undefined ? [] : Array.isArray(spec.stdout) ? spec.stdout : [spec.stdout];
  let next = 0;
  const step = () => {
    if (next < pieces.length) {
      process.stdout.write(pieces[next]);
      next++;
      setTimeout(step, next < pieces.length ? 100 : 0);
      return;
    }
    if (spec.hang) return;
    setTimeout(() => {
      if (spec.signal) {
        process.kill(process.pid, spec.signal);
        return;
      }
      process.exitCode = typeof spec.exitCode === 'number' ? spec.exitCode : 0;
    }, spec.delayMs || 0);
  };
  step();
}
`;

const CHILD_SOURCE = String.raw`'use strict';
${GUARD_MARKER}
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const dir = __dirname;
const attempt = process.argv[2];
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
fs.appendFileSync(path.join(dir, 'pids'), attempt + ' child ' + process.pid + '\n');
spawn(process.execPath, [path.join(dir, 'fake-grandchild.cjs'), attempt], { stdio: 'inherit', detached: true });
setInterval(() => {}, 1000);
`;

const GRANDCHILD_SOURCE = String.raw`'use strict';
${GUARD_MARKER}
const fs = require('fs');
const path = require('path');
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
fs.appendFileSync(path.join(__dirname, 'pids'), process.argv[2] + ' grandchild ' + process.pid + '\n');
setInterval(() => {}, 1000);
`;

// The fake records this one's PID itself, so the PID is on file before the fake exits.
const LEFTOVER_SOURCE = String.raw`'use strict';
${GUARD_MARKER}
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
setTimeout(() => process.exit(0), 60000);
`;

/** How a fake test command is installed. */
export interface FakeInstallOptions {
  /**
   * The PID every process of the fake watches: they all exit on their own once it is gone. Defaults to the process
   * that installs the fake.
   */
  guardPid?: number;
}

/**
 * Writes a fake test command into `dir` that follows `plan`, one entry per attempt. A further attempt exits 99.
 * Every process it starts ends by itself once the guard process is gone.
 */
export function installFakeIntegration(dir: string, plan: readonly FakeAttempt[], options: FakeInstallOptions = {}): FakeIntegration {
  const guardPid = options.guardPid ?? process.pid;
  writeFileSync(path.join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  writeFileSync(path.join(dir, 'fake-integration.cjs'), withGuard(FAKE_SOURCE, guardPid));
  writeFileSync(path.join(dir, 'fake-child.cjs'), withGuard(CHILD_SOURCE, guardPid));
  writeFileSync(path.join(dir, 'fake-grandchild.cjs'), withGuard(GRANDCHILD_SOURCE, guardPid));
  writeFileSync(path.join(dir, 'fake-leftover.cjs'), withGuard(LEFTOVER_SOURCE, guardPid));
  return {
    dir,
    command: [process.execPath, path.join(dir, 'fake-integration.cjs')],
    attempts: () => {
      const file = path.join(dir, 'attempts');
      return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
    },
    pids: () => recordedPids(dir),
    sightings: () => recordedSightings(dir),
  };
}

/** What the attempts of a fake in `dir` found about earlier attempts' PIDs; empty before a second attempt. */
function recordedSightings(dir: string): FakeSighting[] {
  const file = path.join(dir, 'seen');
  if (!existsSync(file)) {
    return [];
  }
  const found: FakeSighting[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^(\d+) (\d+) (fake|child|grandchild|leftover|helper) (\d+) (alive|gone)$/.exec(line.trim());
    if (match?.[1] && match[2] && match[3] && match[4] && match[5]) {
      found.push({ seenBy: Number(match[1]), attempt: Number(match[2]), role: match[3] as FakeRole, pid: Number(match[4]), alive: match[5] === 'alive' });
    }
  }
  return found;
}

/** Every PID a fake in `dir` recorded; empty when none ran there. */
export function recordedPids(dir: string): FakePid[] {
  const file = path.join(dir, 'pids');
  if (!existsSync(file)) {
    return [];
  }
  const found: FakePid[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^(\d+) (fake|child|grandchild|leftover|helper) (\d+)$/.exec(line.trim());
    if (match?.[1] && match[2] && match[3]) {
      found.push({ attempt: Number(match[1]), role: match[2] as FakeRole, pid: Number(match[3]) });
    }
  }
  return found;
}

/** A fake `npm` installed in a folder. */
export interface FakeNpm {
  /** The folder to put first on PATH. */
  bin: string;
  /** The arguments of every call, in order. */
  calls(): string[][];
}

const FAKE_NPM_SOURCE = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
fs.appendFileSync(path.join(__dirname, 'npm-calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\n');
process.stdout.write('fake npm: ' + process.argv.slice(2).join(' ') + '\n');
`;

/** Single-quotes a word for sh. */
function shQuote(word: string): string {
  return `'${word.replace(/'/g, "'\\''")}'`;
}

/** Writes an `npm` into `dir`/bin that records its arguments and exits 0. */
export function installFakeNpm(dir: string): FakeNpm {
  const bin = path.join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const source = path.join(dir, 'fake-npm.cjs');
  writeFileSync(source, FAKE_NPM_SOURCE);
  const npm = path.join(bin, 'npm');
  writeFileSync(npm, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(source)} "$@"\n`);
  chmodSync(npm, 0o755);
  return {
    bin,
    calls: () => {
      const file = path.join(dir, 'npm-calls.jsonl');
      if (!existsSync(file)) {
        return [];
      }
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as string[]);
    },
  };
}

/** This process's environment with the fake `npm` first on PATH. */
export function envWithFakeNpm(npm: FakeNpm): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${npm.bin}${path.delimiter}${process.env.PATH ?? ''}` };
}

/** True while `pid` exists. A process that exists but isn't ours (EPERM) still counts as alive. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Waits up to `timeoutMs` for every PID to be gone and returns the ones still alive. */
export async function waitUntilGone(pids: readonly number[], timeoutMs = 2000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    alive = alive.filter(isAlive);
  }
  return alive;
}

/**
 * SIGKILLs `pid` when it is alive and its command line holds `marker`, so a cleanup never touches a process
 * that only reused a recorded PID.
 */
export function killIfCommandHas(pid: number, marker: string): void {
  let command: string;
  try {
    command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  } catch {
    return;
  }
  if (command.includes(marker)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone between the check and the kill.
    }
  }
}
