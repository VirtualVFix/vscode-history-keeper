// Section A's entry point: creates the history store.
import type { ActivateStorage } from '../contracts';
import { VscodeHistoryStore } from './store';

/** Creates the history store and disposes it with the extension. */
export const activateStorage: ActivateStorage = (context, log) => {
  const store = new VscodeHistoryStore(context, log);
  context.subscriptions.push(store);
  return { store };
};
