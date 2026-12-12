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
