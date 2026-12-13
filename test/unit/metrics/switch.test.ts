// The switch holds the aggregate while `historyKeeper.metrics.enabled` is on and gives the call sites their recorder
// source: undefined while off, so measuring costs nothing then. Off drops the aggregate; on again starts from zero.
import * as assert from 'node:assert/strict';
import type { MetricsRecorder } from '../../../src/contracts';
import { MetricsSwitch } from '../../../src/core/metrics/switch';

const NINE_FIVE = new Date(2026, 11, 12, 9, 5, 0).getTime();
const TEN_THIRTY = new Date(2026, 11, 12, 10, 30, 0).getTime();

function save(recorder: MetricsRecorder): void {
  recorder.versionWritten({ kind: 'save', held: false, archived: false, ms: 2, bytes: 10, purged: 0 });
}

describe('MetricsSwitch', () => {
  let wall: number;
  let metrics: MetricsSwitch;

  beforeEach(() => {
    wall = NINE_FIVE;
    metrics = new MetricsSwitch({ now: () => 0, wallClock: () => wall });
  });

  it('gives no recorder before it is turned on', () => {
    assert.equal(metrics.source(), undefined);
    assert.equal(metrics.aggregate(), undefined);
  });

  it('gives a recorder once turned on', () => {
    metrics.setEnabled(true);
    const recorder = metrics.source();
    assert.ok(recorder, 'no recorder while on');
    assert.equal(typeof recorder.versionWritten, 'function');
  });

  it('gives the same recorder on every ask while on', () => {
    metrics.setEnabled(true);
    assert.equal(metrics.source(), metrics.source());
  });

  it('gives a source that call sites can hold and call without the switch', () => {
    const { source } = metrics;
    assert.equal(source(), undefined);
    metrics.setEnabled(true);
    assert.ok(source(), 'the held source gives no recorder after the switch went on');
  });

  it('gives no recorder and no aggregate after it is turned off', () => {
    metrics.setEnabled(true);
    metrics.setEnabled(false);
    assert.equal(metrics.source(), undefined);
    assert.equal(metrics.aggregate(), undefined);
  });

  it('keeps the counts when told to turn on while it is on already', () => {
    metrics.setEnabled(true);
    const recorder = metrics.source();
    assert.ok(recorder);
    save(recorder);
    metrics.setEnabled(true);
    assert.equal(metrics.aggregate()?.snapshot().written, 1);
    assert.equal(metrics.source(), recorder);
  });

  it('drops the counts when turned off, so on again starts from zero', () => {
    metrics.setEnabled(true);
    const first = metrics.source();
    assert.ok(first);
    save(first);
    first.errorLogged();
    metrics.setEnabled(false);
    metrics.setEnabled(true);
    const snapshot = metrics.aggregate()?.snapshot();
    assert.ok(snapshot, 'no aggregate after turning on again');
    assert.equal(snapshot.written, 0);
    assert.equal(snapshot.errors, 0);
    assert.equal(snapshot.write.count, 0);
    assert.notEqual(metrics.source(), first);
  });

  it('starts the since time anew when turned on again', () => {
    metrics.setEnabled(true);
    assert.equal(metrics.aggregate()?.snapshot().since, NINE_FIVE);
    metrics.setEnabled(false);
    wall = TEN_THIRTY;
    metrics.setEnabled(true);
    assert.equal(metrics.aggregate()?.snapshot().since, TEN_THIRTY);
  });

  it('counts no recorder calls before it is turned on', () => {
    assert.equal(metrics.calls(), 0);
  });

  it('counts every call made on the recorder it gave, across off and on', () => {
    metrics.setEnabled(true);
    const first = metrics.source();
    assert.ok(first);
    save(first);
    first.saveSkipped('unchanged', false);
    assert.equal(metrics.calls(), 2);
    metrics.setEnabled(false);
    assert.equal(metrics.calls(), 2, 'turning off reset the call count');
    metrics.setEnabled(true);
    const second = metrics.source();
    assert.ok(second);
    second.saveBlocked('exclude');
    assert.equal(metrics.calls(), 3);
  });
});

// Work that took its recorder while metrics were on can end after they went off (a save or a purge paused on the disk).
// That recorder must then do nothing: no count, no clock read, nothing in the session that starts when they go on again.
describe('MetricsSwitch: a recorder taken before metrics went off (HK-70)', () => {
  let clockReads: number;
  let metrics: MetricsSwitch;

  beforeEach(() => {
    clockReads = 0;
    metrics = new MetricsSwitch({
      now: () => {
        clockReads += 1;
        return 1000 + clockReads;
      },
      wallClock: () => NINE_FIVE,
    });
  });

  /** The recorder the switch gave while on, kept by a caller after the switch went off. */
  function staleRecorder(): MetricsRecorder {
    metrics.setEnabled(true);
    const recorder = metrics.source();
    assert.ok(recorder, 'setup: no recorder while on');
    metrics.setEnabled(false);
    return recorder;
  }

  /** Calls every method of `recorder` once, the two skip reasons only metrics know included. */
  function callEveryMethod(recorder: MetricsRecorder): void {
    recorder.now();
    save(recorder);
    recorder.saveSkipped('unchanged', true);
    recorder.saveSkipped('superseded', false);
    recorder.saveSkipped('keptMarked', true);
    recorder.saveBlocked('exclude');
    recorder.saveFailed(false);
    recorder.lockWaited(3);
    recorder.archiveRewritten(4);
    recorder.purgeRan(5, 2);
    recorder.sweepRan(6);
    recorder.errorLogged();
  }

  it('HK-70: counts no call made on it after metrics went off', () => {
    const stale = staleRecorder();
    const before = metrics.calls();
    callEveryMethod(stale);
    assert.equal(metrics.calls(), before);
  });

  it('HK-70: reads no clock when its now() is called after metrics went off', () => {
    const stale = staleRecorder();
    const before = clockReads;
    stale.now();
    stale.now();
    assert.equal(clockReads, before);
  });

  it('HK-70: still answers a number from now() after metrics went off', () => {
    const stale = staleRecorder();
    const answer = stale.now();
    assert.equal(typeof answer, 'number');
    assert.ok(Number.isFinite(answer), `now() answered ${String(answer)}`);
  });

  it('HK-70: counts no call made on it after metrics went on again', () => {
    const stale = staleRecorder();
    metrics.setEnabled(true);
    const before = metrics.calls();
    callEveryMethod(stale);
    assert.equal(metrics.calls(), before);
  });

  it("HK-70: adds nothing to the new session's numbers when it is called after metrics went on again", () => {
    const stale = staleRecorder();
    metrics.setEnabled(true);
    callEveryMethod(stale);
    const snapshot = metrics.aggregate()?.snapshot();
    assert.ok(snapshot, 'no aggregate after turning on again');
    assert.deepEqual(
      {
        written: snapshot.written,
        skipped: snapshot.skipped,
        failed: snapshot.failed,
        errors: snapshot.errors,
        bytes: snapshot.bytes,
        purgedVersions: snapshot.purgedVersions,
        samples: [snapshot.write.count, snapshot.lockWait.count, snapshot.rewrite.count, snapshot.purge.count, snapshot.sweep.count],
      },
      { written: 0, skipped: {}, failed: 0, errors: 0, bytes: 0, purgedVersions: 0, samples: [0, 0, 0, 0, 0] },
    );
  });

  it("HK-70: leaves the new session's own recorder counting", () => {
    const stale = staleRecorder();
    metrics.setEnabled(true);
    const fresh = metrics.source();
    assert.ok(fresh, 'no recorder after turning on again');
    assert.notEqual(fresh, stale);
    const before = metrics.calls();
    save(fresh);
    assert.equal(metrics.calls(), before + 1);
    assert.equal(metrics.aggregate()?.snapshot().written, 1);
  });
});
