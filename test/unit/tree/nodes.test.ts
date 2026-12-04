// Row ids of the History view: unique in the view and stable across refreshes.
import * as assert from 'node:assert/strict';
import { nodeId, type FileNode, type GroupNode, type ProjectNode, type ShowMoreNode, type TreeNode, type VersionNode } from '../../../src/core/tree/nodes';
import { ALPHA, BETA, P, local, version } from './helpers';

const SOURCE = '/p/src/main.ts';
const V1 = version(SOURCE, local(2026, 12, 17, 12, 5, 1));
const V2 = version(SOURCE, local(2026, 12, 17, 12, 5, 2));

const versionNode: VersionNode = { kind: 'version', version: V1, deleted: false };
const fileNode: FileNode = { kind: 'file', sourcePath: SOURCE, deleted: false, project: P, versionCount: 3 };
const showMoreNode: ShowMoreNode = { kind: 'showMore', sourcePath: SOURCE, hidden: 4 };
const groupNode: GroupNode = { kind: 'group', group: 'today', scope: P.root };
const projectNode: ProjectNode = { kind: 'project', project: P };

describe('nodeId', () => {
  it('gives every kind of row its own id for the same path', () => {
    const ids = [versionNode, fileNode, showMoreNode, groupNode, projectNode].map(nodeId);
    assert.equal(new Set(ids).size, ids.length, ids.join(' | '));
  });

  it('gives two versions of one file different ids', () => {
    assert.notEqual(nodeId({ kind: 'version', version: V1, deleted: false }), nodeId({ kind: 'version', version: V2, deleted: false }));
  });

  it('gives a version and a file whose paths are equal different ids', () => {
    const odd: FileNode = { kind: 'file', sourcePath: V1.versionPath, deleted: false, project: P, versionCount: 1 };
    assert.notEqual(nodeId(versionNode), nodeId(odd));
  });

  it('gives two files different ids', () => {
    const other: FileNode = { ...fileNode, sourcePath: '/p/src/other.ts' };
    assert.notEqual(nodeId(fileNode), nodeId(other));
  });

  it('gives the Show More rows of two files different ids', () => {
    const other: ShowMoreNode = { ...showMoreNode, sourcePath: '/p/src/other.ts' };
    assert.notEqual(nodeId(showMoreNode), nodeId(other));
  });

  it('gives each date group of one scope its own id', () => {
    const groups = (['today', 'yesterday', 'thisWeek', 'thisMonth', 'older'] as const).map((group) =>
      nodeId({ kind: 'group', group, scope: P.root }),
    );
    assert.equal(new Set(groups).size, groups.length);
  });

  it('gives the same group of two projects different ids', () => {
    assert.notEqual(
      nodeId({ kind: 'group', group: 'today', scope: ALPHA.root }),
      nodeId({ kind: 'group', group: 'today', scope: BETA.root }),
    );
  });

  it('gives a Current File group and a project group different ids', () => {
    assert.notEqual(
      nodeId({ kind: 'group', group: 'today', scope: '' }),
      nodeId({ kind: 'group', group: 'today', scope: P.root }),
    );
  });

  it('gives two projects different ids', () => {
    assert.notEqual(nodeId({ kind: 'project', project: ALPHA }), nodeId({ kind: 'project', project: BETA }));
  });

  it('gives a project and a file with the same path different ids', () => {
    const rootFile: FileNode = { ...fileNode, sourcePath: P.root };
    assert.notEqual(nodeId(projectNode), nodeId(rootFile));
  });

  it('gives a structurally equal copy the same id', () => {
    const nodes: TreeNode[] = [versionNode, fileNode, showMoreNode, groupNode, projectNode];
    for (const node of nodes) {
      assert.equal(nodeId(structuredClone(node)), nodeId(node), node.kind);
    }
  });

  it('keeps a Show More id when the hidden count changes', () => {
    assert.equal(nodeId({ ...showMoreNode, hidden: 1 }), nodeId(showMoreNode));
  });

  it('keeps a file id when its version count changes', () => {
    assert.equal(nodeId({ ...fileNode, versionCount: 10 }), nodeId(fileNode));
  });

  it('keeps a file id when the file is deleted', () => {
    assert.equal(nodeId({ ...fileNode, deleted: true }), nodeId(fileNode));
  });

  it('keeps a version id when its source is deleted', () => {
    assert.equal(nodeId({ ...versionNode, deleted: true }), nodeId(versionNode));
  });

  it('keeps a version id when its note changes', () => {
    const noted: VersionNode = { ...versionNode, version: { ...V1, kind: 'checkpoint', note: 'before refactor' } };
    assert.equal(nodeId(noted), nodeId(versionNode));
  });
});
