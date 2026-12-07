// Plain history as a coding agent or an older version of the extension leaves it, written with Node, and how the tests
// see it go into a month's archive: a checkpoint written in the agents guide's order (sidecar first, then the version,
// each linked into place from a temp name), sidecars in the 0.1.2 layout, file times moved to make files quiet or keep
// them busy, the path a plain version gets in its month's archive, and archives written straight with the archive layer
// for scenes the store can't make (an archive in an untrusted root, an orphan root of another window).
import { existsSync, linkSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { Log } from '../../../src/contracts';
import { Archives, type NewEntry } from '../../../src/core/archive/archives';
import { archiveFileName } from '../../../src/core/archive/names';
import { META_SUFFIX, type VersionKind, type VersionSource } from '../../../src/model';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { monthOf } from './archiveHelpers';

/** What a sidecar says, in the order the extension and the agents guide write the keys. */
export interface SidecarFields {
  readonly kind: VersionKind;
  readonly note?: string;
  readonly source?: VersionSource;
}

/** The text of a sidecar as 0.1.2 and the agents guide write it: JSON with two-space indentation and a final newline. */
export function sidecarJson(fields: SidecarFields): string {
  const ordered: Record<string, string> = { kind: fields.kind };
  if (fields.note !== undefined) {
    ordered['note'] = fields.note;
  }
  if (fields.source !== undefined) {
    ordered['source'] = fields.source;
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** The sidecar path of a plain version file. */
export function sidecarOf(versionPath: string): string {
  return `${versionPath}${META_SUFFIX}`;
}

/**
 * Writes `content` to a temp name ending in `.hk-tmp` next to `path` and links it into place, which fails when `path`
 * exists, then removes the temp name: what the agents guide's Rule 10 does with `ln`.
 */
function linkIntoPlace(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${Math.random().toString(16).slice(2, 10)}.hk-tmp`;
  writeFileSync(temp, content);
  try {
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

/**
 * Writes a checkpoint the way the agents guide tells an agent to: the sidecar (`checkpoint`, `note`, `"source": "agent"`)
 * first, then the version, each linked into place from a temp name. Returns the version path and the sidecar path.
 */
export function writeAgentCheckpoint(versionPath: string, content: string | Uint8Array, note: string): string[] {
  linkIntoPlace(sidecarOf(versionPath), sidecarJson({ kind: 'checkpoint', note, source: 'agent' }));
  linkIntoPlace(versionPath, content);
  return [versionPath, sidecarOf(versionPath)];
}

/**
 * Writes a plain version and, when `fields` is given, its sidecar (sidecar first), as 0.1.2 left them. Returns the paths
 * it wrote.
 */
export function writePlainVersion(versionPath: string, content: string | Uint8Array, fields?: SidecarFields): string[] {
  if (fields === undefined) {
    linkIntoPlace(versionPath, content);
    return [versionPath];
  }
  linkIntoPlace(sidecarOf(versionPath), sidecarJson(fields));
  linkIntoPlace(versionPath, content);
  return [versionPath, sidecarOf(versionPath)];
}

/**
 * Sets the access and modification times of `paths` to `secondsFromNow` (negative: in the past). Files dated 10 s back
 * count as quiet for the sweep at once; files dated a few seconds ahead stay busy that much longer, so a test can see
 * the plain version before the sweep takes it.
 */
export function dateFiles(paths: readonly string[], secondsFromNow: number): void {
  const time = new Date(Date.now() + secondsFromNow * 1000);
  for (const path of paths) {
    utimesSync(path, time, time);
  }
}

/** Whether none of `paths` exists any more. */
export function allGone(paths: readonly string[]): boolean {
  return paths.every((path) => !existsSync(path));
}

/** The 14 digits of a version file name: the last `_<14 digits>` in it. */
export function timestampIn(versionPath: string): string {
  const matches = [...basename(versionPath).matchAll(/_(\d{14})/g)];
  const last = matches[matches.length - 1]?.[1];
  if (last === undefined) {
    throw new Error(`${versionPath} is no version name`);
  }
  return last;
}

/**
 * The path the plain version at `versionPath` gets once it is in its month's archive in `storageRoot`:
 * `<root>/history-YYYY-MM.zip/<path of the version relative to the root>`. The sidecar goes along as an entry of its own.
 */
export function archivedPathOf(storageRoot: string, versionPath: string): string {
  return join(storageRoot, archiveFileName(monthOf(timestampIn(versionPath))), relative(storageRoot, versionPath));
}

/** The entry name of `versionPath` relative to `storageRoot`, with `/`. */
export function entryNameOf(storageRoot: string, versionPath: string): string {
  return relative(storageRoot, versionPath).split(sep).join('/');
}

const silentLog: Log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * Adds `entries` (entry name with `/` to its bytes or text) to the archive at `archivePath` with the archive layer, under
 * its lock, creating the archive and its folder when missing. A name the archive holds already fails the write.
 */
export async function writeArchive(archivePath: string, entries: Readonly<Record<string, string | Uint8Array>>, mtimeMs = Date.now()): Promise<void> {
  mkdirSync(dirname(archivePath), { recursive: true });
  const archives = new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: silentLog });
  const items: NewEntry[] = Object.entries(entries).map(([name, data]) => ({
    name,
    data: typeof data === 'string' ? new TextEncoder().encode(data) : data,
    mtimeMs,
  }));
  await archives.update(archivePath, (writer) => writer.append(items, 'fail'));
}
