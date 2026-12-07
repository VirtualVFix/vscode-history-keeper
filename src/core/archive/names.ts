// Names of entries (checked on read and on write) and of the files around an archive. Pure string and byte work.

/** The most folder levels an entry name may have (segments minus one). */
export const MAX_ENTRY_DEPTH = 64;
/** The most bytes a name may have: the zip name length field is 16 bits. */
export const MAX_NAME_BYTES = 0xffff;

/** Why a name was refused. */
export type NameProblem =
  | 'empty'
  | 'absolute'
  | 'backslash'
  | 'drive'
  | 'dotSegment'
  | 'emptySegment'
  | 'control'
  | 'tooDeep'
  | 'invalidUtf8'
  | 'tooLong';

/** The result of a name check: the decoded name, or the first problem found. */
export type NameCheck = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly problem: NameProblem };

function refused(problem: NameProblem): NameCheck {
  return { ok: false, problem };
}

// Strict UTF-8, done by hand so it doesn't depend on the ICU build of the host.

/** The length of the sequence a lead byte starts, or 0 when it can't lead one (continuation, overlong C0 and C1, F5 and up). */
function sequenceLength(lead: number): number {
  if (lead < 0x80) {
    return 1;
  }
  if (lead >= 0xc2 && lead <= 0xdf) {
    return 2;
  }
  if (lead >= 0xe0 && lead <= 0xef) {
    return 3;
  }
  return lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
}

/** The code point of the `length`-byte sequence at `at`, or -1 for a truncated, overlong, surrogate or too large one. */
function codePointAt(raw: Uint8Array, at: number, length: number): number {
  if (length === 0 || at + length > raw.length) {
    return -1;
  }
  const lead = raw[at] ?? 0;
  if (length === 1) {
    return lead;
  }
  let codePoint = lead & (0xff >> (length + 1));
  for (let i = 1; i < length; i += 1) {
    const next = raw[at + i] ?? 0;
    if ((next & 0xc0) !== 0x80) {
      return -1;
    }
    codePoint = (codePoint << 6) | (next & 0x3f);
  }
  const smallest = length === 2 ? 0x80 : length === 3 ? 0x800 : 0x10000;
  const surrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
  return codePoint < smallest || codePoint > 0x10ffff || surrogate ? -1 : codePoint;
}

/** The text of valid UTF-8 bytes, or undefined when they aren't valid. A byte order mark stays in the text. */
function decodeUtf8(raw: Uint8Array): string | undefined {
  let text = '';
  for (let at = 0; at < raw.length; ) {
    const length = sequenceLength(raw[at] ?? 0);
    const codePoint = codePointAt(raw, at, length);
    if (codePoint < 0) {
      return undefined;
    }
    text += String.fromCodePoint(codePoint);
    at += length;
  }
  return text;
}

/** Whether the text has a surrogate without its partner, which UTF-8 can't carry. */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Whether a character code is a C0 control or DEL. */
function isControl(code: number): boolean {
  return code < 0x20 || code === 0x7f;
}

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (isControl(text.charCodeAt(i))) {
      return true;
    }
  }
  return false;
}

/** The rules both checks share, on the decoded name and its length in bytes. */
function checkName(name: string, byteLength: number): NameCheck {
  if (byteLength === 0) {
    return refused('empty');
  }
  if (byteLength > MAX_NAME_BYTES) {
    return refused('tooLong');
  }
  if (name.startsWith('/')) {
    return refused('absolute');
  }
  if (hasControl(name)) {
    return refused('control');
  }
  if (name.includes('\\')) {
    return refused('backslash');
  }
  // A colon covers drive letters and alternate data streams.
  if (name.includes(':')) {
    return refused('drive');
  }
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '') {
      return refused('emptySegment');
    }
    if (segment === '.' || segment === '..') {
      return refused('dotSegment');
    }
  }
  if (segments.length - 1 > MAX_ENTRY_DEPTH) {
    return refused('tooDeep');
  }
  return { ok: true, name };
}

/** The slash, dot and colon bytes, and the backslash, that `checkName` looks for. */
const SLASH = 0x2f;
const DOT = 0x2e;
const COLON = 0x3a;
const BACKSLASH = 0x5c;

/**
 * `checkName`'s verdict for bytes that are all ASCII, in one pass over the bytes without building a string: the same
 * problems in the same order. 'nonAscii' when a byte is 0x80 or more, which the caller decodes and checks the long way.
 * A reader runs this once per record, so a directory of 30,000 names stays quick.
 */
function asciiNameProblem(bytes: Uint8Array, start: number, end: number): NameProblem | 'nonAscii' | undefined {
  if (end === start) {
    return 'empty';
  }
  let control = false;
  let backslash = false;
  let colon = false;
  let segmentProblem: NameProblem | undefined;
  let slashes = 0;
  let segmentStart = start;
  for (let at = start; at <= end; at += 1) {
    // One step past the end closes the last segment.
    const byte = at === end ? SLASH : (bytes[at] ?? 0);
    if (byte >= 0x80) {
      return 'nonAscii';
    }
    if (byte === SLASH) {
      const length = at - segmentStart;
      if (segmentProblem === undefined && (length === 0 || (bytes[segmentStart] === DOT && (length === 1 || (length === 2 && bytes[segmentStart + 1] === DOT))))) {
        segmentProblem = length === 0 ? 'emptySegment' : 'dotSegment';
      }
      segmentStart = at + 1;
      slashes += 1;
    } else if (isControl(byte)) {
      control = true;
    } else if (byte === BACKSLASH) {
      backslash = true;
    } else if (byte === COLON) {
      colon = true;
    }
  }
  if (bytes[start] === SLASH) {
    return 'absolute';
  }
  if (control) {
    return 'control';
  }
  if (backslash) {
    return 'backslash';
  }
  if (colon) {
    return 'drive';
  }
  // The closing step counted one slash too many: a name with S segments has S - 1 slashes.
  return segmentProblem ?? (slashes - 1 > MAX_ENTRY_DEPTH ? 'tooDeep' : undefined);
}

/**
 * Checks raw name bytes from an archive. A name must be valid UTF-8 whether or not the entry says so: ASCII is valid
 * UTF-8, and a code page name that isn't would be read differently by every tool.
 */
export function checkEntryName(raw: Uint8Array, _utf8Flag: boolean): NameCheck {
  return checkEntryNameIn(Buffer.from(raw.buffer, raw.byteOffset, raw.length), 0, raw.length);
}

/**
 * `checkEntryName` for the name in `bytes[start, end)`, so a reader can check a name where it sits in the directory it read
 * without copying it first.
 */
export function checkEntryNameIn(bytes: Buffer, start: number, end: number): NameCheck {
  if (end - start > MAX_NAME_BYTES) {
    return refused('tooLong');
  }
  const ascii = asciiNameProblem(bytes, start, end);
  if (ascii === undefined) {
    return { ok: true, name: bytes.toString('latin1', start, end) };
  }
  if (ascii !== 'nonAscii') {
    return refused(ascii);
  }
  const raw = bytes.subarray(start, end);
  const name = decodeUtf8(raw);
  return name === undefined ? refused('invalidUtf8') : checkName(name, raw.length);
}

/** The same rules for a name we are about to write. */
export function checkNewName(name: string): NameCheck {
  if (hasLoneSurrogate(name)) {
    return refused('invalidUtf8');
  }
  return checkName(name, Buffer.byteLength(name, 'utf8'));
}

/** The folders above a name: `a/b/c.ts` gives `a` and `a/b`. */
export function foldersAbove(name: string): string[] {
  const folders: string[] = [];
  for (let at = name.indexOf('/'); at >= 0; at = name.indexOf('/', at + 1)) {
    folders.push(name.slice(0, at));
  }
  return folders;
}

function escapedByte(byte: number): string {
  return `\\x${byte.toString(16).padStart(2, '0')}`;
}

/** A printable form of a raw name for logs: invalid bytes and control characters as \xNN. */
export function escapeName(raw: Uint8Array): string {
  let text = '';
  for (let at = 0; at < raw.length; ) {
    const byte = raw[at] ?? 0;
    const length = sequenceLength(byte);
    const codePoint = codePointAt(raw, at, length);
    if (codePoint < 0) {
      text += escapedByte(byte);
      at += 1;
    } else {
      text += isControl(codePoint) ? escapedByte(codePoint) : String.fromCodePoint(codePoint);
      at += length;
    }
  }
  return text;
}

// Paths and file names next to an archive.

/** The folder and file name of an absolute path, split at its last separator of either kind. */
export function splitPath(path: string): { readonly folder: string; readonly name: string; readonly separator: string } {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const separator = path.charAt(cut) || '/';
  const folder = cut <= 0 ? separator : path.slice(0, cut);
  // `C:` alone means the current folder of a drive, so a drive root keeps its separator.
  return { folder: /^[A-Za-z]:$/.test(folder) ? `${folder}${separator}` : folder, name: path.slice(cut + 1), separator };
}

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const ARCHIVE_NAME = /^history-(\d{4}-(?:0[1-9]|1[0-2]))(?:\.([1-9]\d{0,5}))?\.zip$/;

/** The file name of a month's archive: `history-2026-12.zip`, and part 2 as `history-2026-12.2.zip`. */
export function archiveFileName(month: string, part = 1): string {
  if (!MONTH.test(month)) {
    throw new RangeError(`Not a month (YYYY-MM): ${month}`);
  }
  if (!Number.isInteger(part) || part < 1) {
    throw new RangeError(`Not an archive part: ${part}`);
  }
  return part === 1 ? `history-${month}.zip` : `history-${month}.${part}.zip`;
}

/** The month and part an archive file name stands for, or undefined for any other name. Part 1 has no number in its name. */
export function parseArchiveFileName(name: string): { readonly month: string; readonly part: number } | undefined {
  const match = ARCHIVE_NAME.exec(name);
  const month = match?.[1];
  if (month === undefined) {
    return undefined;
  }
  const partText = match?.[2];
  if (partText === undefined) {
    return { month, part: 1 };
  }
  // Part 1 is the plain name, so `.1.zip` names nothing.
  const part = Number(partText);
  return part >= 2 ? { month, part } : undefined;
}

/** The lock file of an archive. */
export function lockPathOf(archivePath: string): string {
  return `${archivePath}.hk-lock`;
}

/** The name a lock is renamed to while it is judged or broken. */
export function stagedLockPath(archivePath: string, token: string): string {
  return `${archivePath}.hk-lock.${token}.hk-stale`;
}

/** The temp file a rewrite fills before it renames it over the archive. */
export function tempPathOf(archivePath: string, token: string): string {
  return `${archivePath}.${token}.hk-tmp`;
}

/** The copy of a damaged archive a recovery keeps. */
export function damagedPathOf(archivePath: string, token: string): string {
  return `${archivePath}.${token}.hk-damaged`;
}

const SIBLING_SUFFIX = /^\.([0-9a-f]{16})\.hk-(tmp|damaged)$/;
const STALE_SUFFIX = /^\.hk-lock\.([0-9a-f]{16})\.hk-stale$/;

/** What a sibling file is to the archive named `archiveName`: one of its leftovers, or undefined. */
export function leftoverOf(
  archiveName: string,
  siblingName: string,
): { readonly kind: 'tmp' | 'damaged' | 'stale'; readonly token: string } | undefined {
  if (!siblingName.startsWith(archiveName)) {
    return undefined;
  }
  const rest = siblingName.slice(archiveName.length);
  const stale = STALE_SUFFIX.exec(rest)?.[1];
  if (stale !== undefined) {
    return { kind: 'stale', token: stale };
  }
  const sibling = SIBLING_SUFFIX.exec(rest);
  const token = sibling?.[1];
  const kind = sibling?.[2];
  if (token !== undefined && (kind === 'tmp' || kind === 'damaged')) {
    return { kind, token };
  }
  return undefined;
}
