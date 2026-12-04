// The History view's filters: the stored value, the Specific File pattern, and what the view's description says.
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { TreeFilter } from '../../model';

/**
 * The filter kept in workspace state, checked. Anything that isn't a valid filter gives Current File, and so does a
 * Specific File filter whose pattern is empty or only spaces. The result holds only the filter's own fields.
 */
export function parseStoredFilter(value: unknown): TreeFilter {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'currentFile' };
  }
  const kind: unknown = Reflect.get(value, 'kind');
  switch (kind) {
    case 'all':
      return { kind: 'all' };
    case 'deletedFiles':
      return { kind: 'deletedFiles' };
    case 'specificFile': {
      const pattern: unknown = Reflect.get(value, 'pattern');
      return typeof pattern === 'string' && pattern.trim() !== '' ? { kind: 'specificFile', pattern } : { kind: 'currentFile' };
    }
    default:
      return { kind: 'currentFile' };
  }
}

/** `sourcePath` relative to `root`, with forward slashes. */
export function relativeToProject(root: string, sourcePath: string): string {
  return path.relative(root, sourcePath).split(path.sep).join('/');
}

const GLOB_CHARACTERS = /[*?[\]{}]/;

/**
 * A test for the Specific File pattern, applied to a path relative to its project with forward slashes. A pattern with
 * glob characters (`*?[]{}`) is a picomatch glob with `dot: true`; without a `/` it matches the base name, so `*.ts`
 * finds every TypeScript file. Plain text matches when the relative path contains it, ignoring case and reading
 * backslashes as slashes. Leading and trailing spaces don't count. An empty pattern matches nothing.
 */
export function patternMatcher(pattern: string): (relativePath: string) => boolean {
  const text = pattern.trim();
  if (text === '') {
    return () => false;
  }
  // Backslashes count as separators, so `src\util` finds `src/util.ts` and a Windows-style path matches too.
  const lower = text.replace(/\\/g, '/').toLowerCase();
  const plain = (relativePath: string): boolean => relativePath.replace(/\\/g, '/').toLowerCase().includes(lower);
  if (!GLOB_CHARACTERS.test(text)) {
    return plain;
  }
  let matches: (candidate: string) => boolean;
  try {
    matches = picomatch(text, { dot: true });
  } catch {
    // A pattern picomatch can't read still deserves a useful answer: treat it as text.
    return plain;
  }
  return text.includes('/') ? matches : (relativePath) => matches(path.posix.basename(relativePath));
}

/**
 * The view's description for `filter`. Current File: the file's base name (`fileName`), or nothing without one.
 * All: `All files`. Specific File: `Files matching <pattern>`. Deleted Files: `Deleted files`.
 */
export function filterDescription(filter: TreeFilter, fileName: string | undefined): string | undefined {
  switch (filter.kind) {
    case 'currentFile':
      return fileName;
    case 'all':
      return 'All files';
    case 'specificFile':
      return `Files matching ${filter.pattern}`;
    case 'deletedFiles':
      return 'Deleted files';
  }
}
