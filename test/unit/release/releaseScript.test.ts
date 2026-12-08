// Drives scripts/release-github.mjs, the release job's recovery logic, the way the workflow runs it: plain `node`,
// the repo as working directory, and `gh` from PATH. Here `gh` is the fake from fakeGh.ts.
import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { assetBytes, fakeAsset, installFakeGh, RELEASE_SCRIPT, sha256, shQuote, type FakeAsset, type FakeGhState, type FakeRelease, type NotesEditMode, type UploadMode } from './fakeGh';
import { BUNDLE_BYTES, vsixOf, zipOf } from './vsixZip';

const ROOT = path.resolve(__dirname, '../../../..');

// ---------------------------------------------------------------------------------------------
// Running the script.

/** What a run of the script did. */
interface ScriptResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The caller's environment without anything git, the runner or gh would read from it. */
function cleanEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(GIT|GITHUB|GH|RUNNER)_/.test(key)) {
      env[key] = value;
    }
  }
  return env;
}

/** Runs `node scripts/release-github.mjs <args>` in `cwd`. */
function runScript(cwd: string, args: string[], env: Record<string, string>): ScriptResult {
  assert.ok(existsSync(RELEASE_SCRIPT), `${path.relative(ROOT, RELEASE_SCRIPT)} does not exist`);
  const result = spawnSync(process.execPath, [RELEASE_SCRIPT, ...args], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Fails unless the run exited non-zero with a message of its own, not a crash. */
function assertFailed(result: ScriptResult, mentions?: string): void {
  assert.ok(result.status !== 0 && result.status !== null, `expected a non-zero exit, got ${result.status}:\n${result.stdout}${result.stderr}`);
  assert.ok(result.stderr.trim() !== '', `no message on stderr:\n${result.stdout}`);
  assert.doesNotMatch(result.stderr, /^\s+at .*:\d+:\d+\)?$/m, `crashed with a stack trace instead of a message:\n${result.stderr}`);
  if (mentions !== undefined) {
    assert.ok(result.stderr.includes(mentions), `the message does not name ${mentions}:\n${result.stderr}`);
  }
}

/** Fails unless the run exited 0. */
function assertPassed(result: ScriptResult): void {
  assert.equal(result.status, 0, `exit ${result.status}:\n${result.stdout}${result.stderr}`);
}

/** Makes a temp folder, runs `body` in it and removes the folder. */
function withTempDir<T>(prefix: string, body: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The non-empty lines of a log file. */
function logLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

const VERSION = '0.4.0';
const TAG = `v${VERSION}`;
const VSIX = `vscode-history-keeper-${VERSION}.vsix`;
const NOTES = '- A fix for names like ünïcødé ✓.\n';

/**
 * The package.json every scenario's working directory holds, as the build job leaves it, and the manifest inside
 * VSIX_BYTES: the .vsix the build made from it.
 */
const BUILT_PACKAGE = { name: 'vscode-history-keeper', displayName: 'History Keeper', version: VERSION };

/**
 * Deterministic .vsix bytes: a real archive whose extension/package.json is BUILT_PACKAGE, with a bundle that doesn't
 * compress, so half of it is clearly not all of it.
 */
const VSIX_BYTES = vsixOf(BUILT_PACKAGE);
const TRUNCATED = VSIX_BYTES.subarray(0, Math.floor(VSIX_BYTES.length / 2));
const OTHER_BYTES = Buffer.from('not the release candidate\n');

/** The record the build job writes for VSIX_BYTES. */
const RECORD = { name: VSIX, sha256: sha256(VSIX_BYTES) };

/** A second .vsix of an older version, as a wildcard upload or a stray file would bring it. */
const EXTRA = 'vscode-history-keeper-0.3.9.vsix';

/**
 * Recorded names that check-tag and github-release refuse: not a plain .vsix file name of letters, digits, `_`, `.`
 * and `-`, or one that gh could read as an option. Each with what is wrong with it, for the test name.
 */
const BAD_RECORD_NAMES: readonly (readonly [string, string])[] = [
  ['--repo=x.vsix', 'looks like a gh option'],
  ['-x.vsix', 'starts with a dash'],
  ['a b.vsix', 'has a space'],
  ['x.zip', 'is not a .vsix'],
  ['ünï ✓.vsix', 'has non-ASCII characters'],
  ['.vsix', 'has nothing before .vsix'],
];

// ---------------------------------------------------------------------------------------------

describe('scripts/release-github.mjs', function () {
  // Each test starts node, and the github-release tests start the fake gh several times.
  this.timeout(30_000);

  describe('HK-16: usage', () => {
    it('HK-16: an unknown command exits non-zero with a message', () => {
      withTempDir('history-keeper-release-script-', (dir) => {
        assertFailed(runScript(dir, ['no-such-command'], cleanEnvironment()));
      });
    });

    it('HK-16: check-tag without a version exits non-zero with a message', () => {
      withTempDir('history-keeper-release-script-', (dir) => {
        writeFileSync(path.join(dir, VSIX), VSIX_BYTES);
        writeJson(path.join(dir, 'release-asset.json'), RECORD);
        assertFailed(runScript(dir, ['check-tag'], cleanEnvironment()));
      });
    });
  });

  describe('HK-16: record', () => {
    it('HK-16: record writes the .vsix file name and its SHA-256 digest', () => {
      withTempDir('history-keeper-release-script-', (dir) => {
        writeFileSync(path.join(dir, VSIX), VSIX_BYTES);
        assertPassed(runScript(dir, ['record', VSIX, 'release-asset.json'], cleanEnvironment()));
        const record: unknown = JSON.parse(readFileSync(path.join(dir, 'release-asset.json'), 'utf8'));
        assert.deepEqual(record, { name: VSIX, sha256: sha256(VSIX_BYTES) });
      });
    });

    it('HK-16: record stores the base name of a .vsix in another folder', () => {
      withTempDir('history-keeper-release-script-', (dir) => {
        mkdirSync(path.join(dir, 'dist'));
        writeFileSync(path.join(dir, 'dist', VSIX), VSIX_BYTES);
        assertPassed(runScript(dir, ['record', path.join('dist', VSIX), 'release-asset.json'], cleanEnvironment()));
        const record = JSON.parse(readFileSync(path.join(dir, 'release-asset.json'), 'utf8')) as { name?: unknown };
        assert.equal(record.name, VSIX);
      });
    });

    it('HK-16: record keeps a unicode file name with spaces as it is', () => {
      withTempDir('history-keeper-release-script-', (dir) => {
        const name = 'history keeper ✓ ünï.vsix';
        writeFileSync(path.join(dir, name), OTHER_BYTES);
        assertPassed(runScript(dir, ['record', name, 'release-asset.json'], cleanEnvironment()));
        const record: unknown = JSON.parse(readFileSync(path.join(dir, 'release-asset.json'), 'utf8'));
        assert.deepEqual(record, { name, sha256: sha256(OTHER_BYTES) });
      });
    });

    it('HK-16: record fails and writes no record when the .vsix is missing', () => {
      withTempDir('history-keeper-release-script-', (dir) => {
        assertFailed(runScript(dir, ['record', VSIX, 'release-asset.json'], cleanEnvironment()));
        assert.ok(!existsSync(path.join(dir, 'release-asset.json')), 'release-asset.json was written for a missing .vsix');
      });
    });
  });

  // ---------------------------------------------------------------------------------------------

  describe('HK-16: check-tag', () => {
    /** The three files the release commit changes, as the build job leaves them. */
    const BUILD_FILES: Record<string, string> = {
      'package.json': `${JSON.stringify(BUILT_PACKAGE, null, 2)}\n`,
      'package-lock.json': `${JSON.stringify({ name: 'vscode-history-keeper', version: VERSION, lockfileVersion: 3, packages: { '': { name: 'vscode-history-keeper', version: VERSION } } }, null, 2)}\n`,
      'CHANGELOG.md': `# Changelog\n\n## ${VERSION}\n\n- A fix.\n\n## 0.3.1\n\n- Older.\n`,
    };

    /** The same files at the tested commit. */
    const TESTED_FILES: Record<string, string> = {
      'package.json': `${JSON.stringify({ name: 'vscode-history-keeper', displayName: 'History Keeper', version: '0.3.1' }, null, 2)}\n`,
      'package-lock.json': `${JSON.stringify({ name: 'vscode-history-keeper', version: '0.3.1', lockfileVersion: 3, packages: { '': { name: 'vscode-history-keeper', version: '0.3.1' } } }, null, 2)}\n`,
      'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n- A fix.\n\n## 0.3.1\n\n- Older.\n',
    };

    /** What an earlier attempt left, and what the build job downloaded. */
    interface TagScenario {
      /**
       * Where tag v0.4.0 is: absent, on a commit on top of the tested one, on top of a later commit, or on the tested
       * commit itself. `nested-only`: no v0.4.0, only a tag v0.4.0/x on a release commit on top of the tested one.
       * `merge`: on a release commit with the build's files and two parents, the tested commit first and a side commit.
       */
      tag?: 'none' | 'on-tested' | 'on-later' | 'tested-itself' | 'nested-only' | 'merge';
      /**
       * Where main is on the remote, as the release job's checkout (all branches and tags) fetched it into
       * refs/remotes/origin/main: on the tagged commit (the default when there is a tag, as the atomic push leaves it),
       * on a commit pushed after it (`after-tag`), still on the tested commit (the default without a tag, and with a
       * tag a release commit that never reached main), or not fetched at all.
       */
      fetchedMain?: 'tag' | 'after-tag' | 'tested' | 'absent';
      /** Release files whose content at the tag differs from the build's. */
      tagFiles?: Record<string, string>;
      /** Other files the tagged commit changes or adds. */
      tagExtra?: Record<string, string>;
      /** The text of release-asset.json, or null for none. Defaults to the record of VSIX_BYTES. */
      record?: string | null;
      /** The local .vsix, or null for none. Defaults to VSIX_BYTES. */
      localVsix?: Buffer | null;
      /** The file name of the local .vsix, and the name the default record gives. Defaults to VSIX. */
      vsixName?: string;
      /** GITHUB_SHA: the tested commit (default) or unset. */
      githubSha?: 'tested' | 'unset';
      /** What GITHUB_OUTPUT holds before the run. */
      outputBefore?: string;
      /** The name of a second .vsix (with other bytes) next to the recorded one, or none. */
      extraVsix?: string;
    }

    /** What a check-tag run did. */
    interface TagRun extends ScriptResult {
      /** GITHUB_OUTPUT after the run. */
      output: string;
      /** The arguments of every git call the script made, one string per call. */
      gitCalls: string[];
    }

    function runCheckTag(scenario: TagScenario = {}): TagRun {
      return withTempDir('history-keeper-check-tag-', (root) => {
        const repo = path.join(root, 'repo');
        mkdirSync(repo);
        const env: Record<string, string> = {
          ...cleanEnvironment(),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        };
        const gitEnv = { ...env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: '', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: '' };
        const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();
        const write = (files: Record<string, string>): void => {
          for (const [name, content] of Object.entries(files)) {
            mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
            writeFileSync(path.join(repo, name), content);
          }
        };

        git('init', '-q');
        write({ 'README.md': '# History Keeper\n', 'src/a.txt': 'a\n' });
        git('add', '.');
        git('commit', '-q', '-m', 'Base');
        const base = git('rev-parse', 'HEAD');
        write(TESTED_FILES);
        git('add', '.');
        git('commit', '-q', '-m', 'Tested commit');
        const sha = git('rev-parse', 'HEAD');

        // The commit tag v0.4.0 points at, when there is one.
        let tagged: string | undefined;
        const tag = scenario.tag ?? 'none';
        if (tag === 'tested-itself') {
          git('tag', '-a', TAG, '-m', `Release ${VERSION}`);
          tagged = sha;
        } else if (tag === 'nested-only') {
          write(BUILD_FILES);
          git('add', '.');
          git('commit', '-q', '-m', `Release ${VERSION}`);
          git('tag', '-a', `${TAG}/x`, '-m', `Release ${VERSION}`);
          git('checkout', '-q', sha);
        } else if (tag === 'merge') {
          // The build's tree on top of the tested commit, committed with a second parent from a side branch.
          const side = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'Side work');
          write({ ...BUILD_FILES, ...scenario.tagFiles, ...scenario.tagExtra });
          git('add', '.');
          const tree = git('write-tree');
          tagged = git('commit-tree', tree, '-p', sha, '-p', side, '-m', `Release ${VERSION}`);
          git('tag', '-a', TAG, tagged, '-m', `Release ${VERSION}`);
          git('reset', '-q', '--hard', sha);
        } else if (tag !== 'none') {
          if (tag === 'on-later') {
            git('commit', '-q', '--allow-empty', '-m', 'Pushed after the tested commit');
          }
          write({ ...BUILD_FILES, ...scenario.tagFiles, ...scenario.tagExtra });
          git('add', '.');
          git('commit', '-q', '-m', `Release ${VERSION}`);
          git('tag', '-a', TAG, '-m', `Release ${VERSION}`);
          tagged = git('rev-parse', 'HEAD');
          git('checkout', '-q', sha);
        }

        // The remote main the release job's checkout fetched, with all branches and tags.
        const fetchedMain = scenario.fetchedMain ?? (tagged === undefined ? 'tested' : 'tag');
        if (fetchedMain !== 'absent') {
          const remote = path.join(root, 'remote.git');
          execFileSync('git', ['init', '-q', '--bare', remote], { env: gitEnv });
          git('remote', 'add', 'origin', remote);
          let main = sha;
          if (fetchedMain === 'tag' || fetchedMain === 'after-tag') {
            assert.ok(tagged !== undefined, 'setup: main can only be on the tag when there is one');
            main = fetchedMain === 'tag' ? tagged : git('commit-tree', `${tagged}^{tree}`, '-p', tagged, '-m', 'Pushed after the release');
          }
          git('push', '-q', 'origin', `${main}:refs/heads/main`, ...(tagged === undefined ? [] : [`refs/tags/${TAG}`]));
          git('fetch', '-q', 'origin');
        }

        // What the release job has after the checkout of the tested commit and the two downloads.
        write(BUILD_FILES);
        writeFileSync(path.join(repo, 'release-notes.md'), NOTES);
        const vsixName = scenario.vsixName ?? VSIX;
        const localVsix = scenario.localVsix === undefined ? VSIX_BYTES : scenario.localVsix;
        if (localVsix !== null) {
          writeFileSync(path.join(repo, vsixName), localVsix);
        }
        if (scenario.extraVsix !== undefined) {
          writeFileSync(path.join(repo, scenario.extraVsix), OTHER_BYTES);
        }
        const record = scenario.record === undefined ? `${JSON.stringify({ ...RECORD, name: vsixName }, null, 2)}\n` : scenario.record;
        if (record !== null) {
          writeFileSync(path.join(repo, 'release-asset.json'), record);
        }
        const outputFile = path.join(root, 'github-output');
        writeFileSync(outputFile, scenario.outputBefore ?? '');

        // A git first on PATH that logs each call and hands it to the real git, so a test can tell whether the
        // script reached git at all.
        const gitLog = path.join(root, 'git-calls.log');
        const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env }).trim();
        const wrapperBin = path.join(root, 'git-bin');
        mkdirSync(wrapperBin);
        writeFileSync(path.join(wrapperBin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shQuote(gitLog)}\nexec ${shQuote(realGit)} "$@"\n`, { mode: 0o755 });
        writeFileSync(gitLog, '');

        const runEnv: Record<string, string> = { ...env, GITHUB_OUTPUT: outputFile, PATH: `${wrapperBin}${path.delimiter}${env.PATH ?? ''}` };
        if ((scenario.githubSha ?? 'tested') === 'tested') {
          runEnv.GITHUB_SHA = sha;
        }
        const result = runScript(repo, ['check-tag', VERSION], runEnv);
        return { ...result, output: readFileSync(outputFile, 'utf8'), gitCalls: logLines(gitLog) };
      });
    }

    /** The `tagged=` lines of a GITHUB_OUTPUT text. */
    function taggedLines(output: string): string[] {
      return output.split('\n').filter((line) => line.startsWith('tagged='));
    }

    it('HK-16: check-tag passes when there is no tag', () => {
      assertPassed(runCheckTag());
    });

    it('HK-16: check-tag writes nothing to GITHUB_OUTPUT when there is no tag', () => {
      const run = runCheckTag();
      assertPassed(run);
      assert.equal(run.output, '');
    });

    it('HK-16: check-tag fails when the local .vsix differs from release-asset.json', () => {
      assertFailed(runCheckTag({ localVsix: TRUNCATED }), VSIX);
    });

    it('HK-16: check-tag fails when the .vsix named in release-asset.json is not there', () => {
      assertFailed(runCheckTag({ localVsix: null }), VSIX);
    });

    it('HK-16: check-tag fails when release-asset.json is missing', () => {
      assertFailed(runCheckTag({ record: null }), 'release-asset.json');
    });

    it('HK-16: check-tag fails when release-asset.json is not valid JSON', () => {
      assertFailed(runCheckTag({ record: '{ "name": ' }), 'release-asset.json');
    });

    it('HK-16: check-tag fails when release-asset.json has no sha256', () => {
      assertFailed(runCheckTag({ record: `${JSON.stringify({ name: VSIX })}\n` }));
    });

    it('HK-16: check-tag accepts a tag on top of the tested commit that holds the build files', () => {
      assertPassed(runCheckTag({ tag: 'on-tested' }));
    });

    it('HK-16: check-tag writes tagged=true to GITHUB_OUTPUT for an accepted tag', () => {
      const run = runCheckTag({ tag: 'on-tested' });
      assertPassed(run);
      assert.deepEqual(taggedLines(run.output), ['tagged=true']);
    });

    it('HK-16: check-tag appends to GITHUB_OUTPUT and keeps what earlier steps wrote', () => {
      const run = runCheckTag({ tag: 'on-tested', outputBefore: 'earlier=kept\n' });
      assertPassed(run);
      assert.ok(run.output.startsWith('earlier=kept\n'), `GITHUB_OUTPUT lost the earlier line: ${JSON.stringify(run.output)}`);
      assert.deepEqual(taggedLines(run.output), ['tagged=true']);
    });

    it("HK-16: check-tag fails when the tag's parent is a commit after the tested one", () => {
      const run = runCheckTag({ tag: 'on-later' });
      assertFailed(run, TAG);
      assert.deepEqual(taggedLines(run.output), []);
    });

    it('HK-16: check-tag fails when the tag sits on the tested commit itself', () => {
      assertFailed(runCheckTag({ tag: 'tested-itself' }), TAG);
    });

    it("HK-16: check-tag fails when CHANGELOG.md at the tag has another section than the build's", () => {
      const run = runCheckTag({ tag: 'on-tested', tagFiles: { 'CHANGELOG.md': `# Changelog\n\n## ${VERSION}\n\n- Another fix.\n\n## 0.3.1\n\n- Older.\n` } });
      assertFailed(run, 'CHANGELOG.md');
      assert.deepEqual(taggedLines(run.output), []);
    });

    it('HK-16: check-tag fails when package.json at the tag has another version', () => {
      const pkg = `${JSON.stringify({ name: 'vscode-history-keeper', displayName: 'History Keeper', version: '0.4.1' }, null, 2)}\n`;
      assertFailed(runCheckTag({ tag: 'on-tested', tagFiles: { 'package.json': pkg } }), 'package.json');
    });

    it('HK-16: check-tag fails when package.json at the tag differs only in formatting', () => {
      const pkg = `${JSON.stringify({ name: 'vscode-history-keeper', displayName: 'History Keeper', version: VERSION })}\n`;
      assertFailed(runCheckTag({ tag: 'on-tested', tagFiles: { 'package.json': pkg } }), 'package.json');
    });

    it("HK-16: check-tag fails when package-lock.json at the tag differs from the build's", () => {
      const lock = `${JSON.stringify({ name: 'vscode-history-keeper', version: VERSION, lockfileVersion: 3, packages: { '': { name: 'vscode-history-keeper', version: '0.4.1' } } }, null, 2)}\n`;
      assertFailed(runCheckTag({ tag: 'on-tested', tagFiles: { 'package-lock.json': lock } }), 'package-lock.json');
    });

    it('HK-16: check-tag fails when the tagged commit also changes another file', () => {
      assertFailed(runCheckTag({ tag: 'on-tested', tagExtra: { 'src/a.txt': 'changed\n' } }), 'src/a.txt');
    });

    it('HK-16: check-tag fails when the tagged commit adds a file', () => {
      assertFailed(runCheckTag({ tag: 'on-tested', tagExtra: { 'extra ✓.txt': 'new\n' } }));
    });

    it('HK-16: check-tag fails on a good tag when the local .vsix differs from release-asset.json', () => {
      assertFailed(runCheckTag({ tag: 'on-tested', localVsix: OTHER_BYTES }), VSIX);
    });

    it('HK-16: check-tag fails when the tag exists and GITHUB_SHA is unset', () => {
      const run = runCheckTag({ tag: 'on-tested', githubSha: 'unset' });
      assertFailed(run);
      assert.deepEqual(taggedLines(run.output), []);
    });

    it('HK-16: check-tag treats a tag v<version>/x as no tag v<version> and passes', () => {
      assertPassed(runCheckTag({ tag: 'nested-only' }));
    });

    it('HK-16: check-tag writes nothing to GITHUB_OUTPUT when only a tag v<version>/x exists', () => {
      const run = runCheckTag({ tag: 'nested-only' });
      assertPassed(run);
      assert.equal(run.output, '');
    });

    for (const [name, what] of BAD_RECORD_NAMES) {
      it(`HK-16: check-tag fails naming release-asset.json when the recorded name ${what}`, () => {
        const run = runCheckTag({ vsixName: name });
        assertFailed(run, 'release-asset.json');
        assert.deepEqual(taggedLines(run.output), []);
      });
    }

    it('HK-16: check-tag fails naming release-asset.json for an option-like recorded name even when tag v<version> is ours', () => {
      const run = runCheckTag({ tag: 'on-tested', vsixName: '--repo=x.vsix' });
      assertFailed(run, 'release-asset.json');
      assert.deepEqual(taggedLines(run.output), []);
    });

    // A tag of ours is the commit the atomic push put on main: one parent, the tested commit, and on the main branch
    // the checkout fetched. A tag made by hand that only looks like ours (a release commit that never reached main, or a
    // merge commit) must stop the run before anything is released, since the push is skipped for it.
    describe('BH-26: check-tag accepts only a release commit on main with the tested commit as its one parent', () => {
      it('BH-26: check-tag accepts a tag on main whose commit has the tested commit as its one parent', () => {
        const run = runCheckTag({ tag: 'on-tested', fetchedMain: 'tag' });
        assertPassed(run);
        assert.deepEqual(taggedLines(run.output), ['tagged=true']);
      });

      it('BH-26: check-tag accepts the tag after main moved on past the release commit', () => {
        const run = runCheckTag({ tag: 'on-tested', fetchedMain: 'after-tag' });
        assertPassed(run);
        assert.deepEqual(taggedLines(run.output), ['tagged=true']);
      });

      it('BH-26: check-tag refuses a release commit that is not on the fetched main, naming the tag and main', () => {
        const run = runCheckTag({ tag: 'on-tested', fetchedMain: 'tested' });
        assertFailed(run, TAG);
        assert.match(run.stderr, /\bmain\b/, `the message does not name main:\n${run.stderr}`);
      });

      it('BH-26: check-tag writes no tagged= line for a release commit that is not on the fetched main', () => {
        const run = runCheckTag({ tag: 'on-tested', fetchedMain: 'tested' });
        assertFailed(run);
        assert.deepEqual(taggedLines(run.output), []);
      });

      it('BH-26: check-tag refuses the tag when main was not fetched, since it can not tell the commit is on main', () => {
        const run = runCheckTag({ tag: 'on-tested', fetchedMain: 'absent' });
        assertFailed(run, TAG);
        assert.deepEqual(taggedLines(run.output), []);
      });

      it('BH-26: check-tag refuses a merge commit whose first parent is the tested commit, naming the tag and its parents', () => {
        const run = runCheckTag({ tag: 'merge' });
        assertFailed(run, TAG);
        assert.match(run.stderr, /parent/i, `the message does not say what is wrong with the parents:\n${run.stderr}`);
      });

      it('BH-26: check-tag writes no tagged= line for a merge commit on main', () => {
        const run = runCheckTag({ tag: 'merge' });
        assertFailed(run);
        assert.deepEqual(taggedLines(run.output), []);
      });

      it('BH-26: check-tag refuses a release commit on main whose one parent is not the tested commit', () => {
        const run = runCheckTag({ tag: 'on-later', fetchedMain: 'tag' });
        assertFailed(run, TAG);
        assert.deepEqual(taggedLines(run.output), []);
      });

      it('BH-26: check-tag still passes with no tag and main fetched on the tested commit', () => {
        const run = runCheckTag({ tag: 'none', fetchedMain: 'tested' });
        assertPassed(run);
        assert.equal(run.output, '');
      });
    });

    // check-tag runs the same check as `verify` before anything else: one .vsix, named <name>-<version>.vsix after
    // package.json and the version, with the recorded SHA-256.
    describe('HK-30 (63a7ee6): check-tag checks the one recorded .vsix first', () => {
      it('HK-30 (63a7ee6): check-tag fails when a second .vsix sits next to the recorded one', () => {
        assertFailed(runCheckTag({ extraVsix: EXTRA }));
      });

      it('HK-30 (63a7ee6): check-tag names the second .vsix, or says how many there are, when it fails on it', () => {
        const run = runCheckTag({ extraVsix: EXTRA });
        assertFailed(run);
        assert.ok(run.stderr.includes(EXTRA) || /\b(2|two)\b/i.test(run.stderr), `the message names neither ${EXTRA} nor the count:\n${run.stderr}`);
      });

      it('HK-30 (63a7ee6): check-tag runs no git when a second .vsix sits next to the recorded one', () => {
        const run = runCheckTag({ tag: 'on-tested', extraVsix: EXTRA });
        assertFailed(run);
        assert.deepEqual(run.gitCalls, [], 'check-tag ran git before it checked the .vsix files');
      });

      it('HK-30 (63a7ee6): check-tag on our own tag writes no tagged= line when a second .vsix sits next to the recorded one', () => {
        const run = runCheckTag({ tag: 'on-tested', extraVsix: EXTRA });
        assertFailed(run);
        assert.deepEqual(taggedLines(run.output), []);
      });

      it('HK-30 (63a7ee6): check-tag fails naming release-asset.json when the recorded name has another version than <version>', () => {
        const run = runCheckTag({ vsixName: EXTRA });
        assertFailed(run, 'release-asset.json');
        assert.deepEqual(run.gitCalls, [], 'check-tag ran git before it checked the recorded name');
      });
    });
  });

  // ---------------------------------------------------------------------------------------------

  describe('HK-16: github-release', () => {
    /** What a github-release run did. */
    interface GithubRun extends ScriptResult {
      calls: string[][];
      state: FakeGhState;
      /** The files in the working directory after the run, with their bytes. */
      filesAfter: Map<string, Buffer>;
      /** The same before the run. */
      filesBefore: Map<string, Buffer>;
    }

    interface GithubScenario {
      /** The release an earlier attempt left. Defaults to none. */
      release?: FakeRelease | null;
      uploadMode?: UploadMode;
      /** The local .vsix, or null for none. Defaults to VSIX_BYTES, the bytes the record names. */
      localVsix?: Buffer | null;
      /** The name of a second .vsix (with other bytes) next to the recorded one, or none. */
      extraVsix?: string;
      /** How many downloads the fake gh fails with a network error; -1 for all. Defaults to none. */
      downloadFailures?: number;
      /** How many downloads the fake gh breaks off after half the bytes, leaving a partial file; -1 for all. Defaults to none. */
      partialDownloadFailures?: number;
      /** The file name of the local .vsix, and the name the default record gives. Defaults to VSIX. */
      vsixName?: string;
      /** release-asset.json, or null for none. */
      record?: unknown;
      /** The contents of release-notes.md. Defaults to NOTES. */
      notesFile?: string;
      /** How the fake gh treats a notes edit. Defaults to applying it. */
      notesEditMode?: NotesEditMode;
    }

    function release(isDraft: boolean, assets: FakeAsset[]): FakeRelease {
      return { tag: TAG, isDraft, title: VERSION, notes: NOTES, assets };
    }

    /** A release like `release()` whose notes are `notes` instead of NOTES. */
    function releaseWithNotes(isDraft: boolean, assets: FakeAsset[], notes: string): FakeRelease {
      return { ...release(isDraft, assets), notes };
    }

    function filesOf(dir: string): Map<string, Buffer> {
      return new Map(readdirSync(dir).map((name) => [name, readFileSync(path.join(dir, name))]));
    }

    function runGithubRelease(scenario: GithubScenario = {}): GithubRun {
      return withTempDir('history-keeper-github-release-', (root) => {
        const cwd = path.join(root, 'work');
        const tmp = path.join(root, 'tmp');
        mkdirSync(cwd);
        mkdirSync(tmp);
        const vsixName = scenario.vsixName ?? VSIX;
        const localVsix = scenario.localVsix === undefined ? VSIX_BYTES : scenario.localVsix;
        if (localVsix !== null) {
          writeFileSync(path.join(cwd, vsixName), localVsix);
        }
        if (scenario.extraVsix !== undefined) {
          writeFileSync(path.join(cwd, scenario.extraVsix), OTHER_BYTES);
        }
        // The release job's package.json, as release-files brings it: its name and the version name the .vsix.
        writeJson(path.join(cwd, 'package.json'), BUILT_PACKAGE);
        writeFileSync(path.join(cwd, 'release-notes.md'), scenario.notesFile ?? NOTES);
        const record = scenario.record === undefined ? { ...RECORD, name: vsixName } : scenario.record;
        if (record !== null) {
          writeJson(path.join(cwd, 'release-asset.json'), record);
        }
        const gh = installFakeGh(root, {
          release: scenario.release ?? null,
          uploadMode: scenario.uploadMode ?? 'ok',
          notesEditMode: scenario.notesEditMode ?? 'ok',
          ...(scenario.downloadFailures === undefined ? {} : { downloadFailures: scenario.downloadFailures }),
          ...(scenario.partialDownloadFailures === undefined ? {} : { partialDownloadFailures: scenario.partialDownloadFailures }),
        });
        const filesBefore = filesOf(cwd);
        const env: Record<string, string> = {
          ...cleanEnvironment(),
          ...gh.env,
          PATH: `${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          GH_TOKEN: 'fake-token',
          TMPDIR: tmp,
          RUNNER_TEMP: tmp,
        };
        const result = runScript(cwd, ['github-release', VERSION], env);
        return { ...result, calls: gh.calls(), state: gh.state(), filesBefore, filesAfter: filesOf(cwd) };
      });
    }

    /** Indexes of the `gh release <command>` calls. */
    function indexesOf(run: GithubRun, command: string): number[] {
      return run.calls.flatMap((call, at) => (call[0] === 'release' && call[1] === command ? [at] : []));
    }

    /** Indexes of the calls that upload the .vsix with --clobber. */
    function clobberUploads(run: GithubRun): number[] {
      return indexesOf(run, 'upload').filter((at) => {
        const call = run.calls[at] ?? [];
        return call.includes('--clobber') && call.some((arg) => path.basename(arg.split('#')[0] ?? '') === VSIX);
      });
    }

    /** Indexes of the calls that publish the release. */
    function publishes(run: GithubRun): number[] {
      return indexesOf(run, 'edit').filter((at) => (run.calls[at] ?? []).includes('--draft=false'));
    }

    /** The value of a flag in a call: `--name value`, `--name=value` or `-s value`. */
    function flagValue(call: readonly string[], long: string, short?: string): string | undefined {
      for (let i = 0; i < call.length; i++) {
        const arg = call[i] ?? '';
        if (arg.startsWith(`${long}=`)) {
          return arg.slice(long.length + 1);
        }
        if (arg === long || (short !== undefined && arg === short)) {
          return call[i + 1];
        }
      }
      return undefined;
    }

    /** Indexes of the `gh release edit` calls that change the notes, from a file or from text. */
    function notesEdits(run: GithubRun): number[] {
      return indexesOf(run, 'edit').filter((at) => {
        const call = run.calls[at] ?? [];
        return flagValue(call, '--notes-file', '-F') !== undefined || flagValue(call, '--notes', '-n') !== undefined;
      });
    }

    /** The asset named like the .vsix in the final state. */
    function finalVsix(run: GithubRun): FakeAsset | undefined {
      return run.state.release?.assets.find((a) => a.name === VSIX);
    }

    /** Fails unless the release ends published with exactly the .vsix bytes under its name. */
    function assertPublishedWithVsix(run: GithubRun): void {
      assertPassed(run);
      assert.ok(run.state.release, 'no release exists after the run');
      assert.equal(run.state.release.isDraft, false, 'the release is still a draft');
      const vsix = finalVsix(run);
      assert.ok(vsix, `the release has no ${VSIX}: ${run.state.release.assets.map((a) => a.name).join(', ')}`);
      assert.equal(sha256(assetBytes(vsix)), RECORD.sha256, 'the release asset is not the recorded .vsix');
    }

    /** Fails unless a download of the asset comes after the last upload and before `before` (when given). */
    function assertVerifiedAfterUpload(run: GithubRun, before?: number): void {
      const lastUpload = Math.max(...indexesOf(run, 'upload'));
      assert.ok(lastUpload >= 0, `nothing was uploaded: ${JSON.stringify(run.calls)}`);
      const verified = indexesOf(run, 'download').some((at) => at > lastUpload && (before === undefined || at < before));
      assert.ok(verified, `the upload was not downloaded back to check it${before === undefined ? '' : ' before publishing'}: ${JSON.stringify(run.calls)}`);
    }

    describe('HK-16: a first attempt', () => {
      it('HK-16: github-release creates the release as a draft with --verify-tag, the version as title and release-notes.md', () => {
        const run = runGithubRelease();
        assertPassed(run);
        const creates = indexesOf(run, 'create');
        assert.equal(creates.length, 1, `gh calls: ${JSON.stringify(run.calls)}`);
        const create = run.calls[creates[0] ?? -1] ?? [];
        assert.equal(create[2], TAG, `create: ${create.join(' ')}`);
        assert.ok(create.includes('--draft') || create.includes('--draft=true') || create.includes('-d'), `not a draft: ${create.join(' ')}`);
        assert.ok(create.includes('--verify-tag'), `no --verify-tag: ${create.join(' ')}`);
        assert.equal(flagValue(create, '--title', '-t'), VERSION, `title: ${create.join(' ')}`);
        assert.equal(path.basename(flagValue(create, '--notes-file', '-F') ?? ''), 'release-notes.md', `notes: ${create.join(' ')}`);
      });

      it('HK-16: github-release attaches no file when it creates the release', () => {
        const run = runGithubRelease();
        assertPassed(run);
        for (const at of indexesOf(run, 'create')) {
          const create = run.calls[at] ?? [];
          assert.ok(!create.some((arg) => arg.endsWith('.vsix')), `create attaches a file: ${create.join(' ')}`);
        }
      });

      it('HK-16: github-release on a tag with no release ends with a published release whose asset is the .vsix', () => {
        assertPublishedWithVsix(runGithubRelease());
      });

      it('HK-16: github-release gives the new release the notes from release-notes.md', () => {
        const run = runGithubRelease();
        assertPassed(run);
        assert.equal(run.state.release?.notes, NOTES);
      });

      it('HK-16: github-release uploads with --clobber, downloads the asset back, then publishes, in that order', () => {
        const run = runGithubRelease();
        assertPassed(run);
        const create = indexesOf(run, 'create')[0] ?? -1;
        const upload = clobberUploads(run)[0] ?? -1;
        const publish = publishes(run)[0] ?? -1;
        assert.ok(create >= 0 && upload > create, `no upload with --clobber after the create: ${JSON.stringify(run.calls)}`);
        assert.ok(publish > upload, `no publish after the upload: ${JSON.stringify(run.calls)}`);
        assertVerifiedAfterUpload(run, publish);
      });

      it('HK-16: github-release calls gh only on tag v<version>', () => {
        const run = runGithubRelease();
        assertPassed(run);
        for (const call of run.calls) {
          assert.equal(call[2], TAG, `gh call on another tag: ${call.join(' ')}`);
        }
      });

      it('HK-16: github-release leaves the working directory as it found it', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED)]) });
        assertPassed(run);
        assert.deepEqual([...run.filesAfter.keys()].sort(), [...run.filesBefore.keys()].sort(), 'files were added to or removed from the working directory');
        for (const [name, bytes] of run.filesBefore) {
          assert.ok(run.filesAfter.get(name)?.equals(bytes), `${name} changed in the working directory`);
        }
      });
    });

    describe('HK-16: a re-run finds a draft', () => {
      it('HK-16: github-release on a draft without the .vsix (stopped before the upload) uploads, verifies and publishes it', () => {
        const run = runGithubRelease({ release: release(true, []) });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'create'), [], `a second release was created: ${JSON.stringify(run.calls)}`);
        assertVerifiedAfterUpload(run, publishes(run)[0]);
      });

      it('HK-16: github-release on a draft with a truncated .vsix (interrupted upload) ends published with the full .vsix', () => {
        assertPublishedWithVsix(runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED)]) }));
      });

      it('HK-16: github-release on a draft with a truncated .vsix uploads it again with --clobber', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED)]) });
        assertPassed(run);
        assert.ok(clobberUploads(run).length >= 1, `no upload with --clobber: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a draft with a truncated .vsix publishes only after downloading the new upload', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED)]) });
        assertPassed(run);
        const publish = publishes(run)[0];
        assert.ok(publish !== undefined, `the draft was not published: ${JSON.stringify(run.calls)}`);
        assert.ok(Math.max(...clobberUploads(run)) < publish, `published before the upload: ${JSON.stringify(run.calls)}`);
        assertVerifiedAfterUpload(run, publish);
      });

      it("HK-16: github-release on a draft whose .vsix upload never finished (can't be downloaded) uploads it again and publishes", () => {
        assertPublishedWithVsix(runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED, 'starter')]) }));
      });

      it('HK-16: github-release on a draft with the right .vsix publishes it without uploading again', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, VSIX_BYTES)]) });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'upload'), [], `uploaded again: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release does not take an asset with the right bytes under another name for the .vsix', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset('vscode-history-keeper-0.3.9.vsix', VSIX_BYTES)]) });
        assertPublishedWithVsix(run);
        assert.ok(clobberUploads(run).length >= 1, `the .vsix was not uploaded: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release finds the .vsix by its recorded name next to other assets', () => {
        const run = runGithubRelease({
          release: release(true, [fakeAsset('checksums.txt', OTHER_BYTES), fakeAsset(VSIX, VSIX_BYTES), fakeAsset(`${VSIX}.sig`, OTHER_BYTES)]),
        });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'upload'), [], `uploaded again: ${JSON.stringify(run.calls)}`);
      });
    });

    describe('HK-16: a re-run finds a published release', () => {
      it('HK-16: github-release on a published release with the right .vsix uploads, creates and edits nothing', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, VSIX_BYTES)]) });
        assertPublishedWithVsix(run);
        for (const command of ['create', 'upload', 'edit']) {
          assert.deepEqual(indexesOf(run, command), [], `gh release ${command} was called: ${JSON.stringify(run.calls)}`);
        }
      });

      it('HK-16: github-release on a published release with a wrong .vsix uploads it again and verifies it', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, OTHER_BYTES)]) });
        assertPublishedWithVsix(run);
        assert.ok(clobberUploads(run).length >= 1, `no upload with --clobber: ${JSON.stringify(run.calls)}`);
        assertVerifiedAfterUpload(run);
      });

      it('HK-16: github-release on a published release with a wrong .vsix does not edit the release', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, OTHER_BYTES)]) });
        assertPassed(run);
        assert.deepEqual(indexesOf(run, 'edit'), [], `gh release edit was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a published release without the .vsix uploads it', () => {
        assertPublishedWithVsix(runGithubRelease({ release: release(false, []) }));
      });
    });

    // An earlier attempt, or a person, left a release whose notes are not release-notes.md. The script reads the
    // release body and sets the notes from the file when they differ in more than a trailing newline.
    describe('HK-16: a re-run finds the wrong release notes', () => {
      const OLD_NOTES = '- Notes from an earlier attempt.\n';

      it('HK-16: github-release on a draft with wrong notes ends published with the notes from release-notes.md', () => {
        const run = runGithubRelease({ release: releaseWithNotes(true, [fakeAsset(VSIX, VSIX_BYTES)], OLD_NOTES) });
        assertPublishedWithVsix(run);
        assert.equal(run.state.release?.notes, NOTES, `gh calls: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release edits the notes of a draft with --notes-file release-notes.md before it publishes the draft', () => {
        const run = runGithubRelease({ release: releaseWithNotes(true, [fakeAsset(VSIX, VSIX_BYTES)], OLD_NOTES) });
        assertPassed(run);
        const fromFile = notesEdits(run).filter((at) => path.basename(flagValue(run.calls[at] ?? [], '--notes-file', '-F') ?? '') === 'release-notes.md');
        assert.ok(fromFile.length >= 1, `no gh release edit --notes-file release-notes.md: ${JSON.stringify(run.calls)}`);
        const publish = publishes(run)[0];
        assert.ok(publish !== undefined, `the draft was not published: ${JSON.stringify(run.calls)}`);
        assert.ok(Math.min(...fromFile) < publish, `the notes were edited after the draft was published: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a draft with empty notes ends published with the notes from release-notes.md', () => {
        const run = runGithubRelease({ release: releaseWithNotes(true, [], '') });
        assertPublishedWithVsix(run);
        assert.equal(run.state.release?.notes, NOTES, `gh calls: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a draft with wrong notes and a truncated .vsix fixes both and publishes it', () => {
        const run = runGithubRelease({ release: releaseWithNotes(true, [fakeAsset(VSIX, TRUNCATED)], OLD_NOTES) });
        assertPublishedWithVsix(run);
        assert.equal(run.state.release?.notes, NOTES, `gh calls: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a published release with wrong notes and the right .vsix fixes the notes without creating or uploading', () => {
        const run = runGithubRelease({ release: releaseWithNotes(false, [fakeAsset(VSIX, VSIX_BYTES)], OLD_NOTES) });
        assertPublishedWithVsix(run);
        assert.equal(run.state.release?.notes, NOTES, `gh calls: ${JSON.stringify(run.calls)}`);
        for (const command of ['create', 'upload']) {
          assert.deepEqual(indexesOf(run, command), [], `gh release ${command} was called: ${JSON.stringify(run.calls)}`);
        }
      });

      it('HK-16: github-release fixes notes that differ from release-notes.md in one unicode character', () => {
        const run = runGithubRelease({ release: releaseWithNotes(false, [fakeAsset(VSIX, VSIX_BYTES)], NOTES.replace('✓', '✗')) });
        assertPassed(run);
        assert.equal(run.state.release?.notes, NOTES, `gh calls: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a draft with the right notes publishes it without editing the notes', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, VSIX_BYTES)]) });
        assertPublishedWithVsix(run);
        assert.deepEqual(notesEdits(run), [], `the notes were edited: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release on a published release with the right notes does not edit the notes', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, VSIX_BYTES)]) });
        assertPublishedWithVsix(run);
        assert.deepEqual(notesEdits(run), [], `the notes were edited: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release takes notes that lack the trailing newline of release-notes.md as right', () => {
        const run = runGithubRelease({ release: releaseWithNotes(true, [fakeAsset(VSIX, VSIX_BYTES)], NOTES.replace(/\n$/, '')) });
        assertPublishedWithVsix(run);
        assert.deepEqual(notesEdits(run), [], `the notes were edited: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release takes notes with a trailing newline that release-notes.md lacks as right', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, VSIX_BYTES)]), notesFile: NOTES.replace(/\n$/, '') });
        assertPublishedWithVsix(run);
        assert.deepEqual(notesEdits(run), [], `the notes were edited: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release does not edit the notes of a release it has just created', () => {
        const run = runGithubRelease();
        assertPublishedWithVsix(run);
        assert.deepEqual(notesEdits(run), [], `the notes were edited: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release fails and leaves a draft unpublished when the notes edit fails', () => {
        const run = runGithubRelease({ release: releaseWithNotes(true, [fakeAsset(VSIX, VSIX_BYTES)], OLD_NOTES), notesEditMode: 'fail' });
        assertFailed(run);
        assert.deepEqual(publishes(run), [], `the draft was published: ${JSON.stringify(run.calls)}`);
        assert.equal(run.state.release?.isDraft, true, 'the release is no longer a draft');
      });

      it('HK-16: github-release fails when the notes edit of a published release fails', () => {
        const run = runGithubRelease({ release: releaseWithNotes(false, [fakeAsset(VSIX, VSIX_BYTES)], OLD_NOTES), notesEditMode: 'fail' });
        assertFailed(run);
        assert.equal(run.state.release?.notes, OLD_NOTES, 'the notes changed although the edit failed');
      });

      it('HK-16: github-release leaves wrong notes alone when the local .vsix differs from the record', () => {
        const before = releaseWithNotes(true, [], OLD_NOTES);
        const run = runGithubRelease({ release: before, localVsix: OTHER_BYTES });
        assertFailed(run, VSIX);
        assert.deepEqual(notesEdits(run), [], `the notes were edited: ${JSON.stringify(run.calls)}`);
        assert.deepEqual(run.state.release, before, 'the release changed');
      });
    });

    describe('HK-16: the asset stays wrong', () => {
      it('HK-16: github-release fails when every upload stores a truncated .vsix', () => {
        assertFailed(runGithubRelease({ release: release(true, []), uploadMode: 'truncate' }));
      });

      it('HK-16: github-release never publishes a draft whose upload stays truncated', () => {
        const run = runGithubRelease({ release: release(true, []), uploadMode: 'truncate' });
        assert.deepEqual(publishes(run), [], `the draft was published: ${JSON.stringify(run.calls)}`);
        assert.equal(run.state.release?.isDraft, true, 'the release is no longer a draft');
      });

      it('HK-16: github-release on a fresh tag never publishes the release when the upload stays truncated', () => {
        const run = runGithubRelease({ uploadMode: 'truncate' });
        assertFailed(run);
        assert.equal(run.state.release?.isDraft, true, 'the new release is not a draft');
      });

      it('HK-16: github-release fails without publishing when gh release upload itself fails', () => {
        const run = runGithubRelease({ release: release(true, []), uploadMode: 'interrupt' });
        assertFailed(run);
        assert.equal(run.state.release?.isDraft, true, 'the release is no longer a draft');
      });

      it('HK-16: github-release fails on a published release whose new upload stays truncated', () => {
        assertFailed(runGithubRelease({ release: release(false, [fakeAsset(VSIX, OTHER_BYTES)]), uploadMode: 'truncate' }));
      });

      it('HK-16: github-release fails naming the .vsix and uploads nothing when the local .vsix differs from the record', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, OTHER_BYTES)]), localVsix: TRUNCATED });
        assertFailed(run, VSIX);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release leaves a published release with a wrong asset unchanged when the local .vsix differs from the record', () => {
        const before = release(false, [fakeAsset(VSIX, OTHER_BYTES)]);
        const run = runGithubRelease({ release: before, localVsix: TRUNCATED });
        assertFailed(run);
        for (const command of ['create', 'upload', 'edit']) {
          assert.deepEqual(indexesOf(run, command), [], `gh release ${command} was called: ${JSON.stringify(run.calls)}`);
        }
        assert.deepEqual(run.state.release, before, 'the release changed');
      });

      it('HK-16: github-release uploads nothing to a draft when the local .vsix differs from the record', () => {
        const run = runGithubRelease({ release: release(true, []), localVsix: OTHER_BYTES });
        assertFailed(run, VSIX);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
        assert.equal(run.state.release?.isDraft, true, 'the release is no longer a draft');
      });

      it('HK-16: github-release uploads nothing on a fresh tag when the local .vsix differs from the record', () => {
        const run = runGithubRelease({ localVsix: OTHER_BYTES });
        assertFailed(run, VSIX);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-16: github-release checks the asset against the recorded digest, not the local file', () => {
        const run = runGithubRelease({ localVsix: OTHER_BYTES });
        assertFailed(run);
        assert.notEqual(run.state.release?.isDraft, false, 'a release with a .vsix other than the recorded one was published');
      });
    });

    describe('HK-16: missing inputs', () => {
      it('HK-16: github-release fails without touching the release when release-asset.json is missing', () => {
        const run = runGithubRelease({ release: release(true, []), record: null });
        assertFailed(run, 'release-asset.json');
        for (const command of ['create', 'upload', 'edit']) {
          assert.deepEqual(indexesOf(run, command), [], `gh release ${command} was called: ${JSON.stringify(run.calls)}`);
        }
      });

      for (const [name, what] of BAD_RECORD_NAMES) {
        it(`HK-16: github-release fails naming release-asset.json without touching the release when the recorded name ${what}`, () => {
          const before = release(true, []);
          const run = runGithubRelease({ release: before, vsixName: name });
          assertFailed(run, 'release-asset.json');
          for (const command of ['create', 'upload', 'edit']) {
            assert.deepEqual(indexesOf(run, command), [], `gh release ${command} was called: ${JSON.stringify(run.calls)}`);
          }
          assert.deepEqual(run.state.release, before, 'the release changed');
        });
      }

      // HK-30 (63a7ee6): a recorded name other than <name>-<version>.vsix now fails on the name, so the .vsix is left
      // out instead, to keep this test about a missing file.
      it('HK-16: github-release fails without touching the release when the recorded .vsix is not in the working directory', () => {
        const run = runGithubRelease({ release: release(true, []), localVsix: null });
        assertFailed(run, VSIX);
        assert.deepEqual(publishes(run), [], `the draft was published: ${JSON.stringify(run.calls)}`);
      });
    });

    // github-release runs the same check as `verify` before any gh call: one .vsix, named <name>-<version>.vsix after
    // package.json and the version, with the recorded SHA-256.
    describe('HK-30 (63a7ee6): github-release checks the one recorded .vsix first', () => {
      it('HK-30 (63a7ee6): github-release fails before any gh call when a second .vsix sits next to the recorded one', () => {
        const run = runGithubRelease({ release: release(true, []), extraVsix: EXTRA });
        assertFailed(run);
        assert.deepEqual(run.calls, [], `gh was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-30 (63a7ee6): github-release fails before any gh call when a second .vsix holds the same bytes under another name', () => {
        const run = runGithubRelease({ release: release(false, [fakeAsset(VSIX, OTHER_BYTES)]), extraVsix: `${VSIX}.copy.vsix` });
        assertFailed(run);
        assert.deepEqual(run.calls, [], `gh was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-30 (63a7ee6): github-release fails naming release-asset.json before any gh call when the recorded name has another version than <version>', () => {
        const run = runGithubRelease({ release: release(true, []), vsixName: EXTRA });
        assertFailed(run, 'release-asset.json');
        assert.deepEqual(run.calls, [], `gh was called: ${JSON.stringify(run.calls)}`);
      });
    });

    // A download can fail for reasons that say nothing about the asset. Only a missing asset, an unfinished upload
    // (`starter` or `open`) or bytes downloaded and found wrong are a mismatch that an upload with --clobber repairs.
    // A listed, uploaded asset whose download fails is retried (3 attempts, pauses of 1 s and 2 s), then the run stops
    // without replacing the asset or publishing.
    describe('HK-26 (63a7ee6): a failed download is not a mismatch', function () {
      // A run whose downloads keep failing waits about 3 s between its attempts.
      this.timeout(30_000);

      /** A published release holding the recorded .vsix, as a finished earlier attempt left it. */
      const healthyPublished = (): FakeRelease => release(false, [fakeAsset(VSIX, VSIX_BYTES)]);

      it('HK-26 (63a7ee6): github-release on a published release with the right .vsix fails, saying the download failed, when every download fails', () => {
        const run = runGithubRelease({ release: healthyPublished(), downloadFailures: -1 });
        assertFailed(run);
        assert.match(run.stderr, /download/i, `the message does not say the download failed:\n${run.stderr}`);
      });

      it('HK-26 (63a7ee6): github-release tells the user to re-run when every download fails', () => {
        const run = runGithubRelease({ release: healthyPublished(), downloadFailures: -1 });
        assertFailed(run);
        assert.match(run.stderr, /\bre-?run/i, `the message does not say to re-run:\n${run.stderr}`);
      });

      it('HK-26 (63a7ee6): github-release tells the user to delete the asset on the release page when every download of a listed asset fails', () => {
        const run = runGithubRelease({ release: healthyPublished(), downloadFailures: -1 });
        assertFailed(run);
        assert.match(run.stderr, /delete the asset/i, `the message does not say to delete the asset:\n${run.stderr}`);
        assert.match(run.stderr, /was not replaced/i, `the message does not say the asset was not replaced:\n${run.stderr}`);
      });

      it('HK-26 (63a7ee6): github-release leaves a published release with the right .vsix untouched when every download fails: no upload, no edit, same bytes', () => {
        const before = healthyPublished();
        const run = runGithubRelease({ release: before, downloadFailures: -1 });
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
        assert.deepEqual(indexesOf(run, 'edit'), [], `gh release edit was called: ${JSON.stringify(run.calls)}`);
        assert.deepEqual(run.state.release, before, 'the release changed');
      });

      it('HK-26 (63a7ee6): github-release tries the download 3 times before it gives up', () => {
        const run = runGithubRelease({ release: healthyPublished(), downloadFailures: -1 });
        assertFailed(run);
        assert.equal(indexesOf(run, 'download').length, 3, `gh calls: ${JSON.stringify(run.calls)}`);
      });

      it('HK-26 (63a7ee6): github-release leaves a draft with the right uploaded .vsix an untouched draft when every download fails', () => {
        const before = release(true, [fakeAsset(VSIX, VSIX_BYTES)]);
        const run = runGithubRelease({ release: before, downloadFailures: -1 });
        assertFailed(run);
        assert.match(run.stderr, /download/i, `the message does not say the download failed:\n${run.stderr}`);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
        assert.deepEqual(publishes(run), [], `the draft was published: ${JSON.stringify(run.calls)}`);
        assert.deepEqual(run.state.release, before, 'the release changed');
      });

      it('HK-26 (63a7ee6): github-release passes without uploading when the first download fails and the second works', () => {
        const run = runGithubRelease({ release: healthyPublished(), downloadFailures: 1 });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
        assert.ok(indexesOf(run, 'download').length <= 2, `more downloads than needed: ${JSON.stringify(run.calls)}`);
      });

      it('HK-26 (63a7ee6): github-release passes without uploading when the first two downloads fail and the third works', () => {
        const run = runGithubRelease({ release: healthyPublished(), downloadFailures: 2 });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-26 (63a7ee6): github-release publishes a draft with the right .vsix without uploading when the first download fails', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, VSIX_BYTES)]), downloadFailures: 1 });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
      });

      it('HK-26 (63a7ee6): github-release uploads over a starter asset on a draft without trying to download it first', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED, 'starter')]) });
        assertPublishedWithVsix(run);
        const upload = clobberUploads(run)[0];
        assert.ok(upload !== undefined, `no upload with --clobber: ${JSON.stringify(run.calls)}`);
        assert.ok(indexesOf(run, 'download').every((at) => at > upload), `the starter asset was downloaded before the upload: ${JSON.stringify(run.calls)}`);
      });

      it('HK-26 (63a7ee6): github-release uploads over an open (unfinished) asset on a draft without trying to download it first', () => {
        const run = runGithubRelease({ release: release(true, [fakeAsset(VSIX, TRUNCATED, 'open')]) });
        assertPublishedWithVsix(run);
        const upload = clobberUploads(run)[0];
        assert.ok(upload !== undefined, `no upload with --clobber: ${JSON.stringify(run.calls)}`);
        assert.ok(indexesOf(run, 'download').every((at) => at > upload), `the open asset was downloaded before the upload: ${JSON.stringify(run.calls)}`);
      });

      it('HK-26 (63a7ee6): github-release passes without uploading when the first download breaks off and leaves a partial file', () => {
        const run = runGithubRelease({ release: healthyPublished(), partialDownloadFailures: 1 });
        assertPublishedWithVsix(run);
        assert.deepEqual(indexesOf(run, 'upload'), [], `gh release upload was called: ${JSON.stringify(run.calls)}`);
        assert.ok(indexesOf(run, 'download').length <= 2, `more downloads than needed: ${JSON.stringify(run.calls)}`);
      });

      // A draft without the asset is not downloaded before the upload, so the failing downloads are all after it.
      it('HK-26 (63a7ee6): github-release stops without publishing when the check download after its upload keeps failing', () => {
        const run = runGithubRelease({ release: release(true, []), downloadFailures: -1 });
        assertFailed(run);
        assert.equal(clobberUploads(run).length, 1, `expected one upload with --clobber: ${JSON.stringify(run.calls)}`);
        assert.equal(indexesOf(run, 'upload').length, 1, `more than one upload: ${JSON.stringify(run.calls)}`);
        assert.deepEqual(publishes(run), [], `the draft was published: ${JSON.stringify(run.calls)}`);
        assert.equal(run.state.release?.isDraft, true, 'the release is no longer a draft');
        assert.match(run.stderr, /uploaded/i, `the message does not say the asset was uploaded:\n${run.stderr}`);
        assert.match(run.stderr, /couldn't be checked/i, `the message does not say the asset couldn't be checked:\n${run.stderr}`);
        assert.match(run.stderr, /\bre-?run/i, `the message does not say to re-run:\n${run.stderr}`);
      });
    });
  });

  // ---------------------------------------------------------------------------------------------

  /** Where and how `verify` runs, and what its working directory holds. */
  interface VerifyScenario {
    /** The .vsix files in the working directory, by name. Defaults to VSIX holding VSIX_BYTES. */
    vsixFiles?: Record<string, Buffer>;
    /** The record, or null for none. Defaults to RECORD. */
    record?: unknown;
    /** Where the record is and the path verify gets for it. Defaults to release-asset.json, not passed. */
    recordPath?: string;
    /** The name in ./package.json, or null for no package.json. Defaults to vscode-history-keeper. Ignored with `packageJson`. */
    packageName?: string | null;
    /** The whole ./package.json, when a test needs more than its name. */
    packageJson?: Record<string, unknown>;
    /** The arguments after `verify`. Defaults to the version, then recordPath when that is set. */
    args?: string[];
  }

  interface VerifyRun extends ScriptResult {
    /** Every git or gh call the script made, as `<program> <args>`. */
    toolCalls: string[];
  }

  function runVerify(scenario: VerifyScenario = {}): VerifyRun {
    return withTempDir('history-keeper-verify-', (root) => {
      const cwd = path.join(root, 'work');
      mkdirSync(cwd);
      for (const [name, bytes] of Object.entries(scenario.vsixFiles ?? { [VSIX]: VSIX_BYTES })) {
        writeFileSync(path.join(cwd, name), bytes);
      }
      const recordPath = scenario.recordPath ?? 'release-asset.json';
      const record = scenario.record === undefined ? RECORD : scenario.record;
      if (record !== null) {
        mkdirSync(path.dirname(path.join(cwd, recordPath)), { recursive: true });
        writeJson(path.join(cwd, recordPath), record);
      }
      if (scenario.packageJson !== undefined) {
        writeJson(path.join(cwd, 'package.json'), scenario.packageJson);
      } else {
        const packageName = scenario.packageName === undefined ? BUILT_PACKAGE.name : scenario.packageName;
        if (packageName !== null) {
          writeJson(path.join(cwd, 'package.json'), { ...BUILT_PACKAGE, name: packageName });
        }
      }
      // git and gh first on PATH that only log and fail, so any call shows up and reaches nothing real.
      const log = path.join(root, 'tool-calls.log');
      writeFileSync(log, '');
      const bin = path.join(root, 'bin');
      mkdirSync(bin);
      for (const tool of ['git', 'gh']) {
        writeFileSync(path.join(bin, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> ${shQuote(log)}\nexit 1\n`, { mode: 0o755 });
      }
      const env = { ...cleanEnvironment(), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
      const args = scenario.args ?? (scenario.recordPath === undefined ? [VERSION] : [VERSION, scenario.recordPath]);
      const result = runScript(cwd, ['verify', ...args], env);
      return { ...result, toolCalls: logLines(log) };
    });
  }

  // `verify <version> [<record>]` is the check both the release job and the publish job run on the .vsix they got:
  // the record names <package.json name>-<version>.vsix, that is the only .vsix in the working directory, and its
  // SHA-256 is the recorded one. It runs no git and no gh.
  describe('HK-30 (63a7ee6): verify', () => {
    it('HK-30 (63a7ee6): verify passes when the one .vsix here is <name>-<version>.vsix with the recorded SHA-256', () => {
      assertPassed(runVerify());
    });

    it('HK-30 (63a7ee6): verify prints one short line when it passes', () => {
      const run = runVerify();
      assertPassed(run);
      const lines = run.stdout.split('\n').filter((line) => line.trim() !== '');
      assert.equal(lines.length, 1, `stdout:\n${run.stdout}`);
    });

    it('HK-30 (63a7ee6): verify runs neither git nor gh', () => {
      const run = runVerify();
      assertPassed(run);
      assert.deepEqual(run.toolCalls, []);
    });

    it('HK-30 (63a7ee6): verify reads the record from the path given as its second argument', () => {
      assertPassed(runVerify({ recordPath: path.join('release-files', 'release-asset.json') }));
    });

    it('HK-30 (63a7ee6): verify fails naming the record file when the record at the given path is missing', () => {
      const recordPath = path.join('release-files', 'release-asset.json');
      assertFailed(runVerify({ recordPath, record: null }), recordPath);
    });

    it('HK-30 (63a7ee6): verify fails naming release-asset.json when the default record is missing', () => {
      assertFailed(runVerify({ record: null }), 'release-asset.json');
    });

    it('HK-30 (63a7ee6): verify without a version fails with a usage message', () => {
      const run = runVerify({ args: [] });
      assertFailed(run);
      assert.match(run.stderr, /usage: verify\b/i);
    });

    it('HK-30 (63a7ee6): verify fails naming the second .vsix, or saying how many there are, when the folder holds two', () => {
      const run = runVerify({ vsixFiles: { [VSIX]: VSIX_BYTES, [EXTRA]: OTHER_BYTES } });
      assertFailed(run);
      assert.ok(run.stderr.includes(EXTRA) || /\b(2|two)\b/i.test(run.stderr), `the message names neither ${EXTRA} nor the count:\n${run.stderr}`);
    });

    it('HK-30 (63a7ee6): verify fails when a second .vsix holds the same bytes under another name', () => {
      const copy = 'history keeper copy ✓.vsix';
      const run = runVerify({ vsixFiles: { [VSIX]: VSIX_BYTES, [copy]: VSIX_BYTES } });
      assertFailed(run);
      assert.ok(run.stderr.includes(copy) || /\b(2|two)\b/i.test(run.stderr), `the message names neither ${copy} nor the count:\n${run.stderr}`);
    });

    it('HK-30 (63a7ee6): verify fails naming release-asset.json when the recorded name has another version than <version>', () => {
      const run = runVerify({ vsixFiles: { [EXTRA]: VSIX_BYTES }, record: { name: EXTRA, sha256: RECORD.sha256 } });
      assertFailed(run, 'release-asset.json');
    });

    it('HK-30 (63a7ee6): verify fails naming release-asset.json when the recorded name has another package name than package.json', () => {
      assertFailed(runVerify({ packageName: 'another-extension' }), 'release-asset.json');
    });

    it('HK-30 (63a7ee6): verify fails naming the version it was given when the record is for another version', () => {
      const run = runVerify({ args: ['0.4.1'] });
      assertFailed(run, 'release-asset.json');
      assert.ok(run.stderr.includes('0.4.1'), `the message does not name version 0.4.1:\n${run.stderr}`);
    });

    it('HK-30 (63a7ee6): verify fails naming package.json when there is none', () => {
      assertFailed(runVerify({ packageName: null }), 'package.json');
    });

    it('HK-30 (63a7ee6): verify fails naming the .vsix when its SHA-256 is not the recorded one', () => {
      assertFailed(runVerify({ vsixFiles: { [VSIX]: TRUNCATED } }), VSIX);
    });

    it('HK-30 (63a7ee6): verify fails naming the recorded .vsix when the one .vsix here has another name', () => {
      assertFailed(runVerify({ vsixFiles: { 'other.vsix': VSIX_BYTES } }), VSIX);
    });

    it('HK-30 (63a7ee6): verify fails naming the recorded .vsix when there is no .vsix', () => {
      assertFailed(runVerify({ vsixFiles: {} }), VSIX);
    });

    it('HK-30 (63a7ee6): verify fails naming release-asset.json when the record has no sha256', () => {
      assertFailed(runVerify({ record: { name: VSIX } }), 'release-asset.json');
    });

    for (const [name, what] of BAD_RECORD_NAMES) {
      it(`HK-30 (63a7ee6): verify fails naming release-asset.json when the recorded name ${what}`, () => {
        assertFailed(runVerify({ vsixFiles: { [name]: VSIX_BYTES }, record: { name, sha256: RECORD.sha256 } }), 'release-asset.json');
      });
    }
  });

  // ---------------------------------------------------------------------------------------------

  // Release qualification: besides the bytes, `verify` reads extension/package.json inside the .vsix and compares the
  // fields a release depends on with the approved ./package.json: the identity (name, publisher), the entry point
  // (main), engines and contributes, compared as JSON values, so key order and formatting are free. The version in the
  // .vsix must be the <version> verify gets: in the publish job ./package.json is the tested commit's, one version
  // behind. Fields the packager may add, which package.json lacks, are not compared. The script is the same file in
  // every plugin repo, so nothing in it may name one.
  describe('HK-57: verify compares the manifest in the .vsix with package.json', () => {
    /** An approved package.json with every compared field, unicode in the contributions included. */
    const APPROVED: Record<string, unknown> = {
      name: 'vscode-history-keeper',
      displayName: 'History Keeper',
      description: 'Keep a local history of your files.',
      version: VERSION,
      publisher: 'virtualvfix',
      license: 'MIT',
      engines: { vscode: '^1.81.0' },
      activationEvents: ['onStartupFinished'],
      capabilities: { untrustedWorkspaces: { supported: true } },
      main: './dist/extension.js',
      contributes: {
        commands: [
          { command: 'historyKeeper.toggle', title: 'Toggle ✓', category: 'History' },
          { command: 'historyKeeper.list', title: 'List', category: 'History' },
        ],
        configuration: {
          title: 'History Keeper',
          properties: { 'historyKeeper.storage.mode': { type: 'string', enum: ['project', 'folder'], default: 'project' } },
        },
      },
      scripts: { package: 'vsce package' },
      devDependencies: { '@vscode/vsce': '^4.1.1' },
    };

    /** APPROVED with `patch` applied; a key whose value is undefined is left out. */
    function approvedWith(patch: Record<string, unknown>): Record<string, unknown> {
      const merged: Record<string, unknown> = { ...APPROVED, ...patch };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete merged[key];
        }
      }
      return merged;
    }

    /** Runs verify on `vsix` as the one .vsix here, recorded with its own digest, next to `packageJson` (APPROVED by default). */
    function verifyVsix(vsix: Buffer, packageJson: Record<string, unknown> = APPROVED): VerifyRun {
      return runVerify({ vsixFiles: { [VSIX]: vsix }, record: { name: VSIX, sha256: sha256(vsix) }, packageJson });
    }

    /** Runs verify on a .vsix whose extension/package.json is `manifest`. */
    function verifyManifest(manifest: unknown, packageJson: Record<string, unknown> = APPROVED): VerifyRun {
      return verifyVsix(vsixOf(manifest), packageJson);
    }

    it('HK-57: verify passes when the manifest in the .vsix holds the same fields as package.json', () => {
      assertPassed(verifyManifest(APPROVED));
    });

    it("HK-57: verify passes on a .vsix whose manifest is this repo's own package.json at <version>", () => {
      const own = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
      const atVersion = { ...own, version: VERSION };
      assertPassed(verifyManifest(atVersion, atVersion));
    });

    it('HK-57: verify passes when the manifest has another key order and formatting than package.json', () => {
      const reordered = Object.fromEntries(Object.entries(APPROVED).reverse());
      const contributes = APPROVED.contributes as Record<string, unknown>;
      reordered.contributes = Object.fromEntries(Object.entries(contributes).reverse());
      assertPassed(verifyManifest(JSON.stringify(reordered)));
    });

    it('HK-57: verify passes when the packager added fields to the manifest that package.json lacks', () => {
      assertPassed(verifyManifest({ ...APPROVED, __metadata: { size: 12345, installedTimestamp: 1765195200000 } }));
    });

    it('HK-57: verify passes when extension/package.json is stored without compression', () => {
      assertPassed(verifyVsix(vsixOf(APPROVED, { manifestMethod: 'store' })));
    });

    it('HK-57: verify passes when extension/package.json has its sizes in the local header instead of a data descriptor', () => {
      const vsix = zipOf([
        { name: 'extension.vsixmanifest', data: '<PackageManifest/>\n', descriptor: false },
        { name: 'extension/package.json', data: `${JSON.stringify(APPROVED, null, 2)}\n`, descriptor: false },
      ]);
      assertPassed(verifyVsix(vsix));
    });

    // In the publish job ./package.json is the tested commit's, before the bump: only <version> names the release.
    it('HK-57: verify compares the version in the manifest with <version>, so a package.json one version behind passes', () => {
      assertPassed(verifyManifest(APPROVED, { ...APPROVED, version: '0.3.1' }));
    });

    it('HK-57: verify fails naming version when the manifest holds another version than <version>', () => {
      assertFailed(verifyManifest({ ...APPROVED, version: '0.4.1' }), 'version');
    });

    it('HK-57: verify fails naming contributes when a contributed command title differs in one unicode character', () => {
      const contributes = APPROVED.contributes as { commands: unknown[]; configuration: unknown };
      const changed = { ...contributes, commands: [{ command: 'historyKeeper.toggle', title: 'Toggle ✗', category: 'History' }, contributes.commands[1]] };
      assertFailed(verifyManifest({ ...APPROVED, contributes: changed }), 'contributes');
    });

    it('HK-57: verify fails naming contributes when the manifest contributes a command package.json lacks', () => {
      const contributes = APPROVED.contributes as { commands: unknown[]; configuration: unknown };
      const changed = { ...contributes, commands: [...contributes.commands, { command: 'historyKeeper.extra', title: 'Extra', category: 'History' }] };
      assertFailed(verifyManifest({ ...APPROVED, contributes: changed }), 'contributes');
    });

    it('HK-57: verify fails naming contributes when the manifest has no contributes', () => {
      assertFailed(verifyManifest(approvedWith({ contributes: undefined })), 'contributes');
    });

    it('HK-57: verify fails naming engines when the manifest asks for another VS Code version', () => {
      assertFailed(verifyManifest({ ...APPROVED, engines: { vscode: '^1.90.0' } }), 'engines');
    });

    it('HK-57: verify fails naming main when the manifest has another entry point', () => {
      assertFailed(verifyManifest({ ...APPROVED, main: './dist/other.js' }), 'main');
    });

    it('HK-57: verify fails naming main when the manifest has no entry point', () => {
      assertFailed(verifyManifest(approvedWith({ main: undefined })), 'main');
    });

    it('HK-57: verify fails naming publisher when the manifest has another publisher', () => {
      assertFailed(verifyManifest({ ...APPROVED, publisher: 'someone-else' }), 'publisher');
    });

    it('HK-57: verify fails naming publisher when the manifest has no publisher', () => {
      assertFailed(verifyManifest(approvedWith({ publisher: undefined })), 'publisher');
    });

    it('HK-57: verify fails naming name when the manifest has another extension name', () => {
      assertFailed(verifyManifest({ ...APPROVED, name: 'vscode-history-keeper-fork' }), 'name');
    });

    it('HK-57: verify fails naming extension/package.json when the .vsix has none', () => {
      assertFailed(verifyManifest(null), 'extension/package.json');
    });

    it('HK-57: verify fails naming extension/package.json when it is not valid JSON', () => {
      assertFailed(verifyManifest('{ "name": '), 'extension/package.json');
    });

    it('HK-57: verify fails naming extension/package.json when it holds JSON that is not an object', () => {
      assertFailed(verifyManifest('[]\n'), 'extension/package.json');
    });

    it('HK-57: verify fails when the .vsix holds extension/package.json twice, even when the first one matches', () => {
      const vsix = vsixOf(APPROVED, { extra: [{ name: 'extension/package.json', data: JSON.stringify({ ...APPROVED, main: './dist/other.js' }) }] });
      assertFailed(verifyVsix(vsix), 'extension/package.json');
    });

    it('HK-57: verify fails, naming the .vsix, when the recorded file is not a zip archive', () => {
      const notZip = Buffer.from('PK\x03\x04 but not an archive ✓\n', 'utf8');
      assertFailed(verifyVsix(notZip), VSIX);
    });

    // The central directory can be fine while the entry it points at is broken. That is a broken archive, not a manifest
    // with bad JSON, and the message must say so.
    describe('HK-57: an archive whose extension/package.json entry data is broken', () => {
      /** The offset of the central directory entry of extension/package.json in `archive`. */
      function manifestDirectoryEntry(archive: Buffer): number {
        const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        assert.ok(end >= 0, 'setup: no end record');
        let at = archive.readUInt32LE(end + 16);
        for (let i = 0; i < archive.readUInt16LE(end + 10); i++) {
          const nameLength = archive.readUInt16LE(at + 28);
          if (archive.toString('utf8', at + 46, at + 46 + nameLength) === 'extension/package.json') {
            return at;
          }
          at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
        }
        assert.fail('setup: no extension/package.json in the central directory');
      }

      /** A copy of a .vsix holding APPROVED, with the manifest's central directory entry changed by `patch`. */
      function patchedVsix(patch: (archive: Buffer, entry: number) => void, manifestMethod: 'deflate' | 'store' = 'deflate'): Buffer {
        const archive = Buffer.from(vsixOf(APPROVED, { manifestMethod }));
        patch(archive, manifestDirectoryEntry(archive));
        return archive;
      }

      /**
       * A .vsix whose extension/package.json is marked deflated (method 8) in both headers but holds `data` as it is, so
       * the bytes that get inflated are exactly `data`.
       */
      function deflatedEntryHolding(data: Buffer): Buffer {
        const archive = Buffer.from(
          zipOf([
            { name: 'extension.vsixmanifest', data: '<PackageManifest/>\n' },
            { name: 'extension/package.json', data, method: 'store' },
            { name: 'extension/dist/extension.js', data: BUNDLE_BYTES, method: 'store' },
          ]),
        );
        const entry = manifestDirectoryEntry(archive);
        archive.writeUInt16LE(8, entry + 10);
        archive.writeUInt16LE(8, archive.readUInt32LE(entry + 42) + 8);
        return archive;
      }

      function assertUnreadableArchive(run: VerifyRun): void {
        assertFailed(run, VSIX);
        assert.match(run.stderr, /not a readable zip archive/, `the message does not call ${VSIX} an unreadable zip archive:\n${run.stderr}`);
        assert.doesNotMatch(run.stderr, /JSON/, `the message reports a broken archive as a JSON error:\n${run.stderr}`);
      }

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the manifest entry points past the end of the file', () => {
        assertUnreadableArchive(verifyVsix(patchedVsix((archive, entry) => archive.writeUInt32LE(archive.length + 4096, entry + 42))));
      });

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the manifest entry points 2 bytes before the end of the file', () => {
        assertUnreadableArchive(verifyVsix(patchedVsix((archive, entry) => archive.writeUInt32LE(archive.length - 2, entry + 42))));
      });

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the manifest entry points at bytes with no local header', () => {
        assertUnreadableArchive(verifyVsix(patchedVsix((archive, entry) => archive.writeUInt32LE(archive.readUInt32LE(entry + 42) + 1, entry + 42))));
      });

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the manifest entry is bigger than the bytes left in the file', () => {
        assertUnreadableArchive(verifyVsix(patchedVsix((archive, entry) => archive.writeUInt32LE(archive.length * 2, entry + 20))));
      });

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the deflate stream of the manifest is cut off', () => {
        const stream = deflateRawSync(Buffer.from(`${JSON.stringify(APPROVED, null, 2)}\n`, 'utf8'));
        assertUnreadableArchive(verifyVsix(deflatedEntryHolding(stream.subarray(0, Math.floor(stream.length / 2)))));
      });

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the manifest holds bytes that are not a deflate stream', () => {
        assertUnreadableArchive(verifyVsix(deflatedEntryHolding(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))));
      });

      it('HK-57: verify fails calling the .vsix not a readable zip archive when the manifest uses a compression method it cannot read', () => {
        assertUnreadableArchive(
          verifyVsix(
            patchedVsix((archive, entry) => {
              archive.writeUInt16LE(12, entry + 10);
              archive.writeUInt16LE(12, archive.readUInt32LE(entry + 42) + 8);
            }, 'store'),
          ),
        );
      });

      // The control: a manifest that unpacks fine but is not JSON is still reported as JSON.
      it('HK-57: verify still reports a manifest that unpacks but is not JSON as a JSON error, not as a broken archive', () => {
        const run = verifyManifest('{ "name": ');
        assertFailed(run, 'extension/package.json');
        assert.doesNotMatch(run.stderr, /not a readable zip archive/, `a JSON error is reported as a broken archive:\n${run.stderr}`);
      });
    });

    it('HK-57: verify still runs neither git nor gh when it reads the manifest', () => {
      const run = verifyManifest(APPROVED);
      assertPassed(run);
      assert.deepEqual(run.toolCalls, []);
    });

    it('HK-57: release-github.mjs names none of our plugins, so the same file serves every repo', () => {
      const text = readFileSync(RELEASE_SCRIPT, 'utf8');
      for (const name of ['vscode-bookmark-hub', 'vscode-history-keeper', 'vscode-task-bar', 'Bookmark Hub', 'History Keeper', 'Task Bar', 'bookmarkHub', 'historyKeeper', 'taskBar']) {
        assert.ok(!text.includes(name), `release-github.mjs names ${name}`);
      }
    });

    // The packager in the lockfile makes a real .vsix of a small extension; verify must accept what it writes.
    it('HK-57: verify passes on a .vsix the locked packager made from package.json', function () {
      this.timeout(120_000);
      withTempDir('history-keeper-real-vsix-', (dir) => {
        const pkg: Record<string, unknown> = {
          name: 'vscode-history-keeper',
          displayName: 'History Keeper',
          description: 'A sample with unicode ✓.',
          version: VERSION,
          publisher: 'virtualvfix',
          license: 'MIT',
          repository: { type: 'git', url: 'https://github.com/VirtualVFix/vscode-history-keeper' },
          engines: { vscode: '^1.81.0' },
          activationEvents: ['onStartupFinished'],
          main: './dist/extension.js',
          contributes: APPROVED.contributes,
        };
        writeJson(path.join(dir, 'package.json'), pkg);
        writeFileSync(path.join(dir, 'README.md'), '# History Keeper\n\nA sample for the release tests.\n');
        writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n');
        writeFileSync(path.join(dir, 'LICENSE'), 'MIT\n');
        writeFileSync(path.join(dir, '.vscodeignore'), '**\n!dist/extension.js\n!README.md\n!CHANGELOG.md\n!LICENSE\n');
        mkdirSync(path.join(dir, 'dist'));
        writeFileSync(path.join(dir, 'dist', 'extension.js'), "'use strict';\nexports.activate = () => undefined;\n");
        const vsce = path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
        const packed = spawnSync(process.execPath, [vsce, 'package', '--no-dependencies', '--out', VSIX], {
          cwd: dir,
          encoding: 'utf8',
          input: '',
          timeout: 90_000,
        });
        assert.equal(packed.status, 0, `the packager failed:\n${packed.stdout}${packed.stderr}`);
        const vsix = readFileSync(path.join(dir, VSIX));
        assertPassed(verifyVsix(vsix, pkg));
      });
    });
  });
});
