// Section A's entry point: creates the history store.
import { ExtensionMode } from 'vscode';
import type { ActivateStorage, Log } from '../contracts';
import { VscodeHistoryStore } from './store';

/** What the integration tests read of the storage section: every line the store logged. */
export interface StorageTestHooks {
  readonly logged: readonly string[];
  /** The archive of each wait on a lock another live process held: one entry each time the store paused to try again. */
  readonly lockWaits: readonly string[];
  /**
   * Starts the armed sweep checks now, then resolves when the store has no migration, intake, sweep or unpack running or
   * waiting: true when it found any to wait for, false when the store was idle already.
   */
  idle(): Promise<boolean>;
}

/** Creates the history store and disposes it with the extension. */
export const activateStorage: ActivateStorage = (context, log, metrics) => {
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
  const lockWaits: string[] = [];
  // Only test mode listens for lock waits: outside it the archive layer gets no listener at all.
  const heardLockWait = (archivePath: string): void => {
    lockWaits.push(archivePath);
  };
  const store = new VscodeHistoryStore(context, recordingLog, inTest ? heardLockWait : undefined, metrics);
  context.subscriptions.push(store);
  const testHooks: StorageTestHooks = {
    logged,
    lockWaits,
    idle: () => {
      // Start the armed sweep checks now: they only look, and waiting out their 2 s quiet time is what made setup slow.
      store.runSweepChecksForTests();
      return store.whenIdle();
    },
  };
  return { store, census: store.censusSource(), ...(inTest ? { testHooks } : {}) };
};
