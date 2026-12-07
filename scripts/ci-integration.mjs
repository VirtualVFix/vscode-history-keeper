// Used by the CI workflow: runs the integration tests with a time limit per attempt, and on the oldest
// supported VS Code runs them once more when VS Code's file watcher process crashed. On GitHub's macOS
// runners that old build's watcher sometimes crashes; the watcher tests then wait in vain, and either fail
// or leave the run hanging until the job's own timeout. Plain node with no dependencies, POSIX only (CI is
// macOS). The test command runs without a shell.
//
// Usage:
//   node scripts/ci-integration.mjs [--code-version <v>] [--rerun-on-watcher-crash]
//                                   [--time-limit-seconds <n>] [-- <command> [args...]]
//     --code-version <v>          VS Code to test: stable, or a version like 1.81.0. Default stable.
//     --rerun-on-watcher-crash    Run a second time when the first attempt failed or froze and its output shows
//                                 a file watcher crash. At most two attempts. Without it there is one attempt.
//     --time-limit-seconds <n>    Longest one attempt may run before it is killed with all its processes, default 1500.
//     -- <command> [args...]      The test command. Default: npm run test:integration -- --code-version <v>
//                                 (so out/ is cleared and every test config runs). The unit tests pass a fake.
//
// Exit code: the last attempt's. An attempt exits with its command's code, 1 when a signal we didn't send ended
// it, and 124 when it hit the time limit. A usage error exits 2, SIGINT 130, SIGTERM 143. The last line printed
// says how many attempts ran and how each ended.
import { execFileSync, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

// A whole stable run on a GitHub macOS runner takes about 16 minutes (the multi-root suite 14), so 25 minutes
// leaves room for a slow runner and still ends a frozen attempt.
const DEFAULT_TIME_LIMIT_SECONDS = 1500;
const MAX_ATTEMPTS = 2;
const FROZE_EXIT_CODE = 124;
const KILL_ROUNDS = 5;
// A process that outlives the test command can keep its pipes open; this long after the exit we stop waiting.
const PIPE_GRACE_MS = 2000;

// Both lines mean the file watcher process died. The restart line has two wordings: 'after error:' in VS Code
// 1.81 and 'after unexpected error:' in newer builds, stable among them. Not 'readdir with filetypes failed',
// not 'Watcher shutdown because watched path got deleted' (green runs print those too) and not
// '[UtilityProcessWorker]: terminated unexpectedly' (it doesn't name the process that died).
const WATCHER_CRASH_PATTERNS = [
  /\[UtilityProcess id: \d+, type: fileWatcher, pid: \d+\]: crashed with code -?\d+/,
  /\[File Watcher \([^)]*\)\] restarting watcher after (?:unexpected )?error: terminated by itself unexpectedly/,
];
// VS Code colors its log lines; the escapes can sit inside the text we look for.
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

const USAGE = `Usage: node scripts/ci-integration.mjs [--code-version <v>] [--rerun-on-watcher-crash] [--time-limit-seconds <n>] [-- <command> [args...]]`;

/** The attempt currently running, so a signal to the script can kill it. */
let currentChild;

/** Reads the command line. Returns { options } or { error }. */
function parseArgs(argv) {
  const options = { codeVersion: 'stable', rerun: false, timeLimitSeconds: DEFAULT_TIME_LIMIT_SECONDS, command: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      options.command = argv.slice(i + 1);
      if (options.command.length === 0) {
        return { error: 'Nothing follows --.' };
      }
      break;
    }
    if (arg === '--rerun-on-watcher-crash') {
      options.rerun = true;
    } else if (arg === '--code-version' || arg === '--time-limit-seconds') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) {
        return { error: `${arg} needs a value.` };
      }
      if (arg === '--code-version') {
        options.codeVersion = value;
      } else if (/^[1-9]\d*$/.test(value)) {
        options.timeLimitSeconds = Number(value);
      } else {
        return { error: `--time-limit-seconds must be a positive whole number, got ${value}.` };
      }
    } else {
      return { error: `Unknown option ${arg}.` };
    }
  }
  return { options };
}

/** `text` without terminal color and cursor codes. */
function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE, '');
}

/** The first file watcher crash line in the attempt's output (ANSI codes removed), or undefined. */
function findWatcherCrash(streamTexts) {
  for (const text of streamTexts) {
    const plain = stripAnsi(text);
    for (const pattern of WATCHER_CRASH_PATTERNS) {
      const match = pattern.exec(plain);
      if (match) {
        return match[0];
      }
    }
  }
  return undefined;
}

/** Whether the last byte forwarded to stdout ended a line, so our own lines can start on a fresh one. */
let stdoutAtLineStart = true;

/** Prints a line on stdout, after a line break when the test command's output stopped in the middle of a line. */
function printLine(text) {
  process.stdout.write(`${stdoutAtLineStart ? '' : '\n'}${text}\n`);
  stdoutAtLineStart = true;
}

/** Sends `signal` to `pid` (a negative pid is a process group). Returns false when it no longer exists. */
function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    // EPERM: macOS refuses to signal a group that holds only zombies, or a process that isn't ours. Either way
    // there is nothing left for us to stop.
    if (error.code === 'ESRCH' || error.code === 'EPERM') {
      return false;
    }
    throw error;
  }
}

/** Every process as { pid, ppid, pgid }. */
function processTable() {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  const rows = [];
  for (const line of out.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) {
      rows.push({ pid, ppid, pgid });
    }
  }
  return rows;
}

/**
 * The PIDs of every process in `rootPid`'s process group and of their descendants, plus the root when
 * `rootAlive`, and whether any process was in the group. A root that is gone has no children to find through
 * `ppid === rootPid` (its PID may belong to someone else by now), so then only the group leads to them.
 */
function pidsInTree(rootPid, rootAlive) {
  const table = processTable();
  const members = table.filter((row) => row.pgid === rootPid && (rootAlive || row.pid !== rootPid));
  const found = new Set(members.map((row) => row.pid));
  // Helpers that start their own process group, as VS Code's do, are only reachable through their parent.
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of table) {
      if (!found.has(row.pid) && ((rootAlive && row.ppid === rootPid) || found.has(row.ppid))) {
        found.add(row.pid);
        grew = true;
      }
    }
  }
  if (rootAlive) {
    found.add(rootPid);
  } else {
    found.delete(rootPid);
  }
  found.delete(process.pid);
  return { pids: [...found], groupHasMembers: members.length > 0 };
}

/**
 * SIGKILLs everything under `rootPid` (and the root itself while `rootAlive`) and returns how many processes it
 * signaled. A process may start another between our snapshot and our kill, so it first stops every process it
 * finds, snapshot after snapshot, until a snapshot shows none it hasn't stopped. A stopped process can't fork,
 * so nothing escapes. `rootAlive` is false once the root has exited and been reaped.
 */
function killTree(rootPid, { rootAlive }) {
  const stopped = new Set();
  let killed = 0;
  let groupSeen = rootAlive;
  try {
    for (let round = 0; round < KILL_ROUNDS; round++) {
      const snapshot = pidsInTree(rootPid, rootAlive);
      groupSeen ||= snapshot.groupHasMembers;
      const fresh = snapshot.pids.filter((pid) => !stopped.has(pid));
      if (fresh.length === 0) {
        break;
      }
      for (const pid of fresh) {
        stopped.add(pid);
        signalProcess(pid, 'SIGSTOP');
      }
    }
  } finally {
    for (const pid of stopped) {
      if (signalProcess(pid, 'SIGKILL')) {
        killed++;
      }
    }
    // Catches group members that started after the last snapshot. Without a root and with no member seen, the
    // group is gone and its ID may be someone else's.
    if (groupSeen) {
      signalProcess(-rootPid, 'SIGKILL');
    }
  }
  return killed;
}

/** `killTree` that never throws: a failure (a `ps` that won't run) is reported on stderr and counts as 0 killed. */
function killTreeQuietly(rootPid, options) {
  try {
    return killTree(rootPid, options);
  } catch (error) {
    process.stderr.write(`ci-integration: could not stop every process: ${error.message}\n`);
    return 0;
  }
}

/**
 * Passes the child's stdout and stderr on to ours as they arrive and keeps their text. Returns a function that
 * gives both texts once the child is done.
 */
function teeOutput(child) {
  const pairs = [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ];
  const texts = ['', ''];
  const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
  pairs.forEach(([source, sink], index) => {
    source.on('data', (chunk) => {
      sink.write(chunk);
      if (index === 0 && chunk.length > 0) {
        stdoutAtLineStart = chunk[chunk.length - 1] === 0x0a;
      }
      texts[index] += decoders[index].write(chunk);
    });
  });
  return () => texts.map((text, index) => text + decoders[index].end());
}

/** An attempt's exit code: 124 when we killed it at the time limit, 1 when another signal ended it, else the command's. */
function attemptExitCode(code, signal, froze) {
  if (froze) {
    return FROZE_EXIT_CODE;
  }
  if (signal) {
    return 1;
  }
  return code ?? 1;
}

/** Runs the command once. Resolves with { code, froze, crash, killed }. */
function runAttempt(command, timeLimitSeconds) {
  return new Promise((resolve) => {
    const [program, ...args] = command;
    const child = spawn(program, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    currentChild = child;
    const outputTexts = teeOutput(child);

    let froze = false;
    let killed = 0;
    let settled = false;
    let graceTimer;
    // The exit handler clears this timer, so a command that already exited never counts as frozen, even if a
    // leftover still holds its pipes.
    const limitTimer = setTimeout(() => {
      froze = true;
      // Kill before anything else: the child's helpers hold the pipes, and the child may never exit by itself.
      killed = killTreeQuietly(child.pid, { rootAlive: true });
    }, timeLimitSeconds * 1000);

    const finish = (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(limitTimer);
      clearTimeout(graceTimer);
      currentChild = undefined;
      const crash = findWatcherCrash(outputTexts());
      // A leftover in its own process group can still hold the pipes; closing our ends lets node exit.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: attemptExitCode(code, signal, froze), froze, crash, killed });
    };
    child.on('error', (error) => {
      process.stderr.write(`ci-integration: could not start ${program}: ${error.message}\n`);
      finish(127, null);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(limitTimer);
      // Whatever the command left in its process group or under it holds the pipes and would run into the next
      // attempt: kill it now rather than wait for 'close'.
      killTreeQuietly(child.pid, { rootAlive: false });
      graceTimer = setTimeout(() => finish(code, signal), PIPE_GRACE_MS);
    });
    child.on('close', finish);
  });
}

/** How an attempt ended, for the summary line and the warning. */
function describeResult(result, timeLimitSeconds) {
  if (result.froze) {
    return `froze at the ${timeLimitSeconds} s time limit`;
  }
  return result.code === 0 ? 'passed' : `failed with exit code ${result.code}`;
}

/** Escapes a workflow command message the way GitHub reads it. */
function escapeMessage(text) {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Stops the attempt that is running, if any, and exits with the signal's conventional code. */
function exitOnSignal(code) {
  if (currentChild?.pid !== undefined) {
    const rootAlive = currentChild.exitCode === null && currentChild.signalCode === null;
    killTreeQuietly(currentChild.pid, { rootAlive });
  }
  process.exit(code);
}

/** Runs the attempts, prints the summary line and returns the last attempt's exit code, or 2 on a usage error. */
async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`ci-integration: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const { codeVersion, rerun, timeLimitSeconds } = parsed.options;
  const command = parsed.options.command ?? ['npm', 'run', 'test:integration', '--', '--code-version', codeVersion];
  process.on('SIGINT', () => exitOnSignal(130));
  process.on('SIGTERM', () => exitOnSignal(143));

  const summaries = [];
  let result;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    result = await runAttempt(command, timeLimitSeconds);
    if (result.froze) {
      printLine(`ci-integration: attempt ${attempt} froze: no result after ${timeLimitSeconds} s; killed ${result.killed} processes`);
    }
    const outcome = describeResult(result, timeLimitSeconds);
    const again = rerun && attempt === 1 && result.code !== 0 && result.crash !== undefined;
    if (!again) {
      summaries.push(`attempt ${attempt} ${outcome}`);
      break;
    }
    summaries.push(`attempt ${attempt} ${outcome} after a file watcher crash, so it ran again`);
    printLine(`ci-integration: attempt ${attempt} ${outcome}; running it again because VS Code's file watcher crashed`);
    const message = `Attempt ${attempt} on VS Code ${codeVersion} ${outcome} after VS Code's file watcher crashed (${result.crash}); ran it once more.`;
    printLine(`::warning title=VS Code file watcher crashed::${escapeMessage(message)}`);
  }
  const count = summaries.length;
  printLine(`ci-integration: ${count} ${count === 1 ? 'attempt' : 'attempts'} on VS Code ${codeVersion}: ${summaries.join('; ')}`);
  return result.code;
}

const exitCode = await main();
process.exitCode = exitCode;
// Exit by hand, once stderr and stdout have drained: a process the test command left behind may still hold a handle.
process.stderr.write('', () => process.stdout.write('', () => process.exit(exitCode)));
