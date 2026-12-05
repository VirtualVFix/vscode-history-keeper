// Finds the warnings and errors History Keeper writes to its log channel, by reading `src/**`, so the
// README's Output channel table can be checked against the code both ways.
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { escapeRegExp, repoRoot } from './docText';

/** The log level of a message. */
export type LogLevel = 'info' | 'warning' | 'error';

/** A message template found in the source. */
export interface LogTemplate {
  /** The text with each `${...}` as `<...>`, for failure messages. */
  text: string;
  /** Matches the whole template in a README code span, where a placeholder is any non-empty text. */
  pattern: RegExp;
  level: LogLevel;
  /** Where it was found, as `src/<file>:<line>`, joined with `, ` when several calls log it. */
  where: string;
}

/** A `log.info`, `log.warn` or `log.error` call whose message the scan couldn't read. */
export interface UnreadCall {
  /** `src/<file>:<line>`. */
  where: string;
  /** The argument as written. */
  argument: string;
}

/** What the scan found. */
export interface LogScan {
  templates: LogTemplate[];
  unread: UnreadCall[];
}

/** Every `.ts` file under `dir`. */
function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return tsFiles(full);
    }
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** A string literal read from the source: literal parts, split where a `${...}` placeholder was. */
interface Literal {
  parts: string[];
}

/** Reads the string literal at `start` (after whitespace), or undefined when the text there isn't one. */
function readLiteral(source: string, start: number): Literal | undefined {
  let i = start;
  while (i < source.length && /\s/.test(source.charAt(i))) {
    i++;
  }
  const quote = source.charAt(i);
  if (quote !== "'" && quote !== '"' && quote !== '`') {
    return undefined;
  }
  const parts: string[] = [];
  let current = '';
  i++;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '\\') {
      current += source.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === quote) {
      parts.push(current);
      return { parts };
    }
    if (quote === '`' && ch === '$' && source.charAt(i + 1) === '{') {
      parts.push(current);
      current = '';
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        const inner = source.charAt(i);
        if (inner === '{') {
          depth++;
        } else if (inner === '}') {
          depth--;
        }
        i++;
      }
      continue;
    }
    current += ch;
    i++;
  }
  return undefined;
}

/** True when the literal has enough fixed text to be a message, not a pass-through like `${where}: ${message}`. */
function hasText(literal: Literal): boolean {
  return (literal.parts.join('').match(/[A-Za-z]/g) ?? []).length >= 3;
}

/** The 1-based line of `index` in `source`. */
function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

/** A source file, read once. */
interface SourceFile {
  /** `src/...`, with forward slashes. */
  relative: string;
  text: string;
}

/** The literals `const <name> = '...'` holds in `file`, or only `export const <name> = '...'` when `exported`. */
function constLiterals(file: SourceFile, name: string, exported: boolean): Literal[] {
  const prefix = exported ? '\\bexport\\s+const' : '\\bconst';
  const pattern = new RegExp(`${prefix}\\s+${escapeRegExp(name)}\\s*(?::[^=]+)?=`, 'g');
  return [...file.text.matchAll(pattern)].flatMap((match) => {
    const literal = readLiteral(file.text, match.index + match[0].length);
    return literal ? [literal] : [];
  });
}

/** The literals a property `<name>: '...'` holds anywhere in `files`. */
function propertyLiterals(files: readonly SourceFile[], name: string): Literal[] {
  const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(name)}\\s*:`, 'g');
  return files.flatMap((file) =>
    [...file.text.matchAll(pattern)].flatMap((match) => {
      const literal = readLiteral(file.text, match.index + match[0].length);
      return literal ? [literal] : [];
    }),
  );
}

/**
 * The literals an argument that isn't itself a string stands for:
 * - an identifier `NAME` is a `const NAME = '...'` in the same file, or else an `export const NAME`
 *   in any file of `src/`;
 * - a property read `a.b.name` is any `name: '...'` in `src/` (an object a function returns, like a
 *   resolved setting with a `warning`).
 * An argument the scan can't follow gives no literal.
 */
function argumentLiterals(files: readonly SourceFile[], file: SourceFile, argument: string): Literal[] {
  if (/^[A-Za-z_$][\w$]*$/.test(argument)) {
    const local = constLiterals(file, argument, false);
    return local.length > 0 ? local : files.flatMap((other) => constLiterals(other, argument, true));
  }
  const member = /\??\.([A-Za-z_$][\w$]*)$/.exec(argument);
  return member?.[1] ? propertyLiterals(files, member[1]) : [];
}

/**
 * Every message `src/**` logs: the first argument of `log.info(...)`, `log.warn(...)` and
 * `log.error(...)` on any receiver that ends in `log` (`log`, `this.log`, `deps.log`, `this.deps.log`).
 * A string literal is read as it is; a constant or a property is followed to the literal it holds.
 * Calls whose argument the scan can't follow are listed in `unread`.
 */
export function scanLogMessages(): LogScan {
  const root = repoRoot();
  const files: SourceFile[] = tsFiles(path.join(root, 'src')).map((full) => ({
    relative: path.relative(root, full).split(path.sep).join('/'),
    text: readFileSync(full, 'utf8'),
  }));
  const templates: LogTemplate[] = [];
  const unread: UnreadCall[] = [];
  const add = (literal: Literal, where: string, level: LogLevel): void => {
    if (!hasText(literal)) {
      return;
    }
    const text = literal.parts.join('<...>');
    // The same message from two places needs one row, so it gets one test.
    const same = templates.find((t) => t.text === text && t.level === level);
    if (same) {
      same.where = `${same.where}, ${where}`;
      return;
    }
    templates.push({ text, pattern: new RegExp(`^${literal.parts.map(escapeRegExp).join('.+?')}$`), level, where });
  };
  const calls = /(?<![\w$])((?:[A-Za-z_$][\w$]*\??\.)*)(info|warn|error)\s*(?:\?\.)?\(/g;
  for (const file of files) {
    for (const match of file.text.matchAll(calls)) {
      const receiver = match[1] ?? '';
      if (!/(^|\.)log\??\.$/.test(receiver)) {
        continue;
      }
      const level: LogLevel = match[2] === 'warn' ? 'warning' : match[2] === 'error' ? 'error' : 'info';
      const where = `${file.relative}:${lineOf(file.text, match.index)}`;
      const argStart = match.index + match[0].length;
      const literal = readLiteral(file.text, argStart);
      if (literal) {
        add(literal, where, level);
        continue;
      }
      const argument = /^\s*([^),]*)/.exec(file.text.slice(argStart))?.[1]?.trim() ?? '';
      const followed = argumentLiterals(files, file, argument);
      if (followed.length === 0) {
        unread.push({ where, argument });
      }
      for (const found of followed) {
        add(found, where, level);
      }
    }
  }
  return { templates, unread };
}
