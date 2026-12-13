// The view builder turns a snapshot into display rows, labels and formatted values, so the webview script only puts
// text into place. Rows carry stable ids, so tests and the page find them without pinning their wording.
import * as assert from 'node:assert/strict';
import { MetricsAggregate } from '../../../src/core/metrics/aggregate';
import type { CensusCounts, CensusResult } from '../../../src/core/metrics/census';
import { buildView, type MetricsView } from '../../../src/core/metrics/view';

const STARTED_AT = new Date(2026, 11, 12, 9, 5, 0).getTime();
/** When the count of `doneView` finished: 14:03:07 local time. */
const COUNTED_AT = new Date(2026, 11, 12, 14, 3, 7).getTime();

function emptyCounts(): CensusCounts {
  return { files: 0, versions: 0, plainVersions: 0, zippedVersions: 0, bytes: 0, oldest: undefined, newest: undefined };
}

function census(
  total: Partial<CensusCounts> = {},
  zipsNeedingRepair = 0,
  ownerNames: readonly string[] = ['app', '_external'],
  foldersUnreadable = 0,
  zipsUnreadable = 0,
): CensusResult {
  return {
    owners: ownerNames.map((name) => ({ name, ...emptyCounts() })),
    total: { ...emptyCounts(), ...total },
    zipsNeedingRepair,
    zipsUnreadable,
    foldersUnreadable,
  };
}

function aggregate(): MetricsAggregate {
  return new MetricsAggregate({ now: () => 0, startedAt: STARTED_AT });
}

function doneView(activity = aggregate(), result = census(), countedAt = COUNTED_AT): MetricsView {
  return buildView({ activity: activity.snapshot(), census: { state: 'done', result, countedAt } });
}

function group(view: MetricsView, title: string): MetricsView['groups'][number] {
  const found = view.groups.find((candidate) => candidate.title === title);
  assert.ok(found, `no group ${title}`);
  return found;
}

function row(view: MetricsView, id: string): MetricsView['groups'][number]['rows'][number] {
  const found = view.groups.flatMap((candidate) => candidate.rows).find((candidate) => candidate.id === id);
  assert.ok(found, `no row ${id} in ${view.groups.flatMap((candidate) => candidate.rows.map((r) => r.id)).join(', ')}`);
  return found;
}

/** The first number in a formatted value, with grouping commas taken out: `1,234 versions` gives 1234. */
function numberIn(value: string): number {
  const match = /\d[\d,]*(?:\.\d+)?/.exec(value);
  assert.ok(match, `no number in "${value}"`);
  return Number(match[0].replace(/,/g, ''));
}

/** Every number in a formatted value, as written. */
function numbersIn(value: string): string[] {
  return value.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
}

describe('buildView', () => {
  it('has the groups Storage, Activity and Write speed, in that order', () => {
    assert.deepEqual(
      doneView().groups.map((candidate) => candidate.title),
      ['Storage', 'Activity', 'Write speed'],
    );
  });

  it('gives every row a label and a value as text', () => {
    for (const candidate of doneView().groups.flatMap((g) => g.rows)) {
      assert.equal(typeof candidate.label, 'string', candidate.id);
      assert.ok(candidate.label.trim() !== '', `row ${candidate.id} has no label`);
      assert.equal(typeof candidate.value, 'string', candidate.id);
    }
  });

  it('gives every row an id of its own', () => {
    const ids = doneView().groups.flatMap((g) => g.rows.map((r) => r.id));
    assert.equal(new Set(ids).size, ids.length, ids.join(', '));
  });

  it('starts with Since and the time metrics were turned on, as HH:MM', () => {
    assert.equal(doneView().since, 'Since 09:05');
  });

  it('shows Counting... while the storage count runs', () => {
    const view = buildView({ activity: aggregate().snapshot(), census: { state: 'counting' } });
    assert.equal(view.counting, true);
    assert.match(JSON.stringify(view), /Counting\.\.\./);
  });

  it('shows the running totals while counting', () => {
    const view = buildView({ activity: aggregate().snapshot(), census: { state: 'counting', running: census({ files: 3, versions: 17 }) } });
    assert.equal(numberIn(row(view, 'storage.versions').value), 17);
    assert.equal(numberIn(row(view, 'storage.files').value), 3);
  });

  it('drops the counting note once the count is done', () => {
    const view = doneView();
    assert.equal(view.counting, false);
    assert.doesNotMatch(JSON.stringify(view), /Counting/);
  });

  it('shows the files with history, the versions, the plain versions and the versions in zips', () => {
    const view = doneView(aggregate(), census({ files: 1234, versions: 5678, plainVersions: 678, zippedVersions: 5000 }));
    assert.equal(numberIn(row(view, 'storage.files').value), 1234);
    assert.equal(numberIn(row(view, 'storage.versions').value), 5678);
    assert.equal(numberIn(row(view, 'storage.plain').value), 678);
    assert.equal(numberIn(row(view, 'storage.zipped').value), 5000);
  });

  it('names each project and _external in the Storage rows', () => {
    const labels = group(doneView(aggregate(), census({}, 0, ['app', 'tools', '_external'])), 'Storage').rows.map((r) => `${r.label} ${r.value}`);
    for (const name of ['app', 'tools', '_external']) {
      assert.ok(
        labels.some((text) => text.includes(name)),
        `${name} is not in ${labels.join(' | ')}`,
      );
    }
  });

  it('shows Zips that need repair with their number', () => {
    const repair = row(doneView(aggregate(), census({}, 2)), 'storage.zipsNeedingRepair');
    assert.match(repair.label, /^Zips that need repair/);
    assert.equal(numberIn(repair.value), 2);
  });

  it('shows the versions written and the saves skipped, by reason', () => {
    const recorder = aggregate();
    recorder.versionWritten({ kind: 'save', held: false, archived: true, ms: 3, bytes: 50, purged: 0 });
    recorder.versionWritten({ kind: 'disk', held: true, archived: false, ms: 3, bytes: 50, purged: 0 });
    recorder.saveSkipped('unchanged', false);
    recorder.saveSkipped('unchanged', false);
    recorder.saveBlocked('exclude');
    const view = doneView(recorder);
    assert.equal(numberIn(row(view, 'activity.written').value), 2);
    assert.equal(numberIn(row(view, 'activity.skipped.unchanged').value), 2);
    assert.equal(numberIn(row(view, 'activity.skipped.exclude').value), 1);
  });

  it('HK-69: labels the superseded row as a save skipped because the file changed again before it was read', () => {
    const recorder = aggregate();
    recorder.saveSkipped('superseded', false);
    assert.equal(row(doneView(recorder), 'activity.skipped.superseded').label, 'Saves skipped, file changed again before it was read');
  });

  it('HK-69: labels the keptMarked row as a save skipped that kept an existing checkpoint, note or original', () => {
    const recorder = aggregate();
    recorder.saveSkipped('keptMarked', true);
    assert.equal(row(doneView(recorder), 'activity.skipped.keptMarked').label, 'Saves skipped, kept an existing checkpoint, note or original');
  });

  it('says the percentiles come from the last 1,024 writes', () => {
    assert.match(JSON.stringify(group(doneView(), 'Write speed')), /last 1,024/);
  });

  it('shows the median, the 95th percentile and the max of the write time', () => {
    const recorder = aggregate();
    // 101 writes: the median is 12, the 95th percentile 40, the max 90.
    const times = [...Array.from({ length: 95 }, () => 12), ...Array.from({ length: 5 }, () => 40), 90];
    for (const ms of times) {
      recorder.versionWritten({ kind: 'save', held: false, archived: false, ms, bytes: 10, purged: 0 });
    }
    const numbers = numbersIn(row(doneView(recorder), 'speed.write').value);
    for (const expected of ['12', '40', '90']) {
      assert.ok(numbers.includes(expected), `${expected} is not in ${numbers.join(', ')}`);
    }
  });

  it('shows the write time as none, with no number, before the first write', () => {
    const value = row(doneView(), 'speed.write').value;
    assert.deepEqual(numbersIn(value), [], value);
  });

  it('shows no NaN, undefined or Infinity before anything was counted', () => {
    for (const view of [doneView(), buildView({ activity: aggregate().snapshot(), census: { state: 'counting' } })]) {
      assert.doesNotMatch(JSON.stringify(view), /NaN|undefined|Infinity/);
    }
  });

  it('shows no NaN or Infinity as the write rate when writes took no measurable time', () => {
    const recorder = aggregate();
    recorder.versionWritten({ kind: 'save', held: false, archived: false, ms: 0, bytes: 4096, purged: 0 });
    assert.doesNotMatch(row(doneView(recorder), 'speed.rate').value, /NaN|undefined|Infinity/);
  });
});

describe('buildView: a count that could not read everything', () => {
  /** The ids of the Storage rows. */
  function storageIds(view: MetricsView): string[] {
    return group(view, 'Storage').rows.map((r) => r.id);
  }

  function failedView(activity = aggregate()): MetricsView {
    return buildView({ activity: activity.snapshot(), census: { state: 'failed' } });
  }

  it("shows Folders that couldn't be read with their number when the count skipped any", () => {
    const unreadable = row(doneView(aggregate(), census({ files: 2, versions: 5 }, 0, ['app'], 3)), 'storage.foldersUnreadable');
    assert.equal(unreadable.label, "Folders that couldn't be read");
    assert.equal(numberIn(unreadable.value), 3);
  });

  it("has no Folders that couldn't be read row when every folder was read", () => {
    assert.ok(!storageIds(doneView()).includes('storage.foldersUnreadable'), storageIds(doneView()).join(', '));
  });

  it('shows the unreadable folders of the running totals while counting', () => {
    const view = buildView({ activity: aggregate().snapshot(), census: { state: 'counting', running: census({}, 0, ['app'], 1) } });
    assert.equal(numberIn(row(view, 'storage.foldersUnreadable').value), 1);
  });

  it('shows one Storage row, storage.failed, when the count failed', () => {
    assert.deepEqual(storageIds(failedView()), ['storage.failed']);
  });

  it('says the count failed and that the output channel says why', () => {
    assert.equal(row(failedView(), 'storage.failed').label, "Couldn't count the storage. The output channel says why.");
  });

  it('shows no storage number when the count failed', () => {
    for (const candidate of group(failedView(), 'Storage').rows) {
      assert.deepEqual(numbersIn(`${candidate.label} ${candidate.value}`), [], `${candidate.label} ${candidate.value}`);
    }
  });

  it('is not counting when the count failed', () => {
    const view = failedView();
    assert.equal(view.counting, false);
    assert.doesNotMatch(JSON.stringify(view), /Counting/);
  });

  it('still shows the Activity and Write speed groups when the count failed', () => {
    const recorder = aggregate();
    recorder.versionWritten({ kind: 'save', held: false, archived: false, ms: 3, bytes: 50, purged: 0 });
    const view = failedView(recorder);
    assert.deepEqual(
      view.groups.map((candidate) => candidate.title),
      ['Storage', 'Activity', 'Write speed'],
    );
    assert.equal(numberIn(row(view, 'activity.written').value), 1);
  });

  it('shows no NaN, undefined or Infinity when the count failed', () => {
    assert.doesNotMatch(JSON.stringify(failedView()), /NaN|undefined|Infinity/);
  });

  it("HK-72: shows Zips that couldn't be read with their number when the count met any", () => {
    const unreadable = row(doneView(aggregate(), census({}, 0, ['app'], 0, 2)), 'storage.zipsUnreadable');
    assert.equal(unreadable.label, "Zips that couldn't be read");
    assert.equal(numberIn(unreadable.value), 2);
  });

  it("HK-72: has no Zips that couldn't be read row when every zip was read", () => {
    assert.ok(!storageIds(doneView()).includes('storage.zipsUnreadable'), storageIds(doneView()).join(', '));
  });

  it('HK-72: keeps unreadable zips out of Zips that need repair', () => {
    const view = doneView(aggregate(), census({}, 1, ['app'], 0, 3));
    assert.equal(numberIn(row(view, 'storage.zipsNeedingRepair').value), 1);
    assert.equal(numberIn(row(view, 'storage.zipsUnreadable').value), 3);
  });

  it('HK-72: shows the unreadable zips of the running totals while counting', () => {
    const view = buildView({ activity: aggregate().snapshot(), census: { state: 'counting', running: census({}, 0, ['app'], 0, 1) } });
    assert.equal(numberIn(row(view, 'storage.zipsUnreadable').value), 1);
  });
});

// HK-71: the page says when the count it shows finished, so a Refresh that finds nothing new still gives a visible
// answer.
describe('buildView: when the count finished (HK-71)', () => {
  function ids(view: MetricsView): string[] {
    return view.groups.flatMap((candidate) => candidate.rows.map((r) => r.id));
  }

  it('HK-71: shows Counted at once a count finished', () => {
    assert.equal(row(doneView(), 'storage.countedAt').label, 'Counted at');
  });

  it('HK-71: gives the local time the count finished as HH:MM:SS', () => {
    assert.equal(row(doneView(), 'storage.countedAt').value, '14:03:07');
  });

  it('HK-71: pads every part of Counted at to two digits', () => {
    const early = new Date(2026, 11, 12, 7, 4, 9).getTime();
    assert.equal(row(doneView(aggregate(), census(), early), 'storage.countedAt').value, '07:04:09');
  });

  it('HK-71: tells two counts a second apart by their Counted at', () => {
    const first = row(doneView(aggregate(), census(), COUNTED_AT), 'storage.countedAt').value;
    const second = row(doneView(aggregate(), census(), COUNTED_AT + 1000), 'storage.countedAt').value;
    assert.notEqual(first, second);
  });

  it('HK-71: has no Counted at before the first count finished', () => {
    const view = buildView({ activity: aggregate().snapshot(), census: { state: 'counting' } });
    assert.ok(!ids(view).includes('storage.countedAt'), ids(view).join(', '));
  });

  it('HK-71: has no Counted at when the count failed', () => {
    const view = buildView({ activity: aggregate().snapshot(), census: { state: 'failed' } });
    assert.ok(!ids(view).includes('storage.countedAt'), ids(view).join(', '));
  });
});
