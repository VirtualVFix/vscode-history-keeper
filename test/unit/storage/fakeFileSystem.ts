// An in-memory `HistoryFileSystem` and a recording `Log` for the storage unit tests. Posix paths only.
import * as path from 'node:path';
import type { Log } from '../../../src/contracts';
import type { EntryStat, HistoryFileSystem, ListedEntryType } from '../../../src/core/storage/fileSystem';

/**
 * The port's operations, as they appear in the call log. `delete` is the old recursive delete: the port no longer has
 * it, and the name stays so a test can still match on it.
 */
export type FsOperation =
  | 'stat'
  | 'readFile'
  | 'readFileUpTo'
  | 'writeFile'
  | 'rename'
  | 'delete'
  | 'deleteFile'
  | 'deleteEmptyFolder'
  | 'readDirectory'
  | 'createDirectory'
  | 'realPath'
  | 'syncFile'
  | 'syncFolder'
  | 'linkNew'
  | 'createNew';

/** One call to the fake, in order. `to` is set for `rename` and `linkNew`, `limit` for `readFileUpTo`. */
export interface FsCall {
  readonly op: FsOperation;
  readonly path: string;
  readonly to?: string;
  readonly limit?: number;
}

/** One `readFileUpTo` that returned: the bytes asked for at most, and the bytes it gave. */
export interface BoundedRead {
  readonly path: string;
  readonly limit: number;
  readonly returned: number;
}

/** Operations that change the disk. */
export const WRITE_OPERATIONS: readonly FsOperation[] = ['writeFile', 'rename', 'delete', 'deleteFile', 'deleteEmptyFolder', 'createDirectory', 'linkNew', 'createNew'];

interface FakeFile {
  readonly data: Uint8Array;
  readonly mtime: number;
  /** The path as last written, in its own case. */
  readonly name: string;
}

/** What a fake disk behaves like. */
export interface FakeOptions {
  /** Paths that differ only in case are the same path, as on macOS and Windows. A rename keeps the new case. */
  readonly caseInsensitive?: boolean;
  /**
   * Folders that are separate volumes: a rename between two of them, or between one and the rest of the disk,
   * fails with EXDEV, as a rename across devices does.
   */
  readonly volumes?: readonly string[];
}

interface Failure {
  readonly op: FsOperation;
  readonly match: (call: FsCall) => boolean;
  /** The errno code the injected error carries (EPERM, ENOTSUP...). Without it the error is the plain EIO one, with no `code`. */
  readonly code?: string;
}

/** An outside change in the gap of a host-like no-overwrite rename, used once. */
interface RenameGap {
  readonly match: (call: FsCall) => boolean;
  readonly action: () => void;
}

/** A write that stops part way, used once. */
interface PartialWrite {
  readonly match: (filePath: string, data: Uint8Array) => boolean;
  readonly before: (() => void) | undefined;
  /** The errno code the error carries, or none for the plain EIO one. */
  readonly code: string | undefined;
}

/** An outside change that runs once, right before the first call it matches. */
interface Interleave {
  readonly ops: readonly FsOperation[];
  readonly match: (call: FsCall) => boolean;
  readonly action: () => void;
}

/** The error of a write that stopped part way: EIO without a `code`, or the errno the test asked for. */
function partialWriteError(partial: PartialWrite, filePath: string): Error {
  if (partial.code === undefined) {
    return new Error(`EIO: injected write failure part way: ${filePath}`);
  }
  return Object.assign(new Error(`${partial.code}: injected write failure part way: ${filePath}`), { code: partial.code });
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** UTF-8 bytes of `text`. */
export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

interface FakeLink {
  /** The path of the link, in its own case. */
  readonly link: string;
  /** The folder or file it points to. */
  readonly target: string;
  /** A bind mount: the folder under a second path, which `realPath` can't tell from a folder of its own. */
  readonly bind?: boolean;
}

/**
 * In-memory files and folders with posix paths. Writes and renames create missing parent folders, as the port says.
 * A rename with `overwrite` (the default) replaces what is at the target by deleting it first, as the VS Code adapter's
 * does, unless the two paths differ only in case. So a rename onto a path that reaches the source through a link
 * deletes the source. A rename with `overwrite` false rejects with EEXIST when anything is at the target, checked
 * after any `onNext` change, so a move never replaces what arrived there late; `onRenameGap` opts into the host's gap
 * instead, where what arrives after the check is replaced. Folders and files can be linked with
 * `symlink`; a link to a file lists as `fileLink`, and a link to a missing target lists as `symlink` and stats as
 * nothing, as on a real disk. Every write gives the file a new mtime from a counter. `...Outside` methods change the
 * disk the way another program would: they aren't logged. `onNext` makes such a change in the middle of a store
 * operation.
 */
export class FakeFileSystem implements HistoryFileSystem {
  /** Every call through the port, in order. */
  readonly calls: FsCall[] = [];
  /** Every `readFileUpTo` that returned, in order: the recording of what a bounded read asked for and got. */
  readonly boundedReads: BoundedRead[] = [];
  /** Keyed by `key(path)`. */
  private readonly files = new Map<string, FakeFile>();
  /** Key to the folder's path in its own case. */
  private readonly folders = new Map<string, string>([['/', '/']]);
  private readonly failures: Failure[] = [];
  private readonly interleaves: Interleave[] = [];
  private readonly partialWrites: PartialWrite[] = [];
  private readonly renameGaps: RenameGap[] = [];
  /** Matchers for renames that delete their target, then fail. Each is used once. */
  private readonly renameFailsAfterDelete: ((call: FsCall) => boolean)[] = [];
  /** Symbolic links to folders, keyed by `fold(link)`. */
  private readonly links = new Map<string, FakeLink>();
  /** Paths (and what is below them) whose real path can't be told. */
  private readonly unresolved: string[] = [];
  private clock = 1_000_000;

  constructor(private readonly options: FakeOptions = {}) {}

  // Setup and inspection, not logged.

  /** Writes a file as another program would, creating parent folders. `mtime` defaults to the next counter value. */
  writeOutside(filePath: string, content: string | Uint8Array, mtime?: number): void {
    this.addFolder(path.posix.dirname(filePath));
    const data = typeof content === 'string' ? utf8(content) : new Uint8Array(content);
    const existing = this.files.get(this.key(filePath));
    this.files.set(this.key(filePath), { data, mtime: mtime ?? this.tick(), name: existing?.name ?? this.real(filePath) });
  }

  /**
   * Makes `linkPath` a symbolic link to the folder or file `targetPath`, as another program would. Every path through
   * the link reaches the target, and a rename or delete of the link itself acts on the link. A listing of the link's
   * parent shows a link to a file as `fileLink`, and any other link (to a folder, or to nothing) as `symlink`, as the
   * port says. Reads and writes at a link to a file reach that file. Nothing is checked: a link to a parent makes a
   * loop, as on a real disk.
   */
  symlink(linkPath: string, targetPath: string): void {
    this.addFolder(path.posix.dirname(this.real(linkPath)));
    const link = path.posix.join(this.real(path.posix.dirname(linkPath)), path.posix.basename(linkPath));
    this.links.set(this.fold(link), { link, target: targetPath });
  }

  /**
   * Makes `mountPath` a second path of the folder `targetPath`, as a bind mount does: every path through it reaches the
   * folder, it lists as a folder, and its stamp is the folder's. `realPath` does not resolve it, so the two paths look
   * like different folders to anything that goes by real paths.
   */
  bind(mountPath: string, targetPath: string): void {
    this.addFolder(path.posix.dirname(this.real(mountPath)));
    const link = path.posix.join(this.real(path.posix.dirname(mountPath)), path.posix.basename(mountPath));
    this.links.set(this.fold(link), { link, target: targetPath, bind: true });
  }

  /** Makes `realPath` reject for `somePath` and everything below it, as it does for a link that leads nowhere. */
  unresolvable(somePath: string): void {
    this.unresolved.push(somePath);
  }

  /** The folder or file a link points to, or undefined when no link is at the path. */
  linkTarget(linkPath: string): string | undefined {
    return this.links.get(this.fold(this.resolveLink(linkPath)))?.target;
  }

  /** Creates a folder and its parents as another program would. */
  mkdirOutside(folderPath: string): void {
    this.addFolder(folderPath);
  }

  /** Deletes a file or a folder with everything in it, as another program would. */
  deleteOutside(targetPath: string): void {
    this.remove(targetPath);
  }

  /** The file's text, or undefined when there's no file at the path. */
  text(filePath: string): string | undefined {
    const file = this.files.get(this.key(filePath));
    return file === undefined ? undefined : decoder.decode(file.data);
  }

  /** The file's bytes, or undefined when there's no file at the path. */
  bytes(filePath: string): Uint8Array | undefined {
    const file = this.files.get(this.key(filePath));
    return file === undefined ? undefined : new Uint8Array(file.data);
  }

  /** The file's mtime, or undefined when there's no file at the path. */
  mtimeOf(filePath: string): number | undefined {
    return this.files.get(this.key(filePath))?.mtime;
  }

  /** Whether a file is at the path. */
  isFile(filePath: string): boolean {
    return this.files.has(this.key(filePath));
  }

  /** Whether a folder is at the path. */
  isFolder(folderPath: string): boolean {
    return this.folders.has(this.key(folderPath));
  }

  /** Paths of every file, or of the files inside `folder`, sorted, each in the case it was last written with. */
  filePaths(folder?: string): string[] {
    const all = [...this.files.values()].map((file) => file.name);
    const inside = folder === undefined ? all : all.filter((filePath) => this.key(filePath).startsWith(this.key(folder) + '/'));
    return inside.sort();
  }

  /** Paths of the files inside `folder`, relative to it, sorted. */
  relativeFiles(folder: string): string[] {
    return this.filePaths(folder).map((filePath) => filePath.slice(folder.length + 1));
  }

  /** Every file's path and text, for comparing the whole disk before and after a step. */
  snapshot(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const filePath of this.filePaths()) {
      result[filePath] = this.text(filePath) ?? '';
    }
    return result;
  }

  /** The logged calls of these operations, in order. */
  callsOf(...ops: FsOperation[]): FsCall[] {
    return this.calls.filter((call) => ops.includes(call.op));
  }

  /** The logged calls that change the disk, in order. */
  writeCalls(): FsCall[] {
    return this.callsOf(...WRITE_OPERATIONS);
  }

  /** Forgets the call log, so a test can look at what one step did. */
  clearCalls(): void {
    this.calls.length = 0;
    this.boundedReads.length = 0;
  }

  /** The bounded reads of `filePath` that returned, in order. */
  boundedReadsOf(filePath: string): BoundedRead[] {
    return this.boundedReads.filter((read) => read.path === filePath);
  }

  // Accessors for the archive port bridge (`fakeArchiveFiles.ts`): it works on the same files, unlogged.

  /** What is at a path, a link at its end not followed. Not logged. */
  leafKind(somePath: string): 'file' | 'folder' | 'link' | undefined {
    return this.entryAt(this.resolveLink(somePath));
  }

  /** The key a path's entry is stored under (links in its parents resolved, case folded), the same for two spellings of one entry. */
  identityOf(somePath: string): string {
    return this.fold(this.resolveLink(somePath));
  }

  /** The stored bytes of the file at a path, by reference (don't change them), or undefined when no file is there. Not logged. */
  peekBytes(somePath: string): Uint8Array | undefined {
    return this.leafKind(somePath) === 'file' ? this.files.get(this.identityOf(somePath))?.data : undefined;
  }

  /**
   * Stores `data` by reference as the file at a path, with a new mtime, as a write through a file handle does. The parent
   * folder must exist (ENOENT otherwise) and no folder may be at the path (EISDIR). Not logged.
   */
  placeBytes(somePath: string, data: Uint8Array): void {
    if (!this.isFolder(path.posix.dirname(somePath))) {
      throw Object.assign(new Error(`ENOENT: no such folder: ${path.posix.dirname(somePath)}`), { code: 'ENOENT' });
    }
    if (this.leafKind(somePath) === 'folder') {
      throw Object.assign(new Error(`EISDIR: is a folder: ${somePath}`), { code: 'EISDIR' });
    }
    const key = this.identityOf(somePath);
    const existing = this.files.get(key);
    this.files.set(key, { data, mtime: this.tick(), name: existing?.name ?? this.resolveLink(somePath) });
  }

  /** Removes the file or link at a path, never a folder and never a link's target. Not logged. */
  removeLeaf(somePath: string): void {
    const kind = this.leafKind(somePath);
    if (kind === 'file' || kind === 'link') {
      this.removeAt(this.resolveLink(somePath));
    }
  }

  /** The names directly in a folder, as `readDirectory` lists them. Not logged. */
  namesIn(folderPath: string): string[] {
    return this.listing(folderPath).map(([name]) => name);
  }

  /** Whether two paths (parents' links resolved) sit on different volumes of `FakeOptions.volumes`. Not logged. */
  onDifferentVolumes(a: string, b: string): boolean {
    return this.crossesVolumes(this.resolveLink(a), this.resolveLink(b));
  }

  /** Makes the next rename that `match` accepts delete its target, as VS Code's does, and then reject. */
  failRenameAfterDeletingTarget(match: (call: FsCall) => boolean): void {
    this.renameFailsAfterDelete.push(match);
  }

  /**
   * Makes the next call of `op` that `match` accepts reject with an injected error: an EIO error without a `code`, or with
   * `code` an error whose `code` is that errno (EPERM, ENOTSUP, ENOSYS...), as the platform gives, for instance, where hard
   * links aren't supported.
   */
  failNext(op: FsOperation, match: (call: FsCall) => boolean, code?: string): void {
    this.failures.push(code === undefined ? { op, match } : { op, match, code });
  }

  /**
   * Makes the next no-overwrite rename that `match` accepts behave like the host's disk provider, which checks that the
   * target is free and then renames with replace: `action` (an outside change, as for `onNext`) runs after that check and
   * before the rename, which then replaces whatever `action` put at the target, a folder with everything in it included.
   * Used once. A rename whose target is taken at the check still rejects with EEXIST and leaves `action` armed.
   */
  onRenameGap(match: (call: FsCall) => boolean, action: () => void): void {
    this.renameGaps.push({ match, action });
  }

  /**
   * Makes the next `writeFile` that `match` accepts, by path and bytes, stop part way, as a write to a full or lost disk
   * does: `before` runs first (an outside change, like `onNext`), then the first half of the bytes lands at the path and
   * the call rejects. Those bytes stay. Matching by bytes finds a payload whatever name the code writes it under. With
   * `code` the error carries that errno code (ENOSPC for a full disk); without it, it is the plain EIO one.
   */
  failWritePartWay(match: (filePath: string, data: Uint8Array) => boolean, before?: () => void, code?: string): void {
    this.partialWrites.push({ match, before, code });
  }

  /**
   * Runs `action` once, right before the next call of one of `ops` that `match` accepts does its work: the call is
   * logged, then `action` changes the disk, then the call runs on the changed disk. For races with another window or
   * program, like a file written into a folder between the check that it is empty and its deletion. `action` should
   * change the disk through the `...Outside` methods or `symlink`, which aren't logged.
   */
  onNext(ops: FsOperation | readonly FsOperation[], match: (call: FsCall) => boolean, action: () => void): void {
    this.interleaves.push({ ops: typeof ops === 'string' ? [ops] : ops, match, action });
  }

  // The port.

  async stat(filePath: string): Promise<EntryStat | undefined> {
    this.log({ op: 'stat', path: filePath });
    const file = this.files.get(this.key(filePath));
    if (file !== undefined) {
      return { type: 'file', size: file.data.byteLength, mtime: file.mtime };
    }
    return this.folders.has(this.key(filePath)) ? { type: 'directory', size: 0, mtime: 0 } : undefined;
  }

  async readFile(filePath: string): Promise<Uint8Array> {
    this.log({ op: 'readFile', path: filePath });
    const file = this.files.get(this.key(filePath));
    if (file === undefined) {
      if (this.isFolder(filePath)) {
        throw new Error(`EISDIR: is a folder: ${filePath}`);
      }
      // Carries the errno code, as a read of a missing file on a disk does, so code that tells a missing file apart can.
      throw Object.assign(new Error(`ENOENT: no such file: ${filePath}`), { code: 'ENOENT' });
    }
    return new Uint8Array(file.data);
  }

  /** `readFile`, but the first `limit` bytes at most; recorded in `boundedReads` with what it gave. */
  async readFileUpTo(filePath: string, limit: number): Promise<Uint8Array> {
    this.log({ op: 'readFileUpTo', path: filePath, limit });
    const file = this.files.get(this.key(filePath));
    if (file === undefined) {
      if (this.isFolder(filePath)) {
        throw new Error(`EISDIR: is a folder: ${filePath}`);
      }
      throw Object.assign(new Error(`ENOENT: no such file: ${filePath}`), { code: 'ENOENT' });
    }
    const data = file.data.slice(0, Math.max(0, limit));
    this.boundedReads.push({ path: filePath, limit, returned: data.byteLength });
    return data;
  }

  async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    this.log({ op: 'writeFile', path: filePath });
    const partialIndex = this.partialWrites.findIndex((entry) => entry.match(filePath, data));
    const [partial] = partialIndex >= 0 ? this.partialWrites.splice(partialIndex, 1) : [];
    partial?.before?.();
    if (this.isFolder(filePath)) {
      throw new Error(`EISDIR: is a folder: ${filePath}`);
    }
    this.addFolder(path.posix.dirname(filePath));
    const existing = this.files.get(this.key(filePath));
    const written = partial === undefined ? new Uint8Array(data) : data.slice(0, Math.floor(data.byteLength / 2));
    this.files.set(this.key(filePath), { data: written, mtime: this.tick(), name: existing?.name ?? this.real(filePath) });
    if (partial !== undefined) {
      throw partialWriteError(partial, filePath);
    }
  }

  async rename(fromPath: string, toPath: string, overwrite = true): Promise<void> {
    this.log({ op: 'rename', path: fromPath, to: toPath });
    if (fromPath === toPath) {
      return;
    }
    // The parents are resolved, the last name is not: a link renames as itself.
    const from = this.resolveLink(fromPath);
    const to = this.resolveLink(toPath);
    // Without overwrite, anything at `to` stops the rename, unless it is `from` itself under another case.
    if (!overwrite && this.fold(from) !== this.fold(to) && this.entryAt(to) !== undefined) {
      throw Object.assign(new Error(`EEXIST: something is already at ${toPath}`), { code: 'EEXIST' });
    }
    if (!overwrite) {
      this.runRenameGap({ op: 'rename', path: fromPath, to: toPath });
    }
    // What VS Code's rename with overwrite does: delete an existing target first, unless the paths differ only in case.
    // Two paths to one entry through a link are different paths, so the source goes with the target.
    if (fromPath.toLowerCase() !== toPath.toLowerCase() && this.entryAt(to) !== undefined) {
      this.removeAt(to);
    }
    const failAfterDelete = this.renameFailsAfterDelete.findIndex((match) => match({ op: 'rename', path: fromPath, to: toPath }));
    if (failAfterDelete >= 0) {
      this.renameFailsAfterDelete.splice(failAfterDelete, 1);
      throw new Error(`EIO: injected rename failure after deleting the target: ${fromPath} -> ${toPath}`);
    }
    if (this.crossesVolumes(from, to)) {
      throw new Error(`EXDEV: cross-device link not permitted: ${from} -> ${to}`);
    }
    const link = this.links.get(this.fold(from));
    if (link !== undefined) {
      this.addFolder(path.posix.dirname(to));
      this.links.delete(this.fold(from));
      this.links.set(this.fold(to), { link: to, target: link.target });
      return;
    }
    const file = this.files.get(this.fold(from));
    if (file !== undefined) {
      if (this.folders.has(this.fold(to))) {
        throw new Error(`EISDIR: is a folder: ${to}`);
      }
      this.addFolder(path.posix.dirname(to));
      this.files.delete(this.fold(from));
      this.files.set(this.fold(to), { ...file, name: to });
      return;
    }
    if (!this.folders.has(this.fold(from))) {
      throw new Error(`ENOENT: no such file or folder: ${from}`);
    }
    const sameEntry = this.fold(from) === this.fold(to);
    if (!sameEntry && this.entryAt(to) !== undefined) {
      throw new Error(`EEXIST: a folder can't replace an existing path: ${to}`);
    }
    if (this.fold(to).startsWith(this.fold(from) + '/')) {
      throw new Error(`EINVAL: can't move a folder into itself: ${from} -> ${to}`);
    }
    this.addFolder(path.posix.dirname(to));
    const moved = (p: string): string => to + p.slice(from.length);
    for (const [key, entry] of [...this.files]) {
      if (key.startsWith(this.fold(from) + '/')) {
        this.files.delete(key);
        this.files.set(this.fold(moved(entry.name)), { ...entry, name: moved(entry.name) });
      }
    }
    for (const [key, entry] of [...this.links]) {
      if (key.startsWith(this.fold(from) + '/')) {
        this.links.delete(key);
        this.links.set(this.fold(moved(entry.link)), { link: moved(entry.link), target: entry.target });
      }
    }
    for (const [key, folder] of [...this.folders]) {
      if (key === this.fold(from) || key.startsWith(this.fold(from) + '/')) {
        this.folders.delete(key);
        this.folders.set(this.fold(moved(folder)), moved(folder));
      }
    }
  }

  /**
   * Deletes a file, or a link to a file alone (never the file it points to). Rejects with EISDIR at a folder or a link
   * to a folder, which stay: `deleteEmptyFolder` takes those. No error when nothing is there.
   */
  async deleteFile(targetPath: string): Promise<void> {
    this.log({ op: 'deleteFile', path: targetPath });
    const resolved = this.resolveLink(targetPath);
    const entry = this.entryAt(resolved);
    if (entry === 'folder') {
      throw new Error(`EISDIR: is a folder: ${targetPath}`);
    }
    if (entry === 'link' && this.folders.has(this.key(targetPath))) {
      throw new Error(`EISDIR: is a link to a folder: ${targetPath}`);
    }
    if (entry !== undefined) {
      this.removeAt(resolved);
    }
  }

  /**
   * Deletes a folder that holds nothing. Rejects with ENOTEMPTY when it holds anything, and with ENOTDIR at a file or
   * a link to a file; what is there stays. A link to a folder (or to nothing) is deleted as the link, as the adapters
   * do. No error when nothing is there.
   */
  async deleteEmptyFolder(folderPath: string): Promise<void> {
    this.log({ op: 'deleteEmptyFolder', path: folderPath });
    const resolved = this.resolveLink(folderPath);
    const entry = this.entryAt(resolved);
    if (entry === undefined) {
      return;
    }
    if (entry === 'link' && !this.files.has(this.key(folderPath))) {
      this.links.delete(this.fold(resolved));
      return;
    }
    if (entry !== 'folder' || resolved === '/') {
      throw new Error(`ENOTDIR: not a folder that can be deleted: ${folderPath}`);
    }
    const prefix = this.fold(resolved) + '/';
    const holdsSomething = [this.files.keys(), this.folders.keys(), this.links.keys()].some((keys) => [...keys].some((key) => key.startsWith(prefix)));
    if (holdsSomething) {
      throw new Error(`ENOTEMPTY: folder is not empty: ${folderPath}`);
    }
    this.folders.delete(this.fold(resolved));
  }

  async readDirectory(folderPath: string): Promise<readonly (readonly [string, ListedEntryType])[]> {
    this.log({ op: 'readDirectory', path: folderPath });
    return this.listing(folderPath);
  }

  /** The entries directly in a folder, sorted by name, empty when it isn't one. */
  private listing(folderPath: string): [string, ListedEntryType][] {
    if (!this.isFolder(folderPath)) {
      return [];
    }
    const entries: [string, ListedEntryType][] = [];
    for (const { link, bind: bound } of this.links.values()) {
      if (this.key(path.posix.dirname(link)) === this.key(folderPath)) {
        entries.push([path.posix.basename(link), bound ? 'directory' : this.files.has(this.key(link)) ? 'fileLink' : 'symlink']);
      }
    }
    for (const [key, folder] of this.folders) {
      if (key !== this.key(folderPath) && this.key(path.posix.dirname(folder)) === this.key(folderPath)) {
        entries.push([path.posix.basename(folder), 'directory']);
      }
    }
    for (const file of this.files.values()) {
      if (this.key(path.posix.dirname(file.name)) === this.key(folderPath)) {
        entries.push([path.posix.basename(file.name), 'file']);
      }
    }
    return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async createDirectory(folderPath: string): Promise<void> {
    this.log({ op: 'createDirectory', path: folderPath });
    this.addFolder(folderPath);
  }

  async realPath(somePath: string): Promise<string> {
    this.log({ op: 'realPath', path: somePath });
    const key = this.fold(somePath);
    if (this.unresolved.some((blocked) => key === this.fold(blocked) || key.startsWith(this.fold(blocked) + '/'))) {
      throw new Error(`ENOENT: can't resolve ${somePath}`);
    }
    return this.real(somePath, false);
  }

  /** Logged; the fake disk is always durable, so it only checks that a file or a link to one is there. `failNext` makes it fail. */
  async syncFile(filePath: string): Promise<void> {
    this.log({ op: 'syncFile', path: filePath });
    if (!this.files.has(this.key(filePath))) {
      throw Object.assign(new Error(`ENOENT: no such file: ${filePath}`), { code: 'ENOENT' });
    }
  }

  /** Logged; does nothing else, as on a disk that keeps every name. `failNext` makes it fail. */
  async syncFolder(folderPath: string): Promise<void> {
    this.log({ op: 'syncFolder', path: folderPath });
  }

  /**
   * A hard link as link(2) makes one: EEXIST when anything is at `newPath` (a file, a folder, a link, checked after any
   * `onNext` change), ENOENT when no file is at `existing` or the parent of `newPath` is missing, EXDEV across volumes.
   * The new name gets a copy of the bytes: the fake has no shared inodes, so a later write through one name doesn't show
   * through the other.
   */
  async linkNew(existingPath: string, newPath: string): Promise<void> {
    this.log({ op: 'linkNew', path: existingPath, to: newPath });
    const to = this.resolveLink(newPath);
    if (this.entryAt(to) !== undefined) {
      throw Object.assign(new Error(`EEXIST: something is already at ${newPath}`), { code: 'EEXIST' });
    }
    const file = this.files.get(this.key(existingPath));
    if (file === undefined || this.folders.has(this.key(existingPath))) {
      throw Object.assign(new Error(`ENOENT: no such file: ${existingPath}`), { code: 'ENOENT' });
    }
    if (!this.isFolder(path.posix.dirname(to))) {
      throw Object.assign(new Error(`ENOENT: no such folder: ${path.posix.dirname(newPath)}`), { code: 'ENOENT' });
    }
    if (this.crossesVolumes(this.resolveLink(existingPath), to)) {
      throw Object.assign(new Error(`EXDEV: cross-device link not permitted: ${existingPath} -> ${newPath}`), { code: 'EXDEV' });
    }
    this.files.set(this.fold(to), { data: new Uint8Array(file.data), mtime: file.mtime, name: to });
  }

  /**
   * An exclusive create and flush, as the port says. The `createNew` call is the open: `failNext('createNew')` fails it
   * before anything is made, and EEXIST comes when anything is at `filePath` (a link included, checked after any `onNext`
   * change), ENOENT when its parent folder is missing. Then the write, where `failWritePartWay` applies as to `writeFile`,
   * and the flush, logged as a `syncFile` of `filePath` that `failNext('syncFile')` fails. After a failed write or flush,
   * the look at the name is logged as a `stat` (`onNext('stat')` can put another writer's file there first), and the file
   * is removed only while the name still holds the one this call made.
   */
  async createNew(filePath: string, data: Uint8Array): Promise<void> {
    this.log({ op: 'createNew', path: filePath });
    const at = this.resolveLink(filePath);
    if (this.entryAt(at) !== undefined) {
      throw Object.assign(new Error(`EEXIST: something is already at ${filePath}`), { code: 'EEXIST' });
    }
    if (!this.isFolder(path.posix.dirname(at))) {
      throw Object.assign(new Error(`ENOENT: no such folder: ${path.posix.dirname(filePath)}`), { code: 'ENOENT' });
    }
    const partialIndex = this.partialWrites.findIndex((entry) => entry.match(filePath, data));
    const [partial] = partialIndex >= 0 ? this.partialWrites.splice(partialIndex, 1) : [];
    partial?.before?.();
    const written = partial === undefined ? new Uint8Array(data) : data.slice(0, Math.floor(data.byteLength / 2));
    const created: FakeFile = { data: written, mtime: this.tick(), name: at };
    this.files.set(this.fold(at), created);
    try {
      if (partial !== undefined) {
        throw partialWriteError(partial, filePath);
      }
      this.log({ op: 'syncFile', path: filePath });
    } catch (error) {
      this.removeIfCreated(filePath, at, created);
      throw error;
    }
  }

  // Internals.

  /** The cleanup of a failed `createNew`: a logged look at the name, then the removal while `at` still holds `created`. */
  private removeIfCreated(filePath: string, at: string, created: FakeFile): void {
    try {
      this.log({ op: 'stat', path: filePath });
    } catch {
      // A look that fails can't tell whose file it is: it stays.
      return;
    }
    if (this.files.get(this.fold(at)) === created) {
      this.files.delete(this.fold(at));
    }
  }

  /** The key of the entry a path reaches, links resolved. */
  private key(somePath: string): string {
    return this.fold(this.real(somePath));
  }

  /** The key of a path as it is, links not resolved. */
  private fold(somePath: string): string {
    return this.options.caseInsensitive === true ? somePath.toLowerCase() : somePath;
  }

  /** The path with every link in it replaced by its target; bind mounts too unless `binds` is false. */
  private real(somePath: string, binds = true): string {
    let current = somePath;
    for (let step = 0; this.links.size > 0; step += 1) {
      const key = this.fold(current);
      const hit = [...this.links.values()].find(
        ({ link, bind: bound }) => (binds || bound !== true) && (key === this.fold(link) || key.startsWith(this.fold(link) + '/')),
      );
      if (hit === undefined) {
        return current;
      }
      if (step > 40) {
        throw new Error(`ELOOP: too many levels of symbolic links: ${somePath}`);
      }
      current = hit.target + current.slice(hit.link.length);
    }
    return current;
  }

  /** The path with the links in its parents resolved, and its last name left alone. */
  private resolveLink(somePath: string): string {
    const parent = path.posix.dirname(somePath);
    if (parent === somePath) {
      return somePath;
    }
    const joined = path.posix.join(this.real(parent), path.posix.basename(somePath));
    // A bind mount is a folder under another path, not a link: its last name leads to the folder.
    return this.links.get(this.fold(joined))?.bind === true ? this.real(joined) : joined;
  }

  /** What is at a path whose parents are resolved, without following a link at the end. */
  private entryAt(resolved: string): 'link' | 'file' | 'folder' | undefined {
    if (this.links.has(this.fold(resolved))) {
      return 'link';
    }
    if (this.files.has(this.fold(resolved))) {
      return 'file';
    }
    return this.folders.has(this.fold(resolved)) ? 'folder' : undefined;
  }

  private crossesVolumes(from: string, to: string): boolean {
    const volumes = this.options.volumes ?? [];
    const volumeOf = (p: string): string | undefined => volumes.find((volume) => p === volume || p.startsWith(volume + '/'));
    return volumes.length > 0 && volumeOf(from) !== volumeOf(to);
  }

  private log(call: FsCall): void {
    this.calls.push(call);
    const interleave = this.interleaves.findIndex((entry) => entry.ops.includes(call.op) && entry.match(call));
    if (interleave >= 0) {
      const [entry] = this.interleaves.splice(interleave, 1);
      entry?.action();
    }
    const index = this.failures.findIndex((failure) => failure.op === call.op && failure.match(call));
    if (index >= 0) {
      const [failure] = this.failures.splice(index, 1);
      const code = failure?.code;
      if (code !== undefined) {
        throw Object.assign(new Error(`${code}: injected ${call.op} failure: ${call.path}`), { code });
      }
      throw new Error(`EIO: injected ${call.op} failure: ${call.path}`);
    }
  }

  /** Runs the action of the first armed rename gap that accepts `call`, and disarms it. */
  private runRenameGap(call: FsCall): void {
    const index = this.renameGaps.findIndex((gap) => gap.match(call));
    if (index >= 0) {
      const [gap] = this.renameGaps.splice(index, 1);
      gap?.action();
    }
  }

  private tick(): number {
    this.clock += 1;
    return this.clock;
  }

  private addFolder(folderPath: string): void {
    for (let current = this.real(folderPath); !this.folders.has(this.fold(current)); current = path.posix.dirname(current)) {
      if (this.files.has(this.fold(current))) {
        throw new Error(`ENOTDIR: a file is in the way: ${current}`);
      }
      this.folders.set(this.fold(current), current);
    }
  }

  /** Deletes what is at a path with resolved parents: a link goes alone, a folder with everything in it. */
  private removeAt(resolved: string): void {
    if (this.links.delete(this.fold(resolved))) {
      return;
    }
    this.remove(resolved);
  }

  private remove(targetPath: string): void {
    const target = this.key(targetPath);
    this.files.delete(target);
    for (const key of [...this.links.keys()]) {
      if (key.startsWith(target + '/')) {
        this.links.delete(key);
      }
    }
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(target + '/')) {
        this.files.delete(key);
      }
    }
    if (target === '/') {
      return;
    }
    for (const key of [...this.folders.keys()]) {
      if (key === target || key.startsWith(target + '/')) {
        this.folders.delete(key);
      }
    }
  }
}

/** A `Log` that keeps every message. */
export class RecordingLog implements Log {
  readonly infos: string[] = [];
  readonly warnings: string[] = [];
  readonly errors: string[] = [];
  readonly debugs: string[] = [];

  debug(message: string): void {
    this.debugs.push(message);
  }

  info(message: string): void {
    this.infos.push(message);
  }

  warn(message: string): void {
    this.warnings.push(message);
  }

  error(message: string): void {
    this.errors.push(message);
  }
}
