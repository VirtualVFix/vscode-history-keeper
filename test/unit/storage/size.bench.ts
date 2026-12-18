// A benchmark of the size check on a real storage root. Not a test: the suite's `*.test.js` glob doesn't match this file.
// Run it in Docker, after a build:
//   run-tests.sh bash -c 'npm run compile && npx mocha out/test/unit/storage/size.bench.js'
// The root holds one monthly zip of 20,000 version entries (some with sidecar entries) and 2,000 plain versions in nested
// folders. It prints medians and 95th percentiles in milliseconds of the first measure of the root; and, with the default
// `storage.maxSizeMB` and with 0, of one save in it, of a second save asked for as soon as the first returned (while the
// measure the first set off runs), and of the wait for `whenIdle` after that second save. The disk cache is warm. The two
// limits run interleaved per round (A, B, B, A), and the bench fails when the first save of a run makes a different number
// of calls through the core's file port with the limit than without: the measure must not run inside the save.
import * as assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ArchiveStore } from '../../../src/core/storage/archiveStore';
import { BoundaryFileSystem } from '../../../src/core/storage/boundary';
import * as fileBytes from '../../../src/core/storage/fileBytes';
import type { EntryStat, HistoryFileSystem, ListedEntryType } from '../../../src/core/storage/fileSystem';
import { HistoryCore, type StoreSettings } from '../../../src/core/storage/historyCore';
import * as historySize from '../../../src/core/storage/historySize';
import * as sizeTrim from '../../../src/core/storage/sizeTrim';
import type { ProjectInfo } from '../../../src/model';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { HookedFiles, zipBytes, type HookedOp, type ZipItem } from '../archive/lockTestKit';
import { makeTempDir, removeTempDir } from '../archive/zipTools';
import { RecordingLog } from './fakeFileSystem';
import { defaultStoreSettings, localTime, sidecarText } from './helpers';
import { NodeFileSystem } from './nodeFileSystem';

/** Version entries in the monthly zip. */
const ZIP_VERSIONS = 20000;
/** Every this many versions, in the zip and as plain files, one has a sidecar. */
const SIDECAR_EVERY = 10;
/** Plain version files next to the zip. */
const PLAIN_VERSIONS = 2000;
const WARMUPS = 2;
const ROUNDS = 7;
/** When the seeded versions start: one second apart from here, all in December 2026. */
const SEED_START = localTime(2026, 12, 1, 0, 0, 0);
/** The clock of the saves: after every seeded version, still in December's month. */
const SAVE_START = localTime(2026, 12, 4, 12, 0, 0);

const log = new RecordingLog();

/** The 14-digit local timestamp of `time`, as version names carry it. */
function timestampOf(time: number): string {
  const date = new Date(time);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

/** 64 to 255 random bytes: small contents that don't compress. */
function smallContent(): Uint8Array {
  return randomBytes(64 + Math.floor(Math.random() * 192));
}

/** The zip's version entries, spread over nested folders, and a sidecar entry for every SIDECAR_EVERY-th one. */
function zipItems(): ZipItem[] {
  const label = sidecarText({ kind: 'checkpoint', note: 'bench' });
  const items: ZipItem[] = [];
  for (let index = 0; index < ZIP_VERSIONS; index++) {
    const name = `pkg-${index % 40}/mod-${index % 7}/file-${index % 2500}_${timestampOf(SEED_START + index * 1000)}.ts`;
    items.push({ name, data: smallContent() });
    if (index % SIDECAR_EVERY === 0) {
      items.push({ name: `${name}.meta.json`, data: label });
    }
  }
  return items;
}

/** Writes the plain versions under `root`, in nested folders, with a sidecar for every SIDECAR_EVERY-th one. */
function writePlainVersions(root: string): void {
  const label = sidecarText({ kind: 'checkpoint', note: 'bench' });
  for (let index = 0; index < PLAIN_VERSIONS; index++) {
    const folder = path.join(root, `plain-${index % 25}`, `sub-${index % 4}`);
    fs.mkdirSync(folder, { recursive: true });
    const versionPath = path.join(folder, `note-${index % 300}_${timestampOf(SEED_START + (ZIP_VERSIONS + index) * 1000)}.md`);
    fs.writeFileSync(versionPath, smallContent());
    if (index % SIDECAR_EVERY === 0) {
      fs.writeFileSync(`${versionPath}.meta.json`, label);
    }
  }
}

/** What one run of two saves on a fresh core measured, in milliseconds, and the disk calls of its first save. */
interface SaveRun {
  readonly first: number;
  readonly firstCalls: number;
  readonly second: number;
  readonly idle: number;
}

/** The core's file port over another one, counting every call made through it. */
class CountingFileSystem implements HistoryFileSystem {
  calls = 0;

  constructor(private readonly inner: HistoryFileSystem) {}

  stat(filePath: string): Promise<EntryStat | undefined> {
    this.calls += 1;
    return this.inner.stat(filePath);
  }

  readFile(filePath: string): Promise<Uint8Array> {
    this.calls += 1;
    return this.inner.readFile(filePath);
  }

  readFileUpTo(filePath: string, limit: number): Promise<Uint8Array> {
    this.calls += 1;
    return this.inner.readFileUpTo(filePath, limit);
  }

  writeFile(filePath: string, data: Uint8Array): Promise<void> {
    this.calls += 1;
    return this.inner.writeFile(filePath, data);
  }

  rename(from: string, to: string, overwrite?: boolean): Promise<void> {
    this.calls += 1;
    return this.inner.rename(from, to, overwrite);
  }

  deleteFile(filePath: string): Promise<void> {
    this.calls += 1;
    return this.inner.deleteFile(filePath);
  }

  deleteEmptyFolder(folderPath: string): Promise<void> {
    this.calls += 1;
    return this.inner.deleteEmptyFolder(folderPath);
  }

  readDirectory(folderPath: string): Promise<readonly (readonly [string, ListedEntryType])[]> {
    this.calls += 1;
    return this.inner.readDirectory(folderPath);
  }

  createDirectory(folderPath: string): Promise<void> {
    this.calls += 1;
    return this.inner.createDirectory(folderPath);
  }

  realPath(somePath: string): Promise<string> {
    this.calls += 1;
    return this.inner.realPath(somePath);
  }

  syncFile(filePath: string): Promise<void> {
    this.calls += 1;
    return this.inner.syncFile(filePath);
  }

  syncFolder(folderPath: string): Promise<void> {
    this.calls += 1;
    return this.inner.syncFolder(folderPath);
  }

  linkNew(existing: string, newPath: string): Promise<void> {
    this.calls += 1;
    return this.inner.linkNew(existing, newPath);
  }

  createNew(filePath: string, data: Uint8Array): Promise<void> {
    this.calls += 1;
    return this.inner.createNew(filePath, data);
  }
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? Number.NaN;
}

/** Prints one result line. */
function report(label: string, samples: readonly number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  console.log(`      ${label}: median ${percentile(sorted, 0.5).toFixed(1)} ms, p95 ${percentile(sorted, 0.95).toFixed(1)} ms (${sorted.length} runs)`);
}

describe('Size check benchmark (run by hand)', function () {
  this.timeout(600000);
  let dir = '';
  let project: ProjectInfo = { name: 'alpha', root: '' };
  let source = '';
  let clock = SAVE_START;

  /** A fresh core over the real root, so its first measure of the root is a first one. */
  function newCore(settings: Partial<StoreSettings> = {}, files: HistoryFileSystem = new NodeFileSystem()): HistoryCore {
    return new HistoryCore({
      fs: files,
      path,
      projects: () => [project],
      settings: () => ({ ...defaultStoreSettings(), mergeWindow: 0, storageMode: 'project', daysLimit: 0, maxVersionsPerFile: 0, ...settings }),
      home: os.homedir(),
      fallbackFolder: path.join(dir, 'global-storage', 'history'),
      now: () => clock,
      log,
      notify: () => undefined,
      archive: { files: new NodeArchiveFiles(), host: nodeArchiveHost(), mayWriteArchives: () => true },
    });
  }

  /** One save of the source with new content at the next second of the clock: its time in milliseconds. */
  async function timedSave(core: HistoryCore): Promise<number> {
    clock += 1000;
    const content = smallContent();
    fs.writeFileSync(source, content);
    // With `--expose-gc` a collection runs before the timer starts, so no run pays for the garbage of the one before.
    (globalThis as { gc?: () => void }).gc?.();
    const start = performance.now();
    const outcome = await core.saveVersion(source, { kind: 'save', content });
    const taken = performance.now() - start;
    if (!outcome.saved) {
      throw new Error(`the benchmark save was not written: ${outcome.reason}`);
    }
    return taken;
  }

  /**
   * One run on a fresh core with `settings`: the time of a save, the disk calls of the core's file port from that save's
   * call to its resolution, the time of a second save asked for as soon as the first returned (while the size measure
   * the first set off runs in the background), and the wait for whenIdle after the second.
   */
  async function saveRun(settings: Partial<StoreSettings>): Promise<SaveRun> {
    const files = new CountingFileSystem(new NodeFileSystem());
    const core = newCore(settings, files);
    try {
      const before = files.calls;
      const first = await timedSave(core);
      const firstCalls = files.calls - before;
      const second = await timedSave(core);
      const start = performance.now();
      await core.whenIdle();
      return { first, firstCalls, second, idle: performance.now() - start };
    } finally {
      core.dispose();
    }
  }

  /**
   * WARMUPS untimed and ROUNDS timed rounds, each running the default limit (A) and `storage.maxSizeMB` 0 (B) in the order
   * A, B, B, A, so a drift of the disk or the machine falls on both alike. Fails when the first save of a run made a
   * different number of disk calls with the limit than without: the size measure must not run inside the save.
   */
  async function interleavedRounds(): Promise<{ readonly limited: SaveRun[]; readonly unlimited: SaveRun[] }> {
    const limited: SaveRun[] = [];
    const unlimited: SaveRun[] = [];
    for (let round = -WARMUPS; round < ROUNDS; round++) {
      const a1 = await saveRun({});
      const b1 = await saveRun({ storageMaxSizeMB: 0 });
      const b2 = await saveRun({ storageMaxSizeMB: 0 });
      const a2 = await saveRun({});
      assert.deepEqual(
        [a1.firstCalls, a2.firstCalls],
        [b1.firstCalls, b2.firstCalls],
        `disk calls of the first save in round ${round}: with the limit ${a1.firstCalls} and ${a2.firstCalls}, without ${b1.firstCalls} and ${b2.firstCalls}`,
      );
      if (round >= 0) {
        limited.push(a1, a2);
        unlimited.push(b1, b2);
      }
    }
    return { limited, unlimited };
  }

  before(() => {
    dir = makeTempDir('hk-size-bench-');
    project = { name: 'alpha', root: path.join(dir, 'alpha') };
    source = path.join(project.root, 'src', 'main.ts');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const root = path.join(project.root, '.history');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'history-2026-12.zip'), zipBytes(zipItems()));
    writePlainVersions(root);
    console.log(`      machine: ${process.arch}, ${os.cpus()[0]?.model ?? 'unknown cpu'}, node ${process.version}, ${process.platform}`);
  });

  after(() => {
    removeTempDir(dir);
  });

  it(`measures a root of ${ZIP_VERSIONS} archived and ${PLAIN_VERSIONS} plain versions for the first time`, async () => {
    const taken: number[] = [];
    let measured = { liveBytes: 0, diskBytes: 0 };
    for (let round = -WARMUPS; round < ROUNDS; round++) {
      const core = newCore();
      try {
        const start = performance.now();
        measured = await core.measureProject(project);
        if (round >= 0) {
          taken.push(performance.now() - start);
        }
      } finally {
        core.dispose();
      }
    }
    console.log(`      the root weighs ${(measured.liveBytes / (1024 * 1024)).toFixed(1)} MB live, ${(measured.diskBytes / (1024 * 1024)).toFixed(1)} MB on disk`);
    report('first measure of the root, fresh core', taken);
  });

  it('saves one version in that root, with the default limit and with storage.maxSizeMB 0, interleaved', async () => {
    const { limited, unlimited } = await interleavedRounds();
    console.log(`      disk calls of the first save: ${limited[0]?.firstCalls ?? Number.NaN} with the limit and without (equal in every run)`);
    report('save, default limit (first save of a fresh core)', limited.map((run) => run.first));
    report('save, storage.maxSizeMB 0', unlimited.map((run) => run.first));
    report('second save right after the first, default limit (measure in the background)', limited.map((run) => run.second));
    report('second save right after the first, storage.maxSizeMB 0', unlimited.map((run) => run.second));
    report('whenIdle after the second save, default limit', limited.map((run) => run.idle));
    report('whenIdle after the second save, storage.maxSizeMB 0', unlimited.map((run) => run.idle));
  });
});

// A trim of many batches (audit round 2, the batch loop): the same 20,000 archived and 2,000 plain versions, but spread over
// MONTH_ARCHIVES month archives of 1,000 entries each, with 100 plain versions in each month among them. The loop commits
// one batch per container (each archive, plain files in chunks), so a trim that takes from every month archive and the
// plain files runs at least 20 batches. Purge trims the root to a few percent of its live bytes, and the bench prints the
// time it took, the batches, and where the time went (see `PhaseClock`). It asserts only that there were at least 20
// batches.

/** Month archives in the many-batch root, one per month before December 2026. */
const MONTH_ARCHIVES = 20;
/** Plain versions per month, one after every tenth archived one. */
const PLAIN_PER_MONTH = PLAIN_VERSIONS / MONTH_ARCHIVES;
/** The batches the many-batch trim must take at least. */
const MIN_BATCHES = 20;
/** The size lock's pseudo archive: its lock is no removal. */
const SIZE_LOCK_ARCHIVE = 'history-0000-01.zip';
/** A month archive's name at the start of a file name: the archive itself, or its lock, temp or staged files. */
const ARCHIVE_NAME = /^history-\d{4}-\d{2}(?:\.\d+)?\.zip/;
/** A version file's name: a 14-digit timestamp after an underscore. */
const VERSION_NAME = /_\d{14}/;

/** The container a removal touched: `plain`, or the name of the month archive. */
type RemovalSide = string;

/** The archive port operations that change an archive or a file next to it. */
const ZIP_WRITE_OPS: ReadonlySet<HookedOp> = new Set<HookedOp>(['openWrite', 'createExclusive', 'rename', 'link', 'unlink', 'write', 'truncate']);

/** One call of the boundary guard: the tally row it counts in, whether its walk met a missing path, its port realPath time. */
interface GuardFrame {
  readonly key: string;
  missed: boolean;
  portMs: number;
}

/** What runs now, carried through awaits: the innermost `PhaseClock` phase, and the guard call, if any. */
interface WalkFrame {
  readonly phase: string | undefined;
  readonly guard: GuardFrame | undefined;
}

/** The phase and guard call each real path lookup belongs to, as far as the lookup's async chain goes. */
const walkContext = new AsyncLocalStorage<WalkFrame>();

/** The guard's methods whose calls are tallied: every one that takes a path first. */
const GUARD_OPS = [
  'stat',
  'readFile',
  'readFileUpTo',
  'writeFile',
  'rename',
  'deleteFile',
  'deleteEmptyFolder',
  'readDirectory',
  'createDirectory',
  'realPath',
  'syncFile',
  'syncFolder',
  'linkNew',
  'createNew',
] as const;

/** The real path lookups and walks of one row of `WalkTally`. Milliseconds are summed per call: parallel calls overlap. */
interface WalkRow {
  guardCalls: number;
  guardMs: number;
  /** Guard calls whose walk met a path that doesn't exist (a node realpath that failed), and their port realPath ms. */
  missedCalls: number;
  missedPortMs: number;
  portRealPaths: number;
  portRealPathMs: number;
  nodeRealpaths: number;
  nodeMisses: number;
  nodeLstats: number;
}

/**
 * The boundary guard's calls during a Purge and the real path lookups under them, by the phase they ran in (as `PhaseClock`
 * tags it; outside every phase, a guard call on a version, sidecar or staged name is `plain <op>`, as in the plain
 * phases), the guard method, and the kind of path: a version file, a sidecar, a staged name (`.hk-tmp`, as
 * deleteIfUnchanged's claim makes), an archive or its files, or a folder or other. Counts the port's realPath calls (the
 * guard's lookups, timed), the node realpath calls (and the missing ones) and lstat calls under them, and the guard calls
 * whose walk met a missing path, with the port realPath time those took.
 */
class WalkTally {
  private readonly rows = new Map<string, WalkRow>();

  constructor(private readonly root: string) {}

  /** The row of a guard call of `op` on `filePath` in `phase`; with no op, of a lookup made outside any guard call. */
  keyOf(phase: string | undefined, op: string | undefined, filePath: string | undefined): string {
    const kind = this.kindOf(filePath);
    const plainKinds = ['version file', 'sidecar', 'staged name'];
    const tag = phase ?? (op !== undefined && plainKinds.includes(kind) ? `plain ${op === 'deleteFile' ? 'delete' : op}` : 'outside every phase');
    return op === undefined ? `${tag} / no guard call` : `${tag} / guard ${op} on ${kind}`;
  }

  /** The row the lookups running now count in. */
  currentKey(): string {
    const frame = walkContext.getStore();
    return frame?.guard?.key ?? this.keyOf(frame?.phase, undefined, undefined);
  }

  /** Counts a finished guard call. */
  guardDone(guard: GuardFrame, ms: number): void {
    const row = this.row(guard.key);
    row.guardCalls += 1;
    row.guardMs += ms;
    if (guard.missed) {
      row.missedCalls += 1;
      row.missedPortMs += guard.portMs;
    }
  }

  /** Counts a realPath call of the port, `ms` long. */
  portRealPath(ms: number): void {
    const row = this.row(this.currentKey());
    row.portRealPaths += 1;
    row.portRealPathMs += ms;
    const guard = walkContext.getStore()?.guard;
    if (guard !== undefined) {
      guard.portMs += ms;
    }
  }

  /** Counts a node realpath call, and whether it found nothing at its path. */
  nodeRealpath(missing: boolean): void {
    const row = this.row(this.currentKey());
    row.nodeRealpaths += 1;
    if (missing) {
      row.nodeMisses += 1;
      const guard = walkContext.getStore()?.guard;
      if (guard !== undefined) {
        guard.missed = true;
      }
    }
  }

  /** Counts a node lstat call. */
  nodeLstat(): void {
    this.row(this.currentKey()).nodeLstats += 1;
  }

  /** Prints the rows with any port realPath call, the most port realPath time first, and the totals. */
  print(): void {
    const rows = [...this.rows].filter(([, row]) => row.portRealPaths > 0 || row.nodeRealpaths > 0).sort(([, a], [, b]) => b.portRealPathMs - a.portRealPathMs);
    console.log('        guard walks (ms summed per call, parallel calls overlap):');
    for (const [key, row] of rows) {
      console.log(
        `          ${key}: ${row.guardCalls} guard call(s), ${row.guardMs.toFixed(1)} ms with the op; port realPath ${row.portRealPaths}, ${row.portRealPathMs.toFixed(1)} ms; ` +
          `node realpath ${row.nodeRealpaths} (${row.nodeMisses} missing), lstat ${row.nodeLstats}; ` +
          `${row.missedCalls} call(s) walked a missing path, ${row.missedPortMs.toFixed(1)} ms of port realPath`,
      );
    }
    const all = [...this.rows.values()];
    const sum = (pick: (row: WalkRow) => number): number => all.reduce((total, row) => total + pick(row), 0);
    console.log(
      `          all: port realPath ${sum((row) => row.portRealPaths)}, ${sum((row) => row.portRealPathMs).toFixed(1)} ms; ` +
        `node realpath ${sum((row) => row.nodeRealpaths)} (${sum((row) => row.nodeMisses)} missing), lstat ${sum((row) => row.nodeLstats)}; ` +
        `${sum((row) => row.missedCalls)} guard call(s) walked a missing path, ${sum((row) => row.missedPortMs).toFixed(1)} ms of port realPath`,
    );
  }

  private kindOf(filePath: string | undefined): string {
    if (filePath === undefined) {
      return 'no path';
    }
    if (!filePath.startsWith(this.root + path.sep) && filePath !== this.root) {
      return 'outside the root';
    }
    if (filePath.endsWith('.hk-tmp')) {
      return 'staged name';
    }
    if (filePath.endsWith('.meta.json')) {
      return 'sidecar';
    }
    if (filePath.includes('.zip')) {
      return 'archive or its files';
    }
    return VERSION_NAME.test(path.basename(filePath)) ? 'version file' : 'folder or other';
  }

  private row(key: string): WalkRow {
    let row = this.rows.get(key);
    if (row === undefined) {
      row = { guardCalls: 0, guardMs: 0, missedCalls: 0, missedPortMs: 0, portRealPaths: 0, portRealPathMs: 0, nodeRealpaths: 0, nodeMisses: 0, nodeLstats: 0 };
      this.rows.set(key, row);
    }
    return row;
  }
}

/**
 * Tallies every call of the boundary guard (any instance: the store's, the measure's) on `tally()` while it gives one:
 * each call runs in a frame of its own, so the lookups under it count in its row. Gives the function that undoes it.
 */
function tallyGuardCalls(tally: () => WalkTally | undefined): () => void {
  const restores = GUARD_OPS.map((op) => {
    const original: unknown = Reflect.get(BoundaryFileSystem.prototype, op);
    if (typeof original !== 'function') {
      return () => undefined;
    }
    Reflect.set(BoundaryFileSystem.prototype, op, function (this: unknown, ...args: unknown[]): unknown {
      const walks = tally();
      if (walks === undefined) {
        return Reflect.apply(original, this, args);
      }
      const phase = walkContext.getStore()?.phase;
      const guard: GuardFrame = { key: walks.keyOf(phase, op, typeof args[0] === 'string' ? args[0] : undefined), missed: false, portMs: 0 };
      const start = performance.now();
      return walkContext.run({ phase, guard }, async () => {
        try {
          return await (Reflect.apply(original, this, args) as Promise<unknown>);
        } finally {
          walks.guardDone(guard, performance.now() - start);
        }
      });
    });
    return () => {
      Reflect.set(BoundaryFileSystem.prototype, op, original);
    };
  });
  // Node's realpath and lstat under the port's realPath: the steps of each walk.
  restores.push(
    patchFunction(fs.promises, 'realpath', (realpath) => (...args) => {
      const walks = tally();
      if (walks === undefined) {
        return realpath(...args);
      }
      return (realpath(...args) as Promise<unknown>).then(
        (resolved) => {
          walks.nodeRealpath(false);
          return resolved;
        },
        (error: unknown) => {
          walks.nodeRealpath(true);
          throw error;
        },
      );
    }),
    patchFunction(fs.promises, 'lstat', (lstat) => (...args) => {
      tally()?.nodeLstat();
      return lstat(...args);
    }),
  );
  return () => {
    restores.reverse().forEach((restore) => restore());
  };
}

/** Calls and milliseconds of one phase of a trim. */
interface PhaseTotal {
  count: number;
  ms: number;
}

/**
 * Where a Purge's time goes: the size measures, the listings, the pick, the archive removals, the twin lookups, the folder
 * pruning, the compactions and the plain file calls on version paths, by op. Every call of a phase is counted with its
 * whole time, the phases inside it included, so the counts show what runs per version. Phases nest (a removal looks up
 * twins): only the outermost ones add up to the timed share, and what's left of the Purge's time is "other".
 */
class PhaseClock {
  private readonly totals = new Map<string, PhaseTotal>();
  private depth = 0;
  private outermostMs = 0;

  /** Whether no phase is running. */
  get idle(): boolean {
    return this.depth === 0;
  }

  /** Forgets every total. */
  reset(): void {
    this.totals.clear();
    this.outermostMs = 0;
  }

  /** Makes `phase` print even when no call of it runs. */
  declare(phase: string): void {
    if (!this.totals.has(phase)) {
      this.totals.set(phase, { count: 0, ms: 0 });
    }
  }

  /** The calls counted for `phase`. */
  count(phase: string): number {
    return this.totals.get(phase)?.count ?? 0;
  }

  /** Runs `run` as one call of `phase`, which is the phase the guard walks inside it are tagged with (`walkContext`). */
  async time<T>(phase: string, run: () => Promise<T>): Promise<T> {
    const outermost = this.depth === 0;
    this.depth += 1;
    const start = performance.now();
    try {
      return await walkContext.run({ phase, guard: walkContext.getStore()?.guard }, run);
    } finally {
      this.depth -= 1;
      this.add(phase, performance.now() - start, outermost);
    }
  }

  /** `time` for a synchronous call. */
  timeSync<T>(phase: string, run: () => T): T {
    const outermost = this.depth === 0;
    this.depth += 1;
    const start = performance.now();
    try {
      return walkContext.run({ phase, guard: walkContext.getStore()?.guard }, run);
    } finally {
      this.depth -= 1;
      this.add(phase, performance.now() - start, outermost);
    }
  }

  /** Prints each phase, and what the outermost phases leave of `totalMs` as other. */
  print(totalMs: number): void {
    for (const [phase, total] of [...this.totals].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      console.log(`        ${phase}: ${total.count} call(s), ${total.ms.toFixed(1)} ms`);
    }
    console.log(`        other (outside every phase): ${(totalMs - this.outermostMs).toFixed(1)} ms`);
  }

  private add(phase: string, ms: number, outermost: boolean): void {
    const total = this.totals.get(phase) ?? { count: 0, ms: 0 };
    total.count += 1;
    total.ms += ms;
    this.totals.set(phase, total);
    if (outermost) {
      this.outermostMs += ms;
    }
  }
}

/**
 * Wraps the method `name` of `target` (a prototype) so each call is one call of `phase` on `clock`, after `onCall`. Gives
 * the function that puts the method back. A method that isn't there is said in the output, and its time falls into other.
 */
function wrapMethod(target: object, name: string, clock: PhaseClock, phase: string, onCall: () => void = () => undefined): () => void {
  const original: unknown = Reflect.get(target, name);
  if (typeof original !== 'function') {
    console.log(`      (no ${name} to time: its time falls into other)`);
    return () => undefined;
  }
  const wrapped = function (this: unknown, ...args: unknown[]): Promise<unknown> {
    onCall();
    return clock.time(phase, async () => {
      const result: unknown = Reflect.apply(original, this, args);
      return await (result as Promise<unknown>);
    });
  };
  Reflect.set(target, name, wrapped);
  return () => {
    Reflect.set(target, name, original);
  };
}

/** The phase of the twin lookups as a whole; its sub-steps print right under it. */
const TWIN_PHASE = 'twin lookups (plainTwinOf)';

/**
 * What runs inside `ArchiveStore.plainTwinOf`, while one runs: its calls are made one at a time (each awaited before the
 * next), so a call that starts while `depth` is above 0 is one of its own steps. A save running at the same time (the
 * interleaved case) could add a stat or two to these counts.
 */
class TwinScope {
  depth = 0;
  /** Lookups whose stat found a file at the twin path. */
  foundFile = 0;
  /** Lookups that gave back a twin. */
  returned = 0;
  /** `realpath` and `lstat` calls on node's file system under the lookups (the walks of the boundary guard). */
  realpathCalls = 0;
  realpathMisses = 0;
  lstatCalls = 0;

  get inside(): boolean {
    return this.depth > 0;
  }
}

/** Like `wrapMethod`, but only a call made inside a twin lookup is timed, as the sub-step `phase` of `TWIN_PHASE`. */
function wrapInTwin(target: object, name: string, clock: PhaseClock, phase: string, scope: TwinScope, onResult: (args: unknown[], result: unknown) => void = () => undefined): () => void {
  const original: unknown = Reflect.get(target, name);
  if (typeof original !== 'function') {
    console.log(`      (no ${name} to time inside the twin lookups)`);
    return () => undefined;
  }
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    if (!scope.inside) {
      return Reflect.apply(original, this, args);
    }
    return clock.time(`${TWIN_PHASE} / ${phase}`, async () => {
      const result: unknown = await (Reflect.apply(original, this, args) as Promise<unknown>);
      onResult(args, result);
      return result;
    });
  };
  Reflect.set(target, name, wrapped);
  return () => {
    Reflect.set(target, name, original);
  };
}

/** Replaces the function `name` of `owner` (a module or node's `fs.promises`) by `replacement(original)`; gives the undo. */
function patchFunction(owner: object, name: string, replacement: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown): () => void {
  const original: unknown = Reflect.get(owner, name);
  if (typeof original !== 'function') {
    console.log(`      (no ${name} to patch)`);
    return () => undefined;
  }
  const call = (...args: unknown[]): unknown => Reflect.apply(original, owner, args);
  Reflect.set(owner, name, replacement(call));
  return () => {
    Reflect.set(owner, name, original);
  };
}

/**
 * Times `ArchiveStore.plainTwinOf` as `TWIN_PHASE`, as before, and splits it into its steps: the config's
 * `mayWriteArchives` (timed where the core is built), the stat of the twin path through the store's file port (the core's
 * `BoundaryFileSystem`: its boundary check `refusal`, the real path walk under it, and the node stat under that), the read
 * (`readMeasured`), `hasBytes`, `archivedMetaOf` and `plainLabelOf` (whose sidecar stat is counted apart). Counts the
 * lookups that found a file at the twin path and those that gave back a twin. Gives the function that undoes it all.
 */
function timeTwinLookups(clock: PhaseClock, scope: TwinScope): () => void {
  const restores: (() => void)[] = [];
  const original: unknown = Reflect.get(ArchiveStore.prototype, 'plainTwinOf');
  if (typeof original !== 'function') {
    console.log('      (no plainTwinOf to time: its time falls into other)');
  } else {
    Reflect.set(ArchiveStore.prototype, 'plainTwinOf', function (this: unknown, ...args: unknown[]): Promise<unknown> {
      return clock.time(TWIN_PHASE, async () => {
        scope.depth += 1;
        try {
          const result: unknown = await (Reflect.apply(original, this, args) as Promise<unknown>);
          if (result !== undefined) {
            scope.returned += 1;
          }
          return result;
        } finally {
          scope.depth -= 1;
        }
      });
    });
    restores.push(() => Reflect.set(ArchiveStore.prototype, 'plainTwinOf', original));
  }
  const isSidecar = (args: unknown[]): boolean => typeof args[0] === 'string' && args[0].endsWith('.meta.json');
  // The store's `fs` is the core's boundary guard; its stat checks the path, then stats it through the port below.
  const guardStat: unknown = Reflect.get(BoundaryFileSystem.prototype, 'stat');
  if (typeof guardStat === 'function') {
    Reflect.set(BoundaryFileSystem.prototype, 'stat', function (this: unknown, ...args: unknown[]): unknown {
      if (!scope.inside) {
        return Reflect.apply(guardStat, this, args);
      }
      const phase = isSidecar(args) ? '7 sidecar stat in plainLabelOf (BoundaryFileSystem.stat)' : '2 twin path stat (BoundaryFileSystem.stat: guard and stat)';
      return clock.time(`${TWIN_PHASE} / ${phase}`, async () => {
        const result = (await (Reflect.apply(guardStat, this, args) as Promise<EntryStat | undefined>));
        if (!isSidecar(args) && result?.type === 'file') {
          scope.foundFile += 1;
        }
        return result;
      });
    });
    restores.push(() => Reflect.set(BoundaryFileSystem.prototype, 'stat', guardStat));
  }
  restores.push(
    wrapInTwin(BoundaryFileSystem.prototype, 'refusal', clock, '2a boundary check (BoundaryFileSystem.refusal, both stats)', scope),
    wrapInTwin(NodeFileSystem.prototype, 'realPath', clock, '2b real path walk under the guard (NodeFileSystem.realPath)', scope),
    wrapInTwin(NodeFileSystem.prototype, 'stat', clock, '2c node stat under the guard (NodeFileSystem.stat, both stats)', scope),
    wrapInTwin(ArchiveStore.prototype, 'hasBytes', clock, '4 hasBytes', scope),
    wrapInTwin(ArchiveStore.prototype, 'archivedMetaOf', clock, '5 archivedMetaOf', scope),
    wrapInTwin(ArchiveStore.prototype, 'plainLabelOf', clock, '6 plainLabelOf', scope),
    patchFunction(fileBytes, 'readMeasured', (read) => (...args) => (scope.inside ? clock.time(`${TWIN_PHASE} / 3 read (readMeasured)`, async () => await (read(...args) as Promise<unknown>)) : read(...args))),
    // The node calls under the real path walk: how many each lookup makes shows whether the guard walks up parent folders.
    patchFunction(fs.promises, 'realpath', (realpath) => (...args) => {
      if (!scope.inside) {
        return realpath(...args);
      }
      scope.realpathCalls += 1;
      return (realpath(...args) as Promise<unknown>).catch((error: unknown) => {
        scope.realpathMisses += 1;
        throw error;
      });
    }),
    patchFunction(fs.promises, 'lstat', (lstat) => (...args) => {
      if (scope.inside) {
        scope.lstatCalls += 1;
      }
      return lstat(...args);
    }),
  );
  return () => {
    restores.reverse().forEach((restore) => restore());
  };
}

/** Prints the counts of the twin lookups. */
function printTwinCounts(clock: PhaseClock, scope: TwinScope): void {
  const lookups = clock.count(TWIN_PHASE);
  console.log(
    `        twin lookup counts: ${lookups} lookup(s), ${scope.foundFile} found a file at the twin path, ${scope.returned} gave back a twin; ` +
      `node realpath ${scope.realpathCalls} call(s) (${scope.realpathMisses} missing), lstat ${scope.lstatCalls} call(s) under them`,
  );
}

/**
 * The core's file port, counting calls, timing the stats, renames and deletes of version files under `root` that run
 * outside every other phase (the plain removals), and noting each rename or delete of one as a plain removal.
 */
class RemovalRecorder extends CountingFileSystem {
  /** Where the realPath calls go while a Purge is tallied. */
  walks: WalkTally | undefined;

  constructor(
    inner: HistoryFileSystem,
    private readonly root: string,
    private readonly sides: RemovalSide[],
    private readonly clock: PhaseClock,
    private readonly onRemoval: () => void,
  ) {
    super(inner);
  }

  override stat(filePath: string): Promise<EntryStat | undefined> {
    return this.timed('stat', filePath, () => super.stat(filePath));
  }

  override realPath(somePath: string): Promise<string> {
    const walks = this.walks;
    if (walks === undefined) {
      return super.realPath(somePath);
    }
    const start = performance.now();
    return super.realPath(somePath).finally(() => walks.portRealPath(performance.now() - start));
  }

  override rename(from: string, to: string, overwrite?: boolean): Promise<void> {
    this.note(from);
    return this.timed('rename', from, () => super.rename(from, to, overwrite));
  }

  override deleteFile(filePath: string): Promise<void> {
    this.note(filePath);
    return this.timed('deleteFile', filePath, () => super.deleteFile(filePath));
  }

  private isVersion(filePath: string): boolean {
    return filePath.startsWith(this.root + path.sep) && !filePath.includes('.zip') && VERSION_NAME.test(path.basename(filePath));
  }

  private timed<T>(op: string, filePath: string, run: () => Promise<T>): Promise<T> {
    return this.isVersion(filePath) && this.clock.idle ? this.clock.time(`plain ${op}`, run) : run();
  }

  private note(filePath: string): void {
    if (this.isVersion(filePath)) {
      this.sides.push('plain');
      this.onRemoval();
    }
  }
}

/** How many runs of one container `sides` holds: the batches of a trim, one container each. */
function runsOf(sides: readonly RemovalSide[]): number {
  return sides.filter((side, index) => index === 0 || sides[index - 1] !== side).length;
}

/** The time of the version at `slot`, counting archived and plain versions together in time order. */
function slotTime(slot: number): number {
  return SEED_START + slot * 1000;
}

/** The year and month (1-based) of the `index`-th month archive: April 2025 for the first, November 2026 for the 20th. */
function monthOf(index: number): { readonly year: number; readonly month: number } {
  const months = 2025 * 12 + 3 + index;
  return { year: Math.floor(months / 12), month: (months % 12) + 1 };
}

describe('Size trim benchmark: a trim of at least 20 batches (run by hand)', function () {
  this.timeout(600000);
  let dir = '';
  let project: ProjectInfo = { name: 'alpha', root: '' };

  before(() => {
    dir = makeTempDir('hk-size-trim-bench-');
    project = { name: 'alpha', root: path.join(dir, 'alpha') };
    const root = path.join(project.root, '.history');
    fs.mkdirSync(root, { recursive: true });
    const label = sidecarText({ kind: 'checkpoint', note: 'bench' });
    const perArchive = ZIP_VERSIONS / MONTH_ARCHIVES;
    let plain = 0;
    for (let archive = 0; archive < MONTH_ARCHIVES; archive++) {
      const { year, month } = monthOf(archive);
      // One a minute from the first of the month: the archived versions and, after every tenth, a plain one.
      const start = localTime(year, month, 1, 0, 0, 0);
      const items: ZipItem[] = [];
      let slot = 0;
      for (let index = 0; index < perArchive; index++) {
        const entry = archive * perArchive + index;
        const name = `pkg-${entry % 40}/mod-${entry % 7}/file-${entry % 2500}_${timestampOf(start + slot * 60_000)}.ts`;
        slot += 1;
        items.push({ name, data: smallContent() });
        if (entry % SIDECAR_EVERY === 0) {
          items.push({ name: `${name}.meta.json`, data: label });
        }
        if ((index + 1) % (perArchive / PLAIN_PER_MONTH) === 0) {
          const folder = path.join(root, `plain-${plain % 25}`, `sub-${plain % 4}`);
          fs.mkdirSync(folder, { recursive: true });
          const versionPath = path.join(folder, `note-${plain % 300}_${timestampOf(start + slot * 60_000)}.md`);
          slot += 1;
          fs.writeFileSync(versionPath, smallContent());
          if (plain % SIDECAR_EVERY === 0) {
            fs.writeFileSync(`${versionPath}.meta.json`, label);
          }
          plain += 1;
        }
      }
      fs.writeFileSync(path.join(root, `history-${year}-${String(month).padStart(2, '0')}.zip`), zipBytes(items));
    }
    console.log(`      machine: ${process.arch}, ${os.cpus()[0]?.model ?? 'unknown cpu'}, node ${process.version}, ${process.platform}`);
  });

  after(() => {
    removeTempDir(dir);
  });

  it(`purges ${ZIP_VERSIONS} archived versions in ${MONTH_ARCHIVES} month archives and ${PLAIN_VERSIONS} plain ones down to 4 % of the root, in at least ${MIN_BATCHES} batches`, async () => {
    // A target under every month but the last: the trim takes from all 20 archives and from the plain files.
    const { batches } = await timedPurge('purge', dir, project, (liveBytes) => Math.floor(liveBytes * 0.04));
    assert.ok(batches >= MIN_BATCHES, `the trim took ${batches} batch(es), fewer than ${MIN_BATCHES}`);
  });
});

/** What one timed Purge of `timedPurge` did. */
interface PurgeRun {
  readonly purged: number;
  readonly batches: number;
  readonly measures: number;
}

/** What `timedPurge` does besides the Purge. */
interface PurgeOptions {
  /**
   * Start a save of another file (`src/other.ts`) as soon as the trim's first batch begins (its first plain removal or
   * archive removal), and print how long it took to return with its version on disk, how much of the Purge was left when
   * it was asked for, and the same save's time afterwards with no trim running.
   */
  readonly saveDuringTrim?: boolean;
}

/** A save asked for during the trim: when, how far the trim had come, and its result once it returned. */
interface SaveDuringTrim {
  readonly askedAt: number;
  readonly batchesBefore: number;
  readonly done: Promise<{ readonly ms: number; readonly onDisk: boolean }>;
}

/**
 * Purges the root of `project` on a fresh core whose limit `limitOf` gives from the root's live bytes, and prints the
 * time it took, the versions it removed, the batches it removed them in (runs of removals in one container: plain files,
 * or one month archive) and where the time went, by phase (`PhaseClock`). Archiving is off, so the Purge only trims.
 */
async function timedPurge(label: string, dir: string, project: ProjectInfo, limitOf: (liveBytes: number) => number, options: PurgeOptions = {}): Promise<PurgeRun> {
  const root = path.join(project.root, '.history');
  const other = path.join(project.root, 'src', 'other.ts');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  const sides: RemovalSide[] = [];
  const clock = new PhaseClock();
  const twinScope = new TwinScope();
  let purging = false;
  let duringTrim: SaveDuringTrim | undefined;
  let benchNow = SAVE_START;
  /** A save of `other` with new content: its time to return and whether its version is on disk. */
  const saveOther = async (): Promise<{ readonly ms: number; readonly onDisk: boolean }> => {
    const content = smallContent();
    fs.writeFileSync(other, content);
    const start = performance.now();
    const outcome = await core.saveVersion(other, { kind: 'save', content });
    return { ms: performance.now() - start, onDisk: outcome.saved && fs.existsSync(outcome.version.versionPath) };
  };
  const firstBatchBegins = (): void => {
    if (options.saveDuringTrim === true && purging && duringTrim === undefined) {
      duringTrim = { askedAt: performance.now(), batchesBefore: runsOf(sides), done: saveOther() };
    }
  };
  const files = new RemovalRecorder(new NodeFileSystem(), root, sides, clock, firstBatchBegins);
  const archiveFiles = new HookedFiles(new NodeArchiveFiles());
  archiveFiles.before = (op, filePath) => {
    const name = ARCHIVE_NAME.exec(path.basename(filePath))?.[0];
    if (ZIP_WRITE_OPS.has(op) && filePath.startsWith(root + path.sep) && name !== undefined && name !== SIZE_LOCK_ARCHIVE) {
      sides.push(name);
    }
  };
  // Every size measure and every pick go through these exports, and the listing, archive removals and compactions
  // through these methods: timed here, and put back after the run.
  const sizeModule = historySize as { measureRootSizes: typeof historySize.measureRootSizes };
  const measure = sizeModule.measureRootSizes;
  sizeModule.measureRootSizes = (...args) => clock.time('size measures', () => measure(...args));
  const trimModule = sizeTrim as { selectSizeTrim: typeof sizeTrim.selectSizeTrim };
  const pick = trimModule.selectSizeTrim;
  trimModule.selectSizeTrim = (...args) => clock.timeSync('pick', () => pick(...args));
  const restores = [
    wrapMethod(HistoryCore.prototype, 'versionGroups', clock, 'version groups (versionGroups: Purge age and count step, and inside the size listing)'),
    wrapMethod(HistoryCore.prototype, 'shownVersions', clock, 'version merging (shownVersions, in both listings)'),
    wrapMethod(HistoryCore.prototype, 'sizedFilesOf', clock, 'size trim listing (sizedFilesOf)'),
    wrapMethod(ArchiveStore.prototype, 'removeEntries', clock, 'archive removals (removeEntries)', firstBatchBegins),
    timeTwinLookups(clock, twinScope),
    wrapMethod(HistoryCore.prototype, 'twinsAtOtherPlaces', clock, 'twin lookups (twinsAtOtherPlaces)'),
    wrapMethod(HistoryCore.prototype, 'pruneEmptyFolders', clock, 'folder pruning (pruneEmptyFolders)'),
    wrapMethod(ArchiveStore.prototype, 'compact', clock, 'compaction'),
  ];
  // The guard's calls and the real path walks under them, by phase, while the Purge runs (installed last, so it wraps the
  // twin lookup's own wrap of the guard's stat; the restores run in reverse).
  const walks = new WalkTally(root);
  restores.push(tallyGuardCalls(() => (purging ? walks : undefined)));
  let limitMB = 0;
  const core = new HistoryCore({
    fs: files,
    path,
    projects: () => [project],
    settings: () => ({
      ...defaultStoreSettings(),
      mergeWindow: 0,
      storageMode: 'project',
      storageArchive: 'off',
      daysLimit: 0,
      maxVersionsPerFile: 0,
      storageMaxSizeMB: limitMB,
      storageTrimOrder: 'oldestVersions',
    }),
    home: os.homedir(),
    fallbackFolder: path.join(dir, 'global-storage', 'history'),
    now: () => benchNow,
    log,
    notify: () => undefined,
    archive: {
      files: archiveFiles,
      host: nodeArchiveHost(),
      // Timed only when a twin lookup asks: step 1 of the lookup.
      mayWriteArchives: () => (twinScope.inside ? clock.timeSync(`${TWIN_PHASE} / 1 mayWriteArchives (config)`, () => true) : true),
    },
  });
  try {
    const { liveBytes } = await core.measureProject(project);
    limitMB = limitOf(liveBytes) / (1024 * 1024);
    clock.reset();
    // Printed even when no lookup runs, so a run without them shows 0.
    clock.declare(TWIN_PHASE);
    twinScope.foundFile = 0;
    twinScope.returned = 0;
    twinScope.realpathCalls = 0;
    twinScope.realpathMisses = 0;
    twinScope.lstatCalls = 0;
    sides.length = 0;
    files.walks = walks;
    purging = true;
    const start = performance.now();
    const purged = await core.purge();
    const taken = performance.now() - start;
    purging = false;
    files.walks = undefined;
    const batches = runsOf(sides);
    const measures = clock.count('size measures');
    console.log(`      ${label}: ${taken.toFixed(1)} ms, ${purged} version(s) removed in ${batches} batch(es), ${measures} size measure(s)`);
    clock.print(taken);
    printTwinCounts(clock, twinScope);
    walks.print();
    if (options.saveDuringTrim === true) {
      await printSaves(duringTrim, start + taken, batches, async () => {
        await core.whenIdle();
        // A second later by the store's clock, so the save gets a version of its own.
        benchNow += 1000;
        return saveOther();
      });
    }
    await core.whenIdle();
    return { purged, batches, measures };
  } finally {
    sizeModule.measureRootSizes = measure;
    trimModule.selectSizeTrim = pick;
    restores.reverse().forEach((restore) => restore());
    core.dispose();
  }
}

/** Prints the save asked for during the trim, then runs and prints `baseline`, the same save with no trim running. */
async function printSaves(
  duringTrim: SaveDuringTrim | undefined,
  purgeEnd: number,
  batches: number,
  baseline: () => Promise<{ readonly ms: number; readonly onDisk: boolean }>,
): Promise<void> {
  if (duringTrim === undefined) {
    console.log('      save during the trim: never asked for (no batch began)');
  } else {
    const result = await duringTrim.done;
    console.log(
      `      save during the trim: asked for with ${(purgeEnd - duringTrim.askedAt).toFixed(1)} ms of the Purge left, after ${duringTrim.batchesBefore} of ${batches} batch(es); ` +
        `returned in ${result.ms.toFixed(1)} ms, version on disk: ${result.onDisk ? 'yes' : 'NO'}`,
    );
  }
  const alone = await baseline();
  console.log(`      the same save with no trim running: ${alone.ms.toFixed(1)} ms, version on disk: ${alone.onDisk ? 'yes' : 'NO'}`);
}

// The interleaved case (review of the batch loop, S3): the root holds the same 20,000 archived and 2,000 plain versions,
// but only its oldest `picks` versions may go. They alternate one by one between the zip and plain files, by time, days
// before the bench clock. Every other version is named within the last minute of the bench clock, in the recent-save
// grace, so no trim takes it. Under a limit of half the root, Purge takes exactly the `picks` old versions, each a batch
// of its own. (A limit set from the bytes of the picks can't do it for a few picks: a trim only starts over the limit
// and then frees at least the 5 % down to its target, far more than 20 small versions.) It runs at MIN_BATCHES picks and
// at 2,000, each on a fresh root, prints the time and the size measures of each, and asserts only the count removed.

/** Bytes of every version in the interleaved root. */
const INTERLEAVED_CONTENT = 128;
/** The picks of the larger interleaved Purge. */
const MANY_PICKS = 2000;
/** The young versions are named this many seconds before the bench clock, and up to YOUNG_SPREAD more. */
const YOUNG_AGE_S = 5;
/** Seconds the young versions' names spread over, all within the recent-save grace. */
const YOUNG_SPREAD = 50;

/** The interleaved root of one run. */
interface InterleavedRoot {
  readonly dir: string;
  readonly project: ProjectInfo;
}

/** The timestamp of the `index`-th young version: within the last minute of the bench clock. */
function youngTimestamp(index: number): string {
  return timestampOf(SAVE_START - (YOUNG_AGE_S + (index % YOUNG_SPREAD)) * 1000);
}

/** Builds, in a fresh temp folder, a root whose only versions a trim may take are its `picks` oldest, interleaved. */
function interleavedRoot(picks: number): InterleavedRoot {
  const dir = makeTempDir('hk-size-trim-interleaved-');
  const project: ProjectInfo = { name: 'alpha', root: path.join(dir, 'alpha') };
  const root = path.join(project.root, '.history');
  const zipPath = path.join(root, 'history-2026-12.zip');
  fs.mkdirSync(root, { recursive: true });
  const items: ZipItem[] = [];
  const oldPairs = picks / 2;
  let slot = 0;
  for (let index = 0; index < oldPairs; index++) {
    items.push({ name: `pkg-${index % 40}/file-${index % 2500}_${timestampOf(slotTime(slot))}.ts`, data: randomBytes(INTERLEAVED_CONTENT) });
    slot += 1;
    const folder = path.join(root, `plain-${index % 25}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `note-${index % 300}_${timestampOf(slotTime(slot))}.md`), randomBytes(INTERLEAVED_CONTENT));
    slot += 1;
  }
  // Unique file names, so young versions that share a second never share a name.
  for (let index = 0; index < ZIP_VERSIONS - oldPairs; index++) {
    items.push({ name: `young-${index % 40}/file-${index}_${youngTimestamp(index)}.ts`, data: randomBytes(INTERLEAVED_CONTENT) });
  }
  for (let index = 0; index < PLAIN_VERSIONS - oldPairs; index++) {
    const folder = path.join(root, `young-plain-${index % 25}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `note-${index}_${youngTimestamp(index)}.md`), randomBytes(INTERLEAVED_CONTENT));
  }
  fs.writeFileSync(zipPath, zipBytes(items));
  return { dir, project };
}

describe('Size trim benchmark: plain and archived picks alternating by time (run by hand)', function () {
  this.timeout(600000);

  for (const picks of [MIN_BATCHES, MANY_PICKS]) {
    it(`purges ${picks} picks that alternate between plain files and the zip, and prints the time and the size measures`, async () => {
      const built = interleavedRoot(picks);
      try {
        // At 2,000 picks, a save of another file is asked for as soon as the first batch begins.
        const run = await timedPurge(`interleaved purge of ${picks} picks`, built.dir, built.project, (liveBytes) => Math.floor(liveBytes / 2), {
          saveDuringTrim: picks === MANY_PICKS,
        });
        assert.equal(run.purged, picks, `the scene let the Purge take ${run.purged} version(s), not the ${picks} old ones`);
      } finally {
        removeTempDir(built.dir);
      }
    });
  }
});

// The save's own count retention (review of 882c7d7, OT): one file with RETENTION_ARCHIVED versions in November's zip and no
// plain copies of them, in two roots of their own. In one, maxVersionsPerFile is one under that, so each save drops one
// archived version (two the first time); in the other it is 0 and drops nothing. The saves of the two run interleaved per
// round (dropping, keeping, keeping, dropping), each on one warm core for the whole case, with archiving off so the saves
// write plain versions. It prints the median and p95 of each kind of save, and per save the plain twin lookups
// (`ArchiveStore.plainTwinOf`) and the real path lookups through the core's file port (the boundary guard resolving paths),
// counted from the save's call until the core is idle. It asserts only that the dropping saves dropped and the others didn't.

/** Archived versions of the one file in each retention root. */
const RETENTION_ARCHIVED = 100;
/** Each retention root's month zip. */
const RETENTION_ZIP = 'history-2026-11.zip';

/** The core's file port, counting calls and, apart, its real path lookups: the boundary guard's. */
class RealPathCounter extends CountingFileSystem {
  realPaths = 0;

  override realPath(somePath: string): Promise<string> {
    this.realPaths += 1;
    return super.realPath(somePath);
  }
}

/** One root of the retention case, its core and what its timed saves did. */
interface RetentionSide {
  readonly label: string;
  readonly core: HistoryCore;
  readonly files: RealPathCounter;
  readonly source: string;
  readonly times: number[];
  saves: number;
  purged: number;
  twinLookups: number;
  realPaths: number;
}

describe('Save benchmark: the count retention of a file with 100 archived versions (run by hand)', function () {
  this.timeout(600000);
  let dir = '';
  let benchNow = SAVE_START;
  let twinCalls = 0;
  let restoreTwins: () => void = () => undefined;
  const sides: RetentionSide[] = [];

  /** A root of its own with the one file's RETENTION_ARCHIVED versions in November's zip, and a warm core over it. */
  function retentionSide(label: string, maxVersionsPerFile: number): RetentionSide {
    const project: ProjectInfo = { name: label, root: path.join(dir, label) };
    const root = path.join(project.root, '.history');
    const source = path.join(project.root, 'src', 'main.ts');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const start = localTime(2026, 11, 1, 0, 0, 0);
    const items: ZipItem[] = Array.from({ length: RETENTION_ARCHIVED }, (_, index) => ({
      name: `src/main_${timestampOf(start + index * 60_000)}.ts`,
      data: smallContent(),
    }));
    fs.writeFileSync(path.join(root, RETENTION_ZIP), zipBytes(items));
    const files = new RealPathCounter(new NodeFileSystem());
    const core = new HistoryCore({
      fs: files,
      path,
      projects: () => [project],
      settings: () => ({
        ...defaultStoreSettings(),
        mergeWindow: 0,
        storageMode: 'project',
        storageArchive: 'off',
        daysLimit: 0,
        maxVersionsPerFile,
        storageMaxSizeMB: 0,
      }),
      home: os.homedir(),
      fallbackFolder: path.join(dir, 'global-storage', 'history'),
      now: () => benchNow,
      log,
      notify: () => undefined,
      archive: { files: new NodeArchiveFiles(), host: nodeArchiveHost(), mayWriteArchives: () => true },
    });
    return { label, core, files, source, times: [], saves: 0, purged: 0, twinLookups: 0, realPaths: 0 };
  }

  /** One save on `side` with new content at the next second; timed and counted unless `warmup`. */
  async function retentionSave(side: RetentionSide, warmup: boolean): Promise<void> {
    benchNow += 1000;
    const content = smallContent();
    fs.writeFileSync(side.source, content);
    (globalThis as { gc?: () => void }).gc?.();
    const twinsBefore = twinCalls;
    const realPathsBefore = side.files.realPaths;
    const start = performance.now();
    const outcome = await side.core.saveVersion(side.source, { kind: 'save', content });
    const taken = performance.now() - start;
    await side.core.whenIdle();
    if (!outcome.saved) {
      throw new Error(`the benchmark save was not written: ${outcome.reason}`);
    }
    if (!warmup) {
      side.times.push(taken);
      side.saves += 1;
      side.purged += outcome.purged;
      side.twinLookups += twinCalls - twinsBefore;
      side.realPaths += side.files.realPaths - realPathsBefore;
    }
  }

  before(() => {
    dir = makeTempDir('hk-retention-bench-');
    const original: unknown = Reflect.get(ArchiveStore.prototype, 'plainTwinOf');
    if (typeof original === 'function') {
      Reflect.set(ArchiveStore.prototype, 'plainTwinOf', function (this: unknown, ...args: unknown[]): unknown {
        twinCalls += 1;
        return Reflect.apply(original, this, args);
      });
      restoreTwins = () => Reflect.set(ArchiveStore.prototype, 'plainTwinOf', original);
    } else {
      console.log('      (no plainTwinOf to count)');
    }
    sides.push(retentionSide('dropping', RETENTION_ARCHIVED - 1), retentionSide('keeping', 0));
    console.log(`      machine: ${process.arch}, ${os.cpus()[0]?.model ?? 'unknown cpu'}, node ${process.version}, ${process.platform}`);
  });

  after(() => {
    restoreTwins();
    sides.forEach((side) => side.core.dispose());
    sides.length = 0;
    removeTempDir(dir);
  });

  it(`saves a file with ${RETENTION_ARCHIVED} archived versions, with maxVersionsPerFile ${RETENTION_ARCHIVED - 1} and 0, interleaved`, async () => {
    const [dropping, keeping] = sides;
    assert.ok(dropping !== undefined && keeping !== undefined, 'setup: the two roots were not built');
    for (let round = -WARMUPS; round < ROUNDS; round++) {
      const warmup = round < 0;
      await retentionSave(dropping, warmup);
      await retentionSave(keeping, warmup);
      await retentionSave(keeping, warmup);
      await retentionSave(dropping, warmup);
    }
    for (const side of [dropping, keeping]) {
      report(`save, ${side.label === 'dropping' ? `maxVersionsPerFile ${RETENTION_ARCHIVED - 1} (drops one)` : 'maxVersionsPerFile 0 (drops nothing)'}`, side.times);
      console.log(
        `        per save: ${(side.purged / side.saves).toFixed(2)} version(s) dropped, ${(side.twinLookups / side.saves).toFixed(1)} plain twin lookup(s), ` +
          `${(side.realPaths / side.saves).toFixed(1)} real path lookup(s) through the file port`,
      );
    }
    assert.ok(dropping.purged >= dropping.saves, `the dropping saves dropped ${dropping.purged} version(s) in ${dropping.saves} saves`);
    assert.equal(keeping.purged, 0, `the keeping saves dropped ${keeping.purged} version(s)`);
  });
});
