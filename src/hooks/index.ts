// Section B's entry point: save hooks, changes on disk, the history documents and the commands. Until section B lands, nothing is registered.
import type { ActivateHooks } from '../contracts';

/** Sets up the save hooks, the `historykeeper:` documents and every version and file command. */
export const activateHooks: ActivateHooks = (_context, _store, _selection, _log) => ({});
