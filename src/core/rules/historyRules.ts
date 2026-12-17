// Decides whether a saved or changed file gets history: `enabled`, `exclude`, the dot rule and the storage roots.
import * as os from 'node:os';
import type { PlatformPath } from 'node:path';
import picomatch from 'picomatch';
import type { EnabledMode } from '../../model';
import { isInside } from '../storage/layout';
import { BUILT_IN_EXCLUDES } from './builtInExcludes';

/** What the rules need to know about one file. */
export interface HistoryRuleInput {
  /** Absolute path, as `Uri.fsPath` gives it. Backslashes are fine. */
  readonly path: string;
  readonly enabled: EnabledMode;
  /** The user's `historyKeeper.exclude`: patterns added to the built-in list, and `!` entries that take files back. */
  readonly exclude: readonly string[];
  /** Whether a dot in a folder or file name of the path keeps the file out (`historyKeeper.excludeDotFiles`). */
  readonly excludeDotFiles: boolean;
  /** Globs that lift the dot rule, matched like `exclude` (`historyKeeper.includeDotFiles`). */
  readonly includeDotFiles: readonly string[];
  /** Root of the workspace folder that holds the file (`store.projectFor(path)?.root`), undefined for an outside file. */
  readonly projectRoot: string | undefined;
  /** True when the path is inside a storage root (`store.isHistoryPath`). */
  readonly isHistoryPath: boolean;
  /**
   * Path rules of the platform the path comes from: its separators split the path into names. On POSIX a backslash
   * is part of a name, on Windows it separates names.
   */
  readonly pathApi: PlatformPath;
}

/** Why a file gets no history, or `keep`. */
export type HistoryVerdict = 'keep' | 'disabled' | 'outsideWorkspace' | 'excluded' | 'dotFile' | 'historyPath';

/** The verdict for one file. History paths lose first, then `enabled`, then `exclude`, then the dot rule. */
export function historyVerdict(input: HistoryRuleInput): HistoryVerdict {
  if (input.isHistoryPath) {
    return 'historyPath';
  }
  if (input.enabled === 'never') {
    return 'disabled';
  }
  if (input.enabled === 'workspace' && input.projectRoot === undefined) {
    return 'outsideWorkspace';
  }
  if (matchesExclude(input.path, input.exclude, input.projectRoot, input.pathApi)) {
    return 'excluded';
  }
  if (!input.excludeDotFiles || !hasDotName(input.path, input.projectRoot, input.pathApi)) {
    return 'keep';
  }
  // An exception only lifts the dot rule, so it is looked at after `exclude` has had its say.
  return matchesGlobs(includeDotFilesMatchers(input.includeDotFiles, input.pathApi), input.path, input.projectRoot, input.pathApi) ? 'keep' : 'dotFile';
}

/** The matchers of one glob list, split by what each pattern is matched against. */
interface Matchers {
  /** Patterns that name a full path (`/`, `~` or a drive letter): always matched against the absolute path. */
  readonly absolute: (path: string) => boolean;
  /** Every other pattern: matched against the path inside the project, or the absolute path of an outside file. */
  readonly relative: (path: string) => boolean;
}

/** The user's `exclude` list compiled: the patterns it adds to the built-in list, and its `!` take-backs. */
interface ExcludeMatchers {
  readonly added: Matchers;
  readonly takeBacks: Matchers;
}

const NEVER = (): boolean => false;

/** A pattern that names a full path rather than a path inside the project. */
const ABSOLUTE_PATTERN = /^(?:\/|~|[A-Za-z]:)/;

/** The matchers of `patterns` on the platform of `pathApi`. */
function buildMatchers(patterns: readonly string[], pathApi: PlatformPath): Matchers {
  // An empty pattern matches nothing, and picomatch throws on it.
  const usable = patterns.filter((pattern) => pattern !== '');
  const absolute = usable.filter((pattern) => ABSOLUTE_PATTERN.test(pattern)).map((pattern) => expandAbsolute(pattern, pathApi));
  const relative = usable.filter((pattern) => !ABSOLUTE_PATTERN.test(pattern));
  return { absolute: compile(absolute, pathApi), relative: compile(relative, pathApi) };
}

/**
 * `build` with the last list and platform it was called for kept: saves are frequent and the settings' lists rarely
 * change.
 */
function lastBuilt<T>(build: (patterns: readonly string[], pathApi: PlatformPath) => T): (patterns: readonly string[], pathApi: PlatformPath) => T {
  let last: { readonly key: string; readonly value: T } | undefined;
  return (patterns, pathApi) => {
    // JSON keeps a pattern that contains the separator from merging with its neighbour. The platform is in the key
    // because a drive letter pattern is read differently on Windows.
    const key = pathApi.sep + JSON.stringify(patterns);
    if (last?.key !== key) {
      last = { key, value: build(patterns, pathApi) };
    }
    return last.value;
  };
}

/** The matchers of the user's `exclude` list, split once by `splitExclude`. */
const excludeMatchers = lastBuilt((exclude, pathApi): ExcludeMatchers => {
  const { added, takeBacks } = splitExclude(exclude);
  return { added: buildMatchers(added, pathApi), takeBacks: buildMatchers(takeBacks, pathApi) };
});

/** The matchers of `includeDotFiles`. */
const includeDotFilesMatchers = lastBuilt(buildMatchers);

/** The matchers of the built-in list by path separator: the list never changes, so each platform builds them once. */
const builtInMatchers = new Map<string, Matchers>();

/** The built-in list's matchers on the platform of `pathApi`. */
function builtInMatchersFor(pathApi: PlatformPath): Matchers {
  let matchers = builtInMatchers.get(pathApi.sep);
  if (matchers === undefined) {
    matchers = buildMatchers(BUILT_IN_EXCLUDES, pathApi);
    builtInMatchers.set(pathApi.sep, matchers);
  }
  return matchers;
}

/**
 * One matcher for `patterns`. Its Windows mode follows `pathApi`: left out, picomatch takes the host's, and on a Windows
 * host it would turn the backslash of a POSIX name into a separator.
 */
function compile(patterns: readonly string[], pathApi: PlatformPath): (path: string) => boolean {
  return patterns.length === 0 ? NEVER : picomatch([...patterns], { dot: true, windows: isWindows(pathApi) });
}

/** `~` becomes the home folder, and on Windows a drive letter pattern takes the form of `absoluteForm` paths. */
function expandAbsolute(pattern: string, pathApi: PlatformPath): string {
  if (pattern === '~' || pattern.startsWith('~/')) {
    return absoluteForm(os.homedir(), pathApi) + pattern.slice(1);
  }
  return /^[A-Za-z]:/.test(pattern) ? absoluteForm(pattern, pathApi) : pattern;
}

/** Whether `pathApi` is Windows', where a backslash separates names. */
function isWindows(pathApi: PlatformPath): boolean {
  return pathApi.sep === '\\';
}

/**
 * `path` with the forward slashes globs split on. Only a Windows path has its backslashes turned into slashes: on
 * POSIX a backslash is part of a name (HK-63).
 */
function globForm(path: string, pathApi: PlatformPath): string {
  return isWindows(pathApi) ? path.replace(/\\/g, '/') : path;
}

/**
 * A full path as the absolute patterns are compared: glob form, and on Windows a lower-case drive letter. `Uri.fsPath`
 * writes the drive letter in lower case while `os.homedir()` and typed patterns keep `C:`, and Windows ignores the
 * case. The rest of the path keeps its case, as VS Code leaves it.
 */
function absoluteForm(path: string, pathApi: PlatformPath): string {
  const form = globForm(path, pathApi);
  return isWindows(pathApi) ? form.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase()) : form;
}

/**
 * The path of `path` inside the project at `root`, in glob form, or undefined when the project doesn't hold it.
 * Containment is `isInside`, the check `projectFor` uses, so both agree on a Windows path that differs only in case.
 */
function insidePath(path: string, root: string, pathApi: PlatformPath): string | undefined {
  // Windows takes `/` as a separator too, but `isInside` compares with `\`.
  const [child, parent] = isWindows(pathApi) ? [path.replace(/\//g, '\\'), root.replace(/\//g, '\\')] : [path, root];
  if (!isInside(child, parent, pathApi)) {
    return undefined;
  }
  const prefixLength = parent.endsWith(pathApi.sep) ? parent.length : parent.length + 1;
  return globForm(child.slice(prefixLength), pathApi);
}

/** The path a glob is matched against: the one inside the project, or the full path of an outside file. */
function checkedPath(path: string, projectRoot: string | undefined, pathApi: PlatformPath): string {
  return (projectRoot === undefined ? undefined : insidePath(path, projectRoot, pathApi)) ?? globForm(path, pathApi);
}

/** Whether a folder or file name in the checked path starts with a dot. The project root's own names never count. */
function hasDotName(path: string, projectRoot: string | undefined, pathApi: PlatformPath): boolean {
  return checkedPath(path, projectRoot, pathApi)
    .split('/')
    .some((name) => name.startsWith('.'));
}

/**
 * Whether `path` matches one of the patterns of `matchers` (forward slashes, `dot: true`). A file in the project at
 * `projectRoot` is matched by its path inside the project, so a project that sits under a folder named `out` still gets
 * history. An outside file is matched by its absolute path. Patterns that start with `/`, `~` or a drive letter always
 * match the absolute path. `pathApi` is the platform the path comes from, whose separators split its names.
 */
function matchesGlobs(matchers: Matchers, path: string, projectRoot: string | undefined, pathApi: PlatformPath): boolean {
  return matchers.absolute(absoluteForm(path, pathApi)) || matchers.relative(checkedPath(path, projectRoot, pathApi));
}

/**
 * The user's `exclude` list split once: plain patterns that add to the built-in list, and the patterns after a leading
 * `!` that take files back. A take-back that is empty or still starts with `!` matches nothing, since picomatch would
 * read `!x` as everything but `x`.
 */
function splitExclude(exclude: readonly string[]): { readonly added: string[]; readonly takeBacks: string[] } {
  const added: string[] = [];
  const takeBacks: string[] = [];
  for (const entry of exclude) {
    if (!entry.startsWith('!')) {
      added.push(entry);
    } else if (entry.length > 1 && !entry.startsWith('!!')) {
      takeBacks.push(entry.slice(1));
    }
  }
  return { added, takeBacks };
}

/**
 * Whether `path` is kept out by `exclude`: a built-in pattern or one of the user's plain patterns matches it, and none of
 * the user's `!` take-backs does. See `matchesGlobs` for what a pattern is matched against.
 */
export function matchesExclude(path: string, exclude: readonly string[], projectRoot: string | undefined, pathApi: PlatformPath): boolean {
  const { added, takeBacks } = excludeMatchers(exclude, pathApi);
  const matched = matchesGlobs(builtInMatchersFor(pathApi), path, projectRoot, pathApi) || matchesGlobs(added, path, projectRoot, pathApi);
  return matched && !matchesGlobs(takeBacks, path, projectRoot, pathApi);
}
