// Gitignore wildcards, translated to regular expressions the way git reads them: `*`, `?`, `[...]` and `**`.

/** The contents of bracket classes such as `[[:alpha:]]`, as parts of a regular expression set. */
const CHARACTER_CLASSES: ReadonlyMap<string, string> = new Map([
  ['alpha', 'A-Za-z'],
  ['digit', '0-9'],
  ['alnum', 'A-Za-z0-9'],
  ['upper', 'A-Z'],
  ['lower', 'a-z'],
  ['space', ' \\t\\n\\r\\f\\v'],
  ['blank', ' \\t'],
  ['punct', '!-\\/:-@\\[-`{-~'],
  ['xdigit', '0-9A-Fa-f'],
  ['cntrl', '\\x00-\\x1f\\x7f'],
  ['graph', '!-~'],
  ['print', ' -~'],
]);

/** `text` with every character that a regular expression reads specially escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** `text` escaped for use inside a regular expression set. */
function escapeInSet(text: string): string {
  return text.replace(/[\\\][^-]/g, '\\$&');
}

/** The regular expression source and the index after it for the bracket expression that opens at `start`, or undefined when it is malformed. */
function translateBracket(pattern: string, start: number): { readonly source: string; readonly next: number } | undefined {
  let index = start + 1;
  const negated = pattern.charAt(index) === '!' || pattern.charAt(index) === '^';
  if (negated) {
    index += 1;
  }
  const bodyStart = index;
  let set = '';
  let previous = '';
  // A `]` right after the opening is a member of the set, not its end.
  while (index < pattern.length && (pattern.charAt(index) !== ']' || index === bodyStart)) {
    const char = pattern.charAt(index);
    const following = pattern.charAt(index + 1);
    if (char === '\\') {
      if (following === '') {
        return undefined;
      }
      set += escapeInSet(following);
      previous = following;
      index += 2;
    } else if (char === '-' && previous !== '' && following !== '' && following !== ']') {
      // A range that runs backwards, such as `z-a`, drops only itself in git: its start and the other members stay.
      // Leaving it out also keeps the regular expression valid, which rejects such a range.
      if (following >= previous) {
        set += `-${escapeInSet(following)}`;
      }
      previous = following;
      index += 2;
    } else if (char === '[' && following === ':') {
      const close = pattern.indexOf(':]', index + 2);
      const members = close < 0 ? undefined : CHARACTER_CLASSES.get(pattern.slice(index + 2, close));
      if (members === undefined) {
        return undefined;
      }
      set += members;
      previous = '';
      index = close + 2;
    } else {
      set += escapeInSet(char);
      previous = char;
      index += 1;
    }
  }
  if (index >= pattern.length) {
    return undefined;
  }
  // A set never matches a `/`, as in git: a negated set leaves it out, a positive one refuses it up front.
  return { source: negated ? `[^${set}/]` : `(?!/)[${set}]`, next: index + 1 };
}

/** The index after the run of `*` that starts at `start`. */
function starsEnd(pattern: string, start: number): number {
  let end = start;
  while (pattern.charAt(end) === '*') {
    end += 1;
  }
  return end;
}

/**
 * The regular expression source for a gitignore pattern, or undefined when git would match nothing with it. `*` and `?`
 * stay inside one path part but do match a leading dot. `**` crosses folders only as a whole part: at the start (`**` then
 * `/`), in the middle (`/` `**` `/`) or at the end (`/` then `**`); anywhere else it is a plain `*`.
 */
function translateGlob(pattern: string): string | undefined {
  let source = '';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern.charAt(index);
    if (char === '*') {
      const end = starsEnd(pattern, index);
      const wholePart = end - index >= 2 && (index === 0 || pattern.charAt(index - 1) === '/') && (end === pattern.length || pattern.charAt(end) === '/');
      if (!wholePart) {
        source += '[^/]*';
        index = end;
      } else if (end === pattern.length) {
        source += '.*';
        index = end;
      } else {
        // `**/` also matches no folder at all, so the slash after it goes with it.
        source += '(?:.*/)?';
        index = end + 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      index += 1;
    } else if (char === '[') {
      const bracket = translateBracket(pattern, index);
      if (bracket === undefined) {
        return undefined;
      }
      source += bracket.source;
      index = bracket.next;
    } else if (char === '\\') {
      const escaped = pattern.charAt(index + 1);
      if (escaped === '') {
        return undefined;
      }
      source += escapeRegExp(escaped);
      index += 2;
    } else {
      source += escapeRegExp(char);
      index += 1;
    }
  }
  return source;
}

/** How `globMatches` compares: `ignoreCase` makes letters match in either case, as git does with core.ignorecase on. */
export interface GlobOptions {
  readonly ignoreCase?: boolean;
}

/** Whether the gitignore `pattern`, with no `!` and no leading or trailing `/`, matches the whole of `path`. */
export function globMatches(pattern: string, path: string, options: GlobOptions = {}): boolean {
  const source = translateGlob(pattern);
  if (source === undefined) {
    return false;
  }
  return new RegExp(`^${source}$`, options.ignoreCase === true ? 'i' : '').test(path);
}
