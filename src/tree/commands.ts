// The six History view commands: the four filters, Show More and Refresh. Each resolves after the refresh it caused.
import { commands, type Disposable } from 'vscode';
import { COMMANDS } from '../constants';
import type { HistoryStore } from '../contracts';
import type { ShowMoreNode } from '../core/tree/nodes';
import type { HistoryTree } from './historyTree';
import type { TreeUi } from './testHooks';

/** What a row passes to Show More: the row's own node. Anything else is ignored. */
function isShowMoreNode(arg: unknown): arg is ShowMoreNode {
  return typeof arg === 'object' && arg !== null && 'kind' in arg && arg.kind === 'showMore' && 'sourcePath' in arg && typeof arg.sourcePath === 'string';
}

/** Registers the `TREE_COMMANDS`. `ui` is read at each call, so a test that replaces one of its prompts takes effect. */
export function registerTreeCommands(tree: HistoryTree, store: HistoryStore, ui: TreeUi): Disposable[] {
  return [
    commands.registerCommand(COMMANDS.filterCurrentFile, () => tree.setFilter({ kind: 'currentFile' })),
    commands.registerCommand(COMMANDS.filterAll, () => tree.setFilter({ kind: 'all' })),
    commands.registerCommand(COMMANDS.filterSpecificFile, async () => {
      const filter = tree.filter();
      const answer = await ui.askPattern(filter.kind === 'specificFile' ? filter.pattern : '');
      const pattern = answer?.trim() ?? '';
      // Escape or an empty box keeps the filter in use.
      if (pattern !== '') {
        await tree.setFilter({ kind: 'specificFile', pattern });
      }
    }),
    commands.registerCommand(COMMANDS.filterDeletedFiles, () => tree.setFilter({ kind: 'deletedFiles' })),
    commands.registerCommand(COMMANDS.showMore, (arg: unknown) => (isShowMoreNode(arg) ? tree.showMore(arg) : undefined)),
    commands.registerCommand(COMMANDS.refresh, async () => {
      await store.sweep();
      await tree.refreshAll();
    }),
  ];
}
