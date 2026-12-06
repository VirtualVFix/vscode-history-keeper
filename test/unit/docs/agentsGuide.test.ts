// Keeps docs/agents-history-keeper.md in the shape the style notes give every agents guide: scenarios
// first as numbered steps, then rules, an example and a checklist, plus the facts the plan asks it to
// give. The commands it gives run in agentsGuideCommands.test.ts.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { DEFAULT_BURST } from '../../../src/core/rules/burst';
import { AGENT_SCENARIOS, docCodeBlocks, docLinks, headingTexts, inOrder, isExternalLink, readDoc, repoRoot, sectionText } from './docText';

const GUIDE_PATH = 'docs/agents-history-keeper.md';

/** The guide's text, read fresh for each caller. */
function guide(): string {
  return readDoc(GUIDE_PATH);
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

/** The text of each `###` scenario under `## Scenarios`: heading and body. */
function scenarios(): { heading: string; body: string[] }[] {
  const lines = sectionLines('Scenarios');
  const starts = lines.flatMap((line, index) => (line.startsWith('### ') ? [index] : []));
  return starts.map((start, i) => ({ heading: (lines[start] ?? '').slice(4).trim(), body: lines.slice(start + 1, starts[i + 1]) }));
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
});
