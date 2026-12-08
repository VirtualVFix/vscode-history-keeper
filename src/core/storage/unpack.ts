// Unpack: the versions of an archive written back as plain version files, each with its sidecar, and the archive rewritten
// without them. Plain files are created only where nothing is (HK-01): the sidecar goes first, so a version never shows up
// without its label, and a file that takes a path meanwhile is never replaced. A version whose path is taken stays in the
// archive and is named. Nothing is removed from an archive before it is a plain file that a crash would keep (HK-31): the
// bytes are synced, then every folder the files sit in up to the storage root. A crash leaves twins with the same bytes,
// which a listing reads once and the next Unpack finishes.
import { META_SUFFIX } from '../../model';
import type { ArchiveEntry, ArchiveWriter } from '../archive/archives';
import { checkNewName } from '../archive/names';
import { ArchiveError } from '../archive/ports';
import { entryFileName, isArchiveRelatedName, versionPathOfEntry } from './archivePaths';
import type { MoveKit } from './archiveStore';
import { folderChain, publishNew, syncFolders } from './durable';
import type { ListedEntryType } from './fileSystem';
import { listedAt, takeBackLabelCopy } from './folderMove';
import { isInside } from './layout';
import { parseVersionFileName } from './names';
import { sameBytes } from './rules';
import type { FolderDeps } from './versionFolder';

/** What an unpack collects across its archives. */
export interface UnpackTally {
  /** Versions that are plain files now. */
  extracted: number;
  /** Paths through an archive of the versions that stayed in it. */
  readonly left: string[];
  /** The versions counted so far (output root, name, size and CRC-32), so a version that two parts of a month hold counts once. */
  readonly counted: Set<string>;
}

/** An unpack that has found nothing yet. */
export function emptyTally(): UnpackTally {
  return { extracted: 0, left: [], counted: new Set() };
}

/** A version that stays in its archive: its path through the archive, and why. */
interface StayedVersion {
  readonly path: string;
  readonly why: string;
}

/** What one archive's task found: the versions that are plain files now (as counting keys) and the ones that stayed. */
interface ArchiveDone {
  readonly extractedKeys: readonly string[];
  readonly left: readonly StayedVersion[];
}

/** Whether `entry` is a version file, not a sidecar or a record of something else. */
function isVersionEntry(entry: ArchiveEntry): boolean {
  return !entry.name.endsWith(META_SUFFIX) && parseVersionFileName(entryFileName(entry.name)) !== undefined;
}

/**
 * What tells one archived version from another across archives: where it is unpacked to (the storage root and the plain
 * path under it), its size and CRC-32. Two projects with the same boilerplate are two versions (HK-50); two parts of a month
 * in one root that hold the same entry are one.
 */
function countingKey(storageRoot: string, plainPath: string, entry: ArchiveEntry): string {
  return `${storageRoot}\0${plainPath}\0${entry.size}\0${entry.crc32}`;
}

/** What putting a sidecar in place came to: the label this unpack wrote, if any, or why the pair can't be made. */
type LabelOutcome = { readonly wrote: Uint8Array | undefined } | { readonly why: string };

/** Turns archived versions back into plain files. */
export class ArchiveUnpacker {
  constructor(
    private readonly kit: MoveKit,
    private readonly deps: FolderDeps,
    /** True once the store is disposed: the unpack stops between entries and leaves the rest where it is. */
    private readonly shouldStop: () => boolean = () => false,
  ) {}

  /** Whether this window may change the archives of `storageRoot`. */
  mayChange(storageRoot: string): boolean {
    return this.kit.mayWrite(storageRoot);
  }

  /** The archive files at the top of `storageRoot`, oldest month first, then by part. */
  async archivesIn(storageRoot: string): Promise<string[]> {
    return (await this.kit.layoutOf(storageRoot)).archives.map((ref) => ref.archivePath);
  }

  /** Says that the archives of `storageRoot` stay as they are because the workspace isn't trusted. */
  warnUntrusted(storageRoot: string): void {
    this.deps.log.warn(`Left the archives in ${storageRoot} where they are: History Keeper doesn't change archives in a workspace you haven't trusted.`);
  }

  /**
   * Unpacks one archive of `storageRoot` under its lock and adds what it did to `tally`. An archive that can't be locked or
   * changed stays whole, with a warning; the unpack goes on with the next one.
   */
  async unpackArchive(storageRoot: string, archivePath: string, tally: UnpackTally): Promise<void> {
    let done: ArchiveDone;
    // The task may run again on a conflict: a version that stays is named in the log by the first run that finds it only.
    const named = new Set<string>();
    try {
      done = await this.kit.archives.update(archivePath, (w) => this.unpackUnderLock(w, storageRoot, archivePath, named));
    } catch (error) {
      this.deps.log.warn(`Couldn't unpack ${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const key of done.extractedKeys) {
      if (!tally.counted.has(key)) {
        tally.counted.add(key);
        tally.extracted += 1;
      }
    }
    tally.left.push(...done.left.map((stayed) => stayed.path));
  }

  /**
   * The task of one archive: each version with its sidecar becomes a plain pair, then the archive is rewritten without what
   * is plain now, or deleted when nothing but sidecars of those versions would be left. The task may run again on a
   * conflict, and a pair that is plain already counts as done, so a second run finishes what the first began.
   */
  private async unpackUnderLock(w: ArchiveWriter, storageRoot: string, archivePath: string, named: Set<string>): Promise<ArchiveDone> {
    const live = new Map(w.directory.entries.map((entry) => [entry.name, entry] as const));
    const drop: string[] = [];
    const extractedKeys: string[] = [];
    const left: StayedVersion[] = [];
    // The folders the plain pairs sit in, to be made durable before anything leaves the archive.
    const folders = new Set<string>();
    for (const entry of w.directory.entries.filter(isVersionEntry)) {
      // Stops between entries once the store is disposed: what is out is taken out of the archive below, the rest stays in it.
      if (this.shouldStop()) {
        break;
      }
      const sidecar = live.get(entry.name + META_SUFFIX);
      const why = await this.extract(w, storageRoot, entry, sidecar);
      if (why === undefined) {
        const target = versionPathOfEntry(storageRoot, entry.name, this.deps.path);
        folderChain(this.deps.path, this.deps.path.dirname(target), storageRoot).forEach((folder) => folders.add(folder));
        drop.push(entry.name);
        if (sidecar !== undefined) {
          drop.push(sidecar.name);
        }
        extractedKeys.push(countingKey(storageRoot, target, entry));
      } else {
        const path = `${archivePath}/${entry.name}`;
        if (!named.has(path)) {
          named.add(path);
          this.deps.log.warn(`Left ${path} where it is: ${why}`);
        }
        left.push({ path, why });
      }
    }
    await this.makeDurable(folders);
    await this.removeExtracted(w, live, drop);
    return { extractedKeys, left };
  }

  /**
   * Syncs the folders that hold the plain pairs, the deepest first up to the storage root, so their names survive a crash.
   * A folder that can't be synced stops the unpack of this archive: it stays whole, and the pairs already plain are twins
   * that the next Unpack finishes. (A storage root this unpack made itself can't be synced from here: its parent is outside
   * the guarded port.)
   */
  private async makeDurable(folders: ReadonlySet<string>): Promise<void> {
    try {
      await syncFolders(this.deps, folders);
    } catch (error) {
      throw new Error(`the plain files it wrote could not be flushed to disk, so it stays whole (${error instanceof Error ? error.message : String(error)})`, {
        cause: error,
      });
    }
  }

  /**
   * Takes `drop` out of the archive. Sidecar entries of versions that are gone label nothing, so they don't keep an archive
   * alive; records the archive layer can't read stay in the file, so only an archive with nothing but entries of ours is deleted.
   */
  private async removeExtracted(w: ArchiveWriter, live: ReadonlyMap<string, ArchiveEntry>, drop: readonly string[]): Promise<void> {
    const leaving = new Set(drop);
    const orphans = [...live.keys()].filter((name) => name.endsWith(META_SUFFIX) && !leaving.has(name) && !live.has(name.slice(0, -META_SUFFIX.length)));
    if (drop.length + orphans.length === w.directory.records.length) {
      // Also an archive with no version in it at all: nothing but sidecars of gone versions, or no records.
      await w.deleteArchive();
    } else if (drop.length > 0) {
      await w.rewrite({ drop });
    }
  }

  /** Makes the plain pair of `entry` (and its `sidecar` entry). Undefined when it is plain now, else why it isn't. */
  private async extract(w: ArchiveWriter, storageRoot: string, entry: ArchiveEntry, sidecar: ArchiveEntry | undefined): Promise<string | undefined> {
    const target = versionPathOfEntry(storageRoot, entry.name, this.deps.path);
    const unsafeVersion = this.unsafeName(storageRoot, entry.name, target);
    if (unsafeVersion !== undefined) {
      return unsafeVersion;
    }
    const unsafeSidecar = sidecar === undefined ? undefined : this.unsafeName(storageRoot, sidecar.name, target + META_SUFFIX);
    if (unsafeSidecar !== undefined) {
      return unsafeSidecar;
    }
    let data: Uint8Array;
    let label: Uint8Array | undefined;
    try {
      data = await w.readEntry(entry.name);
      label = sidecar === undefined ? undefined : await w.readEntry(sidecar.name);
    } catch (error) {
      if (error instanceof ArchiveError && error.kind === 'unreadable') {
        return `it can't be read from the archive (${error.message}).`;
      }
      // A lost lock or a changed archive: the update runs the task again.
      throw error;
    }
    try {
      return await this.place(target, data, label);
    } catch (error) {
      return `it couldn't be written as a plain file (${error instanceof Error ? error.message : String(error)}).`;
    }
  }

  /**
   * Why an entry can't become the plain file at `plainPath`: a name the archive layer wouldn't write (climbing out, absolute,
   * a drive, empty or dot segments, control characters), a path that leaves the storage root, or a first folder named like an
   * archive, which is the archive file's own name. Undefined for a name that is fine.
   */
  private unsafeName(storageRoot: string, entryName: string, plainPath: string): string | undefined {
    if (!checkNewName(entryName).ok) {
      return `${JSON.stringify(entryName)} isn't a name History Keeper writes.`;
    }
    const [first = ''] = entryName.split('/');
    // An archive, or a file the archive layer keeps next to one (lock, temp, damaged): the root's own names, not history folders.
    if (entryName.includes('/') && isArchiveRelatedName(first)) {
      return `${first} is the name of an archive file or of a file kept next to one, so a folder of that name can't be made here.`;
    }
    if (plainPath === storageRoot || !isInside(plainPath, storageRoot, this.deps.path)) {
      return `${plainPath} is outside the storage root.`;
    }
    return undefined;
  }

  /**
   * Writes the pair at `target`, the sidecar first and never over a file. Undefined when the pair is there now: written, or
   * found with the same bytes (and the same sidecar, or none on both sides), which is how a crashed unpack's twins and a
   * sidecar it left behind are finished. Otherwise why not, with nothing at `target` changed and no sidecar of ours left.
   */
  private async place(target: string, data: Uint8Array, label: Uint8Array | undefined): Promise<string | undefined> {
    const sidecarPath = target + META_SUFFIX;
    const there = await listedAt(this.deps, target);
    const labelThere = await listedAt(this.deps, sidecarPath);
    if (there !== undefined) {
      const same = there === 'file' && (await this.fileHolds(target, data)) && (await this.labelMatches(sidecarPath, labelThere, label));
      if (!same) {
        return `${target} holds a different version or label with the same name.`;
      }
      // Found, not written: a twin of a crashed unpack, whose bytes may not have reached the disk.
      await this.syncFiles(target, label === undefined ? undefined : sidecarPath);
      return undefined;
    }
    const labelOutcome = await this.placeLabel(sidecarPath, labelThere, label);
    if ('why' in labelOutcome) {
      return labelOutcome.why;
    }
    try {
      if ((await publishNew(this.deps, target, data)) === 'taken') {
        await this.takeBack(sidecarPath, labelOutcome.wrote);
        return `${target} was taken meanwhile.`;
      }
    } catch (error) {
      await this.takeBack(sidecarPath, labelOutcome.wrote);
      throw error;
    }
    // A label found at its path (left by a crashed unpack) was not flushed by this one.
    if (label !== undefined && labelOutcome.wrote === undefined) {
      await this.deps.fs.syncFile(sidecarPath);
    }
    return undefined;
  }

  /** Flushes the bytes of the version at `target` and of its sidecar at `sidecarPath`, when it has one. */
  private async syncFiles(target: string, sidecarPath: string | undefined): Promise<void> {
    await this.deps.fs.syncFile(target);
    if (sidecarPath !== undefined) {
      await this.deps.fs.syncFile(sidecarPath);
    }
  }

  /**
   * Puts `label` at `sidecarPath` before its version is written, never over a file and bound to that exact name. A sidecar
   * already there with the same bytes is fine; any other one belongs to another version. Without a label, nothing may be there.
   */
  private async placeLabel(sidecarPath: string, labelThere: ListedEntryType | undefined, label: Uint8Array | undefined): Promise<LabelOutcome> {
    if (label === undefined) {
      return labelThere === undefined ? { wrote: undefined } : { why: `${sidecarPath} is a label of another version.` };
    }
    if (labelThere === undefined) {
      return (await publishNew(this.deps, sidecarPath, label)) === 'taken' ? { why: `${sidecarPath} was taken meanwhile.` } : { wrote: label };
    }
    return (await this.labelMatches(sidecarPath, labelThere, label)) ? { wrote: undefined } : { why: `${sidecarPath} holds a different label.` };
  }

  /** Whether what is at `sidecarPath` is `label`: the same bytes, or nothing on both sides. */
  private async labelMatches(sidecarPath: string, labelThere: ListedEntryType | undefined, label: Uint8Array | undefined): Promise<boolean> {
    if (label === undefined) {
      return labelThere === undefined;
    }
    return labelThere === 'file' && (await this.fileHolds(sidecarPath, label));
  }

  /** Takes back the sidecar this unpack wrote when its version could not be written: it would label a file that isn't ours. */
  private async takeBack(sidecarPath: string, wroteLabel: Uint8Array | undefined): Promise<void> {
    if (wroteLabel !== undefined) {
      await takeBackLabelCopy(this.deps, sidecarPath, wroteLabel).catch(() => undefined);
    }
  }

  /** Whether the file at `filePath` holds exactly `bytes`. Sizes first, so a file of another size is not read. */
  private async fileHolds(filePath: string, bytes: Uint8Array): Promise<boolean> {
    const stat = await this.deps.fs.stat(filePath);
    return stat?.type === 'file' && stat.size === bytes.byteLength && sameBytes(await this.deps.fs.readFile(filePath), bytes);
  }
}
