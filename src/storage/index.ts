// Section A's entry point: creates the history store.
import { ExtensionMode } from 'vscode';
import type { ActivateStorage, Log } from '../contracts';
import { VscodeHistoryStore } from './store';

/** What the integration tests read of the storage section: every line the store logged. */
export interface StorageTestHooks {
  readonly logged: readonly string[];
  /** Resolves when the store has no migration, intake, sweep or unpack running or waiting. */
  idle(): Promise<void>;
}

/** Creates the history store and disposes it with the extension. */
export const activateStorage: ActivateStorage = (context, log) => {
  const inTest = context.extensionMode === ExtensionMode.Test;
  const logged: string[] = [];
  // Only test mode keeps the lines, so the list can't grow in real use.
  const record = (message: string): void => {
    if (inTest) {
      logged.push(message);
    }
  };
  const forward =
    (level: keyof Log) =>
    (message: string): void => {
      log[level](message);
      record(message);
    };
  const recordingLog: Log = { debug: forward('debug'), info: forward('info'), warn: forward('warn'), error: forward('error') };
  const store = new VscodeHistoryStore(context, recordingLog);
  context.subscriptions.push(store);
  const testHooks: StorageTestHooks = { logged, idle: () => store.whenIdle() };
  return { store, ...(inTest ? { testHooks } : {}) };
};
