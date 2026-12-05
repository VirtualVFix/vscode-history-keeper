// Drives scripts/release-github.mjs, the release job's recovery logic, the way the workflow runs it: plain `node`,
// the repo as working directory, and `gh` from PATH. Here `gh` is the fake from fakeGh.ts.
import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { assetBytes, fakeAsset, installFakeGh, RELEASE_SCRIPT, sha256, type FakeAsset, type FakeGhState, type FakeRelease, type NotesEditMode, type UploadMode } from './fakeGh';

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

const VERSION = '0.4.0';
const TAG = `v${VERSION}`;
const VSIX = `vscode-history-keeper-${VERSION}.vsix`;
const NOTES = '- A fix for names like ünïcødé ✓.\n';

/** Deterministic .vsix bytes: a zip header and enough content that half of it is clearly not all of it. */
const VSIX_BYTES = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 37 + 11) & 0xff))]);
const TRUNCATED = VSIX_BYTES.subarray(0, Math.floor(VSIX_BYTES.length / 2));
const OTHER_BYTES = Buffer.from('not the release candidate\n');

/** The record the build job writes for VSIX_BYTES. */
const RECORD = { name: VSIX, sha256: sha256(VSIX_BYTES) };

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
      'package.json': `${JSON.stringify({ name: 'vscode-history-keeper', displayName: 'History Keeper', version: VERSION }, null, 2)}\n`,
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
       */
      tag?: 'none' | 'on-tested' | 'on-later' | 'tested-itself' | 'nested-only';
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
    }

    /** What a check-tag run did. */
    interface TagRun extends ScriptResult {
      /** GITHUB_OUTPUT after the run. */
      output: string;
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
        write(TESTED_FILES);
        git('add', '.');
        git('commit', '-q', '-m', 'Tested commit');
        const sha = git('rev-parse', 'HEAD');

        const tag = scenario.tag ?? 'none';
        if (tag === 'tested-itself') {
          git('tag', '-a', TAG, '-m', `Release ${VERSION}`);
        } else if (tag === 'nested-only') {
          write(BUILD_FILES);
          git('add', '.');
          git('commit', '-q', '-m', `Release ${VERSION}`);
          git('tag', '-a', `${TAG}/x`, '-m', `Release ${VERSION}`);
          git('checkout', '-q', sha);
        } else if (tag !== 'none') {
          if (tag === 'on-later') {
            git('commit', '-q', '--allow-empty', '-m', 'Pushed after the tested commit');
          }
          write({ ...BUILD_FILES, ...scenario.tagFiles, ...scenario.tagExtra });
          git('add', '.');
          git('commit', '-q', '-m', `Release ${VERSION}`);
          git('tag', '-a', TAG, '-m', `Release ${VERSION}`);
          git('checkout', '-q', sha);
        }

        // What the release job has after the checkout of the tested commit and the two downloads.
        write(BUILD_FILES);
        writeFileSync(path.join(repo, 'release-notes.md'), NOTES);
        const vsixName = scenario.vsixName ?? VSIX;
        const localVsix = scenario.localVsix === undefined ? VSIX_BYTES : scenario.localVsix;
        if (localVsix !== null) {
          writeFileSync(path.join(repo, vsixName), localVsix);
        }
        const record = scenario.record === undefined ? `${JSON.stringify({ ...RECORD, name: vsixName }, null, 2)}\n` : scenario.record;
        if (record !== null) {
          writeFileSync(path.join(repo, 'release-asset.json'), record);
        }
        const outputFile = path.join(root, 'github-output');
        writeFileSync(outputFile, scenario.outputBefore ?? '');

        const runEnv: Record<string, string> = { ...env, GITHUB_OUTPUT: outputFile };
        if ((scenario.githubSha ?? 'tested') === 'tested') {
          runEnv.GITHUB_SHA = sha;
        }
        const result = runScript(repo, ['check-tag', VERSION], runEnv);
        return { ...result, output: readFileSync(outputFile, 'utf8') };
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
      /** The local .vsix. Defaults to VSIX_BYTES, the bytes the record names. */
      localVsix?: Buffer;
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
        writeFileSync(path.join(cwd, vsixName), scenario.localVsix ?? VSIX_BYTES);
        writeFileSync(path.join(cwd, 'release-notes.md'), scenario.notesFile ?? NOTES);
        const record = scenario.record === undefined ? { ...RECORD, name: vsixName } : scenario.record;
        if (record !== null) {
          writeJson(path.join(cwd, 'release-asset.json'), record);
        }
        const gh = installFakeGh(root, {
          release: scenario.release ?? null,
          uploadMode: scenario.uploadMode ?? 'ok',
          notesEditMode: scenario.notesEditMode ?? 'ok',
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

      it('HK-16: github-release fails without touching the release when the recorded .vsix is not in the working directory', () => {
        const run = runGithubRelease({ release: release(true, []), record: { name: 'vscode-history-keeper-9.9.9.vsix', sha256: RECORD.sha256 } });
        assertFailed(run, 'vscode-history-keeper-9.9.9.vsix');
        assert.deepEqual(publishes(run), [], `the draft was published: ${JSON.stringify(run.calls)}`);
      });
    });
  });
});
