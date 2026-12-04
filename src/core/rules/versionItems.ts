// What a version looks like in pickers, and the order of versions in compares.
import type { Version, VersionKind } from '../../model';
import { formatRelativeTime, formatVersionTime } from './timeFormat';

const KIND_LABELS: Record<VersionKind, string> = {
  save: '',
  original: 'Original',
  disk: 'Changed on disk',
  beforeRestore: 'Before restore',
  checkpoint: 'Checkpoint',
};

/** A kind as users read it: `Changed on disk`, `Checkpoint`. Empty for `save`. */
export function kindLabel(kind: VersionKind): string {
  return KIND_LABELS[kind];
}

/** The text of a version in a QuickPick. */
export interface VersionItemText {
  /** The version time, like `29 Nov 12:05:01`. */
  readonly label: string;
  /** Relative time, then the kind label when there is one: `5 minutes ago · Checkpoint`. */
  readonly description: string;
  /** The note, when there is one. */
  readonly detail?: string;
}

/** The QuickPick text of `version` at `now`. */
export function versionItemText(version: Version, now: number, locale: string | undefined): VersionItemText {
  const relative = formatRelativeTime(version.time, now, locale);
  const label = kindLabel(version.kind);
  return {
    label: formatVersionTime(version.time, locale),
    description: label === '' ? relative : `${relative} · ${label}`,
    ...(version.note === undefined || version.note === '' ? {} : { detail: version.note }),
  };
}

/** The version just older than `version` in `versions` (newest first, as `listVersions` gives them), by `versionPath`. */
export function previousVersion(versions: readonly Version[], version: Version): Version | undefined {
  const index = versions.findIndex((candidate) => candidate.versionPath === version.versionPath);
  return index === -1 ? undefined : versions[index + 1];
}

/** The two versions with the older one first. Same time: by `versionPath`. */
export function olderFirst(a: Version, b: Version): [Version, Version] {
  if (a.time !== b.time) {
    return a.time < b.time ? [a, b] : [b, a];
  }
  return a.versionPath <= b.versionPath ? [a, b] : [b, a];
}
