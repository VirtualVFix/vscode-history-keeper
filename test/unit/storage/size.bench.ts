// A benchmark of the size check on a real storage root. Not a test: the suite's `*.test.js` glob doesn't match this file.
// Run it in Docker, after a build:
//   run-tests.sh bash -c 'npm run compile && npx mocha out/test/unit/storage/size.bench.js'
// The root holds one monthly zip of 20,000 version entries (some with sidecar entries) and 2,000 plain versions in nested
// folders. It prints medians and 95th percentiles in milliseconds of the first measure of the root; and, with the default
// `storage.maxSizeMB` and with 0, of one save in it, of a second save asked for as soon as the first returned (while the
// measure the first set off runs), and of the wait for `whenIdle` after that second save. The disk cache is warm.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { HistoryCore, type StoreSettings } from '../../../src/core/storage/historyCore';
import type { ProjectInfo } from '../../../src/model';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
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
  function newCore(settings: Partial<StoreSettings> = {}): HistoryCore {
    return new HistoryCore({
      fs: new NodeFileSystem(),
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
    const start = performance.now();
    const outcome = await core.saveVersion(source, { kind: 'save', content });
    const taken = performance.now() - start;
    if (!outcome.saved) {
      throw new Error(`the benchmark save was not written: ${outcome.reason}`);
    }
    return taken;
  }

  /**
   * For each of WARMUPS untimed and ROUNDS timed rounds, on a fresh core: the time of a save, the time of a second save
   * asked for as soon as the first returned (while the size measure the first set off runs in the background), and the
   * wait for whenIdle after the second.
   */
  async function saveRounds(settings: Partial<StoreSettings>): Promise<{ readonly save: number[]; readonly second: number[]; readonly idle: number[] }> {
    const save: number[] = [];
    const second: number[] = [];
    const idle: number[] = [];
    for (let round = -WARMUPS; round < ROUNDS; round++) {
      const core = newCore(settings);
      try {
        const first = await timedSave(core);
        const next = await timedSave(core);
        const start = performance.now();
        await core.whenIdle();
        const waited = performance.now() - start;
        if (round >= 0) {
          save.push(first);
          second.push(next);
          idle.push(waited);
        }
      } finally {
        core.dispose();
      }
    }
    return { save, second, idle };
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

  it('saves one version in that root, with the default limit and with storage.maxSizeMB 0', async () => {
    const limited = await saveRounds({});
    const unlimited = await saveRounds({ storageMaxSizeMB: 0 });
    report('save, default limit (first save of a fresh core)', limited.save);
    report('save, storage.maxSizeMB 0', unlimited.save);
    report('second save right after the first, default limit (measure in the background)', limited.second);
    report('second save right after the first, storage.maxSizeMB 0', unlimited.second);
    report('whenIdle after the second save, default limit', limited.idle);
    report('whenIdle after the second save, storage.maxSizeMB 0', unlimited.idle);
  });
});
