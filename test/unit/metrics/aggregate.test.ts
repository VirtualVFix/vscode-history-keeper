// The aggregate is the recorder while metrics are on: it counts what the store and the hooks report and keeps the
// durations, and gives a snapshot for the page.
import * as assert from 'node:assert/strict';
import type { MetricsRecorder } from '../../../src/contracts';
import { MetricsAggregate } from '../../../src/core/metrics/aggregate';
import { VERSION_KINDS, type VersionKind } from '../../../src/model';

const STARTED_AT = new Date(2026, 11, 12, 9, 5, 0).getTime();

function aggregate(now: () => number = () => 0): MetricsAggregate {
  return new MetricsAggregate({ now, startedAt: STARTED_AT });
}

/** A version written right away into a plain file, 1 ms, 100 bytes, unless the test says otherwise. */
function written(recorder: MetricsRecorder, fields: Partial<Parameters<MetricsRecorder['versionWritten']>[0]> = {}): void {
  recorder.versionWritten({ kind: 'save', held: false, archived: false, ms: 1, bytes: 100, purged: 0, ...fields });
}

describe('MetricsAggregate', () => {
  it('is a MetricsRecorder', () => {
    const recorder: MetricsRecorder = aggregate();
    assert.equal(typeof recorder.versionWritten, 'function');
  });

  it('starts with nothing counted', () => {
    const snapshot = aggregate().snapshot();
    assert.equal(snapshot.written, 0);
    for (const kind of VERSION_KINDS) {
      assert.equal(snapshot.writtenByKind[kind], 0, kind);
    }
    assert.equal(snapshot.held, 0);
    assert.equal(snapshot.immediate, 0);
    assert.equal(snapshot.archived, 0);
    assert.deepEqual(Object.values(snapshot.skipped).filter((count) => count !== 0), []);
    assert.equal(snapshot.failed, 0);
    assert.equal(snapshot.errors, 0);
    assert.equal(snapshot.bytes, 0);
    assert.equal(snapshot.purgedVersions, 0);
    for (const durations of [snapshot.write, snapshot.lockWait, snapshot.rewrite, snapshot.purge, snapshot.sweep]) {
      assert.equal(durations.count, 0);
      assert.equal(durations.max, undefined);
    }
  });

  it('reports the time it started as since', () => {
    assert.equal(aggregate().snapshot().since, STARTED_AT);
  });

  it('gives the clock it was made with from now()', () => {
    let clock = 10;
    const recorder = aggregate(() => clock);
    assert.equal(recorder.now(), 10);
    clock = 25.5;
    assert.equal(recorder.now(), 25.5);
  });

  it('counts versions written by kind', () => {
    const recorder = aggregate();
    const kinds: VersionKind[] = ['save', 'save', 'disk', 'checkpoint', 'original', 'beforeRestore', 'checkpoint'];
    for (const kind of kinds) {
      written(recorder, { kind });
    }
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.written, 7);
    assert.deepEqual(snapshot.writtenByKind, { save: 2, original: 1, disk: 1, beforeRestore: 1, checkpoint: 2 });
  });

  it('tells versions written at the end of their window from those written right away', () => {
    const recorder = aggregate();
    written(recorder, { held: true });
    written(recorder, { held: true });
    written(recorder, { held: false });
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.held, 2);
    assert.equal(snapshot.immediate, 1);
  });

  it('counts versions written into a zip apart from plain ones', () => {
    const recorder = aggregate();
    written(recorder, { archived: true });
    written(recorder, { archived: false });
    written(recorder, { archived: true });
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.archived, 2);
    assert.equal(snapshot.written, 3);
  });

  it('counts skipped saves by reason', () => {
    const recorder = aggregate();
    recorder.saveSkipped('unchanged', false);
    recorder.saveSkipped('unchanged', false);
    recorder.saveSkipped('tooLarge', false);
    recorder.saveSkipped('deferred', false);
    recorder.saveSkipped('moved', false);
    const { skipped } = recorder.snapshot();
    assert.equal(skipped.unchanged, 2);
    assert.equal(skipped.tooLarge, 1);
    assert.equal(skipped.deferred, 1);
    assert.equal(skipped.moved, 1);
    assert.equal(skipped.missing ?? 0, 0);
    assert.equal(skipped.insideStorage ?? 0, 0);
    assert.equal(skipped.eligibilityChanged ?? 0, 0);
  });

  it('counts a held write that kept nothing under its reason', () => {
    const recorder = aggregate();
    recorder.saveSkipped('unchanged', true);
    recorder.saveSkipped('eligibilityChanged', true);
    const { skipped } = recorder.snapshot();
    assert.equal(skipped.unchanged, 1);
    assert.equal(skipped.eligibilityChanged, 1);
  });

  it('counts saves the hooks stopped under exclude, enabled and storage', () => {
    const recorder = aggregate();
    recorder.saveBlocked('exclude');
    recorder.saveBlocked('exclude');
    recorder.saveBlocked('enabled');
    recorder.saveBlocked('storage');
    const { skipped } = recorder.snapshot();
    assert.equal(skipped.exclude, 2);
    assert.equal(skipped.enabled, 1);
    assert.equal(skipped.storage, 1);
  });

  it('keeps a save stopped inside a storage root apart from one the store skipped there', () => {
    const recorder = aggregate();
    recorder.saveBlocked('storage');
    recorder.saveSkipped('insideStorage', false);
    recorder.saveSkipped('insideStorage', false);
    const { skipped } = recorder.snapshot();
    assert.equal(skipped.storage, 1);
    assert.equal(skipped.insideStorage, 2);
  });

  it('counts failed writes, held or not', () => {
    const recorder = aggregate();
    recorder.saveFailed(false);
    recorder.saveFailed(true);
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.failed, 2);
    assert.equal(snapshot.written, 0);
  });

  it('counts errors logged', () => {
    const recorder = aggregate();
    recorder.errorLogged();
    recorder.errorLogged();
    recorder.errorLogged();
    assert.equal(recorder.snapshot().errors, 3);
  });

  it('sums the bytes written', () => {
    const recorder = aggregate();
    written(recorder, { bytes: 1500 });
    written(recorder, { bytes: 0 });
    written(recorder, { bytes: 2_000_000 });
    assert.equal(recorder.snapshot().bytes, 2_001_500);
  });

  it('gives the write rate as the bytes written over the summed write time', () => {
    const recorder = aggregate();
    written(recorder, { bytes: 2_000_000, ms: 500 });
    written(recorder, { bytes: 1_000_000, ms: 500 });
    assert.equal(recorder.snapshot().bytesPerSecond, 3_000_000);
  });

  it('gives no write rate while nothing was written', () => {
    const snapshot = aggregate().snapshot();
    assert.equal(snapshot.bytesPerSecond, undefined);
  });

  it('gives no write rate when the writes took no measurable time', () => {
    const recorder = aggregate();
    written(recorder, { bytes: 4096, ms: 0 });
    assert.equal(recorder.snapshot().bytesPerSecond, undefined);
  });

  it('times version writes', () => {
    const recorder = aggregate();
    written(recorder, { ms: 4 });
    written(recorder, { ms: 9 });
    written(recorder, { ms: 2 });
    const { write } = recorder.snapshot();
    assert.equal(write.count, 3);
    assert.equal(write.sum, 15);
    assert.equal(write.max, 9);
    assert.equal(write.median, 4);
  });

  it('times lock waits, zip rewrites, purges and sweeps each on their own', () => {
    const recorder = aggregate();
    recorder.lockWaited(30);
    recorder.archiveRewritten(12);
    recorder.archiveRewritten(18);
    recorder.purgeRan(7, 0);
    recorder.sweepRan(40);
    const snapshot = recorder.snapshot();
    assert.deepEqual([snapshot.lockWait.count, snapshot.lockWait.max], [1, 30]);
    assert.deepEqual([snapshot.rewrite.count, snapshot.rewrite.sum, snapshot.rewrite.max], [2, 30, 18]);
    assert.deepEqual([snapshot.purge.count, snapshot.purge.max], [1, 7]);
    assert.deepEqual([snapshot.sweep.count, snapshot.sweep.max], [1, 40]);
    assert.equal(snapshot.write.count, 0);
  });

  it('counts the versions purges deleted, from purge runs and from the purge after a save', () => {
    const recorder = aggregate();
    recorder.purgeRan(3, 5);
    written(recorder, { purged: 2 });
    written(recorder, { purged: 0 });
    assert.equal(recorder.snapshot().purgedVersions, 7);
  });

  it('gives a snapshot that later reports leave as it was', () => {
    const recorder = aggregate();
    written(recorder);
    recorder.saveSkipped('unchanged', false);
    const before = recorder.snapshot();
    written(recorder, { kind: 'disk' });
    recorder.saveSkipped('unchanged', false);
    recorder.errorLogged();
    assert.equal(before.written, 1);
    assert.equal(before.writtenByKind.disk, 0);
    assert.equal(before.skipped.unchanged, 1);
    assert.equal(before.errors, 0);
    assert.equal(before.write.count, 1);
  });

  it('keeps no more than 1,024 write samples over a long session', () => {
    const recorder = aggregate();
    for (let i = 0; i < 10_000; i++) {
      written(recorder, { ms: i % 50 });
    }
    const { write } = recorder.snapshot();
    assert.equal(write.count, 10_000);
    assert.equal(write.sampled, 1024);
  });
});
