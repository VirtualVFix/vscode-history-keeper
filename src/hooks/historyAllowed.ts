// The history rules applied to a path with what the store knows about it, shared by the save hooks and disk capture.
import * as nodePath from 'node:path';
import type { HistoryStore } from '../contracts';
import { historyVerdict } from '../core/rules/historyRules';
import type { Settings } from '../model';

/** The setting that keeps a file from getting history (`exclude`, `excludeDotFiles`, `enabled`), or the storage root it sits in. */
export type HistoryBlock = 'exclude' | 'excludeDotFiles' | 'enabled' | 'storage';

/** What stops `path` from getting history, or undefined when it gets history. */
export function historyBlock(store: HistoryStore, path: string, settings: Settings): HistoryBlock | undefined {
  const verdict = historyVerdict({
    path,
    enabled: settings.enabled,
    exclude: settings.exclude,
    excludeDotFiles: settings.excludeDotFiles,
    includeDotFiles: settings.includeDotFiles,
    projectRoot: store.projectFor(path)?.root,
    isHistoryPath: store.isHistoryPath(path),
    // Saves and disk changes come from this host's file system, so its own path rules split the names.
    pathApi: nodePath,
  });
  switch (verdict) {
    case 'keep':
      return undefined;
    case 'excluded':
      return 'exclude';
    case 'dotFile':
      return 'excludeDotFiles';
    case 'disabled':
    case 'outsideWorkspace':
      return 'enabled';
    case 'historyPath':
      return 'storage';
  }
}

/** Whether `enabled`, `exclude`, the dot rule (`excludeDotFiles`, `includeDotFiles`) and the storage roots let `path` get history. */
export function historyAllowed(store: HistoryStore, path: string, settings: Settings): boolean {
  return historyBlock(store, path, settings) === undefined;
}
