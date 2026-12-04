// What each row of the History view looks like: label, description, tooltip, icon, menus and click. Pure, so the
// `TreeItem` code in `src/tree/items.ts` only copies fields.
import * as path from 'node:path';
import { COMMANDS, TREE_ITEM_CONTEXT } from '../../constants';
import type { TreeFilter, VersionKind } from '../../model';
import { kindLabel } from '../rules/versionItems';
import { dateGroupLabel, fullTimeText, versionTimeLabel } from './dateGroups';
import { relativeToProject } from './filters';
import { nodeId, type FileNode, type ProjectNode, type ShowMoreNode, type TreeNode, type VersionNode } from './nodes';

/** What a row's look depends on besides its node. */
export interface RowEnv {
  readonly filter: TreeFilter;
  readonly now: number;
  /** For dates. Undefined: the runtime default. */
  readonly locale: string | undefined;
}

/** A command a row runs on click. */
export interface RowCommand {
  readonly command: string;
  readonly title: string;
  readonly arguments: readonly unknown[];
}

/** One row, ready to become a `TreeItem`. */
export interface RowSpec {
  /** `nodeId(node)`. */
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  /** A codicon id (`history`, `save`) for a `ThemeIcon`. Undefined for file rows, which take the file icon theme's icon from `resourcePath`. */
  readonly icon?: string;
  /** A theme color id (`charts.purple`) for `icon`. Undefined: the icon takes the row's text color. */
  readonly iconColor?: string;
  /** What a screen reader says for the row. Version rows have one: the icon says the kind and the agent, and a reader can't see it. */
  readonly ariaLabel?: string;
  /** File rows: the source file, for the file icon theme. */
  readonly resourcePath?: string;
  /** A `TREE_ITEM_CONTEXT` value. */
  readonly contextValue: string;
  readonly collapsible: 'none' | 'collapsed' | 'expanded';
  readonly command?: RowCommand;
}

/**
 * The codicon of each version kind. Every id exists in VS Code 1.81. A save is the hollow dot the Timeline view uses
 * for saves, so the many plain saves stay quiet and the rarer kinds stand out: the filled dot of
 * the first version, a pencil for an edit made outside VS Code, the undo arrow of the Restore action, a bookmark.
 */
export const KIND_ICONS: Readonly<Record<VersionKind, string>> = {
  save: 'circle-outline',
  original: 'circle-filled',
  disk: 'edit',
  beforeRestore: 'discard',
  checkpoint: 'bookmark',
};

/** The icon color of a version an agent wrote, so the user can pick out agent edits at a glance. A 1.81 theme color with light, dark and high contrast values. */
export const AGENT_ICON_COLOR = 'charts.purple';

/**
 * The row of `node`.
 *
 * - Version: label from `versionTimeLabel`, description the note (else the kind label, which is empty for `save`),
 *   icon from `KIND_ICONS`, in `AGENT_ICON_COLOR` for `source: agent`. Tooltip lines: the full time, the kind (`Save`
 *   for a plain save), `Written by an agent` for an agent version, the note, the source path. The aria label joins the
 *   time, the kind, the note and `written by an agent`, so a screen reader hears what the icon shows. Context
 *   `version.agent` for `source: agent`, else `version`. Click: `historyKeeper.open` with the node when the source is
 *   deleted or the filter is Deleted Files, else `historyKeeper.compareToCurrent`.
 * - File: base name, description the folder relative to its project, then `deleted` for a deleted file outside the
 *   Deleted Files filter (where every file is, so the mark is left out). Tooltip: the path, the version count,
 *   `Deleted`. The icon comes from the file icon theme. Context `deletedFile` or `file`, collapsed.
 * - Group: `dateGroupLabel`, context `dateGroup`, expanded.
 * - Project: its name, its root in the tooltip, context `project`, expanded.
 * - Show More: label `Show more`, description `3 older versions` (`1 older version` for one), context `showMore`,
 *   click `historyKeeper.showMore` with the node.
 */
export function rowFor(node: TreeNode, env: RowEnv): RowSpec {
  const id = nodeId(node);
  switch (node.kind) {
    case 'version':
      return versionRow(id, node, env);
    case 'file':
      return fileRow(id, node, env);
    case 'group':
      return { id, label: dateGroupLabel(node.group), contextValue: TREE_ITEM_CONTEXT.dateGroup, collapsible: 'expanded' };
    case 'project':
      return projectRow(id, node);
    case 'showMore':
      return showMoreRow(id, node);
  }
}

/** `1 version`, `3 versions`. */
function versionsText(count: number): string {
  return count === 1 ? '1 version' : `${count} versions`;
}

function versionRow(id: string, node: VersionNode, env: RowEnv): RowSpec {
  const { version } = node;
  const kind = kindLabel(version.kind);
  const note = version.note ?? '';
  const description = note !== '' ? note : kind;
  // A deleted source has nothing to compare with, so the click opens the version.
  const opens = node.deleted || env.filter.kind === 'deletedFiles';
  const agent = version.source === 'agent';
  const label = versionTimeLabel(version.time, env.now, env.locale);
  const kindText = kind === '' ? 'Save' : kind;
  const tooltip = [fullTimeText(version.time, env.locale), kindText];
  if (agent) {
    tooltip.push('Written by an agent');
  }
  if (note !== '') {
    tooltip.push(note);
  }
  tooltip.push(version.sourcePath);
  return {
    id,
    label,
    ...(description === '' ? {} : { description }),
    tooltip: tooltip.join('\n'),
    icon: KIND_ICONS[version.kind],
    // The icon and its color say nothing to a screen reader, so the kind and the agent are named in words.
    ariaLabel: [label, kindText, note, agent ? 'written by an agent' : ''].filter((part) => part !== '').join(', '),
    ...(agent ? { iconColor: AGENT_ICON_COLOR } : {}),
    contextValue: agent ? TREE_ITEM_CONTEXT.versionAgent : TREE_ITEM_CONTEXT.version,
    collapsible: 'none',
    command: opens
      ? { command: COMMANDS.open, title: 'Open Version', arguments: [node] }
      : { command: COMMANDS.compareToCurrent, title: 'Compare with Current', arguments: [node] },
  };
}

function fileRow(id: string, node: FileNode, env: RowEnv): RowSpec {
  const folder = relativeToProject(node.project.root, path.dirname(node.sourcePath));
  // Under Deleted Files every file is deleted, so saying it on each row is noise.
  const markDeleted = node.deleted && env.filter.kind !== 'deletedFiles';
  const description = [folder, markDeleted ? 'deleted' : ''].filter((part) => part !== '').join(' · ');
  const tooltip = [node.sourcePath, versionsText(node.versionCount)];
  if (node.deleted) {
    tooltip.push('Deleted');
  }
  return {
    id,
    label: path.basename(node.sourcePath),
    ...(description === '' ? {} : { description }),
    tooltip: tooltip.join('\n'),
    resourcePath: node.sourcePath,
    contextValue: node.deleted ? TREE_ITEM_CONTEXT.deletedFile : TREE_ITEM_CONTEXT.file,
    collapsible: 'collapsed',
  };
}

function projectRow(id: string, node: ProjectNode): RowSpec {
  return { id, label: node.project.name, tooltip: node.project.root, contextValue: TREE_ITEM_CONTEXT.project, collapsible: 'expanded' };
}

function showMoreRow(id: string, node: ShowMoreNode): RowSpec {
  // The list is newest first, so what's hidden is older. A click shows the next page, which may be fewer than all of them.
  const older = node.hidden === 1 ? '1 older version' : `${node.hidden} older versions`;
  return {
    id,
    label: 'Show more',
    description: older,
    contextValue: TREE_ITEM_CONTEXT.showMore,
    collapsible: 'none',
    command: { command: COMMANDS.showMore, title: 'Show More', arguments: [node] },
  };
}
