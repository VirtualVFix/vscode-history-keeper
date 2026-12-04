// How versions read in pickers, and which version comes before which in compares.
import * as assert from 'node:assert/strict';
import { formatRelativeTime, formatVersionTime } from '../../../src/core/rules/timeFormat';
import { kindLabel, olderFirst, previousVersion, versionItemText } from '../../../src/core/rules/versionItems';
import { VERSION_KINDS, type Version, type VersionKind } from '../../../src/model';

/** A version of `/p/src/main.ts` saved at a 14-digit local `timestamp`. */
function version(timestamp: string, extra: { kind?: VersionKind; note?: string; versionPath?: string } = {}): Version {
  const part = (from: number, to: number) => Number(timestamp.slice(from, to));
  const time = new Date(part(0, 4), part(4, 6) - 1, part(6, 8), part(8, 10), part(10, 12), part(12, 14)).getTime();
  return {
    sourcePath: '/p/src/main.ts',
    versionPath: extra.versionPath ?? `/p/.history/src/main_${timestamp}.ts`,
    timestamp,
    time,
    kind: extra.kind ?? 'save',
    ...(extra.note === undefined ? {} : { note: extra.note }),
  };
}

describe('kindLabel', () => {
  it('gives an empty label for save', () => {
    assert.equal(kindLabel('save'), '');
  });

  it('gives Changed on disk for disk', () => {
    assert.equal(kindLabel('disk'), 'Changed on disk');
  });

  it('gives Checkpoint for checkpoint', () => {
    assert.equal(kindLabel('checkpoint'), 'Checkpoint');
  });

  it('gives a label for original', () => {
    assert.ok(kindLabel('original').length > 0);
  });

  it('gives a label for beforeRestore', () => {
    assert.ok(kindLabel('beforeRestore').length > 0);
  });

  it('gives every kind but save its own label', () => {
    const labels = VERSION_KINDS.filter((kind) => kind !== 'save').map(kindLabel);
    assert.equal(new Set(labels).size, labels.length);
  });
});

describe('versionItemText', () => {
  const now = new Date(2026, 10, 29, 12, 10, 1).getTime();

  it('uses the version time as the label', () => {
    const v = version('20261129120501');
    assert.equal(versionItemText(v, now, 'en-GB').label, formatVersionTime(v.time, 'en-GB'));
  });

  it('gives only the relative time as the description of a save', () => {
    const v = version('20261129120501');
    assert.equal(versionItemText(v, now, 'en-GB').description, formatRelativeTime(v.time, now, 'en-GB'));
  });

  it('joins the relative time and the kind label with a middle dot', () => {
    const v = version('20261129120501', { kind: 'checkpoint' });
    assert.equal(versionItemText(v, now, 'en-GB').description, `${formatRelativeTime(v.time, now, 'en-GB')} · Checkpoint`);
  });

  it('adds Changed on disk to the description of a disk version', () => {
    const v = version('20261129120501', { kind: 'disk' });
    assert.equal(versionItemText(v, now, 'en-GB').description, `${formatRelativeTime(v.time, now, 'en-GB')} · Changed on disk`);
  });

  it('puts the note in the detail', () => {
    const v = version('20261129120501', { kind: 'checkpoint', note: 'Before splitting parse()' });
    assert.equal(versionItemText(v, now, 'en-GB').detail, 'Before splitting parse()');
  });

  it('leaves the detail out when there is no note', () => {
    const v = version('20261129120501', { kind: 'checkpoint' });
    assert.equal(versionItemText(v, now, 'en-GB').detail, undefined);
  });
});

describe('previousVersion', () => {
  const newest = version('20261129120501');
  const middle = version('20261129114012');
  const oldest = version('20261128090000', { kind: 'original' });
  const newestFirst = [newest, middle, oldest];

  it('gives the next older version', () => {
    assert.equal(previousVersion(newestFirst, newest), middle);
    assert.equal(previousVersion(newestFirst, middle), oldest);
  });

  it('gives undefined for the oldest version', () => {
    assert.equal(previousVersion(newestFirst, oldest), undefined);
  });

  it('gives undefined for a version not in the list', () => {
    assert.equal(previousVersion(newestFirst, version('20261127080000')), undefined);
  });

  it('gives undefined for an empty list', () => {
    assert.equal(previousVersion([], newest), undefined);
  });

  it('finds the version by its path, not by object identity', () => {
    const copy = { ...newest };
    assert.equal(previousVersion(newestFirst, copy), middle);
  });

  it('finds the right one among versions with the same time', () => {
    const a = version('20261129120501', { versionPath: '/p/.history/src/main_20261129120501.ts' });
    const b = version('20261129120501', { versionPath: '/p/.history/src/main_20261129120501.1.ts' });
    assert.equal(previousVersion([b, a, oldest], b), a);
  });
});

describe('olderFirst', () => {
  const older = version('20261129114012');
  const newer = version('20261129120501');

  it('puts the older version first when given newer then older', () => {
    assert.deepEqual(olderFirst(newer, older), [older, newer]);
  });

  it('keeps the order when given older then newer', () => {
    assert.deepEqual(olderFirst(older, newer), [older, newer]);
  });

  it('orders versions with the same time by version path', () => {
    const a = version('20261129120501', { versionPath: '/p/.history/src/main_20261129120501.ts' });
    const b = version('20261129120501', { versionPath: '/q/.history/src/main_20261129120501.ts' });
    assert.deepEqual(olderFirst(b, a), [a, b]);
    assert.deepEqual(olderFirst(a, b), [a, b]);
  });
});
