// A storage tree in memory behind the census port: folders, files with sizes, links, and the archives each storage
// root holds. It records every call and can run a step before a call, to cancel a count part way.
import * as path from 'node:path';
import type { CensusArchive, CensusOwner, CensusPort } from '../../../src/contracts';
import type { EntryStat, ListedEntryType } from '../../../src/core/storage/fileSystem';

/** An error as Node gives it for a failed file system call: the errno code in the message and in `code`. */
function errnoError(code: string, syscall: string, entryPath: string): Error {
  return Object.assign(new Error(`${code}: injected ${syscall} failure, '${entryPath}'`), { code });
}

/** One call the census made on the port. */
export interface PortCall {
  readonly op: 'owners' | 'readDirectory' | 'stat' | 'archiveIndexes' | 'archive';
  readonly path: string;
}

/** A storage tree with the census port over it. */
export class FakeCensusTree {
  readonly calls: PortCall[] = [];
  /** Stats started and not answered yet, and the most there ever were at once. */
  inFlight = 0;
  maxInFlight = 0;
  /** Runs before every call is recorded: a test sets it to cancel the count at a chosen call. */
  beforeCall: ((call: PortCall) => void) | undefined;
  /** Answers every stat after a turn of the event loop, so stats started together overlap. */
  slowStats = false;

  private readonly files = new Map<string, number>();
  private readonly folders = new Set<string>();
  private readonly links = new Map<string, 'symlink' | 'fileLink'>();
  private readonly gone = new Set<string>();
  /** Folders whose listing rejects, with the errno code of the error. */
  private readonly unlistable = new Map<string, string>();
  /** Files whose stat rejects, with the errno code of the error. */
  private readonly unstatable = new Map<string, string>();
  /** Roots whose archive listing throws part way, after the archives it yielded. */
  private readonly failingArchiveRoots = new Set<string>();
  private readonly archives = new Map<string, CensusArchive[]>();
  private readonly ownerList: CensusOwner[] = [];

  /** An owner (a project's name or `_external`) and every root that holds its history now. */
  owner(name: string, ...roots: string[]): this {
    this.ownerList.push({ name, roots });
    return this;
  }

  /** A file of `size` bytes, with its parent folders. */
  file(filePath: string, size = 10): this {
    this.files.set(filePath, size);
    this.folder(path.posix.dirname(filePath));
    return this;
  }

  /** A folder and its parents, up to `/`. */
  folder(folderPath: string): this {
    for (let at = folderPath; at !== '/' && !this.folders.has(at); at = path.posix.dirname(at)) {
      this.folders.add(at);
    }
    return this;
  }

  /** A link the listing reports as `type`, which a walk must not follow. */
  link(linkPath: string, type: 'symlink' | 'fileLink'): this {
    this.links.set(linkPath, type);
    this.folder(path.posix.dirname(linkPath));
    return this;
  }

  /** A file the listing names but that is gone by the time it is stat'ed, as when a purge runs during the count. */
  vanished(filePath: string): this {
    this.gone.add(filePath);
    this.folder(path.posix.dirname(filePath));
    return this;
  }

  /**
   * A folder that exists, and is listed by its parent, but whose own listing rejects with an error carrying `code`, as a
   * folder without read permission does (EACCES). What `file` put under it stays out of reach.
   */
  unreadableFolder(folderPath: string, code = 'EACCES'): this {
    this.folder(folderPath);
    this.unlistable.set(folderPath, code);
    return this;
  }

  /** A file of `size` bytes that its folder lists, but whose stat rejects with an error carrying `code`. */
  unstatableFile(filePath: string, size = 10, code = 'EACCES'): this {
    this.file(filePath, size);
    this.unstatable.set(filePath, code);
    return this;
  }

  /** Makes the archive listing of `root` throw once it has yielded the archives added for it. */
  failingArchives(root: string): this {
    this.failingArchiveRoots.add(root);
    return this;
  }

  /** A month's archive directly in `root`: a file of `size` bytes, and its entry names as the port yields them. */
  archive(root: string, name: string, entryNames: readonly string[], size = 1000): this {
    const archivePath = path.posix.join(root, name);
    this.file(archivePath, size);
    this.archivesOf(root).push({ archivePath, entryNames });
    return this;
  }

  /** An archive directly in `root` whose directory can't be read: the port yields it as needing repair. */
  brokenArchive(root: string, name: string, size = 1000): this {
    const archivePath = path.posix.join(root, name);
    this.file(archivePath, size);
    this.archivesOf(root).push({ archivePath, needsRepair: true });
    return this;
  }

  /** The port. Read-only on purpose: it has no other method a census could call. */
  port(): CensusPort {
    return {
      owners: () => {
        this.record({ op: 'owners', path: '' });
        return this.ownerList;
      },
      readDirectory: (folderPath: string) => {
        this.record({ op: 'readDirectory', path: folderPath });
        const code = this.unlistable.get(folderPath);
        if (code !== undefined) {
          return Promise.reject(errnoError(code, 'scandir', folderPath));
        }
        return Promise.resolve(this.list(folderPath));
      },
      stat: async (entryPath: string) => {
        this.record({ op: 'stat', path: entryPath });
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        try {
          if (this.slowStats) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          const code = this.unstatable.get(entryPath);
          if (code !== undefined) {
            throw errnoError(code, 'stat', entryPath);
          }
          return this.statOf(entryPath);
        } finally {
          this.inFlight--;
        }
      },
      archiveIndexes: (root: string) => this.archiveGenerator(root),
    };
  }

  /** The paths of the calls of one kind, in call order. */
  pathsOf(op: PortCall['op']): string[] {
    return this.calls.filter((call) => call.op === op).map((call) => call.path);
  }

  private async *archiveGenerator(root: string): AsyncGenerator<CensusArchive> {
    this.record({ op: 'archiveIndexes', path: root });
    for (const archive of this.archives.get(root) ?? []) {
      this.record({ op: 'archive', path: archive.archivePath });
      yield archive;
    }
    if (this.failingArchiveRoots.has(root)) {
      throw new Error(`EIO: injected failure listing the archives of ${root}`);
    }
  }

  private record(call: PortCall): void {
    this.beforeCall?.(call);
    this.calls.push(call);
  }

  private archivesOf(root: string): CensusArchive[] {
    let list = this.archives.get(root);
    if (list === undefined) {
      list = [];
      this.archives.set(root, list);
    }
    return list;
  }

  private list(folderPath: string): (readonly [string, ListedEntryType])[] {
    if (!this.folders.has(folderPath)) {
      return [];
    }
    const entries: (readonly [string, ListedEntryType])[] = [];
    const childOf = (candidate: string): string | undefined =>
      path.posix.dirname(candidate) === folderPath ? path.posix.basename(candidate) : undefined;
    for (const folder of this.folders) {
      const name = childOf(folder);
      if (name !== undefined) {
        entries.push([name, 'directory']);
      }
    }
    for (const file of [...this.files.keys(), ...this.gone]) {
      const name = childOf(file);
      if (name !== undefined) {
        entries.push([name, 'file']);
      }
    }
    for (const [link, type] of this.links) {
      const name = childOf(link);
      if (name !== undefined) {
        entries.push([name, type]);
      }
    }
    return entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  private statOf(entryPath: string): EntryStat | undefined {
    const size = this.files.get(entryPath);
    if (size !== undefined) {
      return { type: 'file', size, mtime: 0 };
    }
    return this.folders.has(entryPath) ? { type: 'directory', size: 0, mtime: 0 } : undefined;
  }
}
