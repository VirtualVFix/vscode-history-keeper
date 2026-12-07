// Helpers for the writer tests (append, drop, rewrite, recovery, crash): a WriteContext on MemoryArchiveFiles, archives
// built with the format module alone, readers that give names and bytes back, and journal filters. Not a test file.
import * as assert from 'node:assert/strict';
import {
  LOCAL_EXTRA_LENGTH,
  LOCAL_HEADER_LENGTH,
  encodeDirectory,
  encodeEntry,
  type CentralRecord,
  type NewEntry,
} from '../../../src/core/archive/format';
import { ARCHIVE_TUNABLES, ArchiveError, type ArchiveErrorKind, type ArchiveHandle, type ArchiveTunables } from '../../../src/core/archive/ports';
import { readArchive, readEntryData, type ParsedArchive, type ReadCaps } from '../../../src/core/archive/reader';
import type { WriteContext } from '../../../src/core/archive/writer';
import { MemoryArchiveFiles, type JournalEntry } from './memoryFiles';

/** The folder the test archives live in. */
export const FOLDER = '/hk';
/** The archive every writer test works on. */
export const ARCHIVE = `${FOLDER}/history-2026-12.zip`;
/** A whole-second modification time, so the extended timestamp keeps it exactly. */
export const MTIME = Date.UTC(2026, 11, 7, 10, 30, 0);
/** The dead marker as it sits in the file: `50 4B DE AD`. */
export const DEAD_BYTES = Uint8Array.of(0x50, 0x4b, 0xde, 0xad);
/** A local header signature as it sits in the file: `50 4B 03 04`. */
export const LOCAL_BYTES = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);

/** The default tunables with a test's overrides. */
export function tunablesWith(overrides: Partial<ArchiveTunables> = {}): ArchiveTunables {
  return { ...ARCHIVE_TUNABLES, ...overrides };
}

/** The reader caps that go with a set of tunables. */
export function capsOf(tunables: ArchiveTunables): ReadCaps {
  return {
    maxDirectoryBytes: tunables.readMaxDirectoryBytes,
    maxEntries: tunables.readMaxEntries,
    maxEntryBytes: tunables.readMaxEntryBytes,
  };
}

/** The reader caps of the default tunables. */
export const CAPS: ReadCaps = capsOf(ARCHIVE_TUNABLES);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** UTF-8 bytes of a string. */
export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** A string from UTF-8 bytes. */
export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** Bytes deflate can't shrink: a fixed pseudo-random sequence (xorshift32) for a seed. */
export function noise(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = (Math.imul(seed, 2654435761) >>> 0) || 1;
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** Text deflate shrinks well: `line` repeated `times` times. */
export function repeated(line: string, times: number): Uint8Array {
  return utf8(line.repeat(times));
}

/** A new entry with text or bytes. */
export function entry(name: string, data: string | Uint8Array, mtimeMs = MTIME): NewEntry {
  return { name, data: typeof data === 'string' ? utf8(data) : Uint8Array.from(data), mtimeMs };
}

/** Joins byte arrays. */
export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Whether two byte arrays hold the same bytes. */
export function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;
}

/** Asserts two byte arrays hold the same bytes, with a hex diff on failure. */
export function assertBytes(actual: Uint8Array | undefined, expected: Uint8Array, message?: string): void {
  assert.ok(actual !== undefined, message ?? 'expected bytes, got undefined');
  assert.equal(Buffer.from(actual).toString('hex'), Buffer.from(expected).toString('hex'), message);
}

/** Where `needle` first occurs in `haystack`, or -1. */
export function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(Buffer.from(needle));
}

/** Reads a little-endian uint16. */
export function u16At(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(at, true);
}

/** Reads a little-endian uint32. */
export function u32At(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);
}

/** Writes a little-endian uint16 in place. */
export function setU16(bytes: Uint8Array, at: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(at, value, true);
}

/** Writes a little-endian uint32 in place. */
export function setU32(bytes: Uint8Array, at: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(at, value >>> 0, true);
}

/** A little-endian uint32 as 4 bytes. */
export function u32Bytes(value: number): Uint8Array {
  const out = new Uint8Array(4);
  setU32(out, 0, value);
  return out;
}

/** Whether the 4 bytes at `offset` are the dead marker. */
export function isDeadAt(bytes: Uint8Array, offset: number): boolean {
  return sameBytes(bytes.subarray(offset, offset + 4), DEAD_BYTES);
}

/** Changes to one record of a hand-built archive. Local header and directory record get the same values. */
export interface RecordPatch {
  readonly flags?: number;
  readonly method?: number;
  readonly externalAttributes?: number;
  /** A new raw name of the same byte length as the entry's own. The record's `name` becomes undefined. */
  readonly rawName?: string;
}

/** Options of `buildArchive`. */
export interface BuildOptions {
  /** Record changes by entry name, for records our reader skips. */
  readonly patches?: ReadonlyMap<string, RecordPatch>;
  /** Entries whose local header carries the dead marker and whose record is left out of the directory. */
  readonly dead?: ReadonlySet<string>;
  /** Leave out the directory and end record: local entries only. */
  readonly noDirectory?: boolean;
}

/** An archive built with `encodeEntry` and `encodeDirectory`, independent of the writer. */
export interface BuiltArchive {
  readonly bytes: Uint8Array;
  /** Every entry's record, dead ones too, in file order. */
  readonly records: readonly CentralRecord[];
  readonly directoryOffset: number;
}

/** Builds an archive in our write subset from entries, in order from offset 0. */
export function buildArchive(entries: readonly NewEntry[], options: BuildOptions = {}): BuiltArchive {
  const parts: Uint8Array[] = [];
  const records: CentralRecord[] = [];
  const live: CentralRecord[] = [];
  let offset = 0;
  for (const item of entries) {
    const encoded = encodeEntry(item, offset);
    const bytes = Uint8Array.from(encoded.bytes);
    let record = encoded.record;
    const patch = options.patches?.get(item.name);
    if (patch !== undefined) {
      if (patch.flags !== undefined) {
        setU16(bytes, 6, patch.flags);
        record = { ...record, flags: patch.flags };
      }
      if (patch.method !== undefined) {
        setU16(bytes, 8, patch.method);
        record = { ...record, method: patch.method };
      }
      if (patch.externalAttributes !== undefined) {
        record = { ...record, externalAttributes: patch.externalAttributes };
      }
      if (patch.rawName !== undefined) {
        const raw = utf8(patch.rawName);
        assert.equal(raw.length, record.rawName.length, 'a patched name keeps the byte length');
        bytes.set(raw, 30);
        record = { ...record, rawName: raw, name: undefined };
      }
    }
    if (options.dead?.has(item.name) === true) {
      bytes.set(DEAD_BYTES, 0);
    } else {
      live.push(record);
    }
    records.push(record);
    parts.push(bytes);
    offset += bytes.length;
  }
  if (options.noDirectory !== true) {
    parts.push(encodeDirectory(live, offset));
  }
  return { bytes: concat(parts), records, directoryOffset: offset };
}

/** The record of `name` in a built archive. */
export function builtRecord(built: BuiltArchive, name: string): CentralRecord {
  const record = built.records.find((r) => r.name === name || fromUtf8(r.rawName) === name);
  assert.ok(record !== undefined, `no record ${name}`);
  return record;
}

/** Options of a test harness. */
export interface HarnessOptions {
  readonly tunables?: Partial<ArchiveTunables>;
  /** Runs inside the context's `beforeWrite`, after the call is recorded. */
  readonly beforeWrite?: () => Promise<void>;
  readonly path?: string;
}

/** A write handle on an archive with its WriteContext. */
export interface WriteHarness {
  readonly files: MemoryArchiveFiles;
  readonly handle: ArchiveHandle;
  readonly ctx: WriteContext;
  readonly caps: ReadCaps;
  /** Tokens the context handed out, in order. */
  readonly tokens: string[];
  /** The journal's length at each `beforeWrite` call. */
  readonly beforeWrites: number[];
}

/** A write harness with the archive as read through its handle. */
export interface OpenHarness extends WriteHarness {
  readonly archive: ParsedArchive;
}

/** Opens `path` for writing and builds a context: no-op `beforeWrite`, a fixed token sequence, default tunables. */
export async function writeHarness(files: MemoryArchiveFiles, options: HarnessOptions = {}): Promise<WriteHarness> {
  const archivePath = options.path ?? ARCHIVE;
  const handle = await files.openWrite(archivePath);
  const tunables = tunablesWith(options.tunables);
  const tokens: string[] = [];
  const beforeWrites: number[] = [];
  const ctx: WriteContext = {
    handle,
    files,
    archivePath,
    tunables,
    token: () => {
      const token = `7e57${(tokens.length + 1).toString(16).padStart(12, '0')}`;
      tokens.push(token);
      return token;
    },
    beforeWrite: async () => {
      beforeWrites.push(files.journal.length);
      if (options.beforeWrite !== undefined) {
        await options.beforeWrite();
      }
    },
  };
  return { files, handle, ctx, caps: capsOf(tunables), tokens, beforeWrites };
}

/** Puts `bytes` at the archive path of a fresh MemoryArchiveFiles, opens it and reads its directory. */
export async function openBytes(bytes: Uint8Array, options: HarnessOptions = {}): Promise<OpenHarness> {
  const files = new MemoryArchiveFiles();
  files.put(options.path ?? ARCHIVE, bytes);
  return openOn(files, options);
}

/** Builds an archive from entries, then opens it as `openBytes` does. */
export async function openEntries(entries: readonly NewEntry[], options: HarnessOptions & BuildOptions = {}): Promise<OpenHarness> {
  return openBytes(buildArchive(entries, options).bytes, options);
}

/** A second write harness on files that already hold the archive, with its directory read through the new handle. */
export async function openOn(files: MemoryArchiveFiles, options: HarnessOptions = {}): Promise<OpenHarness> {
  const harness = await writeHarness(files, options);
  const archive = await readArchive(harness.handle, harness.caps);
  return { ...harness, archive };
}

/** Reads the archive at `path` through a fresh read handle. */
export async function reread(files: MemoryArchiveFiles, path = ARCHIVE, caps = CAPS): Promise<ParsedArchive> {
  const handle = await files.openRead(path);
  assert.ok(handle !== undefined, `${path} is missing`);
  try {
    return await readArchive(handle, caps);
  } finally {
    await handle.close();
  }
}

/** Name to bytes for every usable entry, in directory order; undefined for an entry `readEntryData` refuses. */
export async function entryBytes(handle: ArchiveHandle, archive: ParsedArchive, caps = CAPS): Promise<Map<string, Uint8Array | undefined>> {
  const out = new Map<string, Uint8Array | undefined>();
  for (const item of archive.entries) {
    try {
      out.set(item.name, await readEntryData(handle, archive, item, caps));
    } catch (error) {
      if (!(error instanceof ArchiveError) || error.kind !== 'unreadable') {
        throw error;
      }
      out.set(item.name, undefined);
    }
  }
  return out;
}

/** Name to hex bytes of every entry of the archive at `path`, read fresh. Every entry must be readable. */
export async function contents(files: MemoryArchiveFiles, path = ARCHIVE): Promise<Record<string, string>> {
  const handle = await files.openRead(path);
  assert.ok(handle !== undefined, `${path} is missing`);
  try {
    const archive = await readArchive(handle, CAPS);
    const out: Record<string, string> = {};
    for (const [name, bytes] of await entryBytes(handle, archive)) {
      assert.ok(bytes !== undefined, `entry ${name} is unreadable`);
      out[name] = Buffer.from(bytes).toString('hex');
    }
    return out;
  } finally {
    await handle.close();
  }
}

/** Name to hex bytes of entries, the form `contents` gives. */
export function expected(entries: readonly NewEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of entries) {
    out[item.name] = Buffer.from(item.data).toString('hex');
  }
  return out;
}

/** Entry names of an archive, in directory order. */
export function namesOf(archive: ParsedArchive): string[] {
  return archive.entries.map((e) => e.name);
}

/** The entry `name` of a parsed archive. */
export function entryOf(archive: ParsedArchive, name: string): ParsedArchive['entries'][number] {
  const found = archive.entries.find((e) => e.name === name);
  assert.ok(found !== undefined, `no entry ${name}`);
  return found;
}

/** The fields of a parsed archive the writer computes, as plain data. */
export function summary(archive: ParsedArchive): Record<string, unknown> {
  return {
    entries: archive.entries.map((e) => ({ ...e })),
    fileSize: archive.fileSize,
    dataStart: archive.dataStart,
    directoryOffset: archive.directoryOffset,
    directorySize: archive.directorySize,
    appendable: archive.appendable,
    liveBytes: archive.liveBytes,
    deadBytes: archive.deadBytes,
  };
}

/** Asserts that an archive the writer returned matches the file: its size and a fresh read. */
export async function assertMatchesDisk(files: MemoryArchiveFiles, archive: ParsedArchive, path = ARCHIVE): Promise<void> {
  assert.equal(archive.fileSize, files.get(path)?.length, 'fileSize is the file length');
  assert.deepEqual(summary(archive), summary(await reread(files, path)));
}

/** Rejects unless the promise fails with an ArchiveError of this kind. */
export async function rejectsWith(promise: Promise<unknown>, kind: ArchiveErrorKind): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ArchiveError, `expected an ArchiveError, got ${String(error)}`);
    assert.equal(error.kind, kind, error.message);
    return true;
  });
}

/** Journal entries on one path from index `from` on. */
export function journalOf(files: MemoryArchiveFiles, from = 0, path = ARCHIVE): JournalEntry[] {
  return files.journal.slice(from).filter((e) => e.path === path);
}

/** Writes and truncates on any file from index `from` on: what an operation changed. */
export function changes(files: MemoryArchiveFiles, from = 0): JournalEntry[] {
  return files.journal.slice(from).filter((e) => e.kind !== 'sync');
}

/** The kinds of journal entries, in order. */
export function kinds(journal: readonly JournalEntry[]): string[] {
  return journal.map((e) => e.kind);
}

/** The write entries of a journal. */
export function writesOf(journal: readonly JournalEntry[]): Extract<JournalEntry, { kind: 'write' }>[] {
  return journal.filter((e): e is Extract<JournalEntry, { kind: 'write' }> => e.kind === 'write');
}

/**
 * Asserts that every write and truncate on `path` comes after a `beforeWrite` call with no sync of `path` in between:
 * each step of an operation (a truncate and its write, then a marker write after a sync) is checked by the caller first.
 * Returns how many changes it checked.
 */
export function assertGuardedChanges(files: MemoryArchiveFiles, beforeWrites: readonly number[], path = ARCHIVE): number {
  let checked = 0;
  files.journal.forEach((e, index) => {
    if (e.path !== path || e.kind === 'sync') {
      return;
    }
    checked += 1;
    const guarded = beforeWrites.some(
      (at) => at <= index && files.journal.slice(at, index).every((between) => between.path !== path || between.kind !== 'sync'),
    );
    assert.ok(guarded, `beforeWrite ran before the ${e.kind} at journal entry ${index}, with no sync in between`);
  });
  return checked;
}

/** The bytes a local entry of ours takes in the file: header, name, our extra and the compressed data. */
export function spanOf(nameBytes: number, compressedSize: number): number {
  return LOCAL_HEADER_LENGTH + nameBytes + LOCAL_EXTRA_LENGTH + compressedSize;
}
