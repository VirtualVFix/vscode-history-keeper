// The history rules applied to a path with what the store knows about it, shared by the save hooks and disk capture.
import type { HistoryStore } from '../contracts';
import { historyVerdict } from '../core/rules/historyRules';
import type { Settings } from '../model';

/** Whether `enabled`, `exclude` and the storage roots let `path` get history. */
export function historyAllowed(store: HistoryStore, path: string, settings: Settings): boolean {
  return (
    historyVerdict({
      path,
      enabled: settings.enabled,
      exclude: settings.exclude,
      projectRoot: store.projectFor(path)?.root,
      isHistoryPath: store.isHistoryPath(path),
    }) === 'keep'
  );
}
