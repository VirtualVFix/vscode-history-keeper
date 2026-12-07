// Shared builders for the storage unit tests: projects, local times, versions, and a `HistoryCore` over the fake disk.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { HistoryChange } from '../../../src/contracts';
import { HistoryCore, type StoreSettings } from '../../../src/core/storage/historyCore';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import { DEFAULT_SETTINGS, type ProjectInfo, type Version, type VersionKind } from '../../../src/model';
import { FakeFileSystem, RecordingLog, type FsCall } from './fakeFileSystem';
import { FakeTimers } from './fakeTimers';

export { utf8 } from './fakeFileSystem';

/** The first open project of the harness. */
export const ALPHA: ProjectInfo = { name: 'alpha', root: '/w/alpha' };
/** The second open project of the harness. */
export const BETA: ProjectInfo = { name: 'beta', root: '/w/beta' };

// Computed once with
// node -e "console.log(require('crypto').createHash('sha1').update(INPUT, 'utf8').digest('hex').slice(0, 8))"
/** `rootHash('/w/alpha')`. */
export const ALPHA_HASH = 'afcf74e2';
/** `rootHash('/w/beta')`. */
export const BETA_HASH = '64277688';

/** The home folder the harness gives the core, for `~` in `storage.folder`. */
export const HOME = '/home/u';
/** What `<globalStorageUri>/history` stands for in the tests. */
export const FALLBACK = '/gs/history';
/** A storage folder set by the user. */
export const DATA = '/data';

/** One second, in milliseconds. */
export const SECOND = 1000;
/** One day, in milliseconds. */
export const DAY = 24 * 60 * 60 * SECOND;

/** Milliseconds of a local date and time. Month is 1-12. Built from local parts, so tests don't depend on the zone. */
export function localTime(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

/** The 14-digit timestamp of these local parts, written out without going through the code under test. */
export function stamp(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${String(year).padStart(4, '0')}${two(month)}${two(day)}${two(hour)}${two(minute)}${two(second)}`;
}

/** The fixed "now" of the core tests: 2026-12-04 12:00:00 local time. */
export const NOW = localTime(2026, 12, 4, 12, 0, 0);
export const NOW_STAMP = '20261204120000';

/** A version for the pure rule tests. */
export function version(versionPath: string, time: number, kind: VersionKind = 'save', note?: string): Version {
  return {
    sourcePath: '/w/alpha/src/main.ts',
    versionPath,
    timestamp: '00000000000000',
    time,
    kind,
    ...(note === undefined ? {} : { note }),
  };
}

/** The settings `HistoryCore` reads, from the defaults. */
export function defaultStoreSettings(): StoreSettings {
  const { storageMode, storageFolder, daysLimit, maxVersionsPerFile, maxFileSizeMB, mergeWindow, skipUnchanged, enabled, exclude } = DEFAULT_SETTINGS;
  return { storageMode, storageFolder, daysLimit, maxVersionsPerFile, maxFileSizeMB, mergeWindow, skipUnchanged, enabled, exclude };
}

/** A `HistoryCore` over the fake disk, with everything it reads kept in fields a test can change between calls. */
export interface Harness {
  readonly core: HistoryCore;
  readonly fs: FakeFileSystem;
  readonly log: RecordingLog;
  /** Every change the core reported, in order. */
  readonly changes: HistoryChange[];
  /** Read by the core on every call. */
  settings: StoreSettings;
  /** Read by the core on every call. */
  projects: ProjectInfo[];
  /** What the core's clock returns. */
  now: number;
  /** The core's timers. Only `timers.advanceTo` runs them, so a version window ends only when a test says so. */
  readonly timers: FakeTimers;
}

/** What `harness` starts with. */
export interface HarnessOptions {
  readonly settings?: Partial<StoreSettings>;
  readonly projects?: readonly ProjectInfo[];
  readonly now?: number;
  /** A disk seeded before the core is built. */
  readonly fs?: FakeFileSystem;
  /** Where the core keeps the record of a storage move that stopped part way. Omitted: only in memory. */
  readonly moveJournal?: MoveJournalPort;
}

/**
 * Builds a `HistoryCore` with posix paths, home `/home/u`, fallback folder `/gs/history`, projects alpha and beta,
 * the default settings with `mergeWindow` 0 (every save is written at once, as the tests written before the version
 * window expect; a window test sets its own), fake timers and the clock at `NOW`. Call it inside a test, not in a
 * hook, so each test fails on its own.
 */
export function harness(options: HarnessOptions = {}): Harness {
  const fs = options.fs ?? new FakeFileSystem();
  const log = new RecordingLog();
  const changes: HistoryChange[] = [];
  const state = {
    settings: { ...defaultStoreSettings(), mergeWindow: 0, ...options.settings },
    projects: [...(options.projects ?? [ALPHA, BETA])],
    now: options.now ?? NOW,
  };
  const timers = new FakeTimers(state);
  const core = new HistoryCore({
    fs,
    path: path.posix,
    projects: () => state.projects,
    settings: () => state.settings,
    home: HOME,
    fallbackFolder: FALLBACK,
    now: () => state.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log,
    notify: (change) => changes.push(change),
    ...(options.moveJournal === undefined ? {} : { moveJournal: options.moveJournal }),
  });
  return Object.assign(state, { core, fs, log, changes, timers });
}

/** The successful outcome of a save, or a failed assertion. */
export function savedVersion(outcome: Awaited<ReturnType<HistoryCore['saveVersion']>>): Extract<typeof outcome, { saved: true }> {
  assert.ok(outcome.saved, `expected a saved version, got ${outcome.saved ? '' : outcome.reason}`);
  return outcome;
}

/** A value without its undefined fields, for deep comparisons that treat an absent field and an undefined one alike. */
export function plain<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** The sidecar text for these fields. */
export function sidecarText(meta: Record<string, unknown>): string {
  return JSON.stringify(meta, null, 2) + '\n';
}

/** The paths of these versions, in order. */
export function pathsOf(versions: readonly Version[]): string[] {
  return versions.map((v) => v.versionPath);
}

/**
 * Accepts the staged write of a move's copy fallback for `destination`: `<name>.<unique>.hk-tmp` in the same folder. The
 * copy lands there before it is renamed into place, so failing this write fails the copy with nothing at `destination`.
 * The unique part has no dots, so a staged sidecar (`<name>.meta.json.<unique>.hk-tmp`) doesn't match.
 */
export function isStagedCopyOf(destination: string): (call: FsCall) => boolean {
  const folder = path.posix.dirname(destination);
  const escaped = path.posix.basename(destination).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stagedName = new RegExp(`^${escaped}\\.[A-Za-z0-9-]+${TEMP_SUFFIX.replace(/\./g, '\\.')}$`);
  return (call) => path.posix.dirname(call.path) === folder && stagedName.test(path.posix.basename(call.path));
}
