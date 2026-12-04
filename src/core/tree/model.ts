// Builds the History view's rows from the history the store gave, for one filter. Pure, so mocha tests every layout.
import type { FileHistory, ProjectInfo, TreeFilter, Version } from '../../model';
import { DATE_GROUPS, dateGroupOf } from './dateGroups';
import { patternMatcher, relativeToProject } from './filters';
import { nodeId, type DateGroup, type FileNode, type GroupNode, type ShowMoreNode, type TreeNode, type VersionNode } from './nodes';

/** The file Current File shows. */
export interface CurrentFile {
  readonly sourcePath: string;
  /** Newest first. */
  readonly versions: readonly Version[];
  /** True when the file is gone from disk, as when the active editor is a version of a deleted file. */
  readonly deleted: boolean;
}

/** One open project and every file with history in it, as `store.listFiles` gave them. */
export interface ProjectFiles {
  readonly project: ProjectInfo;
  readonly files: readonly FileHistory[];
}

/** Everything one build needs. */
export interface TreeInput {
  readonly filter: TreeFilter;
  /** The clock, for the date groups. */
  readonly now: number;
  /** `tree.pageSize`: versions per file before a Show More row. At least 1. */
  readonly pageSize: number;
  /** Extra pages shown per source path, from Show More. Missing means none. */
  readonly pages: ReadonlyMap<string, number>;
  /** Current File only: the file shown, or undefined when there's none. */
  readonly current?: CurrentFile;
  /** Every filter but Current File: the open projects in workspace order. Outside files are never here. */
  readonly projects: readonly ProjectFiles[];
}

/** The built rows. Lookups take the node objects the model gave, or any node with the same `nodeId`. */
export interface TreeModel {
  readonly roots: readonly TreeNode[];
  /** The rows under `node`, or `[]` for a leaf or a node the model doesn't know. */
  children(node: TreeNode): readonly TreeNode[];
  /** The row above `node`, undefined for a root or a node the model doesn't know. */
  parent(node: TreeNode): TreeNode | undefined;
}

/**
 * The rows for `input`.
 *
 * - Current File: date groups (only the non-empty ones, in `DATE_GROUPS` order) with the file's version rows, newest
 *   first. Only the first `pageSize * (1 + pages)` versions show, then a Show More root row after the groups. No file
 *   or no versions: no rows.
 * - All, Specific File, Deleted Files: the files of each project that pass the filter (Specific File by its pattern on
 *   the path relative to the project, Deleted Files only deleted ones), in date groups by their newest version, newest
 *   file first, each file row holding its version rows, paged like Current File with a Show More row last under the
 *   file. With more than one open project (`projects.length > 1`), project rows lead, only for projects with rows under
 *   them, even when just one has; with one open project, the groups are the roots. Input files come newest first, as
 *   `store.listFiles` and `patchProjects` give them, and keep that order inside each group.
 */
export function buildTree(input: TreeInput): TreeModel {
  const builder = new Builder(input);
  const roots = input.filter.kind === 'currentFile' ? builder.currentFileRoots() : builder.projectRoots();
  return builder.finish(roots);
}

/** Collects rows with their parents and children, keyed by id so a copy of a row finds the same entries. */
class Builder {
  private readonly childrenById = new Map<string, readonly TreeNode[]>();
  private readonly parentById = new Map<string, TreeNode>();

  constructor(private readonly input: TreeInput) {}

  finish(roots: readonly TreeNode[]): TreeModel {
    const { childrenById, parentById } = this;
    return {
      roots,
      children: (node) => childrenById.get(nodeId(node)) ?? [],
      parent: (node) => parentById.get(nodeId(node)),
    };
  }

  /** Records `children` under `parent`. */
  private adopt(parent: TreeNode, children: readonly TreeNode[]): void {
    const parentId = nodeId(parent);
    this.childrenById.set(parentId, children);
    for (const child of children) {
      this.parentById.set(nodeId(child), parent);
    }
  }

  /** How many versions of `sourcePath` show: a page, and a page more for each Show More. */
  private shownCount(sourcePath: string): number {
    return Math.max(1, this.input.pageSize) * (1 + (this.input.pages.get(sourcePath) ?? 0));
  }

  /** The first page(s) of `versions` as rows, and the Show More row when some stay hidden. */
  private versionRows(
    sourcePath: string,
    versions: readonly Version[],
    deleted: boolean,
  ): { rows: VersionNode[]; showMore: ShowMoreNode | undefined } {
    const shown = versions.slice(0, this.shownCount(sourcePath));
    const hidden = versions.length - shown.length;
    return {
      rows: shown.map((version) => ({ kind: 'version', version, deleted })),
      showMore: hidden > 0 ? { kind: 'showMore', sourcePath, hidden } : undefined,
    };
  }

  currentFileRoots(): TreeNode[] {
    const { current, now } = this.input;
    if (current === undefined || current.versions.length === 0) {
      return [];
    }
    const { rows, showMore } = this.versionRows(current.sourcePath, current.versions, current.deleted);
    const byGroup = new Map<DateGroup, VersionNode[]>();
    for (const row of rows) {
      pushTo(byGroup, dateGroupOf(row.version.time, now), row);
    }
    const roots: TreeNode[] = this.groupRows('', byGroup);
    if (showMore !== undefined) {
      roots.push(showMore);
    }
    return roots;
  }

  projectRoots(): TreeNode[] {
    const { projects } = this.input;
    const passes = fileFilter(this.input.filter);
    const roots: TreeNode[] = [];
    for (const entry of projects) {
      const groups = this.fileGroups(entry, entry.files.filter((file) => passes(entry.project, file)));
      if (groups.length === 0) {
        continue;
      }
      if (projects.length > 1) {
        const projectNode: TreeNode = { kind: 'project', project: entry.project };
        this.adopt(projectNode, groups);
        roots.push(projectNode);
      } else {
        roots.push(...groups);
      }
    }
    return roots;
  }

  /** The date group rows of `files`, each holding its file rows. */
  private fileGroups(entry: ProjectFiles, files: readonly FileHistory[]): GroupNode[] {
    const byGroup = new Map<DateGroup, FileNode[]>();
    for (const file of files) {
      const newest = file.versions[0];
      if (newest === undefined) {
        continue;
      }
      pushTo(byGroup, dateGroupOf(newest.time, this.input.now), this.fileRow(entry.project, file));
    }
    return this.groupRows(entry.project.root, byGroup);
  }

  /** The row of `file`, adopting its version rows and its Show More row. */
  private fileRow(project: ProjectInfo, file: FileHistory): FileNode {
    const node: FileNode = { kind: 'file', sourcePath: file.sourcePath, deleted: file.deleted, project, versionCount: file.versions.length };
    const { rows, showMore } = this.versionRows(file.sourcePath, file.versions, file.deleted);
    this.adopt(node, showMore === undefined ? rows : [...rows, showMore]);
    return node;
  }

  /** Group rows for the non-empty groups of `byGroup`, in the view's order, each adopting its rows. */
  private groupRows(scope: string, byGroup: ReadonlyMap<DateGroup, readonly TreeNode[]>): GroupNode[] {
    const groups: GroupNode[] = [];
    for (const group of DATE_GROUPS) {
      const rows = byGroup.get(group);
      if (rows !== undefined && rows.length > 0) {
        const node: GroupNode = { kind: 'group', group, scope };
        this.adopt(node, rows);
        groups.push(node);
      }
    }
    return groups;
  }
}

/** The test a file of a project must pass to show under `filter`, which isn't Current File. Files without versions never show. */
function fileFilter(filter: TreeFilter): (project: ProjectInfo, file: FileHistory) => boolean {
  if (filter.kind === 'deletedFiles') {
    return (_project, file) => file.versions.length > 0 && file.deleted;
  }
  if (filter.kind === 'specificFile') {
    const matches = patternMatcher(filter.pattern);
    return (project, file) => file.versions.length > 0 && matches(relativeToProject(project.root, file.sourcePath));
  }
  return (_project, file) => file.versions.length > 0;
}

/** Appends `value` to the list `key` holds in `map`. */
function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [value]);
  } else {
    list.push(value);
  }
}
