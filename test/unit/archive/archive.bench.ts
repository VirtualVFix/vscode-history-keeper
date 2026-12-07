// A benchmark of the archive layer on real files. Not a test: the suite's `*.test.js` glob doesn't match this file. Run it
// by hand, after a build and under the integration lock (it needs a quiet disk and `out/` to itself):
//   npx mocha out/test/unit/archive/archive.bench.js
// It prints medians and 95th percentiles in milliseconds. The disk cache is warm: every archive was just written.
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import { performance } from 'node:perf_hooks';
import * as path from 'node:path';
import { Archives } from '../../../src/core/archive/archives';
import type { NewEntry } from '../../../src/core/archive/archives';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { RecordingLog } from './lockTestKit';
import { makeTempDir, removeTempDir } from './zipTools';

/** Entries in the two archives the append and read cases run on, a little under the writer's limit of 30,000 so appends fit. */
const SMALL_ARCHIVE = 5000 - 50;
// Room under the 30,000-entry capacity for the appends its test makes, warm-ups included.
const LARGE_ARCHIVE = 30000 - 80;
const SMALL_MONTH = 'history-2026-11.zip';
const LARGE_MONTH = 'history-2026-12.zip';
const REWRITE_MONTH = 'history-2026-10.zip';
/** About 10 MB: random bytes don't deflate, so the file is as big as the data. */
const REWRITE_ENTRIES = 2560;
const REWRITE_ENTRY_BYTES = 4096;
const WARMUPS = 2;

const encoder = new TextEncoder();
const log = new RecordingLog();

function newArchives(): Archives {
  return new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log });
}
/** About 2 KB of source-like text that differs from one version to the next. */
function versionText(index: number): string {
  const lines: string[] = [];
  for (let line = 0; line < 55; line++) {
    lines.push(`export const value${index}_${line} = compute(${(index * 31 + line * 17) % 1000}, 'label-${line % 7}');`);
  }
  return lines.join('\n');
}

/** A text version with no sidecar, named like a version file in a month's archive. */
function versionEntry(index: number): NewEntry {
  return { name: `src/module-${index % 300}/file-${index}.ts/2026-12-07_10-30-00.txt`, data: encoder.encode(versionText(index)), mtimeMs: Date.now() };
}

/** Writes an archive of `count` text versions in one rewrite, which is quicker than as many appends. */
async function build(archivePath: string, count: number): Promise<void> {
  const items: NewEntry[] = [];
  for (let index = 0; index < count; index++) {
    items.push(versionEntry(index));
  }
  await newArchives().update(archivePath, (w) => w.rewrite({ add: items }));
}

/** Runs `run` `times` times after a few untimed runs and returns each run's time in milliseconds. */
async function sample(times: number, run: (round: number) => Promise<void>): Promise<number[]> {
  for (let round = 0; round < WARMUPS; round++) {
    await run(-1 - round);
  }
  const taken: number[] = [];
  for (let round = 0; round < times; round++) {
    const start = performance.now();
    await run(round);
    taken.push(performance.now() - start);
  }
  return taken;
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? Number.NaN;
}

/** Prints one result line. */
function report(label: string, samples: readonly number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  console.log(`      ${label}: median ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms (${sorted.length} runs)`);
}

describe('Archive benchmark (run by hand)', function () {
  this.timeout(180000);
  let dir = '';
  let nextVersion = 1000000;

  const pathOf = (name: string): string => path.join(dir, name);

  /** One append of one version through `update`, on `archives`. */
  const appendOne = (archives: Archives, archivePath: string) => async (): Promise<void> => {
    nextVersion += 1;
    await archives.update(archivePath, (w) => w.append([versionEntry(nextVersion)], 'fail'));
  };

  before(async () => {
    dir = makeTempDir('hk-bench-');
    console.log(`      machine: ${process.arch}, ${os.cpus()[0]?.model ?? 'unknown cpu'}, node ${process.version}, ${process.platform}`);
    await build(pathOf(SMALL_MONTH), SMALL_ARCHIVE);
    await build(pathOf(LARGE_MONTH), LARGE_ARCHIVE);
  });

  after(() => {
    removeTempDir(dir);
  });

  it('appends one 2 KB version at about 5,000 entries', async () => {
    const archivePath = pathOf(SMALL_MONTH);
    report('append, 5,000 entries, same Archives (directory cached, its bytes compared)', await sample(30, appendOne(newArchives(), archivePath)));
    report('append, 5,000 entries, new Archives each time (cold directory)', await sample(10, () => appendOne(newArchives(), archivePath)()));
  });

  it('appends one 2 KB version at about 30,000 entries', async () => {
    const archivePath = pathOf(LARGE_MONTH);
    report('append, 30,000 entries, same Archives (directory cached, its bytes compared)', await sample(20, appendOne(newArchives(), archivePath)));
    report('append, 30,000 entries, new Archives each time (cold directory)', await sample(8, () => appendOne(newArchives(), archivePath)()));
  });

  it('reads a cold directory at about 5,000 and 30,000 entries', async () => {
    for (const [label, name] of [
      ['5,000', SMALL_MONTH],
      ['30,000', LARGE_MONTH],
    ] as const) {
      const archivePath = pathOf(name);
      report(
        `cold read, ${label} entries`,
        await sample(15, async () => {
          const directory = await newArchives().read(archivePath);
          if (directory === undefined || directory.entries.length === 0) {
            throw new Error('the benchmark archive is empty');
          }
        }),
      );
    }
  });

  it('rewrites an archive of about 10 MB', async () => {
    const archivePath = pathOf(REWRITE_MONTH);
    const items: NewEntry[] = [];
    for (let index = 0; index < REWRITE_ENTRIES; index++) {
      items.push({ name: `data/blob-${index}.bin`, data: randomBytes(REWRITE_ENTRY_BYTES), mtimeMs: Date.now() });
    }
    const archives = newArchives();
    await archives.update(archivePath, (w) => w.rewrite({ add: items }));
    const size = (await archives.read(archivePath))?.fileSize ?? 0;
    console.log(`      the archive to rewrite has ${REWRITE_ENTRIES} entries and ${(size / (1024 * 1024)).toFixed(1)} MB`);
    report('rewrite, 10 MB', await sample(7, () => archives.update(archivePath, (w) => w.rewrite({}))));
  });
});
