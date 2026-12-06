// The record of a storage move that has not finished: where it started, where it goes, and which roots already moved.
// It is kept across reloads, so a window that comes back finds every root where it really is.
import type { PlatformPath } from 'node:path';
import type { StorageTarget } from '../../contracts';
import type { ProjectInfo } from '../../model';

/** Where the core keeps the journal between sessions: VS Code's workspace state, in the extension. Values must be JSON. */
export interface MoveJournalPort {
  /** What was last written, or undefined. Any value: the core checks it before use. */
  read(): unknown;
  /** Keeps `value`, or forgets the journal when it is undefined. */
  write(value: unknown): Promise<void>;
}

/** The id of the `_external` root in a journal. A project's id is its root, an absolute path, so the two never meet. */
export const EXTERNAL_ID = '_external';

/** A storage move that stopped part way. A root sits at `next` once its id is in `done`, and at `previous` otherwise. */
export interface MoveJournal {
  /** Where the move started, and where a root that is not listed anywhere else still is. */
  readonly previous: StorageTarget;
  /** Where the move is going. */
  readonly next: StorageTarget;
  /** The ids of the roots that already sit at `next`: project roots and `EXTERNAL_ID`. */
  readonly done: readonly string[];
  /**
   * Roots that sit at neither place, by id. A move that goes to a third folder while another is pending starts from
   * roots in two places, and these are the ones that are not at `previous`.
   */
  readonly elsewhere: Readonly<Record<string, StorageTarget>>;
}

/** The id of the root of `project`, or of `_external` for `undefined`. */
export function rootId(project: ProjectInfo | undefined): string {
  return project === undefined ? EXTERNAL_ID : project.root;
}

/** The target the root with this id sits at under `journal`. */
export function placeOf(journal: MoveJournal, id: string): StorageTarget {
  return journal.done.includes(id) ? journal.next : (journal.elsewhere[id] ?? journal.previous);
}

/** `journal` with the root `id` moved to `next`: listed in `done`, and no longer in `elsewhere`. */
export function markDone(journal: MoveJournal, id: string): MoveJournal {
  const elsewhere = Object.fromEntries(Object.entries(journal.elsewhere).filter(([other]) => other !== id));
  return { ...journal, done: [...journal.done, id], elsewhere };
}

/** Whether two targets are the same place. */
export function sameTarget(a: StorageTarget, b: StorageTarget): boolean {
  return a.mode === b.mode && a.folder === b.folder;
}

/** The journal that `value` holds, or undefined when it is missing or not a journal of this version. */
export function parseJournal(value: unknown, path: PlatformPath): MoveJournal | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const previous = parseTarget(value['previous'], path);
  const next = parseTarget(value['next'], path);
  const done = value['done'];
  if (previous === undefined || next === undefined || !Array.isArray(done) || !done.every((id): id is string => typeof id === 'string')) {
    return undefined;
  }
  const elsewhere: Record<string, StorageTarget> = {};
  const listed = value['elsewhere'];
  for (const [id, place] of isRecord(listed) ? Object.entries(listed) : []) {
    const target = parseTarget(place, path);
    if (target === undefined) {
      return undefined;
    }
    elsewhere[id] = target;
  }
  return { previous, next, done, elsewhere };
}

function parseTarget(value: unknown, path: PlatformPath): StorageTarget | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { mode, folder } = value;
  if ((mode !== 'project' && mode !== 'folder') || typeof folder !== 'string' || !path.isAbsolute(folder)) {
    return undefined;
  }
  return { mode, folder };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
