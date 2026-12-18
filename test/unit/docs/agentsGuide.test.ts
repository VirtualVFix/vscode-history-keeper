// Keeps docs/agents-history-keeper.md in the shape the style notes give every agents guide: scenarios
// first as numbered steps, then rules, an example and a checklist, plus the facts the plan asks it to
// give. The commands it gives run in agentsGuideCommands.test.ts.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { DEFAULT_BURST } from '../../../src/core/rules/burst';
import {
  ARCHIVE_NAME_PATTERN,
  ARCHIVE_PART_PATTERN,
  STALE_LOCK_SUFFIX,
  archiveChangingLines,
  damagedKeepText,
  entryLimitText,
  quietText,
  sizeLimitText,
  unreadableArchiveNames,
} from './archiveDocText';
import {
  AGENT_SCENARIOS,
  codeSpans,
  docCodeBlocks,
  docLinks,
  docTables,
  headingTexts,
  inOrder,
  isExternalLink,
  proseBlocks,
  readDoc,
  readManifest,
  repoRoot,
  sectionText,
  sentences,
  unquoteCell,
  withoutCodeBlocks,
} from './docText';

const GUIDE_PATH = 'docs/agents-history-keeper.md';

/** The guide's text, read fresh for each caller. */
function guide(): string {
  return readDoc(GUIDE_PATH);
}

/** A key phrase: a pattern, or a text that must appear as written. */
type Phrase = RegExp | string;

/** The phrases of `phrases` that `text` lacks, as strings for the failure message. */
function missingPhrases(text: string, phrases: readonly Phrase[]): string[] {
  return phrases.filter((phrase) => (typeof phrase === 'string' ? !text.includes(phrase) : !phrase.test(text))).map(String);
}

/** The places `text` names the `ln` command (HK-01: the guide publishes with `link`): a `ln` code span, or `ln --` and `ln -s`. */
function lnMentions(text: string): string[] {
  return [...text.matchAll(/`ln`|`ln [^`]*`|(?:^|[\s(])ln --?\w*/gm)].map((match) => match[0].trim());
}

/** The top-level items of `## Rules` by number: each item's lines, code included, up to the next top-level number. */
function rules(): Map<number, string> {
  const found = new Map<number, string[]>();
  let current: string[] | undefined;
  for (const line of sectionLines('Rules')) {
    const match = /^(\d+)\. /.exec(line);
    if (match) {
      current = [line];
      found.set(Number(match[1]), current);
    } else {
      current?.push(line);
    }
  }
  return new Map([...found].map(([number, lines]) => [number, lines.join('\n')]));
}

/** The prose of Rule `number`, without its code blocks. Fails the test when there is no such rule. */
function ruleProse(number: number): string {
  const rule = rules().get(number);
  if (rule === undefined) {
    throw new Error(`## Rules has no item ${number}`);
  }
  return withoutCodeBlocks(rule);
}

/** The text between the end of the locate block and `### 1. Recover lost code`: the part on reading archives. */
function readingPart(): string {
  const lines = guide().split('\n');
  const marker = lines.findIndex((line) => /^\s*<!-- sh: locate -->\s*$/.test(line));
  const open = lines.findIndex((line, i) => marker >= 0 && i > marker && line.trimStart().startsWith('```'));
  const close = lines.findIndex((line, i) => open >= 0 && i > open && line.trimStart().startsWith('```'));
  const scenario = lines.findIndex((line) => line === '### 1. Recover lost code');
  if (close < 0 || scenario < close) {
    throw new Error('no locate block followed by ### 1. Recover lost code');
  }
  return lines.slice(close + 1, scenario).join('\n');
}

/** The prose blocks between the H1 and the first H2, without the table of contents. */
function introBlocks(): string[] {
  const lines = guide().split('\n');
  const firstH2 = lines.findIndex((line) => line.startsWith('## '));
  return proseBlocks(lines.slice(1, firstH2 < 0 ? undefined : firstH2).join('\n')).filter(
    (block) => !block.startsWith('>') && !block.startsWith('**'),
  );
}

/** The schema of a setting in package.json. */
interface SettingSchema {
  default?: unknown;
  enum?: unknown[];
}

/** The schema of `id` in package.json. Fails the test when package.json lacks it. */
function settingSchema(id: string): SettingSchema {
  const manifest = readManifest() as { contributes: { configuration: { properties: Record<string, SettingSchema> } } };
  const schema = manifest.contributes.configuration.properties[id];
  if (!schema) {
    throw new Error(`package.json has no setting ${id}`);
  }
  return schema;
}

/** The H2s of the guide without Links, which only holds external links. */
function contentSections(): string[] {
  return headingTexts(guide(), 2).filter((name) => name !== 'Links');
}

/** The lines of a section, by its heading text. */
function sectionLines(name: string): string[] {
  return sectionText(guide(), name).split('\n');
}

/** True when a list of lines holds a numbered list that starts at 1. */
function hasNumberedList(lines: readonly string[]): boolean {
  return lines.some((line) => /^1\. \S/.test(line));
}

/**
 * The text of each numbered `### N. ` scenario under `## Scenarios`: heading and body, up to the next `###`. An
 * unnumbered `###`, like one over the part on reading archives, is not a scenario.
 */
function scenarios(): { heading: string; body: string[] }[] {
  const lines = sectionLines('Scenarios');
  const starts = lines.flatMap((line, index) => (line.startsWith('### ') ? [index] : []));
  return starts
    .map((start, i) => ({ heading: (lines[start] ?? '').slice(4).trim(), body: lines.slice(start + 1, starts[i + 1]) }))
    .filter((scenario) => /^\d+\. /.test(scenario.heading));
}

/** The H2 whose name says it holds the example. */
function exampleSection(): string | undefined {
  return contentSections().find((name) => /\bexamples?\b/i.test(name));
}

describe('agents guide (docs/agents-history-keeper.md)', () => {
  describe('structure', () => {
    it('puts ## Scenarios first, after Links', () => {
      assert.equal(contentSections()[0], 'Scenarios');
    });

    it('puts ## Rules right after ## Scenarios', () => {
      assert.equal(contentSections()[1], 'Rules');
    });

    it('has an example section after Rules and before the checklist', () => {
      const sections = contentSections();
      const example = exampleSection();
      assert.ok(example, `no H2 names an example: ${JSON.stringify(sections)}`);
      const at = sections.indexOf(example);
      assert.ok(at > sections.indexOf('Rules') && at < sections.length - 1, JSON.stringify(sections));
    });

    it('ends with ## Checklist', () => {
      assert.equal(contentSections().at(-1), 'Checklist');
    });
  });

  describe('Scenarios', () => {
    it('has exactly five scenarios', () => {
      assert.equal(scenarios().length, 5, JSON.stringify(scenarios().map((s) => s.heading)));
    });

    it("has the plan's scenarios in order: recover lost code, recent changes, checkpoint, own edits, deleted file", () => {
      assert.deepEqual(
        inOrder(
          scenarios().map((s) => s.heading),
          AGENT_SCENARIOS,
        ),
        [],
      );
    });

    it('gives every scenario numbered steps', () => {
      const without = scenarios()
        .filter((s) => !hasNumberedList(s.body))
        .map((s) => s.heading);
      assert.deepEqual(without, []);
    });
  });

  describe('Rules', () => {
    it('gives the rules as a numbered list', () => {
      assert.ok(hasNumberedList(sectionLines('Rules')), 'no "1. " line under ## Rules');
    });
  });

  describe('Example', () => {
    it('shows the example in a code block', () => {
      const name = exampleSection();
      assert.ok(name, 'no example section');
      assert.ok(docCodeBlocks(sectionText(guide(), name)).length > 0, `## ${name} has no code block`);
    });
  });

  describe('Checklist', () => {
    /** The list items of the checklist. */
    function items(): string[] {
      return sectionLines('Checklist').filter((line) => /^\s*[-*] /.test(line));
    }

    it('has checklist items', () => {
      assert.ok(items().length > 0, 'no list items under ## Checklist');
    });

    it('writes every item as a - [ ] checkbox', () => {
      assert.deepEqual(
        items().filter((line) => !line.startsWith('- [ ] ')),
        [],
      );
    });
  });

  describe('table of contents', () => {
    /** The relative link targets of the blockquote lines above the first H2. */
    function tocTargets(): string[] {
      const text = guide();
      const firstH2 = text.split('\n').findIndex((line) => line.startsWith('## '));
      const top = text
        .split('\n')
        .slice(0, firstH2 < 0 ? undefined : firstH2)
        .filter((line) => line.startsWith('> '))
        .join('\n');
      return docLinks(top)
        .map((link) => link.target)
        .filter((target) => !isExternalLink(target));
    }

    it('has a table of contents with links to project files', () => {
      assert.ok(tocTargets().length > 0, 'no "> [name](path): ..." line above the first H2');
    });

    it('links only to files that exist', () => {
      const dir = path.join(repoRoot(), 'docs');
      assert.deepEqual(
        tocTargets().filter((target) => !existsSync(path.resolve(dir, decodeURIComponent(target.replace(/[#?].*$/, ''))))),
        [],
      );
    });
  });

  // The plan's Agent scenarios, item 4: what the guide must tell an agent so it can find and write history.
  describe('facts from the plan', () => {
    it('says files outside the workspace keep history under _external', () => {
      assert.ok(guide().includes('_external'));
    });

    it('HK-17: says a disk version is kept about one burst window after the last change, not after one quiet second', () => {
      const text = guide();
      const seconds = DEFAULT_BURST.windowMs / 1000;
      assert.ok(text.includes(`about ${seconds} seconds after`), `no word that a disk version comes about ${seconds} seconds after the change`);
      for (const stale of [/quiet for one second, it keeps/, /after a second without another change/, /after two seconds/i, /Wait two seconds/]) {
        assert.doesNotMatch(text, stale);
      }
    });

    it('names the sidecar file .meta.json', () => {
      assert.ok(guide().includes('.meta.json'));
    });

    it('shows how a sidecar marks what an agent wrote, "source": "agent"', () => {
      assert.match(guide(), /"source":\s*"agent"/);
    });

    it('shows the version name format with its 14-digit timestamp', () => {
      assert.match(guide(), /_\d{14}\b/);
    });

    it('says to write a checkpoint under a temporary name, then rename it', () => {
      const text = guide();
      assert.ok(/\btemp(orary)?\b/i.test(text) && /\brenam(e|es|ing)\b/i.test(text), 'no word on a temp name and a rename');
    });

    it("gives VS Code's storage folder of the extension on macOS, Linux and Windows", () => {
      const text = guide();
      const checks: [string, RegExp][] = [
        ['macOS', /Library\/Application Support\/Code/],
        ['Linux', /\.config\/Code/],
        ['Windows', /APPDATA|AppData/],
        ['extension id', /virtualvfix\.vscode-history-keeper/],
      ];
      const missing = checks.flatMap(([name, pattern]) => (pattern.test(text) ? [] : [name]));
      assert.deepEqual(missing, []);
    });
  });

  // Dot files get no history unless an exception lists them: the guide's rule on excluded files covers them, scenario 4
  // says an agent's own edits to them get none, and the Settings table has both settings.
  describe('dot files', () => {
    /** The guide's Settings row of `id`. Fails the test when there is none. */
    function settingRow(id: string): string[] {
      const table = docTables(sectionText(guide(), 'Settings')).find((t) => (t.header[0] ?? '').toLowerCase() === 'setting');
      assert.ok(table, '## Settings has no table that starts with a Setting column');
      const row = table.rows.find((cells) => codeSpans(cells[0] ?? '')[0] === id);
      assert.ok(row, `the Settings table has no row for ${id}`);
      return row;
    }

    it('lists historyKeeper.excludeDotFiles in the Settings table with the default package.json gives', () => {
      const row = settingRow('historyKeeper.excludeDotFiles');
      assert.equal(unquoteCell(row[2] ?? ''), String(settingSchema('historyKeeper.excludeDotFiles').default));
    });

    it('lists historyKeeper.includeDotFiles in the Settings table', () => {
      settingRow('historyKeeper.includeDotFiles');
    });

    it('names historyKeeper.excludeDotFiles in the rule that tells an agent to skip the files historyKeeper.exclude matches', () => {
      const rule = [...rules().values()].find((text) => text.includes('`historyKeeper.exclude`') && /\bskip\b/i.test(text));
      assert.ok(rule, 'no rule names `historyKeeper.exclude` and says to skip');
      assert.ok(rule.includes('`historyKeeper.excludeDotFiles`'), 'the rule on excluded files does not name `historyKeeper.excludeDotFiles`');
    });

    it('says in scenario 4 that edits to dot files get no history unless historyKeeper.includeDotFiles lists them', () => {
      const own = scenarios().find((s) => /^4\. /.test(s.heading));
      assert.ok(own, 'no scenario 4');
      const text = own.body.join('\n');
      assert.ok(/\bdot (files?|folders?)\b/i.test(text), 'scenario 4 does not name dot files');
      assert.ok(text.includes('includeDotFiles'), 'scenario 4 does not name includeDotFiles');
    });
  });

  // Round A3: versions live in monthly zip archives as well as in plain files. Agents read them through a view
  // extracted outside the project, keep writing checkpoints as plain files, and never change an archive.
  describe('monthly archives', () => {
    describe('intro', () => {
      it('names the monthly zip archives in the intro', () => {
        assert.ok(
          introBlocks().some((block) => /\bzips?\b/i.test(block) && /\bmonth/i.test(block)),
          'no intro paragraph names the monthly zip archives',
        );
      });

      it('has no intro sentence that calls the copies plain files without naming the archives', () => {
        const plainOnly = introBlocks()
          .flatMap((block) => sentences(block))
          .filter((sentence) => /\bplain files?\b/i.test(sentence) && !/\b(zips?|archives?)\b/i.test(sentence));
        assert.deepEqual(plainOnly, []);
      });
    });

    describe('reading part, between the locate block and scenario 1', () => {
      it('has a tool table with macOS, Linux and Windows columns, in that order', () => {
        const table = docTables(readingPart()).find((t) => {
          const at = ['macos', 'linux', 'windows'].map((name) => t.header.findIndex((cell) => cell.toLowerCase() === name));
          return at.every((index) => index >= 0) && (at[0] ?? 0) < (at[1] ?? 0) && (at[1] ?? 0) < (at[2] ?? 0);
        });
        assert.ok(table, 'no table with macOS, Linux and Windows columns between the locate block and ### 1. Recover lost code');
      });

      it('says the archives are extracted into a folder outside the project', () => {
        const prose = withoutCodeBlocks(readingPart());
        assert.deepEqual(missingPhrases(prose, [/\bextract/i, /\boutside the project\b/i]), []);
      });

      it('says to run view-drop before writing', () => {
        assert.ok(
          proseBlocks(readingPart()).some((block) => block.includes('view-drop') && /\bwrit(e|es|ing)\b/i.test(block)),
          'no paragraph between the locate block and scenario 1 says to run view-drop before writing',
        );
      });

      // Round 4 guard: the refusal of a view inside the project or the store.
      it('says the view refusal compares the real paths and keeps a view built before', () => {
        assert.ok(
          proseBlocks(readingPart()).some(
            (block) => missingPhrases(block, ['No view made.', /\bcompares the real paths\b/i, /\bview you built before stays open\b/i]).length === 0,
          ),
          'no paragraph of the reading part gives the refusal with "compares the real paths" and "a view you built before stays open"',
        );
      });
    });

    describe('Scenarios', () => {
      it('says in scenario 3, step 5, to check "in the folder, or in the month\'s archive"', () => {
        const scenario = scenarios().find((s) => /checkpoint/i.test(s.heading));
        assert.ok(scenario, 'no checkpoint scenario');
        const step = scenario.body.find((line) => line.startsWith('5. '));
        assert.ok(step, 'the checkpoint scenario has no step 5');
        assert.ok(step.includes("in the folder, or in the month's archive"), step);
      });

      /** The prose blocks of `## Scenarios` before its first `###`, without code. */
      function scenariosIntro(): string[] {
        const lines = sectionLines('Scenarios');
        const first = lines.findIndex((line) => line.startsWith('### '));
        return proseBlocks(lines.slice(0, first < 0 ? undefined : first).join('\n'));
      }

      // Review M3: variables and functions don't carry over between shell commands.
      it("says in the Scenarios intro to run one task's blocks, from set to view-drop, in one shell command", () => {
        assert.ok(
          scenariosIntro().some((block) => missingPhrases(block, ['`set`', '`view-drop`', /\bone shell command\b/i]).length === 0),
          'no paragraph before the first ### of Scenarios names `set`, `view-drop` and "one shell command"',
        );
      });

      it('says in the Scenarios intro how to drop a view left from an earlier command: set view to its path, then view-drop', () => {
        assert.ok(
          scenariosIntro().some(
            (block) => missingPhrases(block, [/\b(earlier|previous|another) (shell )?command\b/i, '`view`', /\bpath\b/i, '`view-drop`']).length === 0,
          ),
          'no paragraph before the first ### of Scenarios says to set `view` to the path of a view left from an earlier command and run `view-drop`',
        );
      });

      /** True when one paragraph of the Scenarios intro holds every phrase. */
      function introSays(phrases: readonly Phrase[]): boolean {
        return scenariosIntro().some((block) => missingPhrases(block, phrases).length === 0);
      }

      // Round 4 guards: the blocks are POSIX sh and read exit statuses, and a stopped run leaves temp folders.
      it('says in the Scenarios intro to run the blocks with sh (sh script.sh or sh -c), not the login shell', () => {
        assert.ok(introSays([/`sh (script\.sh|-c)\b/, /\bnot with your login shell\b|\bnot (in|with) the login shell\b/i]));
      });

      it('says in the Scenarios intro not to turn on set -e', () => {
        assert.ok(introSays([/\b(don't|do not|never) turn on `set -e`/i]));
      });

      it('names the leftover hk-try.*, hk-names.* and hk-bad.* folders in the Scenarios intro, and says to delete them', () => {
        assert.ok(introSays(['`hk-try.*`', '`hk-names.*`', '`hk-bad.*`', /\bdelete\b/i]));
      });

      it("says in scenario 5, step 2, that a can't read line on stderr means the list may be missing files", () => {
        const scenario = scenarios().find((s) => /deleted/i.test(s.heading));
        assert.ok(scenario, 'no deleted-file scenario');
        const step = scenario.body.find((line) => line.startsWith('2. '));
        assert.ok(step, 'the deleted-file scenario has no step 2');
        assert.deepEqual(missingPhrases(step, ["`can't read`", /\bstderr\b/, /\bmay be missing files\b/i]), []);
      });
    });

    describe('tools', () => {
      /** The prose blocks of the whole guide, without code. */
      function guideProse(): string[] {
        return proseBlocks(guide());
      }

      // Review L6: other unzip builds don't take the options the blocks use.
      it('says the blocks need Info-ZIP unzip', () => {
        assert.ok(
          guideProse().some((block) => block.includes('Info-ZIP') && /\bunzip\b/.test(block)),
          'no paragraph names Info-ZIP unzip',
        );
      });

      it('says to set zip_tool=python3 with another unzip, such as BusyBox', () => {
        assert.ok(
          guideProse().some((block) => block.includes('zip_tool=python3') && block.includes('BusyBox')),
          'no paragraph says to set zip_tool=python3 with a BusyBox unzip',
        );
      });

      // Review L9: tar on Windows reads entry names as patterns too.
      it('says that tar on Windows reads names as patterns, so a name with [, * or ? needs the whole month extracted', () => {
        assert.ok(
          guideProse().some((block) => missingPhrases(block, [/\btar\b/, /\bpatterns?\b/i, /\bwhole month\b/i]).length === 0),
          'no paragraph says tar reads names as patterns and to extract the whole month',
        );
      });
    });

    describe('Rules', () => {
      it('numbers the rules 1 to 20, so Rules 18, 19 and 20 follow Rule 17', () => {
        assert.deepEqual(
          [...rules().keys()],
          Array.from({ length: 20 }, (_, i) => i + 1),
        );
      });

      const RULE_18: readonly (readonly [string, readonly Phrase[]])[] = [
        [`names a month's archive ${ARCHIVE_NAME_PATTERN}`, [ARCHIVE_NAME_PATTERN]],
        ['puts the archives in each storage root', [/\bstorage roots?\b/i]],
        ["takes the month from the version's own timestamp", [/\bmonth\b/i, /\b(time ?stamp|stamp)\b/i]],
        [`names the later parts of a month ${ARCHIVE_PART_PATTERN}`, [ARCHIVE_PART_PATTERN]],
        ['names the entries as the plain layout names the files', [/\bentr(y|ies)\b/i, /\blayout\b/i]],
        ['keeps sidecars as entries', [/\bsidecars?\b/i, /\bentr(y|ies)\b/i]],
        ['says project.json stays a plain file', ['project.json', /\bplain file\b/i]],
      ];
      for (const [what, phrases] of RULE_18) {
        it(`Rule 18 (archive layout) ${what}`, () => {
          assert.deepEqual(missingPhrases(ruleProse(18), phrases), []);
        });
      }

      const RULE_19: readonly (readonly [string, readonly Phrase[]])[] = [
        ['says to match names exactly', [/\bexact(ly)?\b/i]],
        ['says to escape [, * and ? in a name', [/\bescap/i, '`[`', '`*`', '`?`']],
        ['says to retry a failed read up to three times', [/\b(retry|retries|again)\b/i, /\b(three|3)( more)? times\b/i]],
        ['says never to write a restore target from a pipe', [/\bpipe\b/i, /\brestor/i]],
        ['says a version in an archive and in a plain file counts once', [/\bplain\b/i, /\bonce\b/i]],
        ['warns about names that differ only by case', [/\bdiffer/i, /\bcase\b/i]],
        ['says to run view-drop before writing', ['view-drop', /\bwrit(e|es|ing)\b/i]],
      ];
      for (const [what, phrases] of RULE_19) {
        it(`Rule 19 (reading archives) ${what}`, () => {
          assert.deepEqual(missingPhrases(ruleProse(19), phrases), []);
        });
      }

      // Review N6: "never" anywhere in the rule isn't enough, the sentence that names zipgrep must say it.
      it('Rule 19 says never to use zipgrep, in one sentence', () => {
        assert.ok(
          sentences(ruleProse(19)).some((sentence) => sentence.includes('zipgrep') && /\bnever\b/i.test(sentence)),
          'no sentence of Rule 19 holds both "zipgrep" and "never"',
        );
      });

      // Review N2: the extension matches folders that differ only by case on a case-insensitive disk, the helpers don't.
      it('Rule 19 says to look under the old spelling too after a folder rename that only changed case', () => {
        assert.ok(
          proseBlocks(ruleProse(19)).some((block) => missingPhrases(block, [/\brenam/i, /\bcase\b/i, /\bold spelling\b/i]).length === 0),
          'no bullet of Rule 19 holds a rename, case and "old spelling"',
        );
      });

      // Review N4: the numbers of Rule 18 come from the writer's tunables.
      for (const [what, text] of [
        ['the entry limit of a part', `${entryLimitText()} entries`],
        ['the size limit of a part', sizeLimitText()],
        ['how long a damaged copy is kept', damagedKeepText()],
      ] as const) {
        it(`Rule 18 gives ${what} as ARCHIVE_TUNABLES does: ${text}`, () => {
          assert.ok(ruleProse(18).includes(text), `Rule 18 doesn't say "${text}"`);
        });
      }

      // Review N3: a lock moved aside while it is judged or broken.
      it(`Rule 18 names the ${STALE_LOCK_SUFFIX} files next to the lock`, () => {
        assert.ok(STALE_LOCK_SUFFIX.startsWith('.hk-'), `the code's suffix is "${STALE_LOCK_SUFFIX}"`);
        assert.ok(ruleProse(18).includes(STALE_LOCK_SUFFIX), `Rule 18 doesn't name ${STALE_LOCK_SUFFIX}`);
      });

      it('Rule 20 says never to modify an archive', () => {
        assert.deepEqual(missingPhrases(ruleProse(20), [/\b(never|don't|do not)\b/i, /\b(modify|change|edit)\b/i, /\barchives?\b/i]), []);
      });

      it('Rule 20 names zip -d, zip -u and zip -m', () => {
        assert.deepEqual(missingPhrases(ruleProse(20), ['zip -d', 'zip -u', 'zip -m']), []);
      });

      it("HK-01: Rule 8 says to look for the name in the month's archive before the link", () => {
        assert.deepEqual(missingPhrases(ruleProse(8), [/\barchive\b/i, /\bmonth/i, /\bbefore\b/i, '`link`']), []);
      });

      for (const rule of [8, 10]) {
        it(`HK-01: Rule ${rule} names the two-argument link for publishing, never ln`, () => {
          assert.ok(ruleProse(rule).includes('`link`'), `Rule ${rule} doesn't name \`link\``);
          assert.deepEqual(lnMentions(ruleProse(rule)), [], `Rule ${rule} still names ln`);
        });
      }

      it('HK-44: Rule 19 says a twice: line with a ? can leave a copy in the view, and to build the view again with zip_tool=python3', () => {
        assert.ok(
          proseBlocks(ruleProse(19)).some(
            (block) => missingPhrases(block, ['twice', '`?`', 'python3', /\bcop(y|ies)\b/i, /\b(stays?|left|remains?)\b[^.]*\bview\b/i]).length === 0,
          ),
          'no bullet of Rule 19 says a copy of a twice: name may stay in the view and to rebuild it with python3',
        );
      });

      it('HK-55: Rule 5 says to confirm the active storage folder, and to ask the user when it is ambiguous', () => {
        assert.deepEqual(missingPhrases(ruleProse(5), [/\bconfirm/i, /\bask the user\b/i, /\b(ambiguous|unknown|more than one|several|none)\b/i]), []);
      });

      it('Rule 10 says checkpoints are still written as plain files, and History Keeper moves them into the archive', () => {
        assert.deepEqual(
          missingPhrases(ruleProse(10), [/\bplain files?\b/i, /\barchive\b/i, /\b(History Keeper|the extension)\b/, /\b(moves?|sweeps?)\b/i]),
          [],
        );
      });

      // Round A3b: what A2b's sweep and migration do, checked against its code.
      it(`Rule 10 says the extension moves a checkpoint once both files have been quiet for ${quietText()}, as QUIET_MS gives`, () => {
        assert.deepEqual(missingPhrases(ruleProse(10), [/\bboth files\b/i, /\bquiet for\b/i, quietText()]), []);
      });

      it("Rule 10 says a checkpoint stays plain while storage.archive is off, and in a project's own .history the user hasn't trusted", () => {
        assert.deepEqual(missingPhrases(ruleProse(10), [/\bstays plain\b/i, '`off`', /\bhasn't trusted\b/, /\bproject's own `\.history`/]), []);
      });

      it('Rule 18 says the extension moves plain versions into archives at every start and when storage.archive turns back to monthly', () => {
        assert.deepEqual(missingPhrases(ruleProse(18), [/\bat every start\b/i, /\bback to `monthly`/, /\bplain versions\b/i]), []);
      });

      it("Rule 11 says that on 1.81 a storage root outside the workspace folders isn't watched after VS Code's watcher process restarts", () => {
        assert.deepEqual(missingPhrases(ruleProse(11), [/\b1\.81\b/, /\bwatcher process\b/i, /\brestarts\b/i, /\boutside the workspace folders\b/i, /\bRefresh\b/]), []);
      });

      it('Rule 13 says to delete a checkpoint of yours only while it is a plain file, else to ask the user to delete it in the History view', () => {
        assert.deepEqual(missingPhrases(ruleProse(13), [/\bplain file\b/i, /\bask the user\b/i, 'History view']), []);
      });

      it('Rule 16 names the Windows tools tar, Select-String and New-Item -ItemType HardLink, applied by hand', () => {
        assert.deepEqual(missingPhrases(ruleProse(16), [/\btar(\.exe)?\b/, 'Select-String', 'New-Item -ItemType HardLink', /\bby hand\b/i]), []);
      });
    });

    describe('Settings', () => {
      const ID = 'historyKeeper.storage.archive';

      /** The guide's row for storage.archive. Fails the test when the Settings table has none. */
      function archiveRow(): string[] {
        const table = docTables(sectionText(guide(), 'Settings')).find((t) => (t.header[0] ?? '').toLowerCase() === 'setting');
        assert.ok(table, '## Settings has no table that starts with a Setting column');
        const row = table.rows.find((cells) => codeSpans(cells[0] ?? '')[0] === ID);
        assert.ok(row, `the Settings table has no row for ${ID}`);
        return row;
      }

      it('lists historyKeeper.storage.archive in the Settings table', () => {
        archiveRow();
      });

      it('gives historyKeeper.storage.archive every value package.json gives', () => {
        const values = (settingSchema(ID).enum ?? []).map(String);
        assert.ok(values.length > 0, `package.json gives ${ID} no enum`);
        const spans = codeSpans(archiveRow()[1] ?? '');
        assert.deepEqual(
          values.filter((value) => !spans.includes(value)),
          [],
        );
      });

      it('gives historyKeeper.storage.archive the default package.json gives', () => {
        assert.equal(unquoteCell(archiveRow()[2] ?? ''), String(settingSchema(ID).default));
      });

      it('names historyKeeper.storage.archive in the list of settings to leave alone', () => {
        const lines = sectionLines('Settings');
        const intro = lines.findIndex((line) => /^Leave these alone\b/.test(line));
        assert.ok(intro >= 0, 'no "Leave these alone" line under ## Settings');
        const items = lines.slice(intro + 1).filter((line) => line.startsWith('- '));
        assert.ok(
          items.some((item) => item.includes(`\`${ID}\``)),
          `no leave-alone item names \`${ID}\``,
        );
      });
    });

    describe('Checklist', () => {
      /** The checklist's items. */
      function items(): string[] {
        return sectionLines('Checklist').filter((line) => line.startsWith('- [ ] '));
      }

      /** True when some checklist item matches every phrase. */
      function hasItem(phrases: readonly Phrase[]): boolean {
        return items().some((item) => missingPhrases(item, phrases).length === 0);
      }

      it('has an item that you read archives only through a view or the helpers', () => {
        assert.ok(hasItem([/\barchives?\b/i, /\bview\b/i, /\bhelpers?\b|zip_get|zip_versions/i]));
      });

      it('has an item that you modified no archive', () => {
        assert.ok(hasItem([/\barchives?\b/i, /\b(modif\w*|chang\w*|edit\w*)\b/i, /\b(no|not|never)\b/i]));
      });

      it("HK-01: has an item that you checked the month's archive before each link", () => {
        assert.ok(hasItem([/\bmonth/i, /\barchive\b/i, '`link`']));
      });

      it('HK-01: names link, never ln, as the way temp files go into place', () => {
        assert.ok(hasItem(['.hk-tmp', '`link`']), 'no item says the temp files were linked into place with `link`');
        assert.deepEqual(lnMentions(sectionText(guide(), 'Checklist')), [], 'the checklist still names ln');
      });

      it('has an item that you deleted checkpoints of your own only while they were plain files', () => {
        assert.ok(hasItem([/\bdelet/i, /\bcheckpoints?\b/i, /\bplain\b/i]));
      });

      it('still says "of yours" in the item about .hk-tmp files', () => {
        assert.ok(hasItem(['.hk-tmp', 'of yours']));
      });
    });

    it('HK-01: names ln nowhere in its prose, scenario steps and table rows included, only link', () => {
      assert.deepEqual(lnMentions(withoutCodeBlocks(guide())), []);
    });

    // HK-55: in project mode locate leaves `folder` empty, so `$folder/_external` can point at `/_external`.
    it('HK-55: never sends the agent to $folder/_external in its prose, only to <storage folder>/_external or the locate block', () => {
      const lines = withoutCodeBlocks(guide())
        .split('\n')
        .filter((line) => line.includes('`$folder/_external`'));
      assert.deepEqual(lines, []);
    });

    it('HK-01: the shell-blocks paragraph or Rule 16 says a system without link, like BusyBox, writes no checkpoint', () => {
      const candidates = [...proseBlocks(withoutCodeBlocks(guide())).filter((block) => /\bshell blocks\b/i.test(block)), ruleProse(16)];
      assert.ok(
        candidates.some((block) => missingPhrases(block, ['BusyBox', /\blink\b/]).length === 0),
        'neither the shell-blocks paragraph nor Rule 16 names BusyBox and link together',
      );
    });

    describe('shell blocks', () => {
      it('runs neither zipgrep nor zip -d, -u or -m in any sh block', () => {
        const found = docCodeBlocks(guide())
          .filter((block) => block.lang === 'sh')
          .flatMap((block) => archiveChangingLines(block.body));
        assert.deepEqual(found, []);
      });
    });

    it('gives only archive names the code reads, like history-2026-12.2.zip', () => {
      assert.deepEqual(unreadableArchiveNames(guide()), []);
    });
  });
});

// Storage limits (user's request, 2026-12-17): the Settings table lists the new settings with the defaults package.json
// gives, and the guide tells an agent that older versions may be gone once a project's history reaches the limit.
describe('agents guide: storage limits', () => {
  /** The guide's Settings row of `id`. Fails the test when there is none. */
  function settingRow(id: string): string[] {
    const table = docTables(sectionText(guide(), 'Settings')).find((t) => (t.header[0] ?? '').toLowerCase() === 'setting');
    assert.ok(table, '## Settings has no table that starts with a Setting column');
    const row = table.rows.find((cells) => codeSpans(cells[0] ?? '')[0] === id);
    assert.ok(row, `the Settings table has no row for ${id}`);
    return row;
  }

  it('lists historyKeeper.storage.maxSizeMB in the Settings table with the default package.json gives', () => {
    const row = settingRow('historyKeeper.storage.maxSizeMB');
    assert.equal(unquoteCell(row[2] ?? ''), String(settingSchema('historyKeeper.storage.maxSizeMB').default));
  });

  it('lists historyKeeper.storage.trimOrder in the Settings table with the default package.json gives', () => {
    const row = settingRow('historyKeeper.storage.trimOrder');
    assert.equal(unquoteCell(row[2] ?? ''), String(settingSchema('historyKeeper.storage.trimOrder').default));
  });

  it('names every value of historyKeeper.storage.trimOrder in its Values cell', () => {
    const values = (settingSchema('historyKeeper.storage.trimOrder').enum ?? []).map((value) => String(value));
    assert.ok(values.length > 0, 'package.json gives historyKeeper.storage.trimOrder no enum');
    assert.deepEqual(codeSpans(settingRow('historyKeeper.storage.trimOrder')[1] ?? '').sort(), values.sort());
  });

  it('gives historyKeeper.maxVersionsPerFile the default package.json gives', () => {
    const row = settingRow('historyKeeper.maxVersionsPerFile');
    assert.equal(unquoteCell(row[2] ?? ''), String(settingSchema('historyKeeper.maxVersionsPerFile').default));
  });

  it('tells an agent that older versions may be gone under historyKeeper.storage.maxSizeMB', () => {
    const blocks = proseBlocks(guide()).filter(
      (block) => block.includes('historyKeeper.storage.maxSizeMB') && /\bolder versions?\b/i.test(block) && /\b(gone|removed|deleted|trimmed)\b/i.test(block),
    );
    assert.ok(blocks.length > 0, 'no paragraph names historyKeeper.storage.maxSizeMB and says older versions may be gone');
  });
});

/** The four settings whose workspace values Restricted Mode ignores (HK-79), by the part after `historyKeeper.`. */
const RESTRICTED_LIMIT_KEYS: readonly string[] = ['daysLimit', 'maxVersionsPerFile', 'storage.maxSizeMB', 'storage.trimOrder'];

/** A negation in a sentence: no, not, none, without, or a word ending in n't. Never alone is not one. */
const NEGATION = /\b(no|not|none|without)\b|n't\b/i;

/** What a sentence on purge and the last save must be about: the protection, or the version it keeps. */
const PROTECTION = /\b(protect\w*|exceptions?|such|keeps?|kept|spares?|just (written|saved)|(last|latest) save)\b/i;

/** The version a save just wrote, however the guide names it. */
const JUST_WRITTEN = /\bjust (written|saved)\b|\b(last|latest) save\b/i;

/** The 60-second grace of a recent save (RECENT_SAVE_GRACE_MS). */
const RECENT_GRACE = /\b(60 seconds|a minute|one minute|60 s)\b/i;

/** A sentence that limits "no history" to what exclusion stops: automatic capture, from saves or changes on disk, new versions. */
const AUTOMATIC_ONLY = /\bautomatic|\bfrom (saves?|changes)\b|\bnew versions?\b/i;

/** A `!` entry of `historyKeeper.exclude`, shown in a code span or named as taking files back. */
const TAKE_BACK = /`!|\btake-backs?\b|\btakes? (\w+ )?back\b/i;

/** The size lock History Keeper keeps in a storage root while a trim runs. */
const SIZE_LOCK = 'history-0000-01.zip.hk-lock';

// HK-79, HK-90, HK-91 and the size lock (audit round 2): what the guide tells an agent about Restricted Mode, about
// excluded files that still hold history, about which trims keep the last save, and about the size lock in a root.
describe('agents guide: audit round 2 (HK-79, HK-90, HK-91, size lock)', () => {
  it('HK-79: says in one paragraph that Restricted Mode uses only the user values of daysLimit, maxVersionsPerFile, storage.maxSizeMB and storage.trimOrder', () => {
    const blocks = proseBlocks(guide()).filter(
      (block) =>
        /\bRestricted Mode\b|\buntrusted\b|\b(hasn't|has not|not) trusted\b/i.test(block) &&
        /\buser('s)?\b/i.test(block) &&
        /\bonly\b/i.test(block) &&
        RESTRICTED_LIMIT_KEYS.every((key) => block.includes(key.split('.').pop() ?? key)),
    );
    assert.ok(blocks.length > 0, 'no paragraph says Restricted Mode uses only the user values of the four limit settings');
  });

  it('HK-90: says excluding a file stops its automatic history, while older versions, checkpoints and ! entries can still hold history of it', () => {
    const blocks = proseBlocks(guide()).filter(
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
    const wrong = sentences(guide()).filter(
      (sentence) =>
        /\bexclude list\b|\bbuilt-in (excludes?|list)\b|\bexcluded\b/i.test(sentence) &&
        /\b(has|have|get|gets) no history\b/i.test(sentence) &&
        !AUTOMATIC_ONLY.test(sentence),
    );
    assert.deepEqual(wrong, []);
  });

  describe('HK-90: the recovery scenario checks the history before it blames exclusion', () => {
    /** The numbered steps of `### 1. Recover lost code`, each one line with its continuation lines. */
    function recoverySteps(): string[] {
      const scenario = scenarios().find((s) => /\bRecover lost code\b/i.test(s.heading));
      assert.ok(scenario, 'no scenario headed Recover lost code');
      return proseBlocks(scenario.body.join('\n')).filter((block) => /^\d+\. /.test(block));
    }

    /** Where in the steps, read in order, `pattern` first matches: the step and the offset in it. Undefined when none does. */
    function firstMatch(steps: readonly string[], pattern: RegExp): { step: number; at: number } | undefined {
      for (const [step, text] of steps.entries()) {
        const at = text.search(pattern);
        if (at >= 0) {
          return { step, at };
        }
      }
      return undefined;
    }

    it('HK-90: has a step on excluded files, for a file whose history turned out empty', () => {
      const step = recoverySteps().find((text) => /\bexclu/i.test(text));
      assert.ok(step, 'no step of Recover lost code names exclusion');
      assert.match(step, /\bnone\b|\bno versions?\b|\bempty\b|\bnothing\b/i, 'the step on exclusion does not say it is for a file with no versions found');
    });

    it('HK-90: lists the versions of the file before any step names exclusion', () => {
      const steps = recoverySteps();
      const listing = firstMatch(steps, /\bList the versions\b|\bversions of the file\b/i);
      const exclusion = firstMatch(steps, /\bexclu/i);
      assert.ok(listing, 'no step lists the versions of the file');
      assert.ok(exclusion, 'no step names exclusion');
      assert.ok(
        exclusion.step > listing.step || (exclusion.step === listing.step && exclusion.at > listing.at),
        `exclusion comes up in step ${exclusion.step + 1}, before the listing in step ${listing.step + 1}`,
      );
    });
  });

  it('HK-91: says the version just written is kept only by a trim after a save, and Purge has no such protection', () => {
    const blocks = proseBlocks(guide()).filter(
      (block) =>
        JUST_WRITTEN.test(block) && sentences(block).some((sentence) => /\bpurge\b/i.test(sentence) && NEGATION.test(sentence) && PROTECTION.test(sentence)),
    );
    assert.ok(blocks.length > 0, 'no paragraph says Purge has no protection for the version just written');
  });

  it('HK-91: says no size trim, Purge included, removes a version saved within the last 60 seconds', () => {
    const blocks = proseBlocks(guide()).filter(
      (block) => RECENT_GRACE.test(block) && /\bpurge\b/i.test(block) && /\btrim/i.test(block) && /\bsaved?\b/i.test(block),
    );
    assert.ok(blocks.length > 0, 'no paragraph says a size trim, Purge included, keeps a version saved in the last 60 seconds');
  });

  it('HK-91: names the exceptions to the whole-file order, oldestFiles, in the sentence that describes it', () => {
    const found = sentences(guide()).filter(
      (sentence) =>
        sentence.includes('`oldestFiles`') && /\b(except|unless|but not|stays?|kept|keeps)\b/i.test(sentence) && (JUST_WRITTEN.test(sentence) || RECENT_GRACE.test(sentence)),
    );
    assert.ok(found.length > 0, 'no sentence on `oldestFiles` names the versions it keeps');
  });

  it(`size lock: a rule names ${SIZE_LOCK} as History Keeper's size lock and tells the agent to leave it alone`, () => {
    const blocks = proseBlocks(sectionText(guide(), 'Rules')).filter(
      (block) => codeSpans(block).includes(SIZE_LOCK) && /\bsize\b/i.test(block) && /\bleave (it|them) alone\b|\bdon't (delete|remove|touch|move)\b/i.test(block),
    );
    assert.ok(blocks.length > 0, `no rule names \`${SIZE_LOCK}\` as the size lock to leave alone`);
  });

  it(`size lock: every list of the other files a root holds names ${SIZE_LOCK} too`, () => {
    const lists = proseBlocks(guide()).filter((block) => block.includes('.hk-stale') && block.includes('.hk-tmp'));
    assert.ok(lists.length > 0, 'setup: no paragraph lists the .hk-stale and .hk-tmp files of a root');
    assert.deepEqual(
      lists.filter((block) => !codeSpans(block).includes(SIZE_LOCK)),
      [],
    );
  });
});

describe('the archive-changing command check', () => {
  it('finds zipgrep', () => {
    assert.deepEqual(archiveChangingLines('zipgrep parseConfig "$zip"'), ['zipgrep parseConfig "$zip"']);
  });

  it('finds zip -d, zip -u and zip -m, also combined with or after other options', () => {
    const lines = ['zip -d a.zip x', 'zip -u a.zip x', 'zip -m a.zip x', 'zip -qd a.zip x', 'zip -q -m a.zip x', '  && /usr/bin/zip --delete a.zip x'];
    assert.deepEqual(archiveChangingLines(lines.join('\n')), lines);
  });

  it('lets unzip, the helpers, variables named zip and names ending in .zip through', () => {
    const script = [
      'unzip -q -n "$zip" -d "$view"',
      'unzip -Z1 history-2026-12.zip',
      'zip_names "$zip" | grep -Fxq -e "$entry"',
      'for zip in $(zips); do zip_get "$zip" "$entry" "$tmp" -d; done',
      '${zip} -d',
      'python3 -I -m zipfile -l "$zip"',
      'zip -r out.zip dir',
    ].join('\n');
    assert.deepEqual(archiveChangingLines(script), []);
  });
});
