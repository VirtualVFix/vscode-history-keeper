// Version sidecars: `<version file>.meta.json` with the kind, a note and the source of a version.
import { VERSION_KINDS, type VersionKind, type VersionMeta, type VersionSource } from '../../model';

/** What reading a sidecar gives: the meta, or why it was ignored. */
export type SidecarResult = { readonly ok: true; readonly meta: VersionMeta } | { readonly ok: false; readonly error: string };

/**
 * Reads a sidecar's text. Not JSON, not an object, or a `kind` that isn't a `VersionKind` is an error. A missing `kind`
 * reads as `save`. A `note` that isn't a string, or is blank, is dropped, and a note is trimmed. A `source` other than
 * `agent` is dropped. Other fields are ignored.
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
    meta: { kind, ...(note === '' ? {} : { note }), ...(record['source'] === 'agent' ? { source: 'agent' as const } : {}) },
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

/** Whether a version needs a sidecar: a kind other than `save`, a non-blank note, or a source. */
export function needsSidecar(kind: VersionKind, note?: string, source?: VersionSource): boolean {
  return kind !== 'save' || !isBlank(note) || source !== undefined;
}

function isBlank(note: string | undefined): boolean {
  return note === undefined || note.trim() === '';
}
