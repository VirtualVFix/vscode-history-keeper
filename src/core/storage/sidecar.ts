// Version sidecars: `<version file>.meta.json` with the kind, a note and the source of a version.
import { createHash } from 'node:crypto';
import { VERSION_KINDS, type VersionKind, type VersionMeta, type VersionSource } from '../../model';

/** What reading a sidecar gives: the meta, or why it was ignored. */
export type SidecarResult = { readonly ok: true; readonly meta: VersionMeta } | { readonly ok: false; readonly error: string };

/**
 * The most bytes of a sidecar that are read, inclusive. A project can bring its own sidecars (a cloned `.history`), and
 * listing reads every one of them, so a larger one is not read at all: its version gets the default label.
 */
export const MAX_SIDECAR_BYTES = 64 * 1024;

/**
 * The most bytes an archived sidecar entry may store, whatever size its record claims. The reader takes `compressedSize`
 * bytes into memory before it inflates, and a record can claim a small `size` with a huge `compressedSize`. Deflate's
 * worst case grows data by far less than 2x (stored blocks add about 5 bytes per 64 KiB), so a real sidecar of at most
 * `MAX_SIDECAR_BYTES` never stores more than this.
 */
export const MAX_SIDECAR_STORED_BYTES = 2 * MAX_SIDECAR_BYTES;

/** Whether an archived sidecar entry is too large to read: it records more than `MAX_SIDECAR_BYTES`, or stores more than `MAX_SIDECAR_STORED_BYTES`. */
export function sidecarEntryTooLarge(entry: { readonly size: number; readonly compressedSize: number }): boolean {
  return entry.size > MAX_SIDECAR_BYTES || entry.compressedSize > MAX_SIDECAR_STORED_BYTES;
}

/**
 * The most code points of a note that are kept in memory and shown. The sidecar on disk is never cut, and a cut note
 * keeps a digest of the whole one, so two notes that differ only after this point stay two labels.
 */
export const MAX_NOTE_CODE_POINTS = 1000;

/** `note` cut to `MAX_NOTE_CODE_POINTS` code points, never between the two halves of a surrogate pair. */
export function capNote(note: string): string {
  // A string of at most that many UTF-16 units has at most that many code points: the common case copies nothing.
  if (note.length <= MAX_NOTE_CODE_POINTS) {
    return note;
  }
  const points = Array.from(note);
  return points.length <= MAX_NOTE_CODE_POINTS ? note : points.slice(0, MAX_NOTE_CODE_POINTS).join('');
}

/** The note fields of a meta for the trimmed `note`: the shown part, and the digest of the whole note when that part is cut. */
function noteFields(note: string): Pick<VersionMeta, 'note' | 'noteDigest'> {
  if (note === '') {
    return {};
  }
  const shown = capNote(note);
  return shown === note ? { note } : { note: shown, noteDigest: digestOf(note) };
}

/**
 * The SHA-256 (hex) of `note`'s UTF-16 code units. JSON can give a string a lone surrogate (`"\ud800"`), which UTF-8 would
 * write as U+FFFD: the code units keep two such notes apart.
 */
function digestOf(note: string): string {
  return createHash('sha256').update(Buffer.from(note, 'utf16le')).digest('hex');
}

/**
 * Reads a sidecar's text. Not JSON, not an object, or a `kind` that isn't a `VersionKind` is an error. A missing `kind`
 * reads as `save`. A `note` that isn't a string, or is blank, is dropped, a note is trimmed, and a long one is cut to
 * `MAX_NOTE_CODE_POINTS` with `noteDigest` set. A `source` other than `agent` is dropped. Other fields are ignored.
 */
export function parseSidecar(text: string): SidecarResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: 'not a JSON object' };
  }
  const record = data as Record<string, unknown>;
  const rawKind = record['kind'];
  const kind = rawKind === undefined ? 'save' : VERSION_KINDS.find((candidate) => candidate === rawKind);
  if (kind === undefined) {
    return { ok: false, error: `unknown kind: ${JSON.stringify(rawKind)}` };
  }
  const rawNote = record['note'];
  const note = typeof rawNote === 'string' ? rawNote.trim() : '';
  return {
    ok: true,
    meta: { kind, ...noteFields(note), ...(record['source'] === 'agent' ? { source: 'agent' as const } : {}) },
  };
}

/** The sidecar text for `meta`: pretty JSON with two spaces and a final newline, without empty fields. */
export function serializeSidecar(meta: VersionMeta): string {
  const fields = {
    kind: meta.kind,
    ...(isBlank(meta.note) ? {} : { note: meta.note }),
    ...(meta.source === undefined ? {} : { source: meta.source }),
  };
  return JSON.stringify(fields, null, 2) + '\n';
}

/**
 * Whether two labels say the same: the same kind, whole note and source. A missing sidecar says `save` with nothing else.
 * A cut note and an uncut one are never the same, even when the uncut one is the cut one's shown part.
 */
export function sameMeta(a: VersionMeta, b: VersionMeta): boolean {
  return a.kind === b.kind && (a.note ?? '') === (b.note ?? '') && a.noteDigest === b.noteDigest && a.source === b.source;
}

/** Whether a version needs a sidecar: a kind other than `save`, a non-blank note, or a source. */
export function needsSidecar(kind: VersionKind, note?: string, source?: VersionSource): boolean {
  return kind !== 'save' || !isBlank(note) || source !== undefined;
}

function isBlank(note: string | undefined): boolean {
  return note === undefined || note.trim() === '';
}
