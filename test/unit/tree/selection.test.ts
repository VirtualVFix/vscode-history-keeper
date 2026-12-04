// What Compare Selected reads from the History view: the selected version rows of the view the user sees.
import * as assert from 'node:assert/strict';
import type { TreeNode, VersionNode } from '../../../src/core/tree/nodes';
import { selectedVersions, type SelectableView } from '../../../src/core/tree/selection';
import { P, local, version } from './helpers';

const MAIN = '/p/src/main.ts';
const OTHER = '/p/src/other.ts';

/** A version row of `sourcePath` at `time`. */
function row(sourcePath: string, time: number): VersionNode {
  return { kind: 'version', version: version(sourcePath, time), deleted: false };
}

const NEWER = row(MAIN, local(2026, 12, 17, 14));
const OLDER = row(MAIN, local(2026, 12, 16, 9));
const FROM_OTHER = row(OTHER, local(2026, 12, 15, 9));
const FILE_ROW: TreeNode = { kind: 'file', sourcePath: MAIN, deleted: false, project: P, versionCount: 2 };
const GROUP_ROW: TreeNode = { kind: 'group', group: 'today', scope: '' };
const SHOW_MORE_ROW: TreeNode = { kind: 'showMore', sourcePath: MAIN, hidden: 3 };
const PROJECT_ROW: TreeNode = { kind: 'project', project: P };

/** A fake view. */
function view(visible: boolean, selection: readonly TreeNode[]): SelectableView {
  return { visible, selection };
}

describe('selectedVersions', () => {
  it('gives the versions of two selected rows in selection order', () => {
    assert.deepEqual(selectedVersions([view(true, [NEWER, OLDER])]), [NEWER.version, OLDER.version]);
  });

  it('keeps selection order when the older row was selected first', () => {
    assert.deepEqual(selectedVersions([view(true, [OLDER, NEWER])]), [OLDER.version, NEWER.version]);
  });

  it('gives versions of different files together', () => {
    assert.deepEqual(selectedVersions([view(true, [NEWER, FROM_OTHER])]), [NEWER.version, FROM_OTHER.version]);
  });

  it('skips file, group, Show More and project rows in the selection', () => {
    const selection = [FILE_ROW, NEWER, GROUP_ROW, SHOW_MORE_ROW, PROJECT_ROW, OLDER];
    assert.deepEqual(selectedVersions([view(true, selection)]), [NEWER.version, OLDER.version]);
  });

  it('gives nothing for a selection without version rows', () => {
    assert.deepEqual(selectedVersions([view(true, [FILE_ROW, GROUP_ROW])]), []);
  });

  it('reads the first visible view', () => {
    const explorer = view(false, [NEWER]);
    const container = view(true, [OLDER, FROM_OTHER]);
    assert.deepEqual(selectedVersions([explorer, container]), [OLDER.version, FROM_OTHER.version]);
  });

  it('reads the first view when both are visible', () => {
    assert.deepEqual(selectedVersions([view(true, [NEWER]), view(true, [OLDER])]), [NEWER.version]);
  });

  it('reads the first view when no view is visible', () => {
    assert.deepEqual(selectedVersions([view(false, [NEWER]), view(false, [OLDER])]), [NEWER.version]);
  });

  it('gives nothing for an empty selection', () => {
    assert.deepEqual(selectedVersions([view(true, []), view(false, [NEWER])]), []);
  });

  it('gives nothing without views', () => {
    assert.deepEqual(selectedVersions([]), []);
  });
});
