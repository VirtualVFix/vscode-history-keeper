// Shared pieces of the intake tests (migration, the sweep, the content fallback): a fresh core on the same disk, a hook
// right before the claim of a plain version, the host's check-then-replace rename (HK-06), and looks at temp files and
// warnings. Not a test file.
import * as path from 'node:path';
import { lockPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import { until, type ZipItem } from '../archive/lockTestKit';
import type { ArchiveCall } from './fakeArchiveFiles';
import type { FakeFileSystem, FsCall } from './fakeFileSystem';
import { harness, type ArchiveHarness, type ArchiveOptions, type HarnessOptions } from './helpers';

/** A harness with archives on. */
export function archived(options: HarnessOptions = {}, archive: ArchiveOptions = {}): ArchiveHarness {
  return harness({ ...options, archive });
}

/**
 * A second core on the disk of `h`, as after a reload: new caches, a new archive port on the same files, the same
 * settings and projects. What the first core did is on the disk, nothing else carries over.
 */
export function freshCore(h: ArchiveHarness, archive: ArchiveOptions = {}): ArchiveHarness {
  return harness({ fs: h.fs, settings: h.settings, projects: h.projects, now: h.now, archive });
}

/** Writes a plain version, and its sidecar when `sidecar` is given, as another program would. */
export function writePlain(h: ArchiveHarness, versionPath: string, text: string | Uint8Array, sidecar?: string, mtime?: number): void {
  if (sidecar !== undefined) {
    h.fs.writeOutside(versionPath + '.meta.json', sidecar, mtime);
  }
  h.fs.writeOutside(versionPath, text, mtime);
}

/** Whether `name` is a staged name of `publicPath`: `<its name>.<unique>.hk-tmp` in its folder, the unique part without dots. */
export function isStagedNameOf(publicPath: string, candidate: string | undefined): boolean {
  if (candidate === undefined || path.posix.dirname(candidate) !== path.posix.dirname(publicPath)) {
    return false;
  }
  const base = path.posix.basename(publicPath);
  const name = path.posix.basename(candidate);
  return name.startsWith(base + '.') && name.endsWith(TEMP_SUFFIX) && !name.slice(base.length + 1, -TEMP_SUFFIX.length).includes('.');
}

/** Whether a call renames `publicPath` to one of its staged names: the claim. */
export function isClaimOf(publicPath: string): (call: FsCall | ArchiveCall) => boolean {
  return (call) => call.op === 'rename' && call.path === publicPath && isStagedNameOf(publicPath, call.to);
}

/** Whether the hook armed by `beforeClaim` ran. */
export interface ClaimHook {
  ran: boolean;
}

/**
 * Runs `action` once, right before the first claim of any of `publicPaths` (a rename of it to a staged name), through
 * whichever port the claim takes, with the public path being claimed. The claim then runs on the disk as `action` left it.
 */
export function beforeClaim(h: ArchiveHarness, publicPaths: readonly string[], action: (claimedPath: string) => void): ClaimHook {
  const hook: ClaimHook = { ran: false };
  let claimed = '';
  const matches = (call: FsCall | ArchiveCall): boolean => {
    const hit = !hook.ran && publicPaths.some((publicPath) => isClaimOf(publicPath)(call));
    if (hit) {
      claimed = call.path;
    }
    return hit;
  };
  const fire = (): void => {
    hook.ran = true;
    action(claimed);
  };
  h.fs.onNext('rename', matches, fire);
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (matches(call)) {
      fire();
    }
    await previous?.(call);
  };
  return hook;
}

/** A gate on the folder looks of one folder: `held` counts the looks that wait at it, `open` lets them all go. */
export interface FolderGate {
  readonly held: () => number;
  open(): void;
}

/**
 * Makes every `readDirectory` of `folder` wait until the gate opens, as a slow disk or a busy network share would. Other
 * folders are read at once.
 */
export function gateFolderLooks(fs: FakeFileSystem, folder: string): FolderGate {
  const original = fs.readDirectory.bind(fs);
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  fs.readDirectory = async (folderPath: string) => {
    if (folderPath === folder) {
      held += 1;
      await opened;
    }
    return original(folderPath);
  };
  return { held: () => held, open: () => release() };
}

/** A hold on the first lock taken of one archive: `reached` says whether a writer got there, `release` lets it go on. */
export interface LockHold {
  readonly reached: () => boolean;
  release(): void;
}

/**
 * Makes the first attempt to take the lock of `archivePath` (the create of its lock file) wait until `release`, so the
 * work that takes it stays in progress for as long as a test needs.
 */
export function holdFirstLock(h: ArchiveHarness, archivePath: string): LockHold {
  const lockPath = lockPathOf(archivePath);
  let reached = false;
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (!reached && call.op === 'createExclusive' && call.path === lockPath) {
      reached = true;
      await released;
    }
    await previous?.(call);
  };
  return { reached: () => reached, release: () => release() };
}

/** Whether the replace armed by `replaceDuringHold` ran. */
export interface Replacement {
  readonly ran: () => boolean;
}

/**
 * Has another program (no lock) replace the archive at `archivePath` with a new file holding `items`, during a hold of the
 * store: at the first stamp of the archive's path after the store's first `after` call on it (`write`: after the append's
 * bytes went in; `openWrite`: after the hold opened it), which is before the hold's own check that the path still leads to
 * its file. The new file comes in by a rename, so the store's open handle is on the old one. When `failOpens` is set, that
 * many later opens of the archive for writing fail with EBUSY, as a file another program keeps open does on Windows.
 * `onReplace` runs right after the new file is in place, for what else happens at that moment.
 */
export function replaceDuringHold(
  h: ArchiveHarness,
  archivePath: string,
  items: readonly ZipItem[],
  after: 'write' | 'openWrite',
  failOpens = 0,
  onReplace?: () => void,
): Replacement {
  let armed = false;
  let ran = false;
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (!ran && call.path === archivePath) {
      if (call.op === after) {
        armed = true;
      } else if (armed && call.op === 'stamp') {
        ran = true;
        const replacement = `${archivePath}.replacement`;
        h.archive.plant(replacement, items);
        await h.archive.files.rename(replacement, archivePath);
        onReplace?.();
        for (let i = 0; i < failOpens; i += 1) {
          const busy = Object.assign(new Error(`EBUSY: resource busy or locked, open '${archivePath}'`), { code: 'EBUSY' });
          h.archive.files.failNext('openWrite', archivePath, new ArchiveError('io', archivePath, busy.message, busy));
        }
      }
    }
    await previous?.(call);
  };
  return { ran: () => ran };
}

/** Moves the fake timers forward in steps of `stepMs` until `end`, so work a timer starts can arm the next one. */
export async function advanceInSteps(h: ArchiveHarness, end: number, stepMs: number): Promise<void> {
  for (let time = h.now + stepMs; time < end; time += stepMs) {
    await h.timers.advanceTo(time);
    await settleLonger();
  }
  await h.timers.advanceTo(end);
  await settleLonger();
}

/**
 * Lets queued work run until `done` holds or `maxMs` of real time pass, without moving the fake clock. Work that waits on
 * the thread pool (an archive read inflates there) can outlast `settleLonger`'s fixed turns under load late in a long run.
 */
export async function settleUntil(done: () => boolean, maxMs: number): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (!done() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Lets queued work run further than one `settle`: an intake runs several queue tasks one after the other. */
export async function settleLonger(turns = 50): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Runs between the check of a host-like no-overwrite rename and the rename itself. */
export type RenameGap = (from: string, to: string) => void;

/**
 * Makes the fake's no-overwrite rename behave like VS Code's disk provider: it checks that the target is free, then
 * renames with replace. `gap` runs between the two, so whatever it puts at the target is replaced and lost. A taken
 * target still goes through the fake's own no-overwrite rename, which rejects with EEXIST. Renames with overwrite are
 * unchanged.
 */
export function renameLikeHost(fs: FakeFileSystem, gap: RenameGap): void {
  const fakeRename = fs.rename.bind(fs);
  fs.rename = async (from: string, to: string, overwrite?: boolean): Promise<void> => {
    if (overwrite !== false || fs.isFile(to) || fs.isFolder(to)) {
      return fakeRename(from, to, overwrite);
    }
    gap(from, to);
    return fakeRename(from, to, true);
  };
}

/** The staged names of `publicPath` that hold a file now. */
export function stagedFilesOf(h: ArchiveHarness, publicPath: string): string[] {
  return h.fs.filePaths(path.posix.dirname(publicPath)).filter((filePath) => isStagedNameOf(publicPath, filePath));
}

/** Every file under `folder` whose name holds the temp suffix. */
export function tempFilesIn(h: ArchiveHarness, folder: string): string[] {
  return h.fs.filePaths(folder).filter((filePath) => filePath.includes(TEMP_SUFFIX));
}

/** Every file under `folder` without the temp suffix in its name. */
export function filesWithoutTemp(h: ArchiveHarness, folder: string): string[] {
  return h.fs.filePaths(folder).filter((filePath) => !filePath.includes(TEMP_SUFFIX));
}

/** The paths of the files that hold exactly `text`. */
export function filesHolding(h: ArchiveHarness, text: string): string[] {
  return h.fs.filePaths().filter((filePath) => h.fs.text(filePath) === text);
}

/**
 * The warnings that name both `parkedPath` and `publicPath`. The parked name starts with the public one, so the public
 * path must also appear apart from the parked path.
 */
export function parkWarnings(h: ArchiveHarness, parkedPath: string, publicPath: string): string[] {
  return h.log.warnings.filter((message) => message.includes(parkedPath) && message.split(parkedPath).join('').includes(publicPath));
}

/** The info, warning and error lines that name `somePath`. */
export function linesNaming(h: ArchiveHarness, somePath: string): string[] {
  return [...h.log.infos, ...h.log.warnings, ...h.log.errors].filter((line) => line.includes(somePath));
}

/** The renames and links, through either port, that put something at `publicPath`. */
export function renamesOnto(h: ArchiveHarness, publicPath: string): string[] {
  const viaFs = h.fs.callsOf('rename').filter((call) => call.to === publicPath);
  const viaArchive = h.archive.files.callsOf('rename', 'link').filter((call) => call.to === publicPath);
  return [...viaFs, ...viaArchive].map((call) => `${call.op} ${call.path} -> ${call.to ?? ''}`);
}

/** The names of an archive's live entries, sorted; empty when there is no archive. */
export async function sortedNames(h: ArchiveHarness, archivePath: string): Promise<string[]> {
  return [...((await h.archive.names(archivePath)) ?? [])].sort();
}

/** Yields until `condition` holds, for work a fake timer started; fails naming `what` when it never does. */
export async function waitFor(condition: () => boolean, what: string): Promise<void> {
  await until(condition, what, 2000);
}
