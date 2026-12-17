// What HistoryCore reports to the metrics recorder, over the fake disk and fake timers: every write it makes (at once or
// at the end of a version window), a held write that keeps nothing, a write that throws, and a sweep check that looked
// at its folder. What a request itself was answered (deferred, unchanged) is the store's to report, so nothing counts
// twice. While the source gives no recorder, nothing is reported at all.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { HistoryEligibility, MetricsRecorder, MetricsSkipReason, SaveOutcome, SaveRequest } from '../../../src/contracts';
import { lockPathOf } from '../../../src/core/archive/names';
import { MetricsSwitch } from '../../../src/core/metrics/switch';
import { HistoryCore } from '../../../src/core/storage/historyCore';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import { FakeHost } from '../archive/memoryFiles';
import { FakeFileSystem, RecordingLog, type FsCall, type FsOperation } from './fakeFileSystem';
import { FakeTimers } from './fakeTimers';
import { waitFor, writePlain } from './intakeFakes';
import {
  ARCHIVE_HOST,
  FALLBACK,
  HOME,
  NOW,
  OTHER_PID,
  SECOND,
  STORE_PID,
  harness,
  plain,
  savedVersion,
  sidecarText,
  stamp,
  utf8,
  type ArchiveHarness,
  type Harness,
  type HarnessOptions,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
/** The window of the window tests, in seconds. */
const W = 5;

/** The version path of `main.ts` at NOW plus `seconds` (under a minute). */
function mainAt(seconds: number): string {
  return `${DIR}/main_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`;
}

/** What `versionWritten` is told. */
type WrittenEvent = Parameters<MetricsRecorder['versionWritten']>[0];

/** One call on the recorder. */
type RecorderCall =
  | { readonly method: 'now' }
  | { readonly method: 'versionWritten'; readonly event: WrittenEvent }
  | { readonly method: 'saveSkipped'; readonly reason: MetricsSkipReason; readonly held: boolean }
  | { readonly method: 'saveBlocked'; readonly block: Exclude<HistoryEligibility, 'allowed'> }
  | { readonly method: 'saveFailed'; readonly held: boolean }
  | { readonly method: 'lockWaited'; readonly ms: number }
  | { readonly method: 'archiveRewritten'; readonly ms: number }
  | { readonly method: 'purgeRan'; readonly ms: number; readonly deleted: number }
  | { readonly method: 'sweepRan'; readonly ms: number }
  | { readonly method: 'errorLogged' };

/** A recorder that keeps every call, in order. Its clock moves 5 ms on each `now`. */
class RecordingRecorder implements MetricsRecorder {
  readonly calls: RecorderCall[] = [];
  private clock = 1000;

  now(): number {
    this.calls.push({ method: 'now' });
    this.clock += 5;
    return this.clock;
  }
  versionWritten(event: WrittenEvent): void {
    this.calls.push({ method: 'versionWritten', event: { ...event } });
  }
  saveSkipped(reason: MetricsSkipReason, held: boolean): void {
    this.calls.push({ method: 'saveSkipped', reason, held });
  }
  saveBlocked(block: Exclude<HistoryEligibility, 'allowed'>): void {
    this.calls.push({ method: 'saveBlocked', block });
  }
  saveFailed(held: boolean): void {
    this.calls.push({ method: 'saveFailed', held });
  }
  lockWaited(ms: number): void {
    this.calls.push({ method: 'lockWaited', ms });
  }
  archiveRewritten(ms: number): void {
    this.calls.push({ method: 'archiveRewritten', ms });
  }
  purgeRan(ms: number, deleted: number): void {
    this.calls.push({ method: 'purgeRan', ms, deleted });
  }
  sweepRan(ms: number): void {
    this.calls.push({ method: 'sweepRan', ms });
  }
  errorLogged(): void {
    this.calls.push({ method: 'errorLogged' });
  }

  /** Every call but `now`, in order: what was reported. */
  reports(): RecorderCall[] {
    return this.calls.filter((call) => call.method !== 'now');
  }

  /** The events of every `versionWritten`, in order. */
  written(): WrittenEvent[] {
    return this.calls.flatMap((call) => (call.method === 'versionWritten' ? [call.event] : []));
  }

  /** The method names of every report, in order. */
  methods(): string[] {
    return this.reports().map((call) => call.method);
  }
}

/** A harness whose core reports to a recording recorder, always on. */
function metered(options: HarnessOptions = {}): { readonly h: Harness; readonly recorder: RecordingRecorder } {
  const recorder = new RecordingRecorder();
  return { h: harness({ ...options, metrics: () => recorder }), recorder };
}

/** A metered harness with the version window on. */
function windowed(): { readonly h: Harness; readonly recorder: RecordingRecorder } {
  return metered({ settings: { mergeWindow: W } });
}

/** Moves the clock to `at` (ms) and asks for a plain save of `main.ts` holding `text`, made at `at`. */
function request(h: Harness, at: number, text: string): ReturnType<Harness['core']['saveVersion']> {
  h.now = at;
  return h.core.saveVersion(SRC, { kind: 'save', content: utf8(text), time: at });
}

describe('HistoryCore metrics: a write at once', () => {
  it('reports an immediate save as one version written, not held', async () => {
    const { h, recorder } = metered();
    savedVersion(await request(h, NOW, 'abc'));
    assert.deepEqual(recorder.methods(), ['versionWritten']);
    const [event] = recorder.written();
    assert.ok(event);
    assert.deepEqual([event.kind, event.held, event.archived, event.purged], ['save', false, false, 0]);
  });

  it('reports the kind of the version it wrote', async () => {
    const { h, recorder } = metered();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('x'), note: 'before', force: true }));
    assert.deepEqual(
      recorder.written().map((event) => event.kind),
      ['checkpoint'],
    );
  });

  it('reports the length of the content it was given as the bytes', async () => {
    const { h, recorder } = metered();
    const content = utf8('héllo, wörld 日本');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    assert.deepEqual(
      recorder.written().map((event) => event.bytes),
      [content.byteLength],
    );
  });

  it('reports the bytes of the content, not the size of the file on disk after the write', async () => {
    // Another program grows the version the moment the core first looks at it once written: a size read from the disk
    // would differ from the content's length.
    const { h, recorder } = metered();
    const versionPath = mainAt(0);
    h.fs.onNext(
      'stat',
      (call) => call.path === versionPath && h.fs.isFile(versionPath),
      () => h.fs.writeOutside(versionPath, 'grown by another program to a much longer text'),
    );
    const content = utf8('twelve bytes');
    savedVersion(await request(h, NOW, 'twelve bytes'));
    assert.deepEqual(
      recorder.written().map((event) => event.bytes),
      [content.byteLength],
    );
  });

  it('reports 0 bytes for an empty content', async () => {
    const { h, recorder } = metered();
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: new Uint8Array(0) }));
    assert.deepEqual(
      recorder.written().map((event) => event.bytes),
      [0],
    );
  });

  it('measures a save without content by the file it kept', async () => {
    const { h, recorder } = metered();
    h.fs.writeOutside(SRC, 'on disk!');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.deepEqual(
      recorder.written().map((event) => event.bytes),
      [8],
    );
  });

  it('reports nothing for a request it answers itself without writing, as unchanged', async () => {
    const { h, recorder } = metered();
    savedVersion(await request(h, NOW, 'a'));
    const before = recorder.reports().length;
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'a')), { saved: false, reason: 'unchanged' });
    assert.deepEqual(recorder.reports().slice(before), []);
  });

  it('reports a save that throws as failed, not held, and still rejects', async () => {
    const { h, recorder } = metered();
    h.fs.failNext('rename', (call) => call.to === mainAt(0));
    await assert.rejects(request(h, NOW, 'a'));
    assert.deepEqual(recorder.reports(), [{ method: 'saveFailed', held: false }]);
  });
});

describe('HistoryCore metrics: the version window', () => {
  it('reports nothing for a plain request held inside an open window', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    const before = recorder.reports().length;
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND, 'b')), { saved: false, reason: 'deferred' });
    assert.deepEqual(recorder.reports().slice(before), []);
  });

  it("reports the held write at the window's end as a version written, held, with the held content's bytes", async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'held text');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'held text', 'setup: the held save was not written at the end');
    const events = recorder.written();
    assert.deepEqual(
      events.map((event) => [event.held, event.bytes]),
      [
        [false, 1],
        [true, utf8('held text').byteLength],
      ],
    );
  });

  it('reports a held write that keeps nothing as a held skip, with its reason', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'a');
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveSkipped', reason: 'unchanged', held: true }]);
  });

  // Was "reports a held write that settings took out meanwhile as a held skip" with `eligibilityChanged`: HK-69 counts it
  // under the setting that now keeps the file out, as the hooks count a save that setting stopped.
  it('HK-69: reports a held write that exclude took out meanwhile as blocked by exclude, not as eligibilityChanged', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, exclude: [...h.settings.exclude, '**/src/**'] };
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.isFile(mainAt(2)), false, 'setup: the held save was written though its file is excluded');
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveBlocked', block: 'exclude' }]);
  });

  it('HK-69: reports a held write whose history was turned off meanwhile as blocked by enabled', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, enabled: 'never' };
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.isFile(mainAt(2)), false, 'setup: the held save was written though history is off');
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveBlocked', block: 'enabled' }]);
  });

  it('reports a held write that throws as failed, held, and only logs it', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    h.fs.failNext('rename', (call) => call.to === mainAt(2));
    const before = recorder.reports().length;
    const errors = h.log.errors.length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveFailed', held: true }]);
    assert.equal(h.log.errors.length, errors + 1, JSON.stringify(h.log.errors));
  });

  it('reports the held write and then a checkpoint that ends the window, in that order', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    h.now = NOW + 3 * SECOND;
    savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('cp'), force: true, time: NOW + 3 * SECOND }));
    assert.deepEqual(
      recorder.written().map((event) => [event.kind, event.held]),
      [
        ['save', false],
        ['save', true],
        ['checkpoint', false],
      ],
    );
  });
});

describe('HistoryCore metrics: while off', () => {
  it('makes no call on the recorder once the source gives none: a save, a held write, a failure', async () => {
    const recorder = new RecordingRecorder();
    let on = true;
    const h = harness({ settings: { mergeWindow: W }, metrics: () => (on ? recorder : undefined) });
    savedVersion(await request(h, NOW - 30 * SECOND, 'before'));
    assert.ok(recorder.calls.length > 0, 'setup: the save while on reported nothing');
    on = false;
    const before = recorder.calls.length;
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'b', 'setup: the held save was not written at the end');
    h.fs.failNext('rename', (call) => call.to === mainAt(10));
    await assert.rejects(request(h, NOW + 10 * SECOND, 'c'));
    assert.deepEqual(recorder.calls.slice(before), []);
  });

  it('asks the source at each write: a window held while off is counted when it ends after metrics went on', async () => {
    const recorder = new RecordingRecorder();
    let on = false;
    const h = harness({ settings: { mergeWindow: W }, metrics: () => (on ? recorder : undefined) });
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    assert.deepEqual(recorder.calls, [], 'calls while off');
    on = true;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(
      recorder.written().map((event) => event.held),
      [true],
    );
  });
});

describe('HistoryCore metrics: sweep checks', () => {
  /** An agent checkpoint of `main.ts` a minute before NOW. */
  const AG = `${DIR}/main_20261204115900.ts`;
  const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

  function sweepRuns(recorder: RecordingRecorder): number {
    return recorder.calls.filter((call) => call.method === 'sweepRan').length;
  }

  function meteredArchive(): { readonly h: ArchiveHarness; readonly recorder: RecordingRecorder } {
    const recorder = new RecordingRecorder();
    return { h: harness({ archive: true, metrics: () => recorder }), recorder };
  }

  it('reports one sweep time for a check that looked at its folder', async () => {
    const { h, recorder } = meteredArchive();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG);
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await waitFor(() => !h.fs.isFile(AG), 'the checkpoint swept');
    await h.core.whenIdle();
    assert.equal(sweepRuns(recorder), 1);
  });

  it('reports no sweep time for a check whose file is gone when it runs', async () => {
    const { h, recorder } = meteredArchive();
    h.core.notePlainChange(AG, 'delete');
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await h.core.whenIdle();
    assert.equal(h.timers.pending(), 0, 'setup: the check never ran');
    assert.ok(
      h.fs.callsOf('stat').some((call) => call.path === AG),
      'setup: the check did not look for the file',
    );
    assert.equal(sweepRuns(recorder), 0);
  });

  it('reports no sweep time for a check that runs after archives were turned off', async () => {
    const { h, recorder } = meteredArchive();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG);
    h.settings = { ...h.settings, storageArchive: 'off' };
    await h.timers.advanceTo(NOW + 2 * SECOND);
    await h.core.whenIdle();
    assert.equal(h.timers.pending(), 0, 'setup: the check never ran');
    assert.equal(h.fs.text(AG), 'agent checkpoint', 'setup: the checkpoint was swept with archives off');
    assert.equal(sweepRuns(recorder), 0);
  });
});

// HK-65: measuring must not change the store's work. A request without content (a clean Checkpoint, Restore's safety
// copy of a file with no unsaved text, a capture) is read from the source inside the write queue; the size reported for
// it is the length of what was read, never a second look at the disk once the version is written.

/** Every operation of the fake disk's port, for a change that must land before whichever call comes next. */
const EVERY_OPERATION: readonly FsOperation[] = [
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
];

/** What the source file holds in the HK-65 scenarios: more than ASCII, so its bytes and its characters differ. */
const SOURCE_TEXT = 'source on disk: café ✓\n';

/** One run of an HK-65 scenario: every call the core made on the disk, its answers, and every file at the end. */
interface ScenarioRun {
  readonly calls: FsCall[];
  readonly outcomes: unknown[];
  readonly files: Record<string, string>;
}

/** What an HK-65 scenario asks the core; it answers the outcomes of its requests, in order. */
type Scenario = (h: Harness) => Promise<readonly SaveOutcome[]>;

/** A staged name's unique part: random on every write, so two runs can only be compared without it. */
const STAGED_UNIQUE = new RegExp(`\\.[A-Za-z0-9-]+${TEMP_SUFFIX.replace(/\./g, '\\.')}$`);

/** `call` with the unique part of any staged name in it replaced by a fixed one. */
function withoutUniqueParts(call: FsCall): FsCall {
  const fixed = (somePath: string): string => somePath.replace(STAGED_UNIQUE, `.<unique>${TEMP_SUFFIX}`);
  return { ...call, path: fixed(call.path), ...(call.to === undefined ? {} : { to: fixed(call.to) }) };
}

/**
 * Runs `scenario` on a fresh harness whose source holds `SOURCE_TEXT`, with metrics on (a recording recorder) or off (no
 * source). With no size limit: the size check runs in the background after a save, and its disk calls are not what this
 * compares.
 */
async function runScenario(metricsOn: boolean, scenario: Scenario, options: HarnessOptions = {}): Promise<ScenarioRun> {
  const recorder = new RecordingRecorder();
  const unlimited: HarnessOptions = { ...options, settings: { ...options.settings, storageMaxSizeMB: 0 } };
  const h = harness(metricsOn ? { ...unlimited, metrics: () => recorder } : unlimited);
  h.fs.writeOutside(SRC, SOURCE_TEXT);
  const outcomes = await scenario(h);
  return { calls: h.fs.calls.map(withoutUniqueParts), outcomes: outcomes.map((outcome) => plain(outcome)), files: h.fs.snapshot() };
}

/** A clean Checkpoint: the document has no unsaved text, so the request carries no content (as Save Checkpoint sends it). */
const cleanCheckpoint: Scenario = async (h) => [await h.core.saveVersion(SRC, { kind: 'checkpoint', force: true })];

/** Restore's safety copy of a file with no unsaved text: no content, and the version folder and eligibility Restore asked about. */
const safetyCopy: Scenario = async (h) => [
  await h.core.saveVersion(SRC, { kind: 'beforeRestore', force: true, versionDir: h.core.locate(SRC).versionDir, eligibility: 'allowed' }),
];

/** Two saves without content two seconds apart inside the version window (the second is held), then the window's end. */
const twoSavesInWindow: Scenario = async (h) => {
  h.now = NOW;
  const first = await h.core.saveVersion(SRC, { kind: 'save', time: NOW });
  h.fs.writeOutside(SRC, 'second save ✓\n');
  h.now = NOW + 2 * SECOND;
  const second = await h.core.saveVersion(SRC, { kind: 'save', time: NOW + 2 * SECOND });
  await h.timers.advanceTo(NOW + W * SECOND);
  return [first, second];
};

/** Has another program replace the version file at `versionPath` before the core's next disk call once that file exists. */
function replaceRightAfterWrite(h: Harness, versionPath: string): void {
  h.fs.onNext(
    EVERY_OPERATION,
    () => h.fs.isFile(versionPath),
    () => h.fs.writeOutside(versionPath, 'replaced by another program right after the write, and much longer than the source'),
  );
}

describe('HistoryCore metrics: measuring changes nothing the store does (HK-65)', () => {
  it('HK-65: makes the same disk calls with metrics on and off for a clean checkpoint without content', async () => {
    const off = await runScenario(false, cleanCheckpoint);
    const on = await runScenario(true, cleanCheckpoint);
    assert.deepEqual(on.calls, off.calls);
  });

  it('HK-65: answers a clean checkpoint without content the same with metrics on and off, and leaves the same files', async () => {
    const off = await runScenario(false, cleanCheckpoint);
    const on = await runScenario(true, cleanCheckpoint);
    assert.deepEqual({ outcomes: on.outcomes, files: on.files }, { outcomes: off.outcomes, files: off.files });
  });

  it("HK-65: makes the same disk calls with metrics on and off for Restore's safety copy without content", async () => {
    const off = await runScenario(false, safetyCopy);
    const on = await runScenario(true, safetyCopy);
    assert.deepEqual(on.calls, off.calls);
  });

  it("HK-65: answers Restore's safety copy without content the same with metrics on and off, and leaves the same files", async () => {
    const off = await runScenario(false, safetyCopy);
    const on = await runScenario(true, safetyCopy);
    assert.deepEqual({ outcomes: on.outcomes, files: on.files }, { outcomes: off.outcomes, files: off.files });
  });

  it('HK-65: makes the same disk calls with metrics on and off for two saves without content in one version window and its end', async () => {
    const off = await runScenario(false, twoSavesInWindow, { settings: { mergeWindow: W } });
    const on = await runScenario(true, twoSavesInWindow, { settings: { mergeWindow: W } });
    assert.deepEqual(on.calls, off.calls);
  });

  it('HK-65: writes the first save, holds the second and writes it at the end alike with metrics on and off', async () => {
    const off = await runScenario(false, twoSavesInWindow, { settings: { mergeWindow: W } });
    const on = await runScenario(true, twoSavesInWindow, { settings: { mergeWindow: W } });
    assert.deepEqual(
      off.outcomes.map((outcome) => (outcome as SaveOutcome).saved || (outcome as { reason: string }).reason),
      [true, 'deferred'],
      'setup: the window did not write the first save and hold the second',
    );
    assert.equal(off.files[mainAt(2)], 'second save ✓\n', 'setup: the held save was not written at the end');
    assert.deepEqual({ outcomes: on.outcomes, files: on.files }, { outcomes: off.outcomes, files: off.files });
  });

  it("HK-65: reports the source file's length as the bytes of a clean checkpoint, though the version is replaced on disk right after its write", async () => {
    const { h, recorder } = metered();
    h.fs.writeOutside(SRC, SOURCE_TEXT);
    replaceRightAfterWrite(h, mainAt(0));
    const saved = savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', force: true }));
    assert.equal(saved.version.versionPath, mainAt(0), 'setup: the checkpoint went elsewhere');
    assert.deepEqual(
      recorder.written().map((event) => event.bytes),
      [utf8(SOURCE_TEXT).byteLength],
    );
  });

  it("HK-65: reports the source file's length as the bytes of Restore's safety copy, though the version is replaced on disk right after its write", async () => {
    const { h, recorder } = metered();
    h.fs.writeOutside(SRC, SOURCE_TEXT);
    replaceRightAfterWrite(h, mainAt(0));
    const [outcome] = await safetyCopy(h);
    assert.ok(outcome !== undefined);
    assert.equal(savedVersion(outcome).version.versionPath, mainAt(0), 'setup: the safety copy went elsewhere');
    assert.deepEqual(
      recorder.written().map((event) => event.bytes),
      [utf8(SOURCE_TEXT).byteLength],
    );
  });
});

// HK-69: a held write that finds a version of its second that is not plain (a checkpoint, a note) keeps it and writes
// nothing. That is its own reason, `keptMarked`, never `unchanged`: the bytes may well differ.

/** The answer of a request held for the end of its window. */
const DEFERRED = { saved: false, reason: 'deferred' };

/** The label of a checkpoint the user made by hand. */
const MARKED_META = sidecarText({ kind: 'checkpoint', note: 'kept by hand ✓' });

/** The entry name of `main.ts` at NOW plus 2 s, in December's archive of alpha. */
const HELD_ENTRY = `src/main_${stamp(2026, 12, 4, 12, 0, 2)}.ts`;
/** December's archive of alpha. */
const ARCHIVE = `${ROOT}/history-2026-12.zip`;

/** The checkpoint another window makes of second 2 of `main.ts`. */
const OTHER_CHECKPOINT: SaveRequest = {
  kind: 'checkpoint',
  note: 'from the other window',
  content: utf8('checkpoint text'),
  time: NOW + 2 * SECOND + 100,
  force: true,
};

/**
 * A second store on the disk and the archive port of `h`, as another window of the same project: its own process, log,
 * timers and caches, the settings of `h` with `mergeWindow` 0 so each of its saves is written at once, and no metrics.
 */
function otherWindowStore(h: ArchiveHarness): HistoryCore {
  const timers = new FakeTimers(h);
  return new HistoryCore({
    fs: h.fs,
    path: path.posix,
    projects: () => h.projects,
    settings: () => ({ ...h.settings, mergeWindow: 0 }),
    home: HOME,
    fallbackFolder: FALLBACK,
    now: () => h.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log: new RecordingLog(),
    notify: () => undefined,
    archive: {
      files: h.archive.files,
      host: new FakeHost(h.archive.clock, OTHER_PID, ARCHIVE_HOST, new Set([STORE_PID]), 'b'),
      tunables: h.archive.tunables,
      mayWriteArchives: () => true,
      volumeOf: async () => ({ foldsCase: false, foldsUnicode: false }),
    },
  });
}

/** Runs `action` once, when the store of `h` next goes to create the lock of `archivePath`: after its listing, before its lock. */
function beforeLockOf(h: ArchiveHarness, archivePath: string, action: () => Promise<void>): { ran: boolean } {
  const hook = { ran: false };
  const lockPath = lockPathOf(archivePath);
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    // The other store's own lock goes through the same port: `ran` is set first, so it passes.
    if (!hook.ran && call.op === 'createExclusive' && call.path === lockPath) {
      hook.ran = true;
      await action();
    }
    await previous?.(call);
  };
  return hook;
}

/** A metered archive harness with the window on, a save at NOW in the archive and a plain save held for second 2. */
async function archivedHeld(): Promise<{ readonly h: ArchiveHarness; readonly recorder: RecordingRecorder }> {
  const recorder = new RecordingRecorder();
  const h = harness({ archive: true, settings: { mergeWindow: W }, metrics: () => recorder });
  savedVersion(await request(h, NOW, 'a'));
  assert.deepEqual(plain(await request(h, NOW + 2 * SECOND + 400, 'held text')), DEFERRED);
  return { h, recorder };
}

describe('HistoryCore metrics: a held write that keeps a marked version of its second (HK-69)', () => {
  /** A windowed harness with a plain save held for second 2 and a checkpoint of second 2 put on the disk by hand. */
  async function heldOverPlainCheckpoint(): Promise<{ readonly h: Harness; readonly recorder: RecordingRecorder }> {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    assert.deepEqual(plain(await request(h, NOW + 2 * SECOND + 400, 'held text')), DEFERRED);
    h.fs.writeOutside(mainAt(2), 'checkpoint text');
    h.fs.writeOutside(mainAt(2) + '.meta.json', MARKED_META);
    return { h, recorder };
  }

  it('HK-69: reports a held write that kept a plain checkpoint of its second as keptMarked, held, not as unchanged', async () => {
    const { h, recorder } = await heldOverPlainCheckpoint();
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveSkipped', reason: 'keptMarked', held: true }]);
  });

  // Any version of the second that a plain save would not have written counts the same way, not just a checkpoint.
  for (const [label, meta] of [
    ['an original', { kind: 'original' }],
    ['a save with a note', { kind: 'save', note: 'noted by hand ✓' }],
    ["an agent's save", { kind: 'save', source: 'agent' }],
  ] as const) {
    it(`HK-69: reports a held write that kept ${label} of its second as keptMarked, held, not as unchanged`, async () => {
      const { h, recorder } = windowed();
      savedVersion(await request(h, NOW, 'a'));
      assert.deepEqual(plain(await request(h, NOW + 2 * SECOND + 400, 'held text')), DEFERRED);
      h.fs.writeOutside(mainAt(2), 'marked text');
      h.fs.writeOutside(mainAt(2) + '.meta.json', sidecarText(meta));
      const before = recorder.reports().length;
      await h.timers.advanceTo(NOW + W * SECOND);
      assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveSkipped', reason: 'keptMarked', held: true }]);
      assert.equal(h.fs.text(mainAt(2)), 'marked text', 'the held write replaced the marked version');
    });
  }

  it("HK-69: leaves the plain checkpoint's bytes and label as they were when the held write keeps it", async () => {
    const { h } = await heldOverPlainCheckpoint();
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.equal(h.fs.text(mainAt(2)), 'checkpoint text');
    assert.equal(h.fs.text(mainAt(2) + '.meta.json'), MARKED_META);
  });

  it('HK-69: reports a held write that found an archived checkpoint of its second as keptMarked, held', async () => {
    const { h, recorder } = await archivedHeld();
    savedVersion(await otherWindowStore(h).saveVersion(SRC, OTHER_CHECKPOINT));
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    await h.core.flushHeld();
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveSkipped', reason: 'keptMarked', held: true }]);
  });

  it('HK-69: reports a held write refused under the lock for a checkpoint another window committed as keptMarked, held', async () => {
    const { h, recorder } = await archivedHeld();
    const other = otherWindowStore(h);
    const hook = beforeLockOf(h, ARCHIVE, async () => {
      savedVersion(await other.saveVersion(SRC, OTHER_CHECKPOINT));
    });
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    await h.core.flushHeld();
    assert.ok(hook.ran, 'setup: the other window did not commit its checkpoint during the held write');
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveSkipped', reason: 'keptMarked', held: true }]);
  });

  it("HK-69: leaves the archived checkpoint's bytes as they were when the held write keeps it", async () => {
    const { h } = await archivedHeld();
    savedVersion(await otherWindowStore(h).saveVersion(SRC, OTHER_CHECKPOINT));
    await h.timers.advanceTo(NOW + W * SECOND);
    await h.core.flushHeld();
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint text');
  });
});

// HK-70: a save that took its recorder while metrics were on and is paused in its write when they go off must report
// nothing once it goes on, and a session started meanwhile starts at zero.

/** A write held at the disk: `reached` once it waits, and `release` lets it go on. */
interface WriteHold {
  readonly reached: Promise<void>;
  release(): void;
}

/** Holds the first `writeFile` of the fake disk under `folder` until released. */
function holdFirstWriteUnder(fs: FakeFileSystem, folder: string): WriteHold {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reach: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let used = false;
  const write = fs.writeFile.bind(fs);
  fs.writeFile = async (filePath: string, data: Uint8Array): Promise<void> => {
    if (!used && filePath.startsWith(`${folder}/`)) {
      used = true;
      reach();
      await released;
    }
    return write(filePath, data);
  };
  return { reached, release: () => release() };
}

describe('HistoryCore metrics: a save paused in its write while metrics go off (HK-70)', () => {
  /** A core reporting to a real switch, turned on, whose first version write waits until released. */
  function switched(): { readonly metrics: MetricsSwitch; readonly h: Harness; readonly hold: WriteHold } {
    let clock = 0;
    const metrics = new MetricsSwitch({ now: () => (clock += 1), wallClock: () => NOW });
    metrics.setEnabled(true);
    const fs = new FakeFileSystem();
    const hold = holdFirstWriteUnder(fs, DIR);
    const h = harness({ fs, metrics: metrics.source });
    return { metrics, h, hold };
  }

  it('HK-70: makes no recorder call for a paused save released after metrics went off', async () => {
    const { metrics, h, hold } = switched();
    const saving = request(h, NOW, 'in flight');
    await hold.reached;
    const before = metrics.calls();
    assert.ok(before > 0, 'setup: the save took no recorder before its write');
    metrics.setEnabled(false);
    hold.release();
    savedVersion(await saving);
    assert.equal(metrics.calls(), before);
  });

  it('HK-70: makes no recorder call for a paused save released after metrics went off and on again', async () => {
    const { metrics, h, hold } = switched();
    const saving = request(h, NOW, 'in flight');
    await hold.reached;
    const before = metrics.calls();
    metrics.setEnabled(false);
    metrics.setEnabled(true);
    hold.release();
    savedVersion(await saving);
    assert.equal(metrics.calls(), before);
  });

  it('HK-70: starts the new session at zero though a paused save is written after metrics went off and on again', async () => {
    const { metrics, h, hold } = switched();
    const saving = request(h, NOW, 'in flight');
    await hold.reached;
    metrics.setEnabled(false);
    metrics.setEnabled(true);
    hold.release();
    savedVersion(await saving);
    const snapshot = metrics.aggregate()?.snapshot();
    assert.ok(snapshot, 'no aggregate after turning on again');
    assert.deepEqual([snapshot.written, snapshot.bytes, snapshot.write.count], [0, 0, 0]);
  });
});

// HK-73: a full sweep (Refresh) is a sample only when it looked at a root: archives on, the root may be written, and its
// intake ran. `sweepInspected` says whether that happened.
describe('HistoryCore metrics: whether a full sweep looked at a root (HK-73)', () => {
  /** A quiet agent checkpoint of `main.ts` a minute before NOW. */
  const AG = `${DIR}/main_20261204115900.ts`;
  const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

  it('HK-73: sweepInspected resolves false while storage.archive is off', async () => {
    const h = harness({ archive: true, settings: { storageArchive: 'off' } });
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 60 * SECOND);
    assert.equal(await h.core.sweepInspected(), false);
    assert.equal(h.fs.text(AG), 'agent checkpoint', 'setup: the checkpoint was swept with archives off');
  });

  it('HK-73: sweepInspected resolves false for a store without archives', async () => {
    const h = harness();
    h.fs.writeOutside(AG, 'agent checkpoint');
    assert.equal(await h.core.sweepInspected(), false);
  });

  it('HK-73: sweepInspected resolves false when no root may be written as archives', async () => {
    const h = harness({ archive: { mayWriteArchives: () => false } });
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 60 * SECOND);
    assert.equal(await h.core.sweepInspected(), false);
  });

  it('HK-73: sweepInspected resolves true when a root was taken in', async () => {
    const h = harness({ archive: true });
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 60 * SECOND);
    assert.equal(await h.core.sweepInspected(), true);
    assert.equal(h.fs.isFile(AG), false, 'setup: the sweep left the quiet agent checkpoint plain');
  });
});
