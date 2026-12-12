// Decides whether a saved or changed file gets history: `enabled`, `exclude`, the dot rule and the storage roots.
import * as os from 'node:os';
import { posix, win32 } from 'node:path';
import picomatch from 'picomatch';
import type { EnabledMode } from '../../model';
import { isInside } from '../storage/layout';

/** What the rules need to know about one file. */
export interface HistoryRuleInput {
  /** Absolute path, as `Uri.fsPath` gives it. Backslashes are fine. */
  readonly path: string;
  readonly enabled: EnabledMode;
  readonly exclude: readonly string[];
  /** Whether a dot in a folder or file name of the path keeps the file out (`historyKeeper.excludeDotFiles`). */
  readonly excludeDotFiles: boolean;
  /** Globs that lift the dot rule, matched like `exclude` (`historyKeeper.includeDotFiles`). */
  readonly includeDotFiles: readonly string[];
  /** Root of the workspace folder that holds the file (`store.projectFor(path)?.root`), undefined for an outside file. */
  readonly projectRoot: string | undefined;
  /** True when the path is inside a storage root (`store.isHistoryPath`). */
  readonly isHistoryPath: boolean;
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
  if (matchesExclude(input.path, input.exclude, input.projectRoot)) {
    return 'excluded';
  }
  if (!input.excludeDotFiles || !hasDotName(input.path, input.projectRoot)) {
    return 'keep';
  }
  // An exception only lifts the dot rule, so it is looked at after `exclude` has had its say.
  return matchesGlobs('includeDotFiles', input.path, input.includeDotFiles, input.projectRoot) ? 'keep' : 'dotFile';
}

/** The matchers of one glob list, split by what each pattern is matched against. */
interface Matchers {
  /** Patterns that name a full path (`/`, `~` or a drive letter): always matched against the absolute path. */
  readonly absolute: (path: string) => boolean;
  /** Every other pattern: matched against the path inside the project, or the absolute path of an outside file. */
  readonly relative: (path: string) => boolean;
}

/** The glob lists the rules read, one cached entry each. */
type ListRole = 'exclude' | 'includeDotFiles';

const NEVER = (): boolean => false;

/** A pattern that names a full path rather than a path inside the project. */
const ABSOLUTE_PATTERN = /^(?:\/|~|[A-Za-z]:)/;

/** Compiled matchers of the last list seen for each role, with the list they were built from. */
const cached: Partial<Record<ListRole, { readonly key: string; readonly matchers: Matchers }>> = {};

/** The matchers for the list of `role`. Saves are frequent and the lists rarely change, so the last one of each is kept. */
function matchersFor(role: ListRole, patterns: readonly string[]): Matchers {
  // JSON keeps a pattern that contains the separator from merging with its neighbour.
  const key = JSON.stringify(patterns);
  const entry = cached[role];
  if (entry?.key === key) {
    return entry.matchers;
  }
  // An empty pattern matches nothing, and picomatch throws on it.
  const usable = patterns.filter((pattern) => pattern !== '');
  const absolute = usable.filter((pattern) => ABSOLUTE_PATTERN.test(pattern)).map(expandAbsolute);
  const relative = usable.filter((pattern) => !ABSOLUTE_PATTERN.test(pattern));
  const matchers = { absolute: compile(absolute), relative: compile(relative) };
  cached[role] = { key, matchers };
  return matchers;
}

function compile(patterns: readonly string[]): (path: string) => boolean {
  return patterns.length === 0 ? NEVER : picomatch([...patterns], { dot: true });
}

/** `~` becomes the home folder, and a drive letter path gets forward slashes, so it compares with `absoluteForm` paths. */
function expandAbsolute(pattern: string): string {
  if (pattern === '~' || pattern.startsWith('~/')) {
    return absoluteForm(os.homedir()) + pattern.slice(1);
  }
  return /^[A-Za-z]:/.test(pattern) ? absoluteForm(pattern) : pattern;
}

function slashed(path: string): string {
  return path.replace(/\\/g, '/');
}

/**
 * A full path as the absolute patterns are compared: forward slashes and a lower-case drive letter. `Uri.fsPath` writes
 * the drive letter in lower case while `os.homedir()` and typed patterns keep `C:`, and Windows ignores the case. The
 * rest of the path keeps its case, as VS Code leaves it.
 */
function absoluteForm(path: string): string {
  return slashed(path).replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
}

/** A drive letter or `\\` UNC path: the shapes `Uri.fsPath` gives on Windows. */
const WINDOWS_PATH = /^(?:[A-Za-z]:|\\\\)/;

/**
 * The path of `path` inside the project at `root`, with forward slashes, or undefined when the project doesn't hold it.
 * Containment is `isInside`, the check `projectFor` uses, so both agree on a Windows path that differs only in case.
 */
function insidePath(path: string, root: string): string | undefined {
  const windows = WINDOWS_PATH.test(path);
  const platform = windows ? win32 : posix;
  // Windows takes `/` as a separator too, but `isInside` compares with `\`.
  const [child, parent] = windows ? [path.replace(/\//g, '\\'), root.replace(/\//g, '\\')] : [path, root];
  if (!isInside(child, parent, platform)) {
    return undefined;
  }
  const prefixLength = parent.endsWith(platform.sep) ? parent.length : parent.length + 1;
  return slashed(child.slice(prefixLength));
}

/** The path a glob is matched against: the one inside the project, or the full path of an outside file. */
function checkedPath(path: string, projectRoot: string | undefined): string {
  return (projectRoot === undefined ? undefined : insidePath(path, projectRoot)) ?? slashed(path);
}

/** Whether a folder or file name in the checked path starts with a dot. The project root's own names never count. */
function hasDotName(path: string, projectRoot: string | undefined): boolean {
  return checkedPath(path, projectRoot)
    .split('/')
    .some((name) => name.startsWith('.'));
}

/**
 * Whether `path` matches one of `patterns`, the list of `role` (forward slashes, `dot: true`). A file in the project at
 * `projectRoot` is matched by its path inside the project, so a project that sits under a folder named `out` still gets
 * history. An outside file is matched by its absolute path. Patterns that start with `/`, `~` or a drive letter always
 * match the absolute path.
 */
function matchesGlobs(role: ListRole, path: string, patterns: readonly string[], projectRoot: string | undefined): boolean {
  if (patterns.length === 0) {
    return false;
  }
  const matchers = matchersFor(role, patterns);
  return matchers.absolute(absoluteForm(path)) || matchers.relative(checkedPath(path, projectRoot));
}

/** Whether `path` matches one of the `exclude` globs. See `matchesGlobs` for what a pattern is matched against. */
export function matchesExclude(path: string, exclude: readonly string[], projectRoot?: string): boolean {
  return matchesGlobs('exclude', path, exclude, projectRoot);
}
