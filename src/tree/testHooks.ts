// What integration tests get as `api.test.tree`, only in test mode.
import type { TreeDataProvider, TreeItem, TreeView } from 'vscode';
import type { TreeNode } from '../core/tree/nodes';
import type { TreeFilter, Version } from '../model';

/** One drawn row and, when it can expand, the rows under it. */
export interface RowSnapshot {
  readonly node: TreeNode;
  readonly item: TreeItem;
  readonly children?: readonly RowSnapshot[];
}

/** The History view's prompts. Tests replace a field and put it back afterwards. */
export interface TreeUi {
  /** Asks for the Specific File pattern, starting from `current`. Undefined when the user cancels. */
  askPattern(current: string): Thenable<string | undefined>;
}

/** What the History view's context keys and description hold now. */
export interface TreeViewState {
  /** The description both views show. */
  readonly description: string | undefined;
  /** `historyKeeper.filter`. */
  readonly filter: string;
  /** `historyKeeper.currentFileHasHistory`: Current File shows a file with versions and the active editor stands for it. */
  readonly currentFileHasHistory: boolean;
  /** `historyKeeper.hasCurrentFile`: Current File shows a file, with or without versions. False under every other filter. */
  readonly hasCurrentFile: boolean;
  /** `historyKeeper.treeEmpty`: the view has no rows. */
  readonly treeEmpty: boolean;
}

/** `api.test.tree`. */
export interface TreeTestHooks {
  /** The two views: in the Explorer, and in the History Keeper container. */
  readonly views: { readonly explorer: TreeView<TreeNode>; readonly container: TreeView<TreeNode> };
  /** The data provider both views share. */
  readonly provider: TreeDataProvider<TreeNode>;
  /** The prompts. Replace `askPattern` to answer the Specific File input box. */
  readonly ui: TreeUi;
  /** The active filter. */
  filter(): TreeFilter;
  /** What `VersionSelection.selected()` returns now: the version rows selected in the visible view. */
  selected(): readonly Version[];
  /** The context keys and description as last set. */
  state(): TreeViewState;
  /** The root rows from the provider, each with its `children` filled in for every row that can expand. Waits for `idle()` first. */
  rows(): Promise<RowSnapshot[]>;
  /** Resolves when no refresh is running or waiting. */
  idle(): Promise<void>;
  /** Replaces the clock the date groups and labels use, and refreshes; undefined puts `Date.now` back. */
  setNow(now: (() => number) | undefined): Promise<void>;
}
