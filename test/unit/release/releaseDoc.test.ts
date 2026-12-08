// Keeps docs/release-history-keeper.md in step with the workflows: which artifact holds which .vsix, what the
// identity check covers, where CI runs the integration tests, and how a release recovers from a failed step.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { SHIPPED_FILES } from './shippedFiles';

const ROOT = path.resolve(__dirname, '../../../..');

/** The release guide's text, read fresh for each caller. */
function releaseDoc(): string {
  return readFileSync(path.join(ROOT, 'docs', 'release-history-keeper.md'), 'utf8').replace(/\r\n/g, '\n');
}

// ---------------------------------------------------------------------------------------------
// Markdown text helpers: headings, sections, prose blocks and sentences outside code blocks.

/** True for a line that opens or closes a fenced code block. */
function isFence(line: string): boolean {
  return line.trimStart().startsWith('```');
}

/** A heading outside code blocks. */
interface DocHeading {
  level: number;
  text: string;
  /** 0-based line index. */
  line: number;
}

/** Every Markdown heading outside fenced code blocks. */
function docHeadings(text: string): DocHeading[] {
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

/** The text under `heading` up to the next heading of the same or a higher level. */
function sectionText(text: string, heading: DocHeading): string {
  const end = docHeadings(text).find((h) => h.line > heading.line && h.level <= heading.level);
  return text.split('\n').slice(heading.line + 1, end?.line).join('\n');
}

/**
 * The prose blocks of `text` outside code blocks: paragraphs, list items and table rows, each joined
 * into one line. Headings are left out. A list item keeps its continuation lines.
 */
function proseBlocks(text: string): string[] {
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
function sentences(text: string): string[] {
  return proseBlocks(text).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z`"([*])/));
}

/** `text` without fenced code blocks and inline code spans, for checks that apply to prose only. */
function proseOnly(text: string): string {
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

/**
 * The text about one topic: the section under the first heading that matches `topic`, or else every
 * prose block that matches it, joined with blank lines.
 */
function region(topic: RegExp): string {
  const text = releaseDoc();
  const heading = docHeadings(text).find((h) => topic.test(h.text));
  if (heading) {
    return sectionText(text, heading);
  }
  return proseBlocks(text)
    .filter((block) => topic.test(block))
    .join('\n\n');
}

/** Prose blocks that name the artifact `name` in backticks. */
function blocksNaming(name: string): string[] {
  return proseBlocks(releaseDoc()).filter((block) => block.includes(`\`${name}\``));
}

// ---------------------------------------------------------------------------------------------
// Style checks.

/** The words the user's writing rules ban, with their usual forms. */
const BANNED_WORDS =
  /\b(delv(?:e|es|ed|ing)|tapestr(?:y|ies)|landscapes?|realms?|embark\w*|vibrant\w*|beacons?|symphon\w*|testaments?|treasure troves?|game[- ]changers?|groundbreaking|revolutioni[sz]\w*|supercharg\w*|captivat\w*|seamless\w*|elevat\w*|embrac\w*|navigat\w*|leverag\w*|pivotal|crucial\w*|foster\w*|underscor\w*|showcas\w*|bolster\w*|ever-evolving|multifaceted|holistic\w*|synerg\w*|nuanced|robust\w*|comprehensive\w*)\b/gi;

/**
 * Names of other extensions and products the doc must not use: the extensions our plugins replace, and
 * coding tools and agents. Plain platforms the docs need (VS Code, GitHub, npm, the Marketplace) are fine.
 * Stored base64-encoded, as JSON `[pattern, flags]` pairs, because the project rules let no plugin file,
 * tests included, name another extension or product in plain text.
 */
const OTHER_PRODUCTS_BASE64 =
  'W1siYWN0Ym95MTY4IiwiZ2kiXSxbIlxcYnZzY29kZS10YXNrc1xcYiIsImciXSxbIlxcYlRhc2tzIGV4dGVuc2lvblxcYiIsImdpIl0sWyJhbGVmcmFnbmFuaSIsImdpIl0sWyJcXGJCb29rbWFya3MgZXh0ZW5zaW9uXFxiIiwiZyJdLFsieHl6XFwubG9jYWwtaGlzdG9yeSIsImdpIl0sWyJcXGJMb2NhbCBIaXN0b3J5XFxiIiwiZyJdLFsiXFxiQ2xhdWRlXFxiIiwiZyJdLFsiXFxiQ29kZXhcXGIiLCJnIl0sWyJcXGJDb3BpbG90XFxiIiwiZyJdLFsiXFxiQ2hhdEdQVFxcYiIsImciXSxbIlxcYkdlbWluaVxcYiIsImciXSxbIlxcYldpbmRzdXJmXFxiIiwiZyJdLFsiXFxiVml0ZXN0XFxiIiwiZyJdLFsiXFxiVml0ZVxcYiIsImciXSxbIlxcYmVzYnVpbGRcXGIiLCJnIl0sWyJcXGJ3ZWJwYWNrXFxiIiwiZ2kiXSxbIlxcYkplc3RcXGIiLCJnIl1d';

function otherProductPatterns(): RegExp[] {
  const pairs = JSON.parse(Buffer.from(OTHER_PRODUCTS_BASE64, 'base64').toString('utf8')) as Array<[string, string]>;
  return pairs.map(([source, flags]) => new RegExp(source, flags));
}

/** Lines of `text` (1-based number and text) that hold an em dash. */
function emDashLines(text: string): string[] {
  return text.split('\n').flatMap((line, index) => (line.includes('—') ? [`${index + 1}: ${line}`] : []));
}

/** Banned words in the prose of `text`, outside code. */
function bannedWords(text: string): string[] {
  return [...proseOnly(text).matchAll(BANNED_WORDS)].map((match) => match[0]);
}

/** Names of other extensions or products anywhere in `text`, code included. */
function otherProducts(text: string): string[] {
  return otherProductPatterns().flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[0]));
}

// ---------------------------------------------------------------------------------------------

describe('release guide (docs/release-history-keeper.md)', () => {
  describe('HK-23: the tested commit', () => {
    it('HK-23: says the release builds and commits on top of the commit CI tested, not the current main', () => {
      const found = proseBlocks(releaseDoc()).filter((block) => /\b(commit|SHA) CI tested\b|\btested (commit|SHA)\b/i.test(block));
      assert.ok(found.length > 0, 'no paragraph says the release works from the commit CI tested');
    });
  });

  describe('HK-23 (artifacts)', () => {
    it("HK-23 (artifacts): names the vsix artifact as CI's build from before the bump", () => {
      const found = blocksNaming('vsix').filter(
        (block) => /\bCI\b/.test(block) && /\b(before the bump|pre-bump|previous version|old version|current version|not bumped)\b/i.test(block),
      );
      assert.ok(found.length > 0, "no paragraph says the `vsix` artifact is CI's build of the version before the bump");
    });

    it('HK-23 (artifacts): names release-vsix as the candidate with the bumped version', () => {
      const found = blocksNaming('release-vsix').filter((block) => /\b(candidate|bumped|new version|after the bump)\b/i.test(block));
      assert.ok(found.length > 0, 'no paragraph says the `release-vsix` artifact is the candidate with the new version');
    });

    it('HK-23 (artifacts): points the dry run to the release-vsix artifact', () => {
      const dryRun = proseBlocks(releaseDoc()).filter((block) => /\bdry run\b/i.test(block));
      assert.ok(
        dryRun.some((block) => block.includes('`release-vsix`')),
        'no paragraph about the dry run names the `release-vsix` artifact',
      );
      const wrong = dryRun.filter((block) => block.includes('`vsix`') && !block.includes('`release-vsix`'));
      assert.deepEqual(wrong, [], "these dry-run paragraphs point to CI's `vsix` artifact only");
    });
  });

  describe('HK-27: integration tests on two VS Code versions', () => {
    it('HK-27: says CI runs the integration tests on stable and on 1.81.0', () => {
      const found = proseBlocks(releaseDoc()).filter((block) => /\b1\.81\.0\b/.test(block) && /\bstable\b/.test(block));
      assert.ok(found.length > 0, 'no paragraph names both `stable` and `1.81.0` for the integration tests');
    });

    it('HK-27: says the stable run must pass and blocks a release when it fails', () => {
      const found = sentences(region(/\bCI\b/)).filter((s) => /\bstable\b/.test(s) && /\b(must pass|blocks?)\b/i.test(s) && !/\b(doesn't|does not|never) block/i.test(s));
      assert.ok(found.length > 0, 'the CI section must say the stable run must pass or blocks a release');
    });

    it("HK-27: says the 1.81.0 job reports a failure as a warning but doesn't block a release, and why", () => {
      const found = proseBlocks(region(/\bCI\b/)).filter(
        (block) =>
          /\b1\.81\.0\b/.test(block) &&
          /\b(doesn't|does not|never) block\w*/i.test(block) &&
          /\brelease\b/i.test(block) &&
          /\bwarning\b/i.test(block) &&
          /\b(froze|freez\w*|frozen)\b/i.test(block),
      );
      assert.ok(found.length > 0, "no paragraph of the CI section says the 1.81.0 job warns, doesn't block a release, and that it froze on the runners");
    });

    it('HK-27: says the maintainer runs the 1.81.0 integration tests locally before each release', () => {
      const found = proseBlocks(region(/\bCI\b/)).filter(
        (block) => block.includes('npm run test:integration -- --code-version 1.81.0') && /\blocal\w*/i.test(block) && /\bbefore\b[^.]*\brelease/i.test(block),
      );
      assert.ok(found.length > 0, 'the CI section must give `npm run test:integration -- --code-version 1.81.0` as the local run before each release');
    });

    it("HK-27: says in one line that this reverses part of the Task Bar audit's V-01", () => {
      const found = sentences(region(/\bCI\b/)).filter((s) => /\bV-01\b/.test(s) && /\brevers\w*/i.test(s));
      assert.ok(found.length > 0, 'the CI section must say this reverses part of V-01');
    });
  });

  describe('HK-24 (63a7ee6): the untrusted test setup', () => {
    it('HK-24 (63a7ee6): says each run covers the multi-root, single-folder, empty-window and untrusted (Restricted Mode) setups', () => {
      const text = proseOnly(region(/\bCI\b/));
      assert.match(text, /\bmulti-root\b/i, 'the CI section must name the multi-root setup');
      assert.match(text, /\bsingle[- ]folder\b/i, 'the CI section must name the single-folder setup');
      assert.match(text, /\b(empty[- ]window|no folder)\b/i, 'the CI section must name the empty-window setup');
      assert.match(text, /\bRestricted Mode\b/, 'the CI section must name the untrusted setup, in Restricted Mode');
      assert.match(text, /\b(untrusted|not trusted)\b/i, 'the CI section must say the Restricted Mode setup opens a workspace that is not trusted');
    });

    it('HK-24 (63a7ee6): says the restricted setup installs the packaged .vsix into a fresh extensions folder on every run', () => {
      const found = proseBlocks(region(/\bCI\b/)).filter(
        (block) =>
          /\b(Restricted Mode|untrusted|restricted setup)\b/i.test(block) &&
          /\binstall\w*/i.test(block) &&
          /\.vsix\b|\bpackag\w*/i.test(block) &&
          /\b(fresh|new|own)\b[^.]*\bextensions folder\b/i.test(block) &&
          /\b(every|each) run\b|\bper run\b/i.test(block),
      );
      assert.ok(found.length > 0, 'no paragraph of the CI section says the restricted setup installs the packaged .vsix into a fresh extensions folder on every run');
    });

    it("HK-24 (63a7ee6): says why a development extension isn't enough: VS Code doesn't apply the trust gate to one", () => {
      const found = sentences(region(/\bCI\b/)).filter(
        (s) => /\bdevelopment extension\b/i.test(s) && /\btrust\b/i.test(s) && /\b(skip\w*|bypass\w*|never|not)\b|n't\b/i.test(s),
      );
      assert.ok(found.length > 0, "the CI section must say VS Code doesn't gate a development extension on workspace trust");
    });

    it("HK-24 (63a7ee6): says the install goes through that VS Code version's own command line and a failed install fails the run", () => {
      const found = proseBlocks(region(/\bCI\b/)).filter(
        (block) => /\binstall\w*/i.test(block) && /\bcommand line\b|\bCLI\b/.test(block) && /\bfail\w*/i.test(block),
      );
      assert.ok(found.length > 0, "the CI section must say the .vsix is installed with that VS Code's command line, and that a failed install fails the run");
    });

    it('HK-24 (63a7ee6): says the restricted setup relies on a launch wrapper that drops --disable-workspace-trust, and that its first test fails if that stops working', () => {
      const found = proseBlocks(region(/\bCI\b/)).filter(
        (block) =>
          block.includes('`--disable-workspace-trust`') &&
          /\b(wrap\w*|launch\w*)\b/i.test(block) &&
          /\bfirst test\b[^.]*\bfail\w*|\bfail\w*[^.]*\bfirst test\b/i.test(block),
      );
      assert.ok(
        found.length > 0,
        'no paragraph in the CI section says the test runner adds --disable-workspace-trust, that the config wraps the launch ' +
          'so only the restricted window loses it, and that the first test of the restricted setup fails when that stops working',
      );
    });
  });

  describe('HK-30: integration time limit and rerun', () => {
    const FREEZE = /\b(freez\w*|froze|frozen|hangs?|hung|stuck)\b/i;
    const RERUNS = /\b(re-?runs?|re-?ran|runs? (again|once more)|retr(y|ies|ied))\b/i;
    const NEGATION = /\b(never|not|no)\b|n't\b/i;

    it('HK-30: says each integration run has a time limit', () => {
      const found = sentences(region(/\bCI\b/)).filter((s) => /\btime limit\b|\blimit of \d+ minutes\b|\b\d+[- ]minute limit\b/i.test(s));
      assert.ok(found.length > 0, 'the CI section must say each integration run has a time limit');
    });

    it('HK-30: says a frozen run is killed and fails', () => {
      const text = sentences(region(/\bCI\b/)).filter((s) => FREEZE.test(s));
      assert.ok(
        text.some((s) => /\bkill\w*/i.test(s)),
        'the CI section must say a run that freezes is killed',
      );
      assert.ok(
        text.some((s) => /\bfail\w*/i.test(s)),
        'the CI section must say a run that freezes fails',
      );
    });

    it("HK-30: says the 1.81.0 run reruns once when VS Code's file watcher crashed", () => {
      const found = proseBlocks(region(/\bCI\b/)).filter(
        (block) =>
          /\b1\.81\.0\b/.test(block) &&
          RERUNS.test(block) &&
          /\bfile watcher\b/i.test(block) &&
          /\bcrash\w*/i.test(block) &&
          /\b(once|one (more )?(time|rerun|re-run|retry|attempt))\b/i.test(block),
      );
      assert.ok(found.length > 0, 'no paragraph of the CI section says the 1.81.0 run reruns once after a file watcher crash');
    });

    it('HK-30: says the stable run never reruns', () => {
      const found = sentences(region(/\bCI\b/)).filter((s) => /\bstable\b/.test(s) && RERUNS.test(s) && NEGATION.test(s));
      assert.ok(found.length > 0, "the CI section must say the stable run doesn't rerun");
    });

    it('HK-30: says a rerun shows as a warning on the run', () => {
      const found = sentences(region(/\bCI\b/)).filter((s) => RERUNS.test(s) && /\bwarning\b/i.test(s));
      assert.ok(found.length > 0, 'the CI section must say a rerun shows as a warning');
    });
  });

  describe('First release', () => {
    it('First release: says the first release uses the minor bump, which gives 0.1.0, not a patch', () => {
      const found = sentences(region(/\bCutting a release\b/i)).filter(
        (s) => /\bfirst release\b/i.test(s) && /\bminor\b/.test(s) && /\b0\.1\.0\b/.test(s),
      );
      assert.ok(found.length > 0, 'no sentence says the first release uses the minor bump and gives 0.1.0');
      assert.match(region(/\bCutting a release\b/i), /\b0\.0\.1\b/, 'the doc must say a patch would give 0.0.1');
    });
  });

  describe('HK-29: identity check', () => {
    const IDENTITY = /identity/i;

    it('HK-29: says the identity check runs on pushes to main and in the release workflow', () => {
      const text = region(IDENTITY);
      assert.match(text, /\bpush(es)?\b[^.]*\bmain\b/i, 'it must say the check runs on pushes to main');
      assert.match(text, /\brelease (workflow|run|job)\b|release\.yml/i, 'it must say the check runs in the release workflow');
    });

    it("HK-29: says the identity check doesn't run on pull requests, from anyone", () => {
      const text = region(IDENTITY);
      assert.ok(
        sentences(text).some((s) => /\bpull requests?\b/i.test(s) && /\b(not|never|no|skip\w*)\b|n't\b/i.test(s)),
        "it must say the check doesn't run on pull requests",
      );
      const some = sentences(text).filter(
        (s) => /\bpull requests?\b/i.test(s) && /\b(other people|others|forks?|outside contributors?)\b/i.test(s),
      );
      assert.deepEqual(some, [], 'the check skips every pull request, not only those of other people');
    });

    it('HK-29: says package-lock.json is left out because its registry metadata has third-party addresses', () => {
      const text = region(IDENTITY);
      assert.ok(text.includes('package-lock.json'), 'it must name package-lock.json');
      assert.match(text, /\bregistry\b/i, 'it must say the exception is for registry metadata');
      assert.match(text, /\b(third-party|other people's|package authors'?|maintainers'?)\b/i, 'it must say whose addresses those are');
      assert.match(text, /\baddress(es)?\b/i);
    });

    it('HK-29: says a match prints only its file and line, not the value', () => {
      const text = region(IDENTITY);
      assert.match(text, /\bfile and line\b/i, 'it must say a match prints as file and line');
      assert.match(text, /\bvalue\b/i, "it must say the matched value isn't printed");
    });
  });

  describe('HK-26: failed release steps', () => {
    const RETRY = /\b(retry|retrying|re-?run)\w*/i;

    it('HK-26: says the push is atomic, so a moved main leaves no tag', () => {
      const atomic = proseBlocks(releaseDoc()).filter((block) => /\batomic\w*/i.test(block));
      assert.ok(atomic.length > 0, 'no paragraph says the commit and tag are pushed atomically');
      assert.ok(
        atomic.some((block) => /\bmain\b/.test(block) && /\bno (new )?tag\b|\btag\b[^.]*\b(isn't|is not|never)\b|\bneither\b/i.test(block)),
        'the paragraph on the atomic push must say a moved main leaves no tag',
      );
    });

    it('HK-26: describes re-running the failed run after a failed GitHub Release step', () => {
      const text = region(RETRY);
      assert.match(text, /\bre-?run\b/i, 'it must say to re-run the failed job or run');
      assert.match(text, /\bGitHub Release\b/, 'it must name the GitHub Release step');
      assert.match(text, /\bfail\w*/i);
    });

    it('HK-26: says not to start a new release run, because it would bump the version again', () => {
      const found = sentences(region(RETRY)).filter(
        (s) => /\b(don't|do not|never)\b[^.]*\b(start|begin|dispatch)\b[^.]*\bnew\b/i.test(s) && /\bbump\w*\b[^.]*\bagain\b|\b(second|another) bump\b/i.test(s),
      );
      assert.ok(found.length > 0, 'the retry text must say a new run would bump the version again');
    });

    it("HK-26: says the retry checks the tag's commit, the version and the .vsix version, then creates the release", () => {
      const text = region(RETRY);
      for (const [what, pattern] of [
        ['the existing tag', /\btag\b/i],
        ['its commit', /\bcommit\b/i],
        ['the version', /\bversion\b/i],
        ['the .vsix', /\.vsix\b/],
        ['that it then creates the release', /\bcreat\w*\b[^.]*\brelease\b/i],
      ] as const) {
        assert.match(text, pattern, `the retry text must name ${what}`);
      }
    });
  });

  describe('HK-27 (63a7ee6): lockfile version fields', () => {
    const LOCKFILE = /package-lock\.json|\blockfile\b/i;

    it("HK-27 (63a7ee6): says the release stops when the lockfile's version fields don't match the release version", () => {
      const found = sentences(releaseDoc()).filter(
        (s) =>
          LOCKFILE.test(s) &&
          /\bversion\b/i.test(s) &&
          /\b(match\w*|equal\w*|same as)\b|\b(isn't|is not|aren't|are not|doesn't|does not|don't|do not)\b/i.test(s) &&
          /\b(new|release|bumped) version\b|\$VERSION\b|<version>/i.test(s) &&
          /\b(stop\w*|fail\w*|refus\w*)\b/i.test(s),
      );
      assert.ok(found.length > 0, 'no sentence says a lockfile version field that does not match the release version stops the release');
    });

    it('HK-27 (63a7ee6): names both lockfile fields the release checks, version and packages[""].version', () => {
      const text = proseBlocks(releaseDoc())
        .filter((block) => LOCKFILE.test(block))
        .join('\n');
      assert.match(text, /packages\[""\]\.version/, 'the doc does not name packages[""].version');
      assert.match(text, /\b(top-level|both)\b[^.]*\bversion\b|`version`/i, 'the doc does not name the top-level version field');
    });
  });

  describe('HK-30 (63a7ee6): one recorded .vsix', () => {
    it('HK-30 (63a7ee6): says the build uploads exactly one .vsix, the one named after the new version', () => {
      const found = sentences(releaseDoc()).filter((s) => /\b(exactly|only) one\b/i.test(s) && /\.vsix\b/.test(s));
      assert.ok(found.length > 0, 'no sentence says the build keeps exactly one .vsix');
      assert.ok(
        found.some((s) => /vscode-history-keeper-<version>\.vsix|\bversion\w*\b/i.test(s)),
        `the sentence does not say the .vsix is the versioned one: ${found.join(' | ')}`,
      );
    });

    it('HK-30 (63a7ee6): says both the GitHub Release step and the Marketplace publish check the .vsix name and SHA-256 against release-asset.json', () => {
      const found = proseBlocks(releaseDoc()).filter(
        (block) => block.includes('release-asset.json') && /SHA-256/.test(block) && /\bname\b/i.test(block) && /\bGitHub Release\b/.test(block) && /\bMarketplace\b/.test(block),
      );
      assert.ok(found.length > 0, 'no paragraph says the GitHub Release step and the Marketplace publish both check name and SHA-256 against release-asset.json');
    });

    it('HK-30 (63a7ee6): says the publish job checks the .vsix against release-asset.json before it publishes', () => {
      const publish = proseBlocks(releaseDoc()).filter((block) => /`publish`/.test(block) && /\bMarketplace\b/.test(block));
      assert.ok(publish.length > 0, 'no paragraph describes the publish job');
      assert.ok(
        publish.some((block) => block.includes('release-asset.json') && /\b(check\w*|verif\w*)\b/i.test(block)),
        `the publish job's description does not say it checks the .vsix against release-asset.json: ${publish.join(' | ')}`,
      );
    });

    it('HK-30 (63a7ee6): names release-github.mjs verify as the check', () => {
      assert.match(releaseDoc(), /release-github\.mjs verify\b/, 'the doc does not name `release-github.mjs verify`');
    });

    it('HK-30 (63a7ee6): says a second .vsix stops the release or the publish', () => {
      const found = sentences(releaseDoc()).filter(
        (s) =>
          /\b(second|another|extra|more than one|two)\b[^.]*\.vsix\b|\.vsix\b[^.]*\b(second|another|extra|more than one)\b/i.test(s) && /\b(stop\w*|fail\w*|refus\w*)\b/i.test(s),
      );
      assert.ok(found.length > 0, 'no sentence says a second .vsix stops the run');
    });
  });

  describe('HK-59: the package inventory', () => {
    /**
     * The file names in backticks in the sentence that lists what `npx vsce ls` prints: the first sentence, from the
     * one naming `npx vsce ls` onward in its paragraph, that says it lists something. Undefined when there is none.
     */
    function vsceLsInventory(): string[] | undefined {
      const block = proseBlocks(releaseDoc()).find((candidate) => candidate.includes('`npx vsce ls`'));
      if (block === undefined) {
        return undefined;
      }
      const all = sentences(block);
      const from = all.findIndex((s) => s.includes('`npx vsce ls`'));
      const listing = all.slice(from).find((s) => /\blists?\b/i.test(s));
      if (listing === undefined) {
        return undefined;
      }
      return [...listing.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '').filter((name) => name !== 'npx vsce ls');
    }

    it('HK-59: the files the guide says `npx vsce ls` lists are exactly the files the .vsix ships', () => {
      const listed = vsceLsInventory();
      assert.ok(listed, 'the guide has no sentence that lists what `npx vsce ls` prints');
      assert.deepEqual([...new Set(listed)].sort(), [...SHIPPED_FILES].sort());
    });
  });

  describe('HK-26 (63a7ee6): a failed download while checking an existing asset', () => {
    const RETRY = /\b(retry|retrying|re-?run)\w*/i;
    const DOWNLOAD_FAILED = /\bdownload\w*\b[^.]*\bfail\w*|\bfail\w*\b[^.]*\bdownload\w*/i;

    it('HK-26 (63a7ee6): says a failed download of an existing asset never replaces it', () => {
      const found = sentences(region(RETRY)).filter(
        (s) => DOWNLOAD_FAILED.test(s) && /\b(never|not|doesn't|does not|won't|nothing)\b[^.]*\b(replac\w*|upload\w*|clobber\w*)/i.test(s),
      );
      assert.ok(found.length > 0, 'the retry text does not say a failed download leaves the asset in place');
    });

    it('HK-26 (63a7ee6): says the script retries the download before it stops', () => {
      const found = sentences(region(RETRY)).filter(
        (s) => /\bdownload\w*/i.test(s) && /\b(retr(y|ies|ied)|tries\b[^.]*\bagain|(three|3) (attempts|tries|times))\b/i.test(s),
      );
      assert.ok(found.length > 0, 'the retry text does not say the download is retried');
    });

    it('HK-26 (63a7ee6): says a re-run is the way on after the download kept failing', () => {
      const found = sentences(region(RETRY)).filter((s) => DOWNLOAD_FAILED.test(s) && /\bre-?run\w*/i.test(s));
      assert.ok(found.length > 0, 'the retry text does not say to re-run after a failed download');
    });
  });

  describe('Style', () => {
    it('Style: has no em dash', () => {
      assert.deepEqual(emDashLines(releaseDoc()), []);
    });

    it('Style: uses none of the banned words', () => {
      assert.deepEqual(bannedWords(releaseDoc()), []);
    });

    it('Style: names no other extension or product', () => {
      assert.deepEqual(otherProducts(releaseDoc()), []);
    });
  });
});
