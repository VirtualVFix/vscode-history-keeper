// The names the records of an archive hold, and the folders above them, kept between appends so that an append checks its
// own names against them without walking every record. The index belongs to one `records` array. A write that succeeds
// moves it to the records it leaves behind (`carryStoredNames`); a write that fails never touches it, and an archive whose
// records have no index gets one built from them.
import type { CentralRecord } from './format';
import { foldersAbove } from './names';

/** The names of an archive's records, counted, and the folders above those names, counted. */
export class StoredNames {
  private readonly names = new Map<string, number>();
  private readonly folders = new Map<string, number>();

  /** Whether a record of this exact name is stored. */
  has(name: string): boolean {
    return this.names.has(name);
  }

  /** Whether `name` is a folder of a stored name, or one of its folders is a stored name. */
  clashes(name: string): boolean {
    return this.folders.has(name) || foldersAbove(name).some((folder) => this.names.has(folder));
  }

  add(name: string): void {
    this.names.set(name, (this.names.get(name) ?? 0) + 1);
    for (const folder of foldersAbove(name)) {
      this.folders.set(folder, (this.folders.get(folder) ?? 0) + 1);
    }
  }

  remove(name: string): void {
    decrement(this.names, name);
    for (const folder of foldersAbove(name)) {
      decrement(this.folders, folder);
    }
  }
}

function decrement(counts: Map<string, number>, key: string): void {
  const left = (counts.get(key) ?? 0) - 1;
  if (left > 0) {
    counts.set(key, left);
  } else {
    counts.delete(key);
  }
}

const INDEXES = new WeakMap<readonly CentralRecord[], StoredNames>();

/** The index of these records: the one kept for them, or a new one built from them. */
export function storedNamesOf(records: readonly CentralRecord[]): StoredNames {
  let index = INDEXES.get(records);
  if (index === undefined) {
    index = new StoredNames();
    for (const { name } of records) {
      if (name !== undefined) {
        index.add(name);
      }
    }
    INDEXES.set(records, index);
  }
  return index;
}

/**
 * Hands the index of `base` on to `after`, the records a successful write left: `removed` taken out, `added` put in. Call it
 * only once the write is done. The base records lose their index, so they are indexed again if anything asks.
 */
export function carryStoredNames(base: readonly CentralRecord[], after: readonly CentralRecord[], removed: readonly CentralRecord[], added: readonly CentralRecord[]): void {
  const index = INDEXES.get(base);
  if (index === undefined) {
    return;
  }
  INDEXES.delete(base);
  for (const { name } of removed) {
    if (name !== undefined) {
      index.remove(name);
    }
  }
  for (const { name } of added) {
    if (name !== undefined) {
      index.add(name);
    }
  }
  INDEXES.set(after, index);
}
