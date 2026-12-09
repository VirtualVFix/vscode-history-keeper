// Workflows can't run locally, so these tests read .github/workflows/ci.yml and release.yml as text and
// check the properties the release depends on: what gets checked out, who may write, what gets pushed,
// which tools touch the release artifact. A small indentation-based reader splits jobs and steps; it
// covers the plain YAML these files use, no anchors or flow mappings.
import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { assetBytes, fakeAsset, installFakeGh, RELEASE_SCRIPT, sha256, type FakeAsset, type FakeRelease, type UploadMode } from './fakeGh';
import { assertCiScriptExists, CI_INTEGRATION_SCRIPT, envWithFakeNpm, installFakeNpm } from './fakeIntegration';
import { vsixOf } from './vsixZip';

const ROOT = path.resolve(__dirname, '../../../..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');

/** The reviewed action revisions. Every `uses:` outside this repo must be one of these, comment included. */
const PINNED_ACTIONS = [
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
  'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
  'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
  'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
];

/** The Node major every workflow job runs on: the current LTS. */
const CI_NODE_VERSION = '24';

/** The files the release commit holds, produced by the build job. */
const RELEASE_COMMIT_FILES = ['CHANGELOG.md', 'package-lock.json', 'package.json'];

/** A reference to the SHA the CI job tested, directly or through the default env var. */
const TESTED_SHA = /github\.sha\b|\$\{?GITHUB_SHA\b/;

/** A reference to the workflow token, in any of its usual spellings. */
const TOKEN = /github\.token\b|secrets\.GITHUB_TOKEN\b|\bGH_TOKEN\b|\bGITHUB_TOKEN\b/;

// ---------------------------------------------------------------------------------------------
// A minimal YAML reader for the workflow files.

/** A `key: value` entry of a mapping: the text after the colon and the more-indented lines below it. */
interface Entry {
  key: string;
  inline: string;
  body: string[];
}

/** One step of a job. */
interface Step {
  /** 0-based position in the job's `steps`. */
  index: number;
  /** The step's full text, including `with` and `env`. */
  text: string;
  fields: Map<string, Entry>;
  /** The raw `uses:` value with any trailing comment, or undefined. */
  uses?: string;
  /** The `run:` script, or '' when the step has none. */
  run: string;
  with: Map<string, string>;
  env: Map<string, string>;
}

/** One job of a workflow. */
interface Job {
  name: string;
  text: string;
  fields: Map<string, Entry>;
  steps: Step[];
  /** The job's `permissions`, or undefined when it sets none. */
  permissions?: Map<string, string>;
  env: Map<string, string>;
  needs: string[];
}

/** A parsed workflow file. */
interface Workflow {
  file: string;
  text: string;
  fields: Map<string, Entry>;
  jobs: Map<string, Job>;
  permissions?: Map<string, string>;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Blank lines and comment lines never start or end an entry. */
function isFiller(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#');
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.endsWith(trimmed[0])) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const KEY_LINE = /^\s*([A-Za-z0-9_.-]+|"[^"]*"|'[^']*')\s*:(?:\s+(.*))?$/;

/** The entries of the mapping whose keys sit at the indent of the first non-filler line. */
function mappingEntries(lines: readonly string[]): Entry[] {
  const first = lines.find((l) => !isFiller(l));
  if (first === undefined) {
    return [];
  }
  const indent = indentOf(first);
  const entries: Entry[] = [];
  let current: Entry | undefined;
  for (const line of lines) {
    if (!isFiller(line) && indentOf(line) === indent) {
      const match = KEY_LINE.exec(line);
      if (match) {
        current = { key: unquote(match[1] ?? ''), inline: (match[2] ?? '').trim(), body: [] };
        entries.push(current);
        continue;
      }
    }
    current?.body.push(line);
  }
  return entries;
}

function toMap(entries: readonly Entry[]): Map<string, Entry> {
  return new Map(entries.map((e) => [e.key, e]));
}

/** The items of the sequence whose dashes sit at the indent of the first non-filler line, dash replaced by a space. */
function sequenceItems(lines: readonly string[]): string[][] {
  const first = lines.find((l) => !isFiller(l));
  if (first === undefined || !first.trimStart().startsWith('-')) {
    return [];
  }
  const indent = indentOf(first);
  const items: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (!isFiller(line) && indentOf(line) === indent && line.trimStart().startsWith('-')) {
      current = [`${line.slice(0, indent)} ${line.slice(indent + 1)}`];
      items.push(current);
      continue;
    }
    current?.push(line);
  }
  return items;
}

/** Drops a trailing ` # comment` from a plain value. */
function stripComment(value: string): string {
  return value.replace(/\s+#.*$/, '');
}

/** An entry's value: the inline text without quotes and comment, or a `|`/`>` block, dedented. */
function scalar(entry: Entry | undefined): string {
  if (entry === undefined) {
    return '';
  }
  if (/^[|>][-+0-9]*$/.test(entry.inline)) {
    const content = entry.body.filter((l) => l.trim() !== '');
    const indent = Math.min(...content.map(indentOf));
    return entry.body
      .map((l) => (l.trim() === '' ? '' : l.slice(indent)))
      .join('\n')
      .trim();
  }
  return unquote(stripComment(entry.inline));
}

/** A `key: value` mapping of plain values, such as `with`, `env` or `permissions`. */
function plainMap(entry: Entry | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const child of mappingEntries(entry?.body ?? [])) {
    map.set(child.key, scalar(child));
  }
  return map;
}

/** A list given inline (`[a, b]` or `a`) or as a block sequence of plain values. */
function plainList(entry: Entry | undefined): string[] {
  if (entry === undefined) {
    return [];
  }
  const inline = stripComment(entry.inline).trim();
  if (inline !== '') {
    const inner = inline.startsWith('[') && inline.endsWith(']') ? inline.slice(1, -1) : inline;
    return inner
      .split(',')
      .map(unquote)
      .filter((v) => v !== '');
  }
  return sequenceItems(entry.body).map((item) => unquote(stripComment(item.join('\n').trim())));
}

function permissionsOf(entry: Entry | undefined): Map<string, string> | undefined {
  if (entry === undefined) {
    return undefined;
  }
  if (entry.inline !== '') {
    return new Map([['*', unquote(stripComment(entry.inline))]]);
  }
  return plainMap(entry);
}

function parseStep(lines: string[], index: number): Step {
  const fields = toMap(mappingEntries(lines));
  const usesEntry = fields.get('uses');
  return {
    index,
    text: lines.join('\n'),
    fields,
    uses: usesEntry === undefined ? undefined : usesEntry.inline,
    run: scalar(fields.get('run')),
    with: plainMap(fields.get('with')),
    env: plainMap(fields.get('env')),
  };
}

function parseJob(name: string, entry: Entry): Job {
  const fields = toMap(mappingEntries(entry.body));
  const steps = sequenceItems(fields.get('steps')?.body ?? []).map(parseStep);
  return {
    name,
    text: entry.body.join('\n'),
    fields,
    steps,
    permissions: permissionsOf(fields.get('permissions')),
    env: plainMap(fields.get('env')),
    needs: plainList(fields.get('needs')),
  };
}

/** Reads and splits `.github/workflows/<file>`. */
function readWorkflow(file: string): Workflow {
  const text = readFileSync(path.join(WORKFLOWS, file), 'utf8').replace(/\r\n/g, '\n');
  const fields = toMap(mappingEntries(text.split('\n')));
  const jobs = new Map<string, Job>();
  for (const entry of mappingEntries(fields.get('jobs')?.body ?? [])) {
    jobs.set(entry.key, parseJob(entry.key, entry));
  }
  return { file, text, fields, jobs, permissions: permissionsOf(fields.get('permissions')) };
}

function job(workflow: Workflow, name: string): Job {
  const found = workflow.jobs.get(name);
  assert.ok(found, `${workflow.file} has no \`${name}\` job; jobs: ${[...workflow.jobs.keys()].join(', ')}`);
  return found;
}

function allSteps(workflow: Workflow): Array<{ job: Job; step: Step }> {
  return [...workflow.jobs.values()].flatMap((j) => j.steps.map((step) => ({ job: j, step })));
}

function isCheckout(step: Step): boolean {
  return step.uses?.trim().startsWith('actions/checkout@') ?? false;
}

function isUpload(step: Step): boolean {
  return step.uses?.trim().startsWith('actions/upload-artifact@') ?? false;
}

function isDownload(step: Step): boolean {
  return step.uses?.trim().startsWith('actions/download-artifact@') ?? false;
}

/** Shell lines of a script with `\` continuations joined. */
function logicalLines(run: string): string[] {
  return run.replace(/\\\n\s*/g, ' ').split('\n');
}

/** Words of a shell fragment, quotes removed. Good enough for command arguments, not for nested `$( )`. */
function shellWords(fragment: string): string[] {
  const words: string[] = [];
  for (const match of fragment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    words.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return words;
}

/** The arguments after `push` of every `git ... push` command in the workflow, one list per command. */
function gitPushes(workflow: Workflow): string[][] {
  const pushes: string[][] = [];
  for (const { step } of allSteps(workflow)) {
    for (const line of logicalLines(step.run)) {
      const match = /\bgit\b.*?\bpush\b(.*)$/.exec(line);
      if (match && !line.trimStart().startsWith('#')) {
        const args = (match[1] ?? '').split(/[;|&]/)[0] ?? '';
        pushes.push(shellWords(args));
      }
    }
  }
  return pushes;
}

/** The first step index matching `test`, or -1. */
function firstIndex(steps: readonly Step[], test: (step: Step) => boolean): number {
  return steps.findIndex(test);
}

/** The step that fails the run when HEAD isn't the tested SHA. */
function isHeadCheck(step: Step): boolean {
  return /git rev-parse (--verify )?HEAD\b/.test(step.run) && TESTED_SHA.test(step.text);
}

/** Step indexes that must appear in the given order; equal indexes mean one step does both. */
function assertOrder(job: Job, checks: ReadonlyArray<[string, (step: Step) => boolean]>): void {
  let previous = -1;
  let previousName = 'start';
  for (const [name, test] of checks) {
    const at = firstIndex(job.steps, test);
    assert.ok(at >= 0, `the ${job.name} job has no step that does: ${name}`);
    assert.ok(at >= previous, `in the ${job.name} job, "${name}" (step ${at}) runs before "${previousName}" (step ${previous})`);
    previous = at;
    previousName = name;
  }
}

/** The `path` value of an artifact step, one path per line. */
function artifactPaths(step: Step): string[] {
  return (step.with.get('path') ?? '')
    .split('\n')
    .map((p) => unquote(p))
    .filter((p) => p !== '');
}

/** A job `if:` that skips the job on a dry run. */
function skipsOnDryRun(condition: string): boolean {
  return /!\s*\(?\s*(github\.event\.)?inputs\.dry_run\b|inputs\.dry_run\s*(==\s*false|!=\s*true)/.test(condition);
}

/** True when a script reads a commit's parent: `rev-parse X^`, `X~1`, `X^{commit}^`, `%P` or `--parents`. */
function readsParent(run: string): boolean {
  return /rev-parse[^\n]*(\^\{commit\}\^|\^(?!\{)|~1\b)|%P\b|--parents\b/.test(run);
}

// ---------------------------------------------------------------------------------------------
// Runs the release job's shell steps on a throwaway repo, the way the runner would after the checkout of the tested
// commit and the two downloads. The tested commit holds the real scripts/ folder, so the steps run the real
// release-github.mjs. `gh` is the stateful fake from fakeGh.ts, and the push step pushes for real to a
// local bare remote, with only the auth header taken out.

/** The version the fixture's build job bumped to. */
const FIXTURE_VERSION = '0.4.0';
const FIXTURE_NAME = 'vscode-history-keeper';

/** The fields of the fixture package.json. */
interface FixturePackage {
  name: string;
  displayName: string;
  version: string;
  engines: Record<string, string>;
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
  [key: string]: unknown;
}

/** One entry of `packages` in the fixture lockfile. */
interface FixtureLockPackage {
  version?: string;
  [key: string]: unknown;
}

/** The fields of the fixture package-lock.json. */
interface FixtureLock {
  name: string;
  /** Optional so a test can leave it out. */
  version?: string;
  lockfileVersion: number;
  requires: boolean;
  packages: Record<string, FixtureLockPackage>;
}

/** package.json and package-lock.json at a given version, as `npm version` leaves them. */
function fixtureFiles(version: string): { pkg: FixturePackage; lock: FixtureLock } {
  const devDependencies = { '@vscode/vsce': '^3.2.0', typescript: '^5.4.0' };
  return {
    pkg: {
      name: FIXTURE_NAME,
      displayName: 'History Keeper',
      version,
      engines: { vscode: '^1.81.0' },
      scripts: { package: 'vsce package', 'test:unit': 'mocha' },
      devDependencies,
    },
    lock: {
      name: FIXTURE_NAME,
      version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: FIXTURE_NAME, version, devDependencies, engines: { vscode: '^1.81.0' } },
        'node_modules/@vscode/vsce': { version: '3.2.1', dev: true, license: 'MIT' },
        'node_modules/typescript': { version: '5.4.5', dev: true, license: 'Apache-2.0' },
      },
    },
  };
}

/** A release run to simulate. Defaults: the build job changed only the version fields and CHANGELOG.md. */
interface ReleaseScenario {
  /** package.json as downloaded from the build job. */
  pkg?: FixturePackage;
  /** package-lock.json as downloaded from the build job. */
  lock?: FixtureLock;
  /** An earlier attempt already pushed the release commit and its tag (to the remote too). */
  tagged?: boolean;
  /** With `tagged`: CHANGELOG.md at the tag, when it differs from the build's. */
  tagChangelog?: string;
  /**
   * The GitHub Release an earlier attempt left: none (default), published or a draft with the right .vsix, a draft
   * without it, a draft with a truncated one (an interrupted upload), a published release with a wrong one, or a draft
   * with the right one whose notes are not release-notes.md.
   */
  release?: 'none' | 'published' | 'draft' | 'draft-without-asset' | 'draft-truncated' | 'published-wrong' | 'draft-wrong-notes';
  /** How the fake gh treats uploads. Defaults to storing them whole. */
  uploadMode?: UploadMode;
  /** The sha256 in release-asset.json, when it should not match the downloaded .vsix. */
  recordSha256?: string;
  /** main on the bare remote: still the tested commit (default) or moved past it by someone else's push. */
  remote?: 'current' | 'moved';
  /** A second .vsix under another name next to the recorded one, as a wildcard upload would bring it. */
  extraVsix?: boolean;
  /** How many downloads the fake gh fails with a network error; -1 for all. Defaults to none. */
  downloadFailures?: number;
}

/** The second .vsix of a scenario with `extraVsix`, and its bytes. */
const EXTRA_VSIX = `${FIXTURE_NAME}-0.3.9.vsix`;
const EXTRA_VSIX_BYTES = Buffer.from('another package\n');

/** What a simulated release job did. */
interface ReleaseRun {
  /** The step that failed, or undefined when every step it ran passed. */
  failedStep?: Step;
  /** Output of the steps, the failing one's stderr included. */
  output: string;
  /** The arguments of every `gh` call, in order, joined by spaces. */
  ghCalls: string[];
  /** Index of the first step that runs `git commit`. */
  commitIndex: number;
  /** Index of the first step that runs `git push`. */
  pushIndex: number;
  /** Steps whose `if:` held, in order, the failing one included. */
  ranSteps: number[];
  /** The tested commit. */
  testedSha: string;
  /** The refs on the bare remote. */
  remote: RemoteRefs;
  /** The GitHub Release as the fake gh has it after the run. */
  release: FakeRelease | null;
  /** The downloaded .vsix. */
  vsix: Buffer;
}

/** Commits on the bare remote of a simulated run. */
interface RemoteRefs {
  /** What main pointed to before the release job ran. */
  mainBefore: string;
  /** What main points to after the run. */
  main?: string;
  /** The parent of main after the run. */
  mainParent?: string;
  /** The commit of `refs/tags/v$VERSION` after the run, or undefined when the remote has no such tag. */
  tag?: string;
}

/** True for a step that runs `git push`. */
function isPushStep(step: Step): boolean {
  return /\bgit\b.*\bpush\b/.test(step.run);
}

/**
 * The push step's script with the `-c "http.extraheader=..."` option taken out, everything else as written. A local
 * remote ignores the header anyway; taking it out keeps the simulated push free of the token.
 */
function withoutAuthHeader(run: string): string {
  return run.replace(/\s-c\s+(["'])http\.extraheader=[^"']*\1/g, '');
}

/** One `node scripts/release-github.mjs <command> <args>` call in a step. */
interface ScriptCall {
  command: string;
  args: string[];
}

/** The release-github.mjs calls of a step script, comment lines left out. */
function scriptCalls(run: string): ScriptCall[] {
  const calls: ScriptCall[] = [];
  for (const line of logicalLines(run)) {
    if (line.trimStart().startsWith('#')) {
      continue;
    }
    const match = /\bnode\s+["']?(?:\.\/)?scripts\/release-github\.mjs["']?\s+([\w-]+)(.*)$/.exec(line);
    if (match) {
      calls.push({ command: match[1] ?? '', args: shellWords((match[2] ?? '').split(/[;|&]/)[0] ?? '') });
    }
  }
  return calls;
}

/** True when a step runs release-github.mjs with `command`. */
function callsScript(step: Step, command: string): boolean {
  return scriptCalls(step.run).some((call) => call.command === command);
}

/** An argument that names the release version: `$VERSION`, `${VERSION}` or the build job's output. */
const VERSION_ARGUMENT = /^(\$\{?VERSION\}?|\$\{\{\s*needs\.build\.outputs\.version\s*\}\})$/;

/** Copies this repo's scripts/*.mjs into `repo`/scripts. Fails when release-github.mjs is not there yet. */
function copyScripts(repo: string): void {
  assert.ok(existsSync(RELEASE_SCRIPT), `${path.relative(ROOT, RELEASE_SCRIPT)} does not exist`);
  const from = path.dirname(RELEASE_SCRIPT);
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  for (const name of readdirSync(from).filter((n) => n.endsWith('.mjs'))) {
    copyFileSync(path.join(from, name), path.join(repo, 'scripts', name));
  }
}

/** What `${{ }}` expressions see in the simulation. */
interface ExpressionContext {
  sha: string;
  /** Outputs of earlier steps, by step id. */
  outputs: Map<string, Map<string, string>>;
}

/** The value of a `${{ }}` expression the release job uses. Unknown ones are empty, as unset values are. */
function expressionValue(expression: string, context: ExpressionContext): string {
  const output = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(expression);
  if (output) {
    return context.outputs.get(output[1] ?? '')?.get(output[2] ?? '') ?? '';
  }
  const known: Record<string, string> = {
    'github.sha': context.sha,
    'needs.build.outputs.version': FIXTURE_VERSION,
    'github.token': 'fake-token',
    'secrets.GITHUB_TOKEN': 'fake-token',
    'github.repository_owner': 'owner',
    'github.repository_owner_id': '1',
    'github.repository': `owner/${FIXTURE_NAME}`,
  };
  return known[expression] ?? '';
}

/** Replaces every `${{ }}` in a text with its value. */
function resolveExpressions(text: string, context: ExpressionContext): string {
  return text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_whole, expression: string) => expressionValue(expression, context));
}

/** A step `if:` with `==`/`!=` against a quoted value, `!`, `&&` and `||`. Status functions other than failure() hold. */
function conditionHolds(condition: string, context: ExpressionContext): boolean {
  const expression = condition.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();
  if (expression === '') {
    return true;
  }
  const atomHolds = (atom: string): boolean => {
    const compare = /^(.+?)\s*(==|!=)\s*'([^']*)'$/.exec(atom);
    if (compare) {
      const value = expressionValue((compare[1] ?? '').trim(), context);
      return compare[2] === '==' ? value === compare[3] : value !== compare[3];
    }
    if (atom.startsWith('!')) {
      return !atomHolds(atom.slice(1).trim());
    }
    if (/^[a-z]+\(\)$/.test(atom)) {
      return atom !== 'failure()';
    }
    const value = expressionValue(atom, context);
    return value !== '' && value !== 'false';
  };
  return expression.split('||').some((group) => group.split('&&').every((atom) => atomHolds(atom.trim())));
}

/** `name=value` lines of a `$GITHUB_OUTPUT` file. */
function parseOutputs(text: string): Map<string, string> {
  const outputs = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) {
      outputs.set(line.slice(0, at), line.slice(at + 1));
    }
  }
  return outputs;
}

/** stdout and stderr of a failed command. */
function failureText(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { stdout, stderr, message } = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
    return `${String(stdout ?? '')}${String(stderr ?? '')}${stderr === undefined ? String(message ?? '') : ''}`;
  }
  return String(error);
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

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The fake GitHub Release a scenario starts with. */
function startingRelease(kind: NonNullable<ReleaseScenario['release']>, vsix: Buffer): FakeRelease | null {
  const name = `${FIXTURE_NAME}-${FIXTURE_VERSION}.vsix`;
  // The notes default to the run's release-notes.md, so only 'draft-wrong-notes' needs a notes edit.
  const make = (isDraft: boolean, assets: FakeAsset[], notes = '- A fix.\n'): FakeRelease => ({
    tag: `v${FIXTURE_VERSION}`,
    isDraft,
    title: FIXTURE_VERSION,
    notes,
    assets,
  });
  switch (kind) {
    case 'none':
      return null;
    case 'published':
      return make(false, [fakeAsset(name, vsix)]);
    case 'draft':
      return make(true, [fakeAsset(name, vsix)]);
    case 'draft-without-asset':
      return make(true, []);
    case 'draft-truncated':
      return make(true, [fakeAsset(name, vsix.subarray(0, Math.floor(vsix.length / 2)))]);
    case 'published-wrong':
      return make(false, [fakeAsset(name, Buffer.from('not the release candidate\n'))]);
    case 'draft-wrong-notes':
      return make(true, [fakeAsset(name, vsix)], '- Notes from an earlier attempt.\n');
  }
}

/** Runs the release job's `run:` steps in order on a fixture repo, stopping at the first failure. */
function simulateRelease(scenario: ReleaseScenario = {}): ReleaseRun {
  const releaseJob = job(readWorkflow('release.yml'), 'release');
  const commitIndex = firstIndex(releaseJob.steps, (s) => /\bgit commit\b/.test(s.run));
  const pushIndex = firstIndex(releaseJob.steps, isPushStep);
  const root = mkdtempSync(path.join(tmpdir(), 'history-keeper-release-'));
  try {
    const repo = path.join(root, 'repo');
    const stage = path.join(root, 'stage');
    const remoteDir = path.join(root, 'remote.git');
    mkdirSync(repo);
    mkdirSync(path.join(stage, 'extension'), { recursive: true });
    const baseEnv: Record<string, string> = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      // mktemp in the steps and the script's own temp files land under root, so the finally below removes them too.
      TMPDIR: path.join(root, 'tmp'),
    };
    mkdirSync(path.join(root, 'tmp'));
    const gitEnv = { ...baseEnv, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: '', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: '' };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();

    // The tested commit, with this repo's release scripts in it.
    const tested = fixtureFiles('0.3.1');
    git('init', '-q');
    copyScripts(repo);
    writeJson(path.join(repo, 'package.json'), tested.pkg);
    writeJson(path.join(repo, 'package-lock.json'), tested.lock);
    writeFileSync(path.join(repo, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- A fix.\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Tested commit');
    const sha = git('rev-parse', 'HEAD');

    // The remote the push step pushes to, with main on the tested commit or on a commit someone pushed after it.
    execFileSync('git', ['init', '-q', '--bare', remoteDir], { env: gitEnv });
    git('remote', 'add', 'origin', remoteDir);
    let mainBefore = scenario.remote === 'moved' ? git('commit-tree', `${sha}^{tree}`, '-p', sha, '-m', 'Pushed after the tested commit') : sha;

    // What the build job uploaded.
    const bumped = fixtureFiles(FIXTURE_VERSION);
    const pkg = scenario.pkg ?? bumped.pkg;
    const lock = scenario.lock ?? bumped.lock;
    const builtChangelog = `# Changelog\n\n## ${FIXTURE_VERSION}\n\n- A fix.\n`;
    const writeArtifact = (changelog: string): void => {
      writeJson(path.join(repo, 'package.json'), pkg);
      writeJson(path.join(repo, 'package-lock.json'), lock);
      writeFileSync(path.join(repo, 'CHANGELOG.md'), changelog);
    };
    if (scenario.tagged) {
      // An earlier attempt committed, tagged and pushed both.
      writeArtifact(scenario.tagChangelog ?? builtChangelog);
      git('add', 'package.json', 'package-lock.json', 'CHANGELOG.md');
      git('commit', '-q', '-m', `Release ${FIXTURE_VERSION}`);
      git('tag', '-a', `v${FIXTURE_VERSION}`, '-m', `Release ${FIXTURE_VERSION}`);
      mainBefore = git('rev-parse', 'HEAD');
      git('push', '-q', 'origin', `${mainBefore}:refs/heads/main`, `refs/tags/v${FIXTURE_VERSION}`);
      git('checkout', '-q', sha);
    } else {
      git('push', '-q', 'origin', `${mainBefore}:refs/heads/main`);
    }
    writeArtifact(builtChangelog);
    writeFileSync(path.join(repo, 'release-notes.md'), '- A fix.\n');
    writeJson(path.join(stage, 'extension', 'package.json'), pkg);
    const vsixName = `${FIXTURE_NAME}-${FIXTURE_VERSION}.vsix`;
    execFileSync('zip', ['-q', '-r', path.join(repo, vsixName), 'extension'], { cwd: stage });
    const vsix = readFileSync(path.join(repo, vsixName));
    writeJson(path.join(repo, 'release-asset.json'), { name: vsixName, sha256: scenario.recordSha256 ?? sha256(vsix) });

    if (scenario.extraVsix) {
      writeFileSync(path.join(repo, EXTRA_VSIX), EXTRA_VSIX_BYTES);
    }

    const gh = installFakeGh(root, {
      release: startingRelease(scenario.release ?? 'none', vsix),
      uploadMode: scenario.uploadMode ?? 'ok',
      ...(scenario.downloadFailures === undefined ? {} : { downloadFailures: scenario.downloadFailures }),
    });
    const context: ExpressionContext = { sha, outputs: new Map() };
    const resolveEnv = (env: Map<string, string>): Record<string, string> =>
      Object.fromEntries([...env].map(([key, value]) => [key, resolveExpressions(value, context)]));
    const ranSteps: number[] = [];
    const remoteCommit = (ref: string): string | undefined => {
      try {
        return execFileSync('git', ['--git-dir', remoteDir, 'rev-parse', '-q', '--verify', ref], { encoding: 'utf8', env: gitEnv }).trim();
      } catch {
        return undefined;
      }
    };
    const finish = (output: string, failedStep?: Step): ReleaseRun => ({
      failedStep,
      output,
      ghCalls: gh.calls().map((call) => call.join(' ')),
      commitIndex,
      pushIndex,
      ranSteps,
      testedSha: sha,
      remote: {
        mainBefore,
        main: remoteCommit('refs/heads/main'),
        mainParent: remoteCommit('refs/heads/main^'),
        tag: remoteCommit(`refs/tags/v${FIXTURE_VERSION}^{commit}`),
      },
      release: gh.state().release,
      vsix,
    });
    let output = '';
    for (const step of releaseJob.steps) {
      if (step.run === '' || !conditionHolds(scalar(step.fields.get('if')), context)) {
        continue;
      }
      ranSteps.push(step.index);
      const outputFile = path.join(root, `output-${step.index}`);
      const script = path.join(root, `step-${step.index}.sh`);
      writeFileSync(outputFile, '');
      writeFileSync(script, resolveExpressions(isPushStep(step) ? withoutAuthHeader(step.run) : step.run, context));
      const env = {
        ...baseEnv,
        ...resolveEnv(releaseJob.env),
        ...resolveEnv(step.env),
        ...gh.env,
        PATH: `${gh.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        GITHUB_SHA: sha,
        GITHUB_REPOSITORY: `owner/${FIXTURE_NAME}`,
        GITHUB_OUTPUT: outputFile,
        GITHUB_ENV: path.join(root, 'github-env'),
        GITHUB_STEP_SUMMARY: path.join(root, 'summary.md'),
        RUNNER_TEMP: path.join(root, 'tmp'),
      };
      try {
        output += execFileSync('bash', ['-e', script], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        return finish(output + failureText(error), step);
      }
      const id = scalar(step.fields.get('id'));
      if (id !== '') {
        context.outputs.set(id, parseOutputs(readFileSync(outputFile, 'utf8')));
      }
    }
    return finish(output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What the build job's steps after packaging did. */
interface BuildTailRun {
  failedStep?: Step;
  output: string;
  /** The job summary they wrote. */
  summary: string;
  /** release-asset.json as written, or undefined when there is none. */
  record?: unknown;
  /** The .vsix they found. */
  vsixName: string;
  vsixSha256: string;
}

/**
 * Runs the build job's `run:` steps after `npm run package` on a fixture repo that holds this repo's scripts, a
 * packaged .vsix and the release notes, the way the runner would on a real run.
 */
function simulateBuildTail(): BuildTailRun {
  const build = job(readWorkflow('release.yml'), 'build');
  const packageIndex = firstIndex(build.steps, (s) => /npm run package\b|vsce package\b/.test(s.run));
  assert.ok(packageIndex >= 0, 'build has no packaging step');
  const root = mkdtempSync(path.join(tmpdir(), 'history-keeper-build-'));
  try {
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    mkdirSync(path.join(root, 'tmp'));
    const baseEnv: Record<string, string> = {
      ...cleanEnvironment(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      TMPDIR: path.join(root, 'tmp'),
    };
    const gitEnv = { ...baseEnv, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: '', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: '' };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();
    git('init', '-q');
    copyScripts(repo);
    writeJson(path.join(repo, 'package.json'), fixtureFiles('0.3.1').pkg);
    git('add', '.');
    git('commit', '-q', '-m', 'Tested commit');
    const sha = git('rev-parse', 'HEAD');
    writeJson(path.join(repo, 'package.json'), fixtureFiles(FIXTURE_VERSION).pkg);
    writeFileSync(path.join(repo, 'release-notes.md'), '- A fix.\n');
    const vsixName = `${FIXTURE_NAME}-${FIXTURE_VERSION}.vsix`;
    const vsix = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from('a packaged extension ✓\n')]);
    writeFileSync(path.join(repo, vsixName), vsix);

    const context: ExpressionContext = { sha, outputs: new Map([['bump', new Map([['version', FIXTURE_VERSION]])]]) };
    const resolveEnv = (env: Map<string, string>): Record<string, string> =>
      Object.fromEntries([...env].map(([key, value]) => [key, resolveExpressions(value, context)]));
    const summaryFile = path.join(root, 'summary.md');
    writeFileSync(summaryFile, '');
    const recordFile = path.join(repo, 'release-asset.json');
    const finish = (output: string, failedStep?: Step): BuildTailRun => ({
      failedStep,
      output,
      summary: readFileSync(summaryFile, 'utf8'),
      record: existsSync(recordFile) ? (JSON.parse(readFileSync(recordFile, 'utf8')) as unknown) : undefined,
      vsixName,
      vsixSha256: sha256(vsix),
    });
    let output = '';
    for (const step of build.steps.filter((s) => s.index > packageIndex)) {
      if (step.run === '' || !conditionHolds(scalar(step.fields.get('if')), context)) {
        continue;
      }
      const outputFile = path.join(root, `output-${step.index}`);
      const script = path.join(root, `step-${step.index}.sh`);
      writeFileSync(outputFile, '');
      writeFileSync(script, resolveExpressions(step.run, context));
      const env = {
        ...baseEnv,
        ...resolveEnv(build.env),
        ...resolveEnv(step.env),
        GITHUB_SHA: sha,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        RUNNER_TEMP: path.join(root, 'tmp'),
      };
      try {
        output += execFileSync('bash', ['-e', script], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        return finish(output + failureText(error), step);
      }
    }
    return finish(output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A publish job run to simulate. Defaults: the build job's one .vsix and its record. */
interface PublishScenario {
  /** release-vsix also holds a second .vsix under another name, as a wildcard upload would bring it. */
  extraVsix?: boolean;
  /** The sha256 in release-asset.json, when it should not match the .vsix. */
  recordSha256?: string;
}

/** What a simulated publish job did. */
interface PublishRun {
  /** The step that failed, or undefined when every step it ran passed. */
  failedStep?: Step;
  /** Output of the steps, the failing one's stderr included. */
  output: string;
  /** The arguments of every `npm` call, in order. */
  npmCalls: string[][];
  /** Steps whose `if:` held, in order, the failing one included. Downloads count as steps here. */
  ranSteps: number[];
  /** The name of the recorded .vsix. */
  vsixName: string;
}

/** The `npm` calls of a publish run that run vsce. */
function vsceCalls(run: PublishRun): string[][] {
  return run.npmCalls.filter((call) => call.includes('vsce'));
}

/**
 * Runs the publish job on a fixture checkout of the tested commit, the way the runner would: each download step puts
 * its artifact where its `path` says (the working directory when it names none), and the `run:` steps run in order
 * with a fake `npm` first on PATH that only logs its arguments. The steps run this repo's release-github.mjs.
 */
function simulatePublish(scenario: PublishScenario = {}): PublishRun {
  const publishJob = job(readWorkflow('release.yml'), 'publish');
  const root = mkdtempSync(path.join(tmpdir(), 'history-keeper-publish-'));
  try {
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    mkdirSync(path.join(root, 'tmp'));
    // The checkout of the tested commit.
    const tested = fixtureFiles('0.3.1');
    copyScripts(repo);
    writeJson(path.join(repo, 'package.json'), tested.pkg);
    writeJson(path.join(repo, 'package-lock.json'), tested.lock);
    writeFileSync(path.join(repo, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- A fix.\n');

    // The artifacts the build job uploaded. The .vsix holds the bumped package.json, as the packager made it.
    const bumped = fixtureFiles(FIXTURE_VERSION);
    const vsixName = `${FIXTURE_NAME}-${FIXTURE_VERSION}.vsix`;
    const vsix = vsixOf(bumped.pkg);
    const json = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
    const vsixFiles = new Map<string, Buffer>([[vsixName, vsix]]);
    if (scenario.extraVsix) {
      vsixFiles.set(EXTRA_VSIX, EXTRA_VSIX_BYTES);
    }
    const artifacts = new Map<string, Map<string, Buffer>>([
      ['release-vsix', vsixFiles],
      [
        'release-files',
        new Map<string, Buffer>([
          ['package.json', json(bumped.pkg)],
          ['package-lock.json', json(bumped.lock)],
          ['CHANGELOG.md', Buffer.from(`# Changelog\n\n## ${FIXTURE_VERSION}\n\n- A fix.\n`)],
          ['release-notes.md', Buffer.from('- A fix.\n')],
          ['release-asset.json', json({ name: vsixName, sha256: scenario.recordSha256 ?? sha256(vsix) })],
        ]),
      ],
    ]);

    const npm = installFakeNpm(path.join(root, 'npm'));
    const context: ExpressionContext = { sha: 'tested', outputs: new Map() };
    const resolveEnv = (env: Map<string, string>): Record<string, string> =>
      Object.fromEntries([...env].map(([key, value]) => [key, resolveExpressions(value, context)]));
    const baseEnv: Record<string, string> = { ...cleanEnvironment(), TMPDIR: path.join(root, 'tmp') };
    const ranSteps: number[] = [];
    const finish = (output: string, failedStep?: Step): PublishRun => ({ failedStep, output, npmCalls: npm.calls(), ranSteps, vsixName });
    let output = '';
    for (const step of publishJob.steps) {
      if (!conditionHolds(scalar(step.fields.get('if')), context)) {
        continue;
      }
      if (isDownload(step)) {
        const files = artifacts.get(step.with.get('name') ?? '');
        if (files !== undefined) {
          ranSteps.push(step.index);
          const dest = path.resolve(repo, step.with.get('path') || '.');
          mkdirSync(dest, { recursive: true });
          for (const [name, bytes] of files) {
            writeFileSync(path.join(dest, name), bytes);
          }
        }
        continue;
      }
      if (step.run === '') {
        continue;
      }
      ranSteps.push(step.index);
      const outputFile = path.join(root, `output-${step.index}`);
      const script = path.join(root, `step-${step.index}.sh`);
      writeFileSync(outputFile, '');
      writeFileSync(script, resolveExpressions(step.run, context));
      const env = {
        ...baseEnv,
        ...resolveEnv(publishJob.env),
        ...resolveEnv(step.env),
        PATH: `${npm.bin}${path.delimiter}${process.env.PATH ?? ''}`,
        GITHUB_SHA: 'tested',
        GITHUB_OUTPUT: outputFile,
        RUNNER_TEMP: path.join(root, 'tmp'),
      };
      try {
        output += execFileSync('bash', ['-e', script], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        return finish(output + failureText(error), step);
      }
    }
    return finish(output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The `gh release create` calls of a run. */
function releaseCreates(run: ReleaseRun): string[] {
  return run.ghCalls.filter((call) => /^release create\b/.test(call));
}

// ---------------------------------------------------------------------------------------------

describe('release.yml', () => {
  const release = (): Workflow => readWorkflow('release.yml');

  describe('job layout', () => {
    it('HK-23: has the jobs ci, build, release and publish', () => {
      assert.deepEqual([...release().jobs.keys()].sort(), ['build', 'ci', 'publish', 'release']);
    });

    it('HK-23: the ci job calls the reusable ci.yml', () => {
      assert.equal(scalar(job(release(), 'ci').fields.get('uses')), './.github/workflows/ci.yml');
    });

    it('HK-23: build needs ci, release needs build, publish needs release', () => {
      const workflow = release();
      assert.ok(job(workflow, 'build').needs.includes('ci'), 'build must need ci');
      assert.ok(job(workflow, 'release').needs.includes('build'), 'release must need build');
      assert.ok(job(workflow, 'publish').needs.includes('release'), 'publish must need release');
    });

    it('HK-23: the release job is skipped on a dry run', () => {
      const condition = scalar(job(release(), 'release').fields.get('if'));
      assert.ok(skipsOnDryRun(condition), `release job if: ${JSON.stringify(condition)}`);
    });
  });

  describe('HK-23: build from the tested SHA', () => {
    it('HK-23: every checkout checks out ${{ github.sha }}', () => {
      const checkouts = allSteps(release()).filter(({ step }) => isCheckout(step));
      assert.ok(checkouts.length > 0, 'release.yml has no checkout');
      for (const { job: j, step } of checkouts) {
        assert.equal(step.with.get('ref'), '${{ github.sha }}', `checkout in ${j.name} (step ${step.index})`);
      }
    });

    it('HK-23: no checkout uses ref: main', () => {
      for (const { job: j, step } of allSteps(release()).filter(({ step }) => isCheckout(step))) {
        const ref = step.with.get('ref') ?? '';
        assert.ok(!/^(refs\/heads\/)?main$/.test(ref), `checkout in ${j.name} uses ref ${ref}`);
      }
    });

    it('HK-23: build, release and publish each check out the tested SHA', () => {
      const workflow = release();
      for (const name of ['build', 'release', 'publish']) {
        const checkout = job(workflow, name).steps.find(isCheckout);
        assert.ok(checkout, `the ${name} job has no checkout`);
        assert.equal(checkout.with.get('ref'), '${{ github.sha }}', `${name} checkout ref`);
      }
    });

    it('HK-23: the build job fails when HEAD differs from the tested SHA, before npm ci', () => {
      assertOrder(job(release(), 'build'), [
        ['checkout', isCheckout],
        ['compare git rev-parse HEAD with the tested SHA', isHeadCheck],
        ['npm ci', (s) => /\bnpm ci\b/.test(s.run)],
      ]);
    });

    it('HK-23: build runs npm ci, bumps, moves the changelog, packages and uploads release-vsix in that order', () => {
      assertOrder(job(release(), 'build'), [
        ['npm ci', (s) => /\bnpm ci\b/.test(s.run)],
        ['npm version', (s) => /\bnpm version\b/.test(s.run)],
        ['move Unreleased in CHANGELOG.md', (s) => /release-changelog/.test(s.run)],
        ['package the .vsix', (s) => /npm run package\b|vsce package\b/.test(s.run)],
        ['upload release-vsix', (s) => isUpload(s) && s.with.get('name') === 'release-vsix'],
      ]);
    });

    it('HK-23: build uploads release-vsix with the .vsix', () => {
      const upload = job(release(), 'build').steps.find((s) => isUpload(s) && s.with.get('name') === 'release-vsix');
      assert.ok(upload, 'build uploads no release-vsix artifact');
      assert.ok(
        artifactPaths(upload).some((p) => p.endsWith('.vsix')),
        `release-vsix paths: ${artifactPaths(upload).join(', ')}`,
      );
    });

    it('HK-23: build uploads the bumped package.json, package-lock.json and CHANGELOG.md as an artifact', () => {
      const uploads = job(release(), 'build').steps.filter(isUpload);
      const withFiles = uploads.find((s) => RELEASE_COMMIT_FILES.every((f) => artifactPaths(s).includes(f)));
      assert.ok(
        withFiles,
        `no build upload holds ${RELEASE_COMMIT_FILES.join(', ')}; uploads: ${uploads.map((s) => `${s.with.get('name')}: ${artifactPaths(s).join(' ')}`).join('; ')}`,
      );
    });

    it('HK-23: on a dry run, build writes the tested SHA and the bump parent to the job summary', () => {
      const build = job(release(), 'build');
      const summary = build.steps.find((s) => /GITHUB_STEP_SUMMARY/.test(s.run));
      assert.ok(summary, 'build writes no job summary');
      const condition = scalar(summary.fields.get('if'));
      assert.ok(!skipsOnDryRun(condition), `the summary is skipped on a dry run: if: ${condition}`);
      assert.ok(TESTED_SHA.test(summary.text), 'the summary does not write the tested SHA');
      // The bump's parent is HEAD at bump time: read here, or taken from an earlier step's output.
      const readsHeadHere = /git rev-parse (--verify )?HEAD\b/.test(summary.run);
      const fromOutput = [...summary.text.matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g)].some(([, id, output]) => {
        const producer = build.steps.find((s) => scalar(s.fields.get('id')) === id);
        return (
          producer !== undefined &&
          /git rev-parse (--verify )?HEAD\b/.test(producer.run) &&
          new RegExp(`\\b${output ?? ''}=`).test(producer.run)
        );
      });
      assert.ok(readsHeadHere || fromOutput, 'the summary does not write the bump parent (git rev-parse HEAD)');
    });

    it('HK-23: the release job fails when HEAD differs from the tested SHA, before it commits', () => {
      assertOrder(job(release(), 'release'), [
        ['checkout', isCheckout],
        ['compare git rev-parse HEAD with the tested SHA', isHeadCheck],
        ['git commit', (s) => /\bgit commit\b/.test(s.run)],
      ]);
    });
  });

  // The release job commits and tags the tree the build job made: the bumped package.json and the CHANGELOG with
  // Unreleased moved. The unit tests run on that tree in the build job, where no write token exists.
  describe('HK-60: build runs the unit tests on the bumped tree', () => {
    const isUnitRun = (s: Step): boolean => /\bnpm run test:unit\b/.test(s.run);
    const isChangelogMove = (s: Step): boolean => /release-changelog/.test(s.run);
    const isPackaging = (s: Step): boolean => /npm run package\b|vsce package\b/.test(s.run);

    it('HK-60: build has a step that runs npm run test:unit', () => {
      const build = job(release(), 'build');
      assert.ok(build.steps.some(isUnitRun), 'the build job runs no npm run test:unit');
    });

    it('HK-60: build runs npm run test:unit in a later step than the one that moves Unreleased in CHANGELOG.md', () => {
      const build = job(release(), 'build');
      const move = firstIndex(build.steps, isChangelogMove);
      const unit = firstIndex(build.steps, isUnitRun);
      assert.ok(move >= 0, 'the build job has no release-changelog step');
      assert.ok(unit >= 0, 'the build job runs no npm run test:unit');
      assert.ok(unit > move, `npm run test:unit (step ${unit}) does not run after release-changelog (step ${move})`);
    });

    it('HK-60: build runs npm run test:unit in a later step than npm version', () => {
      const build = job(release(), 'build');
      const bump = firstIndex(build.steps, (s) => /\bnpm version\b/.test(s.run));
      const unit = firstIndex(build.steps, isUnitRun);
      assert.ok(bump >= 0, 'the build job has no npm version step');
      assert.ok(unit >= 0, 'the build job runs no npm run test:unit');
      assert.ok(unit > bump, `npm run test:unit (step ${unit}) does not run after npm version (step ${bump})`);
    });

    it('HK-60: build runs npm run test:unit in an earlier step than packaging', () => {
      const build = job(release(), 'build');
      const unit = firstIndex(build.steps, isUnitRun);
      const pack = firstIndex(build.steps, isPackaging);
      assert.ok(unit >= 0, 'the build job runs no npm run test:unit');
      assert.ok(pack >= 0, 'the build job has no packaging step');
      assert.ok(unit < pack, `npm run test:unit (step ${unit}) does not run before packaging (step ${pack})`);
    });

    it('HK-60: build runs npm run test:unit before it uploads release-vsix and release-files', () => {
      const build = job(release(), 'build');
      const unit = firstIndex(build.steps, isUnitRun);
      assert.ok(unit >= 0, 'the build job runs no npm run test:unit');
      for (const name of ['release-vsix', 'release-files']) {
        const upload = firstIndex(build.steps, (s) => isUpload(s) && s.with.get('name') === name);
        assert.ok(upload >= 0, `the build job uploads no ${name}`);
        assert.ok(unit < upload, `npm run test:unit (step ${unit}) does not run before the ${name} upload (step ${upload})`);
      }
    });

    it('HK-60: the build step that runs npm run test:unit has no if: and no continue-on-error, so a failure stops every run', () => {
      const unit = job(release(), 'build').steps.find(isUnitRun);
      assert.ok(unit, 'the build job runs no npm run test:unit');
      assert.equal(unit.fields.get('if'), undefined, `the unit-test step has if: ${scalar(unit.fields.get('if'))}`);
      assert.equal(unit.fields.get('continue-on-error'), undefined, 'the unit-test step sets continue-on-error');
    });

    it('HK-60: only the build job runs npm run test:unit in release.yml; release and publish do not', () => {
      const workflow = release();
      for (const name of ['release', 'publish']) {
        const steps = job(workflow, name).steps.filter(isUnitRun);
        assert.deepEqual(
          steps.map((s) => s.index),
          [],
          `the ${name} job runs npm run test:unit`,
        );
      }
    });
  });

  // check-tag reads refs/remotes/origin/main and the tags, so the release job's checkout must fetch the whole history.
  describe('BH-26: the release job fetches main and the tags for check-tag', () => {
    it('BH-26: the release job checks out with fetch-depth: 0 before it runs check-tag', () => {
      const releaseJob = job(release(), 'release');
      const checkTag = firstIndex(releaseJob.steps, (s) => /release-github\.mjs\s+check-tag\b/.test(s.run));
      assert.ok(checkTag >= 0, 'the release job runs no check-tag');
      const checkouts = releaseJob.steps.filter((s) => isCheckout(s) && s.index < checkTag);
      assert.ok(checkouts.length > 0, 'the release job has no checkout before check-tag');
      for (const step of checkouts) {
        assert.equal(unquote(step.with.get('fetch-depth') ?? ''), '0', `release checkout (step ${step.index}) fetch-depth`);
      }
    });

    it('BH-26: nothing in the release job sets another fetch depth or makes the clone shallow', () => {
      const releaseJob = job(release(), 'release');
      for (const step of releaseJob.steps.filter(isCheckout)) {
        assert.equal(unquote(step.with.get('fetch-depth') ?? ''), '0', `release checkout (step ${step.index}) fetch-depth`);
      }
      const depths = releaseJob.text.split('\n').filter((line) => !line.trimStart().startsWith('#') && /\bfetch-depth\s*:/.test(line));
      assert.deepEqual(
        depths.map((line) => unquote(line.replace(/^.*\bfetch-depth\s*:/, '').replace(/\s+#.*$/, ''))),
        depths.map(() => '0'),
        `fetch-depth lines in the release job:\n${depths.join('\n')}`,
      );
      for (const step of releaseJob.steps) {
        const shallow = logicalLines(step.run).filter((line) => !line.trimStart().startsWith('#') && /\bgit\b.*\s--(depth|shallow-since|shallow-exclude|deepen)\b/.test(line));
        assert.deepEqual(shallow, [], `release step ${step.index} makes the clone shallow`);
      }
    });
  });

  describe('HK-23: the release job commits what build produced', () => {
    it('HK-23: release checks out, downloads, commits, tags, pushes and creates the GitHub Release in that order', () => {
      assertOrder(job(release(), 'release'), [
        ['checkout', isCheckout],
        ['download an artifact', isDownload],
        ['git commit', (s) => /\bgit commit\b/.test(s.run)],
        ['git tag', (s) => /\bgit tag\b/.test(s.run)],
        ['git push', (s) => /\bgit\b.*\bpush\b/.test(s.run)],
        ['the GitHub Release (release-github.mjs github-release)', (s) => callsScript(s, 'github-release')],
      ]);
    });

    it('HK-23: release runs no npm command', () => {
      for (const step of job(release(), 'release').steps) {
        assert.ok(!/(^|[\s;&|(])(npm|npx|yarn|pnpm)\s/m.test(step.run), `release step ${step.index} runs npm:\n${step.run}`);
      }
    });

    it('HK-23: release builds no .vsix of its own', () => {
      for (const step of job(release(), 'release').steps) {
        assert.ok(!/npm run package\b|vsce package\b/.test(step.run), `release step ${step.index} packages:\n${step.run}`);
      }
    });

    it('HK-23: release downloads the release-vsix artifact', () => {
      const download = job(release(), 'release').steps.find((s) => isDownload(s) && s.with.get('name') === 'release-vsix');
      assert.ok(download, 'release does not download release-vsix');
    });

    it('HK-23: release downloads the artifact that holds the bumped files', () => {
      const workflow = release();
      const filesArtifact = job(workflow, 'build')
        .steps.filter(isUpload)
        .find((s) => RELEASE_COMMIT_FILES.every((f) => artifactPaths(s).includes(f)));
      assert.ok(filesArtifact, 'build uploads no artifact with the bumped files');
      const name = filesArtifact.with.get('name');
      assert.ok(name, 'the bumped-files artifact has no name');
      const download = job(workflow, 'release').steps.find((s) => isDownload(s) && s.with.get('name') === name);
      assert.ok(download, `release does not download the ${name} artifact`);
    });

    it('HK-23: release commits exactly package.json, package-lock.json and CHANGELOG.md', () => {
      const adds: string[][] = [];
      for (const step of job(release(), 'release').steps) {
        for (const line of logicalLines(step.run)) {
          const match = /\bgit add\b(.*)$/.exec(line);
          if (match) {
            adds.push(shellWords(match[1] ?? '').filter((w) => w !== '--'));
          }
        }
      }
      assert.equal(adds.length, 1, `expected one git add, found ${adds.length}`);
      assert.deepEqual([...(adds[0] ?? [])].sort(), RELEASE_COMMIT_FILES);
    });

    it('HK-23: release never commits with -a or --all', () => {
      for (const step of job(release(), 'release').steps) {
        for (const line of logicalLines(step.run)) {
          const match = /\bgit commit\b(.*)$/.exec(line);
          if (match) {
            const words = shellWords(match[1] ?? '');
            assert.ok(
              !words.some((w) => w === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w)),
              `git commit with -a: ${line.trim()}`,
            );
          }
        }
      }
    });

    // HK-26 moved the GitHub Release into release-github.mjs, which attaches the .vsix that release-asset.json names.
    it('HK-23: the GitHub Release step runs after the downloads of release-vsix and release-files', () => {
      const releaseJob = job(release(), 'release');
      const github = releaseJob.steps.find((s) => callsScript(s, 'github-release'));
      assert.ok(github, 'release has no step that runs release-github.mjs github-release');
      for (const name of ['release-vsix', 'release-files']) {
        const download = firstIndex(releaseJob.steps, (s) => isDownload(s) && s.with.get('name') === name);
        assert.ok(download >= 0 && download < github.index, `${name} is not downloaded before the GitHub Release`);
      }
    });
  });

    // A re-run of the same workflow run ("Re-run failed jobs" or "Re-run all jobs") must finish the version that run
    // bumped to, not allocate another one. The bump reads package.json of the tested commit, which a re-run checks out
    // again, so it computes the same version as long as nothing moves HEAD before `npm version`.
    describe('HK-26: a re-run of the same run finishes the same version', () => {
      it('HK-26: the build job bumps from the package.json of the tested SHA (its checkout is ${{ github.sha }})', () => {
        const build = job(release(), 'build');
        const checkout = build.steps.find(isCheckout);
        assert.ok(checkout, 'the build job has no checkout');
        assert.equal(checkout.with.get('ref'), '${{ github.sha }}', 'build checkout ref');
        const bump = firstIndex(build.steps, (s) => /\bnpm version\b/.test(s.run));
        assert.ok(bump > checkout.index, 'the build job does not run npm version after its checkout');
      });

      it('HK-26: no build step before npm version fetches main or moves HEAD off the tested SHA', () => {
        const build = job(release(), 'build');
        const bump = firstIndex(build.steps, (s) => /\bnpm version\b/.test(s.run));
        assert.ok(bump >= 0, 'the build job runs no npm version');
        for (const step of build.steps.slice(0, bump + 1)) {
          for (const line of logicalLines(step.run)) {
            assert.ok(
              !/\bgit\b[^\n]*\b(fetch|pull|checkout|switch|reset|merge|rebase)\b/.test(line),
              `build step ${step.index} moves away from the tested commit before the bump: ${line.trim()}`,
            );
          }
        }
      });

      it('HK-26: the build job never stops on an existing tag, so a re-run of all jobs reaches the release job', () => {
        for (const step of job(release(), 'build').steps) {
          const looksUpTag = /refs\/tags\/|\bgit tag (-l|--list)\b|\bls-remote\b|\bgit rev-parse[^\n]*\bv\$/.test(step.run);
          assert.ok(!(looksUpTag && /exit\s+[1-9]/.test(step.run)), `build step ${step.index} fails when the tag exists:\n${step.run}`);
        }
      });
    });

  describe('HK-26: atomic push and retry', () => {
    it('HK-26: release.yml pushes once', () => {
      assert.equal(gitPushes(release()).length, 1, `pushes: ${JSON.stringify(gitPushes(release()))}`);
    });

    it('HK-26: the push updates main and the tag atomically', () => {
      const [push] = gitPushes(release());
      assert.ok(push, 'release.yml has no git push');
      assert.ok(push.includes('--atomic'), `push args: ${push.join(' ')}`);
      assert.ok(push.includes('origin'), `push args: ${push.join(' ')}`);
      assert.ok(push.includes('HEAD:refs/heads/main'), `push args: ${push.join(' ')}`);
      assert.ok(
        push.some((w) => /^refs\/tags\/v\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(w)),
        `push args name no refs/tags/v$VERSION: ${push.join(' ')}`,
      );
    });

    it('HK-26: no push in either workflow forces (--force, -f or a + refspec)', () => {
      for (const file of ['ci.yml', 'release.yml']) {
        for (const push of gitPushes(readWorkflow(file))) {
          for (const word of push) {
            assert.ok(
              !/^--force(-with-lease|-if-includes)?(=.*)?$/.test(word) && !/^-[a-zA-Z]*f[a-zA-Z]*$/.test(word) && !word.startsWith('+'),
              `${file}: forced push: ${push.join(' ')}`,
            );
          }
        }
      }
    });

    // HK-26 moved the tag check into release-github.mjs check-tag; the version checks may stay in the step.
    it('HK-26: before the push, one step checks the .vsix version, the package.json version and runs check-tag', () => {
      const releaseJob = job(release(), 'release');
      const push = firstIndex(releaseJob.steps, isPushStep);
      assert.ok(push >= 0, 'release has no push step');
      const check = releaseJob.steps.find(
        (s) =>
          s.index <= push &&
          /extension\/package\.json/.test(s.run) &&
          /(^|[^/])package\.json/m.test(s.run.replace(/extension\/package\.json/g, '')) &&
          callsScript(s, 'check-tag'),
      );
      assert.ok(check, 'no step before the push compares extension/package.json in the .vsix and package.json, and runs check-tag');
    });

    it('HK-26: an existing-tag guard that fails the run also checks the tag against the tested SHA', () => {
      for (const { job: j, step } of allSteps(release())) {
        const findsTag = /refs\/tags\//.test(step.run) && /rev-parse[^\n]*--verify|ls-remote/.test(step.run);
        if (findsTag && /exit\s+[1-9]/.test(step.run)) {
          assert.ok(
            readsParent(step.run) && TESTED_SHA.test(step.text),
            `${j.name} step ${step.index} stops on an existing tag without checking it: \n${step.run}`,
          );
        }
      }
    });
  });

  describe('HK-26: release-github.mjs in the workflow', () => {
    it('HK-26: the build job records the .vsix with release-github.mjs record after packaging and before uploading release-files', () => {
      assertOrder(job(release(), 'build'), [
        ['package the .vsix', (s) => /npm run package\b|vsce package\b/.test(s.run)],
        ['release-github.mjs record', (s) => callsScript(s, 'record')],
        ['upload release-files', (s) => isUpload(s) && s.with.get('name') === 'release-files'],
      ]);
    });

    it('HK-26: the build job records the .vsix into release-asset.json', () => {
      const calls = job(release(), 'build').steps.flatMap((s) => scriptCalls(s.run)).filter((c) => c.command === 'record');
      assert.equal(calls.length, 1, `record calls: ${JSON.stringify(calls)}`);
      const [vsix, record] = calls[0]?.args ?? [];
      assert.match(vsix ?? '', /\.vsix$/, `record is not given the .vsix: ${JSON.stringify(calls[0])}`);
      assert.equal(record, 'release-asset.json', `record writes elsewhere: ${JSON.stringify(calls[0])}`);
    });

    it('HK-26: the build job uploads release-asset.json in release-files', () => {
      const upload = job(release(), 'build').steps.find((s) => isUpload(s) && s.with.get('name') === 'release-files');
      assert.ok(upload, 'build uploads no release-files artifact');
      assert.ok(artifactPaths(upload).includes('release-asset.json'), `release-files paths: ${artifactPaths(upload).join(', ')}`);
    });

    describe('HK-26: the build job run after packaging', function () {
      // Each run makes a git repo and runs the build job's last steps with node.
      this.timeout(20_000);

      it("HK-26: the build job's record step writes the .vsix name and SHA-256 into release-asset.json", () => {
        const run = simulateBuildTail();
        assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
        assert.deepEqual(run.record, { name: run.vsixName, sha256: run.vsixSha256 });
      });

      it('HK-26: the build job summary prints the .vsix name and its SHA-256 digest', () => {
        const run = simulateBuildTail();
        assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
        assert.ok(run.summary.includes(run.vsixName), `the summary does not name ${run.vsixName}:\n${run.summary}`);
        assert.ok(run.summary.includes(run.vsixSha256), `the summary does not print the SHA-256 ${run.vsixSha256}:\n${run.summary}`);
      });
    });

    it('HK-26: the check step runs release-github.mjs check-tag with the version before the commit step', () => {
      const releaseJob = job(release(), 'release');
      const calls = releaseJob.steps.flatMap((s) => scriptCalls(s.run).filter((c) => c.command === 'check-tag').map((c) => ({ step: s, call: c })));
      assert.equal(calls.length, 1, `check-tag calls: ${JSON.stringify(calls.map((c) => c.call))}`);
      const [only] = calls;
      assert.ok(only);
      assert.match(only.call.args[0] ?? '', VERSION_ARGUMENT, `check-tag is not given the version: ${JSON.stringify(only.call)}`);
      const commit = firstIndex(releaseJob.steps, (s) => /\bgit commit\b/.test(s.run));
      assert.ok(commit >= 0 && only.step.index < commit, `check-tag (step ${only.step.index}) does not run before the commit (step ${commit})`);
    });

    it('HK-26: the check-tag step sets the output that skips the commit and the push', () => {
      const releaseJob = job(release(), 'release');
      const check = releaseJob.steps.find((s) => callsScript(s, 'check-tag'));
      assert.ok(check, 'release has no check-tag step');
      const id = scalar(check.fields.get('id'));
      assert.notEqual(id, '', 'the check-tag step has no id');
      const withTagged = (tagged: string): ExpressionContext => ({ sha: 'tested', outputs: new Map([[id, new Map([['tagged', tagged]])]]) });
      for (const [name, test] of [
        ['commit', (s: Step) => /\bgit commit\b/.test(s.run)],
        ['push', isPushStep],
      ] as const) {
        const step = releaseJob.steps.find(test);
        assert.ok(step, `release has no ${name} step`);
        const condition = scalar(step.fields.get('if'));
        assert.ok(!conditionHolds(condition, withTagged('true')), `the ${name} step runs when check-tag found the tag: if: ${condition}`);
        assert.ok(conditionHolds(condition, withTagged('')), `the ${name} step is skipped without a tag: if: ${condition}`);
      }
    });

    it('HK-26: the GitHub Release step runs release-github.mjs github-release with the version after the push', () => {
      const releaseJob = job(release(), 'release');
      const calls = releaseJob.steps.flatMap((s) => scriptCalls(s.run).filter((c) => c.command === 'github-release').map((c) => ({ step: s, call: c })));
      assert.equal(calls.length, 1, `github-release calls: ${JSON.stringify(calls.map((c) => c.call))}`);
      const [only] = calls;
      assert.ok(only);
      assert.match(only.call.args[0] ?? '', VERSION_ARGUMENT, `github-release is not given the version: ${JSON.stringify(only.call)}`);
      const push = firstIndex(releaseJob.steps, isPushStep);
      assert.ok(push >= 0 && only.step.index > push, `github-release (step ${only.step.index}) does not run after the push (step ${push})`);
    });

    it('HK-26: the GitHub Release step runs also when the check found the tag', () => {
      const releaseJob = job(release(), 'release');
      const github = releaseJob.steps.find((s) => callsScript(s, 'github-release'));
      assert.ok(github, 'release has no github-release step');
      const check = releaseJob.steps.find((s) => callsScript(s, 'check-tag'));
      const id = check === undefined ? 'check' : scalar(check.fields.get('id'));
      const context: ExpressionContext = { sha: 'tested', outputs: new Map([[id, new Map([['tagged', 'true']])]]) };
      assert.ok(conditionHolds(scalar(github.fields.get('if')), context), `the GitHub Release step is skipped on a re-run: if: ${scalar(github.fields.get('if'))}`);
    });

    it('HK-26: the step that runs github-release gets the token', () => {
      const github = job(release(), 'release').steps.find((s) => callsScript(s, 'github-release'));
      assert.ok(github, 'release has no github-release step');
      assert.ok(TOKEN.test(github.text), `github-release runs without the token:\n${github.text}`);
    });

    it('HK-26: the check-tag step gets no token', () => {
      const check = job(release(), 'release').steps.find((s) => callsScript(s, 'check-tag'));
      assert.ok(check, 'release has no check-tag step');
      assert.ok(!TOKEN.test(check.text), `check-tag runs with the token:\n${check.text}`);
    });

    it('HK-26: no release step runs gh release itself; release-github.mjs does', () => {
      for (const step of job(release(), 'release').steps) {
        const code = step.run
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('#'))
          .join('\n');
        assert.ok(!/\bgh\s+release\b/.test(code), `release step ${step.index} runs gh release in the shell:\n${step.run}`);
        assert.ok(!/isDraft/.test(code), `release step ${step.index} reads isDraft in the shell:\n${step.run}`);
      }
    });

    it('HK-26: no release step checks the tag in the shell; check-tag does', () => {
      for (const step of job(release(), 'release').steps.filter((s) => !isPushStep(s))) {
        const code = step.run
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('#'))
          .join('\n');
        assert.ok(!/refs\/tags\//.test(code), `release step ${step.index} reads the tag in the shell:\n${step.run}`);
      }
    });
  });

  // The release job runs for real on a fixture repo: the real release-github.mjs, a fake gh that keeps a GitHub
  // Release, and the push step against a local bare remote.
  describe('HK-26: simulated release runs', function () {
    // Each simulated run makes a git repo, a bare remote and a .vsix and runs several bash steps and the fake gh.
    this.timeout(30_000);

    /** The asset of the fake release named like the .vsix. */
    function releasedVsix(run: ReleaseRun): Buffer | undefined {
      const asset = run.release?.assets.find((a) => a.name === `${FIXTURE_NAME}-${FIXTURE_VERSION}.vsix`);
      return asset === undefined ? undefined : assetBytes(asset);
    }

    /** Fails unless the run passed and left a published release whose asset is the downloaded .vsix. */
    function assertPublishedWithVsix(run: ReleaseRun): void {
      assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
      assert.ok(run.release, `no GitHub Release after the run: ${run.ghCalls.join(' | ')}`);
      assert.equal(run.release.isDraft, false, `the GitHub Release is still a draft: ${run.ghCalls.join(' | ')}`);
      assert.ok(releasedVsix(run)?.equals(run.vsix), `the release asset is not the .vsix: ${run.ghCalls.join(' | ')}`);
    }

    /** Index of the first gh call matching `pattern`, or -1. */
    function ghIndex(run: ReleaseRun, pattern: RegExp): number {
      return run.ghCalls.findIndex((call) => pattern.test(call));
    }

    /** Fails unless the run stopped at the check-tag step with no gh call, no commit and no push. */
    function assertStoppedAtCheck(run: ReleaseRun): void {
      assert.ok(run.failedStep, `the release job went on past the check:\n${run.output}`);
      assert.ok(callsScript(run.failedStep, 'check-tag'), `the run failed at step ${run.failedStep.index}, which does not run check-tag:\n${run.output}`);
      assert.ok(!run.ranSteps.includes(run.commitIndex), `the commit step ran: steps ${run.ranSteps.join(', ')}`);
      assert.ok(!run.ranSteps.includes(run.pushIndex), `the push step ran: steps ${run.ranSteps.join(', ')}`);
      assert.deepEqual(run.ghCalls, [], `gh was called after a failed check: ${run.ghCalls.join(' | ')}`);
    }

    it("HK-26: the simulated push is the step's push with only the auth header taken out", () => {
      const push = job(release(), 'release').steps.find(isPushStep);
      assert.ok(push, 'release has no push step');
      const stripped = withoutAuthHeader(push.run);
      assert.doesNotMatch(stripped, /extraheader/i, `the auth header is still there:\n${stripped}`);
      const pushArgs = (run: string): string[][] =>
        logicalLines(run).flatMap((line) => {
          const match = /\bgit\b.*?\bpush\b(.*)$/.exec(line);
          return match && !line.trimStart().startsWith('#') ? [shellWords((match[1] ?? '').split(/[;|&]/)[0] ?? '')] : [];
        });
      assert.deepEqual(pushArgs(stripped), pushArgs(push.run), 'taking the header out changed the push arguments');
      assert.ok(pushArgs(stripped)[0]?.includes('--atomic'), `the push is not atomic:\n${stripped}`);
    });

    it('HK-26: a full run lands the release commit on main on the remote, on top of the tested commit', () => {
      const run = simulateRelease();
      assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
      assert.notEqual(run.remote.main, run.remote.mainBefore, 'main on the remote did not move');
      assert.equal(run.remote.mainParent, run.testedSha, 'main on the remote is not a commit on top of the tested commit');
    });

    it('HK-26: a full run puts tag v$VERSION on the remote, on the new main', () => {
      const run = simulateRelease();
      assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
      assert.ok(run.remote.tag, `the remote has no tag v${FIXTURE_VERSION}`);
      assert.equal(run.remote.tag, run.remote.main, `tag v${FIXTURE_VERSION} on the remote is not on the new main`);
    });

    it('HK-26: a full run ends with a published GitHub Release whose asset is the .vsix', () => {
      assertPublishedWithVsix(simulateRelease());
    });

    it('HK-26: when main on the remote moved past the tested commit, the atomic push step fails', () => {
      const run = simulateRelease({ remote: 'moved' });
      assert.equal(run.failedStep?.index, run.pushIndex, `expected the push step to fail:\n${run.output}`);
    });

    it('HK-26: when main on the remote moved past the tested commit, the remote keeps its main and gets no tag', () => {
      const run = simulateRelease({ remote: 'moved' });
      assert.equal(run.remote.main, run.remote.mainBefore, 'main on the remote changed');
      assert.equal(run.remote.tag, undefined, `the remote has tag v${FIXTURE_VERSION} although main was rejected`);
    });

    it('HK-26: when the push is rejected, gh is never called', () => {
      const run = simulateRelease({ remote: 'moved' });
      assert.deepEqual(run.ghCalls, [], `gh calls: ${run.ghCalls.join(' | ')}`);
    });

    it('HK-26: a re-run with a good tag skips the commit and the push and leaves the remote as it was', () => {
      const run = simulateRelease({ tagged: true });
      assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
      assert.ok(!run.ranSteps.includes(run.commitIndex), `the commit step ran again: steps ${run.ranSteps.join(', ')}`);
      assert.ok(!run.ranSteps.includes(run.pushIndex), `the push step ran again: steps ${run.ranSteps.join(', ')}`);
      assert.equal(run.remote.main, run.remote.mainBefore, 'main on the remote changed');
    });

    it('HK-26: a re-run after an interrupted upload (a draft with a truncated .vsix) ends with the full .vsix, published', () => {
      assertPublishedWithVsix(simulateRelease({ tagged: true, release: 'draft-truncated' }));
    });

    it('HK-26: a re-run after an interrupted upload uploads the .vsix again and downloads it back before publishing the draft', () => {
      const run = simulateRelease({ tagged: true, release: 'draft-truncated' });
      assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
      const upload = ghIndex(run, /^release upload v\S+ .*--clobber/);
      const publish = ghIndex(run, /^release edit v\S+ .*--draft=false/);
      assert.ok(upload >= 0, `no upload with --clobber: ${run.ghCalls.join(' | ')}`);
      assert.ok(publish > upload, `the draft was not published after the upload: ${run.ghCalls.join(' | ')}`);
      assert.ok(
        run.ghCalls.slice(upload + 1, publish).some((call) => /^release download\b/.test(call)),
        `the upload was not downloaded back before publishing: ${run.ghCalls.join(' | ')}`,
      );
    });

    it('HK-26: a re-run whose draft has no .vsix (stopped before the upload) uploads it and publishes the release', () => {
      assertPublishedWithVsix(simulateRelease({ tagged: true, release: 'draft-without-asset' }));
    });

    it('HK-26: a re-run whose published release has a wrong .vsix replaces it and leaves the release published', () => {
      const run = simulateRelease({ tagged: true, release: 'published-wrong' });
      assertPublishedWithVsix(run);
      assert.equal(ghIndex(run, /^release edit\b/), -1, `the published release was edited: ${run.ghCalls.join(' | ')}`);
    });

    it('HK-26: a re-run whose upload stays truncated fails and leaves the draft unpublished', () => {
      const run = simulateRelease({ tagged: true, release: 'draft-without-asset', uploadMode: 'truncate' });
      assert.ok(run.failedStep, `the run passed with a truncated asset: ${run.ghCalls.join(' | ')}`);
      assert.ok(callsScript(run.failedStep, 'github-release'), `the run failed at step ${run.failedStep.index}, not the GitHub Release:\n${run.output}`);
      assert.equal(run.release?.isDraft, true, 'the draft was published');
    });

    it("HK-26: a re-run whose tag has another CHANGELOG section than the build's stops at the check", () => {
      assertStoppedAtCheck(simulateRelease({ tagged: true, tagChangelog: `# Changelog\n\n## ${FIXTURE_VERSION}\n\n- Another fix.\n` }));
    });

    it('HK-26: a run whose .vsix does not match release-asset.json stops at the check', () => {
      assertStoppedAtCheck(simulateRelease({ recordSha256: '0'.repeat(64) }));
    });

    // An earlier attempt created the GitHub Release, then publish failed and the whole run was re-run.
    describe('HK-26: a re-run finds the GitHub Release already made', () => {
      it('HK-26: a re-run whose published release has the right .vsix creates, uploads and edits nothing', () => {
        const run = simulateRelease({ tagged: true, release: 'published' });
        assertPublishedWithVsix(run);
        assert.equal(ghIndex(run, /^release (create|upload|edit)\b/), -1, `gh calls: ${run.ghCalls.join(' | ')}`);
      });

      it('HK-26: a re-run publishes a draft with the right .vsix left by a failed earlier attempt instead of skipping it', () => {
        const run = simulateRelease({ tagged: true, release: 'draft' });
        assertPublishedWithVsix(run);
        assert.deepEqual(releaseCreates(run), [], `gh calls: ${run.ghCalls.join(' | ')}`);
        assert.ok(ghIndex(run, /^release edit v\S+ .*--draft=false/) >= 0, `the draft should be published: ${run.ghCalls.join(' | ')}`);
      });

      it('HK-26: a re-run sets the notes of a draft with wrong notes from release-notes.md before publishing it', () => {
        const run = simulateRelease({ tagged: true, release: 'draft-wrong-notes' });
        assertPublishedWithVsix(run);
        assert.equal(run.release?.notes, '- A fix.\n', `gh calls: ${run.ghCalls.join(' | ')}`);
        const notesEdit = ghIndex(run, /^release edit v\S+ .*--notes-file\b/);
        const publish = ghIndex(run, /^release edit v\S+ .*--draft=false/);
        assert.ok(notesEdit >= 0 && notesEdit < publish, `no notes edit before the publish: ${run.ghCalls.join(' | ')}`);
      });

      it('HK-26: a re-run creates the GitHub Release when the tag exists but the release does not', () => {
        const run = simulateRelease({ tagged: true, release: 'none' });
        assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
        assert.equal(releaseCreates(run).length, 1, `gh calls: ${run.ghCalls.join(' | ')}`);
      });

      it('HK-26: a first run creates the GitHub Release once', () => {
        const run = simulateRelease();
        assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
        assert.equal(releaseCreates(run).length, 1, `gh calls: ${run.ghCalls.join(' | ')}`);
      });
    });
  });

  // The release job holds the write token and commits the build job's package.json and package-lock.json as they
  // came. Only the version bump may differ from the tested commit, or a build-job step could slip in a script or a
  // dependency that nobody tested.
  describe('HK-24: the release commit changes only the version fields', function () {
    // Each simulated run makes a git repo and a .vsix and runs several bash steps.
    this.timeout(20_000);

    /** Fails unless the run stopped at a check before the commit step. */
    function assertStoppedBeforeCommit(run: ReleaseRun): void {
      assert.ok(run.commitIndex >= 0, 'release has no git commit step');
      assert.ok(run.failedStep, `the release job went on to commit and release:\n${run.output}`);
      assert.ok(
        run.failedStep.index < run.commitIndex,
        `the release job failed at step ${run.failedStep.index}, not before the commit (step ${run.commitIndex}):\n${run.output}`,
      );
    }

    it('HK-24: a step before the commit reads files of the tested commit with git', () => {
      const steps = job(release(), 'release').steps;
      const commit = firstIndex(steps, (s) => /\bgit commit\b/.test(s.run));
      assert.ok(commit >= 0, 'release has no git commit step');
      const reads = steps.some(
        (s) =>
          s.index < commit &&
          /\bgit (show|cat-file -p)\s+["']?(HEAD|\$\{?GITHUB_SHA\}?|\$\{\{\s*github\.sha\s*\}\})["']?:/.test(s.run),
      );
      assert.ok(reads, 'no step before the commit reads package.json or package-lock.json at HEAD or the tested SHA');
    });

    it('HK-24: the release checks pass when the artifact changes only the version fields and CHANGELOG.md', () => {
      const run = simulateRelease();
      assert.equal(run.failedStep, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
    });

    it('HK-24: the release job stops before the commit when package.json changes a script', () => {
      const { pkg } = fixtureFiles(FIXTURE_VERSION);
      pkg.scripts = { ...pkg.scripts, package: 'vsce package && node steal.js' };
      assertStoppedBeforeCommit(simulateRelease({ pkg }));
    });

    it('HK-24: the release job stops before the commit when package.json changes a dependency range', () => {
      const { pkg } = fixtureFiles(FIXTURE_VERSION);
      pkg.devDependencies = { ...pkg.devDependencies, typescript: '^5.5.0' };
      assertStoppedBeforeCommit(simulateRelease({ pkg }));
    });

    it('HK-24: the release job stops before the commit when package.json gains a field', () => {
      const { pkg } = fixtureFiles(FIXTURE_VERSION);
      pkg.main = './out/other.js';
      assertStoppedBeforeCommit(simulateRelease({ pkg }));
    });

    it('HK-24: the release job stops before the commit when package.json changes a unicode display name', () => {
      const { pkg } = fixtureFiles(FIXTURE_VERSION);
      pkg.displayName = 'History Keeper ✓ 任务栏';
      assertStoppedBeforeCommit(simulateRelease({ pkg }));
    });

    it("HK-24: the release job stops before the commit when package-lock.json changes a dependency's version", () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      lock.packages['node_modules/typescript'] = { version: '5.4.6', dev: true, license: 'Apache-2.0' };
      assertStoppedBeforeCommit(simulateRelease({ lock }));
    });

    it('HK-24: the release job stops before the commit when package-lock.json changes the root package beyond its version', () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      lock.packages[''] = {
        name: FIXTURE_NAME,
        version: FIXTURE_VERSION,
        devDependencies: { '@vscode/vsce': '^3.2.0', typescript: '^5.4.0', other: '^1.0.0' },
        engines: { vscode: '^1.81.0' },
      };
      assertStoppedBeforeCommit(simulateRelease({ lock }));
    });

    it('HK-24: the release job stops before the commit when package-lock.json gains a package', () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      lock.packages['node_modules/other'] = { version: '1.0.0', dev: true, license: 'MIT' };
      assertStoppedBeforeCommit(simulateRelease({ lock }));
    });
  });

  describe('HK-25: publish with the locked toolchain', () => {
    it('HK-25: publish downloads the release-vsix artifact of this run and publishes that file', () => {
      const steps = job(release(), 'publish').steps;
      const download = steps.find((s) => isDownload(s) && s.with.get('name') === 'release-vsix');
      assert.ok(download, 'publish does not download release-vsix');
      const publish = steps.find((s) => /\bvsce\b[^\n]*\bpublish\b/.test(s.run));
      assert.ok(publish, 'publish has no vsce publish step');
      assert.ok(download.index < publish.index, 'release-vsix is downloaded after the publish step');
      assert.match(publish.run, /--packagePath\s+["']?vscode-history-keeper-\$\{?VERSION\}?\.vsix\b/, `publish names no downloaded .vsix:\n${publish.run}`);
    });

    it('HK-25: publish runs npm ci --ignore-scripts on the tested SHA before publishing', () => {
      assertOrder(job(release(), 'publish'), [
        ['checkout', (s) => isCheckout(s) && s.with.get('ref') === '${{ github.sha }}'],
        ['npm ci --ignore-scripts', (s) => /\bnpm ci\b[^\n]*--ignore-scripts\b/.test(s.run)],
        ['vsce publish', (s) => /\bvsce\b[^\n]*\bpublish\b/.test(s.run)],
      ]);
    });

    // A bare `npx vsce` installs vsce from the registry when node_modules lacks it, so the lockfile pin would not hold.
    it("HK-25: publish runs the lockfile's vsce through npm exec --no or node_modules/.bin, never a bare npx", () => {
      const publish = job(release(), 'publish').steps.find((s) => /\bvsce\b[^\n]*\bpublish\b/.test(s.run));
      assert.ok(publish, 'publish has no vsce publish step');
      assert.match(
        publish.run,
        /(^|[\s;&|])(npm exec (--no|--no-yes|--yes=false) -- vsce|(\.\/)?node_modules\/\.bin\/vsce) publish\b/m,
        `vsce publish may fall back to the registry:\n${publish.run}`,
      );
    });

    it('HK-25: no publish step runs npx', () => {
      for (const step of job(release(), 'publish').steps) {
        assert.ok(!/(^|[\s;&|(])npx\s/m.test(step.run), `publish step ${step.index} runs npx:\n${step.run}`);
      }
    });

    it('HK-25: publish fetches no tool from the registry (no --yes, -y or @vscode/vsce@)', () => {
      for (const step of job(release(), 'publish').steps) {
        assert.ok(!/@vscode\/vsce@/.test(step.run), `step ${step.index}: ${step.run}`);
        assert.ok(!/\bnpx\b[^\n]*(\s--yes\b|\s-y\b|\s--package\b|\s-p\s)/.test(step.run), `step ${step.index}: ${step.run}`);
        assert.ok(!/\bnpm (install|i|add)\b/.test(step.run), `step ${step.index}: ${step.run}`);
        // npm exec is fine only when it may not install: `--no` (or its long forms) before the `--`.
        for (const line of logicalLines(step.run)) {
          const exec = /\bnpm (exec|x)\b(.*)$/.exec(line);
          if (exec) {
            const options = (exec[2] ?? '').split(/\s--(\s|$)/)[0] ?? '';
            assert.ok(/(^|\s)(--no|--no-yes|--yes=false)(\s|$)/.test(options), `step ${step.index} may install: ${line.trim()}`);
            assert.ok(!/(^|\s)(--yes(=true)?|-y|--package(=\S*)?|-p)(\s|$)/.test(options), `step ${step.index} may install: ${line.trim()}`);
          }
        }
      }
    });

    for (const file of ['ci.yml', 'release.yml']) {
      it(`HK-25: every action in ${file} is pinned to a reviewed commit SHA with its tag`, () => {
        const text = readWorkflow(file).text;
        const uses = [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)].map((m) => m[1] ?? '');
        assert.ok(uses.length > 0, `${file} uses no actions`);
        for (const value of uses) {
          if (value.startsWith('./')) {
            continue;
          }
          assert.ok(PINNED_ACTIONS.includes(value), `${file}: unreviewed action reference: ${value}`);
        }
      });
    }

    // The unit suite's 2 s timeouts hold on Node 24 and fail on Node 22, and the Docker runner takes its image from
    // ci.yml's node-version: one Node line for CI, the release and local runs.
    for (const file of ['ci.yml', 'release.yml']) {
      it(`every setup-node step in ${file} installs Node ${CI_NODE_VERSION}`, () => {
        const setups = allSteps(readWorkflow(file)).filter(({ step }) => step.uses?.trim().startsWith('actions/setup-node@') ?? false);
        assert.ok(setups.length > 0, `${file} has no setup-node step`);
        for (const { job: j, step } of setups) {
          assert.equal(unquote(step.with.get('node-version') ?? ''), CI_NODE_VERSION, `${file}, job ${j.name}, step ${step.index}: node-version`);
        }
      });
    }
  });

  // The build job bumps both version fields of package-lock.json, and the release job commits the file. The check
  // step makes sure both equal $VERSION before anything is committed or tagged.
  describe('HK-27 (63a7ee6): the release checks both lockfile version fields', function () {
    // Each simulated run makes a git repo and a .vsix and runs several bash steps.
    this.timeout(30_000);

    /** Fails unless the run stopped at the check step, before the commit, with no gh call and the remote unchanged. */
    function assertStoppedAtVersionCheck(run: ReleaseRun): void {
      assert.ok(run.failedStep, `the release job went on past the check:\n${run.output}`);
      assert.ok(callsScript(run.failedStep, 'check-tag'), `the run failed at step ${run.failedStep.index}, not the check step:\n${run.output}`);
      assert.ok(!run.ranSteps.includes(run.commitIndex), `the commit step ran: steps ${run.ranSteps.join(', ')}`);
      assert.ok(!run.ranSteps.includes(run.pushIndex), `the push step ran: steps ${run.ranSteps.join(', ')}`);
      assert.deepEqual(run.ghCalls, [], `gh was called: ${run.ghCalls.join(' | ')}`);
      assert.equal(run.remote.main, run.remote.mainBefore, 'main on the remote changed');
      assert.equal(run.remote.tag, undefined, `the remote has tag v${FIXTURE_VERSION}`);
    }

    /** The bumped lockfile with `version` as packages[""].version, or with none when it is undefined. */
    function lockWithRootVersion(version: string | undefined): FixtureLock {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      const rootPackage = lock.packages[''];
      assert.ok(rootPackage, 'the fixture lockfile has no root package');
      if (version === undefined) {
        delete rootPackage.version;
      } else {
        rootPackage.version = version;
      }
      return lock;
    }

    it('HK-27 (63a7ee6): the release job stops at the check when the lockfile version is still the old one', () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      lock.version = '0.3.1';
      assertStoppedAtVersionCheck(simulateRelease({ lock }));
    });

    it('HK-27 (63a7ee6): the release job stops at the check when the lockfile\'s packages[""].version is still the old one', () => {
      assertStoppedAtVersionCheck(simulateRelease({ lock: lockWithRootVersion('0.3.1') }));
    });

    it('HK-27 (63a7ee6): the release job stops at the check when the lockfile has no top-level version', () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      delete lock.version;
      assertStoppedAtVersionCheck(simulateRelease({ lock }));
    });

    it('HK-27 (63a7ee6): the release job stops at the check when the lockfile\'s root package has no version', () => {
      assertStoppedAtVersionCheck(simulateRelease({ lock: lockWithRootVersion(undefined) }));
    });

    it('HK-27 (63a7ee6): the release job stops at the check when the lockfile version is a later one than $VERSION', () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      lock.version = '0.4.1';
      assertStoppedAtVersionCheck(simulateRelease({ lock }));
    });

    it('HK-27 (63a7ee6): a stale lockfile version stops the job with a message that names package-lock.json and its version field', () => {
      const { lock } = fixtureFiles(FIXTURE_VERSION);
      lock.version = '0.3.1';
      const run = simulateRelease({ lock });
      assert.ok(run.failedStep, `the release job went on past the check:\n${run.output}`);
      assert.match(run.output, /package-lock\.json/, `the message does not name package-lock.json:\n${run.output}`);
      assert.match(run.output, /\bversion\b/, `the message does not name the version field:\n${run.output}`);
    });

    it('HK-27 (63a7ee6): a stale packages[""].version stops the job with a message that names that field', () => {
      const run = simulateRelease({ lock: lockWithRootVersion('0.3.1') });
      assert.ok(run.failedStep, `the release job went on past the check:\n${run.output}`);
      assert.match(run.output, /package-lock\.json/, `the message does not name package-lock.json:\n${run.output}`);
      assert.match(run.output, /packages\[\s*(""|'')\s*\]|root package/i, `the message does not name packages[""].version:\n${run.output}`);
    });

    // On a re-run the commit and push steps are skipped, so the lockfile check must not live in a step that a found
    // tag skips: otherwise github-release would publish a tag whose lockfile holds a stale version.
    it('HK-27 (63a7ee6): a re-run whose tag holds a stale lockfile version stops at the check, before github-release', () => {
      const run = simulateRelease({ tagged: true, lock: lockWithRootVersion('0.3.1') });
      assert.ok(run.failedStep, `the release job went on past the check:\n${run.output}`);
      assert.ok(callsScript(run.failedStep, 'check-tag'), `the run failed at step ${run.failedStep.index}, not the check step:\n${run.output}`);
      assert.match(run.output, /package-lock\.json/, `the check step failed, but not over the lockfile:\n${run.output}`);
      assert.deepEqual(run.ghCalls, [], `gh was called: ${run.ghCalls.join(' | ')}`);
      assert.equal(run.release, null, 'a GitHub Release was made');
      assert.equal(run.remote.main, run.remote.mainBefore, 'main on the remote changed');
    });
  });

  // One .vsix goes from the build to both consumers: the release job (GitHub Release) and the publish job
  // (Marketplace). Both check it against release-asset.json, by name and SHA-256, with release-github.mjs verify.
  describe('HK-30 (63a7ee6): one recorded .vsix for both consumers', () => {
    /** The expression of the build job's version output. */
    const BUMP_VERSION = /^\$\{\{\s*steps\.bump\.outputs\.version\s*\}\}$/;
    /** The expression of the version output in the jobs after the build. */
    const BUILD_VERSION = /^\$\{\{\s*needs\.build\.outputs\.version\s*\}\}$/;

    /** The steps of a job that run release-github.mjs verify, with their calls. */
    function verifyCalls(j: Job): Array<{ step: Step; call: ScriptCall }> {
      return j.steps.flatMap((step) => scriptCalls(step.run).filter((c) => c.command === 'verify').map((call) => ({ step, call })));
    }

    /** Where a version argument of a step comes from: the expression of $VERSION in the step or job env, or the argument. */
    function versionSource(j: Job, step: Step, arg: string): string {
      if (/^\$\{?VERSION\}?$/.test(arg)) {
        return step.env.get('VERSION') ?? j.env.get('VERSION') ?? '';
      }
      return arg;
    }

    /** The name of this repo's package.json, which verify puts in front of -<version>.vsix. */
    function packageName(): string {
      const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { name?: unknown };
      assert.equal(typeof pkg.name, 'string', 'package.json has no name');
      return String(pkg.name);
    }

    it('HK-30 (63a7ee6): the build uploads release-vsix as exactly <name>-${{ steps.bump.outputs.version }}.vsix, no wildcard', () => {
      const upload = job(release(), 'build').steps.find((s) => isUpload(s) && s.with.get('name') === 'release-vsix');
      assert.ok(upload, 'build uploads no release-vsix artifact');
      const paths = artifactPaths(upload);
      assert.equal(paths.length, 1, `release-vsix paths: ${paths.join(', ')}`);
      const [only = ''] = paths;
      assert.ok(!/[*?[]/.test(only), `release-vsix uploads a wildcard: ${only}`);
      const prefix = `${packageName()}-`;
      assert.ok(only.startsWith(prefix) && only.endsWith('.vsix'), `release-vsix path is not ${prefix}<version>.vsix: ${only}`);
      assert.match(only.slice(prefix.length, -'.vsix'.length), BUMP_VERSION, `release-vsix path is not named after the bumped version: ${only}`);
    });

    it('HK-30 (63a7ee6): the release job runs release-github.mjs verify "$VERSION" before it reads the .vsix with unzip', () => {
      const releaseJob = job(release(), 'release');
      const check = releaseJob.steps.find((s) => callsScript(s, 'check-tag'));
      assert.ok(check, 'release has no check step');
      const [first] = verifyCalls(releaseJob);
      assert.ok(first, 'the release job runs no release-github.mjs verify');
      assert.match(first.call.args[0] ?? '', VERSION_ARGUMENT, `verify is not given the version: ${JSON.stringify(first.call)}`);
      assert.ok(first.call.args.length === 1 || first.call.args[1] === 'release-asset.json', `verify reads another record: ${JSON.stringify(first.call)}`);
      const unzipLine = (s: Step): number => logicalLines(s.run).findIndex((line) => !line.trimStart().startsWith('#') && /\bunzip\b/.test(line));
      const verifyLine = (s: Step): number => logicalLines(s.run).findIndex((line) => scriptCalls(line).some((c) => c.command === 'verify'));
      assert.ok(unzipLine(check) >= 0, `the check step does not read the .vsix with unzip:\n${check.run}`);
      assert.ok(
        first.step.index < check.index || (first.step.index === check.index && verifyLine(check) < unzipLine(check)),
        `verify (step ${first.step.index}) does not run before unzip in the check step (step ${check.index})`,
      );
    });

    it('HK-30 (63a7ee6): the publish job downloads release-files into a release-files folder', () => {
      const download = job(release(), 'publish').steps.find((s) => isDownload(s) && s.with.get('name') === 'release-files');
      assert.ok(download, 'publish does not download release-files');
      assert.equal((download.with.get('path') ?? '').replace(/^\.\//, '').replace(/\/$/, ''), 'release-files', `release-files lands in: ${download.with.get('path') ?? '.'}`);
    });

    it('HK-30 (63a7ee6): the publish job runs verify "$VERSION" release-files/release-asset.json after both downloads and before vsce publish', () => {
      const publishJob = job(release(), 'publish');
      const calls = verifyCalls(publishJob);
      assert.equal(calls.length, 1, `verify calls in publish: ${JSON.stringify(calls.map((c) => c.call))}`);
      const [only] = calls;
      assert.ok(only);
      assert.match(only.call.args[0] ?? '', VERSION_ARGUMENT, `verify is not given the version: ${JSON.stringify(only.call)}`);
      assert.equal(only.call.args[1], 'release-files/release-asset.json', `verify reads another record: ${JSON.stringify(only.call)}`);
      const downloads = publishJob.steps.filter((s) => isDownload(s) && ['release-vsix', 'release-files'].includes(s.with.get('name') ?? ''));
      assert.equal(downloads.length, 2, `publish downloads: ${downloads.map((s) => s.with.get('name')).join(', ')}`);
      const publish = firstIndex(publishJob.steps, (s) => /\bvsce\b[^\n]*\bpublish\b/.test(s.run));
      assert.ok(publish >= 0, 'publish has no vsce publish step');
      for (const download of downloads) {
        assert.ok(download.index < only.step.index, `verify (step ${only.step.index}) runs before the download of ${download.with.get('name') ?? ''} (step ${download.index})`);
      }
      assert.ok(only.step.index < publish, `verify (step ${only.step.index}) does not run before vsce publish (step ${publish})`);
    });

    it('HK-30 (63a7ee6): vsce publish takes --packagePath <name>-$VERSION.vsix with the same version verify checks', () => {
      const publishJob = job(release(), 'publish');
      const publish = publishJob.steps.find((s) => /\bvsce\b[^\n]*\bpublish\b/.test(s.run));
      assert.ok(publish, 'publish has no vsce publish step');
      const [only] = verifyCalls(publishJob);
      assert.ok(only, 'the publish job runs no release-github.mjs verify');
      const words = shellWords(logicalLines(publish.run).find((line) => /\bvsce\b[^\n]*\bpublish\b/.test(line)) ?? '');
      const packagePath = words[words.indexOf('--packagePath') + 1] ?? '';
      const match = new RegExp(`^${packageName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\$\\{?VERSION\\}?)\\.vsix$`).exec(packagePath);
      const versionArg = match?.[1];
      assert.ok(versionArg, `--packagePath is not ${packageName()}-$VERSION.vsix: ${packagePath}`);
      const published = versionSource(publishJob, publish, versionArg);
      const verified = versionSource(publishJob, only.step, only.call.args[0] ?? '');
      assert.match(published, BUILD_VERSION, `vsce publish takes its version from ${published || 'nothing'}`);
      assert.match(verified, BUILD_VERSION, `verify takes its version from ${verified || 'nothing'}`);
    });

    describe('HK-30 (63a7ee6): simulated runs with two .vsix files or a wrong digest', function () {
      // Each simulated run makes a git repo and a .vsix and runs several bash steps.
      this.timeout(30_000);

      it('HK-30 (63a7ee6): a simulated release with a second .vsix next to the recorded one stops before the commit with no gh call', () => {
        const run = simulateRelease({ extraVsix: true });
        assert.ok(run.failedStep, `the release job went on with two .vsix files:\n${run.output}`);
        assert.ok(run.failedStep.index < run.commitIndex, `the release job failed at step ${run.failedStep.index}, not before the commit (step ${run.commitIndex}):\n${run.output}`);
        assert.deepEqual(run.ghCalls, [], `gh was called: ${run.ghCalls.join(' | ')}`);
        assert.equal(run.remote.main, run.remote.mainBefore, 'main on the remote changed');
      });

      it('HK-30 (63a7ee6): a simulated publish job with a second .vsix next to the recorded one stops before vsce publish', () => {
        const run = simulatePublish({ extraVsix: true });
        assert.ok(run.failedStep, `the publish job went on with two .vsix files:\n${run.output}`);
        assert.deepEqual(vsceCalls(run), [], `vsce ran: ${JSON.stringify(vsceCalls(run))}`);
      });

      it('HK-30 (63a7ee6): a simulated publish job whose .vsix does not match the recorded SHA-256 stops before vsce publish', () => {
        const run = simulatePublish({ recordSha256: '0'.repeat(64) });
        assert.ok(run.failedStep, `the publish job went on with a wrong digest:\n${run.output}`);
        assert.deepEqual(vsceCalls(run), [], `vsce ran: ${JSON.stringify(vsceCalls(run))}`);
      });

      it('HK-30 (63a7ee6): a simulated publish job with one recorded .vsix runs verify, then vsce publish with that .vsix', () => {
        const publishJob = job(release(), 'publish');
        const run = simulatePublish();
        assert.equal(run.failedStep?.index, undefined, `step ${run.failedStep?.index} failed:\n${run.output}`);
        const verifyStep = verifyCalls(publishJob)[0]?.step.index;
        assert.ok(verifyStep !== undefined && run.ranSteps.includes(verifyStep), `verify did not run: steps ${run.ranSteps.join(', ')}`);
        const [vsce] = vsceCalls(run);
        assert.ok(vsce, `vsce publish never ran: ${JSON.stringify(run.npmCalls)}`);
        assert.equal(vsce[vsce.indexOf('--packagePath') + 1], run.vsixName, `vsce publish: ${vsce.join(' ')}`);
      });
    });
  });

  // A re-run that can't download the asset of an existing release must not replace it.
  describe('HK-26 (63a7ee6): a failed download in a simulated re-run', function () {
    // The script waits about 3 s between its download attempts.
    this.timeout(30_000);

    it('HK-26 (63a7ee6): a re-run whose published release has the right .vsix fails at the GitHub Release step, uploads nothing and keeps the asset, when every download fails', () => {
      const run = simulateRelease({ tagged: true, release: 'published', downloadFailures: -1 });
      assert.ok(run.failedStep, `the run passed although no download worked: ${run.ghCalls.join(' | ')}`);
      assert.ok(callsScript(run.failedStep, 'github-release'), `the run failed at step ${run.failedStep.index}, not the GitHub Release:\n${run.output}`);
      assert.deepEqual(
        run.ghCalls.filter((call) => /^release upload\b/.test(call)),
        [],
        `the asset was uploaded again: ${run.ghCalls.join(' | ')}`,
      );
      const asset = run.release?.assets.find((a) => a.name === `${FIXTURE_NAME}-${FIXTURE_VERSION}.vsix`);
      assert.ok(asset && assetBytes(asset).equals(run.vsix), 'the release asset changed');
      assert.equal(run.release?.isDraft, false, 'the release is no longer published');
    });
  });

  describe('HK-24: least privilege', () => {
    it('HK-24: ci.yml and release.yml set top-level permissions to contents: read only', () => {
      for (const file of ['ci.yml', 'release.yml']) {
        const permissions = readWorkflow(file).permissions;
        assert.deepEqual(permissions ? Object.fromEntries(permissions) : undefined, { contents: 'read' }, file);
      }
    });

    it('HK-24: the build job, which runs the dry run, has contents: read only', () => {
      const permissions = job(release(), 'build').permissions;
      assert.deepEqual(permissions ? Object.fromEntries(permissions) : undefined, { contents: 'read' });
    });

    it('HK-24: the job that packages the .vsix has no write access', () => {
      for (const j of release().jobs.values()) {
        if (j.steps.some((s) => /npm run package\b|vsce package\b|\bnpm version\b/.test(s.run))) {
          const values = [...(j.permissions?.values() ?? [])];
          assert.ok(j.permissions !== undefined && !values.some((v) => /write/.test(v)), `${j.name} packages with ${JSON.stringify(Object.fromEntries(j.permissions ?? []))}`);
        }
      }
    });

    it('HK-24: only the release job has contents: write', () => {
      for (const j of release().jobs.values()) {
        const contents = j.permissions?.get('contents') ?? j.permissions?.get('*');
        if (j.name === 'release') {
          assert.equal(contents, 'write');
        } else {
          assert.ok(contents !== 'write' && contents !== 'write-all', `${j.name} has contents: ${contents}`);
        }
      }
    });

    it('HK-24: publish has contents: read and id-token: write only', () => {
      const permissions = job(release(), 'publish').permissions;
      assert.deepEqual(permissions ? Object.fromEntries(permissions) : undefined, { contents: 'read', 'id-token': 'write' });
    });

    for (const file of ['ci.yml', 'release.yml']) {
      it(`HK-24: every checkout in ${file} sets persist-credentials: false`, () => {
        const checkouts = allSteps(readWorkflow(file)).filter(({ step }) => isCheckout(step));
        assert.ok(checkouts.length > 0, `${file} has no checkout`);
        for (const { job: j, step } of checkouts) {
          assert.equal(step.with.get('persist-credentials'), 'false', `${file}: checkout in ${j.name} (step ${step.index})`);
        }
      });
    }

    // HK-26: the GitHub Release step runs release-github.mjs github-release, which calls gh.
    it('HK-24: the token appears only in the push step and the GitHub Release step', () => {
      for (const file of ['ci.yml', 'release.yml']) {
        const workflow = readWorkflow(file);
        const topEnv = workflow.fields.get('env');
        assert.ok(!TOKEN.test(topEnv?.body.join('\n') ?? '') && !TOKEN.test(topEnv?.inline ?? ''), `${file}: token in the workflow env`);
        for (const j of workflow.jobs.values()) {
          const jobEnv = j.fields.get('env');
          assert.ok(!TOKEN.test(jobEnv?.body.join('\n') ?? ''), `${file}: token in the ${j.name} job env`);
        }
        for (const { job: j, step } of allSteps(workflow)) {
          if (TOKEN.test(step.text)) {
            assert.ok(
              isPushStep(step) || callsScript(step, 'github-release'),
              `${file}: ${j.name} step ${step.index} holds the token but neither pushes nor creates the release:\n${step.text}`,
            );
          }
        }
      }
    });

    it('HK-24: the push step and the GitHub Release step get the token they need', () => {
      const steps = job(release(), 'release').steps;
      const push = steps.find((s) => /\bgit\b.*\bpush\b/.test(s.run));
      const github = steps.find((s) => callsScript(s, 'github-release'));
      assert.ok(push && TOKEN.test(push.text), 'the push step has no token (checkouts keep no credentials)');
      assert.ok(github && TOKEN.test(github.text), 'the GitHub Release step has no token');
    });
  });
});

describe('ci.yml', () => {
  const ci = (): Workflow => readWorkflow('ci.yml');

  describe('HK-29: identity check output', () => {
    /** The command that lists email addresses in tracked files, as the identity check runs it. */
    function emailScanCommand(): string {
      for (const { step } of allSteps(ci())) {
        for (const line of logicalLines(step.run)) {
          if (/\bgit grep\b/.test(line)) {
            const assigned = /^\s*[A-Za-z_][A-Za-z0-9_]*=\$\((.*)\)\s*$/.exec(line);
            return (assigned?.[1] ?? line).trim();
          }
        }
      }
      assert.fail('ci.yml has no git grep email scan');
    }

    /** Runs the scan in a throwaway git repo holding `files`, returns its output. */
    function runScan(files: Record<string, string>): string {
      const repo = mkdtempSync(path.join(tmpdir(), 'history-keeper-identity-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: repo });
        for (const [name, content] of Object.entries(files)) {
          writeFileSync(path.join(repo, name), content);
        }
        execFileSync('git', ['add', '.'], { cwd: repo });
        return execFileSync('bash', ['-c', emailScanCommand()], { cwd: repo, encoding: 'utf8' });
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }

    // Joined at run time: written out whole, the address would make the scan flag this file.
    const SAMPLE_ADDRESS = ['someone', 'example.org'].join('@');

    it('HK-29: the email scan prints file and line of a match', () => {
      const output = runScan({ 'notes.txt': `first line\ncontact: ${SAMPLE_ADDRESS}\n` });
      assert.match(output, /^notes\.txt:2\s*$/m);
    });

    it('HK-29: the email scan never prints the matched address', () => {
      const output = runScan({ 'notes.txt': `first line\ncontact: ${SAMPLE_ADDRESS}\n` });
      assert.ok(!output.includes('example.org'), `scan output leaks the address: ${JSON.stringify(output)}`);
      assert.ok(!output.includes('someone'), `scan output leaks the address: ${JSON.stringify(output)}`);
    });

    it('HK-29: the email scan finds no address in the tracked files of this repo', () => {
      const output = execFileSync('bash', ['-c', emailScanCommand()], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(output.trim(), '', `tracked files hold an address at: ${output}`);
    });

    it('HK-29: the email scan still skips package-lock.json', () => {
      const output = runScan({ 'package-lock.json': `{ "maintainer": "${['registry', 'example.net'].join('@')}" }\n`, 'ok.txt': 'nothing here\n' });
      assert.ok(!output.includes('package-lock.json'), `scan flags the lockfile: ${JSON.stringify(output)}`);
    });
  });

  describe('HK-27: integration tests on stable and 1.81.0', () => {
    /** The `strategy` mapping of a job. */
    function strategyOf(j: Job): Map<string, Entry> {
      return toMap(mappingEntries(j.fields.get('strategy')?.body ?? []));
    }

    /**
     * The `strategy.matrix` combinations of a job, as GitHub builds them: the listed keys crossed, then each `include`
     * row merged into every original combination it doesn't contradict, or added as a combination of its own.
     */
    function matrixRows(j: Job): Array<Map<string, string>> {
      const matrix = mappingEntries(strategyOf(j).get('matrix')?.body ?? []);
      const listed = matrix.filter((e) => e.key !== 'include' && e.key !== 'exclude');
      let original: Array<Map<string, string>> = listed.length > 0 ? [new Map()] : [];
      for (const entry of listed) {
        original = original.flatMap((row) => plainList(entry).map((value) => new Map([...row, [entry.key, value]])));
      }
      const originalKeys = new Set(listed.map((e) => e.key));
      const added: Array<Map<string, string>> = [];
      for (const item of sequenceItems(matrix.find((e) => e.key === 'include')?.body ?? [])) {
        const extra = new Map(mappingEntries(item).map((e) => [e.key, scalar(e)] as const));
        const fits = original.filter((row) => [...extra].every(([key, value]) => !originalKeys.has(key) || row.get(key) === value));
        for (const row of fits) {
          for (const [key, value] of extra) {
            row.set(key, value);
          }
        }
        if (fits.length === 0) {
          added.push(extra);
        }
      }
      return [...original, ...added];
    }

    const MATRIX_REF = /\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g;

    /** `text` with every `${{ matrix.<key> }}` replaced by the row's value; a key the row lacks is empty. */
    function withMatrix(text: string, row: ReadonlyMap<string, string>): string {
      return text.replace(MATRIX_REF, (_whole, key: string) => row.get(key) ?? '');
    }

    /** True when `text` holds a `${{ matrix.<key> }}`. */
    function usesMatrix(text: string): boolean {
      // A fresh copy: the global MATRIX_REF keeps lastIndex between test() calls.
      return new RegExp(MATRIX_REF.source).test(text);
    }

    /** `text` with every `$NAME` and `${NAME}` in `env` replaced by its value; other variables stay as written. */
    function withEnv(text: string, env: ReadonlyMap<string, string>): string {
      return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, a?: string, b?: string) => env.get(a ?? b ?? '') ?? whole);
    }

    /** A `node scripts/ci-integration.mjs <args>` call; group 1 is the rest of the line. */
    const CI_SCRIPT_CALL = /\bnode\s+["']?(?:\.\/)?scripts\/ci-integration\.mjs["']?(?=\s|$)(.*)$/;

    /** The value of `--<name> <v>` or `--<name>=<v>` in `args`, or undefined. */
    function optionValue(args: readonly string[], name: string): string | undefined {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? '';
        if (arg === `--${name}`) {
          return args[i + 1];
        }
        if (arg.startsWith(`--${name}=`)) {
          return arg.slice(name.length + 3);
        }
      }
      return undefined;
    }

    /** One integration run: the VS Code version it targets, its command line and where it is. */
    interface IntegrationRun {
      version: string;
      /** The command line with env vars and the matrix row filled in. */
      line: string;
      /** The arguments after `scripts/ci-integration.mjs`, quotes removed. */
      args: string[];
      /** True when the run comes from a matrix row. */
      fromMatrix: boolean;
      /** The matrix row the run comes from; empty outside a matrix. */
      row: Map<string, string>;
      job: Job;
      step: Step;
    }

    /** Every `node scripts/ci-integration.mjs` call in ci.yml, expanded over the job's matrix rows and env vars. */
    function integrationRuns(): IntegrationRun[] {
      const runs: IntegrationRun[] = [];
      for (const { job: j, step } of allSteps(ci())) {
        const env = new Map([...j.env, ...step.env]);
        for (const raw of logicalLines(step.run)) {
          if (raw.trimStart().startsWith('#') || !CI_SCRIPT_CALL.test(raw)) {
            continue;
          }
          const fromMatrix = [raw, ...env.values()].some(usesMatrix);
          for (const row of fromMatrix ? matrixRows(j) : [new Map<string, string>()]) {
            const rowEnv = new Map([...env].map(([key, value]) => [key, withMatrix(value, row)] as const));
            const line = withEnv(withMatrix(raw, row), rowEnv);
            const args = shellWords((CI_SCRIPT_CALL.exec(line)?.[1] ?? '').split(/[;|&]/)[0] ?? '');
            const version = optionValue(args, 'code-version') ?? 'stable';
            runs.push({ version, line, args, fromMatrix, row, job: j, step });
          }
        }
      }
      return runs;
    }

    /** The runs on stable and on 1.81.0, or a failed assertion when one is missing. */
    function requiredRuns(): IntegrationRun[] {
      const runs = integrationRuns();
      return ['stable', '1.81.0'].map((version) => {
        const run = runs.find((r) => r.version === version);
        assert.ok(run, `no integration run on ${version}; runs: ${runs.map((r) => r.version).join(', ')}`);
        return run;
      });
    }

    it('HK-27: ci.yml runs the integration tests on stable and on 1.81.0', () => {
      const versions = new Set(integrationRuns().map((r) => r.version));
      assert.ok(versions.has('stable'), `versions: ${[...versions].join(', ')}`);
      assert.ok(versions.has('1.81.0'), `versions: ${[...versions].join(', ')}`);
    });

    /** A run's job-level and step-level `continue-on-error`, with its matrix row filled in. */
    function continueOnError(run: IntegrationRun): { job: string; step: string } {
      return {
        job: withMatrix(scalar(run.job.fields.get('continue-on-error')), run.row),
        step: withMatrix(scalar(run.step.fields.get('continue-on-error')), run.row),
      };
    }

    /**
     * Whether a step with this `if:` runs in the given matrix row, after earlier steps passed or one failed. Knows
     * `failure()`, `success()`, `always()`, `matrix.<key>`, `true`, `false`, `!` and `&&`; anything else fails the test.
     */
    function stepRuns(condition: string, row: ReadonlyMap<string, string>, failed: boolean): boolean {
      const expression = (condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim() || 'success()')
        .replace(/\bfailure\(\)/g, String(failed))
        .replace(/\bsuccess\(\)/g, String(!failed))
        .replace(/\balways\(\)/g, 'true')
        .replace(/\bmatrix\.([\w-]+)/g, (_whole, key: string) => row.get(key) ?? 'false');
      const terms = expression.split('&&').map((t) => t.trim());
      return terms.every((term) => {
        const negated = term.startsWith('!');
        const value = negated ? term.slice(1).trim() : term;
        assert.ok(value === 'true' || value === 'false', `unsupported if: expression ${condition} (term ${term})`);
        return (value === 'true') !== negated;
      });
    }

    /** The steps after the run's own step in its job that print a `::warning` when that step failed. */
    function warningsOnFailure(run: IntegrationRun): string[] {
      const env = (step: Step) => new Map([...run.job.env, ...step.env].map(([k, v]) => [k, withMatrix(v, run.row)] as const));
      return run.job.steps
        .filter((step) => step.index > run.step.index && stepRuns(scalar(step.fields.get('if')), run.row, true))
        .map((step) => withEnv(withMatrix(step.run, run.row), env(step)))
        .filter((text) => text.includes('::warning'));
    }

    it('HK-27: the stable integration run never continues on error, at job or step level', () => {
      const stable = requiredRuns().find((r) => r.version === 'stable');
      assert.ok(stable);
      const { job: atJob, step: atStep } = continueOnError(stable);
      assert.ok(atJob === '' || atJob === 'false', `stable run: job continue-on-error: ${atJob}`);
      assert.ok(atStep === '' || atStep === 'false', `stable run: step continue-on-error: ${atStep}`);
    });

    it('HK-27: only the 1.81.0 integration run continues on error, set at job level from a matrix field', () => {
      for (const run of integrationRuns()) {
        const raw = scalar(run.job.fields.get('continue-on-error'));
        const { job: atJob, step: atStep } = continueOnError(run);
        assert.ok(atStep === '' || atStep === 'false', `${run.version} run: step continue-on-error: ${atStep}`);
        assert.equal(atJob === 'true', run.version === '1.81.0', `${run.version} run: job continue-on-error: ${atJob || 'not set'}`);
        if (run.version === '1.81.0') {
          assert.ok(run.fromMatrix && usesMatrix(raw), `1.81.0 run: continue-on-error must come from the matrix row, got ${raw}`);
        }
      }
    });

    it('HK-27: a failed 1.81.0 run leaves a warning that names its job and points at the local 1.81.0 run', () => {
      const old = requiredRuns().find((r) => r.version === '1.81.0');
      assert.ok(old);
      const warnings = warningsOnFailure(old);
      assert.ok(warnings.length > 0, 'no step after the 1.81.0 integration step prints a ::warning when it failed');
      const named = warnings.filter((w) => w.includes('integration (1.81.0)') && w.includes('npm run test:integration -- --code-version 1.81.0'));
      assert.ok(named.length > 0, `the warning must name integration (1.81.0) and the local command: ${warnings.join('\n')}`);
    });

    it('HK-27: the warning step stays quiet when the 1.81.0 run passed, and never runs for stable', () => {
      const runs = requiredRuns();
      for (const run of runs) {
        for (const step of run.job.steps.filter((s) => s.index > run.step.index && s.run.includes('::warning'))) {
          const condition = scalar(step.fields.get('if'));
          assert.equal(stepRuns(condition, run.row, false), false, `${run.version} run: warning step ${step.index} runs after a pass`);
          if (run.version === 'stable') {
            assert.equal(stepRuns(condition, run.row, true), false, `stable run: warning step ${step.index} runs after a failure`);
          }
        }
      }
    });

    it('HK-27: a matrix that runs the integration tests sets fail-fast: false, so one version failing shows the other', () => {
      for (const run of requiredRuns().filter((r) => r.fromMatrix)) {
        assert.equal(scalar(strategyOf(run.job).get('fail-fast')), 'false', `${run.job.name}: strategy.fail-fast`);
      }
    });

    it('HK-27: neither integration run is skipped by a step or job if:', () => {
      for (const run of requiredRuns()) {
        for (const [where, entry] of [
          ['job', run.job.fields.get('if')],
          ['step', run.step.fields.get('if')],
        ] as const) {
          assert.equal(scalar(entry), '', `${run.version} run: ${where} if: ${scalar(entry)}`);
        }
      }
    });

    // vscode-test runs every config of .vscode-test.mjs (multi, single, empty) unless an option narrows it.
    it('HK-27: every integration run runs every test config: no --label, --config or test filter', () => {
      const narrowing = /^(--label|-l|--config|--grep|-g|--fgrep|-f|--invert|-i|--dry-run|--list-configuration)(=.*)?$/;
      for (const run of requiredRuns()) {
        const found = run.args.filter((a) => narrowing.test(a));
        assert.deepEqual(found, [], `${run.version} run narrows the configs: ${run.line.trim()}`);
      }
    });

    describe('HK-30: integration runs through scripts/ci-integration.mjs', () => {
      /**
       * The default per-attempt limit, as the script's usage comment gives it (`--time-limit-seconds ... default <n>`).
       * Fails unless the script's `DEFAULT_TIME_LIMIT_SECONDS` constant holds the same number.
       */
      function scriptDefaultLimitSeconds(): number {
        assertCiScriptExists();
        const text = readFileSync(CI_INTEGRATION_SCRIPT, 'utf8');
        const match = /--time-limit-seconds\b[^\n]*?\bdefault(?:s to)?:?\s*(\d+)/i.exec(text);
        assert.ok(match, 'the usage comment of ci-integration.mjs must give the default of --time-limit-seconds, like "default 900"');
        const seconds = Number(match[1]);
        assert.ok(Number.isInteger(seconds) && seconds > 0, `default time limit: ${match[1]}`);
        const constant = /\bDEFAULT_TIME_LIMIT_SECONDS\s*=\s*(\d+)/.exec(text);
        assert.ok(constant, 'ci-integration.mjs must set its default limit in DEFAULT_TIME_LIMIT_SECONDS = <n>');
        assert.equal(Number(constant[1]), seconds, 'the usage comment and DEFAULT_TIME_LIMIT_SECONDS give different default time limits');
        return seconds;
      }

      it('HK-30: ci.yml runs the integration tests only through ci-integration.mjs, never with a bare npm run test:integration', () => {
        assert.ok(integrationRuns().length > 0, 'no step in ci.yml runs node scripts/ci-integration.mjs');
        const command = /npm run test:integration\b/;
        // A quoted command is only text, like the local command a warning gives, unless a shell or eval runs it.
        const runs = (line: string): boolean => {
          const unquoted = line.replace(/"[^"]*"|'[^']*'/g, '""');
          return command.test(unquoted) || (command.test(line) && /\b(sh|bash|zsh|eval|exec|xargs)\b/.test(unquoted));
        };
        for (const { job: j, step } of allSteps(ci())) {
          const bare = logicalLines(step.run).filter((line) => !line.trimStart().startsWith('#') && runs(line));
          assert.deepEqual(bare, [], `${j.name} step ${step.index} runs the integration tests without the time limit`);
        }
      });

      it('HK-30: the CI calls pass no command after --, so the script runs its default npm run test:integration', () => {
        for (const run of requiredRuns()) {
          assert.ok(!run.args.includes('--'), `${run.version} run replaces the default command: ${run.line.trim()}`);
        }
      });

      it('HK-30: each CI call makes the script run npm run test:integration -- --code-version <its version>', function () {
        this.timeout(30_000);
        for (const run of requiredRuns()) {
          assertCiScriptExists();
          const dir = mkdtempSync(path.join(tmpdir(), 'history-keeper-ci-call-'));
          try {
            const npm = installFakeNpm(dir);
            const result = spawnSync(process.execPath, [CI_INTEGRATION_SCRIPT, ...run.args], {
              cwd: ROOT,
              env: envWithFakeNpm(npm),
              encoding: 'utf8',
              timeout: 20_000,
            });
            assert.equal(result.status, 0, `${run.version} run: exit ${result.status}:\n${result.stdout}${result.stderr}`);
            assert.deepEqual(npm.calls(), [['run', 'test:integration', '--', '--code-version', run.version]], `${run.version} run: ${run.line.trim()}`);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
      });

      it('HK-30: npm run test:integration, the default command, still clears out/ and runs vscode-test with every config', () => {
        const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
        const script = pkg.scripts?.['test:integration'] ?? '';
        assert.match(script, /rmSync\(\s*['"]out['"]/, `test:integration must clear out/ first: ${script}`);
        assert.match(script, /\bvscode-test\s*$/, `test:integration must end in a plain vscode-test: ${script}`);
      });

      it('HK-30: the 1.81.0 run passes --rerun-on-watcher-crash and the stable run does not', () => {
        requiredRuns(); // fails first when a run is missing, so the loop below can't pass on nothing
        for (const run of integrationRuns()) {
          const reruns = run.args.includes('--rerun-on-watcher-crash');
          assert.equal(reruns, run.version === '1.81.0', `${run.version} run: ${run.line.trim()}`);
        }
      });

      it("HK-30: the integration job's timeout-minutes is more than two attempts at the per-attempt time limit", () => {
        const defaultLimit = scriptDefaultLimitSeconds();
        for (const run of requiredRuns()) {
          const passed = optionValue(run.args, 'time-limit-seconds');
          const limit = passed === undefined ? defaultLimit : Number(passed);
          assert.ok(Number.isFinite(limit) && limit > 0, `${run.version} run: --time-limit-seconds ${passed}`);
          const timeout = scalar(run.job.fields.get('timeout-minutes'));
          const minutes = Number(timeout);
          assert.ok(Number.isFinite(minutes) && minutes > 0, `${run.job.name}: job timeout-minutes is ${timeout || 'not set'}`);
          assert.ok(minutes * 60 > 2 * limit, `${run.version} run: job timeout ${minutes} min is not above two attempts of ${limit} s`);
        }
      });

      it('HK-30: the integration job keeps the check names integration (stable) and integration (1.81.0)', () => {
        for (const run of requiredRuns()) {
          const name = withMatrix(scalar(run.job.fields.get('name')), run.row);
          assert.equal(name, `integration (${run.version})`, `${run.version} run: job name ${scalar(run.job.fields.get('name'))}`);
        }
      });
    });
  });
});
