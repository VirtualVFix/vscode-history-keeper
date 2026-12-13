// The storage count: walks every root of every owner through the read-only census port and counts files with history,
// versions (plain and in zips), the size on disk, and the oldest and newest version. It reads only, in small batches
// with a turn for the event loop after each, and stops at once when cancelled.
import * as path from 'node:path';
import type { CensusArchive, CensusPort } from '../../contracts';
import { entryFileName, entryFolder, joinEntry } from '../storage/archivePaths';
import type { EntryStat } from '../storage/fileSystem';
import { parseVersionFileName, type ParsedVersionName } from '../storage/names';

/** Stats started together: the most in flight at once. */
const STAT_BATCH = 32;

/** Archive entries scanned between two turns for the event loop, so one huge index never holds it. */
const ENTRY_BATCH = 1024;

/** What a file counts as when its stat fails: a file its folder listed, so a version if it is named like one, of no known size. */
const SIZE_UNKNOWN: EntryStat = { type: 'file', size: 0, mtime: 0 };

/** What the count found in one owner's roots, or in all of them. Times are epoch milliseconds. */
export interface CensusCounts {
  /** Files with history: each folder, name and extension once, however many versions and places it has. */
  readonly files: number;
  readonly versions: number;
  readonly plainVersions: number;
  readonly zippedVersions: number;
  /** Size on disk of everything in the roots, zips and sidecars included. */
  readonly bytes: number;
  readonly oldest?: number | undefined;
  readonly newest?: number | undefined;
}

/** The count's answer, whole or running. */
export interface CensusResult {
  readonly owners: readonly (CensusCounts & { readonly name: string })[];
  readonly total: CensusCounts;
  /** Zips whose directory was read and is broken. Their entries are not counted. */
  readonly zipsNeedingRepair: number;
  /** Zips that couldn't be read at all (no permission, a failing disk): they say nothing about the zip. Their entries are not counted. */
  readonly zipsUnreadable: number;
  /** Folders that couldn't be listed and were left out, and roots whose zips couldn't be listed. Their files are missing from the other numbers. */
  readonly foldersUnreadable: number;
}

/** How a count is run and watched. */
export interface CountOptions {
  /** Set `cancelled` to stop the count at its next step. */
  readonly cancel: { readonly cancelled: boolean };
  /** Gets the running totals while the count runs. */
  readonly onProgress?: (running: CensusResult) => void;
  /** At most one progress report per this many milliseconds. Default 1000. */
  readonly progressMs?: number;
}

/** One owner while it is counted. */
interface OwnerState {
  readonly name: string;
  /** Folder (as the volume of its root names it), name and extension of every file with history seen so far. */
  readonly fileKeys: Set<string>;
  plain: number;
  zipped: number;
  bytes: number;
  oldest: number | undefined;
  newest: number | undefined;
}

/** One root while it is counted: whose it is, how its volume names folders, and whether it is already counted as unreadable. */
interface RootScope {
  readonly state: OwnerState;
  readonly root: string;
  /** The key two spellings of one folder share on this root's volume. */
  readonly keyOf: (folder: string) => string;
  /** Set once the root counts in `foldersUnreadable`, so it never counts twice. */
  unreadable: boolean;
}

/** The count of one run. */
class Census {
  private readonly states: OwnerState[] = [];
  private zipsNeedingRepair = 0;
  private zipsUnreadable = 0;
  private foldersUnreadable = 0;
  private lastProgress = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly port: CensusPort,
    private readonly options: CountOptions,
  ) {}

  /** The finished result, or undefined when cancelled. */
  async run(): Promise<CensusResult | undefined> {
    if (this.cancelled()) {
      return undefined;
    }
    const owners = this.port.owners();
    for (const owner of owners) {
      const state: OwnerState = { name: owner.name, fileKeys: new Set(), plain: 0, zipped: 0, bytes: 0, oldest: undefined, newest: undefined };
      this.states.push(state);
      for (const root of owner.roots) {
        if (this.cancelled()) {
          return undefined;
        }
        const scope: RootScope = { state, root, keyOf: await this.port.folderKey(root), unreadable: false };
        if (!(await this.walk(scope)) || !(await this.readArchives(scope))) {
          return undefined;
        }
      }
    }
    return this.result();
  }

  private cancelled(): boolean {
    return this.options.cancel.cancelled;
  }

  /** Lists the folders under the root one at a time, depth first. False when cancelled. */
  private async walk(scope: RootScope): Promise<boolean> {
    const pending = [''];
    for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
      if (this.cancelled()) {
        return false;
      }
      const listing = await this.list(scope.root, folder);
      if (listing === undefined && folder === '') {
        scope.unreadable = true;
      }
      await yieldTurn();
      if (this.cancelled()) {
        return false;
      }
      const files: string[] = [];
      for (const [name, type] of listing ?? []) {
        if (type === 'directory') {
          pending.push(joinEntry(folder, name));
        } else if (type === 'file') {
          files.push(name);
        }
      }
      if (!(await this.statFiles(scope, folder, files))) {
        return false;
      }
    }
    return true;
  }

  /** The entries of `folder` under `root`, or undefined, counted as unreadable, when it can't be listed. */
  private async list(root: string, folder: string): Promise<Awaited<ReturnType<CensusPort['readDirectory']>> | undefined> {
    try {
      return await this.port.readDirectory(absolutePath(root, folder));
    } catch {
      // A folder that can't be listed (no permission, a failing disk) is counted and left out, and the walk goes on.
      this.foldersUnreadable++;
      return undefined;
    }
  }

  /** Stats the files of one folder in batches and counts them. False when cancelled. */
  private async statFiles(scope: RootScope, folder: string, files: readonly string[]): Promise<boolean> {
    for (let at = 0; at < files.length; at += STAT_BATCH) {
      const batch = files.slice(at, at + STAT_BATCH);
      const stats = await Promise.all(
        batch.map((name) => this.port.stat(absolutePath(scope.root, joinEntry(folder, name))).catch((): EntryStat => SIZE_UNKNOWN)),
      );
      if (this.cancelled()) {
        return false;
      }
      batch.forEach((name, index) => this.addFile(scope, folder, name, stats[index]));
      await yieldTurn();
      if (this.cancelled()) {
        return false;
      }
      this.progress();
    }
    return true;
  }

  private addFile(scope: RootScope, folder: string, fileName: string, stat: EntryStat | undefined): void {
    // A file gone since it was listed (a purge ran meanwhile) counts for nothing.
    if (stat === undefined || stat.type !== 'file') {
      return;
    }
    scope.state.bytes += stat.size;
    const version = parseVersionFileName(fileName);
    if (version !== undefined) {
      scope.state.plain++;
      this.addVersion(scope, folder, version);
    }
  }

  /** Counts a version of the file `version` names in `folder`: the folder as the volume names it, the file name exact. */
  private addVersion(scope: RootScope, folder: string, version: ParsedVersionName): void {
    const { state } = scope;
    state.fileKeys.add(joinEntry(scope.keyOf(folder), version.name + version.ext));
    state.oldest = state.oldest === undefined ? version.time : Math.min(state.oldest, version.time);
    state.newest = state.newest === undefined ? version.time : Math.max(state.newest, version.time);
  }

  /** Counts the entries of every archive directly in the root. False when cancelled. */
  private async readArchives(scope: RootScope): Promise<boolean> {
    // A root whose own listing failed is counted already, and listing it again for its archives would fail the same way.
    if (scope.unreadable) {
      return true;
    }
    const archives = this.port.archiveIndexes(scope.root)[Symbol.asyncIterator]();
    for (;;) {
      // Only the port's answer is caught: a fault in the counting below fails the count rather than hiding as a folder.
      let next: IteratorResult<CensusArchive>;
      try {
        next = await archives.next();
      } catch {
        if (this.cancelled()) {
          return false;
        }
        // The root couldn't be listed for its archives: one unreadable folder, and the other roots are still counted.
        scope.unreadable = true;
        this.foldersUnreadable++;
        return true;
      }
      if (next.done === true) {
        return true;
      }
      if (this.cancelled() || !(await this.countArchive(scope, next.value))) {
        // Ends the port's reading, as leaving a for-await loop would.
        await archives.return?.();
        return false;
      }
    }
  }

  /** Counts one archive: its problem, or its entries in batches. False when cancelled. */
  private async countArchive(scope: RootScope, archive: CensusArchive): Promise<boolean> {
    if (archive.problem === undefined) {
      if (!(await this.countEntries(scope, archive.entries))) {
        return false;
      }
    } else {
      if (archive.problem === 'damaged') {
        this.zipsNeedingRepair++;
      } else {
        this.zipsUnreadable++;
      }
      await yieldTurn();
    }
    if (this.cancelled()) {
      return false;
    }
    this.progress();
    return true;
  }

  /** Counts the versions among `entries`, a turn for the event loop and a look at the cancel after each batch. False when cancelled. */
  private async countEntries(scope: RootScope, entries: readonly { readonly name: string }[]): Promise<boolean> {
    for (let at = 0; at < entries.length; at += ENTRY_BATCH) {
      for (const { name: entryName } of entries.slice(at, at + ENTRY_BATCH)) {
        const version = parseVersionFileName(entryFileName(entryName));
        if (version !== undefined) {
          scope.state.zipped++;
          this.addVersion(scope, entryFolder(entryName), version);
        }
      }
      await yieldTurn();
      if (this.cancelled()) {
        return false;
      }
    }
    return true;
  }

  private progress(): void {
    const { onProgress, progressMs = 1000 } = this.options;
    const now = performance.now();
    if (onProgress !== undefined && now - this.lastProgress >= progressMs) {
      this.lastProgress = now;
      onProgress(this.result());
    }
  }

  private result(): CensusResult {
    const owners = this.states.map((state) => ({
      name: state.name,
      files: state.fileKeys.size,
      versions: state.plain + state.zipped,
      plainVersions: state.plain,
      zippedVersions: state.zipped,
      bytes: state.bytes,
      oldest: state.oldest,
      newest: state.newest,
    }));
    const oldest = owners.flatMap((owner) => (owner.oldest === undefined ? [] : [owner.oldest]));
    const newest = owners.flatMap((owner) => (owner.newest === undefined ? [] : [owner.newest]));
    const total: CensusCounts = {
      files: sumOf(owners, 'files'),
      versions: sumOf(owners, 'versions'),
      plainVersions: sumOf(owners, 'plainVersions'),
      zippedVersions: sumOf(owners, 'zippedVersions'),
      bytes: sumOf(owners, 'bytes'),
      oldest: oldest.length === 0 ? undefined : Math.min(...oldest),
      newest: newest.length === 0 ? undefined : Math.max(...newest),
    };
    return {
      owners,
      total,
      zipsNeedingRepair: this.zipsNeedingRepair,
      zipsUnreadable: this.zipsUnreadable,
      foldersUnreadable: this.foldersUnreadable,
    };
  }
}

/** The sum of one count over every owner. */
function sumOf(owners: readonly CensusCounts[], key: 'files' | 'versions' | 'plainVersions' | 'zippedVersions' | 'bytes'): number {
  return owners.reduce((total, owner) => total + owner[key], 0);
}

/** `entry`, a `/`-separated path relative to `root` ('' for the root itself), as a path on disk. */
function absolutePath(root: string, entry: string): string {
  return entry === '' ? root : path.join(root, ...entry.split('/'));
}

/** A turn for the rest of the event loop, so a long count never holds it. */
function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Counts the history in every root of every owner `port` gives. Reads only. Undefined when `options.cancel` was set:
 * the count then makes no further call on the port.
 */
export function countHistory(port: CensusPort, options: CountOptions): Promise<CensusResult | undefined> {
  return new Census(port, options).run();
}
