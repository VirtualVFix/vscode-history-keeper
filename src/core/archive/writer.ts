// The write side of the archive. Append and drop work in place and are ordered so that a crash at any byte leaves the old
// archive, the new one, or a file `recoverArchive` rebuilds without losing anything that wasn't being written. A rewrite
// builds a temp file and renames it over the archive. Every write to the archive goes through `guardWrite` first.
import { crc32 } from './crc32';
import { planKeptRecords, withOffset } from './copyRecords';
import type { KeptRecord } from './copyRecords';
import {
  centralRecordLength,
  encodeCentralRecord,
  encodeDirectory,
  encodeEndRecord,
  encodeEntry,
  encodeLocalHeader,
  END_LENGTH,
  localEntryLength,
} from './format';
import type { CentralRecord, EncodedEntry, NewEntry } from './format';
import { checkNewName, splitPath, tempPathOf } from './names';
import { ARCHIVE_TUNABLES, ArchiveError } from './ports';
import type { ArchiveHandle, ArchiveTunables } from './ports';
import { readEntryData } from './reader';
import type { ArchiveEntry, ParsedArchive } from './reader';
import { carryStoredNames, storedNamesOf } from './storedNames';
import type { StoredNames } from './storedNames';
import { archiveAfter, COPY_CHUNK, DEAD_MARKER, guardWrite, NameSpace, readCapsOf, requireAppendable, requireDirectoryRoom } from './writeSupport';
import type { FileState, WriteContext } from './writeSupport';

// The tests reach recovery and the write context through the writer.
export { recoverArchive } from './recovery';
export type { WriteContext } from './writeSupport';

/** What to do with an item whose name is already in the archive. */
export type OnExisting = 'fail' | 'replace' | 'keepIfSame';

/** What an append did, by entry name. `replaced` is a subset of `written`. */
export interface AppendResult {
  readonly written: readonly string[];
  readonly replaced: readonly string[];
  readonly kept: readonly string[];
}

/** What a rewrite does to the archive's entries, by name. */
export interface RewritePlan {
  readonly drop?: readonly string[];
  readonly rename?: ReadonlyMap<string, string>;
  readonly add?: readonly NewEntry[];
}

function refusal(ctx: WriteContext, kind: 'nameTaken' | 'badName' | 'tooLarge' | 'full', message: string): ArchiveError {
  return new ArchiveError(kind, ctx.archivePath, message);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Throws badName when we may not write the name. */
function checkName(ctx: WriteContext, name: string): void {
  const check = checkNewName(name);
  if (!check.ok) {
    throw refusal(ctx, 'badName', `${JSON.stringify(name)} is not a name we write (${check.problem})`);
  }
}

/** Throws badName for a name we may not write, tooLarge for an entry over the cap. */
function checkNewEntry(ctx: WriteContext, item: NewEntry): void {
  checkName(ctx, item.name);
  if (item.data.length > ctx.tunables.maxEntryBytes) {
    throw refusal(ctx, 'tooLarge', `${item.name} has ${item.data.length} bytes, over the ${ctx.tunables.maxEntryBytes} an entry may have`);
  }
}

/** Encodes `items` one after the other from `offset`. */
function encodeFrom(items: readonly NewEntry[], offset: number): EncodedEntry[] {
  const encoded: EncodedEntry[] = [];
  let at = offset;
  for (const item of items) {
    const entry = encodeEntry(item, at);
    encoded.push(entry);
    at += entry.bytes.length;
  }
  return encoded;
}

// Append.

/** Throws nameTaken for an item that repeats another, or clashes as folder and file with the archive or another item. */
function checkNamesApart(ctx: WriteContext, stored: StoredNames, items: readonly NewEntry[]): void {
  const own = new NameSpace();
  for (const { name } of items) {
    if (own.has(name) || own.clashes(name) || stored.clashes(name)) {
      throw refusal(ctx, 'nameTaken', `${name} clashes with another name in the archive or in this write`);
    }
    own.add(name);
  }
}

/** Whether the one stored entry of a name has exactly the bytes of `item`: size and CRC first, then the bytes. */
async function storedSameAs(ctx: WriteContext, archive: ParsedArchive, item: NewEntry, stored: readonly CentralRecord[]): Promise<boolean> {
  const [only] = stored;
  const entry: ArchiveEntry | undefined = archive.entries.find((e) => e.name === item.name);
  if (stored.length !== 1 || only === undefined || entry === undefined || entry.offset !== only.offset) {
    return false;
  }
  if (entry.size !== item.data.length || entry.crc32 !== crc32(item.data)) {
    return false;
  }
  try {
    return sameBytes(await readEntryData(ctx.handle, archive, entry, readCapsOf(ctx.tunables)), item.data);
  } catch (error) {
    if (error instanceof ArchiveError && error.kind === 'unreadable') {
      return false;
    }
    throw error;
  }
}

/** What an append will do, decided before anything is written. */
export interface AppendPlan {
  readonly toWrite: readonly NewEntry[];
  readonly kept: readonly string[];
  /** The records of the names being replaced. */
  readonly removed: ReadonlySet<CentralRecord>;
}

/** What an append of a plan reports, by entry name. */
export function appendResultOf(plan: AppendPlan): AppendResult {
  const replacedNames = new Set([...plan.removed].map((r) => r.name));
  return {
    written: plan.toWrite.map((i) => i.name),
    replaced: plan.toWrite.filter((i) => replacedNames.has(i.name)).map((i) => i.name),
    kept: plan.kept,
  };
}

/**
 * Works out what an append would write: names checked, `keepIfSame` compared, replaced records found. Throws badName,
 * tooLarge or nameTaken as the append would. Capacity is checked by the append itself, only when it writes.
 */
export async function planAppend(ctx: WriteContext, archive: ParsedArchive, items: readonly NewEntry[], onExisting: OnExisting): Promise<AppendPlan> {
  items.forEach((item) => checkNewEntry(ctx, item));
  const names = storedNamesOf(archive.records);
  checkNamesApart(ctx, names, items);
  const toWrite: NewEntry[] = [];
  const kept: string[] = [];
  const removed = new Set<CentralRecord>();
  for (const item of items) {
    // Only a name that is stored has its records looked up, which walks them all.
    const stored = names.has(item.name) ? archive.records.filter((record) => record.name === item.name) : undefined;
    if (stored === undefined) {
      toWrite.push(item);
    } else if (onExisting === 'replace') {
      toWrite.push(item);
      stored.forEach((record) => removed.add(record));
    } else if (onExisting === 'keepIfSame' && (await storedSameAs(ctx, archive, item, stored))) {
      kept.push(item.name);
    } else {
      throw refusal(ctx, 'nameTaken', `${item.name} is already in the archive`);
    }
  }
  return { toWrite, kept, removed };
}

/** Where the first of `records` starts in the file; Infinity for none. A loop: spreading a large set into `Math.min` can overflow the stack. */
function firstOffset(records: ReadonlySet<CentralRecord>): number {
  let first = Infinity;
  for (const record of records) {
    first = Math.min(first, record.offset);
  }
  return first;
}

/** Whether every record being replaced lies after every record that stays, so the new entries can take their place. */
function replacesTail(archive: ParsedArchive, removed: ReadonlySet<CentralRecord>, first: number): boolean {
  return archive.records.every((r) => removed.has(r) || r.offset + localEntryLength(r) <= first);
}

/**
 * Writes dead markers on the local headers of `records`, then syncs. The archive must be as `state` says. A record whose
 * marker would not end before `directoryOffset` (the directory of the archive being written over) is skipped: only a crafted
 * record points there, and a marker must never grow the file or land in the directory.
 */
async function markDead(ctx: WriteContext, records: Iterable<CentralRecord>, state: FileState, directoryOffset: number): Promise<void> {
  const marked = [...records].filter((record) => record.offset + DEAD_MARKER.length <= directoryOffset);
  if (marked.length === 0) {
    return;
  }
  await guardWrite(ctx, state);
  for (const record of marked) {
    await ctx.handle.write(record.offset, DEAD_MARKER);
  }
  await ctx.handle.sync();
}

/**
 * Append in place. Requires archive.appendable. Throws full, tooLarge, nameTaken, badName, conflict; nothing written on a
 * throw before the write. Returns the archive as it is now (computed, not re-read). `planned` is the plan the caller
 * already made for this very `archive`, `items` and `onExisting`.
 */
export async function appendEntries(
  ctx: WriteContext,
  archive: ParsedArchive,
  items: readonly NewEntry[],
  onExisting: OnExisting,
  planned?: AppendPlan,
): Promise<{ readonly archive: ParsedArchive; readonly result: AppendResult }> {
  requireAppendable(ctx, archive);
  const plan = planned ?? (await planAppend(ctx, archive, items, onExisting));
  const { toWrite, removed } = plan;
  if (archive.records.length - removed.size + toWrite.length > ctx.tunables.maxEntries) {
    throw refusal(ctx, 'full', `The archive would pass ${ctx.tunables.maxEntries} entries`);
  }
  const result = appendResultOf(plan);
  if (toWrite.length === 0) {
    return { archive, result };
  }
  // A tail replace starts where the first replaced entry was; everything else starts at the old directory.
  const first = firstOffset(removed);
  const replacingTail = removed.size > 0 && replacesTail(archive, removed, first);
  const start = replacingTail ? first : archive.directoryOffset;
  const encoded = encodeFrom(toWrite, start);
  const directoryOffset = start + encoded.reduce((sum, e) => sum + e.bytes.length, 0);
  const added = encoded.map((e) => e.record);
  const directory = encodeDirectory([...archive.records.filter((r) => !removed.has(r)), ...added], directoryOffset);
  const after = archiveAfter(archive, { removed: [...removed], added, directoryOffset, directory });
  requireDirectoryRoom(ctx, directory.length - END_LENGTH);
  if (after.fileSize > ctx.tunables.maxBytes) {
    throw refusal(ctx, 'full', `The archive would pass ${ctx.tunables.maxBytes} bytes`);
  }
  await guardWrite(ctx, archive);
  if (replacingTail) {
    // The replaced bytes go first: a crash can't leave the old end record in front of a shorter new directory.
    await ctx.handle.truncate(start);
  }
  await ctx.handle.write(start, concatBytes([...encoded.map((e) => e.bytes), directory]));
  if (!replacingTail && after.fileSize < archive.fileSize) {
    // Only when a name with several records is replaced by one: the file shrinks, and the old end record's tail must go.
    await ctx.handle.truncate(after.fileSize);
  }
  await ctx.handle.sync();
  if (!replacingTail && removed.size > 0) {
    await markDead(ctx, removed, after, archive.directoryOffset);
  }
  carryStoredNames(archive.records, after.records, [...removed], added);
  return { archive: after, result };
}

// Drop.

/** Directory-only drop, fsync, then dead markers on the dropped local headers, fsync. Requires appendable. Unknown names are ignored. */
export async function dropEntries(ctx: WriteContext, archive: ParsedArchive, names: readonly string[]): Promise<ParsedArchive> {
  requireAppendable(ctx, archive);
  const dropping = new Set(names);
  const removed = archive.records.filter((r) => r.name !== undefined && dropping.has(r.name));
  if (removed.length === 0) {
    return archive;
  }
  const gone = new Set(removed);
  const directory = encodeDirectory(
    archive.records.filter((r) => !gone.has(r)),
    archive.directoryOffset,
  );
  const after = archiveAfter(archive, { removed, added: [], directoryOffset: archive.directoryOffset, directory });
  await guardWrite(ctx, archive);
  // Truncating first, as a tail replace does: a torn directory write never sits in front of the old end record.
  await ctx.handle.truncate(archive.directoryOffset);
  await ctx.handle.write(archive.directoryOffset, directory);
  await ctx.handle.sync();
  await markDead(ctx, removed, after, archive.directoryOffset);
  carryStoredNames(archive.records, after.records, removed, []);
  return after;
}

// Rewrite.

/** Throws badName, tooLarge or nameTaken for a plan that would write a bad or doubled name. */
function checkRewritePlan(ctx: WriteContext, archive: ParsedArchive, plan: RewritePlan): void {
  const dropping = new Set(plan.drop ?? []);
  const staying = new NameSpace();
  const targets: string[] = [];
  const renamed = new Set<string>();
  for (const { name } of archive.records) {
    if (name === undefined || dropping.has(name)) {
      continue;
    }
    const target = plan.rename?.get(name);
    if (target === undefined) {
      staying.add(name);
    } else if (!renamed.has(name)) {
      // A name with several records takes its new name once; two names onto one target is a clash below.
      renamed.add(name);
      targets.push(target);
    }
  }
  const added = plan.add ?? [];
  added.forEach((item) => checkNewEntry(ctx, item));
  for (const name of [...targets, ...added.map((i) => i.name)]) {
    checkName(ctx, name);
    if (staying.has(name) || staying.clashes(name)) {
      throw refusal(ctx, 'nameTaken', `${name} is taken in the archive`);
    }
    staying.add(name);
  }
}

/** Collects bytes and writes them to a file in order, in big pieces. */
class Sink {
  /** How many bytes have been pushed, written or not. */
  position = 0;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;

  constructor(private readonly handle: ArchiveHandle) {}

  async push(bytes: Uint8Array): Promise<void> {
    this.pending.push(bytes);
    this.pendingBytes += bytes.length;
    this.position += bytes.length;
    if (this.pendingBytes >= COPY_CHUNK) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.pendingBytes > 0) {
      await this.handle.write(this.position - this.pendingBytes, concatBytes(this.pending));
      this.pending = [];
      this.pendingBytes = 0;
    }
  }
}

/** Copies `length` bytes of the archive from `from` into the sink, a piece at a time. */
async function copyData(ctx: WriteContext, from: number, length: number, sink: Sink): Promise<void> {
  for (let done = 0; done < length; ) {
    const piece = await ctx.handle.read(from + done, Math.min(COPY_CHUNK, length - done));
    if (piece.length === 0) {
      throw new ArchiveError('conflict', ctx.archivePath, 'The archive got shorter while it was copied');
    }
    await sink.push(piece);
    done += piece.length;
  }
}

/** Writes one kept record at the sink's position and returns its central record. */
async function writeKept(ctx: WriteContext, kept: KeptRecord, sink: Sink): Promise<Uint8Array> {
  const offset = sink.position;
  if (kept.kind === 'verbatim') {
    await copyData(ctx, kept.record.offset, kept.length, sink);
    return withOffset(kept.central, offset);
  }
  const placed = { ...kept.record, offset };
  await sink.push(encodeLocalHeader(placed));
  await copyData(ctx, kept.dataOffset, placed.compressedSize, sink);
  return encodeCentralRecord(placed);
}

/** Fills the sink with the whole new archive: kept records, added entries, directory and end record. */
async function writeNewArchive(ctx: WriteContext, kept: readonly KeptRecord[], added: readonly EncodedEntry[], sink: Sink): Promise<void> {
  const central: Uint8Array[] = [];
  for (const record of kept) {
    central.push(await writeKept(ctx, record, sink));
  }
  for (const entry of added) {
    central.push(encodeCentralRecord({ ...entry.record, offset: sink.position }));
    await sink.push(entry.bytes);
  }
  const directoryOffset = sink.position;
  const directory = concatBytes(central);
  await sink.push(directory);
  await sink.push(encodeEndRecord(central.length, directory.length, directoryOffset));
  await sink.flush();
}

/** Writes, syncs and closes the temp file. The file is deleted when anything fails. */
async function buildTempFile(ctx: WriteContext, tempPath: string, kept: readonly KeptRecord[], added: readonly EncodedEntry[]): Promise<void> {
  const out = await ctx.files.createExclusive(tempPath);
  let closing = false;
  try {
    await writeNewArchive(ctx, kept, added, new Sink(out));
    await out.sync();
    closing = true;
    await out.close();
  } catch (error) {
    if (!closing) {
      await out.close().catch(() => undefined);
    }
    await ctx.files.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/** The bytes a kept record takes in the new file: its entry and its directory record. */
function keptSize(kept: KeptRecord): number {
  return kept.kind === 'verbatim' ? kept.length + kept.central.length : localEntryLength(kept.record) + centralRecordLength(kept.record);
}

/** The bytes a kept record takes in the new directory. */
function keptDirectoryBytes(kept: KeptRecord): number {
  return kept.kind === 'verbatim' ? kept.central.length : centralRecordLength(kept.record);
}

/**
 * Writes the result to tempPathOf(archivePath, token) (createExclusive), fsync, close, rename over archivePath, syncFolder.
 * Records not dropped stay: a usable entry in our layout, a renamed one, and a usable one with a data descriptor or zip64
 * field are written in our layout (encodeLocalHeader and their compressed bytes); every other record is copied byte for
 * byte, local header, data, data descriptor and central record, with only its offset changed. A record whose bytes can't be
 * pinned, or whose local header is missing or disagrees, throws 'broken' before anything is written. `add` is appended.
 * The temp file is deleted when anything fails before the rename. Throws full when the result would pass the capacity,
 * nameTaken when a rename or add hits an existing name. The caller reopens the archive afterwards.
 */
export async function rewriteArchive(ctx: WriteContext, archive: ParsedArchive, plan: RewritePlan): Promise<void> {
  checkRewritePlan(ctx, archive, plan);
  const kept = await planKeptRecords(ctx.handle, archive, new Set(plan.drop ?? []), plan.rename);
  // Encoded at offset 0: where an entry sits is in its record only, and the record gets its place when it is written.
  const added = encodeFrom(plan.add ?? [], 0);
  const size =
    kept.reduce((sum, k) => sum + keptSize(k), 0) + added.reduce((sum, e) => sum + e.bytes.length + centralRecordLength(e.record), 0) + END_LENGTH;
  if (kept.length + added.length > ctx.tunables.maxEntries || size > ctx.tunables.maxBytes) {
    throw refusal(ctx, 'full', `The rewritten archive would pass ${ctx.tunables.maxEntries} entries or ${ctx.tunables.maxBytes} bytes`);
  }
  requireDirectoryRoom(ctx, kept.reduce((sum, k) => sum + keptDirectoryBytes(k), 0) + added.reduce((sum, e) => sum + centralRecordLength(e.record), 0));
  const tempPath = tempPathOf(ctx.archivePath, ctx.token());
  await buildTempFile(ctx, tempPath, kept, added);
  try {
    await guardWrite(ctx, archive);
    await ctx.files.rename(tempPath, ctx.archivePath);
  } catch (error) {
    await ctx.files.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await ctx.files.syncFolder(splitPath(ctx.archivePath).folder);
}

/**
 * Whether dead bytes pass both their share of the file and their minimum size, so a rewrite pays off. Defaults to the
 * default tunables, which is what a store without overrides uses.
 */
export function needsCompaction(archive: ParsedArchive, tunables: ArchiveTunables = ARCHIVE_TUNABLES): boolean {
  return archive.deadBytes > tunables.compactDeadBytes && archive.deadBytes > tunables.compactDeadRatio * archive.fileSize;
}
