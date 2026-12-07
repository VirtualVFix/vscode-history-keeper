// A child process for processes.test.ts, started as `node lockChild.js <guardPid> <mode> <archivePath> [writer count
// tunablesJson]`. Mode `lock` appends `count` entries through `Archives.update`, with the lock. Mode `nolock` is the
// control: the same appends straight through the reader and writer, without the lock. Mode `idle` only waits.
// It polls the guard PID (the mocha run) and exits once that is gone, and exits after a hard limit in any case, so a
// killed test run leaves nothing behind. When done it prints one JSON line (`LockChildReport`). Not a test file.
import type { Log } from '../../../src/contracts';
import { Archives } from '../../../src/core/archive/archives';
import { ARCHIVE_TUNABLES, ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import { readArchive } from '../../../src/core/archive/reader';
import { appendEntries } from '../../../src/core/archive/writer';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';

/** How a child appends, or that it only waits. */
export type LockChildMode = 'lock' | 'nolock' | 'idle';

/** What a child prints when it is done. `errors` holds the first few failures, as error kinds or messages. */
export interface LockChildReport {
  readonly writer: number;
  readonly ok: number;
  readonly failed: number;
  readonly errors: readonly string[];
}

/** How often the child looks for its guard process. */
const GUARD_POLL_MS = 500;
/** The child exits after this long whatever happens, in case the guard PID is reused. */
const HARD_LIMIT_MS = 120000;
/** The exit code after the hard limit, so a test can tell it from a normal end. */
export const HARD_LIMIT_EXIT_CODE = 70;
/** The exit code for bad arguments. */
const USAGE_EXIT_CODE = 64;
const MAX_ERRORS = 5;

/** The name of entry `index` of writer `writer`. */
export function childEntryName(writer: number, index: number): string {
  return `w${writer}/entry-${String(index).padStart(3, '0')}.txt`;
}

/** The text of entry `index` of writer `writer`. */
export function childEntryText(writer: number, index: number): string {
  return `writer ${writer}, entry ${index}\n`.repeat(3);
}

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

function describeError(error: unknown): string {
  return error instanceof ArchiveError ? error.kind : String(error);
}

function newEntry(writer: number, index: number): { name: string; data: Uint8Array; mtimeMs: number } {
  return { name: childEntryName(writer, index), data: new TextEncoder().encode(childEntryText(writer, index)), mtimeMs: Date.now() };
}

/** Runs `append` for every index and counts what worked. */
async function appendAll(writer: number, count: number, append: (index: number) => Promise<void>): Promise<LockChildReport> {
  let ok = 0;
  let failed = 0;
  const errors: string[] = [];
  for (let index = 0; index < count; index++) {
    try {
      await append(index);
      ok += 1;
    } catch (error) {
      failed += 1;
      if (errors.length < MAX_ERRORS) {
        errors.push(describeError(error));
      }
    }
  }
  return { writer, ok, failed, errors };
}

async function withLock(archivePath: string, writer: number, count: number, tunables: ArchiveTunables): Promise<LockChildReport> {
  const archives = new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: silentLog, tunables });
  return appendAll(writer, count, async (index) => {
    await archives.update(archivePath, (w) => w.append([newEntry(writer, index)], 'keepIfSame'));
  });
}

async function withoutLock(archivePath: string, writer: number, count: number, tunables: ArchiveTunables): Promise<LockChildReport> {
  const files = new NodeArchiveFiles();
  const host = nodeArchiveHost();
  const caps = {
    maxDirectoryBytes: tunables.readMaxDirectoryBytes,
    maxEntries: tunables.readMaxEntries,
    maxEntryBytes: tunables.readMaxEntryBytes,
  };
  return appendAll(writer, count, async (index) => {
    const handle = await files.openWrite(archivePath);
    try {
      const archive = await readArchive(handle, caps);
      const context = { handle, files, archivePath, tunables, token: () => host.token(), beforeWrite: async () => undefined };
      await appendEntries(context, archive, [newEntry(writer, index)], 'keepIfSame');
    } finally {
      await handle.close();
    }
  });
}

async function main(): Promise<void> {
  const [guardArg, mode, archivePath, writerArg, countArg, tunablesArg] = process.argv.slice(2);
  const guardPid = Number(guardArg);
  if (!Number.isInteger(guardPid) || guardPid <= 0 || archivePath === undefined) {
    process.stderr.write('usage: lockChild <guardPid> <lock|nolock|idle> <archivePath> [writer count tunablesJson]\n');
    process.exit(USAGE_EXIT_CODE);
  }
  watchGuard(guardPid);
  if (mode === 'idle') {
    // Keeps the process alive until the guard is gone or the hard limit.
    setInterval(() => undefined, 1000);
    return;
  }
  const writer = Number(writerArg);
  const count = Number(countArg);
  const overrides = tunablesArg === undefined ? {} : (JSON.parse(tunablesArg) as Partial<ArchiveTunables>);
  const tunables: ArchiveTunables = { ...ARCHIVE_TUNABLES, ...overrides };
  let report: LockChildReport;
  if (mode === 'lock') {
    report = await withLock(archivePath, writer, count, tunables);
  } else if (mode === 'nolock') {
    report = await withoutLock(archivePath, writer, count, tunables);
  } else {
    process.stderr.write(`unknown mode: ${String(mode)}\n`);
    process.exit(USAGE_EXIT_CODE);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  });
}
