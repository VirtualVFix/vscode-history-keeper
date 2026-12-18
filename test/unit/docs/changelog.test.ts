// Keeps CHANGELOG.md in the shape the release script needs, both between releases and right after one. The script
// renames `## Unreleased` to `## <version>` and adds no new Unreleased section, so `## Unreleased` is optional. When
// it is there, it is the only one and the first section after Links. Every other section after Links is a plain
// semver heading, newest first, and every section lists its changes.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docHeadings, proseBlocks, readDoc, repoRoot } from './docText';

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

/** The list items of a section body. */
function listItems(body: string): string[] {
  return proseBlocks(body).filter((block) => /^[-*] /.test(block));
}

/** The release that shipped the agents guide entry about the monthly archives. */
const ARCHIVE_GUIDE_RELEASE = '0.2.0';

/** True when a list item is the entry about the agents guide and the monthly archives. */
function isArchiveGuideEntry(item: string): boolean {
  return /\bagents guide\b/i.test(item) && /\b(archives?|zips?)\b/i.test(item);
}

/**
 * Whether the agents guide entry about the archives is where it belongs: in `## 0.2.0` once that section exists
 * (a later `## Unreleased` doesn't count), else in `## Unreleased`. One line per problem, empty when it is there.
 */
function archiveGuideEntryProblems(text: string): string[] {
  const sections = sectionsAfterLinks(text);
  const home =
    sections.find((section) => section.name === ARCHIVE_GUIDE_RELEASE) ?? sections.find((section) => section.name === 'Unreleased');
  if (home === undefined) {
    return [`no ## ${ARCHIVE_GUIDE_RELEASE} and no ## Unreleased section to hold the agents guide entry about the archives`];
  }
  return listItems(home.body).some(isArchiveGuideEntry) ? [] : [`no ## ${home.name} item names the agents guide and the archives`];
}

/**
 * Items listed twice in one section: two items of `## Unreleased` or of one version section that open with the
 * same words before their first colon. One line per repeat, empty when every section lists each change once.
 */
function duplicateLeadProblems(text: string): string[] {
  const problems: string[] = [];
  for (const section of sectionsAfterLinks(text)) {
    const leads = listItems(section.body).map((item) => item.split(':')[0] ?? item);
    for (const lead of leads.filter((candidate, index) => leads.indexOf(candidate) !== index)) {
      problems.push(`## ${section.name} lists "${lead}" more than once`);
    }
  }
  return problems;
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

  // Before 0.2.0 the entry sat in ## Unreleased; the release moved it to ## 0.2.0, and a later Unreleased doesn't take it.
  it('HK-60: has an item about the agents guide and the monthly archives in ## 0.2.0, or in ## Unreleased before 0.2.0 exists', () => {
    assert.deepEqual(archiveGuideEntryProblems(changelog()), []);
  });

  // Round A3b: several rounds wrote into one Unreleased section, so one change must not be listed twice. The release
  // renames that section, so the rule holds for the version sections too.
  it('HK-60: lists each change once in ## Unreleased and in each version section: no two items open with the same words before their first colon', () => {
    assert.deepEqual(duplicateLeadProblems(changelog()), []);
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

/**
 * The list items of a section body of `kind` (`Added`, `Changed`): items under a `### <kind>` heading, and items that
 * open with the word.
 */
function itemsOfKind(body: string, kind: string): string[] {
  const items: string[] = [];
  let heading: string | undefined;
  for (const block of body.split(/\n(?=#{3,} |[-*] )/)) {
    const match = /^#{3,} (.+)$/m.exec(block.split('\n')[0] ?? '');
    if (match) {
      heading = match[1]?.trim();
      continue;
    }
    for (const item of listItems(block)) {
      if (heading === kind || new RegExp(`^[-*] ${kind}\\b`).test(item)) {
        items.push(item);
      }
    }
  }
  return items;
}

/**
 * The sections that may hold the dot-file entries: `## Unreleased` before the release, and the version sections after
 * it. The release script renames `## Unreleased` to a version the tests can't know, and later rounds add a new
 * `## Unreleased` above it, so any version section counts (HK-60).
 */
function dotFileHomes(text: string): ChangelogSection[] {
  return sectionsAfterLinks(text).filter((section) => section.name === 'Unreleased' || versionParts(section.name) !== undefined);
}

/** Whether a home section has a Changed item about the new default of `historyKeeper.exclude`. */
function hasExcludeDefaultItem(text: string): boolean {
  return dotFileHomes(text).some((section) =>
    itemsOfKind(section.body, 'Changed').some((item) => item.includes('`historyKeeper.exclude`') && /\bdefault/i.test(item)),
  );
}

/** Whether a home section has an Added item that names `historyKeeper.excludeDotFiles`. */
function hasExcludeDotFilesItem(text: string): boolean {
  return dotFileHomes(text).some((section) => itemsOfKind(section.body, 'Added').some((item) => item.includes('`historyKeeper.excludeDotFiles`')));
}

/** Whether a home section names `historyKeeper.includeDotFiles`. */
function namesIncludeDotFiles(text: string): boolean {
  return dotFileHomes(text).some((section) => section.body.includes('`historyKeeper.includeDotFiles`'));
}

/** The repository's release script that renames `## Unreleased`, as the release workflow runs it. */
const RELEASE_CHANGELOG_SCRIPT = join(repoRoot(), 'scripts', 'release-changelog.mjs');

/** What one run of the release script leaves: the version it released, the CHANGELOG and the notes file. */
interface ScriptRelease {
  readonly version: string;
  readonly changelog: string;
  readonly notes: string;
}

/**
 * The release script's own run on `text`, in a copy in a temp folder, releasing the next minor after the newest version
 * section. Undefined when there is no `## Unreleased` to rename.
 */
function runReleaseScript(text: string): ScriptRelease | undefined {
  if (!UNRELEASED_HEADING.test(text)) {
    return undefined;
  }
  const newest = sectionsAfterLinks(text)
    .map((section) => versionParts(section.name))
    .find((parts) => parts !== undefined);
  const version = newest ? `${newest[0]}.${newest[1] + 1}.0` : '0.1.0';
  const dir = mkdtempSync(join(tmpdir(), 'hk-changelog-'));
  try {
    writeFileSync(join(dir, 'CHANGELOG.md'), text);
    execFileSync(process.execPath, [RELEASE_CHANGELOG_SCRIPT, version, 'notes.md'], { cwd: dir, stdio: 'pipe' });
    return { version, changelog: readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), notes: readFileSync(join(dir, 'notes.md'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The settings of the release that brought the dot rule, the new default excludes and the metrics page. */
const FEATURE_SETTINGS = ['`historyKeeper.exclude`', '`historyKeeper.excludeDotFiles`', '`historyKeeper.includeDotFiles`', '`historyKeeper.metrics.enabled`'];

/**
 * Whether the release that carries the dot-file settings and the metrics page is in `text`, one line per problem
 * (HK-60). It is the first section after Links, `## Unreleased` or a version, that names all four settings. While it is
 * `## Unreleased`, the notes the release script writes for it must name them too; `release` is that run, made here when
 * left out. Once it is a version section, a later `## Unreleased` holds other work and isn't asked about them.
 */
function featureReleaseProblems(text: string, release: ScriptRelease | undefined = undefined): string[] {
  const home = sectionsAfterLinks(text).find(
    (section) =>
      (section.name === 'Unreleased' || versionParts(section.name) !== undefined) && FEATURE_SETTINGS.every((setting) => section.body.includes(setting)),
  );
  if (home === undefined) {
    return [`no ## Unreleased or version section names all of ${FEATURE_SETTINGS.join(', ')}`];
  }
  if (home.name !== 'Unreleased') {
    return [];
  }
  const run = release ?? runReleaseScript(text);
  if (run === undefined) {
    return ['the release script did not run on ## Unreleased'];
  }
  return FEATURE_SETTINGS.filter((setting) => !run.notes.includes(setting)).map((setting) => `the release notes don't name ${setting}`);
}

/**
 * What the release got wrong when it promoted `before`'s `## Unreleased`, one line per problem (HK-60). The new version
 * section must be the first after Links and hold the whole Unreleased body, the notes must be that body, and every
 * older section must stay byte for byte. Searching any section for an entry would miss an entry that landed in an
 * older section, and dropping the notes would miss a feature lost from them.
 */
function promotionProblems(before: string, release: ScriptRelease): string[] {
  const sectionsBefore = sectionsAfterLinks(before);
  const unreleased = sectionsBefore.find((section) => section.name === 'Unreleased');
  if (unreleased === undefined) {
    return ['no ## Unreleased to promote'];
  }
  const problems: string[] = [];
  const [promoted, ...olderAfter] = sectionsAfterLinks(release.changelog);
  if (promoted?.name !== release.version) {
    problems.push(`the first section after Links is ## ${promoted?.name ?? '(none)'}, not ## ${release.version}`);
  } else if (promoted.body !== unreleased.body) {
    problems.push(`## ${release.version} is not the ## Unreleased body`);
  }
  if (release.notes.trim() !== unreleased.body.trim()) {
    problems.push('the release notes are not the ## Unreleased body');
  }
  for (const older of sectionsBefore.filter((section) => section !== unreleased)) {
    const after = olderAfter.find((section) => section.name === older.name);
    if (after === undefined) {
      problems.push(`## ${older.name} is gone after the release`);
    } else if (after.body !== older.body) {
      problems.push(`## ${older.name} changed in the release`);
    }
  }
  return problems;
}

describe('CHANGELOG: dot files and the default excludes', () => {
  it('has a Changed item in ## Unreleased, or in a version section once released, about the new default of historyKeeper.exclude', () => {
    assert.ok(hasExcludeDefaultItem(changelog()), 'no Changed item names `historyKeeper.exclude` and its default');
  });

  it('has an Added item in ## Unreleased, or in a version section once released, that names historyKeeper.excludeDotFiles', () => {
    assert.ok(hasExcludeDotFilesItem(changelog()), 'no Added item names `historyKeeper.excludeDotFiles`');
  });

  it('names historyKeeper.includeDotFiles in ## Unreleased, or in a version section once released', () => {
    assert.ok(namesIncludeDotFiles(changelog()), 'no section names `historyKeeper.includeDotFiles`');
  });

  it('still finds all three after the release script renames ## Unreleased (skipped without ## Unreleased)', function () {
    const release = runReleaseScript(changelog());
    if (release === undefined) {
      this.skip();
    }
    const released = release.changelog;
    assert.equal(UNRELEASED_HEADING.test(released), false, 'the release script left a ## Unreleased heading');
    assert.ok(hasExcludeDefaultItem(released), 'no Changed item names `historyKeeper.exclude` and its default after the release');
    assert.ok(hasExcludeDotFilesItem(released), 'no Added item names `historyKeeper.excludeDotFiles` after the release');
    assert.ok(namesIncludeDotFiles(released), 'no section names `historyKeeper.includeDotFiles` after the release');
  });

  it('HK-60: the release script moves the whole ## Unreleased body into the new version section and the notes, and leaves the older sections as they were (skipped without ## Unreleased)', function () {
    const before = changelog();
    const release = runReleaseScript(before);
    if (release === undefined) {
      this.skip();
    }
    assert.deepEqual(promotionProblems(before, release), []);
  });

  it('HK-60: the release that carries the dot-file settings and the metrics page names all four, and its notes keep them while it is ## Unreleased', () => {
    assert.deepEqual(featureReleaseProblems(changelog()), []);
  });

  it('HK-60: finds the dot-file entries in ## 0.3.0 right after the release, with no ## Unreleased', () => {
    const text = sample(
      '## 0.3.0',
      '- Changed the default of `historyKeeper.exclude`.',
      '- Added `historyKeeper.excludeDotFiles` and `historyKeeper.includeDotFiles`.',
      '',
      '## 0.2.1',
      '- Fixed.',
    );
    assert.deepEqual([hasExcludeDefaultItem(text), hasExcludeDotFilesItem(text), namesIncludeDotFiles(text)], [true, true, true]);
  });

  it('HK-60: misses the dot-file entries when no section lists them', () => {
    const text = sample('## Unreleased', '- Added something else.', '', '## 0.2.1', '- Fixed.');
    assert.deepEqual([hasExcludeDefaultItem(text), hasExcludeDotFilesItem(text), namesIncludeDotFiles(text)], [false, false, false]);
  });

  it('finds Changed and Added items both under ### headings and by their opening word', () => {
    const body = ['- Changed by word.', '', '### Changed', '- New default.', '', '### Added', '- A setting.'].join('\n');
    assert.deepEqual(itemsOfKind(body, 'Changed'), ['- Changed by word.', '- New default.']);
    assert.deepEqual(itemsOfKind(body, 'Added'), ['- A setting.']);
  });
});

describe('HK-60: what the release script promotes', () => {
  const BEFORE = sample(
    '## Unreleased',
    '- Added `historyKeeper.excludeDotFiles`.',
    '- Added a metrics page.',
    '',
    '## 0.2.1',
    '- Fixed Restore.',
    '',
    '## 0.2.0',
    '- Two.',
  );

  /** `text` with the line `line` taken out. */
  function without(text: string, line: string): string {
    return text.replace(`${line}\n`, '');
  }

  it('HK-60: accepts what the real script makes of a sample', () => {
    const release = runReleaseScript(BEFORE);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    assert.equal(release.version, '0.3.0');
    assert.deepEqual(promotionProblems(BEFORE, release), []);
  });

  it('HK-60 control: rejects an unreleased entry that landed in the older ## 0.2.1 instead of the new section', () => {
    const release = runReleaseScript(BEFORE);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    const moved = without(release.changelog, '- Added a metrics page.').replace('- Fixed Restore.', '- Fixed Restore.\n- Added a metrics page.');
    const problems = promotionProblems(BEFORE, { ...release, changelog: moved }).join('\n');
    assert.match(problems, /## 0\.3\.0 is not the ## Unreleased body/);
    assert.match(problems, /## 0\.2\.1 changed in the release/);
  });

  it('HK-60 control: rejects release notes that lost a line of ## Unreleased', () => {
    const release = runReleaseScript(BEFORE);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    const notes = without(release.notes, '- Added a metrics page.');
    assert.match(promotionProblems(BEFORE, { ...release, notes }).join('\n'), /the release notes are not the ## Unreleased body/);
  });

  it('HK-60 control: rejects an older section that the release edited', () => {
    const release = runReleaseScript(BEFORE);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    const edited = release.changelog.replace('- Two.', '- Two, edited.');
    assert.match(promotionProblems(BEFORE, { ...release, changelog: edited }).join('\n'), /## 0\.2\.0 changed in the release/);
  });

  it('HK-60 control: rejects a release that dropped an older section', () => {
    const release = runReleaseScript(BEFORE);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    const dropped = release.changelog.replace('\n## 0.2.0\n- Two.', '');
    assert.match(promotionProblems(BEFORE, { ...release, changelog: dropped }).join('\n'), /## 0\.2\.0 is gone after the release/);
  });

  it('HK-60 control: rejects a release that left ## Unreleased in place', () => {
    const release = runReleaseScript(BEFORE);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    assert.match(promotionProblems(BEFORE, { ...release, changelog: BEFORE }).join('\n'), /the first section after Links is ## Unreleased, not ## 0\.3\.0/);
  });
});

describe('HK-60: the release that carries the dot-file settings and the metrics page', () => {
  const FEATURES = [
    '- Changed the default of `historyKeeper.exclude`.',
    '- Added `historyKeeper.excludeDotFiles` and `historyKeeper.includeDotFiles`.',
    '- Added a metrics page behind `historyKeeper.metrics.enabled`.',
  ];

  it('HK-60: accepts the features in ## Unreleased, before their release', () => {
    assert.deepEqual(featureReleaseProblems(sample('## Unreleased', ...FEATURES, '', '## 0.2.1', '- Fixed.')), []);
  });

  it('HK-60: accepts the features in ## 0.3.0 right after their release, with no ## Unreleased', () => {
    assert.deepEqual(featureReleaseProblems(sample('## 0.3.0', ...FEATURES, '', '## 0.2.1', '- Fixed.')), []);
  });

  it('HK-60 control: accepts a next ## Unreleased with unrelated entries above the ## 0.3.0 that carries the features', () => {
    const text = sample('## Unreleased', '- Fixed something else.', '', '## 0.3.0', ...FEATURES, '', '## 0.2.1', '- Fixed.');
    assert.deepEqual(featureReleaseProblems(text), []);
  });

  it('HK-60 control: rejects a CHANGELOG where no section names all four settings', () => {
    const text = sample('## Unreleased', FEATURES[0] ?? '', FEATURES[1] ?? '', '', '## 0.2.1', '- Fixed.');
    assert.match(featureReleaseProblems(text).join('\n'), /no ## Unreleased or version section names all of/);
  });

  it('HK-60 control: rejects release notes of ## Unreleased that lost the metrics setting', () => {
    const text = sample('## Unreleased', ...FEATURES, '', '## 0.2.1', '- Fixed.');
    const release = runReleaseScript(text);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    const notes = release.notes.replace('`historyKeeper.metrics.enabled`', 'the setting');
    assert.match(featureReleaseProblems(text, { ...release, notes }).join('\n'), /the release notes don't name `historyKeeper\.metrics\.enabled`/);
  });
});

/** The settings the storage limits release adds. */
const LIMIT_SETTINGS = ['`historyKeeper.storage.maxSizeMB`', '`historyKeeper.storage.trimOrder`'];

/**
 * The section that carries the storage limits and the built-in excludes: the oldest section after Links, `## Unreleased`
 * or a version, whose body names `historyKeeper.storage.maxSizeMB`, which is the last one in file order. The release that
 * introduced the setting is the home; a later section that only names it, like a one-line fix, is not. Found by what it
 * says, so the tests hold before the release, right after it, and once a later `## Unreleased` sits above it (HK-60).
 */
function limitsHome(text: string): ChangelogSection | undefined {
  return [...dotFileHomes(text)].reverse().find((section) => section.body.includes('`historyKeeper.storage.maxSizeMB`'));
}

/** What the section that carries the storage limits lacks, one line per missing entry. Empty when it has them all. */
function limitsProblems(text: string): string[] {
  const home = limitsHome(text);
  if (home === undefined) {
    return ['no ## Unreleased or version section names `historyKeeper.storage.maxSizeMB`'];
  }
  const changed = itemsOfKind(home.body, 'Changed');
  const added = itemsOfKind(home.body, 'Added');
  const problems: string[] = [];
  const excludeItems = changed.filter((item) => item.includes('`historyKeeper.exclude`'));
  if (excludeItems.length === 0) {
    problems.push(`no Changed item of ## ${home.name} names \`historyKeeper.exclude\``);
  } else if (!excludeItems.some((item) => /`![^`]+`/.test(item))) {
    problems.push(`no Changed item of ## ${home.name} on \`historyKeeper.exclude\` shows how to take a pattern back with a \`!\` entry`);
  }
  if (!changed.some((item) => item.includes('`historyKeeper.maxVersionsPerFile`') && /\b100\b/.test(item))) {
    problems.push(`no Changed item of ## ${home.name} names \`historyKeeper.maxVersionsPerFile\` and its new default 100`);
  }
  for (const setting of LIMIT_SETTINGS) {
    if (!added.some((item) => item.includes(setting))) {
      problems.push(`no Added item of ## ${home.name} names ${setting}`);
    }
  }
  if (!listItems(home.body).some((item) => /\bover the limit\b/i.test(item) && /\bnext save\b/i.test(item))) {
    problems.push(`no item of ## ${home.name} says history over the limit is trimmed at the next save`);
  }
  return problems;
}

/**
 * What the release notes lack, one line per problem, when `text`'s `## Unreleased` is the section that introduces the
 * storage limits (HK-60): the notes the release script writes for it must name both new settings. When the limits came
 * with a version section, a `## Unreleased` above it holds later work, like a one-line fix that names
 * `historyKeeper.storage.maxSizeMB`, and its notes aren't asked about the settings. `release` is the script's run on
 * `text`, made here when left out.
 */
function limitsNotesProblems(text: string, release: ScriptRelease | undefined = undefined): string[] {
  if (limitsHome(text)?.name !== 'Unreleased') {
    return [];
  }
  const run = release ?? runReleaseScript(text);
  if (run === undefined) {
    return ['the release script did not run on ## Unreleased'];
  }
  return LIMIT_SETTINGS.filter((setting) => !run.notes.includes(setting)).map((setting) => `the release notes don't name ${setting}`);
}

/** The entries of the release that introduces the storage limits, as a sample section would list them. */
const LIMIT_ENTRIES = [
  '- Changed `historyKeeper.exclude`: its default is now `[]`, and a built-in list always applies. Take a pattern back with `!**/build/**`.',
  '- Changed the default of `historyKeeper.maxVersionsPerFile` from 0 to 100.',
  '- Added `historyKeeper.storage.maxSizeMB`, 100 MB per project. Existing history over the limit is trimmed at the next save in that project.',
  '- Added `historyKeeper.storage.trimOrder`, which versions a trim removes first.',
];

describe('CHANGELOG: storage limits and built-in excludes', () => {
  /** The entries of the release, as a sample section would list them. */
  const ENTRIES = LIMIT_ENTRIES;

  it('has every entry in ## Unreleased, or in the version section that carries them once released', () => {
    assert.deepEqual(limitsProblems(changelog()), []);
  });

  // HK-60: the notes are asked about the settings only when this ## Unreleased is the one that introduces them. A later
  // ## Unreleased with a fix that names historyKeeper.storage.maxSizeMB is released with notes of its own.
  it('keeps every entry after the release script renames ## Unreleased, and in the notes when ## Unreleased introduces the limits (skipped without ## Unreleased)', function () {
    const before = changelog();
    const release = runReleaseScript(before);
    if (release === undefined) {
      this.skip();
    }
    assert.deepEqual(limitsProblems(release.changelog), []);
    assert.deepEqual(limitsNotesProblems(before, release), []);
  });

  it('accepts the entries in ## Unreleased, before the release', () => {
    assert.deepEqual(limitsProblems(sample('## Unreleased', ...ENTRIES, '', '## 0.3.0', '- Three.')), []);
  });

  it('accepts the entries in ## 0.4.0 right after the release, with no ## Unreleased', () => {
    assert.deepEqual(limitsProblems(sample('## 0.4.0', ...ENTRIES, '', '## 0.3.0', '- Three.')), []);
  });

  it('accepts a later ## Unreleased with other entries above the ## 0.4.0 that carries them', () => {
    assert.deepEqual(limitsProblems(sample('## Unreleased', '- Fixed something else.', '', '## 0.4.0', ...ENTRIES, '', '## 0.3.0', '- Three.')), []);
  });

  it('control: rejects a section that lacks the Added item of historyKeeper.storage.trimOrder', () => {
    const text = sample('## Unreleased', ...ENTRIES.filter((entry) => !entry.includes('trimOrder')), '', '## 0.3.0', '- Three.');
    assert.match(limitsProblems(text).join('\n'), /no Added item of ## Unreleased names `historyKeeper\.storage\.trimOrder`/);
  });

  it('control: rejects an exclude entry that does not show a ! entry', () => {
    const text = sample('## Unreleased', '- Changed `historyKeeper.exclude`: its default is now `[]`.', ...ENTRIES.slice(1), '', '## 0.3.0', '- Three.');
    assert.match(limitsProblems(text).join('\n'), /shows how to take a pattern back/);
  });

  it('control: rejects a section without the upgrade note on history over the limit', () => {
    const entries = ENTRIES.map((entry) => entry.replace(' Existing history over the limit is trimmed at the next save in that project.', ''));
    assert.match(limitsProblems(sample('## Unreleased', ...entries, '', '## 0.3.0', '- Three.')).join('\n'), /over the limit is trimmed at the next save/);
  });

  it('control: rejects a CHANGELOG where no section names historyKeeper.storage.maxSizeMB', () => {
    assert.match(limitsProblems(sample('## Unreleased', '- Fixed.', '', '## 0.3.0', '- Three.')).join('\n'), /no ## Unreleased or version section names/);
  });
});

// HK-60: the limits home is the release that introduced the limits, the oldest section naming
// historyKeeper.storage.maxSizeMB, so a later fix that names the setting doesn't become the home. Each case runs the
// real release script.
describe('HK-60: the release that introduces the storage limits', () => {
  /** The introducing release while it is still `## Unreleased`. */
  const INTRODUCING = sample('## Unreleased', ...LIMIT_ENTRIES, '', '## 0.3.0', '- Three.');
  /** A one-line fix in a later `## Unreleased` that names the size setting, above the release that introduced it. */
  const FIX = '- Fixed the rounding of `historyKeeper.storage.maxSizeMB` in the trim notice.';
  const LATER_FIX = sample('## Unreleased', FIX, '', '## 0.4.0', ...LIMIT_ENTRIES, '', '## 0.3.0', '- Three.');
  /** The introducing entries without the Added item of `historyKeeper.storage.trimOrder`. */
  const WITHOUT_TRIM_ORDER = LIMIT_ENTRIES.filter((entry) => !entry.includes('trimOrder'));

  it('HK-60 (a): accepts the introducing ## Unreleased, its entries and its notes, before the release', () => {
    assert.deepEqual([...limitsProblems(INTRODUCING), ...limitsNotesProblems(INTRODUCING)], []);
  });

  it('HK-60 (a): accepts the introducing release once the release script has promoted it to ## 0.4.0', () => {
    const release = runReleaseScript(INTRODUCING);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    assert.equal(release.version, '0.4.0', 'setup: the script released 0.4.0');
    assert.deepEqual([...promotionProblems(INTRODUCING, release), ...limitsProblems(release.changelog), ...limitsNotesProblems(release.changelog)], []);
  });

  it('HK-60 (b): takes the oldest section naming historyKeeper.storage.maxSizeMB, the ## 0.4.0 that introduced it, as the limits home', () => {
    assert.equal(limitsHome(LATER_FIX)?.name, '0.4.0');
  });

  it('HK-60 (b): accepts a later ## Unreleased holding a one-line fix that names historyKeeper.storage.maxSizeMB above ## 0.4.0, before its release', () => {
    assert.deepEqual([...limitsProblems(LATER_FIX), ...limitsNotesProblems(LATER_FIX)], []);
  });

  it('HK-60 (b): accepts the later fix once the release script has promoted it to ## 0.5.0, with ## 0.4.0 still the limits home', () => {
    const release = runReleaseScript(LATER_FIX);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    assert.equal(release.version, '0.5.0', 'setup: the script released 0.5.0');
    assert.deepEqual([...promotionProblems(LATER_FIX, release), ...limitsProblems(release.changelog), ...limitsNotesProblems(release.changelog)], []);
    assert.equal(limitsHome(release.changelog)?.name, '0.4.0');
  });

  it('HK-60 (c): rejects an introducing ## Unreleased that lacks the Added item of historyKeeper.storage.trimOrder', () => {
    const text = sample('## Unreleased', ...WITHOUT_TRIM_ORDER, '', '## 0.3.0', '- Three.');
    assert.match(limitsProblems(text).join('\n'), /no Added item of ## Unreleased names `historyKeeper\.storage\.trimOrder`/);
  });

  it('HK-60 (c): still rejects the introducing release without that item once the release script has promoted it to ## 0.4.0', () => {
    const text = sample('## Unreleased', ...WITHOUT_TRIM_ORDER, '', '## 0.3.0', '- Three.');
    const release = runReleaseScript(text);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    assert.match(limitsProblems(release.changelog).join('\n'), /no Added item of ## 0\.4\.0 names `historyKeeper\.storage\.trimOrder`/);
  });

  it('HK-60 (c): still rejects an introducing ## 0.4.0 without that item when a later fix that names historyKeeper.storage.maxSizeMB sits above it', () => {
    const text = sample('## Unreleased', FIX, '', '## 0.4.0', ...WITHOUT_TRIM_ORDER, '', '## 0.3.0', '- Three.');
    assert.match(limitsProblems(text).join('\n'), /no Added item of ## 0\.4\.0 names `historyKeeper\.storage\.trimOrder`/);
  });

  it('HK-60 (c): rejects release notes of the introducing ## Unreleased that lost historyKeeper.storage.trimOrder', () => {
    const release = runReleaseScript(INTRODUCING);
    assert.ok(release, 'setup: the sample has ## Unreleased');
    const notes = release.notes.split('`historyKeeper.storage.trimOrder`').join('the order setting');
    assert.match(limitsNotesProblems(INTRODUCING, { ...release, notes }).join('\n'), /the release notes don't name `historyKeeper\.storage\.trimOrder`/);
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

  it('HK-60: renames a new ## Unreleased above a released ## 0.2.0 to ## 0.2.1, and the result follows the rule', () => {
    const text = sample('## Unreleased', '- Next.', '', '## 0.2.0', '- Two.', '', '## 0.1.2', '- One two.');
    const released = releasedChangelog(text);
    assert.equal(released, sample('## 0.2.1', '- Next.', '', '## 0.2.0', '- Two.', '', '## 0.1.2', '- One two.'));
    assert.deepEqual(changelogProblems(released ?? ''), []);
  });
});

describe('HK-60: where the agents guide entry about the archives belongs', () => {
  const ENTRY = '- Changed the agents guide for the monthly zip archives.';

  it('HK-60: accepts the entry in ## Unreleased before ## 0.2.0 exists', () => {
    const text = sample('## Unreleased', ENTRY, '', '## 0.1.2', '- One two.');
    assert.deepEqual(archiveGuideEntryProblems(text), []);
  });

  it('HK-60: accepts the entry in ## 0.2.0 right after the release, with no ## Unreleased', () => {
    const text = sample('## 0.2.0', ENTRY, '', '## 0.1.2', '- One two.');
    assert.deepEqual(archiveGuideEntryProblems(text), []);
  });

  it('HK-60: accepts the entry in ## 0.2.0 when a later ## Unreleased does not list it', () => {
    const text = sample('## Unreleased', '- Next.', '', '## 0.2.0', ENTRY, '', '## 0.1.2', '- One two.');
    assert.deepEqual(archiveGuideEntryProblems(text), []);
  });

  it('HK-60: accepts the entry in ## 0.2.0 when later releases follow it', () => {
    const text = sample('## 0.3.0', '- Three.', '', '## 0.2.1', '- Two one.', '', '## 0.2.0', ENTRY, '', '## 0.1.2', '- One two.');
    assert.deepEqual(archiveGuideEntryProblems(text), []);
  });

  it('HK-60: rejects a pre-release CHANGELOG whose ## Unreleased lacks the entry', () => {
    const text = sample('## Unreleased', '- Next.', '', '## 0.1.2', '- One two.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## Unreleased item names the agents guide and the archives/);
  });

  it('HK-60: rejects a released CHANGELOG whose ## 0.2.0 lacks the entry', () => {
    const text = sample('## 0.2.0', '- Two.', '', '## 0.1.2', '- One two.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## 0\.2\.0 item names the agents guide and the archives/);
  });

  it('HK-60: rejects the entry in a later ## Unreleased when ## 0.2.0 lacks it', () => {
    const text = sample('## Unreleased', ENTRY, '', '## 0.2.0', '- Two.', '', '## 0.1.2', '- One two.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## 0\.2\.0 item names the agents guide and the archives/);
  });

  it('HK-60: rejects the entry in another version section when ## 0.2.0 lacks it', () => {
    const text = sample('## 0.2.1', ENTRY, '', '## 0.2.0', '- Two.', '', '## 0.1.2', '- One two.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## 0\.2\.0 item names the agents guide and the archives/);
  });

  it('HK-60: rejects a CHANGELOG with neither ## 0.2.0 nor ## Unreleased', () => {
    const text = sample('## 0.1.2', ENTRY, '', '## 0.1.0', '- First release.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## 0\.2\.0 and no ## Unreleased section/);
  });

  it('HK-60: rejects the entry written as a paragraph instead of a list item', () => {
    const text = sample('## 0.2.0', ENTRY.slice(2), '', '- Two.', '', '## 0.1.2', '- One two.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## 0\.2\.0 item names the agents guide and the archives/);
  });

  it('HK-60: rejects an item that names the agents guide without the archives', () => {
    const text = sample('## 0.2.0', '- Changed the agents guide.', '', '## 0.1.2', '- One two.');
    assert.match(archiveGuideEntryProblems(text).join('\n'), /no ## 0\.2\.0 item names the agents guide and the archives/);
  });

  it('HK-60: still finds the entry in ## 0.2.0 after the release script renames a later ## Unreleased', () => {
    const text = sample('## Unreleased', '- Next.', '', '## 0.2.0', ENTRY, '', '## 0.1.2', '- One two.');
    assert.deepEqual(archiveGuideEntryProblems(releasedChangelog(text) ?? ''), []);
  });
});

describe('HK-60: each change listed once per section', () => {
  it('HK-60: accepts distinct leads in ## Unreleased before a release', () => {
    const text = sample('## Unreleased', '- Added A: one.', '- Added B: two.', '', '## 0.1.0', '- First release.');
    assert.deepEqual(duplicateLeadProblems(text), []);
  });

  it('HK-60: rejects two items of ## Unreleased with the same lead before their first colon', () => {
    const text = sample('## Unreleased', '- Added A: one.', '- Added A: again.', '', '## 0.1.0', '- First release.');
    assert.match(duplicateLeadProblems(text).join('\n'), /## Unreleased lists "- Added A" more than once/);
  });

  it('HK-60: rejects two items of a released version section with the same lead, with no ## Unreleased', () => {
    const text = sample('## 0.2.0', '- Added A: one.', '- Added A: again.', '', '## 0.1.0', '- First release.');
    assert.match(duplicateLeadProblems(text).join('\n'), /## 0\.2\.0 lists "- Added A" more than once/);
  });

  it('HK-60: rejects a repeat the release script carried from ## Unreleased into the new version section', () => {
    const text = sample('## Unreleased', '- Added A: one.', '- Added A: again.', '', '## 0.2.0', '- Two.');
    assert.match(duplicateLeadProblems(releasedChangelog(text) ?? '').join('\n'), /## 0\.2\.1 lists "- Added A" more than once/);
  });

  it('HK-60: accepts the same lead in two different sections, as a change and its later fix', () => {
    const text = sample('## Unreleased', '- Added A: fixed.', '', '## 0.2.0', '- Added A: one.', '', '## 0.1.0', '- First release.');
    assert.deepEqual(duplicateLeadProblems(text), []);
  });
});
