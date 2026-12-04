// Keeps `.history` out of git: the line the ignore question adds to `.gitignore`.

/** The line added to `.gitignore`. */
export const HISTORY_IGNORE_LINE = '.history/';

/** The glob added to `search.exclude` and `files.watcherExclude`. */
export const HISTORY_EXCLUDE_GLOB = '**/.history/**';

/** A line that ignores the `.history` folder at the project root. */
const IGNORING_LINE = /^(?:\/|\*\*\/)?\.history\/?$/;

/**
 * `.gitignore` text with `.history/` added at the end, or undefined when a line already ignores `.history`: the name
 * with or without a leading `/` or a leading globstar folder, with or without a trailing `/`. Undefined `content` is a
 * missing file. Keeps the file's line endings and ends with a newline.
 */
export function withHistoryIgnored(content: string | undefined): string | undefined {
  if (content === undefined || content === '') {
    return `${HISTORY_IGNORE_LINE}\n`;
  }
  const lines = content.split(/\r?\n/);
  if (lines.some((line) => IGNORING_LINE.test(line.trim()))) {
    return undefined;
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const separator = /\n$/.test(content) ? '' : eol;
  return `${content}${separator}${HISTORY_IGNORE_LINE}${eol}`;
}
