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
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { EntryStat, HistoryFileSystem, ListedEntryType } from '../../../src/core/storage/fileSystem';
import { HistoryCore, type StoreSettings } from '../../../src/core/storage/historyCore';
import * as historySize from '../../../src/core/storage/historySize';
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

// A trim of many batches (audit round 2, HK-80's batch loop): the same 20,000 archived and 2,000 plain versions, but laid
// out in time as runs of ZIP_RUN archived versions followed by PLAIN_RUN plain ones, so the oldest versions alternate
// between the zip and plain files and a trim takes them in at least 20 batches. Purge trims the root one byte over its
// limit, and the bench prints the time it took, how many batches it removed in and how many size measures it ran. It
// asserts only that there were at least 20 batches.

/** Archived versions in a row before a run of plain ones, in time order. */
const ZIP_RUN = 50;
/** Plain versions in a row after a run of archived ones. */
const PLAIN_RUN = 5;
/** The batches a trim of one byte over the limit must take at least. */
const MIN_BATCHES = 20;

/** Which side a removal touched: a plain version file (or its sidecar), or the zip. */
type RemovalSide = 'plain' | 'zip';

/** The archive port operations that change the zip or a file next to it. */
const ZIP_WRITE_OPS: ReadonlySet<HookedOp> = new Set<HookedOp>(['openWrite', 'createExclusive', 'rename', 'link', 'unlink', 'write', 'truncate']);

/** The core's file port, counting calls and noting each delete or rename of a plain file under `root` as a plain removal. */
class RemovalRecorder extends CountingFileSystem {
  constructor(
    inner: HistoryFileSystem,
    private readonly root: string,
    private readonly sides: RemovalSide[],
  ) {
    super(inner);
  }

  override rename(from: string, to: string, overwrite?: boolean): Promise<void> {
    this.note(from);
    return super.rename(from, to, overwrite);
  }

  override deleteFile(filePath: string): Promise<void> {
    this.note(filePath);
    return super.deleteFile(filePath);
  }

  private note(filePath: string): void {
    if (filePath.startsWith(this.root + path.sep) && !filePath.includes('.zip')) {
      this.sides.push('plain');
    }
  }
}

/** How many runs of one side `sides` holds: the batches of a trim, one container each. */
function runsOf(sides: readonly RemovalSide[]): number {
  return sides.filter((side, index) => index === 0 || sides[index - 1] !== side).length;
}

/** The time of the version at `slot`, counting archived and plain versions together in time order. */
function slotTime(slot: number): number {
  return SEED_START + slot * 1000;
}

describe('Size trim benchmark: a trim of at least 20 batches (run by hand)', function () {
  this.timeout(600000);
  let dir = '';
  let project: ProjectInfo = { name: 'alpha', root: '' };
  let root = '';
  let zipPath = '';

  before(() => {
    dir = makeTempDir('hk-size-trim-bench-');
    project = { name: 'alpha', root: path.join(dir, 'alpha') };
    root = path.join(project.root, '.history');
    zipPath = path.join(root, 'history-2026-12.zip');
    fs.mkdirSync(root, { recursive: true });
    const label = sidecarText({ kind: 'checkpoint', note: 'bench' });
    const items: ZipItem[] = [];
    let plain = 0;
    let slot = 0;
    for (let index = 0; index < ZIP_VERSIONS; index++) {
      const name = `pkg-${index % 40}/mod-${index % 7}/file-${index % 2500}_${timestampOf(slotTime(slot))}.ts`;
      slot += 1;
      items.push({ name, data: smallContent() });
      if (index % SIDECAR_EVERY === 0) {
        items.push({ name: `${name}.meta.json`, data: label });
      }
      if ((index + 1) % ZIP_RUN === 0) {
        for (let run = 0; run < PLAIN_RUN && plain < PLAIN_VERSIONS; run++, plain++) {
          const folder = path.join(root, `plain-${plain % 25}`, `sub-${plain % 4}`);
          fs.mkdirSync(folder, { recursive: true });
          const versionPath = path.join(folder, `note-${plain % 300}_${timestampOf(slotTime(slot))}.md`);
          slot += 1;
          fs.writeFileSync(versionPath, smallContent());
          if (plain % SIDECAR_EVERY === 0) {
            fs.writeFileSync(`${versionPath}.meta.json`, label);
          }
        }
      }
    }
    fs.writeFileSync(zipPath, zipBytes(items));
    console.log(`      machine: ${process.arch}, ${os.cpus()[0]?.model ?? 'unknown cpu'}, node ${process.version}, ${process.platform}`);
  });

  after(() => {
    removeTempDir(dir);
  });

  it(`purges a root of ${ZIP_VERSIONS} archived and ${PLAIN_VERSIONS} plain versions one byte over its limit, in at least ${MIN_BATCHES} batches`, async () => {
    const { batches } = await timedPurge('purge', dir, project, zipPath, (liveBytes) => liveBytes - 1);
    assert.ok(batches >= MIN_BATCHES, `the trim took ${batches} batch(es), fewer than ${MIN_BATCHES}`);
  });
});

/** What one timed Purge of `timedPurge` did. */
interface PurgeRun {
  readonly purged: number;
  readonly batches: number;
  readonly measures: number;
}

/**
 * Purges the root of `project` on a fresh core whose limit `limitOf` gives from the root's live bytes, and prints the
 * time it took, the versions it removed, the batches it removed them in (runs of plain removals and of writes to
 * `zipPath`) and the size measures it ran.
 */
async function timedPurge(label: string, dir: string, project: ProjectInfo, zipPath: string, limitOf: (liveBytes: number) => number): Promise<PurgeRun> {
  const root = path.join(project.root, '.history');
  const sides: RemovalSide[] = [];
  const files = new RemovalRecorder(new NodeFileSystem(), root, sides);
  const archiveFiles = new HookedFiles(new NodeArchiveFiles());
  archiveFiles.before = (op, filePath) => {
    if (ZIP_WRITE_OPS.has(op) && filePath.startsWith(zipPath)) {
      sides.push('zip');
    }
  };
  // Every size measure goes through this export: counted here, and put back after the run.
  const sizeModule = historySize as { measureRootSizes: typeof historySize.measureRootSizes };
  const measure = sizeModule.measureRootSizes;
  let measures = 0;
  sizeModule.measureRootSizes = (...args) => {
    measures += 1;
    return measure(...args);
  };
  let limitMB = 0;
  const core = new HistoryCore({
    fs: files,
    path,
    projects: () => [project],
    settings: () => ({ ...defaultStoreSettings(), mergeWindow: 0, storageMode: 'project', daysLimit: 0, maxVersionsPerFile: 0, storageMaxSizeMB: limitMB, storageTrimOrder: 'oldestVersions' }),
    home: os.homedir(),
    fallbackFolder: path.join(dir, 'global-storage', 'history'),
    now: () => SAVE_START,
    log,
    notify: () => undefined,
    archive: { files: archiveFiles, host: nodeArchiveHost(), mayWriteArchives: () => true },
  });
  try {
    const { liveBytes } = await core.measureProject(project);
    limitMB = limitOf(liveBytes) / (1024 * 1024);
    measures = 0;
    sides.length = 0;
    const start = performance.now();
    const purged = await core.purge();
    const taken = performance.now() - start;
    const batches = runsOf(sides);
    console.log(`      ${label}: ${taken.toFixed(1)} ms, ${purged} version(s) removed in ${batches} batch(es), ${measures} size measure(s)`);
    return { purged, batches, measures };
  } finally {
    sizeModule.measureRootSizes = measure;
    core.dispose();
  }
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
  readonly zipPath: string;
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
  return { dir, project, zipPath };
}

describe('Size trim benchmark: plain and archived picks alternating by time (run by hand)', function () {
  this.timeout(600000);

  for (const picks of [MIN_BATCHES, MANY_PICKS]) {
    it(`purges ${picks} picks that alternate between plain files and the zip, and prints the time and the size measures`, async () => {
      const built = interleavedRoot(picks);
      try {
        const run = await timedPurge(`interleaved purge of ${picks} picks`, built.dir, built.project, built.zipPath, (liveBytes) => Math.floor(liveBytes / 2));
        assert.equal(run.purged, picks, `the scene let the Purge take ${run.purged} version(s), not the ${picks} old ones`);
      } finally {
        removeTempDir(built.dir);
      }
    });
  }
});
