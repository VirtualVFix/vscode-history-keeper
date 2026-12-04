// Shared builders for the History view unit tests: local times, versions, file histories and tree walks.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { FileHistory, ProjectInfo, Version, VersionKind, VersionSource } from '../../../src/model';
import type { TreeModel } from '../../../src/core/tree/model';
import type { TreeNode } from '../../../src/core/tree/nodes';

/** A local time from date parts, with a 1-based month so the tests read like calendar dates. */
export function local(year: number, month: number, day: number, hours = 12, minutes = 0, seconds = 0, ms = 0): number {
  return new Date(year, month - 1, day, hours, minutes, seconds, ms).getTime();
}

/** The 14-digit `yyyyMMddHHmmss` local timestamp of `time`, as in a version's file name. */
export function stamp(time: number): string {
  const date = new Date(time);
  const two = (value: number): string => String(value).padStart(2, '0');
  return (
    String(date.getFullYear()) +
    two(date.getMonth() + 1) +
    two(date.getDate()) +
    two(date.getHours()) +
    two(date.getMinutes()) +
    two(date.getSeconds())
  );
}

/** The project most tests use. */
export const P: ProjectInfo = { name: 'p', root: '/p' };
/** A second open project. */
export const ALPHA: ProjectInfo = { name: 'alpha', root: '/w/alpha' };
/** A third open project. */
export const BETA: ProjectInfo = { name: 'beta', root: '/w/beta' };

/** What a test version may set besides its file and time. */
export interface VersionExtra {
  readonly kind?: VersionKind;
  readonly note?: string;
  readonly source?: VersionSource;
  /** The project root the version's `.history` folder sits in. Default `/p`. */
  readonly root?: string;
}

/** A version of `sourcePath` at `time`, stored like project mode: `<root>/.history/<dir>/<name>_<timestamp><ext>`. */
export function version(sourcePath: string, time: number, extra: VersionExtra = {}): Version {
  const root = extra.root ?? P.root;
  const timestamp = stamp(time);
  const parsed = path.parse(sourcePath);
  const relativeDir = path.relative(root, parsed.dir);
  const versionPath = path.join(root, '.history', relativeDir, `${parsed.name}_${timestamp}${parsed.ext}`);
  const result: { -readonly [K in keyof Version]: Version[K] } = {
    sourcePath,
    versionPath,
    timestamp,
    time,
    kind: extra.kind ?? 'save',
  };
  if (extra.note !== undefined) {
    result.note = extra.note;
  }
  if (extra.source !== undefined) {
    result.source = extra.source;
  }
  return result;
}

/** Versions of `sourcePath` at `times`, newest first whatever order the times come in. */
export function versions(sourcePath: string, times: readonly number[], root = P.root): Version[] {
  return [...times].sort((a, b) => b - a).map((time) => version(sourcePath, time, { root }));
}

/** A file of `project` at `relativePath` with versions at `times`, newest first. */
export function fileHistory(project: ProjectInfo, relativePath: string, times: readonly number[], deleted = false): FileHistory {
  const sourcePath = path.join(project.root, relativePath);
  return { sourcePath, project, versions: versions(sourcePath, times, project.root), deleted };
}

/** Element `index` of `items`, failing the test when it isn't there. */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined, `expected an element at index ${index} of ${items.length}`);
  return item;
}

/** A short text for a node, for tree outlines. */
export function describeNode(node: TreeNode): string {
  switch (node.kind) {
    case 'project':
      return `project ${node.project.name}`;
    case 'group':
      return `group ${node.group}`;
    case 'file':
      return `file ${node.sourcePath}`;
    case 'version':
      return `version ${node.version.timestamp}`;
    case 'showMore':
      return `showMore ${node.hidden}`;
  }
}

/** The whole tree as indented lines, two spaces per level, roots first then depth first. */
export function outline(model: TreeModel): string[] {
  const lines: string[] = [];
  const visit = (nodes: readonly TreeNode[], depth: number): void => {
    for (const node of nodes) {
      lines.push(`${'  '.repeat(depth)}${describeNode(node)}`);
      visit(model.children(node), depth + 1);
    }
  };
  visit(model.roots, 0);
  return lines;
}

/** Every node of the tree with its parent (undefined for roots), depth first. */
export function walk(model: TreeModel): { readonly node: TreeNode; readonly parent: TreeNode | undefined }[] {
  const result: { node: TreeNode; parent: TreeNode | undefined }[] = [];
  const visit = (nodes: readonly TreeNode[], parent: TreeNode | undefined): void => {
    for (const node of nodes) {
      result.push({ node, parent });
      visit(model.children(node), node);
    }
  };
  visit(model.roots, undefined);
  return result;
}
