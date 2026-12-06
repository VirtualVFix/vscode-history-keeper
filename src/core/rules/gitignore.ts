// Keeps `.history` out of git: the line the ignore question adds to `.gitignore`, and the check of whether the root
// `.gitignore` already ignores the folder, made the way git makes it.
import { globMatches } from './gitignoreGlob';

/** The line added to `.gitignore`. */
export const HISTORY_IGNORE_LINE = '.history/';

/** The glob added to `search.exclude` and `files.watcherExclude`. */
export const HISTORY_EXCLUDE_GLOB = '**/.history/**';

/** The name of the folder at the project root that every `.gitignore` line is tried against. */
const HISTORY_FOLDER = '.history';

/**
 * `line` without the spaces at its end. Git drops only spaces, and only the ones no backslash protects: a tab or a
 * leading space stays part of the pattern, and a space after a backslash stays part of the name.
 */
function withoutTrailingSpaces(line: string): string {
  let spacesFrom = -1;
  for (let index = 0; index < line.length; index += 1) {
    if (line.charAt(index) === '\\') {
      index += 1;
      spacesFrom = -1;
    } else if (line.charAt(index) === ' ') {
      spacesFrom = spacesFrom < 0 ? index : spacesFrom;
    } else {
      spacesFrom = -1;
    }
  }
  return spacesFrom < 0 ? line : line.slice(0, spacesFrom);
}

/**
 * What one `.gitignore` line does to the root `.history` folder: true when it ignores it, false when a `!` line takes
 * it back, undefined when it is blank, a comment or doesn't match. The folder is a directory, so `dir/` and `dir`
 * patterns both apply. Its path is just `.history`, so whether git anchors the pattern to the root (a `/` at its start
 * or middle) or matches the name at any level gives the same answer, and only a leading `/` has to go.
 */
function verdictOf(rawLine: string): boolean | undefined {
  const line = withoutTrailingSpaces(rawLine);
  if (line === '' || line.startsWith('#')) {
    return undefined;
  }
  const negated = line.startsWith('!');
  const pattern = (negated ? line.slice(1) : line).replace(/\/$/, '').replace(/^\//, '');
  // A taking-back line ignores case, as git does with core.ignorecase on (the default on macOS and Windows), while an
  // ignoring line keeps it. A needless `.history/` line is harmless, but a missed one leaves the history trackable.
  if (pattern === '' || !globMatches(pattern, HISTORY_FOLDER, { ignoreCase: negated })) {
    return undefined;
  }
  return !negated;
}

/**
 * `.gitignore` text with `.history/` added at the end, or undefined when the root `.history` folder is already ignored.
 * Every line is read like git reads it, wildcards included, and the last line that matches the folder decides: a `!`
 * line takes it back. Undefined `content` is a missing file. Keeps the file's line endings and ends with a newline.
 */
export function withHistoryIgnored(content: string | undefined): string | undefined {
  if (content === undefined || content === '') {
    return `${HISTORY_IGNORE_LINE}\n`;
  }
  let ignored = false;
  for (const line of content.split(/\r?\n/)) {
    ignored = verdictOf(line) ?? ignored;
  }
  if (ignored) {
    return undefined;
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const separator = /\n$/.test(content) ? '' : eol;
  return `${content}${separator}${HISTORY_IGNORE_LINE}${eol}`;
}
