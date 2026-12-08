// The History view's entry point: the view in the Explorer and in its own container, and its commands.
import { ExtensionMode } from 'vscode';
import type { ActivateTree } from '../contracts';
import { registerTreeCommands } from './commands';
import { HistoryTree } from './historyTree';
import type { TreeTestHooks } from './testHooks';
import { createDefaultUi } from './ui';

/** Sets up the History view in the Explorer and in its own container. */
export const activateTree: ActivateTree = (context, store, log, served) => {
  const ui = createDefaultUi();
  const tree = new HistoryTree(context.workspaceState, store, log, served);
  context.subscriptions.push(tree, ...registerTreeCommands(tree, store, ui));
  if (context.extensionMode !== ExtensionMode.Test) {
    return { selection: tree };
  }
  const testHooks: TreeTestHooks = {
    views: { explorer: tree.explorer, container: tree.container },
    provider: tree.provider,
    ui,
    filter: () => tree.filter(),
    state: () => tree.state(),
    rows: () => tree.rows(),
    idle: () => tree.idle(),
    selected: () => tree.selected(),
    setNow: (now) => tree.setNow(now),
  };
  return { selection: tree, testHooks };
};
