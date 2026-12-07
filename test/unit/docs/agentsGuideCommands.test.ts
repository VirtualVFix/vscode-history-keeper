// The shell blocks of the agents guide, run with a POSIX `sh` against disposable folders and checked against the
// storage code, so a block that stops matching the code fails a test.
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HistoryCore } from '../../../src/core/storage/historyCore';
import { folderRootName, locate, projectStorageRoot, resolveStorageFolder, storageTarget } from '../../../src/core/storage/layout';
import {
  formatTimestamp,
  parseVersionFileName,
  sidecarFileName,
  splitName,
  tempFileName,
  TEMP_SUFFIX,
  versionFileName,
  versionNameOfSidecar,
} from '../../../src/core/storage/names';
import { parseSidecar, serializeSidecar } from '../../../src/core/storage/sidecar';
import {
  DEFAULT_SETTINGS,
  DEFAULT_STORAGE_SUBFOLDER,
  META_SUFFIX,
  PROJECT_FILE,
  type FileLocation,
  type ProjectInfo,
  type StorageMode,
  type Version,
  type VersionKind,
  type VersionMeta,
} from '../../../src/model';
import { RecordingLog } from '../storage/fakeFileSystem';
import { defaultStoreSettings, localTime } from '../storage/helpers';
import { NodeFileSystem } from '../storage/nodeFileSystem';

const posix = path.posix;
/** The repository root, from `out/test/unit/docs`. */
const REPO = path.resolve(__dirname, '../../../..');
const GUIDE = fs.readFileSync(path.join(REPO, 'docs', 'agents-history-keeper.md'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { publisher: string; name: string };
const SHELL_LANGS = ['sh', 'bash', 'shell', 'zsh', 'console'];
const MARKER = /^\s*<!-- sh: (\S+) -->\s*$/;
/** The guide's own note in the checkpoint and example blocks. */
const GUIDE_NOTE = 'Before splitting parse()';
const MB = 1024 * 1024;

// Guide text

/** One fenced block of the guide: its info string, its body dedented as Markdown reads it, and its name marker. */
interface Fence {
  readonly lang: string;
  readonly body: string;
  /** 1-based line of the opening fence. */
  readonly line: number;
  /** The NAME of a `<!-- sh: NAME -->` line right above the fence. */
  readonly marker?: string;
}

/** Every fenced block of `text`, indented ones (under list items) included. */
function fences(text: string): Fence[] {
  const lines = text.split('\n');
  const found: Fence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^( *)```(\S*)\s*$/.exec(lines[i] ?? '');
    if (open === null) {
      continue;
    }
    const indent = (open[1] ?? '').length;
    let end = i + 1;
    while (end < lines.length && (lines[end] ?? '').trim() !== '```') {
      end++;
    }
    const body = lines
      .slice(i + 1, end)
      .map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length)))
      .join('\n');
    const marker = MARKER.exec(lines[i - 1] ?? '')?.[1];
    found.push({ lang: open[2] ?? '', body, line: i + 1, ...(marker === undefined ? {} : { marker }) });
    i = end;
  }
  return found;
}

/** The `sh` fences of the guide. */
function shFences(): Fence[] {
  return fences(GUIDE).filter((fence) => fence.lang === 'sh');
}

/** The names of the `sh` blocks the tests below run, filled while mocha loads the file, before any test runs. */
const COVERED = new Set<string>();

/** Records that the tests of the enclosing `describe` run block `name`. */
function covers(name: string): void {
  COVERED.add(name);
}

/** The body of the `sh` block named `name`, or a failed assertion. */
function block(name: string): string {
  const found = shFences().filter((fence) => fence.marker === name);
  assert.equal(found.length, 1, `expected one sh block marked <!-- sh: ${name} -->, found ${found.length}`);
  return found[0]?.body ?? '';
}

/** `block(name)` with the line that matches `line` replaced by `replacement`, or a failed assertion when none does. */
function blockWithLine(name: string, line: RegExp, replacement: string): string {
  const body = block(name);
  assert.match(body, line, `expected a line matching ${String(line)} in the ${name} block`);
  return body.replace(line, replacement);
}

/** The text of the guide under the `## heading` line, up to the next `## ` heading. */
function guideSection(heading: string): string {
  const start = GUIDE.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `no "## ${heading}" section in the guide`);
  const next = GUIDE.indexOf('\n## ', start + 1);
  return GUIDE.slice(start, next < 0 ? undefined : next);
}

// Sandboxes

/** A disposable folder with a space in its name: HOME and working dir of the shell, with a project in it. */
interface Box {
  readonly dir: string;
  /** The project's folder, `<dir>/my app` by default. */
  readonly root: string;
  readonly project: ProjectInfo;
  /** Where the runner keeps each part's output, outside every storage root. */
  readonly out: string;
  /** Put first on PATH when a test needs fake commands. */
  readonly bin: string;
}

const boxes: string[] = [];

/** A new box under the OS temp folder, removed after the test. */
function makeBox(rootName = 'my app'): Box {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk guide '));
  boxes.push(dir);
  const root = path.join(dir, rootName);
  const out = path.join(dir, 'shell out');
  const bin = path.join(dir, 'fake bin');
  for (const folder of [root, out, bin]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return { dir, root, project: { name: rootName, root }, out, bin };
}

/** Removes every box made since the last call. */
function removeBoxes(): void {
  for (const dir of boxes.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes `content` to `file`, creating its folders. */
function writeFile(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Writes an executable `name` into the box's `bin` that runs `body` with `/bin/sh`. */
function fakeCommand(box: Box, name: string, body: string): void {
  const file = path.join(box.bin, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

/** What a fake `ln` does once, the first time it links a sidecar or a version, before it runs the real `ln`. */
interface LnRace {
  /** Which link the race comes before. */
  readonly on: 'sidecar' | 'version';
  /** The user's version the extension writes at the name the block is about to take. */
  readonly content: string;
  /** The user's sidecar the extension writes with it, over whatever is there. */
  readonly sidecar?: string;
}

/** A fake `ln` in the box: where it logs its arguments, and where it records the version path it raced for. */
interface FakeLn {
  readonly log: string;
  readonly mark: string;
}

/**
 * Puts a fake `ln` first on the box's PATH that logs its arguments, plays `race` once when given, then runs the real
 * `ln`. The race stands for History Keeper saving a version at the same name between the block's check and its link.
 */
function fakeLn(box: Box, race?: LnRace): FakeLn {
  const log = path.join(box.dir, 'ln log.txt');
  const mark = path.join(box.dir, 'ln race.txt');
  const realLn = spawnSync('/bin/sh', ['-c', 'command -v ln'], { encoding: 'utf8' }).stdout.trim();
  const lines = ['for last; do :; done', `printf '%s\\n' "$@" >> ${shQuote(log)}`];
  if (race !== undefined) {
    lines.push(
      `case $last in *${META_SUFFIX}) call=sidecar ;; *) call=version ;; esac`,
      `if [ ! -e ${shQuote(mark)} ] && [ "$call" = ${race.on} ]; then`,
      `  v=\${last%${META_SUFFIX}}`,
      `  printf '%s' "$v" > ${shQuote(mark)}`,
      `  printf '%s' ${shQuote(race.content)} > "$v"`,
      ...(race.sidecar === undefined ? [] : [`  printf '%s' ${shQuote(race.sidecar)} > "$v${META_SUFFIX}"`]),
      'fi',
    );
  }
  lines.push(`exec ${shQuote(realLn)} "$@"`);
  fakeCommand(box, 'ln', lines.join('\n'));
  return { log, mark };
}

/** The version path the fake `ln` raced for, or a failed assertion when the race never ran. */
function racedFor(fake: FakeLn): string {
  assert.ok(fs.existsSync(fake.mark), 'the block never linked a file with ln, so the race never ran');
  return fs.readFileSync(fake.mark, 'utf8');
}

/** The targets the fake `ln` was called with, in order (each call logs `--`, the source and the target). */
function lnTargets(fake: FakeLn): string[] {
  return fs.existsSync(fake.log) ? linesOf(fs.readFileSync(fake.log, 'utf8')).filter((_, index) => index % 3 === 2) : [];
}

/** Every file under `dir`, relative path to base64 content, so a test can tell whether anything changed. */
function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (folder: string): void => {
    if (!fs.existsSync(folder)) {
      return;
    }
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        result[path.relative(dir, full)] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  walk(dir);
  return result;
}

/** Every file under `dir` whose name ends in `.hk-tmp`. */
function tempFilesUnder(dir: string): string[] {
  return Object.keys(snapshot(dir)).filter((file) => file.endsWith(TEMP_SUFFIX));
}

/** Strings in byte order, as `LC_ALL=C sort` puts them. */
function byteSorted(values: readonly string[]): string[] {
  return [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/** The lines of `text`, without the empty one after a final newline. */
function linesOf(text: string): string[] {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

// The code as the oracle

/**
 * The storage folder the guide gives for an empty `historyKeeper.storage.folder`, under `home`: VS Code's global
 * storage of the extension (`<publisher>.<name>` from package.json) plus the code's own subfolder.
 */
function defaultStorageFolder(home: string): string {
  const appData = process.platform === 'darwin' ? posix.join(home, 'Library', 'Application Support') : posix.join(home, '.config');
  return posix.join(appData, 'Code', 'User', 'globalStorage', `${MANIFEST.publisher}.${MANIFEST.name}`, DEFAULT_STORAGE_SUBFOLDER);
}

/** The settings and projects a `HistoryCore` oracle runs with. */
interface CoreOptions {
  readonly mode?: StorageMode;
  /** `historyKeeper.storage.folder` as the user writes it. */
  readonly folder?: string;
  readonly maxFileSizeMB?: number;
  readonly projects?: readonly ProjectInfo[];
}

/** A `HistoryCore` over the real disk of the box, HOME at the box, keeping every version it is given. */
function coreFor(box: Box, options: CoreOptions = {}): HistoryCore {
  const settings = {
    ...defaultStoreSettings(),
    storageMode: options.mode ?? 'project',
    storageFolder: options.folder ?? '',
    maxFileSizeMB: options.maxFileSizeMB ?? DEFAULT_SETTINGS.maxFileSizeMB,
    daysLimit: 0,
    maxVersionsPerFile: 0,
    mergeWindow: 0,
    skipUnchanged: false,
  };
  return new HistoryCore({
    fs: new NodeFileSystem(),
    path: posix,
    projects: () => options.projects ?? [box.project],
    settings: () => settings,
    home: box.dir,
    fallbackFolder: defaultStorageFolder(box.dir),
    log: new RecordingLog(),
    notify: () => undefined,
  });
}

/** Where the code keeps the versions of `file`, for the box's project and these options. */
function codeLocation(box: Box, file: string, options: CoreOptions = {}): FileLocation {
  const folder = resolveStorageFolder(options.folder ?? '', box.dir, defaultStorageFolder(box.dir), posix).folder;
  return locate(file, options.projects ?? [box.project], storageTarget(options.mode ?? 'project', folder), posix);
}

/** What a version made through the code carries besides its content. */
interface KeepOptions {
  readonly kind?: VersionKind;
  readonly note?: string;
  readonly source?: 'agent';
}

/** Saves a version of `sourcePath` with `content` at `time` through the code. Returns its path. */
async function keep(core: HistoryCore, sourcePath: string, time: number, content: string, options: KeepOptions = {}): Promise<string> {
  const outcome = await core.saveVersion(sourcePath, {
    kind: options.kind ?? 'save',
    content: new TextEncoder().encode(content),
    time,
    force: true,
    ...(options.note === undefined ? {} : { note: options.note }),
    ...(options.source === undefined ? {} : { source: options.source }),
  });
  if (!outcome.saved) {
    assert.fail(`the code kept no version of ${sourcePath}: ${outcome.reason}`);
  }
  return outcome.version.versionPath;
}

/** A local time on 20 November 2026, `minute` minutes after 09:00. */
function past(minute: number): number {
  return localTime(2026, 11, 20, 9, minute, 0);
}

/** A local time today. */
function todayAt(hour: number, minute: number, second: number): number {
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, second).getTime();
}

/** The search text of the recover blocks. */
const SEARCH_TEXT = 'parseConfig';

/** A storage root with versions made by the code and files the store doesn't read as versions, all with the text. */
interface MessyStore {
  /** A project file with no history, for the locate block. */
  readonly file: string;
  /** The storage root of the project. */
  readonly hist: string;
  /** The files in the storage root that are not versions to the store, each with the search text. */
  readonly strays: readonly string[];
}

/**
 * Valid versions made by the code, today's and older ones, a deleted source among them, plus files that hold the search
 * text but are not versions to the store: a README, notes, a `project.json`, names with an out-of-range timestamp
 * (today's date with hour 99, month 13, 30 February, 29 February of a year that has none), names whose name and
 * extension don't split back (`a.b_<ts>`), and one whose timestamp is not at the end.
 */
async function messyStore(box: Box, options: CoreOptions): Promise<MessyStore> {
  const core = coreFor(box, options);
  const kept = path.join(box.root, 'src', 'a.ts');
  writeFile(kept, 'nothing\n');
  await keep(core, kept, past(0), `${SEARCH_TEXT}();\n`, { kind: 'checkpoint', note: `${SEARCH_TEXT} here` });
  await keep(core, kept, localTime(2024, 2, 29, 12, 0, 0), `${SEARCH_TEXT} on a leap day\n`);
  await keep(core, kept, todayAt(0, 0, 5), 'nothing\n');
  await keep(core, kept, todayAt(0, 0, 9), `${SEARCH_TEXT} today\n`);
  await keep(core, path.join(box.root, 'lib dir', 'gone.ts'), todayAt(0, 0, 7), `x = ${SEARCH_TEXT}\n`);
  await keep(core, path.join(box.root, 'notes.md'), past(5), 'no text\n');
  const loc = codeLocation(box, kept, options);
  const hist = loc.storageRoot;
  const sub = loc.versionDir;
  const today = formatTimestamp(todayAt(12, 0, 0)).slice(0, 8);
  const strays = [
    path.join(hist, 'README.md'),
    path.join(sub, 'notes.txt'),
    path.join(hist, 'a_20261399000000.ts'),
    path.join(sub, `b_${today}990000.ts`),
    path.join(sub, 'y_20260230120000.md'),
    path.join(sub, 'z_20260229120000.md'),
    path.join(hist, 'a.b_20261201093000'),
    path.join(sub, `c.d_${today}093000`),
    path.join(sub, 'x_20261201093000_extra.txt'),
  ];
  for (const stray of strays) {
    writeFile(stray, `${SEARCH_TEXT}\n`);
  }
  const projectJson = path.join(hist, PROJECT_FILE);
  if (options.mode === 'folder') {
    assert.ok(fs.existsSync(projectJson), 'the code wrote no project.json in folder mode');
    assert.ok(fs.readFileSync(projectJson, 'utf8').includes(SEARCH_TEXT), 'the root name should put the text in project.json');
  } else {
    writeFile(projectJson, `{ "name": "${SEARCH_TEXT}" }\n`);
  }
  for (const stray of [...strays, projectJson]) {
    assert.equal(parseVersionFileName(posix.basename(stray)), undefined, `the store reads ${stray} as a version`);
  }
  return { file: path.join(box.root, 'src', 'none.ts'), hist, strays: [...strays, projectJson] };
}

/** Every version the store lists for the box's project, by the code. */
async function storeVersions(box: Box, options: CoreOptions): Promise<Version[]> {
  return (await coreFor(box, options).listFiles(box.project)).flatMap((history) => history.versions);
}

/**
 * After a race for the version name `taken`: the code reads the user's version there with its own kind and no source,
 * and exactly one agent checkpoint of `file`, under another name, with the guide's note and the file's content. No temp
 * file is left.
 */
async function assertRaceOutcome(box: Box, file: string, taken: string, userKind: VersionKind): Promise<void> {
  const versions = await coreFor(box).listVersions(file);
  const user = versions.find((version) => version.versionPath === taken);
  assert.ok(user, `the code no longer lists the user's ${taken}`);
  assert.equal(user.kind, userKind, "the user's version changed kind");
  assert.equal(user.source, undefined, "the user's version reads as an agent's");
  const agents = versions.filter((version) => version.source === 'agent');
  assert.equal(agents.length, 1, `expected one agent checkpoint, found ${agents.length}`);
  const agent = agents[0];
  assert.ok(agent);
  assert.notEqual(agent.versionPath, taken);
  assert.equal(agent.kind, 'checkpoint');
  assert.equal(agent.note, GUIDE_NOTE);
  assert.deepEqual(fs.readFileSync(agent.versionPath), fs.readFileSync(file));
  assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
}

// Running blocks

/** One part of a shell program: a guide block, or lines a test adds. */
interface Part {
  readonly key: string;
  readonly script: string;
}

/** The guide block `name`, unchanged. */
function guidePart(name: string): Part {
  return { key: name, script: block(name) };
}

/** Lines the test adds, under `key`. */
function rawPart(key: string, script: string): Part {
  return { key, script };
}

/** `text` in single quotes for `sh`. */
function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Variable assignments, the values quoted, as an agent fills in the set block. */
function assign(values: Readonly<Record<string, string>>): Part {
  return rawPart(
    'assign',
    Object.entries(values)
      .map(([name, value]) => `${name}=${shQuote(value)}`)
      .join('\n'),
  );
}

/** Prints `name=value` for each variable, read back by `vars`. */
function show(...names: string[]): Part {
  return rawPart('vars', names.map((name) => `printf '%s=%s\\n' ${name} "$${name}"`).join('\n'));
}

/** What one part printed and its exit status. */
interface PartOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number;
}

/** The outputs of a run, by part key; a key used twice gets `#2`. */
interface RunResult {
  readonly parts: ReadonlyMap<string, PartOutput>;
}

/** How a program runs. */
interface RunOptions {
  /** The POSIX shell to run it with. */
  readonly shell: string;
  /** Put the box's fake `bin` first on PATH. */
  readonly fakeBin?: boolean;
}

/**
 * Runs the parts in one shell, in order, with HOME and the working dir at the box. Each part runs in a `{ }` group in
 * the same shell, so variables and functions carry over, with its output and status kept apart.
 */
function run(box: Box, parts: readonly Part[], options: RunOptions): RunResult {
  const keys: string[] = [];
  const script = parts
    .map((part, index) => {
      const file = (suffix: string): string => shQuote(path.join(box.out, `${index}.${suffix}`));
      const count = keys.filter((key) => key === part.key || key.startsWith(`${part.key}#`)).length;
      keys.push(count === 0 ? part.key : `${part.key}#${count + 1}`);
      return `{\n${part.script}\n} > ${file('out')} 2> ${file('err')}\nprintf '%s' "$?" > ${file('status')}`;
    })
    .join('\n');
  const basePath = process.env['PATH'] ?? '/usr/bin:/bin';
  const timeZone = process.env['TZ'];
  const result = spawnSync(options.shell, ['-c', script], {
    cwd: box.dir,
    env: {
      PATH: options.fakeBin === true ? `${box.bin}${path.delimiter}${basePath}` : basePath,
      HOME: box.dir,
      ...(timeZone === undefined ? {} : { TZ: timeZone }),
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.error, undefined, `could not run ${options.shell}: ${String(result.error)}`);
  const outputs = new Map<string, PartOutput>();
  keys.forEach((key, index) => {
    const read = (suffix: string): string => {
      const file = path.join(box.out, `${index}.${suffix}`);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    };
    outputs.set(key, { stdout: read('out'), stderr: read('err'), status: Number(read('status') || '-1') });
  });
  return { parts: outputs };
}

/** The output of part `key`, or a failed assertion. */
function output(result: RunResult, key: string): PartOutput {
  const found = result.parts.get(key);
  assert.ok(found, `no part ${key} in the run`);
  return found;
}

/** The stdout of part `key`, after checking it wrote nothing to stderr. */
function cleanStdout(result: RunResult, key: string): string {
  const found = output(result, key);
  assert.equal(found.stderr, '', `the ${key} block wrote to stderr`);
  return found.stdout;
}

/** The variables a `show` part printed. */
function vars(result: RunResult): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of linesOf(cleanStdout(result, 'vars'))) {
    const eq = line.indexOf('=');
    values[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return values;
}

/** The set block followed by the test's own values, then the locate block: what every block but example needs first. */
function setAndLocate(values: { root: string; file: string; mode?: StorageMode; folder?: string }): Part[] {
  return [
    guidePart('set'),
    assign({ root: values.root, file: values.file, mode: values.mode ?? 'project', folder: values.folder ?? '' }),
    guidePart('locate'),
  ];
}

/** The POSIX shells to run blocks with: `/bin/sh`, and `dash` too when it is a different shell. */
function shells(): string[] {
  const found = ['/bin/sh'];
  for (const candidate of ['/bin/dash', '/usr/bin/dash']) {
    if (fs.existsSync(candidate) && !found.some((shell) => fs.realpathSync(shell) === fs.realpathSync(candidate))) {
      found.push(candidate);
      break;
    }
  }
  return found;
}

// Tests

describe('agents guide: the shell blocks and their markers', () => {
  it('marks every sh block with a <!-- sh: NAME --> line right above its fence', () => {
    const unmarked = shFences()
      .filter((fence) => fence.marker === undefined)
      .map((fence) => fence.line);
    assert.deepEqual(unmarked, [], `sh blocks without a marker at lines ${unmarked.join(', ')}`);
  });

  it('puts every marker line right above an sh fence', () => {
    const lines = GUIDE.split('\n');
    const stray = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line, index }) => MARKER.test(line) && !/^\s*```sh\s*$/.test(lines[index + 1] ?? ''))
      .map(({ index }) => index + 1);
    assert.deepEqual(stray, [], `markers not followed by an sh fence at lines ${stray.join(', ')}`);
  });

  it('gives every sh block its own name', () => {
    const names = shFences().map((fence) => fence.marker ?? '');
    assert.deepEqual(
      names.filter((name, index) => names.indexOf(name) !== index),
      [],
    );
  });

  it('runs every named sh block in some test below', () => {
    const names = shFences().flatMap((fence) => (fence.marker === undefined ? [] : [fence.marker]));
    assert.ok(names.length > 0, 'no named sh blocks in the guide');
    assert.deepEqual(
      names.filter((name) => !COVERED.has(name)),
      [],
      'sh blocks that no test runs',
    );
  });

  it('runs no block name the guide does not have', () => {
    const names = new Set(shFences().map((fence) => fence.marker));
    assert.deepEqual(
      [...COVERED].filter((name) => !names.has(name)),
      [],
    );
  });

  it('has no shell block in another language than sh', () => {
    const others = fences(GUIDE)
      .filter((fence) => SHELL_LANGS.includes(fence.lang) && fence.lang !== 'sh')
      .map((fence) => `${fence.lang} at line ${fence.line}`);
    assert.deepEqual(others, []);
  });

  it('starts every block but set and example with a # needs: line', () => {
    const missing = shFences()
      .filter((fence) => fence.marker !== 'set' && fence.marker !== 'example' && !fence.body.startsWith('# needs: '))
      .map((fence) => fence.marker ?? `line ${fence.line}`);
    assert.deepEqual(missing, []);
  });

  it('puts every block a # needs: line names before the block that needs it', () => {
    const blocks = shFences();
    const order = new Map(blocks.map((fence, index) => [fence.marker ?? '', index]));
    const late: string[] = [];
    blocks.forEach((fence, index) => {
      const needs = /^# needs: (.*)$/m.exec(fence.body)?.[1] ?? '';
      for (const word of needs.split(/[\s,]+/)) {
        const at = order.get(word);
        if (at !== undefined && word !== fence.marker && at >= index) {
          late.push(`${fence.marker ?? ''} needs ${word}`);
        }
      }
    });
    assert.deepEqual(late, []);
  });

  it('gives the folder mode names in the Rule 4 examples that the code gives', () => {
    const examples = [...GUIDE.matchAll(/`(\/[^`]*)` gives `([^`]+)`/g)];
    assert.ok(examples.length >= 2, `expected the Rule 4 examples, found ${examples.length}`);
    for (const [, root, name] of examples) {
      assert.equal(folderRootName(root ?? '', posix), name, `the guide's name for ${root ?? ''}`);
    }
  });

  it('names the example version and sidecar the way the code does', () => {
    const section = guideSection('Example');
    const listing = fences(section).find((fence) => fence.lang === 'text');
    assert.ok(listing, 'no text block with the files in the Example section');
    const version = versionFileName(splitName('parse.ts'), '20261205103000');
    assert.deepEqual(linesOf(listing.body), [`.history/src/${version}`, `.history/src/${sidecarFileName(version)}`]);
    assert.ok(parseVersionFileName(version), 'the example version name does not parse');
  });

  it('says in Rule 11 that a version written into .history may need a Refresh where the watcher follows files.watcherExclude', () => {
    const rule = /^11\. .*$/m.exec(GUIDE)?.[0] ?? '';
    assert.ok(rule !== '', 'no Rule 11');
    assert.ok(rule.includes('files.watcherExclude'), 'Rule 11 does not name files.watcherExclude');
    assert.ok(rule.includes('**/.history/**'), 'Rule 11 does not name the **/.history/** pattern');
    assert.match(rule, /Refresh/);
    assert.ok(!rule.includes('No refresh is needed.'), 'Rule 11 still says no refresh is needed, without the limit');
  });

  it('says in scenario 4 step 3 that mergeWindow keeps the first and the end state of a window, and a checkpoint keeps a step in between', () => {
    const start = GUIDE.indexOf('### 4. ');
    const end = GUIDE.indexOf('### 5. ', start);
    assert.ok(start >= 0 && end > start, 'no scenario 4');
    const step = /^3\. .*$/m.exec(GUIDE.slice(start, end))?.[0] ?? '';
    assert.ok(step.includes('mergeWindow'), `step 3 does not mention mergeWindow: ${step}`);
    assert.match(step, /first state and its end state, not every step/, `step 3 does not say that a window gives the first and the end state: ${step}`);
    assert.match(step, /checkpoint/, `step 3 does not name a checkpoint for the state in between: ${step}`);
    assert.match(step, /`mergeWindow` to `0`/, `step 3 does not name mergeWindow 0 as the way to keep every change: ${step}`);
  });

  it('shows the example sidecar exactly as the code writes it', () => {
    const json = fences(guideSection('Example')).find((fence) => fence.lang === 'json');
    assert.ok(json, 'no json block in the Example section');
    assert.equal(`${json.body}\n`, serializeSidecar({ kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' }));
  });
});

for (const shell of shells()) {
  describe(`agents guide: shell blocks run with ${shell}`, function () {
    this.timeout(60_000);

    before(function () {
      if (process.platform === 'win32') {
        this.skip();
      }
    });

    afterEach(removeBoxes);

    describe('set', () => {
      covers('set');

      it('sets the example project, a file in it, project mode and an empty folder, as the defaults are', () => {
        const box = makeBox();
        const result = run(box, [guidePart('set'), show('root', 'file', 'mode', 'folder')], { shell });
        assert.equal(cleanStdout(result, 'set'), '');
        const values = vars(result);
        assert.ok(posix.isAbsolute(values['root'] ?? ''), 'root is not absolute');
        assert.ok(!(values['root'] ?? '').endsWith('/'), 'root ends with a slash');
        assert.equal(values['file'], `${values['root'] ?? ''}/src/a.test.ts`);
        assert.equal(values['mode'], DEFAULT_SETTINGS.storageMode);
        assert.equal(values['folder'], DEFAULT_SETTINGS.storageFolder);
      });
    });

    describe('locate', () => {
      covers('locate');

      /** Runs set and locate for `file` and returns what locate printed and set. */
      function located(box: Box, file: string, options: CoreOptions = {}): { printed: string; values: Record<string, string> } {
        const result = run(
          box,
          [
            ...setAndLocate({ root: box.root, file, mode: options.mode ?? 'project', folder: options.folder ?? '' }),
            show('hist', 'vdir', 'name', 'ext', 'folder'),
          ],
          { shell },
        );
        return { printed: cleanStdout(result, 'locate'), values: vars(result) };
      }

      /** Checks that locate found the storage root, version folder and name parts the code finds. */
      function assertLocatesLikeCode(box: Box, file: string, options: CoreOptions = {}): Record<string, string> {
        const { printed, values } = located(box, file, options);
        const expected = codeLocation(box, file, options);
        assert.equal(values['hist'], expected.storageRoot, 'hist');
        assert.equal(values['vdir'], expected.versionDir, 'vdir');
        assert.equal(values['name'], expected.name, 'name');
        assert.equal(values['ext'], expected.ext, 'ext');
        assert.equal(printed, `${expected.versionDir}\n`, 'what it prints');
        return values;
      }

      it('finds <root>/.history/<folder> in project mode for a root with a space in its name', () => {
        const box = makeBox('my app');
        assertLocatesLikeCode(box, path.join(box.root, 'src', 'a.test.ts'));
      });

      it('finds <root>/.history itself for a file directly in the root, in project mode', () => {
        const box = makeBox();
        const values = assertLocatesLikeCode(box, path.join(box.root, 'README.md'));
        assert.equal(values['vdir'], path.join(box.root, '.history'));
      });

      it('mirrors a deep folder with spaces under the storage root', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'src', 'sub dir', 'deep', 'notes file.md'));
      });

      for (const fileName of ['main.ts', 'a.test.ts', '.env', '.env.local', 'Makefile', 'my file [1].ts']) {
        it(`splits ${fileName} into name and extension as the code does`, () => {
          const box = makeBox();
          assertLocatesLikeCode(box, path.join(box.root, 'src', fileName));
        });
      }

      const folderRoots: readonly (readonly [string, string])[] = [
        ['a space in its name', 'my app'],
        ['a non-ASCII name', 'café 日本 app'],
        ['a name of only replaced characters', '日本'],
        ['a name longer than 50 characters', 'a project name that is much longer than fifty characters in all'],
        ['quotes, percent signs and brackets', "it's 100% [app]"],
        ['dashes it already has', '-my--app-'],
      ];
      for (const [what, rootName] of folderRoots) {
        it(`finds <folder>/<name>-<hash> in folder mode for a root with ${what}`, () => {
          const box = makeBox(rootName);
          const options: CoreOptions = { mode: 'folder', folder: path.join(box.dir, 'store dir') };
          const values = assertLocatesLikeCode(box, path.join(box.root, 'src', 'a.test.ts'), options);
          assert.equal(posix.basename(values['hist'] ?? ''), folderRootName(box.root, posix));
        });
      }

      for (const [root, name] of [
        ['/w/alpha', 'alpha-afcf74e2'],
        ['/Users/dev/projects/my app', 'my-app-4d8d9df6'],
      ] as const) {
        it(`computes ${name} for the root ${root}, as Rule 4 says`, () => {
          const box = makeBox();
          const folder = path.join(box.dir, 'store dir');
          const result = run(box, [...setAndLocate({ root, file: `${root}/src/x.ts`, mode: 'folder', folder }), show('hist')], { shell });
          assert.equal(vars(result)['hist'], posix.join(folder, name));
          assert.equal(name, folderRootName(root, posix));
        });
      }

      it('expands a storage folder of ~ to HOME', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: '~' });
      });

      it('expands a storage folder that starts with ~/ under HOME', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: '~/hk store' });
      });

      it("uses the extension's global storage folder under HOME when the storage folder is empty", () => {
        const box = makeBox();
        const values = assertLocatesLikeCode(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: '' });
        assert.equal(values['folder'], defaultStorageFolder(box.dir));
      });

      it('uses the global storage folder for a relative storage folder, as the code does (Rule 5)', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: 'relative/history' });
      });

      it('gives the same folder as the code for a storage folder with a trailing slash', () => {
        const box = makeBox();
        const folder = `${path.join(box.dir, 'store dir')}/`;
        const { values } = located(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder });
        const expected = codeLocation(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder });
        assert.equal(posix.normalize(values['vdir'] ?? ''), expected.versionDir);
      });

      for (const mode of ['project', 'folder'] as const) {
        it(`puts a file outside the project under <folder>/_external/<its full folder> in ${mode} mode`, () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          assertLocatesLikeCode(box, path.join(box.dir, 'elsewhere dir', 'notes', 'todo.md'), options);
        });
      }

      it('puts a file outside the project under _external in the global storage folder when the folder is empty', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.dir, 'elsewhere', 'todo.md'), { mode: 'project', folder: '' });
      });

      it('treats a sibling folder whose name starts with the root name as outside the project', () => {
        const box = makeBox('my app');
        assertLocatesLikeCode(box, path.join(box.dir, 'my app 2', 'x.ts'), { mode: 'project', folder: path.join(box.dir, 'store') });
      });

      it('puts a file at the file system root straight into _external', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, '/todo.md', { mode: 'project', folder: path.join(box.dir, 'store') });
      });

      // A workspace opened at the file system root. Project mode would put the history in /.history, so these tests
      // only compare computed paths there; nothing is written outside the box.
      const rootProject: ProjectInfo = { name: '/', root: '/' };
      const rootFiles: readonly (readonly [string, (box: Box) => string])[] = [
        ['a file in a folder with spaces', (box) => path.join(box.dir, 'x dir', 'y file.ts')],
        ['a file directly in /', () => '/todo.md'],
      ];
      for (const mode of ['project', 'folder'] as const) {
        for (const [what, fileOf] of rootFiles) {
          it(`finds the code's storage root and version folder for ${what} of a workspace at / in ${mode} mode`, () => {
            const box = makeBox();
            const file = fileOf(box);
            const folder = path.join(box.dir, 'store dir');
            const expected = codeLocation(box, file, { mode, folder, projects: [rootProject] });
            const result = run(box, [...setAndLocate({ root: '/', file, mode, folder }), show('hist', 'vdir')], { shell });
            const values = vars(result);
            assert.equal(values['hist'], expected.storageRoot, 'hist');
            assert.equal(values['vdir'], expected.versionDir, 'vdir');
            assert.equal(cleanStdout(result, 'locate'), `${expected.versionDir}\n`, 'what it prints');
          });

          it(`gives back the source path exactly from a snapshot path of ${what} of a workspace at / in ${mode} mode`, () => {
            const box = makeBox();
            const file = fileOf(box);
            const folder = path.join(box.dir, 'store dir');
            const expected = codeLocation(box, file, { mode, folder, projects: [rootProject] });
            const versionPath = posix.join(expected.versionDir, versionFileName(expected, '20261120090000'));
            const result = run(box, [...setAndLocate({ root: '/', file, mode, folder }), rawPart('source', `source_of ${shQuote(versionPath)}`)], {
              shell,
            });
            assert.equal(cleanStdout(result, 'source'), `${file}\n`);
          });
        }
      }

      it('lists the versions the code keeps for a file of a workspace at / in folder mode, and source_of gives each back', async () => {
        const box = makeBox();
        const folder = path.join(box.dir, 'store dir');
        const options: CoreOptions = { mode: 'folder', folder, projects: [rootProject] };
        const file = path.join(box.dir, 'x dir', 'y file.ts');
        writeFile(file, 'now\n');
        const core = coreFor(box, options);
        await keep(core, file, past(0), 'one\n');
        await keep(core, file, past(1), 'two\n');
        const expected = (await core.listVersions(file)).map((version) => version.versionPath);
        assert.equal(expected.length, 2);
        assert.ok(
          expected.every((versionPath) => versionPath.startsWith(`${folder}/`)),
          'the code wrote outside the disposable storage folder',
        );
        const result = run(
          box,
          [
            ...setAndLocate({ root: '/', file, mode: 'folder', folder }),
            rawPart('versions', 'versions'),
            rawPart('sources', 'versions | while IFS= read -r v; do source_of "$v"; done'),
          ],
          { shell },
        );
        assert.equal(cleanStdout(result, 'versions'), expected.map((versionPath) => `${versionPath}\n`).join(''));
        assert.equal(cleanStdout(result, 'sources'), expected.map(() => `${file}\n`).join(''));
      });
    });

    describe('recover', () => {
      covers('recover');
      covers('recover-replace');

      /** A project file with three versions made by the code, a sidecar, a temp file and a sibling's version. */
      async function history(box: Box): Promise<{ file: string; versions: string[]; withText: string[] }> {
        const file = path.join(box.root, 'src', 'my file [1].ts');
        writeFile(file, 'const config = load();\n');
        const core = coreFor(box);
        const oldest = await keep(core, file, past(0), 'function parseConfig() {}\n');
        const middle = await keep(core, file, past(10), 'export function parseConfig() {}\n', { kind: 'checkpoint', note: 'parseConfig moved' });
        const newest = await keep(core, file, past(20), 'const config = {};\n');
        await keep(core, path.join(box.root, 'src', 'my file.ts'), past(30), 'parseConfig();\n');
        const vdir = path.dirname(newest);
        writeFile(path.join(vdir, tempFileName(versionFileName(splitName('my file [1].ts'), '20261120093000'), '42')), 'parseConfig\n');
        const listed = (await core.listVersions(file)).map((version) => version.versionPath);
        assert.deepEqual(listed, [newest, middle, oldest], 'the code lists the versions newest first');
        return { file, versions: listed, withText: [middle, oldest] };
      }

      it('lists the versions of the file newest first, without sidecars, temp files or other files', async () => {
        const box = makeBox();
        const { file, versions } = await history(box);
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('versions', 'versions')], { shell });
        assert.equal(cleanStdout(result, 'versions'), versions.map((v) => `${v}\n`).join(''));
      });

      it('prints the versions, then those with the text, newest first, then the diff of the newest matching version with the file', async () => {
        const box = makeBox();
        const { file, versions, withText } = await history(box);
        assert.notEqual(withText[0], versions[0], 'the fixture needs a newest version without the text');
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('recover'), show('v')], { shell });
        const recover = output(result, 'recover');
        assert.equal(recover.stderr, '');
        assert.equal(recover.status, 1, 'diff reports that the newest matching version and the file differ');
        const listed = [...versions, ...withText].map((v) => `${v}\n`).join('');
        assert.ok(recover.stdout.startsWith(listed), `expected the lists first:\n${recover.stdout}`);
        const diff = recover.stdout.slice(listed.length).split('\n');
        assert.ok(
          diff[0]?.startsWith(`--- ${withText[0] ?? ''}`),
          `expected the newest version with the text as the old side: ${diff[0] ?? ''}`,
        );
        assert.ok(diff[1]?.startsWith(`+++ ${file}`), `expected the file as the new side: ${diff[1] ?? ''}`);
        assert.equal(vars(result)['v'], withText[0], 'v is not the newest version with the text');
      });

      it('sets v empty, diffs nothing and prints no diff when versions exist but none has the text', async () => {
        const box = makeBox();
        const { file, versions } = await history(box);
        const recover = blockWithLine('recover', /^text='parseConfig'.*$/m, "text='notInAnyVersion'");
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('recover', recover), show('v')], { shell });
        const printed = output(result, 'recover');
        assert.equal(printed.stderr, '', 'the block wrote to stderr, as diff does for a missing version');
        assert.ok(printed.stdout.startsWith(versions.map((v) => `${v}\n`).join('')), `expected the versions first:\n${printed.stdout}`);
        const diffLines = linesOf(printed.stdout).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        assert.deepEqual(diffLines, [], 'the block diffed the file against a version without the text');
        assert.equal(vars(result)['v'], '', 'v names a version without the text');
      });

      it('finds a text that starts with a dash', async () => {
        const box = makeBox();
        const { file, versions } = await history(box);
        writeFile(versions[1] ?? '', '--verbose\n');
        const recover = blockWithLine('recover', /^text='parseConfig'.*$/m, "text='--verbose'");
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('recover', recover)], { shell });
        assert.equal(output(result, 'recover').stderr, '');
        assert.ok(output(result, 'recover').stdout.startsWith([...versions, versions[1] ?? ''].map((v) => `${v}\n`).join('')));
      });

      it('lists nothing for a file with no history, not even when its version folder is missing', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'new.ts');
        writeFile(file, 'x\n');
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('versions', 'versions')], { shell });
        assert.equal(cleanStdout(result, 'versions'), '');
      });

      it('replaces the file with the newest version that has the text, not the newest one, and leaves the history as it was', async () => {
        const box = makeBox();
        const { file, versions, withText } = await history(box);
        const before = snapshot(path.join(box.root, '.history'));
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('recover'), guidePart('recover-replace')], { shell });
        assert.equal(cleanStdout(result, 'recover-replace'), '');
        assert.equal(output(result, 'recover-replace').status, 0);
        assert.deepEqual(fs.readFileSync(file), fs.readFileSync(withText[0] ?? ''), 'the file does not hold the newest matching bytes');
        assert.notDeepEqual(fs.readFileSync(file), fs.readFileSync(versions[0] ?? ''), 'the file holds the newest version, which lacks the text');
        assert.deepEqual(snapshot(path.join(box.root, '.history')), before);
      });

      it('leaves the file and the history untouched, and says nothing was copied, when no version has the text', async () => {
        const box = makeBox();
        const { file } = await history(box);
        const fileBefore = fs.readFileSync(file);
        const historyBefore = snapshot(path.join(box.root, '.history'));
        const recover = blockWithLine('recover', /^text='parseConfig'.*$/m, "text='notInAnyVersion'");
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('recover', recover), guidePart('recover-replace')], { shell });
        assert.notEqual(cleanStdout(result, 'recover-replace'), '', 'expected a line that says nothing was copied');
        assert.deepEqual(fs.readFileSync(file), fileBefore, 'the file changed');
        assert.deepEqual(snapshot(path.join(box.root, '.history')), historyBefore, 'the history changed');
      });

      it('refuses to copy, says so and leaves the file alone when no version was found', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'new.ts');
        writeFile(file, 'keep me\n');
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('v', 'v=$(versions | sed -n 1p)'), guidePart('recover-replace')], {
          shell,
        });
        assert.notEqual(cleanStdout(result, 'recover-replace'), '', 'expected a line that says nothing was copied');
        assert.equal(fs.readFileSync(file, 'utf8'), 'keep me\n');
      });
    });

    describe('recover-project', () => {
      covers('recover-project');

      for (const mode of ['project', 'folder'] as const) {
        it(`lists every version in the project with the text, no sidecar or temp file, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const core = coreFor(box, options);
          const file = path.join(box.root, 'src', 'a.ts');
          writeFile(file, 'nothing\n');
          await keep(core, file, past(0), 'parseConfig();\n', { kind: 'checkpoint', note: 'parseConfig here' });
          await keep(core, file, past(1), 'nothing\n');
          await keep(core, path.join(box.root, 'lib', 'deep dir', 'b c.js'), past(2), 'x = parseConfig\n');
          await keep(core, path.join(box.root, '.env.local'), past(3), 'parseConfig=1\n');
          await keep(core, path.join(box.root, 'Makefile'), past(4), 'all:\n');
          const loc = codeLocation(box, file, options);
          writeFile(path.join(loc.versionDir, tempFileName(versionFileName(loc, '20261120091000'), '7')), 'parseConfig\n');
          const expected = (await core.listFiles(box.project))
            .flatMap((history) => history.versions.map((version) => version.versionPath))
            .filter((versionPath) => fs.readFileSync(versionPath, 'utf8').includes('parseConfig'));
          assert.equal(expected.length, 3);
          const result = run(box, [...setAndLocate({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('recover-project')], {
            shell,
          });
          const listed = linesOf(cleanStdout(result, 'recover-project'));
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
          for (const versionPath of listed) {
            assert.ok(parseVersionFileName(posix.basename(versionPath)), `not a version name: ${versionPath}`);
          }
        });

        it(`lists exactly the store's versions with the text, not a README, notes, project.json or a malformed name, in ${mode} mode`, async () => {
          const box = makeBox(`${SEARCH_TEXT} app`);
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const { file, strays } = await messyStore(box, options);
          const expected = (await storeVersions(box, options))
            .map((version) => version.versionPath)
            .filter((versionPath) => fs.readFileSync(versionPath, 'utf8').includes(SEARCH_TEXT));
          assert.equal(expected.length, 4, 'the fixture has four versions with the text');
          const result = run(box, [...setAndLocate({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('recover-project')], {
            shell,
          });
          const listed = linesOf(cleanStdout(result, 'recover-project'));
          assert.deepEqual(
            listed.filter((line) => strays.includes(line)),
            [],
            'listed files the store does not read as versions',
          );
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
        });
      }
    });

    describe('recent', () => {
      covers('recent');

      it("lists today's versions across the project newest first, then diffs each version of the file with the one before", async () => {
        const box = makeBox();
        const core = coreFor(box);
        const today = new Date();
        const at = (hour: number, minute: number, second: number): number =>
          new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, second).getTime();
        const file = path.join(box.root, 'src', 'a.test.ts');
        writeFile(file, 'four\n');
        await keep(core, file, at(0, 0, 0) - 60_000, 'yesterday\n');
        const first = await keep(core, file, at(0, 0, 5), 'one\n');
        const other = await keep(core, path.join(box.root, 'lib dir', 'b.ts'), at(0, 0, 7), 'b\n', { kind: 'checkpoint', note: 'b' });
        const second = await keep(core, file, at(0, 0, 9), 'two\n', { kind: 'disk' });
        const third = await keep(core, file, at(23, 59, 59), 'three\n');
        const loc = codeLocation(box, file);
        writeFile(path.join(loc.versionDir, tempFileName(versionFileName(loc, formatTimestamp(at(12, 0, 0))), '9')), 'tmp\n');
        const todayStamp = formatTimestamp(at(12, 0, 0)).slice(0, 8);
        const expectedToday = (await core.listFiles(box.project))
          .flatMap((history) => history.versions)
          .filter((version) => version.timestamp.startsWith(todayStamp))
          .sort((a, b) => b.time - a.time)
          .map((version) => version.versionPath);
        assert.deepEqual(expectedToday, [third, second, other, first]);

        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('recent')], { shell });
        const recent = output(result, 'recent');
        assert.equal(recent.stderr, '');
        const lines = recent.stdout.split('\n');
        assert.deepEqual(lines.slice(0, expectedToday.length), expectedToday);
        const headers = lines.slice(expectedToday.length).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        const ordered = (await core.listVersions(file)).map((version) => posix.basename(version.versionPath));
        const pairs: string[] = [];
        for (let i = 0; i + 1 < ordered.length; i++) {
          pairs.push(`--- ${ordered[i + 1] ?? ''}`, `+++ ${ordered[i] ?? ''}`);
        }
        assert.equal(headers.length, pairs.length, `diff headers: ${headers.join(' | ')}`);
        headers.forEach((header, index) => {
          const [sign, name] = (pairs[index] ?? '').split(' ');
          assert.ok(header.startsWith(sign ?? '') && header.includes(name ?? ''), `header ${index}: ${header}, expected ${pairs[index] ?? ''}`);
        });
      });

      it("goes by the version's own timestamp, not by today's digits earlier in the file name", async () => {
        const box = makeBox();
        const core = coreFor(box);
        const today = new Date();
        const at = (hour: number, minute: number, second: number): number =>
          new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, second).getTime();
        const todayStamp = formatTimestamp(at(12, 0, 0)).slice(0, 8);
        const file = path.join(box.root, 'logs', `log_${todayStamp}090000.txt`);
        writeFile(file, 'now\n');
        await keep(core, file, at(0, 0, 0) - 60_000, 'yesterday\n');
        const fromToday = await keep(core, file, at(0, 0, 3), 'today\n');
        const plain = await keep(core, path.join(box.root, 'a.ts'), at(0, 0, 4), 'a\n');
        const expected = (await core.listFiles(box.project))
          .flatMap((history) => history.versions)
          .filter((version) => version.timestamp.startsWith(todayStamp))
          .sort((a, b) => b.time - a.time)
          .map((version) => version.versionPath);
        assert.deepEqual(expected, [plain, fromToday]);
        const result = run(box, [...setAndLocate({ root: box.root, file: path.join(box.root, 'a.ts') }), guidePart('recent')], { shell });
        const recent = output(result, 'recent');
        assert.equal(recent.stderr, '');
        assert.deepEqual(
          recent.stdout.split('\n').filter((line) => line.startsWith('/')),
          expected,
        );
      });

      for (const mode of ['project', 'folder'] as const) {
        it(`lists exactly today's versions the store lists, not today's names with a bad hour or a name that doesn't split back, in ${mode} mode`, async () => {
          const box = makeBox(`${SEARCH_TEXT} app`);
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const { file, strays } = await messyStore(box, options);
          const todayStamp = formatTimestamp(todayAt(12, 0, 0)).slice(0, 8);
          const expected = (await storeVersions(box, options))
            .filter((version) => version.timestamp.startsWith(todayStamp))
            .sort((a, b) => b.time - a.time)
            .map((version) => version.versionPath);
          assert.equal(expected.length, 3, "the fixture has three of today's versions");
          const result = run(box, [...setAndLocate({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('recent')], { shell });
          const recent = output(result, 'recent');
          assert.equal(recent.stderr, '');
          const listed = recent.stdout.split('\n').filter((line) => line.startsWith('/'));
          assert.deepEqual(
            listed.filter((line) => strays.includes(line)),
            [],
            'listed files the store does not read as versions',
          );
          assert.deepEqual(listed, expected);
        });
      }
    });

    describe('checkpoint', () => {
      covers('checkpoint');

      /** Runs set, locate and the checkpoint block (or `checkpoint`) for `file`, and returns the run and its vars. */
      function checkpoint(
        box: Box,
        file: string,
        options: CoreOptions & { checkpoint?: string; fakeBin?: boolean } = {},
      ): { result: RunResult; values: Record<string, string> } {
        const result = run(
          box,
          [
            ...setAndLocate({ root: box.root, file, mode: options.mode ?? 'project', folder: options.folder ?? '' }),
            options.checkpoint === undefined ? guidePart('checkpoint') : rawPart('checkpoint', options.checkpoint),
            show('vname', 'vdir', 'stmp', 'vtmp', 'ts'),
            rawPart('pid', "printf '%s' \"$$\""),
          ],
          { shell, fakeBin: options.fakeBin ?? false },
        );
        return { result, values: vars(result) };
      }

      /** Checks the newest version of `file` is the checkpoint the block wrote, as the code reads it, and returns it. */
      async function assertCheckpoint(box: Box, file: string, options: CoreOptions, from: string, to: string): Promise<string> {
        const versions = await coreFor(box, options).listVersions(file);
        const newest = versions[0];
        assert.ok(newest, 'the code lists no version of the file');
        assert.equal(newest.kind, 'checkpoint');
        assert.equal(newest.source, 'agent');
        assert.equal(newest.note, GUIDE_NOTE);
        assert.ok(newest.timestamp >= from && newest.timestamp <= to, `timestamp ${newest.timestamp} not between ${from} and ${to}`);
        assert.deepEqual(fs.readFileSync(newest.versionPath), fs.readFileSync(file));
        const sidecar = fs.readFileSync(newest.versionPath + META_SUFFIX, 'utf8');
        const parsed = parseSidecar(sidecar);
        assert.ok(parsed.ok, 'the sidecar does not parse');
        const meta: VersionMeta = { kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' };
        assert.deepEqual(parsed.meta, meta);
        assert.equal(sidecar, serializeSidecar(meta), 'the sidecar text is not the one the code writes');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        return newest.versionPath;
      }

      it('starts from the default size limit of the code', () => {
        assert.match(block('checkpoint'), new RegExp(`^limit_mb=${DEFAULT_SETTINGS.maxFileSizeMB}\\b`, 'm'));
      });

      it('writes a version and a sidecar the code reads as an agent checkpoint with the note, in project mode', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'my file.test.ts');
        writeFile(file, 'export const a = 1;\n');
        const from = formatTimestamp(Date.now());
        const { result, values } = checkpoint(box, file);
        const to = formatTimestamp(Date.now());
        const version = await assertCheckpoint(box, file, {}, from, to);
        assert.equal(posix.basename(version), values['vname']);
        assert.equal(values['vdir'], codeLocation(box, file).versionDir);
        assert.equal(cleanStdout(result, 'checkpoint'), `${values['vname'] ?? ''}\n${sidecarFileName(values['vname'] ?? '')}\n`);
      });

      it('writes the checkpoint where the code looks in folder mode with a ~/ storage folder', async () => {
        const box = makeBox();
        const options: CoreOptions = { mode: 'folder', folder: '~/hk store' };
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        const from = formatTimestamp(Date.now());
        checkpoint(box, file, options);
        const version = await assertCheckpoint(box, file, options, from, formatTimestamp(Date.now()));
        assert.ok(version.startsWith(projectStorageRoot(box.project, storageTarget('folder', path.join(box.dir, 'hk store')), posix)));
      });

      it('writes the checkpoint of a file outside the project under _external, where the code looks', async () => {
        const box = makeBox();
        const options: CoreOptions = { mode: 'project', folder: path.join(box.dir, 'store dir') };
        const file = path.join(box.dir, 'elsewhere dir', 'notes.md');
        writeFile(file, '# notes\n');
        const from = formatTimestamp(Date.now());
        checkpoint(box, file, options);
        const version = await assertCheckpoint(box, file, options, from, formatTimestamp(Date.now()));
        assert.ok(version.startsWith(path.join(box.dir, 'store dir', '_external') + '/'));
      });

      for (const fileName of ['.env.local', 'Makefile']) {
        it(`names the checkpoint of ${fileName} so the code reads it back`, async () => {
          const box = makeBox();
          const file = path.join(box.root, fileName);
          writeFile(file, 'x\n');
          const from = formatTimestamp(Date.now());
          const { values } = checkpoint(box, file);
          await assertCheckpoint(box, file, {}, from, formatTimestamp(Date.now()));
          const parsed = parseVersionFileName(values['vname'] ?? '');
          assert.ok(parsed, `not a version name: ${values['vname'] ?? ''}`);
          assert.deepEqual({ name: parsed.name, ext: parsed.ext }, splitName(fileName));
        });
      }

      it('names its temp files <name>.<pid>.hk-tmp as the code does, and they never read as versions or sidecars', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        const { result, values } = checkpoint(box, file);
        const pid = cleanStdout(result, 'pid');
        const vname = values['vname'] ?? '';
        const vdir = values['vdir'] ?? '';
        assert.equal(values['stmp'], posix.join(vdir, tempFileName(sidecarFileName(vname), pid)));
        assert.equal(values['vtmp'], posix.join(vdir, tempFileName(vname, pid)));
        for (const temp of [values['stmp'] ?? '', values['vtmp'] ?? '']) {
          const name = posix.basename(temp);
          assert.ok(name.endsWith(TEMP_SUFFIX));
          assert.equal(parseVersionFileName(name), undefined, `${name} reads as a version`);
          assert.equal(versionNameOfSidecar(name), undefined, `${name} reads as a sidecar`);
        }
      });

      it('links the sidecar into place before the version (Rule 10)', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        const fake = fakeLn(box);
        const { values } = checkpoint(box, file, { fakeBin: true });
        const vname = values['vname'] ?? '';
        const vdir = values['vdir'] ?? '';
        assert.deepEqual(lnTargets(fake), [posix.join(vdir, sidecarFileName(vname)), posix.join(vdir, vname)]);
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it("keeps the user's version byte for byte when it appears at the name right before the version link", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const userSidecar = serializeSidecar({ kind: 'disk' });
        const fake = fakeLn(box, { on: 'version', content: 'user save\n', sidecar: userSidecar });
        const { values } = checkpoint(box, file, { fakeBin: true });
        const taken = racedFor(fake);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
        assert.equal(fs.readFileSync(taken + META_SUFFIX, 'utf8'), userSidecar, "the user's sidecar changed");
        assert.notEqual(values['vname'], posix.basename(taken), 'the checkpoint kept the taken name');
        await assertRaceOutcome(box, file, taken, 'disk');
      });

      it("takes its sidecar back off the user's version when the version appears right before the sidecar link", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const fake = fakeLn(box, { on: 'sidecar', content: 'user save\n' });
        checkpoint(box, file, { fakeBin: true });
        const taken = racedFor(fake);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
        assert.ok(!fs.existsSync(taken + META_SUFFIX), "an agent sidecar was left on the user's version");
        await assertRaceOutcome(box, file, taken, 'save');
      });

      it('places the files with ln, not mv, so an existing name is never replaced', () => {
        assert.doesNotMatch(block('checkpoint'), /(^|[\s;&|])mv\s/m);
        assert.match(block('checkpoint'), /(^|[\s;&|])ln --/m);
      });

      it('never reuses the name of a version that exists, and leaves the user versions as they were', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent\n');
        const core = coreFor(box);
        const now = Math.floor(Date.now() / 1000) * 1000;
        const taken: string[] = [];
        for (let second = 0; second < 3; second++) {
          taken.push(await keep(core, file, now + second * 1000, `user ${second}\n`, { kind: second === 1 ? 'disk' : 'save' }));
        }
        const before = snapshot(path.join(box.root, '.history'));
        const { values } = checkpoint(box, file);
        const vname = values['vname'] ?? '';
        assert.ok(!taken.map((versionPath) => posix.basename(versionPath)).includes(vname), `reused ${vname}`);
        const after = snapshot(path.join(box.root, '.history'));
        for (const [relative, content] of Object.entries(before)) {
          assert.equal(after[relative], content, `the user's ${relative} changed`);
        }
        const versions = await core.listVersions(file);
        assert.equal(versions.length, 4);
        assert.equal(versions.filter((version) => version.source === 'agent').length, 1);
      });

      it('writes nothing and says so for a file bigger than the limit, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(MB + 1, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=1');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.match(output(result, 'checkpoint').stdout, /bigger than maxFileSizeMB/);
        assert.deepEqual(snapshot(path.join(box.root, '.history')), {});
        const outcome = await coreFor(box, { maxFileSizeMB: 1 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.deepEqual(outcome, { saved: false, reason: 'tooLarge' });
      });

      it('prints no error when it skips a file bigger than the limit that has no history yet', () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(MB + 1, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=1');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.equal(output(result, 'checkpoint').stderr, '');
      });

      it('writes a checkpoint of a file exactly at the limit, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(MB, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=1');
        checkpoint(box, file, { checkpoint: script });
        const versions = await coreFor(box, { maxFileSizeMB: 1 }).listVersions(file);
        assert.equal(versions.length, 1);
        const outcome = await coreFor(box, { maxFileSizeMB: 1 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.equal(outcome.saved, true);
      });

      it('writes a checkpoint of a big file when the limit is 0, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(6 * MB, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=0');
        checkpoint(box, file, { checkpoint: script });
        assert.equal((await coreFor(box, { maxFileSizeMB: 0 }).listVersions(file)).length, 1);
        const outcome = await coreFor(box, { maxFileSizeMB: 0 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.equal(outcome.saved, true);
      });

      it('writes nothing for a file bigger than a decimal limit of 0.5, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(10 * MB, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=0.5');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.match(cleanStdout(result, 'checkpoint'), /bigger than maxFileSizeMB/);
        assert.deepEqual(snapshot(path.join(box.root, '.history')), {});
        const outcome = await coreFor(box, { maxFileSizeMB: 0.5 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.deepEqual(outcome, { saved: false, reason: 'tooLarge' });
      });

      it('writes a checkpoint of a file exactly at a decimal limit of 0.5, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'small.bin');
        writeFile(file, Buffer.alloc(MB / 2, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=0.5');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.equal(output(result, 'checkpoint').stderr, '');
        assert.equal((await coreFor(box, { maxFileSizeMB: 0.5 }).listVersions(file)).length, 1);
        const outcome = await coreFor(box, { maxFileSizeMB: 0.5 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.equal(outcome.saved, true);
      });

      it('leaves the folder as it was and no temp file when the copy fails, and says no checkpoint was written', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        await keep(coreFor(box), file, past(0), 'user\n');
        const before = snapshot(path.join(box.root, '.history'));
        fakeCommand(box, 'cp', `for last; do :; done\nprintf 'partial' > "$last"\nexit 1`);
        const { result, values } = checkpoint(box, file, { fakeBin: true });
        assert.deepEqual(snapshot(path.join(box.root, '.history')), before);
        assert.match(output(result, 'checkpoint').stdout, /no checkpoint/);
        assert.equal(values['vname'], '', 'vname still names a checkpoint that was not written');
      });
    });

    describe('example', () => {
      covers('example');
      const EXAMPLE_ROOT = '/Users/me/projects/alpha';

      it('writes the checkpoint of src/parse.ts the code reads, prints its two files and the sidecar, and leaves no temp file', async () => {
        const box = makeBox('alpha');
        const original = block('example');
        assert.ok(original.includes(EXAMPLE_ROOT), `expected the example root ${EXAMPLE_ROOT} in the block`);
        const script = original.split(EXAMPLE_ROOT).join(box.root);
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        const from = formatTimestamp(Date.now());
        const result = run(box, [rawPart('example', script), show('vdir', 'name', 'ext', 'vname')], { shell });
        const to = formatTimestamp(Date.now());
        const values = vars(result);
        const loc = codeLocation(box, file);
        assert.equal(values['vdir'], loc.versionDir);
        assert.equal(values['name'], loc.name);
        assert.equal(values['ext'], loc.ext);

        const versions = await coreFor(box).listVersions(file);
        assert.equal(versions.length, 1);
        const version = versions[0];
        assert.ok(version);
        assert.equal(version.kind, 'checkpoint');
        assert.equal(version.source, 'agent');
        assert.equal(version.note, GUIDE_NOTE);
        assert.ok(version.timestamp >= from && version.timestamp <= to);
        assert.equal(posix.basename(version.versionPath), values['vname']);
        assert.deepEqual(fs.readFileSync(version.versionPath), fs.readFileSync(file));
        const meta: VersionMeta = { kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' };
        const vname = values['vname'] ?? '';
        assert.equal(cleanStdout(result, 'example'), `${vname}\n${sidecarFileName(vname)}\n${serializeSidecar(meta)}`);
        assert.deepEqual(fs.readdirSync(loc.versionDir).sort(), [vname, sidecarFileName(vname)].sort());
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it('finds the same version folder as the locate block for its own file in project mode', () => {
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'x\n');
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const viaExample = vars(run(box, [rawPart('example', script), show('vdir', 'name', 'ext')], { shell }));
        const viaLocate = vars(run(box, [...setAndLocate({ root: box.root, file }), show('vdir', 'name', 'ext')], { shell }));
        assert.deepEqual(viaExample, viaLocate);
      });

      it('places the files with ln, not mv, so an existing name is never replaced', () => {
        assert.doesNotMatch(block('example'), /(^|[\s;&|])mv\s/m);
        assert.match(block('example'), /(^|[\s;&|])ln --/m);
      });

      it("keeps the user's version and sidecar byte for byte when they appear at the name right before the version link", async () => {
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        const userSidecar = serializeSidecar({ kind: 'disk' });
        const fake = fakeLn(box, { on: 'version', content: 'user save\n', sidecar: userSidecar });
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script), show('vname')], { shell, fakeBin: true });
        const taken = racedFor(fake);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
        assert.equal(fs.readFileSync(taken + META_SUFFIX, 'utf8'), userSidecar, "the user's sidecar changed");
        assert.notEqual(vars(result)['vname'], posix.basename(taken));
        await assertRaceOutcome(box, file, taken, 'disk');
      });
    });

    describe('disk-check', () => {
      covers('disk-check');

      it("prints the newest version, its disk sidecar and that it equals the file after the extension's capture", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'edited\n');
        const core = coreFor(box);
        await keep(core, file, past(0), 'old\n');
        const newest = await keep(core, file, past(1), 'edited\n', { kind: 'disk' });
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('disk-check')], { shell });
        const lines = cleanStdout(result, 'disk-check');
        const sidecar = fs.readFileSync(newest + META_SUFFIX, 'utf8');
        assert.equal(lines, `${newest}\n${sidecar}the newest version equals the file\n`);
        const parsed = parseSidecar(sidecar);
        assert.ok(parsed.ok);
        assert.deepEqual(parsed.meta, { kind: 'disk' });
      });

      it('prints a save kind the code agrees with for a newest version without a sidecar', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'same\n');
        const newest = await keep(coreFor(box), file, past(0), 'same\n');
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('disk-check')], { shell });
        const lines = linesOf(cleanStdout(result, 'disk-check'));
        assert.equal(lines[0], newest);
        const parsed = parseSidecar(lines[1] ?? '');
        assert.ok(parsed.ok, `not a sidecar: ${lines[1] ?? ''}`);
        assert.equal(parsed.meta.kind, (await coreFor(box).listVersions(file))[0]?.kind);
        assert.equal(lines[2], 'the newest version equals the file');
      });

      it('shows the difference and does not claim equality when the file changed after the newest version', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'newer\n');
        const newest = await keep(coreFor(box), file, past(0), 'older\n', { kind: 'disk' });
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('disk-check')], { shell });
        const printed = cleanStdout(result, 'disk-check');
        assert.ok(printed.startsWith(`${newest}\n`));
        assert.ok(!printed.includes('the newest version equals the file'));
        assert.match(printed, /^-older$/m);
        assert.match(printed, /^\+newer$/m);
      });
    });

    describe('deleted and deleted-restore', () => {
      covers('deleted');
      covers('deleted-restore');

      /** History for files that are gone and one that is there, made by the code. Returns the deleted ones the code lists. */
      async function deletedHistory(box: Box, options: CoreOptions): Promise<string[]> {
        const core = coreFor(box, options);
        const kept = path.join(box.root, 'src', 'kept.ts');
        writeFile(kept, 'kept\n');
        await keep(core, kept, past(0), 'kept\n');
        const gone = path.join(box.root, 'src', 'gone.ts');
        await keep(core, gone, past(1), 'gone 1\n');
        await keep(core, gone, past(2), 'gone 2\n', { kind: 'checkpoint', note: 'before', source: 'agent' });
        await keep(core, path.join(box.root, 'src', 'sub dir', 'lost file.md'), past(3), '# lost\n');
        await keep(core, path.join(box.root, '.env.local'), past(4), 'A=1\n');
        await keep(core, path.join(box.root, 'Makefile'), past(5), 'all:\n');
        await keep(core, path.join(box.root, 'café.txt'), past(6), 'é\n');
        const loc = codeLocation(box, path.join(box.root, 'src', 'ghost.ts'), options);
        writeFile(path.join(loc.versionDir, tempFileName(versionFileName(loc, '20261120091000'), '3')), 'tmp\n');
        const deleted = (await core.listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath);
        assert.equal(deleted.length, 5);
        return byteSorted(deleted);
      }

      for (const mode of ['project', 'folder'] as const) {
        it(`lists every file with history but no source, once each and sorted, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const expected = await deletedHistory(box, options);
          const file = path.join(box.root, 'src', 'kept.ts');
          const result = run(box, [...setAndLocate({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
        });

        it(`lists only the sources the store reports as deleted, none from a file the store does not read as a version, in ${mode} mode`, async () => {
          const box = makeBox(`${SEARCH_TEXT} app`);
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const { file } = await messyStore(box, options);
          const expected = byteSorted(
            (await coreFor(box, options).listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath),
          );
          assert.deepEqual(expected, byteSorted([path.join(box.root, 'lib dir', 'gone.ts'), path.join(box.root, 'notes.md')]));
          const result = run(box, [...setAndLocate({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
        });
      }

      it('recreates a deleted file and its folder from the newest version, so the code no longer lists it as deleted', async () => {
        const box = makeBox();
        const options: CoreOptions = { mode: 'folder', folder: path.join(box.dir, 'store dir') };
        await deletedHistory(box, options);
        const core = coreFor(box, options);
        await keep(core, path.join(box.root, 'src', 'sub dir', 'lost file.md'), past(9), '# lost, newest\n');
        const file = path.join(box.root, 'src', 'sub dir', 'lost file.md');
        assert.ok(!fs.existsSync(path.dirname(file)), 'the fixture needs the folder of the deleted file to be gone too');
        const before = snapshot(path.join(box.dir, 'store dir'));
        const result = run(box, [...setAndLocate({ root: box.root, file, mode: 'folder', folder: options.folder ?? '' }), guidePart('deleted-restore')], {
          shell,
        });
        assert.equal(cleanStdout(result, 'deleted-restore'), '');
        assert.equal(fs.readFileSync(file, 'utf8'), '# lost, newest\n');
        assert.deepEqual(snapshot(path.join(box.dir, 'store dir')), before);
        const listed = (await core.listFiles(box.project)).find((history) => history.sourcePath === file);
        assert.equal(listed?.deleted, false);
      });

      it('takes the source from the version timestamp, not from an earlier _<14 digits> in the file name', async () => {
        const box = makeBox();
        const core = coreFor(box);
        const there = path.join(box.root, 'logs', 'log_20240101120000.txt');
        writeFile(there, 'there\n');
        await keep(core, there, past(0), 'there\n');
        await keep(core, path.join(box.root, 'logs', 'old_20230101000000_b.md'), past(1), 'gone\n');
        const expected = (await core.listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath);
        assert.deepEqual(expected, [path.join(box.root, 'logs', 'old_20230101000000_b.md')]);
        const result = run(box, [...setAndLocate({ root: box.root, file: there }), guidePart('deleted')], { shell });
        assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
      });

      it('refuses to overwrite the file when it exists again, and says so', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'back.ts');
        await keep(coreFor(box), file, past(0), 'old content\n');
        writeFile(file, 'new content\n');
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('deleted-restore')], { shell });
        assert.notEqual(cleanStdout(result, 'deleted-restore'), '', 'expected a line that says nothing was restored');
        assert.equal(fs.readFileSync(file, 'utf8'), 'new content\n');
      });

      it('keeps a file another writer recreates after the check and before the copy, says nothing was restored, and leaves the history alone', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'gone dir', 'back file.ts');
        await keep(coreFor(box), file, past(0), 'old content\n');
        assert.ok(!fs.existsSync(path.dirname(file)), 'the fixture needs the folder of the deleted file to be gone');
        // A fake mkdir: makes the folder, then, once, writes the other writer's file into it before the block copies.
        const mark = path.join(box.dir, 'mkdir race.txt');
        const realMkdir = spawnSync('/bin/sh', ['-c', 'command -v mkdir'], { encoding: 'utf8' }).stdout.trim();
        fakeCommand(
          box,
          'mkdir',
          [
            `${shQuote(realMkdir)} "$@" || exit $?`,
            `if [ ! -e ${shQuote(mark)} ]; then`,
            `  : > ${shQuote(mark)}`,
            `  printf '%s' theirs > ${shQuote(file)}`,
            'fi',
          ].join('\n'),
        );
        const before = snapshot(path.join(box.root, '.history'));
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('deleted-restore')], { shell, fakeBin: true });
        assert.ok(fs.existsSync(mark), 'the block never made the folder with mkdir, so the race never ran');
        assert.equal(fs.readFileSync(file, 'utf8'), 'theirs', 'the block replaced the file the other writer made');
        assert.notEqual(output(result, 'deleted-restore').stdout, '', 'expected a line that says nothing was restored');
        assert.deepEqual(snapshot(path.join(box.root, '.history')), before, 'the history changed');
      });

      it('creates neither the file nor its folder, and says so, when the file has no version', () => {
        const box = makeBox();
        const file = path.join(box.root, 'never dir', 'never.ts');
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('deleted-restore')], { shell });
        assert.notEqual(cleanStdout(result, 'deleted-restore'), '', 'expected a line that says nothing was restored');
        assert.ok(!fs.existsSync(path.dirname(file)), 'the folder was created');
      });
    });

    describe('settings', () => {
      covers('settings');

      it('prints the historyKeeper lines of .vscode/settings.json and nothing else', () => {
        const box = makeBox();
        writeFile(
          path.join(box.root, '.vscode', 'settings.json'),
          [
            '{',
            '  // history',
            '  "historyKeeper.storage.mode": "folder",',
            '  "editor.tabSize": 2,',
            '  "historyKeeperish": true,',
            '  // "historyKeeper.daysLimit": 7,',
            '  "historyKeeper.maxFileSizeMB": 0',
            '}',
            '',
          ].join('\n'),
        );
        const result = run(box, [guidePart('set'), assign({ root: box.root, file: path.join(box.root, 'a.ts') }), guidePart('settings')], { shell });
        assert.deepEqual(linesOf(cleanStdout(result, 'settings')), [
          '  "historyKeeper.storage.mode": "folder",',
          '  // "historyKeeper.daysLimit": 7,',
          '  "historyKeeper.maxFileSizeMB": 0',
        ]);
      });

      it('prints nothing, not even an error, when the project has no settings file', () => {
        const box = makeBox();
        const result = run(box, [guidePart('set'), assign({ root: box.root, file: path.join(box.root, 'a.ts') }), guidePart('settings')], { shell });
        assert.equal(cleanStdout(result, 'settings'), '');
      });
    });

    describe('project-json', () => {
      covers('project-json');

      for (const [what, rootName] of [
        ['a space in its name', 'my app'],
        ['a non-ASCII name', 'café app'],
      ] as const) {
        it(`finds only the project.json that names the root, for a root with ${what}`, async () => {
          const box = makeBox(rootName);
          const folder = path.join(box.dir, 'store dir');
          const others: ProjectInfo[] = [
            { name: `${rootName} 2`, root: `${box.root} 2` },
            { name: 'other', root: path.join(box.dir, 'other') },
          ];
          const projects = [box.project, ...others];
          const core = coreFor(box, { mode: 'folder', folder, projects });
          for (const project of projects) {
            await keep(core, path.join(project.root, 'a.ts'), past(0), 'a\n');
          }
          const expected = posix.join(projectStorageRoot(box.project, storageTarget('folder', folder), posix), PROJECT_FILE);
          assert.ok(fs.existsSync(expected), 'the code wrote no project.json');
          const result = run(
            box,
            [...setAndLocate({ root: box.root, file: path.join(box.root, 'a.ts'), mode: 'folder', folder }), guidePart('project-json')],
            { shell },
          );
          assert.deepEqual(linesOf(cleanStdout(result, 'project-json')), [expected]);
        });
      }

      it('looks in the expanded folder when the storage folder starts with ~/', async () => {
        const box = makeBox();
        const core = coreFor(box, { mode: 'folder', folder: '~/hk store' });
        await keep(core, path.join(box.root, 'a.ts'), past(0), 'a\n');
        const result = run(
          box,
          [...setAndLocate({ root: box.root, file: path.join(box.root, 'a.ts'), mode: 'folder', folder: '~/hk store' }), guidePart('project-json')],
          { shell },
        );
        const expected = posix.join(projectStorageRoot(box.project, storageTarget('folder', path.join(box.dir, 'hk store')), posix), PROJECT_FILE);
        assert.deepEqual(linesOf(cleanStdout(result, 'project-json')), [expected]);
      });
    });

    describe('cleanup', () => {
      covers('cleanup');

      /** The user's history of `file` and an earlier agent checkpoint of another file, all made by the code. */
      async function mixedHistory(box: Box, file: string): Promise<{ userCheckpoint: string; escapedNote: string; otherAgent: string }> {
        const core = coreFor(box);
        writeFile(file, 'current\n');
        await keep(core, file, past(0), 'saved\n');
        await keep(core, file, past(1), 'disk\n', { kind: 'disk' });
        const userCheckpoint = await keep(core, file, past(2), 'mine\n', { kind: 'checkpoint', note: 'my own checkpoint' });
        const escapedNote = await keep(core, file, past(3), 'quoted\n', { kind: 'checkpoint', note: 'copy "source": "agent" here' });
        await keep(core, file, past(4), 'restore\n', { kind: 'beforeRestore' });
        const otherAgent = await keep(core, path.join(box.root, 'src', 'other.ts'), past(5), 'other\n', {
          kind: 'checkpoint',
          note: 'earlier',
          source: 'agent',
        });
        return { userCheckpoint, escapedNote, otherAgent };
      }

      /** Every sidecar under `dir` the code reads with `source: agent`. */
      function agentSidecars(dir: string): string[] {
        return Object.keys(snapshot(dir))
          .filter((relative) => relative.endsWith(META_SUFFIX))
          .map((relative) => path.join(dir, relative))
          .filter((sidecar) => {
            const parsed = parseSidecar(fs.readFileSync(sidecar, 'utf8'));
            return parsed.ok && parsed.meta.source === 'agent';
          });
      }

      it("lists every agent sidecar, then deletes this session's checkpoint and its sidecar and nothing else", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        const { otherAgent } = await mixedHistory(box, file);
        const hist = path.join(box.root, '.history');
        const before = snapshot(hist);
        const versionsBefore = await coreFor(box).listVersions(file);
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('checkpoint'), show('vname'), guidePart('cleanup')], { shell });
        const vname = vars(result)['vname'] ?? '';
        const written = path.join(codeLocation(box, file).versionDir, vname);
        const listed = linesOf(cleanStdout(result, 'cleanup'));
        assert.deepEqual(byteSorted(listed), byteSorted([written + META_SUFFIX, otherAgent + META_SUFFIX]));
        assert.ok(!fs.existsSync(written), 'the checkpoint is still there');
        assert.ok(!fs.existsSync(written + META_SUFFIX), 'its sidecar is still there');
        assert.deepEqual(snapshot(hist), before);
        assert.deepEqual(await coreFor(box).listVersions(file), versionsBefore);
      });

      it('lists exactly the sidecars the code reads as source agent, not one whose note quotes it', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        await mixedHistory(box, file);
        const hist = path.join(box.root, '.history');
        const result = run(box, [...setAndLocate({ root: box.root, file }), assign({ vname: 'none_20000101000000.ts' }), guidePart('cleanup')], {
          shell,
        });
        const cleanup = output(result, 'cleanup');
        assert.deepEqual(byteSorted(linesOf(cleanup.stdout)), byteSorted(agentSidecars(hist)));
      });

      for (const which of ['userCheckpoint', 'escapedNote'] as const) {
        it(`deletes nothing when vname names a user's version (${which})`, async () => {
          const box = makeBox();
          const file = path.join(box.root, 'src', 'a.ts');
          const made = await mixedHistory(box, file);
          const hist = path.join(box.root, '.history');
          const before = snapshot(hist);
          run(box, [...setAndLocate({ root: box.root, file }), assign({ vname: posix.basename(made[which]) }), guidePart('cleanup')], { shell });
          assert.deepEqual(snapshot(hist), before);
        });
      }
    });

    // HK-20: the store reads folders at most 64 levels below a storage root (the root is level 0) and skips deeper
    // ones, so a version file sits at most 65 levels below $hist. The project-wide blocks must stop at the same place.
    describe('HK-20: project-wide blocks stop where the store stops reading', () => {
      /** Folder levels the store still reads below a storage root. */
      const READ_DEPTH = 64;

      /** A storage root with an agent checkpoint at the top, one in a folder 64 levels down and one 65 levels down. */
      interface DepthStore {
        /** A project file with no history, for the blocks' `$file`. */
        readonly file: string;
        /** The version in the folder 64 levels below the storage root. */
        readonly atLimit: string;
        /** The version in the folder 65 levels below the storage root. */
        readonly pastLimit: string;
      }

      /** `count` nested folders named `d` under `root`, short so 65 levels stay far below PATH_MAX. */
      function nested(root: string, count: number): string {
        return path.join(root, ...Array.from({ length: count }, () => 'd'));
      }

      /**
       * Agent checkpoints made by the code, all saved today with the search text and no source file on disk: one at
       * the top of the project, one whose folder is 64 levels below the storage root, one 65 levels below it.
       */
      async function depthStore(box: Box, options: CoreOptions): Promise<DepthStore> {
        const core = coreFor(box, options);
        const made = { kind: 'checkpoint', note: 'deep', source: 'agent' } as const;
        await keep(core, path.join(box.root, 'top.ts'), todayAt(0, 0, 3), `${SEARCH_TEXT} top\n`, made);
        const atLimitSource = path.join(nested(box.root, READ_DEPTH), 'a.ts');
        const pastLimitSource = path.join(nested(box.root, READ_DEPTH + 1), 'b.ts');
        const atLimit = await keep(core, atLimitSource, todayAt(0, 0, 5), `${SEARCH_TEXT} at the limit\n`, made);
        const pastLimit = await keep(core, pastLimitSource, todayAt(0, 0, 7), `${SEARCH_TEXT} past the limit\n`, made);
        for (const [source, levels] of [
          [atLimitSource, READ_DEPTH],
          [pastLimitSource, READ_DEPTH + 1],
        ] as const) {
          const loc = codeLocation(box, source, options);
          const depth = path.relative(loc.storageRoot, loc.versionDir).split(path.sep).length;
          assert.equal(depth, levels, `the fixture's version folder of ${source} is ${depth} levels below the storage root`);
        }
        const listed = (await storeVersions(box, options)).map((version) => version.versionPath);
        assert.ok(listed.includes(atLimit), 'the store does not list the version 64 levels down');
        assert.ok(fs.existsSync(pastLimit), 'the code kept no version 65 levels down');
        assert.ok(!listed.includes(pastLimit), 'the store lists the version 65 levels down');
        return { file: path.join(box.root, 'src', 'none.ts'), atLimit, pastLimit };
      }

      /** Fails unless `listed` names `atLimit` and not `pastLimit`. */
      function assertBoundary(listed: readonly string[], store: DepthStore): void {
        assert.ok(listed.includes(store.atLimit), `the block missed the version 64 levels down:\n${listed.join('\n')}`);
        assert.ok(!listed.includes(store.pastLimit), 'the block listed the version 65 levels down, which the store does not read');
      }

      for (const mode of ['project', 'folder'] as const) {
        it(`HK-20: recover-project lists the version 64 levels down and not the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const expected = (await storeVersions(box, options))
            .map((version) => version.versionPath)
            .filter((versionPath) => fs.readFileSync(versionPath, 'utf8').includes(SEARCH_TEXT));
          const result = run(box, [...setAndLocate({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }), guidePart('recover-project')], {
            shell,
          });
          const listed = linesOf(cleanStdout(result, 'recover-project'));
          assertBoundary(listed, store);
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
        });

        it(`HK-20: recent lists today's version 64 levels down and not the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const todayStamp = formatTimestamp(todayAt(12, 0, 0)).slice(0, 8);
          const expected = (await storeVersions(box, options))
            .filter((version) => version.timestamp.startsWith(todayStamp))
            .sort((a, b) => b.time - a.time)
            .map((version) => version.versionPath);
          const result = run(box, [...setAndLocate({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }), guidePart('recent')], { shell });
          const recent = output(result, 'recent');
          assert.equal(recent.stderr, '');
          const listed = recent.stdout.split('\n').filter((line) => line.startsWith('/'));
          assertBoundary(listed, store);
          assert.deepEqual(listed, expected);
        });

        it(`HK-20: deleted lists the source of the version 64 levels down and not of the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const expected = byteSorted(
            (await coreFor(box, options).listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath),
          );
          const atLimitSource = path.join(nested(box.root, READ_DEPTH), 'a.ts');
          const pastLimitSource = path.join(nested(box.root, READ_DEPTH + 1), 'b.ts');
          const result = run(box, [...setAndLocate({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          const listed = linesOf(cleanStdout(result, 'deleted'));
          assert.ok(listed.includes(atLimitSource), `the block missed the source 64 levels down:\n${listed.join('\n')}`);
          assert.ok(!listed.includes(pastLimitSource), 'the block listed the source 65 levels down, which the store does not read');
          assert.deepEqual(listed, expected);
        });

        it(`HK-20: cleanup lists the agent sidecar 64 levels down and not the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const expected = (await storeVersions(box, options))
            .filter((version) => version.source === 'agent')
            .map((version) => version.versionPath + META_SUFFIX);
          const result = run(
            box,
            [
              ...setAndLocate({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }),
              assign({ vname: 'none_20000101000000.ts' }),
              guidePart('cleanup'),
            ],
            { shell },
          );
          const listed = linesOf(output(result, 'cleanup').stdout);
          assert.ok(listed.includes(store.atLimit + META_SUFFIX), `the block missed the sidecar 64 levels down:\n${listed.join('\n')}`);
          assert.ok(!listed.includes(store.pastLimit + META_SUFFIX), 'the block listed the sidecar 65 levels down, which the store does not read');
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
        });
      }
    });
  });
}
