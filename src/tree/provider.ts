// The data provider both History views share: rows and children from the model the controller built last.
import { EventEmitter, TreeItemCollapsibleState, type TreeDataProvider, type TreeItem } from 'vscode';
import type { TreeNode } from '../core/tree/nodes';
import type { TreeModel } from '../core/tree/model';
import type { RowEnv } from '../core/tree/rows';
import { treeItemFor } from './items';
import type { RowSnapshot } from './testHooks';

/** What the provider reads from the controller: the model and the environment it was built with. */
export interface ProviderSource {
  model(): TreeModel;
  rowEnv(): RowEnv;
}

/** The data provider of the History views. */
export class HistoryProvider implements TreeDataProvider<TreeNode> {
  private readonly changed = new EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly source: ProviderSource) {}

  /** Tells both views to ask for their rows again. Row ids keep expansion and selection. */
  refresh(): void {
    this.changed.fire(undefined);
  }

  getTreeItem(node: TreeNode): TreeItem {
    return treeItemFor(node, this.source.rowEnv());
  }

  getChildren(node?: TreeNode): TreeNode[] {
    const model = this.source.model();
    return [...(node === undefined ? model.roots : model.children(node))];
  }

  // `reveal` needs it to walk from a root down to the row.
  getParent(node: TreeNode): TreeNode | undefined {
    return this.source.model().parent(node);
  }

  /** The root rows with the rows under each one that can expand, as drawn now. */
  snapshot(): RowSnapshot[] {
    return this.snapshotOf(this.getChildren());
  }

  private snapshotOf(nodes: readonly TreeNode[]): RowSnapshot[] {
    return nodes.map((node) => {
      const item = this.getTreeItem(node);
      if (item.collapsibleState === undefined || item.collapsibleState === TreeItemCollapsibleState.None) {
        return { node, item };
      }
      return { node, item, children: this.snapshotOf(this.getChildren(node)) };
    });
  }

  dispose(): void {
    this.changed.dispose();
  }
}
