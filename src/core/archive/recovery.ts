// Crash recovery: rebuilds the directory of a torn archive from its local headers. A copy of the torn bytes is kept first.
import { crc32 } from './crc32';
import { FLAG_DESCRIPTOR, FLAG_ENCRYPTED, FLAG_UTF8, inflateLimited, localSizesOf, scanExtra, viewOf } from './fields';
import { encodeDirectory, encodeEntry, END_LENGTH, fromDosDateTime, LOCAL_HEADER_LENGTH, SIGNATURE, startsEntry } from './format';
import type { CentralRecord } from './format';
import { checkEntryName, damagedPathOf, escapeName, splitPath } from './names';
import { ArchiveError } from './ports';
import type { ArchiveHandle } from './ports';
import { readArchive } from './reader';
import type { ParsedArchive } from './reader';
import { COPY_CHUNK, guardWrite, readCapsOf, requireDirectoryRoom } from './writeSupport';
import type { WriteContext } from './writeSupport';

/** What a recovery found. */
export interface RecoveryReport {
  readonly archivePath: string;
  readonly damagedCopy: string;
  /** Records in the rebuilt directory. */
  readonly kept: number;
  /** Entries lost: a failed CRC, or a last entry cut off after its name. Names escaped for logs. */
  readonly dropped: readonly string[];
}

/** The version and attributes our encoder gives every record, so recovered records match the ones it writes. */
const OUR_RECORD = encodeEntry({ name: 'x', data: new Uint8Array(0), mtimeMs: 0 }, 0).record;

/** A local header whose entry lies whole in the file. */
interface WholeEntry {
  readonly kind: 'whole';
  readonly dead: boolean;
  readonly rawName: Uint8Array;
  readonly flags: number;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dataOffset: number;
}

/**
 * What the scan found at an offset: a whole entry, the cut end of the file (with the name, once it is complete), garbage,
 * or a local header with a data descriptor.
 */
type Found =
  | WholeEntry
  | { readonly kind: 'cut'; readonly rawName: Uint8Array | undefined }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'descriptor' };

/** The local entry at `at`, as far as the file holds it. */
async function findEntry(handle: ArchiveHandle, at: number, fileSize: number): Promise<Found> {
  const fixed = await handle.read(at, LOCAL_HEADER_LENGTH);
  if (fixed.length < 4) {
    return { kind: 'cut', rawName: undefined };
  }
  const head = viewOf(fixed);
  const signature = head.getUint32(0, true);
  const dead = signature !== SIGNATURE.local;
  if (!startsEntry(fixed)) {
    return { kind: 'unknown' };
  }
  if (fixed.length < LOCAL_HEADER_LENGTH) {
    return { kind: 'cut', rawName: undefined };
  }
  if ((head.getUint16(6, true) & FLAG_DESCRIPTOR) !== 0) {
    // A data descriptor hides the sizes, and nothing we wrote has one: the file is another tool's.
    return { kind: 'descriptor' };
  }
  const nameLength = head.getUint16(26, true);
  const extraLength = head.getUint16(28, true);
  const rest = await handle.read(at + LOCAL_HEADER_LENGTH, nameLength + extraLength);
  const rawName = new Uint8Array(rest.subarray(0, nameLength));
  if (rest.length < nameLength) {
    return { kind: 'cut', rawName: undefined };
  }
  const dataOffset = at + LOCAL_HEADER_LENGTH + nameLength + extraLength;
  const extra = scanExtra(rest.subarray(nameLength));
  const sizes = localSizesOf(head.getUint32(22, true), head.getUint32(18, true), extra.zip64);
  if (rest.length < nameLength + extraLength || dataOffset + sizes.compressedSize > fileSize) {
    return { kind: 'cut', rawName: dead ? undefined : rawName };
  }
  return {
    kind: 'whole',
    dead,
    rawName,
    flags: head.getUint16(6, true),
    method: head.getUint16(8, true),
    crc32: head.getUint32(14, true),
    compressedSize: sizes.compressedSize,
    size: sizes.size,
    mtimeMs: extra.seconds === undefined ? fromDosDateTime(head.getUint16(12, true), head.getUint16(10, true)) : extra.seconds * 1000,
    dataOffset,
  };
}

/**
 * Whether an entry's bytes match its CRC. Entries we can't check (another method, encrypted, past the read cap) count as
 * good: the reader skips them anyway, and a rewrite keeps them raw.
 */
async function passesCrc(ctx: WriteContext, entry: WholeEntry): Promise<boolean> {
  const checkable = (entry.method === 0 || entry.method === 8) && (entry.flags & FLAG_ENCRYPTED) === 0;
  if (!checkable || entry.size > ctx.tunables.readMaxEntryBytes || entry.compressedSize > ctx.tunables.readMaxEntryBytes) {
    return true;
  }
  const stored = await ctx.handle.read(entry.dataOffset, entry.compressedSize);
  try {
    const data = entry.method === 0 ? stored : await inflateLimited(stored, entry.size);
    return data.length === entry.size && crc32(data) === entry.crc32;
  } catch {
    return false;
  }
}

function recordOf(entry: WholeEntry, offset: number): CentralRecord {
  const checked = checkEntryName(entry.rawName, (entry.flags & FLAG_UTF8) !== 0);
  return {
    ...OUR_RECORD,
    rawName: entry.rawName,
    name: checked.ok ? checked.name : undefined,
    flags: entry.flags,
    method: entry.method,
    crc32: entry.crc32,
    compressedSize: entry.compressedSize,
    size: entry.size,
    offset,
    mtimeMs: entry.mtimeMs,
  };
}

interface Scanned {
  readonly records: readonly CentralRecord[];
  readonly dropped: readonly string[];
  /** Where the rebuilt directory goes: after the last entry the scan got through. */
  readonly end: number;
}

/**
 * Walks the local headers from offset 0. Dead entries are skipped by their sizes and entries failing their CRC are
 * dropped, the scan going on after both. The first cut or unknown header ends it; a header with a data descriptor throws
 * 'broken', as its entry's end can't be found. A name that repeats keeps every record,
 * as a reader takes the last, so a later drop of the name reaches them all.
 */
async function scanEntries(ctx: WriteContext, fileSize: number): Promise<Scanned> {
  const records: CentralRecord[] = [];
  const dropped: string[] = [];
  let at = 0;
  for (;;) {
    const found = await findEntry(ctx.handle, at, fileSize);
    if (found.kind === 'descriptor') {
      throw new ArchiveError('broken', ctx.archivePath, `The entry at ${at} has a data descriptor, so its size is unknown and the archive is not rebuilt`);
    }
    if (found.kind === 'unknown') {
      break;
    }
    if (found.kind === 'cut') {
      if (found.rawName !== undefined) {
        dropped.push(escapeName(found.rawName));
      }
      break;
    }
    if (!found.dead) {
      if (await passesCrc(ctx, found)) {
        records.push(recordOf(found, at));
      } else {
        dropped.push(escapeName(found.rawName));
      }
    }
    at = found.dataOffset + found.compressedSize;
  }
  return { records, dropped, end: at };
}

/** Throws 'broken' unless the file is empty or starts like an entry of ours, a first append cut short included. */
async function requireOurStart(ctx: WriteContext, fileSize: number): Promise<void> {
  if (fileSize === 0) {
    return;
  }
  const head = await ctx.handle.read(0, 4);
  const localStart = new Uint8Array(4);
  viewOf(localStart).setUint32(0, SIGNATURE.local, true);
  const cutSignature = head.length < 4 && head.every((byte, i) => byte === localStart[i]);
  if (!startsEntry(head) && !cutSignature) {
    throw new ArchiveError('broken', ctx.archivePath, 'The file does not start with an entry of ours, so it is not rebuilt');
  }
}

/** Copies the archive's bytes to a new file at a damaged path, and returns that path. */
async function keepDamagedCopy(ctx: WriteContext, fileSize: number): Promise<string> {
  const path = damagedPathOf(ctx.archivePath, ctx.token());
  const copy = await ctx.files.createExclusive(path);
  try {
    for (let at = 0; at < fileSize; at += COPY_CHUNK) {
      await copy.write(at, await ctx.handle.read(at, Math.min(COPY_CHUNK, fileSize - at)));
    }
    await copy.sync();
  } finally {
    await copy.close();
  }
  return path;
}

/** The directory and end record for the kept records. Throws 'broken' when our records can't hold them (too many, or a size or offset past 32 bits). */
function encodeRebuiltDirectory(ctx: WriteContext, records: readonly CentralRecord[], end: number): Uint8Array {
  try {
    const directory = encodeDirectory(records, end);
    // A directory the reader would reject is not written: the torn file stays as it is, and a save goes on in the next part.
    requireDirectoryRoom(ctx, directory.length - END_LENGTH);
    return directory;
  } catch (error) {
    if (error instanceof RangeError) {
      throw new ArchiveError('broken', ctx.archivePath, `The entries found can't be listed in a directory of ours: ${error.message}`, error);
    }
    throw error;
  }
}

/**
 * Scans local headers from 0 (see scanEntries) and encodes the directory after the last entry the scan got through, all
 * before anything is written. Then copies the archive to damagedPathOf, truncates, writes the directory and fsyncs. Throws
 * 'broken', with nothing written, when offset 0 holds neither a local header nor a dead marker (and the file isn't empty),
 * when the scan stops at a local header with a data descriptor, or when the directory can't be encoded; 'full', with nothing
 * written, when the directory would be more than a reader accepts.
 */
export async function recoverArchive(ctx: WriteContext): Promise<{ readonly archive: ParsedArchive; readonly report: RecoveryReport }> {
  const { size: fileSize } = await ctx.handle.stamp();
  await requireOurStart(ctx, fileSize);
  await ctx.beforeWrite();
  const { records, dropped, end } = await scanEntries(ctx, fileSize);
  const directory = records.length > 0 || end > 0 ? encodeRebuiltDirectory(ctx, records, end) : undefined;
  const damagedCopy = await keepDamagedCopy(ctx, fileSize);
  // The copy must be on disk before the archive loses a byte, and the lock and the file are checked once more: the scan and
  // the copy took time, and a size other than the scanned one means another writer got in.
  await ctx.files.syncFolder(splitPath(ctx.archivePath).folder);
  await guardWrite(ctx, { fileSize, directoryOffset: 0, appendable: false });
  // Truncating first: a crash in here leaves entries without a directory, which a new recovery rebuilds the same way.
  await ctx.handle.truncate(end);
  if (directory !== undefined) {
    await ctx.handle.write(end, directory);
  }
  await ctx.handle.sync();
  const archive = await readArchive(ctx.handle, readCapsOf(ctx.tunables));
  return { archive, report: { archivePath: ctx.archivePath, damagedCopy, kept: records.length, dropped } };
}
