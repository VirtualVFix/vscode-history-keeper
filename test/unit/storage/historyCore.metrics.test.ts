// What HistoryCore reports to the metrics recorder, over the fake disk and fake timers: every write it makes (at once or
// at the end of a version window), a held write that keeps nothing, a write that throws, and a sweep check that looked
// at its folder. What a request itself was answered (deferred, unchanged) is the store's to report, so nothing counts
// twice. While the source gives no recorder, nothing is reported at all.
import * as assert from 'node:assert/strict';
import type { HistoryEligibility, MetricsRecorder, SkipReason } from '../../../src/contracts';
import { waitFor, writePlain } from './intakeFakes';
import { NOW, SECOND, harness, plain, savedVersion, sidecarText, stamp, utf8, type ArchiveHarness, type Harness, type HarnessOptions } from './helpers';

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
  | { readonly method: 'saveSkipped'; readonly reason: SkipReason; readonly held: boolean }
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
  saveSkipped(reason: SkipReason, held: boolean): void {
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

  it('reports a held write that settings took out meanwhile as a held skip', async () => {
    const { h, recorder } = windowed();
    savedVersion(await request(h, NOW, 'a'));
    await request(h, NOW + 2 * SECOND, 'b');
    h.settings = { ...h.settings, exclude: [...h.settings.exclude, '**/src/**'] };
    const before = recorder.reports().length;
    await h.timers.advanceTo(NOW + W * SECOND);
    assert.deepEqual(recorder.reports().slice(before), [{ method: 'saveSkipped', reason: 'eligibilityChanged', held: true }]);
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
