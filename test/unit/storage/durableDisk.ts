// What a crash would keep of the fake disk of a harness, for the HK-31 tests: which bytes and which names are durable, not
// only visible. The plain file port and the archive port of a harness share one disk, so the record follows both. Not a
// test file.
//
// The model. Every file and folder gets an id when it is first seen; a rename or a hard link carries the id along, as an
// inode does. A file's bytes are durable once a sync of that file saw them (`syncFile` on the plain port, `sync` of an
// archive handle), until they change. A name in a folder is durable once a `syncFolder` of that folder saw it. Until the
// next sync of the folder, every mapping the name had since (an id, or nothing) is a way a crash may leave it: a name made
// and not synced may be gone, a name removed and not synced may be back, a replaced name may lead to the old or the new
// file. A copy of a pair counts only when every way a crash may leave each name on its path (each folder up from the root
// of the disk, and the file) leads to durable bytes that hold the pair. Folders that exist when the record starts, and
// their entries, are durable then.
//
// After every call that can take a copy away (a plain `rename` or `deleteFile`, an archive `rename` or `unlink`, which is
// also how an archive is deleted and how a rewrite replaces it) the record checks that every old pair still has such a
// copy, and keeps a line for each one that hasn't. A check never throws: the store would take that for a disk error.
import * as path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { ArchiveHandle } from '../../../src/core/archive/ports';
import { crc32 } from '../archive/lockTestKit';
import { portError } from './fakeArchiveFiles';
import type { ArchiveHarness } from './helpers';

const META = '.meta.json';
/** The name of a month archive, or a further part of one. */
const ARCHIVE_NAME = /^history-\d{4}-\d{2}(?:\.\d+)?\.zip$/;
/** In a set of ways a name may come out of a crash: the name leads to nothing. */
const GONE = 0;

/** A place a pair may sit: plain under `root` at `entry`, or as entry `entry` of an archive directly in `root`. */
export interface PairPlace {
  readonly root: string;
  readonly entry: string;
}

/** A version with its label, as it was before the operation, and the places where a copy of it counts. */
export interface OldPair {
  /** Names the pair in the record's lines. */
  readonly name: string;
  readonly data: Uint8Array;
  /** The label's bytes; undefined for a version without one. */
  readonly sidecar?: Uint8Array;
  readonly places: readonly PairPlace[];
}

/** Whether two byte arrays hold the same bytes. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

const decoder = new TextDecoder();
const zipCache = new WeakMap<Uint8Array, ReadonlyMap<string, Uint8Array>>();

/**
 * The entries of the zip in `bytes` that its directory lists and whose data checks out against its CRC-32, by name. Empty
 * when no end record or directory can be read. Stored and deflated entries only, as the archive layer writes them.
 */
export function zipEntries(bytes: Uint8Array): ReadonlyMap<string, Uint8Array> {
  const cached = zipCache.get(bytes);
  if (cached !== undefined) {
    return cached;
  }
  const entries = new Map<string, Uint8Array>();
  zipCache.set(bytes, entries);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = bytes.byteLength - 22; at >= 0 && at >= bytes.byteLength - 22 - 0xffff; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) {
    return entries;
  }
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > bytes.byteLength || view.getUint32(at, true) !== 0x02014b50) {
      entries.clear();
      return entries;
    }
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const compressedSize = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const offset = view.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (offset + 30 > bytes.byteLength || view.getUint32(offset, true) !== 0x04034b50) {
      continue;
    }
    const dataStart = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Uint8Array;
    try {
      if (method === 0) {
        data = Uint8Array.from(raw);
      } else if (method === 8) {
        data = new Uint8Array(inflateRawSync(raw));
      } else {
        continue;
      }
    } catch {
      continue;
    }
    if (crc32(data) === crc) {
      entries.set(name, data);
    }
  }
  return entries;
}

/** A record of what a crash would keep on the disk of one harness. Start it with `watchDurability`. */
export class DurableDisk {
  /** One line for each check that found an old pair without a copy a crash would keep, in order, each line once. */
  readonly violations: string[] = [];
  /** How many checks ran: at least one for an operation that took a copy away. */
  checks = 0;
  private nextId = 1;
  /** The file at each visible path. */
  private fileIds = new Map<string, number>();
  /** The folder at each visible path, `/` included. */
  private folderIds = new Map<string, number>();
  private readonly folderIdSet = new Set<number>();
  /** The bytes a sync of each file saw last. */
  private readonly durableBytes = new Map<number, Uint8Array>();
  /** Whether each file holds the bytes a sync saw last (as it was last seen, for a file that is no longer visible). */
  private readonly clean = new Map<number, boolean>();
  /** For each folder, its entries as its last sync saw them. */
  private readonly durableNames = new Map<number, Map<string, number>>();
  /** For each folder, every mapping each name had since its last sync (`GONE` for nothing). */
  private readonly pendingNames = new Map<number, Map<string, Set<number>>>();
  private readonly failingFolderSyncs = new Set<string>();
  private readonly failingDataSyncs: string[] = [];

  constructor(
    private readonly h: ArchiveHarness,
    private readonly pairs: readonly OldPair[],
  ) {
    this.reconcile();
    this.pendingNames.clear();
    for (const [folderPath, id] of this.folderIds) {
      this.durableNames.set(id, this.listingOf(folderPath));
    }
    for (const [filePath, id] of this.fileIds) {
      const bytes = this.h.fs.peekBytes(filePath);
      if (bytes !== undefined) {
        this.durableBytes.set(id, Uint8Array.from(bytes));
        this.clean.set(id, true);
      }
    }
    this.watchPlainPort();
    this.watchArchivePort();
  }

  /** Makes every sync of the folder `folderPath`, through either port, reject with EIO, as a disk that refuses to flush it does. */
  failFolderSyncs(folderPath: string): void {
    this.failingFolderSyncs.add(folderPath);
  }

  /** Lets the syncs of the folder `folderPath` work again after `failFolderSyncs`, as for a retry once the disk recovered. */
  allowFolderSyncs(folderPath: string): void {
    this.failingFolderSyncs.delete(folderPath);
  }

  /** Makes every data sync of a file under `folderPath` (`syncFile`, or an archive handle's `sync`) reject with EIO. */
  failDataSyncsUnder(folderPath: string): void {
    this.failingDataSyncs.push(folderPath);
  }

  /** Whether a crash now would keep a copy of `pair`. */
  keepsCopyOf(pair: OldPair): boolean {
    this.reconcile();
    return this.hasCopy(pair);
  }

  // The ports.

  private watchPlainPort(): void {
    const fs = this.h.fs;
    const rename = fs.rename.bind(fs);
    const deleteFile = fs.deleteFile.bind(fs);
    const writeFile = fs.writeFile.bind(fs);
    const createDirectory = fs.createDirectory.bind(fs);
    const deleteEmptyFolder = fs.deleteEmptyFolder.bind(fs);
    const linkNew = fs.linkNew.bind(fs);
    const createNew = fs.createNew.bind(fs);
    const syncFile = fs.syncFile.bind(fs);
    const syncFolder = fs.syncFolder.bind(fs);
    fs.rename = async (from: string, to: string, overwrite?: boolean): Promise<void> => {
      this.reconcile();
      const kind = fs.leafKind(from);
      // The host's rename with overwrite deletes the target first: a crash may keep the name with nothing at it.
      if (overwrite !== false && from !== to && fs.leafKind(to) !== undefined) {
        this.mayBeGone(to);
      }
      try {
        await rename(from, to, overwrite);
        this.carry(from, to, kind);
      } finally {
        this.afterCopyTaken(`rename ${from} -> ${to}`);
      }
    };
    fs.deleteFile = async (targetPath: string): Promise<void> => {
      this.reconcile();
      try {
        await deleteFile(targetPath);
      } finally {
        this.afterCopyTaken(`deleteFile ${targetPath}`);
      }
    };
    fs.writeFile = (filePath: string, data: Uint8Array) => this.thenReconcile(writeFile(filePath, data));
    fs.createDirectory = (folderPath: string) => this.thenReconcile(createDirectory(folderPath));
    fs.deleteEmptyFolder = (folderPath: string) => this.thenReconcile(deleteEmptyFolder(folderPath));
    // The port's exclusive create flushes the bytes it wrote: a data sync failure under the folder fails that flush.
    fs.createNew = async (filePath: string, data: Uint8Array): Promise<void> => {
      if (this.dataSyncFails(filePath)) {
        fs.failNext('syncFile', (call) => call.path === filePath);
      }
      try {
        await createNew(filePath, data);
      } finally {
        this.reconcile();
      }
      const id = this.fileIds.get(filePath);
      if (id !== undefined) {
        this.bytesSynced(id);
      }
    };
    fs.linkNew = async (existing: string, newPath: string): Promise<void> => {
      this.reconcile();
      try {
        await linkNew(existing, newPath);
        this.share(existing, newPath);
      } finally {
        this.reconcile();
      }
    };
    fs.syncFile = async (filePath: string): Promise<void> => {
      await syncFile(filePath);
      if (this.dataSyncFails(filePath)) {
        throw Object.assign(new Error(`EIO: injected data sync failure: ${filePath}`), { code: 'EIO' });
      }
      this.reconcile();
      const id = this.fileIds.get(filePath);
      if (id !== undefined) {
        this.bytesSynced(id);
      }
    };
    fs.syncFolder = async (folderPath: string): Promise<void> => {
      await syncFolder(folderPath);
      if (this.failingFolderSyncs.has(folderPath)) {
        throw Object.assign(new Error(`EIO: injected folder sync failure: ${folderPath}`), { code: 'EIO' });
      }
      this.folderSynced(folderPath);
    };
  }

  private watchArchivePort(): void {
    const files = this.h.archive.files;
    const openRead = files.openRead.bind(files);
    const openWrite = files.openWrite.bind(files);
    const createExclusive = files.createExclusive.bind(files);
    const rename = files.rename.bind(files);
    const link = files.link.bind(files);
    const unlink = files.unlink.bind(files);
    const syncFolder = files.syncFolder.bind(files);
    files.openRead = async (filePath: string): Promise<ArchiveHandle | undefined> => {
      const handle = await openRead(filePath);
      return handle === undefined ? undefined : this.watchHandle(handle);
    };
    files.openWrite = async (filePath: string): Promise<ArchiveHandle> => {
      try {
        return this.watchHandle(await openWrite(filePath));
      } finally {
        this.reconcile();
      }
    };
    files.createExclusive = async (filePath: string, data?: Uint8Array): Promise<ArchiveHandle> => {
      try {
        return this.watchHandle(await createExclusive(filePath, data));
      } finally {
        this.reconcile();
      }
    };
    files.rename = async (from: string, to: string): Promise<void> => {
      this.reconcile();
      const kind = this.h.fs.leafKind(from);
      try {
        await rename(from, to);
        this.carry(from, to, kind);
      } finally {
        this.afterCopyTaken(`archive rename ${from} -> ${to}`);
      }
    };
    files.link = async (existing: string, newPath: string): Promise<void> => {
      this.reconcile();
      try {
        await link(existing, newPath);
        this.share(existing, newPath);
      } finally {
        this.reconcile();
      }
    };
    files.unlink = async (filePath: string): Promise<void> => {
      this.reconcile();
      try {
        await unlink(filePath);
      } finally {
        this.afterCopyTaken(`archive unlink ${filePath}`);
      }
    };
    files.syncFolder = async (folder: string): Promise<void> => {
      await syncFolder(folder);
      if (this.failingFolderSyncs.has(folder)) {
        throw portError('EIO', 'injected syncFolder', folder);
      }
      this.folderSynced(folder);
    };
  }

  /** The handle, with its `sync` recorded for the file it was opened on. */
  private watchHandle(handle: ArchiveHandle): ArchiveHandle {
    this.reconcile();
    const id = this.fileIds.get(handle.path);
    return {
      path: handle.path,
      stamp: () => handle.stamp(),
      read: (position, length) => handle.read(position, length),
      write: (position, data) => handle.write(position, data),
      truncate: (length) => handle.truncate(length),
      sync: async () => {
        await handle.sync();
        if (this.dataSyncFails(handle.path)) {
          throw portError('EIO', 'injected sync', handle.path);
        }
        this.reconcile();
        if (id !== undefined) {
          this.bytesSynced(id);
        }
      },
      close: () => handle.close(),
    };
  }

  private async thenReconcile(done: Promise<void>): Promise<void> {
    try {
      await done;
    } finally {
      this.reconcile();
    }
  }

  private dataSyncFails(filePath: string): boolean {
    return this.failingDataSyncs.some((folder) => filePath.startsWith(folder + '/'));
  }

  // The record.

  /** Brings the ids and the ways each name may come out of a crash up to date with the disk as it is now. */
  private reconcile(): void {
    const files = new Map<string, number>();
    const folders = new Map<string, number>([['/', this.folderIds.get('/') ?? this.newFolderId()]]);
    const visit = (folder: string): void => {
      for (const name of this.h.fs.namesIn(folder)) {
        const child = path.posix.join(folder, name);
        const kind = this.h.fs.leafKind(child);
        if (kind === 'file') {
          files.set(child, this.fileIds.get(child) ?? this.newId());
        } else if (kind === 'folder') {
          folders.set(child, this.folderIds.get(child) ?? this.newFolderId());
          visit(child);
        }
      }
    };
    visit('/');
    this.fileIds = files;
    this.folderIds = folders;
    for (const [filePath, id] of files) {
      const bytes = this.h.fs.peekBytes(filePath);
      const durable = this.durableBytes.get(id);
      this.clean.set(id, bytes !== undefined && durable !== undefined && sameBytes(bytes, durable));
    }
    for (const [folderPath, id] of folders) {
      const listing = this.listingOf(folderPath);
      const pending = this.pendingNames.get(id) ?? new Map<string, Set<number>>();
      this.pendingNames.set(id, pending);
      const names = new Set([...listing.keys(), ...pending.keys(), ...(this.durableNames.get(id)?.keys() ?? [])]);
      for (const name of names) {
        const ways = pending.get(name) ?? new Set<number>();
        ways.add(listing.get(name) ?? GONE);
        pending.set(name, ways);
      }
    }
  }

  /** The files and folders directly in a visible folder, with their ids. Links are not entries of the record. */
  private listingOf(folderPath: string): Map<string, number> {
    const listing = new Map<string, number>();
    for (const name of this.h.fs.namesIn(folderPath)) {
      const child = path.posix.join(folderPath, name);
      const id = this.fileIds.get(child) ?? this.folderIds.get(child);
      if (id !== undefined) {
        listing.set(name, id);
      }
    }
    return listing;
  }

  private newId(): number {
    this.nextId += 1;
    return this.nextId;
  }

  private newFolderId(): number {
    const id = this.newId();
    this.folderIdSet.add(id);
    return id;
  }

  /** A rename moved what was at `from` (a file or a folder with everything in it) to `to`: the ids go with it. */
  private carry(from: string, to: string, kind: 'file' | 'folder' | 'link' | undefined): void {
    if (kind === 'file') {
      const id = this.fileIds.get(from);
      if (id !== undefined) {
        this.fileIds.delete(from);
        this.fileIds.set(to, id);
      }
      return;
    }
    if (kind !== 'folder') {
      return;
    }
    const moved = (somePath: string): string | undefined =>
      somePath === from ? to : somePath.startsWith(from + '/') ? to + somePath.slice(from.length) : undefined;
    for (const ids of [this.fileIds, this.folderIds]) {
      for (const [somePath, id] of [...ids]) {
        const next = moved(somePath);
        if (next !== undefined) {
          ids.delete(somePath);
          ids.set(next, id);
        }
      }
    }
  }

  /** A hard link gave the file at `existing` the name `newPath` too. */
  private share(existing: string, newPath: string): void {
    const id = this.fileIds.get(existing);
    if (id !== undefined) {
      this.fileIds.set(newPath, id);
    }
  }

  /** The name at `somePath` may come out of a crash with nothing at it. */
  private mayBeGone(somePath: string): void {
    const parent = this.folderIds.get(path.posix.dirname(somePath));
    if (parent === undefined) {
      return;
    }
    const pending = this.pendingNames.get(parent) ?? new Map<string, Set<number>>();
    this.pendingNames.set(parent, pending);
    const ways = pending.get(path.posix.basename(somePath)) ?? new Set<number>();
    ways.add(GONE);
    pending.set(path.posix.basename(somePath), ways);
  }

  private bytesSynced(id: number): void {
    for (const [filePath, fileId] of this.fileIds) {
      const bytes = fileId === id ? this.h.fs.peekBytes(filePath) : undefined;
      if (bytes !== undefined) {
        this.durableBytes.set(id, Uint8Array.from(bytes));
        this.clean.set(id, true);
        return;
      }
    }
  }

  private folderSynced(folderPath: string): void {
    this.reconcile();
    const id = this.folderIds.get(folderPath);
    if (id !== undefined) {
      this.durableNames.set(id, this.listingOf(folderPath));
      this.pendingNames.set(id, new Map());
    }
  }

  /** After a call that can take a copy away: every old pair must still have a copy a crash would keep. */
  private afterCopyTaken(what: string): void {
    this.reconcile();
    this.checks += 1;
    for (const pair of this.pairs) {
      if (!this.hasCopy(pair)) {
        const line = `after ${what}: a crash would keep no copy of ${pair.name}`;
        if (!this.violations.includes(line)) {
          this.violations.push(line);
        }
      }
    }
  }

  /** Whether a crash keeps a copy of the pair at one of its places, plain or archived, as the record stands. */
  private hasCopy(pair: OldPair): boolean {
    return pair.places.some((place) => this.plainCopyAt(pair, place) || this.archivedCopyIn(pair, place));
  }

  /** Every way a crash may leave the name `name` in the folder `folderId`. */
  private waysOf(folderId: number, name: string): Set<number> {
    const ways = new Set(this.pendingNames.get(folderId)?.get(name) ?? []);
    ways.add(this.durableNames.get(folderId)?.get(name) ?? GONE);
    return ways;
  }

  /** The folder at `folderPath` after any crash, or undefined when a crash may leave another one there, or none. */
  private folderAfterCrash(folderPath: string): number | undefined {
    let current = this.folderIds.get('/');
    for (const name of folderPath.split('/').filter((part) => part !== '')) {
      if (current === undefined) {
        return undefined;
      }
      const ways = [...this.waysOf(current, name)];
      const [only] = ways;
      if (ways.length !== 1 || only === undefined || !this.folderIdSet.has(only)) {
        return undefined;
      }
      current = only;
    }
    return current;
  }

  /** Whether every way a crash may leave `name` in `folderId` is a file whose durable bytes pass `test`. */
  private fileAfterCrash(folderId: number, name: string, test: (bytes: Uint8Array) => boolean): boolean {
    for (const way of this.waysOf(folderId, name)) {
      const bytes = this.durableBytes.get(way);
      if (way === GONE || this.folderIdSet.has(way) || this.clean.get(way) !== true || bytes === undefined || !test(bytes)) {
        return false;
      }
    }
    return true;
  }

  /** Whether a crash keeps the pair as plain files at its place. */
  private plainCopyAt(pair: OldPair, place: PairPlace): boolean {
    const versionPath = path.posix.join(place.root, place.entry);
    const folder = this.folderAfterCrash(path.posix.dirname(versionPath));
    if (folder === undefined) {
      return false;
    }
    const name = path.posix.basename(versionPath);
    const { sidecar } = pair;
    return (
      this.fileAfterCrash(folder, name, (bytes) => sameBytes(bytes, pair.data)) &&
      (sidecar === undefined || this.fileAfterCrash(folder, name + META, (bytes) => sameBytes(bytes, sidecar)))
    );
  }

  /** Whether a crash keeps the pair in an archive directly in the place's root. */
  private archivedCopyIn(pair: OldPair, place: PairPlace): boolean {
    const root = this.folderAfterCrash(place.root);
    if (root === undefined) {
      return false;
    }
    const names = new Set([...(this.durableNames.get(root)?.keys() ?? []), ...(this.pendingNames.get(root)?.keys() ?? [])]);
    const { sidecar } = pair;
    const holdsPair = (bytes: Uint8Array): boolean => {
      const entries = zipEntries(bytes);
      const data = entries.get(place.entry);
      const label = entries.get(place.entry + META);
      return data !== undefined && sameBytes(data, pair.data) && (sidecar === undefined || (label !== undefined && sameBytes(label, sidecar)));
    };
    return [...names].some((name) => ARCHIVE_NAME.test(name) && this.fileAfterCrash(root, name, holdsPair));
  }
}

/**
 * Starts a record of what a crash would keep on the disk of `h`, with what is on it now as durable, and the old pairs it
 * checks. Call it once the disk is seeded and before the operation.
 */
export function watchDurability(h: ArchiveHarness, pairs: readonly OldPair[]): DurableDisk {
  return new DurableDisk(h, pairs);
}
