// The storage count: walks every root of every owner through the read-only census port and counts files with history,
// versions (plain and in zips), the size on disk, and the oldest and newest version. It reads only, in small batches
// with a turn for the event loop after each, and stops at once when cancelled.
import * as path from 'node:path';
import type { CensusPort } from '../../contracts';
import { entryFileName, entryFolder, joinEntry } from '../storage/archivePaths';
import type { EntryStat } from '../storage/fileSystem';
import { parseVersionFileName, type ParsedVersionName } from '../storage/names';

/** Stats started together: the most in flight at once. */
const STAT_BATCH = 32;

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
  /** Zips whose directory can't be read. Their entries are not counted. */
  readonly zipsNeedingRepair: number;
  /** Folders that couldn't be listed and were left out. Their files are missing from the other numbers. */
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
  /** Folder, name and extension of every file with history seen so far. */
  readonly fileKeys: Set<string>;
  plain: number;
  zipped: number;
  bytes: number;
  oldest: number | undefined;
  newest: number | undefined;
}

/** The count of one run. */
class Census {
  private readonly states: OwnerState[] = [];
  private zipsNeedingRepair = 0;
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
        if (!(await this.walk(state, root)) || !(await this.readArchives(state, root))) {
          return undefined;
        }
      }
    }
    return this.result();
  }

  private cancelled(): boolean {
    return this.options.cancel.cancelled;
  }

  /** Lists the folders under `root` one at a time, depth first. False when cancelled. */
  private async walk(state: OwnerState, root: string): Promise<boolean> {
    const pending = [''];
    for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
      if (this.cancelled()) {
        return false;
      }
      let listing: Awaited<ReturnType<CensusPort['readDirectory']>>;
      try {
        listing = await this.port.readDirectory(folder === '' ? root : path.join(root, ...folder.split('/')));
      } catch {
        // A folder that can't be listed (no permission, a failing disk) is counted and left out, and the walk goes on.
        this.foldersUnreadable++;
        listing = [];
      }
      await yieldTurn();
      if (this.cancelled()) {
        return false;
      }
      const files: string[] = [];
      for (const [name, type] of listing) {
        if (type === 'directory') {
          pending.push(joinEntry(folder, name));
        } else if (type === 'file') {
          files.push(name);
        }
      }
      for (let at = 0; at < files.length; at += STAT_BATCH) {
        const batch = files.slice(at, at + STAT_BATCH);
        const stats = await Promise.all(
          batch.map((name) => this.port.stat(path.join(root, ...joinEntry(folder, name).split('/'))).catch((): EntryStat => SIZE_UNKNOWN)),
        );
        if (this.cancelled()) {
          return false;
        }
        batch.forEach((name, index) => this.addFile(state, folder, name, stats[index]));
        await yieldTurn();
        if (this.cancelled()) {
          return false;
        }
        this.progress();
      }
    }
    return true;
  }

  private addFile(state: OwnerState, folder: string, fileName: string, stat: EntryStat | undefined): void {
    // A file gone since it was listed (a purge ran meanwhile) counts for nothing.
    if (stat === undefined || stat.type !== 'file') {
      return;
    }
    state.bytes += stat.size;
    const version = parseVersionFileName(fileName);
    if (version !== undefined) {
      state.plain++;
      this.addVersion(state, folder, version);
    }
  }

  private addVersion(state: OwnerState, folder: string, version: ParsedVersionName): void {
    state.fileKeys.add(joinEntry(folder, version.name + version.ext));
    state.oldest = state.oldest === undefined ? version.time : Math.min(state.oldest, version.time);
    state.newest = state.newest === undefined ? version.time : Math.max(state.newest, version.time);
  }

  /** Counts the entries of every archive directly in `root`. False when cancelled. */
  private async readArchives(state: OwnerState, root: string): Promise<boolean> {
    for await (const archive of this.port.archiveIndexes(root)) {
      if (this.cancelled()) {
        return false;
      }
      if (archive.needsRepair) {
        this.zipsNeedingRepair++;
      } else {
        for (const entryName of archive.entryNames) {
          const version = parseVersionFileName(entryFileName(entryName));
          if (version !== undefined) {
            state.zipped++;
            this.addVersion(state, entryFolder(entryName), version);
          }
        }
      }
      await yieldTurn();
      if (this.cancelled()) {
        return false;
      }
      this.progress();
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
      files: sum(owners.map((owner) => owner.files)),
      versions: sum(owners.map((owner) => owner.versions)),
      plainVersions: sum(owners.map((owner) => owner.plainVersions)),
      zippedVersions: sum(owners.map((owner) => owner.zippedVersions)),
      bytes: sum(owners.map((owner) => owner.bytes)),
      oldest: oldest.length === 0 ? undefined : Math.min(...oldest),
      newest: newest.length === 0 ? undefined : Math.max(...newest),
    };
    return { owners, total, zipsNeedingRepair: this.zipsNeedingRepair, foldersUnreadable: this.foldersUnreadable };
  }
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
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
