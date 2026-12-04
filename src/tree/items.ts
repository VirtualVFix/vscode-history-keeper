// Turns a row spec into the `TreeItem` VS Code draws. The look itself is decided in `src/core/tree/rows.ts`.
import { ThemeColor, ThemeIcon, TreeItem, TreeItemCollapsibleState, Uri } from 'vscode';
import type { TreeNode } from '../core/tree/nodes';
import { rowFor, type RowEnv, type RowSpec } from '../core/tree/rows';

const COLLAPSIBLE = {
  none: TreeItemCollapsibleState.None,
  collapsed: TreeItemCollapsibleState.Collapsed,
  expanded: TreeItemCollapsibleState.Expanded,
} as const;

/** The `TreeItem` of a row spec. Its `id` is the node's, so VS Code keeps expansion and selection across refreshes. */
export function itemFromSpec(spec: RowSpec): TreeItem {
  const item = new TreeItem(spec.label, COLLAPSIBLE[spec.collapsible]);
  item.id = spec.id;
  item.contextValue = spec.contextValue;
  if (spec.description !== undefined) {
    item.description = spec.description;
  }
  if (spec.tooltip !== undefined) {
    item.tooltip = spec.tooltip;
  }
  if (spec.resourcePath !== undefined) {
    item.resourceUri = Uri.file(spec.resourcePath);
    item.iconPath = ThemeIcon.File;
  }
  if (spec.icon !== undefined) {
    item.iconPath = spec.iconColor === undefined ? new ThemeIcon(spec.icon) : new ThemeIcon(spec.icon, new ThemeColor(spec.iconColor));
  }
  if (spec.ariaLabel !== undefined) {
    item.accessibilityInformation = { label: spec.ariaLabel };
  }
  if (spec.command !== undefined) {
    item.command = { command: spec.command.command, title: spec.command.title, arguments: [...spec.command.arguments] };
  }
  return item;
}

/** The `TreeItem` of `node` as `env` sees it. */
export function treeItemFor(node: TreeNode, env: RowEnv): TreeItem {
  return itemFromSpec(rowFor(node, env));
}
