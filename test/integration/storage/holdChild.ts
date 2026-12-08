// A child process for archives.test.ts (HK-46), started as `node holdChild.js <guardPid> <archivePath> <releaseFile> <writer>
// <count>`. It takes the archive's lock through `Archives.update`, the store's own lock code, prints `held`, and keeps the
// lock until `releaseFile` exists (at most `RELEASE_WAIT_MS`). Then, still under the lock, it appends `count` entries
// named and filled like the lock child's (`w<writer>/entry-000.txt`) in one write, and prints one JSON line
// (`HoldChildReport`) once the lock is released. It polls the guard PID (the extension host) and exits once that is
// gone, and exits after a hard limit in any case, so a killed test run leaves nothing behind. Not a test file.
import { existsSync } from 'node:fs';
import type { Log } from '../../../src/contracts';
import { Archives } from '../../../src/core/archive/archives';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { childEntryName, childEntryText } from '../../unit/archive/lockChild';

/** What the child prints last. */
export interface HoldChildReport {
  /**
   * `Date.now()` in the child when its write under the lock was done, right before `Archives.update` released the lock:
   * no other writer of the archive can have finished a write under the lock between taking it and this moment.
   */
  readonly released: number;
  /** How many entries it appended. */
  readonly appended: number;
}

/** The line the child prints once it holds the lock. */
export const HELD_LINE = 'held';

/** How long the child keeps the lock at most while it waits for the release file. */
const RELEASE_WAIT_MS = 10000;
/** How often the child looks for the release file. */
const RELEASE_POLL_MS = 10;
/** How often the child looks for its guard process. */
const GUARD_POLL_MS = 500;
/** The child exits after this long whatever happens, in case the guard PID is reused. */
const HARD_LIMIT_MS = 60000;
/** The exit code after the hard limit, so a test can tell it from a normal end. */
const HARD_LIMIT_EXIT_CODE = 70;
/** The exit code for bad arguments. */
const USAGE_EXIT_CODE = 64;

const silentLog: Log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function watchGuard(guardPid: number): void {
  // ESRCH: the guard is gone. EPERM: it exists but isn't ours, which still counts as alive.
  setInterval(() => {
    try {
      process.kill(guardPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        process.exit(0);
      }
    }
  }, GUARD_POLL_MS).unref();
  setTimeout(() => process.exit(HARD_LIMIT_EXIT_CODE), HARD_LIMIT_MS).unref();
}

/** Resolves once `path` exists; rejects after `RELEASE_WAIT_MS`. */
async function untilExists(path: string): Promise<void> {
  const end = Date.now() + RELEASE_WAIT_MS;
  while (!existsSync(path)) {
    if (Date.now() > end) {
      throw new Error(`no release file at ${path} within ${RELEASE_WAIT_MS} ms`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, RELEASE_POLL_MS));
  }
}

async function main(): Promise<void> {
  const [guardArg, archivePath, releaseFile, writerArg, countArg] = process.argv.slice(2);
  const guardPid = Number(guardArg);
  const writer = Number(writerArg);
  const count = Number(countArg);
  if (!Number.isInteger(guardPid) || guardPid <= 0 || archivePath === undefined || releaseFile === undefined || !Number.isInteger(writer) || !Number.isInteger(count) || count < 1) {
    process.stderr.write('usage: holdChild <guardPid> <archivePath> <releaseFile> <writer> <count>\n');
    process.exit(USAGE_EXIT_CODE);
  }
  watchGuard(guardPid);
  const archives = new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: silentLog });
  let saidHeld = false;
  let released = 0;
  await archives.update(archivePath, async (hold) => {
    // The task runs again after a conflict: `held` is said once.
    if (!saidHeld) {
      saidHeld = true;
      process.stdout.write(`${HELD_LINE}\n`);
    }
    await untilExists(releaseFile);
    const entries = Array.from({ length: count }, (_, index) => ({
      name: childEntryName(writer, index),
      data: new TextEncoder().encode(childEntryText(writer, index)),
      mtimeMs: Date.now(),
    }));
    await hold.append(entries, 'keepIfSame');
    released = Date.now();
  });
  const report: HoldChildReport = { released, appended: count };
  process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  });
}
