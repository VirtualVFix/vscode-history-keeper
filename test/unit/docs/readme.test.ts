// Keeps README.md in the family's shape (style notes, README) and honest about package.json and the
// source: the Settings and Commands tables follow the manifest, and the Output channel table follows
// the messages the code logs.
import * as assert from 'node:assert/strict';
import {
  AGENT_SCENARIOS,
  codeSpans,
  docCodeBlocks,
  docHeadings,
  docTables,
  headingSlugs,
  headingTexts,
  inOrder,
  proseBlocks,
  readDoc,
  readManifest,
  sectionText,
  unquoteCell,
  withoutCodeBlocks,
  type DocTable,
} from './docText';
import { scanLogMessages, type LogLevel } from './logMessages';

const GUIDE_PATH = 'docs/agents-history-keeper.md';

/** The README's text, read fresh for each caller. */
function readme(): string {
  return readDoc('README.md');
}

/** The H2s of the README, in the order the curator's outline gives them. */
const H2_ORDER: readonly string[] = [
  'Links',
  'More extensions',
  'Contents',
  'Install',
  'What it does',
  'Storage',
  'The History view',
  'Comparing and restoring',
  'Changes made outside VS Code',
  'Keeping .history out of git and search',
  "VS Code's built-in history",
  'Settings',
  'Commands',
  'Keybindings',
  'Output channel',
  'For AI agents',
  'Limits',
];

/** The sections the Contents list leaves out: the ones above it and itself. */
const NOT_IN_CONTENTS: readonly string[] = ['Links', 'More extensions', 'Contents'];

/** The H3s under `## Storage`, in order. */
const STORAGE_H3S: readonly string[] = ['Project mode', 'Folder mode', 'Files outside the workspace', 'File layout', 'Moving history'];

/** The More extensions rows from the style notes: our other released plugins. */
const MORE_EXTENSIONS: readonly (readonly string[])[] = [
  ['[Task Bar](https://github.com/VirtualVFix/vscode-task-bar)', 'Your tasks.json tasks in the status bar, with buttons for the ones you pin'],
  ['[Bookmark Hub](https://github.com/VirtualVFix/vscode-bookmark-hub)', 'Bookmarks in your files, with every project\'s bookmarks in one side bar'],
];

/** The parts of package.json the README is checked against. */
interface SettingSchema {
  default?: unknown;
  enum?: unknown[];
}
interface CommandEntry {
  command: string;
  title: string;
  category?: string;
}
interface Manifest {
  engines: { vscode: string };
  contributes: {
    commands: CommandEntry[];
    menus: { commandPalette?: { command: string; when?: string }[] };
    configuration: { properties: Record<string, SettingSchema> };
  };
}

/** package.json, typed for these tests. */
function manifest(): Manifest {
  return readManifest() as Manifest;
}

/** The commands hidden from the Command Palette with `when: false`. */
function hiddenCommandIds(): Set<string> {
  return new Set(
    (manifest().contributes.menus.commandPalette ?? []).filter((entry) => entry.when === 'false').map((entry) => entry.command),
  );
}

/** The commands a user can run from the Command Palette, in package.json order. */
function paletteCommands(): CommandEntry[] {
  const hidden = hiddenCommandIds();
  return manifest().contributes.commands.filter((entry) => !hidden.has(entry.command));
}

/** The commands only the History view runs: row actions, title actions and the filter menu. */
function treeOnlyCommands(): CommandEntry[] {
  const hidden = hiddenCommandIds();
  return manifest().contributes.commands.filter((entry) => hidden.has(entry.command));
}

/** The palette title of a command, `<category>: <title>`. */
function paletteTitle(entry: CommandEntry): string {
  return entry.category ? `${entry.category}: ${entry.title}` : entry.title;
}

/** The first table of `section` whose header is exactly `columns` (case-insensitive), or undefined. */
function tableWithColumns(section: string, columns: readonly string[]): DocTable | undefined {
  const wanted = columns.map((c) => c.toLowerCase());
  return docTables(section).find(
    (table) => table.header.length === wanted.length && table.header.every((cell, i) => cell.toLowerCase() === wanted[i]),
  );
}

/** Like `tableWithColumns`, failing the test when there is no such table. */
function requireTable(section: string, columns: readonly string[], where: string): DocTable {
  const table = tableWithColumns(section, columns);
  if (!table) {
    throw new Error(`${where} has no table with the columns ${columns.join(', ')}`);
  }
  return table;
}

/** The first code span of a cell: the setting or command id the row is about. */
function idOf(cell: string | undefined): string {
  return codeSpans(cell ?? '')[0] ?? '';
}

/** The text between the H1 and the first H2. */
function headerText(): string {
  const text = readme();
  const firstH2 = docHeadings(text).find((h) => h.level === 2);
  const h1 = docHeadings(text).find((h) => h.level === 1);
  return text
    .split('\n')
    .slice((h1?.line ?? -1) + 1, firstH2?.line)
    .join('\n');
}

/** A badge: `[![alt](image)](link)`. */
interface Badge {
  alt: string;
  image: string;
  link: string;
}

/** The badges between the H1 and the first H2, in order. */
function badges(): Badge[] {
  return [...headerText().matchAll(/\[!\[([^\]]*)\]\(([^)\s]+)\)\]\(([^)\s]+)\)/g)].map((match) => ({
    alt: match[1] ?? '',
    image: match[2] ?? '',
    link: match[3] ?? '',
  }));
}

/** The prose blocks between the H1 and the first H2 that aren't badge lines. */
function introBlocks(): string[] {
  const withoutBadges = headerText()
    .split('\n')
    .filter((line) => !/^\s*\[!\[/.test(line))
    .join('\n');
  return proseBlocks(withoutBadges);
}

/** The `engines.vscode` floor as `major.minor`, such as `1.81`. */
function vscodeFloor(): string {
  const match = /(\d+)\.(\d+)/.exec(manifest().engines.vscode);
  return match ? `${match[1] ?? ''}.${match[2] ?? ''}` : '';
}

/**
 * How a Default cell renders a package.json default. The cell may wrap a single value in backticks.
 * - A non-empty string is its text without quotes: `always`.
 * - The empty string is `""`.
 * - A number or a boolean is its JSON text: `30`, `true`.
 * - An array lists every element in code spans in the cell, or says "see below" (or "listed below")
 *   and then every element is in a code span or a code block of the Settings section. An empty array is `[]`.
 * Returns why the cell doesn't match, or undefined when it does.
 */
function defaultMismatch(cell: string, value: unknown, settingsSection: string): string | undefined {
  if (Array.isArray(value)) {
    const elements = value.map((element) => String(element));
    if (elements.length === 0) {
      return unquoteCell(cell) === '[]' ? undefined : `expected [], got ${cell}`;
    }
    const inCell = codeSpans(cell);
    if (elements.every((element) => inCell.includes(element))) {
      return undefined;
    }
    if (!/\b(see|listed) below\b/i.test(cell)) {
      return `the cell neither lists ${JSON.stringify(elements)} in code spans nor says "see below": ${cell}`;
    }
    const spans = codeSpans(withoutCodeBlocks(settingsSection));
    const blockLines = docCodeBlocks(settingsSection).flatMap((block) => block.body.split('\n'));
    const missing = elements.filter((element) => !spans.includes(element) && !blockLines.some((line) => line.includes(element)));
    return missing.length === 0 ? undefined : `the Settings section doesn't list ${JSON.stringify(missing)} below the table`;
  }
  const expected = typeof value === 'string' ? (value === '' ? '""' : value) : JSON.stringify(value);
  return unquoteCell(cell) === expected ? undefined : `expected ${expected}, got ${cell}`;
}

/** True when a Level cell names `level` and not the other one. */
function levelMatches(cell: string, level: Exclude<LogLevel, 'info'>): boolean {
  const warning = /\bwarn(ing)?\b/i.test(cell);
  const error = /\berror\b/i.test(cell);
  return level === 'warning' ? warning && !error : error && !warning;
}

/** A row of the Output channel table. */
interface OutputRow {
  message: string;
  level: string;
}

/** The rows of the table in `## Output channel` with a Message (or Text) column and a Level column. */
function outputTable(): OutputRow[] | undefined {
  for (const table of docTables(sectionText(readme(), 'Output channel'))) {
    const message = table.header.findIndex((name) => /^(message|text)$/i.test(name));
    const level = table.header.findIndex((name) => /^level$/i.test(name));
    if (message >= 0 && level >= 0) {
      return table.rows.map((row) => ({ message: row[message] ?? '', level: row[level] ?? '' }));
    }
  }
  return undefined;
}

/** Like `outputTable`, failing the test when there is no such table. */
function requireOutputTable(): OutputRow[] {
  const rows = outputTable();
  if (!rows) {
    throw new Error('## Output channel has no table with a Message (or Text) column and a Level column');
  }
  return rows;
}

describe('README (README.md)', () => {
  describe('top', () => {
    it('starts with the H1 History Keeper and has no other H1', () => {
      const text = readme();
      assert.equal(text.split('\n')[0], '# History Keeper');
      assert.deepEqual(headingTexts(text, 1), ['History Keeper']);
    });

    it('has exactly five badges under the H1', () => {
      assert.equal(badges().length, 5, JSON.stringify(badges().map((b) => b.alt)));
    });

    it('orders the badges version, TypeScript, VS Code, license, AI agents', () => {
      const images = badges().map((b) => b.image);
      const checks: [string, (image: string) => boolean][] = [
        ['version (github/package-json)', (image) => image.includes('img.shields.io/github/package-json/v/VirtualVFix/vscode-history-keeper')],
        ['TypeScript (3178C6)', (image) => image.includes('TypeScript') && image.includes('3178C6')],
        ['VS Code (007ACC)', (image) => image.includes('007ACC')],
        ['license', (image) => /license/i.test(image)],
        ['AI agents', (image) => image === 'https://img.shields.io/badge/AI%20agents-supported-3FB950'],
      ];
      const wrong = checks.flatMap(([name, ok], i) => (ok(images[i] ?? '') ? [] : [`badge ${i + 1} should be ${name}, is ${images[i] ?? '(none)'}`]));
      assert.deepEqual(wrong, []);
    });

    it('shows the engines.vscode floor from package.json on the VS Code badge', () => {
      const badge = badges().find((b) => b.image.includes('007ACC'));
      assert.ok(badge, 'no VS Code badge');
      assert.ok(vscodeFloor() !== '' && badge.image.includes(vscodeFloor()), `${badge.image} doesn't show ${vscodeFloor()}`);
    });

    it('links the AI agents badge to the agents guide', () => {
      const badge = badges().find((b) => b.image.includes('AI%20agents-supported-3FB950'));
      assert.ok(badge, 'no AI agents badge');
      assert.equal(badge.link, GUIDE_PATH);
    });

    it('has one intro paragraph between the badges and ## Links', () => {
      assert.equal(introBlocks().length, 1, JSON.stringify(introBlocks()));
      assert.equal(headingTexts(readme(), 2)[0], 'Links');
    });

    it('has no Project files block', () => {
      assert.ok(!/^\*\*Project files\*\*/m.test(withoutCodeBlocks(readme())), 'the README has a **Project files** block');
    });
  });

  describe('outline', () => {
    it('has the H2 sections of the outline, in order', () => {
      assert.deepEqual(headingTexts(readme(), 2), H2_ORDER);
    });

    it('has the H3 sections of Storage, in order', () => {
      assert.deepEqual(headingTexts(sectionText(readme(), 'Storage'), 3), STORAGE_H3S);
    });

    it('puts ## More extensions right after ## Links', () => {
      const h2s = headingTexts(readme(), 2);
      assert.ok(h2s.includes('Links'), 'no ## Links');
      assert.equal(h2s[h2s.indexOf('Links') + 1], 'More extensions');
    });

    it('puts ## Contents right after ## More extensions', () => {
      const h2s = headingTexts(readme(), 2);
      assert.ok(h2s.includes('More extensions'), 'no ## More extensions');
      assert.equal(h2s[h2s.indexOf('More extensions') + 1], 'Contents');
    });

    it('has anchor links only inside ## Contents', () => {
      const text = readme();
      const contents = docHeadings(text).find((h) => h.level === 2 && h.text === 'Contents');
      const end = docHeadings(text).find((h) => contents !== undefined && h.line > contents.line && h.level <= 2);
      const outside = text
        .split('\n')
        .map((line, index) => ({ line, index }))
        .filter(({ index }) => !contents || index <= contents.line || (end !== undefined && index >= end.line));
      const anchors = withoutCodeBlocks(outside.map(({ line }) => line).join('\n'))
        .split('\n')
        .filter((line) => /\]\(#/.test(line.replace(/`[^`]*`/g, '')));
      assert.deepEqual(anchors, []);
    });

    it('ends with ## Limits', () => {
      assert.equal(headingTexts(readme(), 2).at(-1), 'Limits');
    });
  });

  describe('Contents', () => {
    /** An entry of the Contents list: its nesting, link text and anchor. */
    interface ContentsEntry {
      depth: number;
      text: string;
      anchor: string;
    }

    /** The list items of `## Contents`. A line that isn't a `- [text](#anchor)` item fails the test. */
    function contentsEntries(): ContentsEntry[] {
      return sectionText(readme(), 'Contents')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => {
          const match = /^( *)- \[(.+)\]\(#([^)]+)\)$/.exec(line);
          if (!match) {
            throw new Error(`not a Contents item: ${line}`);
          }
          return { depth: (match[1] ?? '').length / 2, text: match[2] ?? '', anchor: match[3] ?? '' };
        });
    }

    /** The ## and ### headings outside code blocks, except Links, More extensions and Contents. */
    function listedHeadings(): { level: number; text: string; slug: string }[] {
      const all = docHeadings(readme());
      const slugs = headingSlugs(all.map((h) => h.text));
      return all
        .map((h, i) => ({ level: h.level, text: h.text, slug: slugs[i] ?? '' }))
        .filter((h) => (h.level === 2 || h.level === 3) && !NOT_IN_CONTENTS.includes(h.text));
    }

    it('leaves More extensions out of the Contents list', () => {
      const linked = contentsEntries().filter((e) => e.text === 'More extensions' || e.anchor === 'more-extensions');
      assert.deepEqual(linked, []);
    });

    it('lists every ## and ### heading except Links, More extensions and Contents, in order, with ### nested two spaces', () => {
      assert.deepEqual(
        contentsEntries().map((e) => [e.depth, e.text]),
        listedHeadings().map((h) => [h.level - 2, h.text]),
      );
    });

    it("links each entry to GitHub's slug of its heading", () => {
      const headings = listedHeadings();
      const wrong = contentsEntries().flatMap((entry, i) => {
        const slug = headings[i]?.slug;
        return entry.anchor === slug ? [] : [`${entry.text}: #${entry.anchor}, expected #${slug ?? '(no heading)'}`];
      });
      assert.deepEqual(wrong, []);
    });
  });

  describe('Settings', () => {
    const COLUMNS = ['Setting', 'Values', 'Default', 'What it does'];

    /** The Settings section. */
    function settingsSection(): string {
      return sectionText(readme(), 'Settings');
    }

    /** The Settings table. */
    function settingsTable(): DocTable {
      return requireTable(settingsSection(), COLUMNS, '## Settings');
    }

    /** The setting ids of the table's rows, in order. */
    function rowIds(): string[] {
      return settingsTable().rows.map((row) => idOf(row[0]));
    }

    it('has a table with the columns Setting, Values, Default and What it does', () => {
      assert.ok(tableWithColumns(settingsSection(), COLUMNS));
    });

    it('lists every setting of package.json', () => {
      const listed = new Set(rowIds());
      const missing = Object.keys(manifest().contributes.configuration.properties).filter((key) => !listed.has(key));
      assert.deepEqual(missing, []);
    });

    it('lists no setting that package.json lacks', () => {
      const properties = manifest().contributes.configuration.properties;
      assert.deepEqual(
        rowIds().filter((id) => !(id in properties)),
        [],
      );
    });

    it('lists each setting once', () => {
      const ids = rowIds();
      assert.deepEqual(
        ids.filter((id, i) => ids.indexOf(id) !== i),
        [],
      );
    });

    it('gives each setting the default from package.json', () => {
      const properties = manifest().contributes.configuration.properties;
      const section = settingsSection();
      const wrong = settingsTable().rows.flatMap((row) => {
        const id = idOf(row[0]);
        const schema = properties[id];
        if (!schema) {
          return [];
        }
        const why = defaultMismatch(row[2] ?? '', schema.default, section);
        return why ? [`${id}: ${why}`] : [];
      });
      assert.deepEqual(wrong, []);
    });

    it('names every enum value of a setting in its Values cell', () => {
      const properties = manifest().contributes.configuration.properties;
      const wrong = settingsTable().rows.flatMap((row) => {
        const id = idOf(row[0]);
        const values = (properties[id]?.enum ?? []).map((value) => String(value));
        const spans = codeSpans(row[1] ?? '');
        const missing = values.filter((value) => !spans.includes(value));
        return missing.length > 0 ? [`${id}: ${missing.join(', ')}`] : [];
      });
      assert.deepEqual(wrong, []);
    });
  });

  describe('Commands', () => {
    const COLUMNS = ['Command', 'Title', 'What it does'];

    /** The Commands table. */
    function commandsTable(): DocTable {
      return requireTable(sectionText(readme(), 'Commands'), COLUMNS, '## Commands');
    }

    it('has a table with the columns Command, Title and What it does', () => {
      assert.ok(tableWithColumns(sectionText(readme(), 'Commands'), COLUMNS));
    });

    it('lists every command the Command Palette shows', () => {
      const listed = new Set(commandsTable().rows.map((row) => idOf(row[0])));
      assert.deepEqual(
        paletteCommands()
          .map((entry) => entry.command)
          .filter((id) => !listed.has(id)),
        [],
      );
    });

    // The table is the palette's list. Commands hidden with `when: false` only run from the History view,
    // so the README covers them in ## The History view (next test) instead.
    it('lists no command that is hidden from the palette or missing from package.json', () => {
      const palette = new Set(paletteCommands().map((entry) => entry.command));
      assert.deepEqual(
        commandsTable()
          .rows.map((row) => idOf(row[0]))
          .filter((id) => !palette.has(id)),
        [],
      );
    });

    it('gives each command its palette title, History: <title>', () => {
      const byId = new Map(manifest().contributes.commands.map((entry) => [entry.command, entry]));
      const wrong = commandsTable().rows.flatMap((row) => {
        const entry = byId.get(idOf(row[0]));
        if (!entry) {
          return [];
        }
        const title = unquoteCell(row[1] ?? '');
        return title === paletteTitle(entry) ? [] : [`${entry.command}: expected "${paletteTitle(entry)}", got "${title}"`];
      });
      assert.deepEqual(wrong, []);
    });

    /** The second table of ## Commands: the commands hidden from the palette, with Command and Title first. */
    function historyViewTable(): DocTable {
      const paletteHeader = COLUMNS.join('|').toLowerCase();
      const table = docTables(sectionText(readme(), 'Commands')).find(
        (t) =>
          t.header.join('|').toLowerCase() !== paletteHeader && /^command$/i.test(t.header[0] ?? '') && /^title$/i.test(t.header[1] ?? ''),
      );
      if (!table) {
        throw new Error('## Commands has no second table with Command and Title columns for the History view commands');
      }
      return table;
    }

    // Commands hidden from the palette run only from the History view. They get a second table under
    // ## Commands, starting with Command and Title (more columns, like Where, are free), titled without
    // the category, as the menus show them.
    it('lists every command hidden from the palette in a second table', () => {
      const listed = new Set(historyViewTable().rows.map((row) => idOf(row[0])));
      assert.deepEqual(
        treeOnlyCommands()
          .map((entry) => entry.command)
          .filter((id) => !listed.has(id)),
        [],
      );
    });

    it('lists only commands hidden from the palette in the second table', () => {
      const hidden = hiddenCommandIds();
      assert.deepEqual(
        historyViewTable()
          .rows.map((row) => idOf(row[0]))
          .filter((id) => !hidden.has(id)),
        [],
      );
    });

    it('gives each command of the second table its menu title', () => {
      const byId = new Map(manifest().contributes.commands.map((entry) => [entry.command, entry]));
      const wrong = historyViewTable().rows.flatMap((row) => {
        const entry = byId.get(idOf(row[0]));
        if (!entry) {
          return [];
        }
        const title = unquoteCell(row[1] ?? '');
        return title === entry.title ? [] : [`${entry.command}: expected "${entry.title}", got "${title}"`];
      });
      assert.deepEqual(wrong, []);
    });
  });

  describe('Output channel', () => {
    // Read at load time, so each message gets a test of its own.
    const scan = scanLogMessages();

    it('finds the logged messages in the source', () => {
      const texts = scan.templates.map((t) => t.text);
      for (const known of ['Skipped a burst of changes on disk', 'is not an absolute path', 'History view refresh failed']) {
        assert.ok(
          texts.some((text) => text.includes(known)),
          `the scan of src/ missed "${known}", so the table check would pass without it`,
        );
      }
    });

    // `src/hooks/index.ts` wraps the channel to keep the lines in test mode: its `log.info(message)`,
    // `log.warn(message)` and `log.error(message)` forward what other modules log, which the scan reads
    // where they are written.
    it('reads the message of every log.info, log.warn and log.error call in src/, except the logger wrapper', () => {
      const unread = scan.unread.filter((call) => !(call.where.startsWith('src/hooks/index.ts:') && call.argument === 'message'));
      assert.deepEqual(
        unread.map((call) => `${call.where}: ${call.argument}`),
        [],
      );
    });

    it('has a table with a Message column and a Level column', () => {
      assert.ok(outputTable(), 'no table under ## Output channel with Message (or Text) and Level columns');
    });

    // Info lines may have rows too, but only warnings and errors must.
    for (const template of scan.templates) {
      const level = template.level;
      if (level === 'info') {
        continue;
      }
      it(`lists "${template.text}" (${template.where}) as ${level === 'warning' ? 'a warning' : 'an error'}`, () => {
        const rows = requireOutputTable().filter((row) => codeSpans(row.message).some((span) => template.pattern.test(span)));
        assert.ok(rows.length > 0, 'no row of the Output channel table has this message in a code span');
        assert.ok(
          rows.some((row) => levelMatches(row.level, level)),
          `the rows for it say ${JSON.stringify(rows.map((r) => r.level))}, expected ${level}`,
        );
      });
    }

    it('lists only messages the source logs', () => {
      const stale = requireOutputTable()
        .filter((row) => !codeSpans(row.message).some((span) => scan.templates.some((t) => t.pattern.test(span))))
        .map((row) => row.message);
      assert.deepEqual(stale, [], 'these rows match no message the source logs');
    });
  });

  describe('For AI agents', () => {
    /** The For AI agents section. */
    function agentsSection(): string {
      return sectionText(readme(), 'For AI agents');
    }

    it('links the agents guide', () => {
      assert.ok(agentsSection().includes(`](${GUIDE_PATH})`), `no link to ${GUIDE_PATH}`);
    });

    it('gives a fenced snippet that points to the agents guide', () => {
      const blocks = docCodeBlocks(agentsSection()).filter((block) => block.body.includes('agents-history-keeper.md'));
      assert.ok(blocks.length > 0, 'no code block in For AI agents names agents-history-keeper.md');
    });

    it('names AGENTS.md or CLAUDE.md as the place for the snippet', () => {
      const prose = withoutCodeBlocks(agentsSection());
      assert.ok(prose.includes('AGENTS.md') || prose.includes('CLAUDE.md'), 'the section names neither AGENTS.md nor CLAUDE.md');
    });

    it('lists the five agent scenarios, one item each, in the order of the guide', () => {
      const items = proseBlocks(agentsSection()).filter((block) => /^[-*] /.test(block));
      assert.deepEqual(inOrder(items, AGENT_SCENARIOS), []);
    });
  });

  describe('More extensions', () => {
    /** The More extensions section. */
    function moreSection(): string {
      return sectionText(readme(), 'More extensions');
    }

    it('starts with the table, with no intro line', () => {
      const first = moreSection()
        .split('\n')
        .find((line) => line.trim() !== '');
      assert.equal(first?.trim(), '| Extension | What it does |');
    });

    it('has exactly the Task Bar and Bookmark Hub rows', () => {
      const [table] = docTables(moreSection());
      assert.ok(table, 'no table under ## More extensions');
      assert.deepEqual(table.rows, MORE_EXTENSIONS);
    });

    it('has no row for History Keeper itself', () => {
      assert.ok(!/History Keeper|vscode-history-keeper/.test(moreSection()));
    });
  });

  describe('Limits', () => {
    /** The prose blocks of the Limits section. */
    function limits(): string[] {
      return proseBlocks(sectionText(readme(), 'Limits'));
    }

    it('says deletions outside the workspace folders or under files.watcherExclude show only after a refresh', () => {
      assert.ok(limits().some((block) => /\bdelet/i.test(block) && /files\.watcherExclude/.test(block) && /\brefresh/i.test(block)));
    });

    it("says a nested workspace folder's versions kept in the outer project don't show in the view", () => {
      assert.ok(limits().some((block) => /\bnested\b|\binside another\b/i.test(block) && /\bversions?\b/i.test(block)));
    });

    it('says versions written into .history from outside show on 1.81 (or with .history in files.watcherExclude) only at a refresh', () => {
      assert.ok(
        limits().some(
          (block) => block.includes('.history') && (/\b1\.81\b/.test(block) || /files\.watcherExclude/.test(block)) && /\brefresh/i.test(block),
        ),
      );
    });
  });
});
