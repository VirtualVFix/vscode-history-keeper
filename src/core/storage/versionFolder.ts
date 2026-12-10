// Reads the versions in a storage folder: the version files, and the sidecars next to them. Also holds `FolderDeps`,
// which the move modules share.
import type { PlatformPath } from 'node:path';
import type { Log } from '../../contracts';
import { META_SUFFIX, type Version, type VersionMeta } from '../../model';
import type { HistoryFileSystem, ListedEntryType } from './fileSystem';
import { parseVersionFileName, type ParsedVersionName } from './names';
import { MAX_SIDECAR_BYTES, parseSidecar } from './sidecar';

/** What the folder modules (reading, moving) need: the port, the platform's path rules and the log. */
export interface FolderDeps {
  readonly fs: HistoryFileSystem;
  readonly path: PlatformPath;
  readonly log: Log;
}

const decoder = new TextDecoder();

/**
 * How many folder levels below a storage root `walkVersions` reads. Links to folders are never followed, so only a
 * very deep tree reaches it.
 */
const MAX_WALK_DEPTH = 64;

/**
 * The meta in a sidecar. One that can't be read or understood reads as a plain save, with a warning in the log. One larger
 * than `MAX_SIDECAR_BYTES` reads as a plain save too, without being read: the size is asked first, and the file is never
 * cut or rewritten.
 */
export async function readMeta(deps: FolderDeps, sidecarPath: string): Promise<VersionMeta> {
  try {
    const stat = await deps.fs.stat(sidecarPath);
    if (stat !== undefined && stat.type === 'file' && stat.size > MAX_SIDECAR_BYTES) {
      deps.log.debug(`Didn't read the sidecar ${sidecarPath}: it is larger than ${MAX_SIDECAR_BYTES} bytes.`);
      return { kind: 'save' };
    }
    // Bounded by the limit, not by the stat: a file that grew since is read no further than one byte past it, and not parsed.
    const bytes = await deps.fs.readFileUpTo(sidecarPath, MAX_SIDECAR_BYTES + 1);
    if (bytes.byteLength > MAX_SIDECAR_BYTES) {
      deps.log.debug(`Didn't use the sidecar ${sidecarPath}: it is larger than ${MAX_SIDECAR_BYTES} bytes.`);
      return { kind: 'save' };
    }
    const result = parseSidecar(decoder.decode(bytes));
    if (result.ok) {
      return result.meta;
    }
    deps.log.warn(`Ignored the sidecar ${sidecarPath}: ${result.error}`);
  } catch (error) {
    deps.log.warn(`Could not read the sidecar ${sidecarPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { kind: 'save' };
}

/** The fields of `meta` that a version carries, without the ones it doesn't have. */
function labelOf(meta: VersionMeta): VersionMeta {
  return {
    kind: meta.kind,
    ...(meta.note === undefined ? {} : { note: meta.note }),
    ...(meta.noteDigest === undefined ? {} : { noteDigest: meta.noteDigest }),
    ...(meta.source === undefined ? {} : { source: meta.source }),
  };
}

/** `version` with the kind, note and source of `meta`. */
export function withMeta(version: Version, meta: VersionMeta): Version {
  return { sourcePath: version.sourcePath, versionPath: version.versionPath, timestamp: version.timestamp, time: version.time, ...labelOf(meta) };
}

/** A `Version` from a parsed file name and its meta. */
export function buildVersion(sourcePath: string, versionPath: string, parsed: ParsedVersionName, meta: VersionMeta): Version {
  return { sourcePath, versionPath, timestamp: parsed.timestamp, time: parsed.time, ...labelOf(meta) };
}

/**
 * The versions among the entries of a storage folder. `sourceOf` gives the source path of a parsed version name, or
 * undefined to skip it. Sidecars are read only for versions that have one in `entries`, and not at all with
 * `readSidecars` false: the versions then carry kind `save` and no note, which is enough where only names and times
 * matter.
 */
export async function versionsInEntries(
  deps: FolderDeps,
  dir: string,
  entries: readonly (readonly [string, ListedEntryType])[],
  sourceOf: (parsed: ParsedVersionName) => string | undefined,
  readSidecars = true,
): Promise<Version[]> {
  const names = new Set(entries.map(([name]) => name));
  const versions: Version[] = [];
  for (const [name, type] of entries) {
    const parsed = type === 'file' ? parseVersionFileName(name) : undefined;
    const sourcePath = parsed === undefined ? undefined : sourceOf(parsed);
    if (parsed === undefined || sourcePath === undefined) {
      continue;
    }
    const versionPath = deps.path.join(dir, name);
    const meta = readSidecars && names.has(name + META_SUFFIX) ? await readMeta(deps, versionPath + META_SUFFIX) : { kind: 'save' as const };
    versions.push(buildVersion(sourcePath, versionPath, parsed, meta));
  }
  return versions;
}

/**
 * Every version under `root`, grouped by source file. `sourceDirOf` maps a folder, given relative to `root` (`''` for
 * the root itself), to the source folder it mirrors. Folders nested deeper than `MAX_WALK_DEPTH` are skipped, with one
 * warning per walk.
 */
export async function walkVersions(deps: FolderDeps, root: string, sourceDirOf: (relativeDir: string) => string): Promise<Map<string, Version[]>> {
  const groups = new Map<string, Version[]>();
  let capWarned = false;
  const visit = async (dir: string, relativeDir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) {
      if (!capWarned) {
        capWarned = true;
        deps.log.warn(`Stopped reading ${dir}: folders are nested more than ${MAX_WALK_DEPTH} levels deep.`);
      }
      return;
    }
    const entries = await deps.fs.readDirectory(dir);
    const sourceDir = sourceDirOf(relativeDir);
    for (const version of await versionsInEntries(deps, dir, entries, (p) => deps.path.join(sourceDir, p.name + p.ext))) {
      const group = groups.get(version.sourcePath);
      if (group === undefined) {
        groups.set(version.sourcePath, [version]);
      } else {
        group.push(version);
      }
    }
    for (const [name, type] of entries) {
      // A link to a folder is skipped: a link back to a parent would list the same versions again, under paths that
      // are not real, and several of them make the walk exponential.
      if (type === 'directory') {
        await visit(deps.path.join(dir, name), relativeDir === '' ? name : deps.path.join(relativeDir, name), depth + 1);
      }
    }
  };
  await visit(root, '', 0);
  return groups;
}
