// The scenes the storage size limit tests share (`historyKeeper.storage.maxSizeMB` and `storage.trimOrder`): a fresh
// storage root in a temp folder that only the test writes, seeded through the store with versions of random bytes (so
// a month archive can't shrink them), the bytes that root holds on disk, and a recorder for `store.onDidTrim`.
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { extensions, workspace } from 'vscode';
import { CONFIG_SECTION, EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi, HistoryStore, StorageTrim } from '../../../src/contracts';
import { parseArchiveFileName } from '../../../src/core/archive/names';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { commandFile, uniqueName, userSetting, writeToTempFolder } from '../commands/helpers';
import { type Cleanup, waitFor } from '../hooks/helpers';
import { archiveFilesIn, logMark, storeIdleOnce, storeLogLinesSince } from './archiveHelpers';

/** The extension's api, activated: the storage test hooks are under `api.test.storage`. */
export async function extensionApi(): Promise<HistoryKeeperApi> {
  const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  return extension.activate();
}

/**
 * Marks the log now and gives back what a "no size trim had run" message shows: the store's lines since the mark (the
 * size check's debug lines are there), then section B's since the mark, then section B's whole log.
 */
export async function trimLogFromNow(hooks: HooksTestHooks): Promise<() => string> {
  const api = await extensionApi();
  const mark = logMark(api);
  return () => `store and hooks lines since the scene began: ${JSON.stringify(storeLogLinesSince(api, mark))}; hooks log: ${JSON.stringify(hooks.logged)}`;
}

/**
 * Waits until the size check a save scheduled has run: section B idle, then the storage test hook `idle()`
 * (`store.whenIdle()`), which waits for the tracked size check and the trim it queued. A save resolves before its size
 * check runs, so a test that asserts a trim, or its absence, after a save waits here first.
 */
export async function untilSizeChecked(hooks: HooksTestHooks): Promise<void> {
  await hooks.idle();
  await storeIdleOnce(await extensionApi());
}

/** The small limit the tests set: 0.05 MB, about 51 KB. */
export const LIMIT_MB = 0.05;
/** `LIMIT_MB` in bytes, as the store counts a MB (1024 * 1024 bytes). */
export const LIMIT_BYTES = LIMIT_MB * 1024 * 1024;
/** The size of each seeded version: eight of them are over `LIMIT_BYTES`, six are under it. */
export const VERSION_BYTES = 8192;

/** `bytes` random bytes: deflate can't make them smaller, so a version takes about its own size in an archive. */
export function randomContent(bytes = VERSION_BYTES): Uint8Array {
  return new Uint8Array(randomBytes(bytes));
}

/** Matches a version file name (`<name>_<yyyyMMddHHmmss><ext>`) and its sidecar (`...<ext>.meta.json`). */
const VERSION_NAME = /_\d{14}/;

/**
 * The bytes the history in `root` takes on disk: every month archive, every plain version file and every sidecar, by
 * their file sizes. `project.json`, locks and other files don't count. 0 when `root` is missing.
 */
export function historyBytesOnDisk(root: string): number {
  if (!fs.existsSync(root)) {
    return 0;
  }
  let total = 0;
  const walk = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = nodePath.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (parseArchiveFileName(entry.name) !== undefined || VERSION_NAME.test(entry.name))) {
        total += fs.statSync(full).size;
      }
    }
  };
  walk(root);
  return total;
}

/** The summed file sizes of the month archives directly in `root`. */
export function archiveBytes(root: string): number {
  return archiveFilesIn(root).reduce((sum, archivePath) => sum + fs.statSync(archivePath).size, 0);
}

/** Records every `store.onDidTrim` until clean-up. */
export function recordTrims(cleanup: Cleanup, store: HistoryStore): StorageTrim[] {
  const trims: StorageTrim[] = [];
  const subscription = store.onDidTrim((trim) => trims.push(trim));
  cleanup.defer(() => subscription.dispose());
  return trims;
}

/** Waits until `trims` holds at least `count` trims. */
export async function waitForTrims(trims: readonly StorageTrim[], count: number, what = `${count} size trim(s)`): Promise<void> {
  await waitFor(() => trims.length >= count, what, 10000);
}

/** The three source files of a trim scene. */
export type SceneFile = 'a' | 'b' | 'c';

/**
 * The versions a trim scene seeds, oldest first: the file and how many seconds before the scene's start. The first
 * versions: `a` at 900 s, `b` at 850 s, `c` at 650 s. The newest versions: `a` at 800 s, `b` at 600 s, `c` at 500 s.
 */
const LAYOUT: readonly (readonly [SceneFile, number])[] = [
  ['a', 900],
  ['b', 850],
  ['a', 800],
  ['b', 700],
  ['c', 650],
  ['b', 600],
  ['c', 550],
  ['c', 500],
];

/** How long before the scene's start the trigger version of `a` is dated: older than every seeded version. */
export const TRIGGER_SECONDS_AGO = 1000;

/** A seeded storage root and what it holds. */
export interface TrimScene {
  /** The storage root of alpha in the temp folder. */
  readonly root: string;
  readonly sources: Readonly<Record<SceneFile, string>>;
  /** The seeded versions, oldest first, with the file each belongs to. */
  readonly seeded: readonly { readonly file: SceneFile; readonly version: Version }[];
  /** The scene's start, on a whole second, in milliseconds. */
  readonly start: number;
}

/**
 * Fails unless `storage.archive` is `monthly`, its default, so the scene's versions go into month archives. The tests
 * don't set it: a change back to `monthly` starts a migration over every root of the window.
 */
export function assertArchivesOn(): void {
  assert.equal(workspace.getConfiguration(CONFIG_SECTION).get('storage.archive'), 'monthly', 'setup: storage.archive is not monthly');
}

/**
 * Makes the store write in `folder` mode in a fresh temp folder (no setting changes, so no storage switch question),
 * with changes on disk not captured, then seeds `LAYOUT` through the store into month archives: three files of alpha,
 * eight versions of `VERSION_BYTES` random bytes. `storage.maxSizeMB` is `seedLimitMB` while seeding (0: no limit, so
 * no trim runs). Every setting goes back on clean-up.
 */
export async function seedTrimScene(cleanup: Cleanup, store: HistoryStore, hooks: HooksTestHooks, seedLimitMB = 0): Promise<TrimScene> {
  // An earlier suite's storage settings may still have a storage switch or an archive question counting down. It would
  // land mid-scene, move the store off the temp folder and call off the size check, so it ends before the scene starts.
  await hooks.idle();
  assertArchivesOn();
  await userSetting(cleanup, 'captureExternalChanges', 'off');
  await userSetting(cleanup, 'storage.maxSizeMB', seedLimitMB);
  await writeToTempFolder(cleanup, store, hooks, 'size-trim');
  const sources: Record<SceneFile, string> = {
    a: commandFile(cleanup, store, 'alpha', uniqueName('trim-a', '.dat'), 'a\n'),
    b: commandFile(cleanup, store, 'alpha', uniqueName('trim-b', '.dat'), 'b\n'),
    c: commandFile(cleanup, store, 'alpha', uniqueName('trim-c', '.dat'), 'c\n'),
  };
  const start = Math.floor(Date.now() / 1000) * 1000;
  const seeded: { file: SceneFile; version: Version }[] = [];
  for (const [file, secondsAgo] of LAYOUT) {
    const outcome = await store.saveVersion(sources[file], { kind: 'save', content: randomContent(), time: start - secondsAgo * 1000, force: true });
    assert.ok(outcome.saved, `setup: the version of ${file} from ${secondsAgo} s ago was not saved`);
    seeded.push({ file, version: outcome.version });
  }
  const root = store.locate(sources.a).storageRoot;
  for (const file of ['a', 'b', 'c'] as const) {
    const expected = LAYOUT.filter(([seededFile]) => seededFile === file).length;
    assert.equal((await store.listVersions(sources[file])).length, expected, `setup: the store doesn't list the ${expected} seeded versions of ${file}`);
  }
  // The size checks the seeding saves scheduled run under `seedLimitMB`, not under a limit the test sets next.
  await untilSizeChecked(hooks);
  return { root, sources, seeded, start };
}

/** Saves the trigger version of `a`: `VERSION_BYTES` random bytes, dated `TRIGGER_SECONDS_AGO` before the scene's start. */
export async function saveTrigger(store: HistoryStore, scene: TrimScene): Promise<Version> {
  const outcome = await store.saveVersion(scene.sources.a, {
    kind: 'save',
    content: randomContent(),
    time: scene.start - TRIGGER_SECONDS_AGO * 1000,
    force: true,
  });
  assert.ok(outcome.saved, 'setup: the trigger version was not saved');
  return outcome.version;
}

/** The version paths the store lists now for the scene's three files. */
export async function listedPaths(store: HistoryStore, scene: TrimScene): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const source of Object.values(scene.sources)) {
    for (const version of await store.listVersions(source)) {
      paths.add(version.versionPath);
    }
  }
  return paths;
}
