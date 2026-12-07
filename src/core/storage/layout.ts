// Where history lives: storage roots in both modes, `_external` for files outside every project, and the way back.
import { createHash } from 'node:crypto';
import type { PlatformPath } from 'node:path';
import type { StorageTarget } from '../../contracts';
import { EXTERNAL_FOLDER, PROJECT_HISTORY_FOLDER, type FileLocation, type ProjectInfo, type StorageMode } from '../../model';
import { splitArchiveRelative } from './archivePaths';
import { splitName } from './names';

/** A resolved `storage.folder`, with a warning for the log when the setting was ignored. */
export interface ResolvedFolder {
  readonly folder: string;
  readonly warning?: string;
}

/**
 * `storage.folder` resolved: trimmed, `~` and `~/...` (or `~\...` with a `\` separator) expanded to `home`, a trailing
 * separator dropped. Empty uses `fallback`. A relative path warns and uses `fallback`.
 */
export function resolveStorageFolder(setting: string, home: string, fallback: string, path: PlatformPath): ResolvedFolder {
  const text = setting.trim();
  if (text === '') {
    return { folder: fallback };
  }
  let expanded = text;
  if (text === '~') {
    expanded = home;
  } else if (text.startsWith('~/') || (path.sep === '\\' && text.startsWith('~\\'))) {
    expanded = path.join(home, text.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    return {
      folder: fallback,
      warning: `storage.folder "${text}" is not an absolute path (a leading ~ is expanded); using the extension's own storage folder.`,
    };
  }
  return { folder: withoutTrailingSeparator(expanded, path) };
}

/** Drops trailing separators, but never the root's own (`/`, `C:\`). */
export function withoutTrailingSeparator(folder: string, path: PlatformPath): string {
  const rootLength = path.parse(folder).root.length;
  let end = folder.length;
  while (end > rootLength && (folder[end - 1] === path.sep || folder[end - 1] === '/')) {
    end -= 1;
  }
  return folder.slice(0, end);
}

/** The target for a mode and a resolved folder. */
export function storageTarget(mode: StorageMode, folder: string): StorageTarget {
  return { mode, folder };
}

/** First 8 hex characters of the SHA-1 of the root path's UTF-8 bytes. */
export function rootHash(root: string): string {
  return createHash('sha1').update(root, 'utf8').digest('hex').slice(0, 8);
}

/**
 * The folder name of a project's storage root in `folder` mode: `<base name>-<hash>`. The base name is the root's
 * last segment with characters outside [A-Za-z0-9._-] turned into `-`, repeats collapsed, at most 50 characters,
 * `project` when empty. The hash is `rootHash(root)`.
 */
export function folderRootName(root: string, path: PlatformPath): string {
  const base = path.basename(root).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, MAX_BASE_NAME);
  return `${base === '' ? 'project' : base}-${rootHash(root)}`;
}

const MAX_BASE_NAME = 50;

/** A project's storage root: `<root>/.history` in `project` mode, `<folder>/<folderRootName>` in `folder` mode. */
export function projectStorageRoot(project: ProjectInfo, target: StorageTarget, path: PlatformPath): string {
  return target.mode === 'project' ? path.join(project.root, PROJECT_HISTORY_FOLDER) : path.join(target.folder, folderRootName(project.root, path));
}

/** The storage root of files outside every project: `<folder>/_external`, in both modes. */
export function externalRoot(target: StorageTarget, path: PlatformPath): string {
  return path.join(target.folder, EXTERNAL_FOLDER);
}

/**
 * The folder under `_external` that mirrors an absolute folder of a file outside every project. Posix: the path without
 * its leading `/`. Windows: `c:\x\y` gives `C\x\y` (drive letter upper-cased, colon dropped), `\\server\share\p` gives
 * `UNC\server\share\p`. Uses `path.sep` between segments.
 */
export function externalRelativeDir(dir: string, path: PlatformPath): string {
  const { root } = path.parse(dir);
  const rest = dir.slice(root.length).replace(/[\\/]+$/, '');
  if (path.sep !== '\\') {
    return rest;
  }
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(root);
  const head = unc !== null ? ['UNC', unc[1] ?? '', unc[2] ?? ''] : [(root[0] ?? '').toUpperCase()];
  return [...head, ...(rest === '' ? [] : [rest])].join(path.sep);
}

/**
 * The absolute folder an `_external` relative folder mirrors: the reverse of `externalRelativeDir`. A drive letter
 * comes back in lower case, as `Uri.fsPath` writes it.
 */
export function externalSourceDir(relativeDir: string, path: PlatformPath): string {
  if (path.sep !== '\\') {
    return path.sep + relativeDir;
  }
  const [first = '', ...rest] = relativeDir.split(path.sep);
  return first === 'UNC' ? '\\\\' + rest.join(path.sep) : `${first.toLowerCase()}:${path.sep}${rest.join(path.sep)}`;
}

/** Whether `child` is `parent` or inside it. */
export function isInside(child: string, parent: string, path: PlatformPath): boolean {
  // Windows paths compare without case: VS Code lower-cases drive letters, other sources don't.
  const fold = (text: string): string => (path.sep === '\\' ? text.toLowerCase() : text);
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return fold(child) === fold(parent) || fold(child).startsWith(fold(prefix));
}

/** The project whose root is the longest one containing `filePath`, or undefined. */
export function projectFor(projects: readonly ProjectInfo[], filePath: string, path: PlatformPath): ProjectInfo | undefined {
  let best: ProjectInfo | undefined;
  for (const project of projects) {
    if (isInside(filePath, project.root, path) && (best === undefined || project.root.length > best.root.length)) {
      best = project;
    }
  }
  return best;
}

/**
 * Where each storage root sits: one target for all of them, or a function that gives a project's target, and
 * `undefined` for `_external`'s. A storage move that stopped part way needs the function: its roots sit in two places.
 */
export type RootTargets = StorageTarget | ((project: ProjectInfo | undefined) => StorageTarget);

/** The target of the root of `project` (`undefined`: `_external`) under `targets`. */
export function targetOfRoot(targets: RootTargets, project: ProjectInfo | undefined): StorageTarget {
  return typeof targets === 'function' ? targets(project) : targets;
}

/** Where the versions of `sourcePath` live under `targets`. */
export function locate(sourcePath: string, projects: readonly ProjectInfo[], targets: RootTargets, path: PlatformPath): FileLocation {
  const project = projectFor(projects, sourcePath, path);
  const target = targetOfRoot(targets, project);
  const sourceDir = path.dirname(sourcePath);
  const { name, ext } = splitName(path.basename(sourcePath));
  if (project === undefined) {
    const storageRoot = externalRoot(target, path);
    return { sourcePath, storageRoot, versionDir: joinRelative(storageRoot, externalRelativeDir(sourceDir, path), path), name, ext };
  }
  const storageRoot = projectStorageRoot(project, target, path);
  return { sourcePath, project, storageRoot, versionDir: joinRelative(storageRoot, path.relative(project.root, sourceDir), path), name, ext };
}

/** `base` joined with a relative path, where `''` stands for `base` itself. */
export function joinRelative(base: string, relative: string, path: PlatformPath): string {
  return relative === '' ? base : path.join(base, relative);
}

/**
 * The storage roots the store reads and writes under `target`: each project's root, then `_external`. These are what
 * the store watches and what `purge` walks.
 */
export function storageRoots(projects: readonly ProjectInfo[], targets: RootTargets, path: PlatformPath): readonly string[] {
  return [...projects.map((project) => projectStorageRoot(project, targetOfRoot(targets, project), path)), externalRoot(targetOfRoot(targets, undefined), path)];
}

/** The storage folders of the roots under `targets`, without repeats. */
export function storageFolders(projects: readonly ProjectInfo[], targets: RootTargets): readonly string[] {
  return [...new Set([...projects.map((project) => targetOfRoot(targets, project).folder), targetOfRoot(targets, undefined).folder])];
}

/**
 * True for a path inside a storage root: anywhere in the storage folder, or in the `.history` folder of an open
 * project (in both modes, so leftover `.history` folders are never saved either).
 */
export function isHistoryPath(filePath: string, projects: readonly ProjectInfo[], targets: RootTargets, path: PlatformPath): boolean {
  return (
    storageFolders(projects, targets).some((folder) => isInside(filePath, folder, path)) ||
    projects.some((project) => isInside(filePath, path.join(project.root, PROJECT_HISTORY_FOLDER), path))
  );
}

/** A path inside a storage root, split into the source folder it mirrors and the file name in it. */
export interface StoragePath {
  /** The storage root that holds the path. */
  readonly storageRoot: string;
  /** The project of that root, or undefined for `_external`. */
  readonly project?: ProjectInfo;
  /** The absolute source folder the path's own folder mirrors. */
  readonly sourceDir: string;
  /** The last segment of the path. */
  readonly fileName: string;
  /**
   * Set when the path runs through a month's archive (its first segment under the root is an archive name such as
   * `history-2026-12.zip`): the archive's path and the entry's name in it, with `/` separators. `sourceDir` then comes
   * from the entry's folder. A real folder of that name (a source folder called so) is plain history: callers check the
   * disk at `archivePath`.
   */
  readonly archive?: { readonly archivePath: string; readonly entryName: string };
  /**
   * Set with `archive`: the source folder the path's own folder mirrors when the archive's name is a real folder, as a
   * plain path reads it. Paths that come from the disk (a watcher event) always read this way.
   */
  readonly plainSourceDir?: string;
}

/**
 * Splits a path inside a storage root the store knows: a project's root under `target`, an open project's `.history`
 * in any mode, or `_external`. Undefined for any other path and for a storage root itself. A `project.json` directly
 * in a `folder` mode root is still split; callers skip non-version names.
 */
export function splitStoragePath(
  filePath: string,
  projects: readonly ProjectInfo[],
  targets: RootTargets,
  path: PlatformPath,
): StoragePath | undefined {
  const candidates: { root: string; project?: ProjectInfo }[] = [];
  for (const project of projects) {
    candidates.push({ root: path.join(project.root, PROJECT_HISTORY_FOLDER), project });
    candidates.push({ root: projectStorageRoot(project, targetOfRoot(targets, project), path), project });
  }
  candidates.push({ root: externalRoot(targetOfRoot(targets, undefined), path) });
  for (const { root, project } of candidates) {
    if (filePath === root || !isInside(filePath, root, path)) {
      continue;
    }
    const relative = path.relative(root, filePath);
    const archive = splitArchiveRelative(root, relative, path);
    // The folder of an entry in an archive stands where the folder below the root would for a plain version.
    const plainRelativeDir = path.dirname(relative) === '.' ? '' : path.dirname(relative);
    const relativeDir = archive !== undefined ? archive.relativeDir : plainRelativeDir;
    const sourceDirOf = (dir: string): string => (project === undefined ? externalSourceDir(dir, path) : joinRelative(project.root, dir, path));
    return {
      storageRoot: root,
      ...(project === undefined ? {} : { project }),
      sourceDir: sourceDirOf(relativeDir),
      fileName: path.basename(filePath),
      ...(archive === undefined ? {} : { archive: { archivePath: archive.archivePath, entryName: archive.entryName }, plainSourceDir: sourceDirOf(plainRelativeDir) }),
    };
  }
  return undefined;
}
