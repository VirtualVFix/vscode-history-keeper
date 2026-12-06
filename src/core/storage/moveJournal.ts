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
   * The ids of the roots whose move began and is not done. The journal says so before the root's first entry moves, so a
   * move that stops inside a root leaves its history in two places that are both known: `placeOf` and `next`. A journal
   * written before this field existed has none.
   */
  readonly started: readonly string[];
  /**
   * Roots that sit at neither place, by id. A move that goes to a third folder while another is pending starts from
   * roots in two places, and these are the ones that are not at `previous`.
   */
  readonly elsewhere: Readonly<Record<string, StorageTarget>>;
  /**
   * Places besides `placeOf` and `next` where a root that is not done still holds history, by id. A move to a third
   * folder starts from a root that a stopped move left in two places: the one it sat at and the old `next`. Reads cover
   * these places until the root is done. A journal written before this field existed has none.
   */
  readonly leftover: Readonly<Record<string, readonly StorageTarget[]>>;
}

/** The id of the root of `project`, or of `_external` for `undefined`. */
export function rootId(project: ProjectInfo | undefined): string {
  return project === undefined ? EXTERNAL_ID : project.root;
}

/** The target the root with this id sits at under `journal`. */
export function placeOf(journal: MoveJournal, id: string): StorageTarget {
  return journal.done.includes(id) ? journal.next : (journal.elsewhere[id] ?? journal.previous);
}

/** `journal` with the root `id` moved to `next`: listed in `done`, no longer in `started`, `elsewhere` or `leftover`. */
export function markDone(journal: MoveJournal, id: string): MoveJournal {
  return {
    ...journal,
    done: [...journal.done, id],
    started: journal.started.filter((other) => other !== id),
    elsewhere: withoutKey(journal.elsewhere, id),
    leftover: withoutKey(journal.leftover, id),
  };
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([other]) => other !== key));
}

/** `journal` with the move of the root `id` begun: listed in `started` once. */
export function markStarted(journal: MoveJournal, id: string): MoveJournal {
  return journal.started.includes(id) ? journal : { ...journal, started: [...journal.started, id] };
}

/**
 * The places besides `placeOf` where the root `id` may hold history: `next` once its move has begun, then the `leftover`
 * places. Empty without a journal and for a root that is done or not touched yet.
 */
export function extraPlaces(journal: MoveJournal | undefined, id: string): readonly StorageTarget[] {
  if (journal === undefined) {
    return [];
  }
  return [...(journal.started.includes(id) ? [journal.next] : []), ...(journal.leftover[id] ?? [])];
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
  // A journal written before `started` existed has none.
  const started = value['started'] ?? [];
  if (previous === undefined || next === undefined || !isStringArray(done) || !isStringArray(started)) {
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
  const leftover: Record<string, StorageTarget[]> = {};
  const leftList = value['leftover'];
  for (const [id, places] of isRecord(leftList) ? Object.entries(leftList) : []) {
    if (!Array.isArray(places)) {
      return undefined;
    }
    const targets = places.map((place: unknown) => parseTarget(place, path));
    if (!targets.every((target): target is StorageTarget => target !== undefined)) {
      return undefined;
    }
    leftover[id] = targets;
  }
  return { previous, next, done, started, elsewhere, leftover };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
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
