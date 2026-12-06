// Keeps `.history` out of git: the line the ignore question adds to `.gitignore`.

/** The line added to `.gitignore`. */
export const HISTORY_IGNORE_LINE = '.history/';

/** The glob added to `search.exclude` and `files.watcherExclude`. */
export const HISTORY_EXCLUDE_GLOB = '**/.history/**';

/** A line that names the `.history` folder at the project root, with `!` in front when it takes the folder back. */
const HISTORY_LINE = /^(!?)(?:\/|\*\*\/)?\.history\/?$/;

/** `line` without the spaces at its end. Git drops only those: a tab or a leading space stays part of the pattern. */
function withoutTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    end -= 1;
  }
  return line.slice(0, end);
}

/**
 * `.gitignore` text with `.history/` added at the end, or undefined when `.history` is already ignored. The last line
 * that names `.history` decides, like git: the name with or without a leading `/` or a leading globstar folder, with or
 * without a trailing `/`, and a `!` in front takes it back. Undefined `content` is a missing file. Keeps the file's line
 * endings and ends with a newline.
 */
export function withHistoryIgnored(content: string | undefined): string | undefined {
  if (content === undefined || content === '') {
    return `${HISTORY_IGNORE_LINE}\n`;
  }
  const lines = content.split(/\r?\n/);
  let ignored = false;
  for (const line of lines) {
    const match = HISTORY_LINE.exec(withoutTrailingSpaces(line));
    if (match) {
      ignored = match[1] === '';
    }
  }
  if (ignored) {
    return undefined;
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const separator = /\n$/.test(content) ? '' : eol;
  return `${content}${separator}${HISTORY_IGNORE_LINE}${eol}`;
}
