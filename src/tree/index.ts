// Section C's entry point: the History view. Until section C lands, nothing is registered and nothing is selected.
import type { ActivateTree } from '../contracts';

/** Sets up the History view in the Explorer and in its own container. */
export const activateTree: ActivateTree = (_context, _store, _log) => ({ selection: { selected: () => [] } });
