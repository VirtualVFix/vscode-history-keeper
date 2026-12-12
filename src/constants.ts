// Ids History Keeper shares between sections. `test/unit/manifest.test.ts` checks them against `package.json`.

/** Every command, by the section that registers it. */
export const COMMANDS = {
  // B. Hooks and commands
  showAll: 'historyKeeper.showAll',
  showCurrent: 'historyKeeper.showCurrent',
  compareToCurrent: 'historyKeeper.compareToCurrent',
  compareToActive: 'historyKeeper.compareToActive',
  compareToPrevious: 'historyKeeper.compareToPrevious',
  compareSelected: 'historyKeeper.compareSelected',
  restore: 'historyKeeper.restore',
  restoreDeleted: 'historyKeeper.restoreDeleted',
  purge: 'historyKeeper.purge',
  relocateProject: 'historyKeeper.relocateProject',
  unpackArchives: 'historyKeeper.unpackArchives',
  saveCheckpoint: 'historyKeeper.saveCheckpoint',
  open: 'historyKeeper.open',
  openToSide: 'historyKeeper.openToSide',
  selectForCompare: 'historyKeeper.selectForCompare',
  compareWithSelected: 'historyKeeper.compareWithSelected',
  deleteVersion: 'historyKeeper.deleteVersion',
  deleteFileHistory: 'historyKeeper.deleteFileHistory',
  // C. Tree view
  filterCurrentFile: 'historyKeeper.filterCurrentFile',
  filterAll: 'historyKeeper.filterAll',
  filterSpecificFile: 'historyKeeper.filterSpecificFile',
  filterDeletedFiles: 'historyKeeper.filterDeletedFiles',
  showMore: 'historyKeeper.showMore',
  refresh: 'historyKeeper.refresh',
  // Metrics
  showMetrics: 'historyKeeper.showMetrics',
} as const;

/** Commands section B registers. */
export const HOOK_COMMANDS = [
  COMMANDS.showAll,
  COMMANDS.showCurrent,
  COMMANDS.compareToCurrent,
  COMMANDS.compareToActive,
  COMMANDS.compareToPrevious,
  COMMANDS.compareSelected,
  COMMANDS.restore,
  COMMANDS.restoreDeleted,
  COMMANDS.purge,
  COMMANDS.relocateProject,
  COMMANDS.unpackArchives,
  COMMANDS.saveCheckpoint,
  COMMANDS.open,
  COMMANDS.openToSide,
  COMMANDS.selectForCompare,
  COMMANDS.compareWithSelected,
  COMMANDS.deleteVersion,
  COMMANDS.deleteFileHistory,
] as const;

/** Commands section C registers. */
export const TREE_COMMANDS = [
  COMMANDS.filterCurrentFile,
  COMMANDS.filterAll,
  COMMANDS.filterSpecificFile,
  COMMANDS.filterDeletedFiles,
  COMMANDS.showMore,
  COMMANDS.refresh,
] as const;

/** Commands the metrics section registers. */
export const METRICS_COMMANDS = [COMMANDS.showMetrics] as const;

/** Context keys set with `setContext`, and who sets them. */
export const CONTEXT_KEYS = {
  /** C: the active filter's kind, a `TreeFilterKind`. */
  filter: 'historyKeeper.filter',
  /** C: the Current File filter shows a file that has versions and the active editor stands for it. */
  currentFileHasHistory: 'historyKeeper.currentFileHasHistory',
  /** C: the Current File filter shows a file, with or without versions, so the welcome text can tell the two apart. */
  hasCurrentFile: 'historyKeeper.hasCurrentFile',
  /** C: the view has nothing to show, so its welcome text shows. */
  treeEmpty: 'historyKeeper.treeEmpty',
  /** B: a version was picked with Select for Compare. */
  hasSelectedForCompare: 'historyKeeper.hasSelectedForCompare',
} as const;

/** `TreeItem.contextValue` of each row kind, matched by `view/item/context` menus. Version rows start with `version`. */
export const TREE_ITEM_CONTEXT = {
  version: 'version',
  /** A version an agent wrote (`source: agent`). */
  versionAgent: 'version.agent',
  file: 'file',
  deletedFile: 'deletedFile',
  dateGroup: 'dateGroup',
  project: 'project',
  showMore: 'showMore',
} as const;

/** The two views, one per `tree.location`. */
export const VIEW_IDS = {
  explorer: 'historyKeeper.explorer',
  container: 'historyKeeper.view',
} as const;

/** URI scheme of read-only history documents. */
export const HISTORY_SCHEME = 'historykeeper';

/** `<publisher>.<name>` from `package.json`. */
export const EXTENSION_ID = 'virtualvfix.vscode-history-keeper';

/** Settings section: every setting is `historyKeeper.<key>`. */
export const CONFIG_SECTION = 'historyKeeper';

/** The activity bar container for `tree.location: historyKeeper`. */
export const VIEW_CONTAINER_ID = 'historyKeeper';

/** Name of the output channel. */
export const OUTPUT_CHANNEL = 'History Keeper';

/** `workspaceState` and `globalState` keys. */
export const STATE_KEYS = {
  /** Workspace state: project roots whose ignore question got "Never for This Project". */
  ignoreQuestionNever: 'historyKeeper.ignoreQuestion.never',
  /** Workspace state: project roots that were already asked the ignore question this session or answered Yes. */
  ignoreQuestionAsked: 'historyKeeper.ignoreQuestion.asked',
  /** Workspace state: the History view's filter, kept across reloads. */
  treeFilter: 'historyKeeper.tree.filter',
  /** Workspace state: a storage move that didn't finish, so a reload finds every root and the move can resume. */
  pendingStorageMove: 'historyKeeper.storage.pendingMove',
} as const;
