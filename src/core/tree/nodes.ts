// The elements of the History view. VS Code passes an element to the commands of its row, so version and file rows
// have the shape of `VersionTarget` and `FileTarget`.
import type { ProjectInfo, Version } from '../../model';

/** A date group, in the order the view lists them. */
export type DateGroup = 'today' | 'yesterday' | 'thisWeek' | 'thisMonth' | 'older';

/** A project row: only in a window with more than one project, under every filter but Current File. */
export interface ProjectNode {
  readonly kind: 'project';
  readonly project: ProjectInfo;
}

/** A date group row. */
export interface GroupNode {
  readonly kind: 'group';
  readonly group: DateGroup;
  /** The project root the group belongs to, or `''` under Current File. Keeps ids unique across projects. */
  readonly scope: string;
}

/** A file row, a `FileTarget` for the commands. Not under Current File. */
export interface FileNode {
  readonly kind: 'file';
  readonly sourcePath: string;
  readonly deleted: boolean;
  readonly project: ProjectInfo;
  /** How many versions the file has in all. */
  readonly versionCount: number;
}

/** A version row, a `VersionTarget` for the commands. */
export interface VersionNode {
  readonly kind: 'version';
  readonly version: Version;
  /** True when the source file is gone: a click then opens the version instead of comparing it. */
  readonly deleted: boolean;
}

/** The last row of a paged list: shows the next page of `sourcePath`'s versions. */
export interface ShowMoreNode {
  readonly kind: 'showMore';
  readonly sourcePath: string;
  /** How many versions are still hidden. */
  readonly hidden: number;
}

/** Any row of the History view. */
export type TreeNode = ProjectNode | GroupNode | FileNode | VersionNode | ShowMoreNode;

/** The row's `TreeItem.id`: unique in the view and stable across refreshes, so VS Code keeps expansion and selection. */
export function nodeId(node: TreeNode): string {
  // A prefix per kind keeps a file and a version with equal paths apart. Counts and flags stay out, so ids survive refreshes.
  switch (node.kind) {
    case 'project':
      return `project:${node.project.root}`;
    case 'group':
      return `group:${node.scope}:${node.group}`;
    case 'file':
      return `file:${node.sourcePath}`;
    case 'version':
      return `version:${node.version.versionPath}`;
    case 'showMore':
      return `showMore:${node.sourcePath}`;
  }
}
