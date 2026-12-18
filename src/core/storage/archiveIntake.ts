// Plain version files into the month archives of their storage root: the migration of everything that is plain, and the
// sweep of agent checkpoints that went quiet. No `vscode`. Plain files stay the source of truth until an archive holds their
// bytes, so a stop at any step leaves a pair that is read once and finished by the next pass. A plain file is never deleted by
// its public name after a check: it is claimed by a rename to a staged name only this pass owns, compared there, and deleted
// or parked under that name (HK-06). The claims are made while the lock of the archive that holds the pair is still held, so
// no other window can archive, claim or delete the same file between the write and the claim.
import { randomBytes } from 'node:crypto';
import type { PlatformPath } from 'node:path';
import type { Log } from '../../contracts';
import { META_SUFFIX } from '../../model';
import { crc32 } from '../archive/crc32';
import { parseArchiveFileName } from '../archive/names';
import { entryFolderOf, joinEntry, monthOf } from './archivePaths';
import { byMonth } from './archiveMoves';
import type { AppendedEntry, ArchiveStore, HeldPair, PairClaimer, PairEntry } from './archiveStore';
import { fileHolds, readMeasured } from './fileBytes';
import type { EntryStat, HistoryFileSystem } from './fileSystem';
import { listedAt, removeEmptyFolders } from './folderMove';
import { pushAll } from './lists';
import { parseVersionFileName, tempFileName, TEMP_SUFFIX, versionNameOfSidecar } from './names';
import { MAX_SIDECAR_BYTES, parseSidecar } from './sidecar';
import type { FolderDeps } from './versionFolder';

/** How many pairs one batch holds: one hold of an archive appends them and claims their files. */
export const INTAKE_BATCH_SIZE = 100;

/** How many leftovers or folders one queued step looks at. */
export const INTAKE_CHUNK_SIZE = 100;

/** How long the files of a pair must stay unchanged before an intake takes it, in milliseconds. */
export const QUIET_MS = 2000;

/** The most bytes (versions and sidecars) one append of a batch holds in memory, like a move's lock hold. */
const DEFAULT_MAX_BATCH_BYTES = 32 * 1024 * 1024;

/** What bounds the intake's batches besides their count. */
export interface IntakeTunables {
  /** The most bytes of version and sidecar files one append carries; a pair over it alone stays plain, unread. */
  readonly maxBatchBytes: number;
}

/** Folder levels below a root the walk reads: links are never followed, so only a very deep tree reaches it. */
const MAX_DEPTH = 64;

const decoder = new TextDecoder();

/** What a pass takes: every plain pair (`all`, the migration), or only pairs whose sidecar says `"source": "agent"` (the sweep). */
export type IntakeKind = 'all' | 'agent';

/** What the sweep saw of an agent pair when it selected it: the stamps of both files, the sidecar saying `"source": "agent"`. */
export interface AgentSeen {
  readonly versionMtime: number;
  readonly versionSize: number;
  readonly sidecarMtime: number;
  readonly sidecarSize: number;
}

/** A plain version file with its sidecar file, if it has one, and where it goes in an archive. */
export interface PlainPair {
  readonly versionPath: string;
  readonly sidecarPath: string | undefined;
  /** The version's entry name in its archive. */
  readonly entryName: string;
  /** The month of the version's own time, `YYYY-MM`. */
  readonly month: string;
  /**
   * Set by the sweep only (HK-47): the pair is taken as an agent's, so it is admitted only while its files still have these
   * stamps and its loaded sidecar still says agent. Left plain for a later pass otherwise.
   */
  readonly agentSeen?: AgentSeen;
}

/** A pair that a pass leaves for later, because its files changed less than `QUIET_MS` ago. */
export interface WaitingPair {
  readonly versionPath: string;
  /** At most `QUIET_MS`: a pair that is still not quiet is looked at again then. */
  readonly waitMs: number;
}

/** A plain file that an earlier pass staged and did not delete, or a sidecar whose version is gone: cleaned up when an archive holds it. */
export interface Leftover {
  readonly filePath: string;
  readonly month: string;
  /** The entry the file is a copy of. */
  readonly entryName: string;
  /** A staged name (deleted when equal to the entry) or a sidecar without its version (claimed first, then deleted when equal). */
  readonly kind: 'staged' | 'orphan';
}

/** What a walk of a root found. */
export interface IntakePlan {
  readonly root: string;
  /** The pairs to take, by month, in batches of `INTAKE_BATCH_SIZE` at most. */
  readonly batches: readonly (readonly PlainPair[])[];
  /** Every folder the walk read below the root, for pruning. */
  readonly folders: readonly string[];
  readonly waiting: readonly WaitingPair[];
  readonly leftovers: readonly Leftover[];
}

/** What a batch did: the version paths that are in an archive now and gone from their public names, and how many pairs stayed plain. */
export interface IntakeResult {
  readonly moved: readonly string[];
  readonly stayed: number;
}

/** What the intake works with. `fs` and `store` are the guarded ones. */
export interface IntakeDeps {
  readonly fs: HistoryFileSystem;
  readonly path: PlatformPath;
  readonly log: Log;
  readonly store: ArchiveStore;
  now(): number;
  /** Whether the intake has to stop: the store was disposed, or a shutdown drain is waiting. Asked before every step that writes. */
  stopped(): boolean;
  /** Overrides of the batch limits; the defaults apply to what is left out. */
  readonly tunables?: Partial<IntakeTunables>;
}

/** A pair with the sizes of its files, looked at before any bytes are read. */
interface MeasuredPair {
  readonly pair: PlainPair;
  readonly version: EntryStat;
  readonly sidecar: EntryStat | undefined;
  /** The bytes of both files. */
  readonly bytes: number;
}

/** A pair with the bytes read from disk. */
interface LoadedPair {
  readonly pair: PlainPair;
  readonly entry: PairEntry;
}

/** What `claim` finds at a public name. */
type Claimed = 'gone' | 'deleted' | 'parked';

/** Whether a pass takes a pair now (with what the sweep saw of an agent pair), leaves it alone, or looks at it again in `waitMs`. */
type Verdict = 'skip' | { readonly waitMs: number } | { readonly seen: AgentSeen | undefined };

/** What a claim made of a pair: archived and gone (`moved`), still plain (`stayed`), or its version file was gone (`gone`). */
type ClaimOutcome = 'moved' | 'stayed' | 'gone';

/** Whether `name` is a sidecar next to no version at all. A folder or link at the version's name is something else, left alone. */
function isOrphanSidecar(name: string, types: ReadonlyMap<string, string>): boolean {
  const versionName = versionNameOfSidecar(name);
  return versionName !== undefined && types.get(versionName) === undefined;
}

/** The text of a caught error, for the log. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The version or sidecar file name a staged name stands for (`<name>.<unique>.hk-tmp`), or undefined when `name` is not one. */
function stagedBase(name: string): string | undefined {
  if (!name.endsWith(TEMP_SUFFIX)) {
    return undefined;
  }
  const stem = name.slice(0, -TEMP_SUFFIX.length);
  const dot = stem.lastIndexOf('.');
  const base = dot <= 0 ? undefined : stem.slice(0, dot);
  return base !== undefined && parseVersionFileName(versionNameOfSidecar(base) ?? base) !== undefined ? base : undefined;
}

/** `pairs` grouped by month, oldest first, in batches of at most `INTAKE_BATCH_SIZE`. */
export function batchesOf(pairs: readonly PlainPair[]): PlainPair[][] {
  const months = byMonth(pairs);
  return [...months.keys()].sort().flatMap((month) => {
    const ofMonth = months.get(month) ?? [];
    return Array.from({ length: Math.ceil(ofMonth.length / INTAKE_BATCH_SIZE) }, (_, n) => ofMonth.slice(n * INTAKE_BATCH_SIZE, (n + 1) * INTAKE_BATCH_SIZE));
  });
}

/** `items` in groups whose bytes add up to at most `limit`, in order. An item over the limit on its own is a group of its own. */
function groupsByBytes(items: readonly MeasuredPair[], limit: number): MeasuredPair[][] {
  const groups: MeasuredPair[][] = [];
  let current: MeasuredPair[] = [];
  let bytes = 0;
  for (const item of items) {
    if (current.length > 0 && bytes + item.bytes > limit) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += item.bytes;
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

/** Whether the files with these stamps are the files the sweep selected. */
function sameAsSeen(seen: AgentSeen, version: EntryStat | undefined, sidecar: EntryStat | undefined): boolean {
  return (
    version !== undefined &&
    sidecar !== undefined &&
    version.mtime === seen.versionMtime &&
    version.size === seen.versionSize &&
    sidecar.mtime === seen.sidecarMtime &&
    sidecar.size === seen.sidecarSize
  );
}

/** Whether the sidecar bytes say the version is an agent's. */
function isAgentLabel(sidecarBytes: Uint8Array): boolean {
  const parsed = parseSidecar(decoder.decode(sidecarBytes));
  return parsed.ok && parsed.meta.source === 'agent';
}

/** `pair`, marked with what the sweep saw of it. */
function withSeen(pair: PlainPair, seen: AgentSeen | undefined): PlainPair {
  return seen === undefined ? pair : { ...pair, agentSeen: seen };
}

/** Moves plain pairs into archives. One instance per store; it keeps only which warnings it has said and when it first saw a file dated in the future. */
export class ArchiveIntake {
  private readonly warned = new Set<string>();
  /** The time this instance first saw each file whose mtime was ahead of the clock: such a file is quiet 2 s after that. */
  private readonly futureSeen = new Map<string, number>();

  private readonly maxBatchBytes: number;

  constructor(private readonly deps: IntakeDeps) {
    this.maxBatchBytes = deps.tunables?.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  }

  private get folderDeps(): FolderDeps {
    const { fs, path, log } = this.deps;
    return { fs, path, log };
  }

  /**
   * Walks `root` and sorts what it finds: the pairs to take (by month, in batches), the pairs to look at again later, and
   * the leftovers of earlier passes. Reads only; a top-level folder named like an archive is the history of a source
   * folder of that name and is not walked.
   */
  async collect(root: string, kind: IntakeKind): Promise<IntakePlan> {
    const { fs, path } = this.deps;
    const pairs: PlainPair[] = [];
    const folders: string[] = [];
    const waiting: WaitingPair[] = [];
    const leftovers: Leftover[] = [];
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH || this.deps.stopped()) {
        return;
      }
      const entries = await fs.readDirectory(dir);
      const types = new Map(entries);
      for (const [name, type] of entries) {
        // A drain waits for this walk, so a big folder is left at once, not looked at to the end.
        if (this.deps.stopped()) {
          return;
        }
        if (type === 'directory') {
          if (dir === root && parseArchiveFileName(name) !== undefined) {
            continue;
          }
          folders.push(path.join(dir, name));
          await visit(path.join(dir, name), depth + 1);
        } else if (type === 'file') {
          const leftover = this.leftoverAt(root, dir, name, types);
          if (leftover !== undefined) {
            leftovers.push(leftover);
            continue;
          }
          const pair = this.pairAt(root, dir, name, types);
          if (pair === undefined) {
            continue;
          }
          const verdict = await this.judge(pair, kind);
          if (verdict === 'skip') {
            continue;
          }
          if ('waitMs' in verdict) {
            waiting.push({ versionPath: pair.versionPath, waitMs: verdict.waitMs });
          } else {
            pairs.push(withSeen(pair, verdict.seen));
          }
        }
      }
    };
    await visit(root, 0);
    return { root, batches: batchesOf(pairs), folders, waiting, leftovers };
  }

  /**
   * The sweep's look at the pairs of the version files `versionPaths`, which are all in the folder `dir`: one listing of the
   * folder for all of them. `take` are the agent pairs quiet for `QUIET_MS`, `waiting` the agent pairs that aren't yet.
   */
  async checkFolder(root: string, dir: string, versionPaths: readonly string[]): Promise<{ readonly take: PlainPair[]; readonly waiting: WaitingPair[] }> {
    const { fs, path } = this.deps;
    const types = new Map(await fs.readDirectory(dir));
    const take: PlainPair[] = [];
    const waiting: WaitingPair[] = [];
    for (const versionPath of versionPaths) {
      if (this.deps.stopped()) {
        break;
      }
      const name = path.basename(versionPath);
      const pair = types.get(name) === 'file' ? this.pairAt(root, dir, name, types) : undefined;
      if (pair === undefined) {
        // Gone, or not a pair now: a file that comes at this path later is a new one, with its own first sight.
        this.forgetFuture(versionPath, versionPath + META_SUFFIX);
        continue;
      }
      const verdict = await this.judge(pair, 'agent');
      if (verdict === 'skip') {
        continue;
      }
      if ('waitMs' in verdict) {
        waiting.push({ versionPath, waitMs: verdict.waitMs });
      } else {
        take.push(withSeen(pair, verdict.seen));
      }
    }
    return { take, waiting };
  }

  /**
   * The paths of the version files that `folder`, a folder in `root` and everything below it hold, each once, whether the
   * version file or only its sidecar is there. Reads only. The depth limit is the walk's, counted from `root`: a folder
   * `MAX_DEPTH` levels below it is listed and nothing deeper. A top-level folder named like an archive is the history of a
   * source folder of that name and is not listed, as in `collect`.
   */
  async versionPathsUnder(root: string, folder: string): Promise<string[]> {
    const { fs, path } = this.deps;
    const found = new Set<string>();
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH || this.deps.stopped()) {
        return;
      }
      for (const [name, type] of await fs.readDirectory(dir)) {
        if (this.deps.stopped()) {
          return;
        }
        if (type === 'directory') {
          // A top-level folder named like an archive is a source folder's history, as `collect` leaves it.
          if (dir === root && parseArchiveFileName(name) !== undefined) {
            continue;
          }
          await visit(path.join(dir, name), depth + 1);
        } else if (type === 'file') {
          const versionName = versionNameOfSidecar(name) ?? name;
          if (!name.endsWith(TEMP_SUFFIX) && parseVersionFileName(versionName) !== undefined) {
            found.add(path.join(dir, versionName));
          }
        }
      }
    };
    // The root itself is level 0, as in `collect`.
    const relative = entryFolderOf(root, folder, path);
    const depth = relative === '' ? 0 : relative.split('/').length;
    if (depth === 1 && parseArchiveFileName(path.basename(folder)) !== undefined) {
      return [];
    }
    await visit(folder, depth);
    return [...found];
  }

  /** The pair a version file called `name` in `dir` makes with its sidecar, or undefined when it isn't a version name or its sidecar isn't a file. */
  private pairAt(root: string, dir: string, name: string, types: ReadonlyMap<string, string>): PlainPair | undefined {
    const { path } = this.deps;
    const parsed = parseVersionFileName(name);
    const sidecarType = types.get(name + META_SUFFIX);
    if (parsed === undefined || (sidecarType !== undefined && sidecarType !== 'file')) {
      return undefined;
    }
    return {
      versionPath: path.join(dir, name),
      sidecarPath: sidecarType === undefined ? undefined : path.join(dir, name + META_SUFFIX),
      entryName: joinEntry(entryFolderOf(root, dir, path), name),
      month: monthOf(parsed.timestamp),
    };
  }

  /** The leftover that the file `name` in `dir` is, if it is one: a staged name of a version or sidecar, or a sidecar next to no version. */
  private leftoverAt(root: string, dir: string, name: string, types: ReadonlyMap<string, string>): Leftover | undefined {
    const { path } = this.deps;
    const staged = stagedBase(name);
    const entryFile = staged ?? (isOrphanSidecar(name, types) ? name : undefined);
    const parsed = entryFile === undefined ? undefined : parseVersionFileName(versionNameOfSidecar(entryFile) ?? entryFile);
    if (entryFile === undefined || parsed === undefined) {
      return undefined;
    }
    return {
      filePath: path.join(dir, name),
      month: monthOf(parsed.timestamp),
      entryName: joinEntry(entryFolderOf(root, dir, path), entryFile),
      kind: staged === undefined ? 'orphan' : 'staged',
    };
  }

  /**
   * Whether the pass takes `pair` now: `take`, `skip`, or `waitMs` for an agent pair whose files changed less than
   * `QUIET_MS` ago. The sweep takes only agent pairs. The migration takes every pair, but one whose version or sidecar
   * changed in the last 2 s may still be written to, so it is left for a later run (an agent pair is also timed for the sweep).
   */
  private async judge(pair: PlainPair, kind: IntakeKind): Promise<Verdict> {
    const { fs } = this.deps;
    const { versionPath, sidecarPath } = pair;
    const version = await fs.stat(versionPath);
    const sidecar = sidecarPath === undefined ? undefined : await fs.stat(sidecarPath);
    if (version === undefined || (sidecarPath !== undefined && sidecar === undefined)) {
      this.forgetFuture(versionPath, sidecarPath);
      return 'skip';
    }
    const now = this.deps.now();
    // The migration doesn't wait for a file dated ahead of the clock: its time says nothing about a write in progress.
    const changed = (mtime: number): boolean => mtime + QUIET_MS > now && (kind === 'agent' || mtime <= now);
    const recent = changed(version.mtime) || (sidecar !== undefined && changed(sidecar.mtime));
    // The sidecar is read only when its answer matters: the sweep needs it, the migration only for a pair not quiet yet.
    const agent = sidecarPath !== undefined && sidecar !== undefined && (kind === 'agent' || recent) && (await this.isAgent(sidecarPath, sidecar.size));
    if (kind === 'agent' && !agent) {
      return 'skip';
    }
    const waitOf = (filePath: string, mtime: number): number => (kind === 'all' && mtime > now ? 0 : this.quietIn(filePath, mtime));
    const versionWait = waitOf(versionPath, version.mtime);
    const sidecarWait = sidecarPath === undefined || sidecar === undefined ? 0 : waitOf(sidecarPath, sidecar.mtime);
    const waitMs = Math.max(versionWait, sidecarWait);
    if (waitMs <= 0) {
      // Taken: the files go, and a file that comes at these paths later is a new one.
      this.forgetFuture(versionPath, sidecarPath);
      // The sweep takes an agent pair as it is now: the batch admits it only while it still is (HK-47).
      const seen =
        kind === 'agent' && sidecar !== undefined
          ? { versionMtime: version.mtime, versionSize: version.size, sidecarMtime: sidecar.mtime, sidecarSize: sidecar.size }
          : undefined;
      return { seen };
    }
    return agent ? { waitMs } : 'skip';
  }

  /** For a version file that is gone: forgets when this instance first saw it and its sidecar dated ahead of the clock. */
  forgetGone(versionPath: string): void {
    this.forgetFuture(versionPath, versionPath + META_SUFFIX);
  }

  /** Forgets when this instance first saw the files at `paths` dated ahead of the clock. */
  private forgetFuture(...paths: readonly (string | undefined)[]): void {
    paths.forEach((filePath) => filePath !== undefined && this.futureSeen.delete(filePath));
  }

  /**
   * How long until the file at `filePath`, last changed at `mtime`, has been quiet for `QUIET_MS`; at most `QUIET_MS`. A
   * file dated ahead of the clock counts as changed when this instance first saw it, so it can't wait for ever.
   */
  private quietIn(filePath: string, mtime: number): number {
    const now = this.deps.now();
    let changedAt = mtime;
    if (mtime > now) {
      changedAt = this.futureSeen.get(filePath) ?? now;
      this.futureSeen.set(filePath, changedAt);
    } else {
      this.futureSeen.delete(filePath);
    }
    return Math.min(QUIET_MS, changedAt + QUIET_MS - now);
  }

  /**
   * Whether the sidecar at `sidecarPath`, `size` bytes as the pass saw it, says the version is an agent's. A sidecar that
   * can't be read says no, and so does one over `MAX_SIDECAR_BYTES`, which is never read: the listing gives such a label
   * the default too (HK-38), so a project can't make a pass read and parse a huge file on every look.
   */
  private async isAgent(sidecarPath: string, size: number): Promise<boolean> {
    if (size > MAX_SIDECAR_BYTES) {
      return false;
    }
    try {
      // A file that grew since the stat is read no further than one byte past the limit, and is not parsed.
      const bytes = await this.deps.fs.readFileUpTo(sidecarPath, MAX_SIDECAR_BYTES + 1);
      return bytes.byteLength <= MAX_SIDECAR_BYTES && isAgentLabel(bytes);
    } catch {
      return false;
    }
  }

  /**
   * Deletes what earlier passes left behind, each only once it has been quiet for `QUIET_MS` and while an archive of its month holds an entry of that name with these
   * very bytes, under the lock of that archive: a staged copy of an archived file, or a sidecar whose version is gone.
   * Anything else stays where it is. A failure is logged for the file and does not stop the rest.
   */
  async removeLeftovers(root: string, leftovers: readonly Leftover[]): Promise<void> {
    const { fs, store } = this.deps;
    for (const leftover of leftovers) {
      if (this.deps.stopped()) {
        return;
      }
      try {
        const stat = await fs.stat(leftover.filePath);
        // Quiet for 2 s first: a sidecar may be written just before its version, and a fresh file of the staged name may be
        // another writer's. A file dated ahead of the clock isn't quiet.
        if (stat?.type !== 'file' || this.deps.now() - stat.mtime < QUIET_MS) {
          continue;
        }
        // Read no further than the stat measured: a file that changed size since then is no leftover of a pass, and stays.
        const bytes = await readMeasured(fs, leftover.filePath, stat.size);
        if (bytes === undefined) {
          continue;
        }
        // Under the lock of the part that holds the entry: claims run only under it, so a file that equals the entry and
        // isn't staged by a pass running now is a leftover, however young. Anything else stays where it is.
        await store.actOnHeldEntry(root, leftover.month, leftover.entryName, bytes, async () => {
          if (leftover.kind === 'staged') {
            await fs.deleteFile(leftover.filePath);
          } else {
            await this.claim(leftover.filePath, bytes);
          }
        });
      } catch (error) {
        this.deps.log.debug(`Couldn't clean up ${leftover.filePath}: ${messageOf(error)}`);
      }
    }
  }

  /**
   * Puts one batch of pairs of one month into its archive and removes the plain files it archived, all in the hold of the
   * archive that holds them. A pair whose name the archive holds with other bytes stays plain, with one warning. A failure
   * on one pair is logged and the rest go on. A pair whose version file is gone by its claim (an agent deleted its
   * checkpoint) takes the entries this pass wrote for it out of the archive again; one that was archived before stays.
   *
   * The files are measured first and the batch is split by bytes (versions and sidecars) as well as by count: each append
   * holds at most `maxBatchBytes` in memory, and a pair over that alone stays plain without its bytes read (HK-37). A pair
   * the sweep took as an agent's is admitted only while its files and its sidecar's provenance are as the sweep saw them
   * (HK-47); otherwise it stays plain for a later pass.
   */
  async runBatch(root: string, batch: readonly PlainPair[]): Promise<IntakeResult> {
    // Sizes first: nothing is read before it is known that it fits, and a pair over the budget alone is never read (HK-37).
    const measured: MeasuredPair[] = [];
    let stayed = 0;
    for (const pair of batch) {
      const found = this.deps.stopped() ? undefined : await this.measure(pair);
      if (found === undefined) {
        continue;
      }
      if (found.bytes > this.maxBatchBytes) {
        this.deps.log.debug(`Left ${pair.versionPath} plain: its files are ${found.bytes} bytes, over the ${this.maxBatchBytes} an archive write holds at once.`);
        stayed += 1;
      } else {
        measured.push(found);
      }
    }
    const moved: string[] = [];
    for (const group of groupsByBytes(measured, this.maxBatchBytes)) {
      const done = await this.runGroup(root, group);
      pushAll(moved, done.moved);
      stayed += done.stayed;
    }
    return { moved, stayed };
  }

  /** `runBatch` for pairs of one month whose files, together, fit the byte budget: one append, and the claims in its hold. */
  private async runGroup(root: string, group: readonly MeasuredPair[]): Promise<IntakeResult> {
    const loaded: LoadedPair[] = [];
    for (const item of group) {
      const found = this.deps.stopped() ? undefined : await this.load(item);
      if (found !== undefined) {
        loaded.push(found);
      }
    }
    const [first] = loaded;
    if (first === undefined) {
      return { moved: [], stayed: 0 };
    }
    const byName = new Map(loaded.map((item) => [item.entry.name, item]));
    const settled = new Set<string>();
    const moved: string[] = [];
    let stayed = 0;
    // The store asks again for a pair after a conflict only when its claim left entries to take out (a pair it claimed is
    // not offered twice), and such a pair is gone again: it is counted once, and its entries are named again.
    const claim: PairClaimer = async (held: readonly HeldPair[]) => {
      const remove: AppendedEntry[] = [];
      for (const { pair: entry, appended } of held) {
        const item = byName.get(entry.name);
        if (item === undefined || this.deps.stopped()) {
          continue;
        }
        settled.add(entry.name);
        const outcome = await this.tryClaimPair(item);
        if (outcome === 'moved') {
          moved.push(item.pair.versionPath);
        } else if (outcome === 'stayed') {
          stayed += 1;
        } else if (appended) {
          pushAll(remove, appendedEntriesOf(entry));
        }
      }
      return remove;
    };
    const results = await this.deps.store.appendPairs(
      root,
      first.pair.month,
      loaded.map((item) => item.entry),
      { claim, stopped: () => this.deps.stopped() },
    );
    for (const item of loaded) {
      if (settled.has(item.entry.name)) {
        continue;
      }
      if (results.get(item.entry.name)?.outcome === 'differs') {
        this.warnOnce(`differs ${item.pair.versionPath}`, () => this.deps.log.warn(`Left ${item.pair.versionPath} where it is: an archive holds another version under its name.`));
      }
      stayed += 1;
    }
    return { moved, stayed };
  }

  /**
   * The sizes of a pair's files, read without their bytes. Undefined when a file is gone or can't be looked at, or when the
   * sweep selected the pair and its files are not what it saw (HK-47): the pair is left for a later pass.
   */
  private async measure(pair: PlainPair): Promise<MeasuredPair | undefined> {
    const { fs } = this.deps;
    try {
      const version = await fs.stat(pair.versionPath);
      const sidecar = pair.sidecarPath === undefined ? undefined : await fs.stat(pair.sidecarPath);
      if (version?.type !== 'file' || (pair.sidecarPath !== undefined && sidecar?.type !== 'file')) {
        return undefined;
      }
      if (pair.agentSeen !== undefined && !sameAsSeen(pair.agentSeen, version, sidecar)) {
        this.deps.log.debug(`Skipped ${pair.versionPath}: it changed since the sweep selected it.`);
        return undefined;
      }
      return { pair, version, sidecar, bytes: version.size + (sidecar?.size ?? 0) };
    } catch (error) {
      this.deps.log.debug(`Skipped ${pair.versionPath}: ${messageOf(error)}`);
      return undefined;
    }
  }

  /**
   * The bytes of a measured pair, or undefined when a file is gone or can't be read, when a file is not the size it was
   * measured at, or (a sweep pair) is no longer the agent pair that was selected: the pair is left for the next pass. The
   * pair was grouped by its measured sizes, so each file is read up to that size and one byte more, never whole: one that
   * grew since can't take more of the batch budget than that byte (HK-37).
   */
  private async load({ pair, version, sidecar: sidecarStat }: MeasuredPair): Promise<LoadedPair | undefined> {
    const { fs } = this.deps;
    try {
      const data = await fs.readFileUpTo(pair.versionPath, version.size + 1);
      const sidecar = pair.sidecarPath === undefined ? undefined : await fs.readFileUpTo(pair.sidecarPath, (sidecarStat?.size ?? 0) + 1);
      if (data.byteLength !== version.size || (sidecar !== undefined && sidecar.byteLength !== sidecarStat?.size)) {
        this.deps.log.debug(`Skipped ${pair.versionPath}: its size changed since it was measured.`);
        return undefined;
      }
      if (pair.agentSeen !== undefined && !(await this.stillAgentPair(pair, pair.agentSeen, sidecar))) {
        this.deps.log.debug(`Skipped ${pair.versionPath}: it is no longer the agent pair the sweep selected.`);
        return undefined;
      }
      return { pair, entry: { name: pair.entryName, data, sidecar, mtimeMs: version.mtime } };
    } catch (error) {
      this.deps.log.debug(`Skipped ${pair.versionPath}: ${messageOf(error)}`);
      return undefined;
    }
  }

  /**
   * Whether the pair is still what the sweep selected, now that its bytes are read: the sidecar read says agent, and the
   * files have the stamps they had. A change between the first look and the read shows in the stamps taken after the read.
   */
  private async stillAgentPair(pair: PlainPair, seen: AgentSeen, sidecarBytes: Uint8Array | undefined): Promise<boolean> {
    if (sidecarBytes === undefined || pair.sidecarPath === undefined || !isAgentLabel(sidecarBytes)) {
      return false;
    }
    const version = await this.deps.fs.stat(pair.versionPath);
    const sidecar = await this.deps.fs.stat(pair.sidecarPath);
    return sameAsSeen(seen, version, sidecar);
  }

  /** `claimPair`, with a failure logged: the pair then stays plain. */
  private async tryClaimPair(item: LoadedPair): Promise<ClaimOutcome> {
    try {
      return await this.claimPair(item);
    } catch (error) {
      this.deps.log.warn(`Couldn't move ${item.pair.versionPath} into archives: ${messageOf(error)}`);
      return 'stayed';
    }
  }

  /**
   * Removes the plain files of a pair whose bytes an archive holds: the version first, then its sidecar. `gone` when the
   * version file was gone (the sidecar is left alone), `moved` when the version is in an archive and gone from its public
   * name, `stayed` when something else was parked at the version's name. A sidecar that is gone or parked changes nothing
   * for the entries: the archive keeps the label of the version it keeps.
   */
  private async claimPair(item: LoadedPair): Promise<ClaimOutcome> {
    const { entry, pair } = item;
    const version = await this.claim(pair.versionPath, entry.data);
    if (version === 'gone') {
      return 'gone';
    }
    if (pair.sidecarPath !== undefined && entry.sidecar !== undefined) {
      await this.claim(pair.sidecarPath, entry.sidecar);
    }
    return version === 'deleted' ? 'moved' : 'stayed';
  }

  /**
   * Takes the file at `publicPath` by renaming it, without overwrite, to a staged name that only this call uses. What is
   * at the staged name can't be replaced by anyone else, so the check and the delete work on it: the bytes `expected` are
   * deleted; anything else (a foreign file that took the name since the read) is parked there with a warning that names
   * both paths. Nothing is ever renamed back onto the public name: on the host a no-overwrite rename checks first and
   * renames after, so a file that arrives in between would be lost. `gone` when nothing was there to take.
   */
  private async claim(publicPath: string, expected: Uint8Array): Promise<Claimed> {
    const { fs, path } = this.deps;
    const staged = path.join(path.dirname(publicPath), tempFileName(path.basename(publicPath), randomBytes(4).toString('hex')));
    try {
      await fs.rename(publicPath, staged, false);
    } catch (error) {
      if ((await listedAt(this.folderDeps, publicPath)) === undefined) {
        return 'gone';
      }
      throw error;
    }
    if (await this.holds(staged, expected)) {
      try {
        await fs.deleteFile(staged);
      } catch (error) {
        // The public name is free and the archive holds the bytes: the staged file is a leftover, cleaned up an hour on.
        this.deps.log.debug(`Couldn't delete ${staged}: ${messageOf(error)}`);
      }
      return 'deleted';
    }
    this.deps.log.warn(`Kept ${staged}: it isn't the version that was moved into an archive from ${publicPath}.`);
    return 'parked';
  }

  /** Whether the file at `filePath` holds exactly `bytes`; false when it can't be read. */
  private async holds(filePath: string, bytes: Uint8Array): Promise<boolean> {
    try {
      return await fileHolds(this.deps.fs, filePath, bytes);
    } catch {
      return false;
    }
  }

  /**
   * Deletes each of `folders` that is empty, and each parent that the delete empties, never `root`. The delete refuses a
   * folder that holds anything, so one that gained a file meanwhile stays. Stops when the intake has to.
   */
  async prune(root: string, folders: readonly string[]): Promise<void> {
    for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
      if (this.deps.stopped()) {
        return;
      }
      await removeEmptyFolders(this.folderDeps, folder, root);
    }
  }

  private warnOnce(key: string, warn: () => void): void {
    if (!this.warned.has(key)) {
      this.warned.add(key);
      warn();
    }
  }
}

/** The entry `name` holding `data`, as the archive will describe it. */
function describe(name: string, data: Uint8Array): AppendedEntry {
  return { name, size: data.byteLength, crc32: crc32(data) };
}

/** The entries an append of `entry` wrote: the version, and its sidecar when it has one. */
function appendedEntriesOf(entry: PairEntry): AppendedEntry[] {
  return [describe(entry.name, entry.data), ...(entry.sidecar === undefined ? [] : [describe(entry.name + META_SUFFIX, entry.sidecar)])];
}
