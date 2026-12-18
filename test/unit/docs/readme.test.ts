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
  sentences,
  unquoteCell,
  withoutCodeBlocks,
  type DocTable,
} from './docText';
import {
  ARCHIVE_NAME_PATTERN,
  STALE_LOCK_SUFFIX,
  compactBytesText,
  compactRatioText,
  damagedKeepText,
  entryLimitText,
  quietText,
  sizeLimitText,
  staleLockText,
  tempKeepText,
  unreadableArchiveNames,
} from './archiveDocText';
import { scanLogMessages, type LogLevel } from './logMessages';
import { BUILT_IN_EXCLUDE_GROUPS } from '../../../src/core/rules/builtInExcludes';
import { DEFAULT_SETTINGS } from '../../../src/model';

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
  'Metrics',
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

/** The H3s under `## Storage`, in order, apart from Monthly archives, whose place among them is free. */
const STORAGE_H3S: readonly string[] = ['Project mode', 'Folder mode', 'Files outside the workspace', 'File layout', 'Moving history'];

/** The H3 under `## Storage` on monthly zip archives. */
const MONTHLY_ARCHIVES = 'Monthly archives';

/** A key phrase: a pattern, or a text that must appear as written. */
type Phrase = RegExp | string;

/** True when `text` holds every phrase. */
function hasPhrases(text: string, phrases: readonly Phrase[]): boolean {
  return phrases.every((phrase) => (typeof phrase === 'string' ? text.includes(phrase) : phrase.test(text)));
}

/** The Limits bullets of 0.1.2, before archives, each of which must stay word for word. */
const LIMITS_BEFORE_ARCHIVES: readonly string[] = [
  'History Keeper copies files you save or that change on disk. Binary files edited in custom editors, like images, get no history, because it listens to saves of text files and notebooks.',
  'VS Code\'s built-in local history (the Timeline view) is not read, changed or replaced.',
  'The History view lists the open projects only. It never lists other projects\' history or the whole `_external` folder. Open that project to see its history.',
  'Virtual workspaces are not supported, because the copies need files on disk. Remote windows (SSH, containers, WSL) are not supported either.',
  'While a storage move is unfinished, including one that stopped part way and is waiting for a retry or a reload, a project\'s history shows from both places, and new versions go to the old place. `maxVersionsPerFile` can be exceeded until the move completes, because each place is counted on its own.',
  'A second save in the same second replaces the first version, of any kind. A checkpoint is replaced too when a version is made in the same second.',
  'A version held for the end of a window never replaces a version of the same second that isn\'t a plain save: a checkpoint, an original, a safety version, a version with a note or an agent version. The held version is skipped, with a line in the Output channel at debug level.',
  'Versions are named by the second, so with `mergeWindow` above 0 a window whose changes all fall in its first second gives one version: the version kept at the end of the window replaces the first, when that is a plain save. For the same reason, a checkpoint or a safety version made in the same second as a held version written just before it replaces that held version.',
  'A crash or a kill of VS Code can lose up to one window of the latest state, because a held version is only in memory until the window ends. The file itself still has that state. Closing or reloading the window writes the held versions.',
  'A window watches only its own outside files. Files outside the workspace folders are watched when they are open in a tab or got a version in this window, so a change made outside VS Code to one that you never opened or saved there gets no version.',
  'Deleting a file outside the workspace folders, or under `files.watcherExclude`, doesn\'t mark its history as deleted in the History view until you run Refresh.',
  'When one workspace folder sits inside another, versions of the inner folder\'s files that are kept in the outer project\'s storage don\'t show in the History view.',
  'Nested workspace folders count as one group under the outer folder when bursts of changes on disk are counted: a burst in the inner folder skips the waiting changes of the outer one too, and the warning names the outer folder.',
  'On VS Code versions where the workspace watcher follows `files.watcherExclude` (1.81 is one), versions that a program writes into a project\'s `.history` show only after the next Refresh once the ignore question has added `**/.history/**` there. Current stable VS Code still reports the change. Folder mode and `_external` are not affected.',
  '"Not Now" on the ignore question is the same as "Never for This Project" once `.history` exists, because the question comes only when the folder is first created. Add the lines by hand to change your mind.',
  'The safety version of a restore, made while the file has unsaved changes, is the editor\'s text in the file\'s encoding, with its BOM. A checkpoint made while the file has unsaved changes keeps the editor\'s text as UTF-8. When the file uses another encoding, that checkpoint is not byte for byte what the editor would write. A file without unsaved changes is copied as it is on disk.',
  'A change made outside VS Code in the last few seconds before a window closes or reloads gets no version. Closing waits for versions that are already being written, for a checkpoint from Save Checkpoint and for a Restore from the moment you answer until its write is done, the safety version and the restore itself. It doesn\'t wait for a question still on screen, or for changes that wait to be captured.',
  'A rename that only changes letter case, like `Src` to `src`, or a storage folder changed from `/H` to `/h`, is handled on case-insensitive disks, the default on macOS and Windows. On Linux, a case-insensitive mount is unguarded and unverified.',
  'On VS Code builds from before the editor tells extensions a file\'s encoding (1.81 is one), Restore reads an open file\'s encoding from its bytes and `files.encoding`. A file reopened with another encoding, or guessed by `files.autoGuessEncoding`, may be refused or need closing first.',
  'A version restored into an open file takes the file\'s line ending, as pasted text does, so one Undo can bring the old text back. To get a version\'s line endings as they are, close the file and run Restore again.',
  'A file in the storage root with a name that isn\'t a version name is ignored, and a purge never deletes it.',
  'History Keeper reads, writes and deletes inside each storage root only. A link inside a root that leads out of it is refused, and so is a path that can\'t be resolved (a link to nothing, a link loop, a lookup that is denied). The Output channel says so. The link check resolves each folder once per operation, so a link swapped in during one save or move is caught at the next operation.',
  'A folder named `project.json` in a storage root is left alone and warned about once. That root keeps no identity file, so Relocate Project can\'t find its project, until the folder is removed.',
  'The history of a project that was closed during a stopped move stays where it is when you choose Keep Both.',
  'The note that a storage move is unfinished is kept in VS Code\'s workspace state. It survives a reload. A crash of VS Code before that state is saved can lose it. The versions not yet moved then stay at the old place, out of view until the storage settings point there again.',
  'A project that was closed during an unfinished move, and whose folder is gone, is skipped when the move goes to `project` mode, because there is no `.history` to move to. Its leftover history at the other place shows only after Relocate Project.',
  'When a move finds a label (the `.meta.json` file of a version) at the new place, it decides by the label\'s bytes alone whether the move wrote it. A label with exactly the same bytes, written by someone else at the same moment, could be taken for the move\'s own.',
  'When a move takes back its label copy, a label that another program writes at that name at the same moment can end up under a temp name ending in `.hk-tmp` next to the label name. The Output channel names it. If VS Code stops during that step, the entry stays under the temp name too, and nothing is warned about then.',
  'On VS Code\'s disk provider, a rename that must not replace anything first checks the destination, then does a plain rename. If another writer puts a regular file, version or link at that exact name in that short interval, it is overwritten and lost. This applies when a save places a new version, and when history moves (after a rename in VS Code, a storage move or Relocate Project) places a version, its label or another file. A folder that arrives there is still protected: the save or move fails and the folder stays.',
  'A save gets no version when the file changes again while its bytes are read, since the bytes may not be the saved ones. A write from outside VS Code in the same instant as a save\'s read can cost that save its version.',
];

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

    it('has the H3 sections of Storage, in order, with Monthly archives anywhere among them', () => {
      const h3s = headingTexts(sectionText(readme(), 'Storage'), 3);
      assert.deepEqual(
        h3s.filter((name) => name !== MONTHLY_ARCHIVES),
        STORAGE_H3S,
      );
    });

    it('has a ### Monthly archives section under Storage', () => {
      assert.ok(headingTexts(sectionText(readme(), 'Storage'), 3).includes(MONTHLY_ARCHIVES), JSON.stringify(headingTexts(sectionText(readme(), 'Storage'), 3)));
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

    it('links ### Monthly archives from the Contents list, nested under Storage', () => {
      const entries = contentsEntries();
      const storage = entries.findIndex((e) => e.depth === 0 && e.text === 'Storage');
      const end = entries.findIndex((e, i) => i > storage && e.depth === 0);
      const nested = entries.slice(storage + 1, end < 0 ? undefined : end);
      assert.ok(storage >= 0, 'no Storage entry in Contents');
      assert.ok(
        nested.some((e) => e.depth === 1 && e.text === MONTHLY_ARCHIVES && e.anchor === 'monthly-archives'),
        JSON.stringify(nested.map((e) => e.text)),
      );
    });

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

    it('says an agent reads archived history by extracting the archives into a folder outside the project', () => {
      assert.ok(
        proseBlocks(agentsSection()).some((block) => hasPhrases(block, [/\bextract/i, /\b(archives?|zips?)\b/i, /\boutside the project\b/i])),
        'no paragraph or item of For AI agents says that',
      );
    });
  });

  describe('Moving history (under Storage)', () => {
    /** True when one paragraph or bullet of Moving history holds every phrase. */
    function says(phrases: readonly Phrase[]): boolean {
      return proseBlocks(sectionText(readme(), 'Moving history')).some((block) => hasPhrases(block, phrases));
    }

    // Round 4 guards.
    it("says a rename into a storage folder that doesn't take zips (off, or a workspace you haven't trusted) writes plain files, never over a file that exists", () => {
      assert.ok(
        says([/\brename into a storage folder that doesn't take zips\b/i, '`off`', /\bhaven't trusted\b/, /\bplain files\b/i, /\bnever over a file that exists\b/i]),
      );
    });

    it("says history in zips in a workspace you haven't trusted stays under the old name", () => {
      assert.ok(says([/\bhistory in zips in a workspace you haven't trusted\b/i, /\bstays under the old name\b/i]));
    });
  });

  describe('Monthly archives (under Storage)', () => {
    /** The prose blocks of the Monthly archives section. */
    function blocks(): string[] {
      return proseBlocks(sectionText(readme(), MONTHLY_ARCHIVES));
    }

    /** True when one prose block of the section holds every phrase. */
    function says(phrases: readonly Phrase[]): boolean {
      return blocks().some((block) => hasPhrases(block, phrases));
    }

    it(`names a month's archive ${ARCHIVE_NAME_PATTERN}`, () => {
      assert.ok(says([ARCHIVE_NAME_PATTERN]));
    });

    it(`says a month goes on in another part past ${entryLimitText()} entries or ${sizeLimitText()}, the writer's limits`, () => {
      assert.ok(says([entryLimitText(), /\bentries\b/i, sizeLimitText()]), `no paragraph gives ${entryLimitText()} entries and ${sizeLimitText()}`);
    });

    it('says plain history from before moves into the archives in the background', () => {
      assert.ok(says([/\bplain\b/i, /\bbackground\b/i]));
    });

    it('says the checkpoints agents write as plain files are moved into the archive', () => {
      assert.ok(says([/\bagents?\b/i, /\bcheckpoints?\b/i, /\b(archives?|zips?)\b/i]));
    });

    it('says what historyKeeper.storage.archive off does', () => {
      assert.ok(says(['storage.archive', '`off`']));
    });

    it('names the command History: Unpack Archives', () => {
      assert.ok(says(['History: Unpack Archives']));
    });

    it('gives only archive names the code reads, like history-2026-12.2.zip', () => {
      assert.deepEqual(unreadableArchiveNames(readme()), []);
    });

    // Review N4: the numbers come from the archive layer's tunables.
    it(`says a lock left by a crashed window is stale after ${staleLockText()}, as staleMs gives`, () => {
      assert.ok(says([/\bstale\b/i, staleLockText()]), `no paragraph says a lock is stale after ${staleLockText()}`);
    });

    it(`says a .hk-tmp file is deleted once it is ${tempKeepText()} old, as tempKeepMs gives`, () => {
      assert.ok(says(['.hk-tmp', tempKeepText()]), `no paragraph says a .hk-tmp file goes after ${tempKeepText()}`);
    });

    it(`says a zip is compacted once ${compactRatioText()} of it, and at least ${compactBytesText()}, is dead, as compactDeadRatio and compactDeadBytes give`, () => {
      assert.ok(
        says([/\bcompact/i, compactRatioText(), compactBytesText()]),
        `no paragraph gives ${compactRatioText()} and ${compactBytesText()} for compaction`,
      );
    });

    // Review N3: a lock moved aside while it is judged or broken.
    it(`names the ${STALE_LOCK_SUFFIX} files next to the lock`, () => {
      assert.ok(says([STALE_LOCK_SUFFIX]), `the section doesn't name ${STALE_LOCK_SUFFIX}`);
    });

    // Review L8: what Unpack offers while archives are on, and which pass moves which plain version in.
    it('says History: Unpack Archives offers "Unpack and Turn Off", which also sets off, while storage.archive is monthly', () => {
      assert.ok(says(['History: Unpack Archives', 'Unpack and Turn Off', '`off`', '`monthly`']));
    });

    it("says a version kept plain because the zip couldn't be written moves in at the next migration pass", () => {
      assert.ok(says([/\bplain version\b/i, /\b(couldn't|could not|can't|cannot) be written\b/i, /\bmigration pass\b/i]));
    });

    it('says the continuous move of plain versions into the zip is for agent checkpoints only', () => {
      assert.ok(says([/\bagents?\b/i, /\bcheckpoints?\b/i, /\bonly\b/i, /\b(sweep|moves?)\b/i]));
    });

    // Round A3b: what A2b built, checked against its code.
    it(`says the sweep takes an agent checkpoint once it has been quiet for ${quietText()}, as QUIET_MS gives`, () => {
      assert.ok(says([/\bsweep\b/i, /\bquiet for\b/i, quietText()]), `no paragraph says the sweep waits ${quietText()}`);
    });

    it('says the sweep runs only while storage.archive is monthly, so checkpoints stay plain under off', () => {
      assert.ok(says([/\bsweep\b/i, /\bonly while\b/i, '`monthly`', '`off`', /\bstay plain\b/i]));
    });

    it("says the migration and the sweep leave a project's own .history alone until the workspace is trusted", () => {
      assert.ok(says([/\bbackground\b/i, /\bhaven't trusted\b/, /\bproject's own `\.history`/]), 'the migration bullet');
      assert.ok(says([/\bsweep\b/i, /\bhaven't trusted\b/, /\bproject's own `\.history`/]), 'the sweep bullet');
    });

    it('says the migration names in the Output channel how many versions moved in each storage root where any did', () => {
      assert.ok(says([/\bbackground\b/i, /\bOutput channel\b/, /\bhow many\b/i, /\beach storage root\b/i]));
    });

    it('says a plain version whose name a zip holds with other bytes stays plain, named in the Output channel', () => {
      assert.ok(says([/\bother bytes\b/i, /\bstays plain\b/i, /\bOutput channel\b/]));
    });

    it('says the off question comes only when the history holds zips', () => {
      assert.ok(says(['Unpack archived history into plain files?', /\bholds zips\b/i]));
    });
  });

  // HK-56: Unpack walks the open projects, their move locations and external storage. A project that isn't open keeps
  // its zips, which 0.1.x can't read, so every text that sends the user back to 0.1.x says so.
  describe('HK-56: what Unpack covers before going back to 0.1.x', () => {
    /** The key phrases of Unpack's scope, each with what it stands for. */
    const UNPACK_SCOPE: readonly (readonly [string, Phrase])[] = [
      ['the open projects', /\bopen (projects?|folders?|workspaces?)\b/i],
      ['their move locations', /\bmov(e|es|ed|ing)\b/i],
      ['external storage', /`_external`|\bstorage folders?\b/i],
      ['a project that is not open keeps its zips', /\b(not open|isn't open|closed)\b/i],
      ['opening it and unpacking there', /\b(open (it|them|that project|the project|each)|(it's|it is|is|are) opened)\b/i],
      ['the versions named in Left lines', /`Left\b/],
      ['their clash resolved first', /\b(clash|conflict)/i],
    ];

    /** What `text` lacks of Unpack's scope, by what each phrase stands for. */
    function missingScope(text: string): string[] {
      return UNPACK_SCOPE.filter(([, phrase]) => !hasPhrases(text, [phrase])).map(([what]) => what);
    }

    it('HK-56: the Monthly archives bullet on going back to 0.1.x says what Unpack covers and how to finish a project that is not open', () => {
      const bullet = proseBlocks(sectionText(readme(), MONTHLY_ARCHIVES)).find((block) => /\b0\.1\.x\b/.test(block));
      assert.ok(bullet, 'no paragraph of Monthly archives names 0.1.x');
      assert.deepEqual(missingScope(bullet), []);
    });

    it("HK-56: the Commands row of History: Unpack Archives says what it covers and how to finish a project that is not open", () => {
      const table = docTables(sectionText(readme(), 'Commands')).find((candidate) => candidate.header[0] === 'Command');
      assert.ok(table, 'no Commands table');
      const row = table.rows.find((cells) => codeSpans(cells[0] ?? '')[0] === 'historyKeeper.unpackArchives');
      assert.ok(row, 'no row for historyKeeper.unpackArchives');
      assert.deepEqual(missingScope(row.join(' | ')), []);
    });

    it("HK-56: the Limits bullet that 0.1.x doesn't read zips says what Unpack covers and how to finish a project that is not open", () => {
      const bullet = proseBlocks(sectionText(readme(), 'Limits')).find((block) => /\b0\.1\.x\b/.test(block) && block.includes('Unpack Archives'));
      assert.ok(bullet, "no Limits bullet says 0.1.x needs Unpack Archives first");
      assert.deepEqual(missingScope(bullet), []);
    });

    // Purge Old Versions walks the same roots as Unpack: the open projects, their move locations and `_external`.
    /** What a Purge text lacks or still says wrong about its scope. */
    function purgeScopeProblems(text: string): string[] {
      return [
        ...(/\bopen\b[^.]{0,40}\b(projects?|folders?)\b/i.test(text) ? [] : ['it does not name the open projects']),
        ...(text.includes('`_external`') ? [] : ['it does not name `_external`']),
        ...(/\bevery project\b/i.test(text) ? ['it still says every project'] : []),
      ];
    }

    it('HK-56: the File layout text on Purge Old Versions says it covers the open projects and `_external`, not every project', () => {
      const paragraph = proseBlocks(sectionText(readme(), 'File layout')).find((block) => block.includes('Purge Old Versions'));
      assert.ok(paragraph, 'no paragraph of File layout names Purge Old Versions');
      assert.deepEqual(purgeScopeProblems(paragraph), []);
    });

    it('HK-56: the Commands row of History: Purge Old Versions says it covers the open projects and `_external`, not every project', () => {
      const table = docTables(sectionText(readme(), 'Commands')).find((candidate) => candidate.header[0] === 'Command');
      assert.ok(table, 'no Commands table');
      const row = table.rows.find((cells) => codeSpans(cells[0] ?? '')[0] === 'historyKeeper.purge');
      assert.ok(row, 'no row for historyKeeper.purge');
      assert.deepEqual(purgeScopeProblems(row.join(' | ')), []);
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

    // One bullet per point of the archive design's README list, each found by its key phrases.
    const ARCHIVE_LIMITS: readonly (readonly [string, readonly Phrase[]])[] = [
      ["an archive's lock doesn't stop another program from changing it", [/\blocks?\b/i, /\bprograms?\b/i, /\b(archives?|zips?)\b/i]],
      ['two windows that break the same stale lock on a disk without hard links could both write', [/\bstale lock\b/i, /\bhard links?\b/i, /\btwo windows\b/i]],
      ["locks, hard links and fsync may not hold on network drives and synced folders", [/\bnetwork drives?\b/i, /\bsynced folders?\b/i]],
      ['a program reading an archive while History Keeper writes it can see a broken file', [/\bread/i, /\bbroken\b/i, /\b(while|during)\b/i, /\b(archives?|zips?)\b/i]],
      [
        `a torn write loses the version being written, and the damaged copy kept ${damagedKeepText()} can hold deleted versions`,
        [/\b(crash|power loss|torn)\b/i, /\bdamaged\b/i, damagedKeepText(), /\bdeleted\b/i],
      ],
      ['versions dropped by retention or Purge stay as dead bytes until the archive is compacted', [/\bcompact/i, /\b(retention|Purge|daysLimit)\b/]],
      ['backup and sync tools copy the whole month again, and off avoids it', [/\bbackup\b/i, /\bsync\b/i, /\bwhole\b/i, '`off`']],
      ['on Windows, another program holding an archive open makes a save keep a plain version', [/\bWindows\b/, /\bopen\b/i, /\bplain version\b/i]],
      ['history from before the upgrade moves into the archives in the background', [/\bupgrade\b/i, /\bbackground\b/i]],
      ['windows still on 0.1.x write plain files and miss the archives until they reload', [/\b0\.1\.x\b/, /\bwindows?\b/, /\breload/i]],
      ["an agent can't delete its checkpoint as a file once it is in the archive", [/\bagents?\b/i, /\bcheckpoints?\b/i, /\bdelete\b/i]],
      ["0.1.x doesn't read archives, so History: Unpack Archives comes first", [/\b0\.1\.x\b/, 'Unpack Archives']],
    ];
    // Round A3b: the five lines A2b's report asks for, and the 1.81 watcher restart.
    const LIMITS_AFTER_MOVES: readonly (readonly [string, readonly Phrase[]])[] = [
      [
        'Unpack Archives names a version that stays with one Left line per run, which stays after a retry unpacks it',
        ['Unpack Archives', '`Left', /\bonce per run\b/i, /\bretry\b/i],
      ],
      [
        "in a workspace you haven't trusted, Unpack Archives leaves the zips of a project's .history and says why",
        ['Unpack Archives', /\bhaven't trusted\b/, /\bproject's own `\.history`/, /\bOutput channel\b/, /\btrust the workspace\b/i],
      ],
      [
        "in a workspace you haven't trusted, a storage move or Relocate Project that needs zips is refused, and a rename moves nothing",
        [/\bhaven't trusted\b/, /\bstorage move\b/, 'Relocate Project', /\brefused before anything moves\b/i, /\brenam/i, /\bmoves none\b/i],
      ],
      [
        'a storage move stops at a zip that another window holds locked, and the next start asks to finish it',
        [/\banother window\b/i, /\block\b/i, /\bstorage move\b/i, /\bboth places\b/i, /\bnext start\b/i],
      ],
      [
        'leftover .hk-tmp copies of a move into zips that stopped part way go only once the zip holds their bytes',
        ['.hk-tmp', /\bstopped part way\b/i, /\bsame bytes\b/i, /\bfolder\b/i],
      ],
      [
        "on VS Code 1.81, files outside the workspace folders aren't watched after the watcher process restarts, until a reload",
        [/\b1\.81\b/, /\bwatcher process\b/i, /\brestarts\b/i, /\boutside the workspace folders\b/i, /\breloads?\b/i, /\bworkspace files\b/i],
      ],
    ];
    for (const [what, phrases] of [...ARCHIVE_LIMITS, ...LIMITS_AFTER_MOVES]) {
      it(`says ${what}`, () => {
        assert.ok(limits().some((block) => hasPhrases(block, phrases)), `no Limits bullet holds ${phrases.map(String).join(', ')}`);
      });
    }

    for (const line of LIMITS_BEFORE_ARCHIVES) {
      it(`keeps the 0.1.2 bullet word for word: "${line.slice(0, 60)}..."`, () => {
        assert.ok(limits().includes(`- ${line}`), 'the bullet is gone or reworded');
      });
    }
  });

  // The dot rule and the new default excludes: both settings in the table, every default pattern written out where a
  // user can copy it, and a part that explains the dot rule.
  describe('dot files and the default excludes', () => {
    const COLUMNS = ['Setting', 'Values', 'Default', 'What it does'];

    function settingsSection(): string {
      return sectionText(readme(), 'Settings');
    }

    /** The Settings table row of `id`. Fails the test when there is none. */
    function settingRow(id: string): string[] {
      const row = requireTable(settingsSection(), COLUMNS, '## Settings').rows.find((cells) => idOf(cells[0]) === id);
      assert.ok(row, `the Settings table has no row for ${id}`);
      return row;
    }

    /**
     * The patterns of `patterns` that the Settings section doesn't write out: neither as a code span in its prose nor as
     * a JSON string on a line of a code block, like `"**\/.git/**",`.
     */
    function unlisted(patterns: readonly string[]): string[] {
      const section = settingsSection();
      const spans = codeSpans(withoutCodeBlocks(section));
      const blockValues = docCodeBlocks(section)
        .flatMap((block) => block.body.split('\n'))
        .map((line) => line.trim().replace(/,$/, ''));
      return patterns.filter((pattern) => !spans.includes(pattern) && !blockValues.includes(JSON.stringify(pattern)));
    }

    /** The heading of the part on dot files, any level, or undefined. */
    function dotFilesHeading(): { level: number; text: string } | undefined {
      return docHeadings(readme()).find((h) => /\bDot files\b/.test(h.text));
    }

    /** The text of the part on dot files. Fails the test when there is none. */
    function dotFilesPart(): string {
      const heading = dotFilesHeading();
      assert.ok(heading, 'no heading names Dot files');
      return sectionText(readme(), heading.text);
    }

    it('has a Settings row for historyKeeper.excludeDotFiles with the values true and false and the default true', () => {
      const row = settingRow('historyKeeper.excludeDotFiles');
      assert.deepEqual(codeSpans(row[1] ?? '').sort(), ['false', 'true']);
      assert.equal(unquoteCell(row[2] ?? ''), 'true');
    });

    it('has a Settings row for historyKeeper.includeDotFiles, an array of globs', () => {
      const row = settingRow('historyKeeper.includeDotFiles');
      assert.match(row[1] ?? '', /\bglobs?\b/i);
    });

    it('writes out every default pattern of historyKeeper.exclude in the Settings section', () => {
      assert.deepEqual(unlisted(DEFAULT_SETTINGS.exclude), []);
    });

    it('writes out every default exception of historyKeeper.includeDotFiles in the Settings section', () => {
      assert.deepEqual(unlisted(DEFAULT_SETTINGS.includeDotFiles), []);
    });

    it('has a part headed Dot files, an H3 so the H2 outline stays as it is', () => {
      const heading = dotFilesHeading();
      assert.ok(heading, 'no heading names Dot files');
      assert.equal(heading.level, 3, `the Dot files heading is level ${heading.level}`);
    });

    it('names both settings and .env in the Dot files part', () => {
      const part = dotFilesPart();
      const spans = codeSpans(part);
      for (const wanted of ['historyKeeper.excludeDotFiles', 'historyKeeper.includeDotFiles', '.env']) {
        assert.ok(spans.includes(wanted), `the Dot files part has no \`${wanted}\``);
      }
    });

    it('says in the Dot files part that a file in a workspace folder is checked by its path inside that folder', () => {
      assert.match(withoutCodeBlocks(dotFilesPart()), /\binside (that|the|its) (workspace )?folder\b/i);
    });

    // Since the built-in list moved into the code, a list the user sets no longer replaces it: it is added on top.
    it('says that the patterns a user sets in historyKeeper.exclude are added to the built-in list', () => {
      const blocks = proseBlocks(readme()).filter(
        (block) => block.includes('`historyKeeper.exclude`') && /\bbuilt-in\b/i.test(block) && /\b(added|on top|as well)\b/i.test(block),
      );
      assert.ok(blocks.length > 0, 'no paragraph says the patterns in historyKeeper.exclude are added to the built-in list');
    });

    it('names excludeDotFiles in the Settings row of historyKeeper.watchOutsideFiles, next to exclude', () => {
      const cell = settingRow('historyKeeper.watchOutsideFiles')[3] ?? '';
      assert.ok(cell.includes('`exclude`'), cell);
      assert.ok(cell.includes('`excludeDotFiles`'), cell);
    });
  });
});

// Storage limits and built-in excludes (user's request, 2026-12-17): the rows of the changed and new settings, a part
// that lists the built-in patterns and the `!` rule, a part on the storage limit, and the upgrade note. The tests pin
// what must be said, not the sentences.
describe('README: storage limits and built-in excludes', () => {
  const COLUMNS = ['Setting', 'Values', 'Default', 'What it does'];

  /** The Settings table row of `id`. Fails the test when there is none. */
  function settingRow(id: string): string[] {
    const row = requireTable(sectionText(readme(), 'Settings'), COLUMNS, '## Settings').rows.find((cells) => idOf(cells[0]) === id);
    assert.ok(row, `the Settings table has no row for ${id}`);
    return row;
  }

  /** The text of the H3 headed `name`. Fails the test when there is no such heading, or it is not an H3. */
  function part(name: string): string {
    const heading = docHeadings(readme()).find((h) => h.text === name);
    assert.ok(heading, `no heading ${name}`);
    assert.equal(heading.level, 3, `the ${name} heading is level ${heading.level}`);
    return sectionText(readme(), name);
  }

  describe('Settings rows', () => {
    it('has a row for historyKeeper.storage.maxSizeMB with the default 100', () => {
      assert.equal(unquoteCell(settingRow('historyKeeper.storage.maxSizeMB')[2] ?? ''), '100');
    });

    it('says in the row of historyKeeper.storage.maxSizeMB that 0 means no limit', () => {
      const cell = settingRow('historyKeeper.storage.maxSizeMB')[3] ?? '';
      assert.ok(codeSpans(cell).includes('0'), cell);
      assert.match(cell, /\bno limit\b/i);
    });

    it('has a row for historyKeeper.storage.trimOrder that names oldestVersions, newestVersions and oldestFiles', () => {
      assert.deepEqual(codeSpans(settingRow('historyKeeper.storage.trimOrder')[1] ?? '').sort(), ['newestVersions', 'oldestFiles', 'oldestVersions']);
    });

    it('gives historyKeeper.storage.trimOrder the default oldestVersions', () => {
      assert.equal(unquoteCell(settingRow('historyKeeper.storage.trimOrder')[2] ?? ''), 'oldestVersions');
    });

    it('gives historyKeeper.exclude the default []', () => {
      assert.equal(unquoteCell(settingRow('historyKeeper.exclude')[2] ?? ''), '[]');
    });

    it('names the built-in list in the row of historyKeeper.exclude', () => {
      assert.match(settingRow('historyKeeper.exclude')[3] ?? '', /\bbuilt-in\b/i);
    });

    it('gives historyKeeper.maxVersionsPerFile the default 100', () => {
      assert.equal(unquoteCell(settingRow('historyKeeper.maxVersionsPerFile')[2] ?? ''), '100');
    });
  });

  // The parseable shape of the list: under `### Built-in excludes`, a table whose header is `Group | Patterns`, one row
  // per group in the code's order, the group name as written in the code (`TS/JS`, `C/C++`), and every pattern of the
  // group in its own code span, in order: | TS/JS | `**/node_modules/**`, `**/out/**`, ... |
  describe('Built-in excludes', () => {
    it('has an H3 part headed Built-in excludes', () => {
      part('Built-in excludes');
    });

    it('lists the patterns in a table with the columns Group and Patterns', () => {
      requireTable(part('Built-in excludes'), ['Group', 'Patterns'], '### Built-in excludes');
    });

    it('lists the groups of BUILT_IN_EXCLUDE_GROUPS, in order, one row each', () => {
      const rows = requireTable(part('Built-in excludes'), ['Group', 'Patterns'], '### Built-in excludes').rows;
      assert.deepEqual(
        rows.map((row) => unquoteCell(row[0] ?? '')),
        BUILT_IN_EXCLUDE_GROUPS.map((group) => group.name),
      );
    });

    for (const group of BUILT_IN_EXCLUDE_GROUPS) {
      it(`lists every pattern of the ${group.name} group in its row, in code spans, in the code's order`, () => {
        const rows = requireTable(part('Built-in excludes'), ['Group', 'Patterns'], '### Built-in excludes').rows;
        const row = rows.find((cells) => unquoteCell(cells[0] ?? '') === group.name);
        assert.ok(row, `no row for ${group.name}`);
        assert.deepEqual(codeSpans(row[1] ?? ''), [...group.patterns]);
      });
    }

    it('gives an example of an entry that starts with ! and says it takes files back', () => {
      const text = withoutCodeBlocks(part('Built-in excludes'));
      assert.ok(
        codeSpans(text).some((span) => /^!\S/.test(span)),
        'no `!pattern` example in the Built-in excludes part',
      );
      assert.match(text, /\bback\b/i, 'the Built-in excludes part does not say that ! takes files back');
    });

    it('says that a ! entry does not lift the dot rule, naming includeDotFiles', () => {
      const blocks = proseBlocks(part('Built-in excludes')).filter((block) => /`!/.test(block) && block.includes('includeDotFiles'));
      assert.ok(blocks.length > 0, 'no paragraph of the Built-in excludes part names a ! entry and includeDotFiles together');
    });
  });

  describe('Storage limit', () => {
    it('has an H3 part headed Storage limit', () => {
      part('Storage limit');
    });

    it('names historyKeeper.storage.maxSizeMB and historyKeeper.storage.trimOrder', () => {
      const spans = codeSpans(part('Storage limit'));
      for (const wanted of ['historyKeeper.storage.maxSizeMB', 'historyKeeper.storage.trimOrder']) {
        assert.ok(spans.includes(wanted), `the Storage limit part has no \`${wanted}\``);
      }
    });

    it('names the three orders, oldestVersions, newestVersions and oldestFiles', () => {
      const spans = codeSpans(part('Storage limit'));
      for (const wanted of ['oldestVersions', 'newestVersions', 'oldestFiles']) {
        assert.ok(spans.includes(wanted), `the Storage limit part has no \`${wanted}\``);
      }
    });

    it("says the limit covers a project's zips and plain versions together, and that _external counts as its own project", () => {
      const text = withoutCodeBlocks(part('Storage limit'));
      assert.match(text, /\b(zips?|archives?)\b/i);
      assert.match(text, /\bplain\b/i);
      assert.ok(codeSpans(text).includes('_external'), 'the Storage limit part has no `_external`');
    });

    it('says the version just written is never removed', () => {
      assert.match(withoutCodeBlocks(part('Storage limit')), /\bjust (written|saved)\b/i);
    });

    it('says newestVersions keeps the newest version of each file', () => {
      const blocks = proseBlocks(part('Storage limit')).filter((block) => block.includes('`newestVersions`') && /\bnewest version\b/i.test(block) && /\beach file\b/i.test(block));
      assert.ok(blocks.length > 0, 'no paragraph says newestVersions keeps the newest version of each file');
    });

    it('says a trim goes a little under the limit', () => {
      assert.match(withoutCodeBlocks(part('Storage limit')), /\ba little under the limit\b/i);
    });

    it('gives an example in a code block that sets historyKeeper.storage.maxSizeMB', () => {
      const blocks = docCodeBlocks(part('Storage limit')).filter((block) => block.body.includes('"historyKeeper.storage.maxSizeMB"'));
      assert.ok(blocks.length > 0, 'no code block in the Storage limit part sets "historyKeeper.storage.maxSizeMB"');
    });

    it('says existing history over the limit is trimmed at the next save in that project', () => {
      const blocks = proseBlocks(readme()).filter((block) => /\bover the limit\b/i.test(block) && /\bnext save\b/i.test(block));
      assert.ok(blocks.length > 0, 'no paragraph says history over the limit is trimmed at the next save');
    });
  });
});

/** The four settings whose workspace values Restricted Mode ignores (HK-79), by the part after `historyKeeper.`. */
const RESTRICTED_LIMIT_KEYS: readonly string[] = ['daysLimit', 'maxVersionsPerFile', 'storage.maxSizeMB', 'storage.trimOrder'];

/** Whether `block` names a setting by its key, with or without `historyKeeper.` and `storage.` in front. */
function namesSetting(block: string, key: string): boolean {
  return block.includes(key.split('.').pop() ?? key);
}

/** A sentence that limits "no history" to what exclusion stops: automatic capture, from saves or changes on disk, new versions. */
const AUTOMATIC_ONLY = /\bautomatic|\bfrom (saves?|changes)\b|\bnew versions?\b/i;

/** A `!` entry of `historyKeeper.exclude`, shown in a code span or named as taking files back. */
const TAKE_BACK = /`!|\btake-backs?\b|\btakes? (\w+ )?back\b/i;

/** A negation in a sentence: no, not, none, without, or a word ending in n't. Never alone is not one. */
const NEGATION = /\b(no|not|none|without)\b|n't\b/i;

/** What a sentence on Purge and the last save must be about: the protection, or the version it keeps. */
const PROTECTION = /\b(protect\w*|exceptions?|such|keeps?|kept|spares?|just (written|saved)|(last|latest) save)\b/i;

/** The version a save just wrote, however the docs name it. */
const JUST_WRITTEN = /\bjust (written|saved)\b|\b(last|latest) save\b/i;

/** The 60-second grace of a recent save (RECENT_SAVE_GRACE_MS). */
const RECENT_GRACE = /\b(60 seconds|a minute|one minute|60 s)\b/i;

// HK-79, HK-90, HK-91 and the size lock (audit round 2): what the README says about Restricted Mode, about excluded
// files that still hold history, about which trims keep the last save, and about the lock file in a storage root.
describe('README: audit round 2 (HK-79, HK-90, HK-91, size lock)', () => {
  /** The text of the H3 headed `name`. */
  function part(name: string): string {
    return sectionText(readme(), name);
  }

  it('HK-79: says in one paragraph that Restricted Mode uses only the user values of daysLimit, maxVersionsPerFile, storage.maxSizeMB and storage.trimOrder', () => {
    const blocks = proseBlocks(readme()).filter(
      (block) =>
        /\bRestricted Mode\b/.test(block) &&
        /\buser('s)?\b/i.test(block) &&
        /\bonly\b/i.test(block) &&
        RESTRICTED_LIMIT_KEYS.every((key) => namesSetting(block, key)),
    );
    assert.ok(blocks.length > 0, 'no paragraph says Restricted Mode uses only the user values of the four limit settings');
  });

  it('HK-90: says excluding a file stops its automatic history, while older versions, checkpoints and ! entries can still hold history of it', () => {
    const blocks = proseBlocks(readme()).filter(
      (block) =>
        /\bexclu/i.test(block) &&
        /\bautomatic(ally)?\b/i.test(block) &&
        /\b(older|earlier) versions?\b/i.test(block) &&
        /\bcheckpoints?\b/i.test(block) &&
        TAKE_BACK.test(block),
    );
    assert.ok(blocks.length > 0, 'no paragraph says exclusion stops automatic history while older versions, checkpoints and ! entries can hold it');
  });

  it('HK-90: no sentence says a file on the built-in exclude list has no history, without saying it is automatic history that stops', () => {
    const wrong = sentences(readme()).filter(
      (sentence) =>
        /\bexclude list\b|\bbuilt-in (excludes?|list)\b|\bexcluded\b/i.test(sentence) &&
        /\b(has|have|get|gets) no history\b/i.test(sentence) &&
        !AUTOMATIC_ONLY.test(sentence),
    );
    assert.deepEqual(wrong, []);
  });

  it('HK-91: says the version just written is kept only by a trim after a save, and Purge Old Versions has no such protection', () => {
    const blocks = proseBlocks(readme()).filter(
      (block) =>
        JUST_WRITTEN.test(block) &&
        sentences(block).some((sentence) => /\bPurge Old Versions\b/.test(sentence) && NEGATION.test(sentence) && PROTECTION.test(sentence)),
    );
    assert.ok(blocks.length > 0, 'no paragraph says Purge Old Versions has no protection for the version just written');
  });

  it('HK-91: says no size trim, Purge Old Versions included, removes a version saved within the last 60 seconds', () => {
    const blocks = proseBlocks(readme()).filter(
      (block) => RECENT_GRACE.test(block) && /\bPurge Old Versions\b/.test(block) && /\b(trim|size limit)\b/i.test(block) && /\bsaved?\b/i.test(block),
    );
    assert.ok(blocks.length > 0, 'no paragraph says a size trim, Purge Old Versions included, keeps a version saved in the last 60 seconds');
  });

  it('HK-91: names the exceptions to the whole-file order, oldestFiles: the version just written and a version saved in the last 60 seconds', () => {
    const blocks = proseBlocks(part('Storage limit')).filter(
      (block) => block.includes('`oldestFiles`') && /\b(except|unless|but not|stays?|kept|keeps)\b/i.test(block) && (JUST_WRITTEN.test(block) || RECENT_GRACE.test(block)),
    );
    assert.ok(blocks.length > 0, 'no paragraph or example row on `oldestFiles` names the versions it keeps');
  });

  it('HK-91: says a changed limit or order ends the 5-minute wait of a stuck project at once', () => {
    const blocks = proseBlocks(part('Storage limit')).filter(
      (block) =>
        /\b(5|five) minutes?\b/i.test(block) &&
        sentences(block).some(
          (sentence) => /\bchang/i.test(sentence) && /\blimit\b|maxSizeMB/i.test(sentence) && /\border\b|trimOrder/i.test(sentence) && /\b(wait|at once|right away|again)\b/i.test(sentence),
        ),
    );
    assert.ok(blocks.length > 0, 'no paragraph of the Storage limit part says a changed limit or order ends the 5-minute wait');
  });

  it('HK-91: says Purge Old Versions applies daysLimit, maxVersionsPerFile and storage.maxSizeMB together', () => {
    const blocks = proseBlocks(readme()).filter(
      (block) =>
        /\bPurge Old Versions\b|`historyKeeper\.purge`/.test(block) &&
        ['daysLimit', 'maxVersionsPerFile', 'maxSizeMB'].every((key) => block.includes(key)) &&
        /\btogether\b|\ball three\b/i.test(block),
    );
    assert.ok(blocks.length > 0, 'no paragraph or row says Purge Old Versions applies the age, count and size limits together');
  });

  it('size lock: the Storage section names history-0000-01.zip.hk-lock as History Keeper\'s size lock and says to leave it alone', () => {
    const blocks = proseBlocks(sectionText(readme(), 'Storage')).filter(
      (block) => codeSpans(block).includes('history-0000-01.zip.hk-lock') && /\bsize\b/i.test(block) && /\bleave (it|them) alone\b|\bdon't (delete|remove|touch|move)\b/i.test(block),
    );
    assert.ok(blocks.length > 0, 'no paragraph of ## Storage names `history-0000-01.zip.hk-lock` as the size lock to leave alone');
  });
});
