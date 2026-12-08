// The listing index of one archive directory: its version entries by folder, which of them have a sidecar entry, and the
// sidecars read so far. Built once per directory object, so the archive layer's own cache (which hands out a new object
// when the file changed) decides when the index is stale.
import type { Log } from '../../contracts';
import { META_SUFFIX, type VersionMeta } from '../../model';
import type { ArchiveDirectory, ArchiveEntry } from '../archive/archives';
import { entryFileName, entryFolder } from './archivePaths';
import { parseVersionFileName, type ParsedVersionName } from './names';
import { MAX_SIDECAR_BYTES, parseSidecar } from './sidecar';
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
  /** Every entry of the directory by name, built once: a lookup by name never scans the directory. */
  private readonly entries = new Map<string, ArchiveEntry>();
  private readonly byFolder = new Map<string, IndexedVersion[]>();
  private readonly byName = new Map<string, IndexedVersion>();
  private readonly metas = new Map<string, Promise<VersionMeta>>();

  constructor(directory: ArchiveDirectory, rules: VolumeRules) {
    directory.entries.forEach((entry) => this.entries.set(entry.name, entry));
    const versions: IndexedVersion[] = [];
    for (const entry of directory.entries) {
      const parsed = entry.name.endsWith(META_SUFFIX) ? undefined : parseVersionFileName(entryFileName(entry.name));
      if (parsed === undefined) {
        continue;
      }
      const folder = entryFolder(entry.name);
      const version: IndexedVersion = { entry, folder, parsed, hasSidecar: this.entries.has(entry.name + META_SUFFIX) };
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

  /** The entry called `name`, if the archive holds one. */
  entryNamed(name: string): ArchiveEntry | undefined {
    return this.entries.get(name);
  }

  /**
   * The meta of a version's sidecar entry, read once through `read` and kept. A version without one is a plain save, and
   * so is one whose sidecar can't be read or understood, with a warning naming `label`. A sidecar entry that records more
   * than `MAX_SIDECAR_BYTES` is a plain save too, and is neither read nor inflated: its recorded size is checked first.
   */
  metaOf(version: IndexedVersion, label: string, read: (entry: ArchiveEntry) => Promise<Uint8Array>, log: Log): Promise<VersionMeta> {
    const entry = version.hasSidecar ? this.entries.get(version.entry.name + META_SUFFIX) : undefined;
    if (entry === undefined) {
      return Promise.resolve({ kind: 'save' });
    }
    let meta = this.metas.get(entry.name);
    if (meta === undefined) {
      meta = this.readMeta(entry, label, read, log);
      this.metas.set(entry.name, meta);
    }
    return meta;
  }

  private async readMeta(entry: ArchiveEntry, label: string, read: (entry: ArchiveEntry) => Promise<Uint8Array>, log: Log): Promise<VersionMeta> {
    const sidecarPath = `${label}${META_SUFFIX}`;
    if (entry.size > MAX_SIDECAR_BYTES) {
      log.debug(`Didn't read the sidecar ${sidecarPath}: it is larger than ${MAX_SIDECAR_BYTES} bytes.`);
      return { kind: 'save' };
    }
    try {
      const result = parseSidecar(decoder.decode(await read(entry)));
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
