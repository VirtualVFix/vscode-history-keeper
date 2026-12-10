// Archived history that moves with its files: a rename inside one storage root rewrites the archives that hold the old
// names, a move to another root puts the entries into that root's archives (or, where it takes none, into plain files),
// and a storage move or Relocate moves the archive files themselves. Every step takes one lock at a time. Nothing is
// removed from a source before it is at the destination, and nothing at a destination is ever replaced: an entry whose
// name is taken with other bytes stays where it was and is named in the log.
import { META_SUFFIX } from '../../model';
import type { ArchiveEntry, ArchiveWriter, NewEntry } from '../archive/archives';
import { tempPathOf } from '../archive/names';
import { ArchiveError, type ArchiveHandle, type FileStamp } from '../archive/ports';
import { NameSpace } from '../archive/writeSupport';
import { archivePathOf, entryFileName, entryFolder, joinEntry, monthOf, versionPathOfEntry } from './archivePaths';
import type { ArchiveRef, MoveKit, RootLayout } from './archiveStore';
import { addFoldersUpToRoot, errnoOf, flushed, syncArchiveUpToRoot, syncFoldersNamed, syncPlainPair } from './durable';
import { deleteEmptyFolderQuietly, listedAt, placeNew, takeBackLabelCopy } from './folderMove';
import { isInside } from './layout';
import { orphanSidecarNames, parseVersionFileName, versionFileName } from './names';
import { sameBytes } from './rules';
import type { FolderDeps } from './versionFolder';
import { foldFolder, type VolumeRules } from './volume';

/** Maps the entry name of a version to the name it gets, or undefined for a version that isn't part of the move. */
export type Renamer = (entryName: string) => string | undefined;

/** A file as an archive folder and a name, as `FileLocation` splits it. */
export interface EntryFile {
  /** The entry folder, with `/` separators; `''` at the top of an archive. */
  readonly folder: string;
  readonly name: string;
  readonly ext: string;
}

/** The versions of one source file: their entry names in `from` get the new folder and name of `to`. */
export function fileRenamer(from: EntryFile, to: EntryFile, rules: VolumeRules): Renamer {
  const fromFolder = foldFolder(from.folder, rules);
  return (entryName) => {
    const parsed = parseVersionFileName(entryFileName(entryName));
    if (parsed === undefined || parsed.name !== from.name || parsed.ext !== from.ext || foldFolder(entryFolder(entryName), rules) !== fromFolder) {
      return undefined;
    }
    return joinEntry(to.folder, versionFileName(to, parsed.timestamp));
  };
}

/** The folders of an entry name as segments; none for the top of an archive. */
function segmentsOf(folder: string): string[] {
  return folder === '' ? [] : folder.split('/');
}

/** Every version in the folder `from` or below it: that part of its entry name is replaced by `to`. Folders compare as the volume compares them. */
export function folderRenamer(from: string, to: string, rules: VolumeRules): Renamer {
  const fromSegments = segmentsOf(from).map((segment) => foldFolder(segment, rules));
  const toSegments = segmentsOf(to);
  return (entryName) => {
    if (parseVersionFileName(entryFileName(entryName)) === undefined) {
      return undefined;
    }
    const segments = segmentsOf(entryFolder(entryName));
    if (segments.length < fromSegments.length || !fromSegments.every((segment, at) => foldFolder(segments[at] ?? '', rules) === segment)) {
      return undefined;
    }
    return joinEntry([...toSegments, ...segments.slice(fromSegments.length)].join('/'), entryFileName(entryName));
  };
}

/** One version entry that moves, with its sidecar entry when it has one: the two always go together. */
interface Planned {
  readonly from: string;
  readonly to: string;
  /** The month of the version's own time. */
  readonly month: string;
  readonly version: ArchiveEntry;
  readonly sidecar: ArchiveEntry | undefined;
}

/** A version that couldn't go, and why. */
interface Clash {
  readonly plan: Planned;
  readonly why: string;
}

/** What reached its destination (new there, or already there with the same bytes) and what stays. */
interface Landing {
  readonly gone: Planned[];
  readonly clashed: Clash[];
  /** The plain folders the landed versions sit in, from the folder of each up to the destination root: synced before the source is touched. */
  readonly folders: Set<string>;
  /**
   * The destination archives where a version counted as landed because they held it with the same bytes already: this move
   * didn't write those, so their bytes are synced before the source is touched (HK-31). Their folder is the destination root.
   */
  readonly copiesIn: Set<string>;
}

/**
 * Which folders the operation creates for its destination root (HK-31): the root, when it did not exist before the
 * operation wrote into it, and each folder above it that does not exist either. Each new folder's name lives in its
 * parent, which only a sync of that parent makes durable. The caller decides it (`birthOf`) before anything of the
 * operation is written, and shares it with every step that may create the root or remove from a source because of it.
 * `pending` stays set until all of those syncs succeeded, so a later step tries again after a failure.
 */
export interface RootBirth {
  pending: boolean;
  /** The folders that don't exist yet, the root first and then each one above it, deepest first. Empty when the root exists. */
  readonly created: readonly string[];
}

/** What one append into a destination archive did. */
interface Appended {
  readonly same: Planned[];
  readonly added: Planned[];
  readonly clashed: Clash[];
  /** The versions that had free names. Not written when `full`. */
  readonly free: Planned[];
  /** The archive had no room: nothing was written, and `free` goes on into the next part. */
  readonly full: boolean;
}

/** One archive of a destination month, with its entries by name as its directory lists them without a lock. */
interface HeldPart {
  readonly archivePath: string;
  readonly live: ReadonlyMap<string, ArchiveEntry>;
}

/** The most entries one destination lock carries. */
const BATCH_ENTRIES = 200;
/** The most bytes one destination lock carries: they are all in memory at once. */
const BATCH_BYTES = 32 * 1024 * 1024;
/** How much of an archive a copy across volumes reads and writes at a time. */
const COPY_CHUNK = 4 * 1024 * 1024;
/** The most parts of one month a landing tries before it leaves the rest. */
const MAX_PARTS_TRIED = 64;
/** The reason a move leaves archives where they are in a workspace that isn't trusted. */
const UNTRUSTED = "History Keeper doesn't change archives in a workspace you haven't trusted.";

/** The version entries of `entries` that `renamer` picks, each with its sidecar entry. */
function select(entries: readonly ArchiveEntry[], renamer: Renamer): Planned[] {
  const byName = new Map(entries.map((entry) => [entry.name, entry] as const));
  const planned: Planned[] = [];
  for (const entry of entries) {
    const parsed = entry.name.endsWith(META_SUFFIX) ? undefined : parseVersionFileName(entryFileName(entry.name));
    const to = parsed === undefined ? undefined : renamer(entry.name);
    if (parsed !== undefined && to !== undefined) {
      planned.push({ from: entry.name, to, month: monthOf(parsed.timestamp), version: entry, sidecar: byName.get(entry.name + META_SUFFIX) });
    }
  }
  return planned;
}

/** The entry names of a planned version: the version's, and its sidecar's when it has one. */
function entryNamesOf(plan: Planned): string[] {
  return plan.sidecar === undefined ? [plan.from] : [plan.from, plan.sidecar.name];
}

/** `items` by month, the months in the order they first appear and each month's items in input order. Buckets grow in place, so the work is linear. */
export function byMonth<T extends { readonly month: string }>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const bucket = groups.get(item.month);
    if (bucket === undefined) {
      groups.set(item.month, [item]);
    } else {
      bucket.push(item);
    }
  }
  return groups;
}

/**
 * The names of an archive as its lock holder finds them, and the new names a task gives out in it. Keeps a task from
 * putting a version where a folder of the archive is, under a name another version's sidecar has, or twice at one name.
 */
class TargetNames {
  /** The archive's entries by name. */
  readonly live: ReadonlyMap<string, ArchiveEntry>;
  private readonly names = new NameSpace();
  private readonly claimed = new NameSpace();

  constructor(w: ArchiveWriter) {
    this.live = new Map(w.directory.entries.map((entry) => [entry.name, entry] as const));
    this.live.forEach((_entry, name) => this.names.add(name));
  }

  /** Whether a version may not go to the free name `to`: it is a folder here or above a name, it is given out, or its sidecar name is taken. */
  blocked(to: string): boolean {
    return this.names.clashes(to) || this.claimed.has(to) || this.claimed.clashes(to) || this.live.has(to + META_SUFFIX);
  }

  /** Gives out `to` to a version of this task. */
  claim(to: string): void {
    this.claimed.add(to);
  }
}

/** `plans` in groups that fit one lock hold. A group takes an entry only while it stays within the limits, one entry alone may pass the byte limit. */
function batchesOf(plans: readonly Planned[]): Planned[][] {
  const batches: Planned[][] = [];
  let current: Planned[] = [];
  let bytes = 0;
  for (const plan of plans) {
    const size = plan.version.size + (plan.sidecar?.size ?? 0);
    if (current.length > 0 && (current.length >= BATCH_ENTRIES || bytes + size > BATCH_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(plan);
    bytes += size;
  }
  return current.length === 0 ? batches : [...batches, current];
}

/** Whether `a` and `b` are the same entry as far as a directory can tell: size and CRC-32. */
function sameEntry(a: ArchiveEntry, b: ArchiveEntry): boolean {
  return a.size === b.size && a.crc32 === b.crc32;
}

/** Whether `error` says an entry of an archive can't be read (it fails its CRC-32, or isn't there). */
function isUnreadable(error: unknown): error is ArchiveError {
  return error instanceof ArchiveError && error.kind === 'unreadable';
}

/** The bytes read for the entry `name`. Every version that goes on was read first, so a miss is a bug. */
function bytesRead(data: ReadonlyMap<string, Uint8Array>, name: string): Uint8Array {
  const bytes = data.get(name);
  if (bytes === undefined) {
    throw new Error(`${name} was not read.`);
  }
  return bytes;
}

/** Whether two stamps are one file in one state. */
function sameStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Moves the archived history of files, folders and storage roots. */
export class ArchiveMover {
  constructor(
    private readonly kit: MoveKit,
    private readonly deps: FolderDeps,
  ) {}

  /** Whether this window may change the archives of `storageRoot`. */
  mayChange(storageRoot: string): boolean {
    return this.kit.mayWrite(storageRoot);
  }

  /** Whether an archive of `storageRoot` holds a version that `renamer` picks. */
  async holds(storageRoot: string, renamer: Renamer): Promise<boolean> {
    const first = await this.archivesWithPicks(storageRoot, renamer).next();
    return first.done !== true;
  }

  /**
   * The archives of `storageRoot` that hold versions `renamer` picks, with those versions as their directory lists them
   * without a lock. One archive at a time, so each is read just before the caller works on it.
   */
  private async *archivesWithPicks(storageRoot: string, renamer: Renamer): AsyncGenerator<{ ref: ArchiveRef; plans: Planned[] }> {
    for (const ref of (await this.kit.layoutOf(storageRoot)).archives) {
      const directory = await this.kit.directoryOf(ref.archivePath);
      const plans = directory === undefined ? [] : select(directory.entries, renamer);
      if (plans.length > 0) {
        yield { ref, plans };
      }
    }
  }

  // Renames inside one root

  /**
   * Gives the versions `renamer` picks their new names in every archive of `storageRoot`, each archive in one rewrite under
   * its lock. A version whose new name holds other bytes stays under the old name and is named in the log; one whose new name
   * holds the same bytes and the same sidecar is dropped as the copy it is. An archive that can't be changed keeps its
   * versions, with a warning. Returns how many versions were renamed or dropped as copies.
   */
  async renameWithin(storageRoot: string, renamer: Renamer): Promise<number> {
    let renamed = 0;
    for await (const { ref } of this.archivesWithPicks(storageRoot, renamer)) {
      try {
        // The other parts of the month: a new name they hold is taken as much as one this part holds.
        const layout = await this.kit.layoutOf(storageRoot);
        const parts = (await this.heldInMonth(layout, ref.month)).filter((part) => part.archivePath !== ref.archivePath);
        renamed += await this.kit.archives.update(ref.archivePath, (w) => this.renameUnderLock(w, storageRoot, ref.archivePath, renamer, parts));
      } catch (error) {
        this.failed(error, ref.archivePath, 'its versions stay under the old name');
      }
    }
    return renamed;
  }

  /**
   * The task of a rename: decided from the archive as the lock holder finds it. A version dropped because another part of
   * the month holds it is dropped only once that part is durable (HK-31): this rename didn't write it, and an earlier
   * attempt may have left its bytes or its name unflushed. A failed sync stops the rename of this archive.
   */
  private async renameUnderLock(
    w: ArchiveWriter,
    storageRoot: string,
    archivePath: string,
    renamer: Renamer,
    otherParts: readonly { archivePath: string; live: ReadonlyMap<string, ArchiveEntry> }[],
  ): Promise<number> {
    const targets = new TargetNames(w);
    const rename = new Map<string, string>();
    const drop: string[] = [];
    const copiesIn = new Set<string>();
    let count = 0;
    for (const plan of select(w.directory.entries, renamer)) {
      if (plan.to === plan.from) {
        continue;
      }
      const elsewhere = targets.live.has(plan.to) ? undefined : otherParts.find(({ live }) => live.has(plan.to));
      if (targets.live.has(plan.to) || elsewhere !== undefined) {
        const holder = elsewhere ?? { archivePath, live: targets.live };
        let alike = false;
        try {
          alike = await this.sameAtNewName(
            holder.live,
            plan,
            (name) => w.readEntry(name),
            (name) => (elsewhere === undefined ? w.readEntry(name) : this.kit.archives.readEntry(holder.archivePath, name)),
          );
        } catch (error) {
          if (!isUnreadable(error)) {
            throw error;
          }
        }
        if (alike) {
          drop.push(...entryNamesOf(plan));
          if (elsewhere !== undefined) {
            copiesIn.add(elsewhere.archivePath);
          }
          count += 1;
        } else {
          this.left(`${archivePath}/${plan.from}`, `${holder.archivePath}/${plan.to} holds a different version or label with the same name.`);
        }
      } else if (targets.blocked(plan.to)) {
        this.left(`${archivePath}/${plan.from}`, `${plan.to} is a folder in the archive, or ${plan.to + META_SUFFIX} is the label of another version.`);
      } else {
        targets.claim(plan.to);
        rename.set(plan.from, plan.to);
        if (plan.sidecar !== undefined) {
          rename.set(plan.sidecar.name, plan.to + META_SUFFIX);
        }
        count += 1;
      }
    }
    for (const copy of copiesIn) {
      await syncArchiveUpToRoot(this.deps, copy, storageRoot);
    }
    if (rename.size > 0 || drop.length > 0) {
      await w.rewrite({ rename, drop });
    }
    return count;
  }

  /**
   * Whether the archive whose entries are `live` holds the version of `plan` at its new name: the same bytes, and the same
   * sidecar or none on both sides. `readSource` and `readTheirs` give the bytes of the source entries and of the ones in
   * `live`, read only when size and CRC-32 already match.
   */
  private async sameAtNewName(
    live: ReadonlyMap<string, ArchiveEntry>,
    plan: Planned,
    readSource: (entryName: string) => Promise<Uint8Array>,
    readTheirs: (entryName: string) => Promise<Uint8Array>,
  ): Promise<boolean> {
    const theirs = live.get(plan.to);
    const theirSidecar = live.get(plan.to + META_SUFFIX);
    if (theirs === undefined || !sameEntry(theirs, plan.version) || (plan.sidecar === undefined) !== (theirSidecar === undefined)) {
      return false;
    }
    if (!sameBytes(await readSource(plan.from), await readTheirs(plan.to))) {
      return false;
    }
    return plan.sidecar === undefined || sameBytes(await readSource(plan.sidecar.name), await readTheirs(plan.to + META_SUFFIX));
  }

  /**
   * `sameAtNewName` for versions whose bytes were read into `data` already. An entry at the destination that can't be read
   * is not known to be the same, so the answer is no and the version stays where it is.
   */
  private async knownSameAtNewName(
    live: ReadonlyMap<string, ArchiveEntry>,
    plan: Planned,
    data: ReadonlyMap<string, Uint8Array>,
    readTheirs: (entryName: string) => Promise<Uint8Array>,
  ): Promise<boolean> {
    try {
      return await this.sameAtNewName(live, plan, async (name) => bytesRead(data, name), readTheirs);
    } catch (error) {
      if (!isUnreadable(error)) {
        throw error;
      }
      return false;
    }
  }

  // Moves to another root

  /**
   * Moves the versions `renamer` picks out of the archives of `fromRoot` and into `toRoot`, per source archive: first the
   * destination, under its own lock, then what arrived is removed from the source, under the source's lock, only where it
   * is still the entry that was read. With `intoArchives` the versions go into the same months' archives of `toRoot` (the
   * latest part); without, they become plain files there, sidecar first, never replacing a file. A name that is taken with
   * other bytes stays at the source and is named. Between two names of one folder (two paths that reach it through a link)
   * it is a rename within the archives. `given` is whether `toRoot` was missing before the operation began (`birthOf`),
   * which a caller that wrote into the root first must pass; without it the root is looked at here, before the first
   * write. The folder above a root the operation created is synced before any source loses a version (HK-31). Returns how many versions reached the destination, whether or not the source could
   * be cleaned up after them: that is what the caller reports as moved.
   */
  async moveAcross(fromRoot: string, toRoot: string, renamer: Renamer, intoArchives: boolean, given?: RootBirth): Promise<number> {
    const relation = await this.relationOf(fromRoot, toRoot);
    if (relation === 'same') {
      // One archive file under both names: landing into it and then removing from it would delete the history.
      return this.renameWithin(fromRoot, renamer);
    }
    if (relation === 'unknown') {
      // Where `toRoot` leads isn't known: the versions stay, named, and nothing counts as moved.
      for await (const { ref, plans } of this.archivesWithPicks(fromRoot, renamer)) {
        for (const plan of plans) {
          this.left(`${ref.archivePath}/${plan.from}`, `${toRoot} can't be resolved, so it isn't known where it leads.`);
        }
      }
      return 0;
    }
    let landed = 0;
    let birth = given;
    for await (const { ref, plans } of this.archivesWithPicks(fromRoot, renamer)) {
      // Without the caller's answer: looked at before the first write, which is what may create the root.
      birth ??= await this.birthOf(toRoot);
      const rootBirth = birth;
      const { arrived, failure } = await this.landAndRemove(
        ref.archivePath,
        toRoot,
        rootBirth,
        (landing) =>
          intoArchives
            ? this.landInArchives(ref.archivePath, toRoot, byMonth(plans), (month, layout) => latestPart(layout, month), rootBirth, landing)
            : this.landPlain(ref.archivePath, toRoot, plans, rootBirth, landing),
      );
      landed += arrived;
      if (failure !== undefined) {
        this.failed(failure, ref.archivePath, 'its versions stay here');
      }
    }
    return landed;
  }

  /**
   * How the folder `b` lies to the folder `a` on disk: 'same' when both are one folder (the same real path, links
   * resolved; or one device and inode, which is how bind mounts and a disk that ignores case show), 'inside' when `b` lies
   * inside `a`, 'apart' otherwise. 'unknown' when a path can't be resolved or looked at: nothing may move on a guess.
   */
  private async relationOf(a: string, b: string): Promise<'same' | 'inside' | 'apart' | 'unknown'> {
    if (a === b) {
      return 'same';
    }
    try {
      const [realA, realB] = await Promise.all([this.deps.fs.realPath(a), this.deps.fs.realPath(b)]);
      if (realA === realB) {
        return 'same';
      }
      if (isInside(realB, realA, this.deps.path)) {
        return 'inside';
      }
      // The real paths are stamped: the port's stamp describes a link itself, and the folder it leads to is what counts.
      const [one, other] = await Promise.all([this.kit.folderStamp(realA), this.kit.folderStamp(realB)]);
      // Some network and FUSE file systems report inode 0 for every folder: two stamps agree only by an inode that is real.
      return one !== undefined && other !== undefined && one.ino !== 0n && one.dev === other.dev && one.ino === other.ino ? 'same' : 'apart';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Lands versions of the archive `source` with `land`, then removes from `source` what arrived and names what clashed. A
   * landing that fails partway still has what it landed removed from the source, so no version is left at both places; but
   * nothing is removed before the destination folder is synced, so a crash can't lose what only the source still held.
   * A root the move created has its own name synced too, in the folder above it, before anything is removed (HK-31), and
   * so are the bytes of a destination archive that held a version already (an earlier attempt may have left it unflushed).
   * Returns how many versions arrived at the destination, and the first failure. With `left`, what stays is added to it.
   */
  private async landAndRemove(
    source: string,
    toRoot: string,
    birth: RootBirth,
    land: (landing: Landing) => Promise<void>,
    left?: string[],
  ): Promise<{ arrived: number; failure: unknown }> {
    const landing: Landing = { gone: [], clashed: [], folders: new Set(), copiesIn: new Set() };
    let failure: unknown;
    try {
      await land(landing);
    } catch (error) {
      failure = error;
    }
    let durable = true;
    if (landing.gone.length > 0) {
      try {
        // Plain landings: the nested folders first, up to the root (their files were synced as they were placed).
        await syncFoldersNamed(this.deps, landing.folders);
        for (const archivePath of landing.copiesIn) {
          await flushed(archivePath, () => this.deps.fs.syncFile(archivePath));
        }
        await this.kit.files.syncFolder(toRoot);
        if (birth.pending) {
          // Only for a root that something else created meanwhile: the landings make it through `createRoot`, which syncs above it.
          await this.syncAboveCreated(birth);
        }
      } catch (error) {
        failure ??= error;
        durable = false;
      }
    }
    if (durable) {
      try {
        await this.removeFromSource(source, landing.gone, left);
      } catch (error) {
        failure ??= error;
      }
    }
    for (const { plan, why } of landing.clashed) {
      this.left(`${source}/${plan.from}`, why);
      left?.push(`${source}/${plan.from}`);
    }
    return { arrived: landing.gone.length, failure };
  }

  /**
   * Appends `groups` (versions by month) from the archive `source` to the archives of `toRoot`, a batch at a time under the
   * lock of the archive it goes into. `startPart` says which part of a month to try first; a part that is full sends the
   * rest on into the next one. The root is made, with the folders above it synced, before the first write.
   */
  private async landInArchives(
    source: string,
    toRoot: string,
    groups: ReadonlyMap<string, readonly Planned[]>,
    startPart: (month: string, layout: RootLayout) => number,
    birth: RootBirth,
    landing: Landing,
  ): Promise<void> {
    const layout = await this.kit.layoutOf(toRoot);
    let rootMade = false;
    for (const [month, plans] of groups) {
      let part = startPart(month, layout);
      // The names every part of the month holds now, as they are listed without a lock.
      const held = await this.heldInMonth(layout, month);
      for (const batch of batchesOf(plans)) {
        const { data, readable } = await this.readBatch(source, batch, landing);
        // A name a part holds already is settled here, in whatever part it is. The part that takes the rest checks again under its lock.
        let pending = await this.settleHeldNames(held, readable, data, landing);
        for (let tried = 0; pending.length > 0 && tried < MAX_PARTS_TRIED; tried += 1) {
          const archivePath = archivePathOf(toRoot, month, part, this.deps.path);
          if (layout.folders.has(this.deps.path.basename(archivePath))) {
            landing.clashed.push(...pending.map((plan) => ({ plan, why: `${archivePath} is a folder of history, not an archive.` })));
            pending = [];
            break;
          }
          if (!rootMade) {
            // Only when something is about to be written: a move of nothing that could be read leaves no folder behind.
            await this.createRoot(toRoot, birth);
            rootMade = true;
          }
          const current = pending;
          const result = await this.kit.archives.update(archivePath, (w) => this.appendUnderLock(w, archivePath, current, data));
          landing.gone.push(...result.same, ...result.added);
          if (result.same.length > 0) {
            landing.copiesIn.add(archivePath);
          }
          landing.clashed.push(...result.clashed);
          pending = result.full ? result.free : [];
          part += result.full ? 1 : 0;
        }
        landing.clashed.push(...pending.map((plan) => ({ plan, why: `${month} has no room left in ${toRoot}.` })));
      }
    }
  }

  /** The entries of every part of `month` in `layout`, by archive, as the directories list them without a lock. */
  private async heldInMonth(layout: RootLayout, month: string): Promise<HeldPart[]> {
    const held: HeldPart[] = [];
    for (const ref of layout.archives.filter((candidate) => candidate.month === month)) {
      const directory = await this.kit.directoryOf(ref.archivePath);
      if (directory !== undefined) {
        held.push({ archivePath: ref.archivePath, live: new Map(directory.entries.map((entry) => [entry.name, entry] as const)) });
      }
    }
    return held;
  }

  /**
   * Settles the versions of `pending` whose new name some part of the month holds: the same bytes (and sidecar) count as
   * landed, other bytes are a clash. Returns the versions whose names no part holds.
   */
  private async settleHeldNames(
    held: readonly HeldPart[],
    pending: readonly Planned[],
    data: ReadonlyMap<string, Uint8Array>,
    landing: Landing,
  ): Promise<Planned[]> {
    const free: Planned[] = [];
    for (const plan of pending) {
      const part = held.find(({ live }) => live.has(plan.to));
      if (part === undefined) {
        free.push(plan);
        continue;
      }
      const readTheirs = (name: string): Promise<Uint8Array> => this.kit.archives.readEntry(part.archivePath, name);
      if (await this.knownSameAtNewName(part.live, plan, data, readTheirs)) {
        landing.gone.push(plan);
        landing.copiesIn.add(part.archivePath);
      } else {
        landing.clashed.push({ plan, why: `${part.archivePath}/${plan.to} holds a different version or label with the same name.` });
      }
    }
    return free;
  }

  /**
   * The bytes of the versions of `batch` and of their sidecars, read from the archive `source` without a lock. A version
   * that can't be read (its entry fails its CRC-32) is not in `readable`: it is a clash, so it stays at the source, named.
   */
  private async readBatch(source: string, batch: readonly Planned[], landing: Landing): Promise<{ data: Map<string, Uint8Array>; readable: Planned[] }> {
    const data = new Map<string, Uint8Array>();
    const readable: Planned[] = [];
    for (const plan of batch) {
      const pair = await this.readPair(source, plan, landing);
      if (pair !== undefined) {
        data.set(plan.from, pair.data);
        if (plan.sidecar !== undefined && pair.sidecarData !== undefined) {
          data.set(plan.sidecar.name, pair.sidecarData);
        }
        readable.push(plan);
      }
    }
    return { data, readable };
  }

  /**
   * The bytes of the version of `plan` and of its sidecar, read from the archive `source` without a lock. Undefined when
   * either can't be read: the version is then a clash in `landing`, so it stays at the source, named.
   */
  private async readPair(source: string, plan: Planned, landing: Landing): Promise<{ data: Uint8Array; sidecarData: Uint8Array | undefined } | undefined> {
    try {
      const data = await this.kit.archives.readEntry(source, plan.from);
      const sidecarData = plan.sidecar === undefined ? undefined : await this.kit.archives.readEntry(source, plan.sidecar.name);
      return { data, sidecarData };
    } catch (error) {
      if (!isUnreadable(error)) {
        throw error;
      }
      landing.clashed.push({ plan, why: `it can't be read (${error.message}).` });
      return undefined;
    }
  }

  /**
   * The task of an append: versions with free names are added in one write, versions that are there with the same bytes and
   * the same sidecar count as moved, the rest clash. Nothing is replaced. A full archive writes nothing and says so.
   */
  private async appendUnderLock(w: ArchiveWriter, archivePath: string, pending: readonly Planned[], data: ReadonlyMap<string, Uint8Array>): Promise<Appended> {
    const take = (name: string): Uint8Array => bytesRead(data, name);
    const targets = new TargetNames(w);
    const same: Planned[] = [];
    const clashed: Clash[] = [];
    const free: Planned[] = [];
    const items: NewEntry[] = [];
    for (const plan of pending) {
      if (targets.live.has(plan.to)) {
        if (await this.knownSameAtNewName(targets.live, plan, data, (name) => w.readEntry(name))) {
          same.push(plan);
        } else {
          clashed.push({ plan, why: `${archivePath}/${plan.to} holds a different version or label with the same name.` });
        }
      } else if (targets.blocked(plan.to)) {
        clashed.push({ plan, why: `${plan.to} is a folder in ${archivePath}, or ${plan.to + META_SUFFIX} is the label of another version.` });
      } else {
        targets.claim(plan.to);
        free.push(plan);
        items.push({ name: plan.to, data: take(plan.from), mtimeMs: plan.version.mtimeMs });
        if (plan.sidecar !== undefined) {
          items.push({ name: plan.to + META_SUFFIX, data: take(plan.sidecar.name), mtimeMs: plan.sidecar.mtimeMs });
        }
      }
    }
    try {
      await w.append(items, 'fail');
    } catch (error) {
      if (error instanceof ArchiveError && error.kind === 'full') {
        return { same, added: [], clashed, free, full: true };
      }
      throw error;
    }
    return { same, added: free, clashed, free, full: false };
  }

  /**
   * Writes the versions of `plans` as plain files under `toRoot`, each sidecar first and never over a file: a version whose
   * plain name holds the same bytes (and the same sidecar, or none) counts as moved; anything else at its name, or at its
   * sidecar's, keeps it at the source. A root that is new is made, with the folders above it synced, before the first write.
   */
  private async landPlain(source: string, toRoot: string, plans: readonly Planned[], birth: RootBirth, landing: Landing): Promise<void> {
    for (const plan of plans) {
      const pair = await this.readPair(source, plan, landing);
      if (pair === undefined) {
        continue;
      }
      if (birth.pending) {
        await this.createRoot(toRoot, birth);
      }
      const why = await this.placePlain(toRoot, plan, pair.data, pair.sidecarData);
      if (why === undefined) {
        landing.gone.push(plan);
        addFoldersUpToRoot(landing.folders, this.deps.path, versionPathOfEntry(toRoot, plan.to, this.deps.path), toRoot);
      } else {
        landing.clashed.push({ plan, why });
      }
    }
  }

  /**
   * The plain pair of `plan` at its place in `toRoot`; undefined when it is there now and its bytes are flushed, else why it
   * isn't. A label found at the destination with the bytes of the version's own label and no version next to it is the one a
   * failed attempt of this move left (HK-28): the placement goes on with it, and a rollback takes it back like a label it
   * wrote. Any other label stays and keeps the version at the source.
   */
  private async placePlain(toRoot: string, plan: Planned, data: Uint8Array, sidecarData: Uint8Array | undefined): Promise<string | undefined> {
    const target = versionPathOfEntry(toRoot, plan.to, this.deps.path);
    const label = target + META_SUFFIX;
    const there = await listedAt(this.deps, target);
    const labelThere = await listedAt(this.deps, label);
    if (there !== undefined) {
      const same =
        there === 'file' &&
        (await this.fileHolds(target, data)) &&
        (sidecarData === undefined ? labelThere === undefined : labelThere === 'file' && (await this.fileHolds(label, sidecarData)));
      if (!same) {
        return `${target} holds a different version or label with the same name.`;
      }
      // Found, not written: left by an earlier attempt, so its bytes may not have reached the disk.
      await flushed(target, () => syncPlainPair(this.deps, target, sidecarData === undefined ? undefined : label));
      return undefined;
    }
    const ownLabel = sidecarData !== undefined && labelThere === 'file' && (await this.fileHolds(label, sidecarData));
    if (labelThere !== undefined && !ownLabel) {
      return `${label} is a label of another version.`;
    }
    if (sidecarData !== undefined && !ownLabel && (await placeNew(this.deps, label, sidecarData)) === 'taken') {
      return `${label} was taken meanwhile.`;
    }
    if ((await this.placeVersion(target, data, label, sidecarData)) === 'taken') {
      return `${target} was taken meanwhile.`;
    }
    // The bytes are flushed before the move removes them from the source, so the names a crash keeps hold them.
    await flushed(target, () => syncPlainPair(this.deps, target, sidecarData === undefined ? undefined : label));
    return undefined;
  }

  /**
   * Places the version at `target` after its label is in place. When it can't be placed, whether it is taken or any
   * exception comes, the label is taken back by `takeBackLabelCopy`, which deletes only a file holding the label's bytes
   * (HK-28); an exception is rethrown after it.
   */
  private async placeVersion(target: string, data: Uint8Array, label: string, sidecarData: Uint8Array | undefined): Promise<'placed' | 'taken'> {
    try {
      if ((await placeNew(this.deps, target, data)) === 'placed') {
        return 'placed';
      }
    } catch (error) {
      if (sidecarData !== undefined) {
        // Best effort: the placement's own error is the one to report.
        await takeBackLabelCopy(this.deps, label, sidecarData).catch(() => undefined);
      }
      throw error;
    }
    if (sidecarData !== undefined) {
      await takeBackLabelCopy(this.deps, label, sidecarData);
    }
    return 'taken';
  }

  /** Whether the file at `filePath` holds exactly `bytes`. Sizes first, so a file of another size is not read. */
  private async fileHolds(filePath: string, bytes: Uint8Array): Promise<boolean> {
    const stat = await this.deps.fs.stat(filePath);
    return stat?.type === 'file' && stat.size === bytes.byteLength && sameBytes(await this.deps.fs.readFile(filePath), bytes);
  }

  /**
   * Removes what reached its destination from the archive `source`, under its lock, only the entries that still are what
   * the move read (size and CRC-32, and their sidecar's); a changed entry stays with its sidecar, named. An entry that is
   * gone already counts as removed. The archive is deleted when nothing else is left in it. `left` collects what stays.
   */
  private async removeFromSource(source: string, gone: readonly Planned[], left?: string[]): Promise<number> {
    if (gone.length === 0) {
      return 0;
    }
    return this.kit.archives.update(source, async (w) => {
      const live = new Map(w.directory.entries.map((entry) => [entry.name, entry] as const));
      const drop: string[] = [];
      let removed = 0;
      for (const plan of gone) {
        const now = live.get(plan.from);
        const sidecarNow = live.get(plan.from + META_SUFFIX);
        if (now === undefined) {
          removed += 1;
        } else if (
          !sameEntry(now, plan.version) ||
          (plan.sidecar === undefined ? sidecarNow !== undefined : sidecarNow === undefined || !sameEntry(sidecarNow, plan.sidecar))
        ) {
          this.left(`${source}/${plan.from}`, 'it changed while the history moved, so it stays here.');
          left?.push(`${source}/${plan.from}`);
        } else {
          drop.push(...entryNamesOf(plan));
          removed += 1;
        }
      }
      if (drop.length === 0) {
        return removed;
      }
      // Sidecar entries of versions that are gone label nothing: they don't keep an archive alive. Records the layer can't
      // read stay in the file, so only an archive with nothing but entries of ours is deleted.
      const leaving = new Set(drop);
      const orphans = orphanSidecarNames(live.keys(), leaving);
      if (drop.length + orphans.length === w.directory.records.length) {
        await w.deleteArchive();
      } else {
        await w.rewrite({ drop });
      }
      return removed;
    });
  }

  /**
   * The folders that `root` and what is above it lack now, so that whatever the operation writes into the root creates
   * them: the root and each missing folder above it, up to the first one that exists. Ask before anything is written.
   */
  async birthOf(root: string): Promise<RootBirth> {
    const created: string[] = [];
    let folder = root;
    while ((await this.deps.fs.stat(folder)) === undefined) {
      created.push(folder);
      const parent = this.deps.path.dirname(folder);
      if (parent === folder) {
        break;
      }
      folder = parent;
    }
    return { pending: created.length > 0, created };
  }

  /**
   * Syncs the parent of each folder that the operation created, the deepest first (a name made in a new folder is durable
   * before the folder's own name is), up to and including the first folder that existed. The raw port, as the kit says.
   * Clears `pending` only when all of them succeeded.
   */
  private async syncAboveCreated(birth: RootBirth): Promise<void> {
    for (const folder of birth.created) {
      await this.kit.syncFolderAbove(folder);
    }
    birth.pending = false;
  }

  /**
   * Makes `root` now, and when the operation creates it (`birth` pending) syncs the folders above it that are new: the
   * root's name is durable before the first write into it, and so before anything is removed from a source because of
   * it. When that sync fails, the new folders that are still empty are removed again, so a retry finds the root missing
   * and syncs above it, instead of finding a root whose name may not be durable. Then the error goes on.
   */
  async createRoot(root: string, birth: RootBirth): Promise<void> {
    await this.ensureRoot(root);
    if (!birth.pending) {
      return;
    }
    try {
      await this.syncAboveCreated(birth);
    } catch (error) {
      await this.removeNewFolders(birth);
      throw error;
    }
  }

  /**
   * Removes the folders that `birth` says the operation created, the deepest first, as far as they are empty: a folder
   * that holds anything is not ours to remove, and neither is any folder above it, so the first refusal ends it. Best
   * effort: the error that brought us here is the one to report.
   */
  private async removeNewFolders(birth: RootBirth): Promise<void> {
    for (const folder of birth.created) {
      try {
        await this.deps.fs.deleteEmptyFolder(folder);
      } catch (error) {
        this.deps.log.debug(`Left the new folder ${folder}: it couldn't be removed (${error instanceof Error ? error.message : String(error)}).`);
        return;
      }
    }
  }

  /** Makes the storage root, which the archive port doesn't. */
  private async ensureRoot(root: string): Promise<void> {
    if ((await this.deps.fs.stat(root)) === undefined) {
      await this.deps.fs.createDirectory(root);
    }
  }

  // Moves of whole archive files

  /**
   * Moves the archive files at the top of `fromRoot` into `toRoot`, one lock at a time. A month `toRoot` lacks is published
   * with `link`, which never replaces an archive, and the source is unlinked under its lock; across volumes through a staged
   * copy. A month that `toRoot` has is merged: its free names are appended, what is the same counts as moved, the rest stays
   * in the source archive and goes into `left` as `<archive>/<entry>`. A root that isn't writable here (an untrusted root),
   * or a destination that can't be resolved, stops the move with an error, and so does an archive that another window
   * holds locked: the archive stays whole at the source, and the move is asked for again. Any other failure stops the move
   * too, with the archive at one place or both, never none. Nothing moves between two names of one folder. `given` is
   * whether `toRoot` was missing before the operation began, as for `moveAcross`: the folder above a root the operation
   * created is synced before the first source archive is deleted (HK-31). Removes `fromRoot` once it is empty.
   */
  async moveArchiveFiles(fromRoot: string, toRoot: string, left: string[], given?: RootBirth): Promise<void> {
    if (fromRoot === toRoot || isInside(toRoot, fromRoot, this.deps.path)) {
      return;
    }
    const archives = (await this.kit.layoutOf(fromRoot)).archives;
    if (archives.length === 0) {
      return;
    }
    // Nor into itself: `toRoot` may lie inside `fromRoot` through a link, as the plain merge also refuses.
    const relation = await this.relationOf(fromRoot, toRoot);
    if (relation === 'unknown') {
      throw new Error(`Can't tell where ${toRoot} leads, so the archives in ${fromRoot} stay where they are.`);
    }
    if (relation !== 'apart') {
      return;
    }
    let birth = given;
    for (const ref of archives) {
      if (!this.kit.mayWrite(fromRoot) || !this.kit.mayWrite(toRoot)) {
        // The move would be marked done with this archive left behind, and nothing would ask for it again.
        throw new Error(`Didn't move ${ref.archivePath}: ${UNTRUSTED}`);
      }
      // Without the caller's answer: looked at before the first write, which a merge may use to create the root.
      birth ??= await this.birthOf(toRoot);
      if ((await this.publish(ref, toRoot, birth)) === 'merge') {
        await this.merge(ref, toRoot, left, birth);
      }
    }
    if (archives.length > 0 && (await this.deps.fs.readDirectory(fromRoot)).length === 0) {
      // The plain merge leaves the root while archives are in it. A root with anything left in it stays (and a move that
      // leaves a `project.json` there is finished by the caller).
      await deleteEmptyFolderQuietly(this.deps, fromRoot);
    }
  }

  /**
   * Puts the archive at its name in `toRoot` and takes it from the source, in one hold of the source's lock; 'merge' when
   * `toRoot` has any part of that month or the archive can't be linked there. 'gone' when the archive vanished before the lock was taken:
   * the hold made an empty file, which is nothing to publish.
   */
  private async publish(ref: ArchiveRef, toRoot: string, birth: RootBirth): Promise<'moved' | 'merge' | 'gone'> {
    const destination = this.deps.path.join(toRoot, this.deps.path.basename(ref.archivePath));
    return this.kit.archives.update(ref.archivePath, async (w): Promise<'moved' | 'merge' | 'gone'> => {
      if (w.directory.fileSize === 0) {
        return 'gone';
      }
      // A part of a month the destination has another part of is merged: linked in as it is, its names could repeat names
      // the other part holds.
      if ((await this.kit.layoutOf(toRoot)).archives.some((held) => held.month === ref.month)) {
        return 'merge';
      }
      if (birth.pending) {
        // A root the operation still has to create: made with the folders above it synced before the first link into it (HK-31).
        await this.createRoot(toRoot, birth);
      }
      if ((await this.linkInto(ref.archivePath, destination)) === 'merge') {
        return 'merge';
      }
      // The new name is durable before the old one goes: a crash between the two leaves the archive at both places.
      await this.kit.files.syncFolder(toRoot);
      await w.deleteArchive();
      return 'moved';
    });
  }

  /**
   * A second name for `source` at `destination`, never over a file there; across volumes a staged copy linked into place.
   * 'merge' when the name is taken, or when the volume refuses a link for another reason (a permission, a file system
   * without links): the archive's entries then go in through the destination's own lock.
   */
  private async linkInto(source: string, destination: string): Promise<'linked' | 'merge'> {
    try {
      await this.kit.files.link(source, destination);
      return 'linked';
    } catch (error) {
      if (!(error instanceof ArchiveError)) {
        throw error;
      }
      return errnoOf(error) === 'EXDEV' ? this.copyAcross(source, destination) : 'merge';
    }
  }

  /**
   * Copies `source` to a staged name next to `destination` (a temp name of the archive layer, in the destination's root),
   * syncs it and links it into place, then removes the staged name. A copy that fails deletes only its own staged file. When
   * the destination name is taken by then, or the source changed meanwhile, it is not removed by the caller: the answer is
   * 'merge', so the month is merged, as a month at both places.
   */
  private async copyAcross(source: string, destination: string): Promise<'linked' | 'merge'> {
    const { files, token } = this.kit;
    const before = await files.stamp(source);
    const input = await files.openRead(source);
    const staged = tempPathOf(destination, token());
    let output: ArchiveHandle | undefined;
    try {
      if (before === undefined || input === undefined) {
        throw new ArchiveError('io', source, `${source} is gone.`);
      }
      output = await files.createExclusive(staged);
      for (let at = 0; at < before.size; at += COPY_CHUNK) {
        await output.write(at, await input.read(at, Math.min(COPY_CHUNK, before.size - at)));
      }
      await output.sync();
      await output.close();
      output = undefined;
      try {
        await files.link(staged, destination);
      } catch (error) {
        if (error instanceof ArchiveError && error.kind === 'exists') {
          return 'merge';
        }
        throw error;
      }
      return sameStamp(before, await files.stamp(source)) ? 'linked' : 'merge';
    } finally {
      await input?.close().catch(() => undefined);
      await output?.close().catch(() => undefined);
      await files.unlink(staged).catch(() => undefined);
    }
  }

  /** Merges the archive `ref` into the one of the same name in `toRoot`; a failure still removes what did arrive, then throws. */
  private async merge(ref: ArchiveRef, toRoot: string, left: string[], birth: RootBirth): Promise<void> {
    const directory = await this.kit.directoryOf(ref.archivePath);
    if (directory === undefined) {
      this.keep(ref.archivePath, "couldn't read its versions.", left);
      return;
    }
    const plans = select(directory.entries, (entryName) => entryName);
    const { failure } = await this.landAndRemove(
      ref.archivePath,
      toRoot,
      birth,
      (landing) => this.landInArchives(ref.archivePath, toRoot, new Map([[ref.month, plans]]), () => ref.part, birth, landing),
      left,
    );
    if (failure !== undefined) {
      // The move can't go on: the archive stays at two places, and the root is asked for again. The log still says which one.
      if (failure instanceof ArchiveError) {
        this.left(ref.archivePath, `its versions stay here (${failure.message})`);
      }
      throw failure;
    }
  }

  // Warnings

  /** Says that `path` stays where it is, and adds it to `left`. */
  private keep(path: string, why: string, left: string[]): void {
    this.left(path, why);
    left.push(path);
  }

  /** The warning for something that stays where it is. Shares its words with the plain moves. */
  private left(path: string, why: string): void {
    this.deps.log.warn(`Left ${path} where it is: ${why}`);
  }

  /** An archive error as a warning about what stayed; anything else is a bug or a failing disk and goes on. */
  private failed(error: unknown, archivePath: string, what: string): void {
    if (!(error instanceof ArchiveError)) {
      throw error;
    }
    this.left(archivePath, `${what} (${error.message})`);
  }
}

/** The latest part of `month` that `layout` holds, or the first one. */
function latestPart(layout: RootLayout, month: string): number {
  return Math.max(1, ...layout.archives.filter((ref) => ref.month === month).map((ref) => ref.part));
}
