// Wires the three sections together: the store first, then the tree, then the hooks and commands, which read the tree's selection.
import { ExtensionMode, window, type ExtensionContext } from 'vscode';
import { OUTPUT_CHANNEL } from './constants';
import type { HistoryKeeperApi } from './contracts';
import { activateHooks } from './hooks';
import { activateStorage } from './storage';
import { activateTree } from './tree';

/** Starts History Keeper. Returns the store, plus each section's test hooks in test mode. */
export function activate(context: ExtensionContext): HistoryKeeperApi {
  const log = window.createOutputChannel(OUTPUT_CHANNEL, { log: true });
  context.subscriptions.push(log);
  const storage = activateStorage(context, log);
  const tree = activateTree(context, storage.store, log);
  const hooks = activateHooks(context, storage.store, tree.selection, log);
  if (context.extensionMode !== ExtensionMode.Test) {
    return { store: storage.store };
  }
  return { store: storage.store, test: { storage: storage.testHooks, hooks: hooks.testHooks, tree: tree.testHooks } };
}

/** Nothing to flush: every store write completes before its call returns. */
export function deactivate(): void {
  // Disposables in `context.subscriptions` close the watchers.
}
