// The listing index of one archive directory: its version entries by folder, which of them have a sidecar entry, and the
// sidecars read so far. Built once per directory object, so the archive layer's own cache (which hands out a new object
// when the file changed) decides when the index is stale.
import type { Log } from '../../contracts';
import { META_SUFFIX, type VersionMeta } from '../../model';
import type { ArchiveDirectory, ArchiveEntry } from '../archive/archives';
import { entryFileName, entryFolder } from './archivePaths';
import { parseVersionFileName, type ParsedVersionName } from './names';
import { parseSidecar } from './sidecar';
import { foldFolder, type VolumeRules } from './volume';

/** A version entry of an archive, its name parsed. */
export interface IndexedVersion {
  readonly entry: ArchiveEntry;
  /** The entry's folder as it is written in the archive, `''` at the top. */
  readonly folder: string;
  readonly parsed: ParsedVersionName;
  /** Whether the archive holds a sidecar entry for it. */
  readonly hasSidecar: boolean;
}

const decoder = new TextDecoder();

/** The version entries of one archive directory. */
export class ArchiveIndex {
  /** Every version entry, in directory order. */
  readonly versions: readonly IndexedVersion[];
  private readonly byFolder = new Map<string, IndexedVersion[]>();
  private readonly byName = new Map<string, IndexedVersion>();
  private readonly metas = new Map<string, Promise<VersionMeta>>();

  constructor(directory: ArchiveDirectory, rules: VolumeRules) {
    const names = new Set(directory.entries.map((entry) => entry.name));
    const versions: IndexedVersion[] = [];
    for (const entry of directory.entries) {
      const parsed = entry.name.endsWith(META_SUFFIX) ? undefined : parseVersionFileName(entryFileName(entry.name));
      if (parsed === undefined) {
        continue;
      }
      const folder = entryFolder(entry.name);
      const version: IndexedVersion = { entry, folder, parsed, hasSidecar: names.has(entry.name + META_SUFFIX) };
      versions.push(version);
      this.byName.set(entry.name, version);
      const key = foldFolder(folder, rules);
      const group = this.byFolder.get(key);
      if (group === undefined) {
        this.byFolder.set(key, [version]);
      } else {
        group.push(version);
      }
    }
    this.versions = versions;
  }

  /** The version entries whose folder folds to `foldedFolder`. */
  inFolder(foldedFolder: string): readonly IndexedVersion[] {
    return this.byFolder.get(foldedFolder) ?? [];
  }

  /** The version entry called `entryName`, if the archive holds one. */
  named(entryName: string): IndexedVersion | undefined {
    return this.byName.get(entryName);
  }

  /**
   * The meta of a version's sidecar entry, read once through `read` and kept. A version without one is a plain save, and
   * so is one whose sidecar can't be read or understood, with a warning naming `label`.
   */
  metaOf(version: IndexedVersion, label: string, read: (entryName: string) => Promise<Uint8Array>, log: Log): Promise<VersionMeta> {
    if (!version.hasSidecar) {
      return Promise.resolve({ kind: 'save' });
    }
    const name = version.entry.name + META_SUFFIX;
    let meta = this.metas.get(name);
    if (meta === undefined) {
      meta = this.readMeta(name, label, read, log);
      this.metas.set(name, meta);
    }
    return meta;
  }

  private async readMeta(name: string, label: string, read: (entryName: string) => Promise<Uint8Array>, log: Log): Promise<VersionMeta> {
    const sidecarPath = `${label}${META_SUFFIX}`;
    try {
      const result = parseSidecar(decoder.decode(await read(name)));
      if (result.ok) {
        return result.meta;
      }
      log.warn(`Ignored the sidecar ${sidecarPath}: ${result.error}`);
    } catch (error) {
      log.warn(`Could not read the sidecar ${sidecarPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { kind: 'save' };
  }
}

const indexes = new WeakMap<ArchiveDirectory, ArchiveIndex>();

/** The index of `directory`, built on first use. A directory object lives as long as the archive layer's cache keeps it. */
export function indexOf(directory: ArchiveDirectory, rules: VolumeRules): ArchiveIndex {
  let index = indexes.get(directory);
  if (index === undefined) {
    index = new ArchiveIndex(directory, rules);
    indexes.set(directory, index);
  }
  return index;
}
