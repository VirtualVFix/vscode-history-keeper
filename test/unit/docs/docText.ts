// Text helpers for the doc tests: sections, prose blocks, tables and links of a Markdown file, the
// style checks every doc shares, and the guard against names of other products. No `vscode` import.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';

/** The repository root, from `out/test/unit/docs` or any other folder under `out/`. */
export function repoRoot(): string {
  let dir = __dirname;
  while (path.basename(dir) !== 'out') {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`no out/ folder above ${__dirname}`);
    }
    dir = parent;
  }
  return path.dirname(dir);
}

/** The text of a file, by its path from the repository root. */
export function readDoc(relativePath: string): string {
  return readFileSync(path.join(repoRoot(), relativePath), 'utf8');
}

/** package.json, parsed. */
export function readManifest(): unknown {
  return JSON.parse(readDoc('package.json')) as unknown;
}

/** True for a line that opens or closes a fenced code block. */
function isFence(line: string): boolean {
  return line.trimStart().startsWith('```');
}

/** A heading outside code blocks. */
export interface DocHeading {
  level: number;
  text: string;
  /** 0-based line index. */
  line: number;
}

/** Every Markdown heading outside fenced code blocks. */
export function docHeadings(text: string): DocHeading[] {
  const found: DocHeading[] = [];
  let inFence = false;
  text.split('\n').forEach((line, index) => {
    if (isFence(line)) {
      inFence = !inFence;
      return;
    }
    const match = /^(#{1,6}) (.+)$/.exec(line);
    if (!inFence && match?.[1] && match[2]) {
      found.push({ level: match[1].length, text: match[2].trim(), line: index });
    }
  });
  return found;
}

/** The texts of the headings of one level, in order. */
export function headingTexts(text: string, level: number): string[] {
  return docHeadings(text)
    .filter((h) => h.level === level)
    .map((h) => h.text);
}

/**
 * GitHub's anchor for a heading: lowercase, inline code marks and punctuation dropped (letters, digits,
 * `_`, `-` and spaces stay), each space turned into a hyphen.
 */
export function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '')
    .replace(/ /g, '-');
}

/** The anchors of `headings` in document order: a repeated slug gets `-1`, `-2` and so on, as on GitHub. */
export function headingSlugs(headings: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return headings.map((heading) => {
    const base = githubSlug(heading);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  });
}

/** The text under the first heading `name` (any level) up to the next heading of the same or a higher level. */
export function sectionText(text: string, name: string | RegExp): string {
  const all = docHeadings(text);
  const start = all.find((h) => (typeof name === 'string' ? h.text === name : name.test(h.text)));
  if (!start) {
    throw new Error(`no heading ${String(name)}`);
  }
  const end = all.find((h) => h.line > start.line && h.level <= start.level);
  return text.split('\n').slice(start.line + 1, end?.line).join('\n');
}

/** A fenced code block. */
export interface DocCodeBlock {
  /** The info string after the opening fence, such as `jsonc`. */
  lang: string;
  /** The lines between the fences, joined with `\n`. */
  body: string;
}

/** Every fenced code block of `text`, in order. */
export function docCodeBlocks(text: string): DocCodeBlock[] {
  const blocks: DocCodeBlock[] = [];
  let open: { lang: string; lines: string[] } | undefined;
  for (const line of text.split('\n')) {
    if (open) {
      if (isFence(line)) {
        blocks.push({ lang: open.lang, body: open.lines.join('\n') });
        open = undefined;
      } else {
        open.lines.push(line);
      }
    } else if (isFence(line)) {
      open = { lang: line.trim().slice(3).trim(), lines: [] };
    }
  }
  return blocks;
}

/**
 * The prose blocks of `text` outside code blocks: paragraphs, list items and table rows, each joined
 * into one line. Headings are left out. A list item keeps its continuation lines.
 */
export function proseBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) {
      blocks.push(current.join(' ').trim());
      current = [];
    }
  };
  let inFence = false;
  for (const line of text.split('\n')) {
    if (isFence(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '' || /^#{1,6} /.test(trimmed)) {
      flush();
      continue;
    }
    if (/^([-*] |\d+\. |\||> )/.test(trimmed)) {
      flush();
    }
    current.push(trimmed);
  }
  flush();
  return blocks;
}

/** The sentences of every prose block of `text`. A period inside a number such as 1.81 doesn't end one. */
export function sentences(text: string): string[] {
  return proseBlocks(text).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z`"([*])/));
}

/** `text` without fenced code blocks and inline code spans, for checks that apply to prose only. */
export function proseOnly(text: string): string {
  const lines: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (isFence(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      lines.push(line.replace(/`[^`]*`/g, ''));
    }
  }
  return lines.join('\n');
}

/** `text` without fenced code blocks; inline code stays. */
export function withoutCodeBlocks(text: string): string {
  const lines: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (isFence(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      lines.push(line);
    }
  }
  return lines.join('\n');
}

/** Cells of a Markdown table row, split at unescaped pipes. A `\|` inside a cell stays as written. */
export function tableCells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

/** A Markdown table: its header cells and its body rows. */
export interface DocTable {
  header: string[];
  rows: string[][];
}

/** Every Markdown table of `text` outside code blocks, in order. */
export function docTables(text: string): DocTable[] {
  const lines = withoutCodeBlocks(text).split('\n');
  const tables: DocTable[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = lines[i] ?? '';
    if (!header.trim().startsWith('|') || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      continue;
    }
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      const line = lines[j] ?? '';
      if (!line.trim().startsWith('|')) {
        break;
      }
      rows.push(tableCells(line));
    }
    tables.push({ header: tableCells(header), rows });
    i = j - 1;
  }
  return tables;
}

/** The inline code spans of `text`, with `\|` unescaped. */
export function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => (match[1] ?? '').replace(/\\\|/g, '|'));
}

/** Escapes `text` for a RegExp. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The plan's five agent scenarios, in order, each with a loose keyword its heading or item must hold. */
export const AGENT_SCENARIOS: readonly (readonly [string, RegExp])[] = [
  ['recover lost code', /\b(recover|lost)\b/i],
  ['see recent changes', /\brecent\b/i],
  ['checkpoint before a risky edit', /\bcheckpoints?\b/i],
  ['its own edits get history', /\bedits?\b/i],
  ['bring back a deleted file', /\bdeleted?\b/i],
];

/**
 * Matches `wanted` against `texts` in order: each pattern must match a text after the one the pattern
 * before it matched. Returns the names that found no such text.
 */
export function inOrder(texts: readonly string[], wanted: readonly (readonly [string, RegExp])[]): string[] {
  const missing: string[] = [];
  let from = 0;
  for (const [name, pattern] of wanted) {
    const index = texts.findIndex((text, i) => i >= from && pattern.test(text));
    if (index < 0) {
      missing.push(name);
    } else {
      from = index + 1;
    }
  }
  return missing;
}

/** A cell's text without one pair of surrounding backticks, for cells that hold a single value. */
export function unquoteCell(cell: string): string {
  const match = /^`([^`]*)`$/.exec(cell.trim());
  return (match ? (match[1] ?? '') : cell.trim()).replace(/\\\|/g, '|');
}

/** A Markdown link or image outside code. */
export interface DocLink {
  /** The link target as written, without a title. */
  target: string;
  /** 1-based line number. */
  line: number;
}

/** Every inline link and image target of `text`, outside fenced code and inline code. */
export function docLinks(text: string): DocLink[] {
  const found: DocLink[] = [];
  proseOnly(text)
    .split('\n')
    .forEach((line, index) => {
      for (const match of line.matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
        const raw = match[1] ?? '';
        found.push({ target: raw.startsWith('<') ? raw.slice(1, -1) : raw, line: index + 1 });
      }
    });
  return found;
}

/** True for a link that leaves the repository: a URL with a scheme, or a protocol-relative one. */
export function isExternalLink(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//');
}

/**
 * The relative links of the doc at `relativePath` whose file doesn't exist, as `line: target`.
 * A fragment or query is dropped before the check, and a bare `#anchor` is skipped.
 */
export function brokenRelativeLinks(relativePath: string): string[] {
  const docDir = path.dirname(path.join(repoRoot(), relativePath));
  return docLinks(readDoc(relativePath)).flatMap(({ target, line }) => {
    if (isExternalLink(target) || target.startsWith('#')) {
      return [];
    }
    const file = decodeURIComponent(target.replace(/[#?].*$/, ''));
    return existsSync(path.resolve(docDir, file)) ? [] : [`${line}: ${target}`];
  });
}

/** The words the user's writing rules ban, with their usual forms. */
const BANNED_WORDS =
  /\b(delv(?:e|es|ed|ing)|tapestr(?:y|ies)|landscapes?|realms?|embark\w*|vibrant\w*|beacons?|symphon\w*|testaments?|treasure troves?|game[- ]changers?|groundbreaking|revolutioni[sz]\w*|supercharg\w*|captivat\w*|seamless\w*|elevat\w*|embrac\w*|navigat\w*|leverag\w*|pivotal|crucial\w*|foster\w*|underscor\w*|showcas\w*|bolster\w*|ever-evolving|multifaceted|holistic\w*|synerg\w*|nuanced|robust\w*|comprehensive\w*)\b/gi;

/** Decodes a list of base64-encoded regex sources and their flags. */
function decodePatterns(list: readonly (readonly [string, string])[]): RegExp[] {
  return list.map(([source, flags]) => new RegExp(Buffer.from(source, 'base64').toString('utf8'), flags));
}

/**
 * Names that no file of the repository may hold: the extensions our plugins replace and their authors,
 * and coding tools and agents. File names that tools read, like `CLAUDE.md` and `AGENTS.md`, are fine.
 * The patterns are kept base64-encoded on purpose: the repo names no other extension or product, so
 * the names must not be readable or found by a text search here either. Each entry is the encoded
 * regex source and its flags.
 */
const OTHER_EXTENSIONS_AND_AGENTS: readonly RegExp[] = decodePatterns([
  ['YWN0Ym95MTY4', 'gi'],
  ['XGJ2c2NvZGUtdGFza3NcYg==', 'g'],
  ['XGJUYXNrcyBleHRlbnNpb25cYg==', 'gi'],
  ['YWxlZnJhZ25hbmk=', 'gi'],
  ['bG9jYWwtaGlzdG9yeQ==', 'gi'],
  ['XGJ6YWJlbFxi', 'gi'],
  ['XGJMb2NhbCBIaXN0b3J5XGI=', 'g'],
  ['XGJDbGF1ZGVcYg==', 'g'],
  ['XGJjbGF1ZGUgY29kZVxi', 'gi'],
  ['XGJDb2RleFxi', 'g'],
  ['XGJDb3BpbG90XGI=', 'gi'],
  ['XGJDaGF0R1BUXGI=', 'g'],
  ['XGJHZW1pbmlcYg==', 'g'],
  ['XGJXaW5kc3VyZlxi', 'g'],
]);

/**
 * Build and test tools the docs don't name either, though the repo's own build files use some of them.
 * Encoded like the list above.
 */
const BUILD_TOOLS: readonly RegExp[] = decodePatterns([
  ['XGJWaXRlc3RcYg==', 'g'],
  ['XGJWaXRlXGI=', 'g'],
  ['XGJlc2J1aWxkXGI=', 'g'],
  ['XGJ3ZWJwYWNrXGI=', 'gi'],
  ['XGJKZXN0XGI=', 'g'],
]);

/** Every match of `patterns` in `text`. */
function matchesOf(patterns: readonly RegExp[], text: string): string[] {
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[0]));
}

/** Lines of `text` (1-based number and text) that hold an em dash. */
export function emDashLines(text: string): string[] {
  return text.split('\n').flatMap((line, index) => (line.includes('\u2014') ? [`${index + 1}: ${line}`] : []));
}

/** Lines of `text` (1-based number and text) that hold an en dash. */
export function enDashLines(text: string): string[] {
  return text.split('\n').flatMap((line, index) => (line.includes('\u2013') ? [`${index + 1}: ${line}`] : []));
}

/** Banned words in the prose of `text`, outside code. */
export function bannedWords(text: string): string[] {
  return [...proseOnly(text).matchAll(BANNED_WORDS)].map((match) => match[0]);
}

/** Names of other extensions, products or build tools anywhere in a doc's `text`, code included. */
export function otherProducts(text: string): string[] {
  return [...matchesOf(OTHER_EXTENSIONS_AND_AGENTS, text), ...matchesOf(BUILD_TOOLS, text)];
}

/** Names of other extensions or agent products anywhere in `text`, for any file of the repository. */
export function otherExtensionsAndAgents(text: string): string[] {
  return matchesOf(OTHER_EXTENSIONS_AND_AGENTS, text);
}

/**
 * The repository's text files, from the root: tracked ones and new ones git doesn't ignore, so a file
 * is checked before its first commit. Files deleted from the working tree, binary files (a NUL byte in
 * the first 8 KB) and `package-lock.json`, whose package names aren't ours to choose, are left out.
 */
export function repoTextFiles(): string[] {
  const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: repoRoot(),
    encoding: 'utf8',
  });
  const unique = [...new Set(output.split('\0').filter((name) => name !== ''))];
  return unique.filter((name) => {
    if (path.basename(name) === 'package-lock.json') {
      return false;
    }
    const full = path.join(repoRoot(), name);
    if (!existsSync(full) || !statSync(full).isFile()) {
      return false;
    }
    return !readFileSync(full).subarray(0, 8192).includes(0);
  });
}
