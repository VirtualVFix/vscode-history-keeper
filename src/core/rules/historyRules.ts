// Decides whether a saved or changed file gets history: `enabled`, `exclude` and the storage roots.
import * as os from 'node:os';
import picomatch from 'picomatch';
import type { EnabledMode } from '../../model';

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

/** The verdict for one file. History paths lose first, then `enabled`, then `exclude`. */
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
  return matchesExclude(input.path, input.exclude, input.projectRoot) ? 'excluded' : 'keep';
}

/** The exclude list split by what each pattern is matched against. */
interface Matchers {
  /** Patterns that name a full path (`/`, `~` or a drive letter): always matched against the absolute path. */
  readonly absolute: (path: string) => boolean;
  /** Every other pattern: matched against the path inside the project, or the absolute path of an outside file. */
  readonly relative: (path: string) => boolean;
}

const NEVER = (): boolean => false;

/** A pattern that names a full path rather than a path inside the project. */
const ABSOLUTE_PATTERN = /^(?:\/|~|[A-Za-z]:)/;

/** Compiled matchers of the last exclude list, with the list they were built from. */
let cached: { readonly key: string; readonly matchers: Matchers } | undefined;

/** The matchers for `exclude`. Saves are frequent and the list rarely changes, so the last one is kept. */
function matchersFor(exclude: readonly string[]): Matchers {
  // JSON keeps a pattern that contains the separator from merging with its neighbour.
  const key = JSON.stringify(exclude);
  if (cached?.key !== key) {
    const absolute = exclude.filter((pattern) => ABSOLUTE_PATTERN.test(pattern)).map(expandAbsolute);
    const relative = exclude.filter((pattern) => !ABSOLUTE_PATTERN.test(pattern));
    cached = { key, matchers: { absolute: compile(absolute), relative: compile(relative) } };
  }
  return cached.matchers;
}

function compile(patterns: readonly string[]): (path: string) => boolean {
  return patterns.length === 0 ? NEVER : picomatch([...patterns], { dot: true });
}

/** `~` becomes the home folder, and a drive letter path gets forward slashes, so it compares with `slashed` paths. */
function expandAbsolute(pattern: string): string {
  if (pattern === '~' || pattern.startsWith('~/')) {
    return slashed(os.homedir()) + pattern.slice(1);
  }
  return /^[A-Za-z]:/.test(pattern) ? slashed(pattern) : pattern;
}

function slashed(path: string): string {
  return path.replace(/\\/g, '/');
}

/** `path` inside `root`, or undefined when `root` doesn't contain it. Both with forward slashes. */
function insideRoot(path: string, root: string): string | undefined {
  const base = root.endsWith('/') ? root : `${root}/`;
  return path.startsWith(base) ? path.slice(base.length) : undefined;
}

/**
 * Whether `path` matches one of the `exclude` globs (forward slashes, `dot: true`). A file in the project at
 * `projectRoot` is matched by its path inside the project, so a project that sits under a folder named `out` still gets
 * history. An outside file is matched by its absolute path. Patterns that start with `/`, `~` or a drive letter always
 * match the absolute path.
 */
export function matchesExclude(path: string, exclude: readonly string[], projectRoot?: string): boolean {
  if (exclude.length === 0) {
    return false;
  }
  const absolutePath = slashed(path);
  const matchers = matchersFor(exclude);
  const inside = projectRoot === undefined ? undefined : insideRoot(absolutePath, slashed(projectRoot));
  return matchers.absolute(absolutePath) || matchers.relative(inside ?? absolutePath);
}
