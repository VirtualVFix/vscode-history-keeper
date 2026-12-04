// Section A's entry point. Until section A lands, it serves the manager's in-memory stand-in store.
import * as path from 'node:path';
import type { ActivateStorage } from '../contracts';
import { DEFAULT_STORAGE_SUBFOLDER } from '../model';
import { MemoryHistoryStore } from './memoryStore';

/** Creates the history store. */
export const activateStorage: ActivateStorage = (context, _log) => {
  const store = new MemoryHistoryStore(path.join(context.globalStorageUri.fsPath, DEFAULT_STORAGE_SUBFOLDER));
  context.subscriptions.push(store);
  return { store };
};
