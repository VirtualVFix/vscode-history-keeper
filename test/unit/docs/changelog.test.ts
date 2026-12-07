// Keeps CHANGELOG.md in the shape the release script needs, both between releases and right after one. The script
// renames `## Unreleased` to `## <version>` and adds no new Unreleased section, so `## Unreleased` is optional. When
// it is there, it is the only one and the first section after Links. Every other section after Links is a plain
// semver heading, newest first, and every section lists its changes.
import * as assert from 'node:assert/strict';
import { docHeadings, proseBlocks, readDoc } from './docText';

/** The CHANGELOG's text, read fresh for each caller. */
function changelog(): string {
  return readDoc('CHANGELOG.md');
}

/** The heading the release script renames, matched the way the script matches it. */
const UNRELEASED_HEADING = /^## Unreleased[ \t]*$/m;

/** A version heading as the release script writes it: `1.2.3`, no `v`, brackets, date or leading zeros. */
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** A `## ` section after Links: its heading text and the lines under it, up to the next `#` or `##` heading. */
interface ChangelogSection {
  name: string;
  body: string;
}

/** The `##` sections after `## Links`, or every `##` section when there is no Links section. */
function sectionsAfterLinks(text: string): ChangelogSection[] {
  const lines = text.split('\n');
  const headings = docHeadings(text);
  const links = headings.find((h) => h.level === 2 && h.text === 'Links');
  return headings
    .filter((h) => h.level === 2 && h.text !== 'Links' && (links === undefined || h.line > links.line))
    .map((h) => {
      const end = headings.find((other) => other.line > h.line && other.level <= 2);
      return { name: h.text, body: lines.slice(h.line + 1, end?.line).join('\n') };
    });
}

/** The three numbers of a version heading, or undefined when `name` isn't one. */
function versionParts(name: string): [number, number, number] | undefined {
  const match = VERSION.exec(name);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/** Everything in `text` that breaks the CHANGELOG rule, one line per problem. Empty when the text follows it. */
function changelogProblems(text: string): string[] {
  const problems: string[] = [];
  const sections = sectionsAfterLinks(text);
  if (sections.length === 0) {
    problems.push('no ## Unreleased and no version section after Links');
  }
  const unreleased = sections.filter((section) => section.name === 'Unreleased').length;
  if (unreleased > 1) {
    problems.push(`${unreleased} ## Unreleased sections`);
  }
  if (unreleased > 0 && sections[0]?.name !== 'Unreleased') {
    problems.push(`## Unreleased is not the first section after Links: ${sections[0]?.name ?? ''} is`);
  }
  let previous: { name: string; parts: [number, number, number] } | undefined;
  for (const section of sections) {
    if (!proseBlocks(section.body).some((block) => /^[-*] \S/.test(block))) {
      problems.push(`## ${section.name} has no list items`);
    }
    if (section.name === 'Unreleased') {
      continue;
    }
    const parts = versionParts(section.name);
    if (!parts) {
      problems.push(`## ${section.name} is not a plain semver heading like ## 1.2.3`);
      continue;
    }
    if (previous) {
      const order = compareVersions(parts, previous.parts);
      if (order === 0) {
        problems.push(`## ${section.name} appears twice`);
      } else if (order > 0) {
        problems.push(`## ${section.name} comes after the older ## ${previous.name}: newest first`);
      }
    }
    previous = { name: section.name, parts };
  }
  return problems;
}

/**
 * `text` as the release script leaves it when it releases the next patch after the newest version section (0.1.0
 * when there is none): `## Unreleased` renamed, nothing else changed. Undefined when there is no `## Unreleased`.
 */
function releasedChangelog(text: string): string | undefined {
  const match = UNRELEASED_HEADING.exec(text);
  if (!match) {
    return undefined;
  }
  const versions = sectionsAfterLinks(text).flatMap((section) => {
    const parts = versionParts(section.name);
    return parts ? [parts] : [];
  });
  const newest = versions.reduce<[number, number, number] | undefined>(
    (best, parts) => (best === undefined || compareVersions(parts, best) > 0 ? parts : best),
    undefined,
  );
  const next = newest ? `${newest[0]}.${newest[1]}.${newest[2] + 1}` : '0.1.0';
  return text.slice(0, match.index) + `## ${next}` + text.slice(match.index + match[0].length);
}

/** A small CHANGELOG with `sections` after Links, each given as its heading line and body. */
function sample(...sections: string[]): string {
  return ['# Changelog', '', 'Intro.', '', '## Links', '- [Repository](https://example.com/)', '', ...sections].join('\n');
}

describe('CHANGELOG (CHANGELOG.md)', () => {
  it('starts with # Changelog', () => {
    assert.equal(changelog().split('\n')[0], '# Changelog');
  });

  it('follows the rule: optional ## Unreleased first, then plain semver sections newest first, each with list items', () => {
    assert.deepEqual(changelogProblems(changelog()), []);
  });

  it('has a ## Unreleased item about the agents guide and the monthly archives', () => {
    const unreleased = sectionsAfterLinks(changelog()).find((section) => section.name === 'Unreleased');
    assert.ok(unreleased, 'no ## Unreleased section');
    const items = proseBlocks(unreleased.body).filter((block) => /^[-*] /.test(block));
    assert.ok(
      items.some((item) => /\bagents guide\b/i.test(item) && /\b(archives?|zips?)\b/i.test(item)),
      'no ## Unreleased item names the agents guide and the archives',
    );
  });

  // Round A3b: several rounds wrote into one Unreleased section, so one change must not be listed twice.
  it('lists each change once under ## Unreleased: no two items open with the same words before their first colon', () => {
    const unreleased = sectionsAfterLinks(changelog()).find((section) => section.name === 'Unreleased');
    const items = unreleased === undefined ? [] : proseBlocks(unreleased.body).filter((block) => /^[-*] /.test(block));
    const leads = items.map((item) => item.split(':')[0] ?? item);
    assert.deepEqual(
      leads.filter((lead, index) => leads.indexOf(lead) !== index),
      [],
    );
  });

  it('still follows the rule once the release script renames ## Unreleased to the next patch (skipped without ## Unreleased)', function () {
    const released = releasedChangelog(changelog());
    if (released === undefined) {
      this.skip();
    }
    assert.equal(UNRELEASED_HEADING.test(released), false, 'the release left a ## Unreleased heading');
    assert.deepEqual(changelogProblems(released), []);
  });
});

describe('the CHANGELOG rule', () => {
  it('accepts ## Unreleased followed by version sections', () => {
    const text = sample('## Unreleased', '### Changed', '- New default.', '', '## 0.1.0', '- First release.');
    assert.deepEqual(changelogProblems(text), []);
  });

  it('accepts version sections without ## Unreleased, as right after a release', () => {
    const text = sample('## 0.10.0', '- Ten.', '', '## 0.9.1', '- Nine one.', '', '## 0.1.0', '- First release.');
    assert.deepEqual(changelogProblems(text), []);
  });

  it('accepts ## Unreleased with trailing spaces, as the release script matches it', () => {
    const text = sample('## Unreleased  ', '- Next.', '', '## 0.1.0', '- First release.');
    assert.deepEqual(changelogProblems(text), []);
  });

  it('rejects a CHANGELOG with no section after Links', () => {
    assert.match(changelogProblems(sample()).join('\n'), /no ## Unreleased and no version section/);
  });

  it('rejects ## Unreleased that is not the first section after Links', () => {
    const text = sample('## 0.1.0', '- First release.', '', '## Unreleased', '- Next.');
    assert.match(changelogProblems(text).join('\n'), /## Unreleased is not the first section/);
  });

  it('rejects a second ## Unreleased', () => {
    const text = sample('## Unreleased', '- Next.', '', '## Unreleased', '- More.', '', '## 0.1.0', '- First release.');
    assert.match(changelogProblems(text).join('\n'), /2 ## Unreleased sections/);
  });

  it('rejects versions out of numeric order, even when they are in text order', () => {
    const text = sample('## 0.9.0', '- Nine.', '', '## 0.10.0', '- Ten.');
    assert.match(changelogProblems(text).join('\n'), /## 0\.10\.0 comes after the older ## 0\.9\.0/);
  });

  it('rejects a version that appears twice', () => {
    const text = sample('## 0.2.0', '- Two.', '', '## 0.2.0', '- Two again.', '', '## 0.1.0', '- First release.');
    assert.match(changelogProblems(text).join('\n'), /## 0\.2\.0 appears twice/);
  });

  it('rejects a section with no list items', () => {
    const text = sample('## Unreleased', '### Changed', '', '## 0.1.0', 'First release, as a paragraph.');
    const problems = changelogProblems(text).join('\n');
    assert.match(problems, /## Unreleased has no list items/);
    assert.match(problems, /## 0\.1\.0 has no list items/);
  });

  it('rejects headings that are not plain semver', () => {
    for (const heading of ['v1.0.0', '[1.0.0]', '1.0', '1.0.0 - 2026-12-05', '1.0.0-beta.1', '01.0.0', 'Next', 'unreleased']) {
      const text = sample(`## ${heading}`, '- A change.');
      assert.match(changelogProblems(text).join('\n'), /is not a plain semver heading/, heading);
    }
  });

  it('renames ## Unreleased to the next patch after the newest version, leaving the rest as it was', () => {
    const text = sample('## Unreleased', '- Next.', '', '## 0.10.2', '- Ten two.', '', '## 0.9.0', '- Nine.');
    assert.equal(releasedChangelog(text), sample('## 0.10.3', '- Next.', '', '## 0.10.2', '- Ten two.', '', '## 0.9.0', '- Nine.'));
  });

  it('gives no released text when there is no ## Unreleased', () => {
    assert.equal(releasedChangelog(sample('## 0.1.0', '- First release.')), undefined);
  });
});
