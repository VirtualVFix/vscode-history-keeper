// The pure parts of watching files outside the workspace folders: the recent list kept in `workspaceState`, which paths
// count as outside, the parent folders that get one watcher each, when watching is on, and which watcher events count.
import type { PlatformPath } from 'node:path';
import type { Settings } from '../../model';
import { isInside } from '../storage/layout';

/** The `workspaceState` key of the recent list. */
export const OUTSIDE_FILES_KEY = 'historyKeeper.outsideFiles';

/** How many paths the recent list keeps. */
export const RECENT_LIMIT = 100;

/** The settings that decide whether outside files are watched at all. */
export type OutsideWatchSettings = Pick<Settings, 'watchOutsideFiles' | 'captureExternalChanges' | 'enabled'>;

/** `list` without empty entries and repeats, the first of each kept. */
function distinct(list: readonly string[]): string[] {
  return [...new Set(list.filter((entry) => entry !== ''))];
}

/** The list with `path` in front, the older paths after it, cut to the newest `limit`. An empty path changes nothing. */
export function addRecent(list: readonly string[], path: string, limit: number = RECENT_LIMIT): string[] {
  const rest = distinct(list).filter((entry) => entry !== path);
  return (path === '' ? rest : [path, ...rest]).slice(0, limit);
}

/** The paths of `list` for which `exists` is true, in the same order. */
export function dropGone(list: readonly string[], exists: (path: string) => boolean): string[] {
  return list.filter((path) => exists(path));
}

/** The recent list from a raw `workspaceState` value: the strings in it, without repeats, the newest 100. */
export function parseRecent(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return distinct(value.filter((entry): entry is string => typeof entry === 'string')).slice(0, RECENT_LIMIT);
}

/** Windows paths compare without case, as `isInside` does: VS Code lower-cases drive letters, other sources don't. */
function folded(text: string, pathApi: PlatformPath): string {
  return pathApi.sep === '\\' ? text.toLowerCase() : text;
}

/** `root` without a trailing separator, unless it is all there is of it, so `/w/app/` and `/w/app` are the same folder. */
function withoutTrailingSeparator(root: string, pathApi: PlatformPath): string {
  return root.length > 1 && root.endsWith(pathApi.sep) && pathApi.parse(root).root !== root ? root.slice(0, -pathApi.sep.length) : root;
}

/** Whether `path` is in none of the workspace folder `roots`. Without folders every path is outside. */
export function isOutside(path: string, roots: readonly string[], pathApi: PlatformPath): boolean {
  return !roots.some((root) => isInside(path, withoutTrailingSeparator(root, pathApi), pathApi));
}

/**
 * The paths grouped by parent folder, the key being the folder as its first path wrote it. The watchers don't look into
 * subfolders, so a subfolder is a folder of its own.
 */
export function groupByFolder(paths: readonly string[], pathApi: PlatformPath): Map<string, string[]> {
  const folders = new Map<string, { folder: string; members: string[] }>();
  for (const path of paths) {
    const folder = pathApi.dirname(path);
    const key = folderKey(folder, pathApi);
    const group = folders.get(key) ?? { folder, members: [] };
    if (!group.members.some((member) => folded(member, pathApi) === folded(path, pathApi))) {
      group.members.push(path);
    }
    folders.set(key, group);
  }
  return new Map([...folders.values()].map((group): [string, string[]] => [group.folder, group.members]));
}

/** The key a folder has in a map of watchers: the folder itself, lower-cased on Windows where paths compare without case. */
export function folderKey(folder: string, pathApi: PlatformPath): string {
  return folded(folder, pathApi);
}

/** Why the watched set is made again: the window started, the recent list changed, or something else did (tabs, folders, settings). */
export type RebuildCause = 'startup' | 'listChanged' | 'tabs' | 'folders' | 'settings';

/** Whether a rebuild for `cause` looks for files of the recent list that are gone: only when the list is new or has changed. */
export function checksGoneFiles(cause: RebuildCause): boolean {
  return cause === 'startup' || cause === 'listChanged';
}

/** Whether outside files are watched at all: switched on, and `captureExternalChanges` and `enabled` allow their versions. */
export function outsideWatchOn(settings: OutsideWatchSettings): boolean {
  return settings.watchOutsideFiles && settings.captureExternalChanges !== 'off' && settings.enabled === 'always';
}

/**
 * Whether a watcher event for `path` is about a file in the watched set. A watcher sees every file of its folder, and
 * the temp files of atomic replaces too: those are dropped before any rule runs or any burst counts them.
 */
export function isWatchedEvent(path: string, watched: readonly string[], pathApi: PlatformPath): boolean {
  const target = folded(path, pathApi);
  return watched.some((member) => folded(member, pathApi) === target);
}
