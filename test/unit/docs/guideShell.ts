// The harness of the agents guide's shell tests: the guide's fences and named blocks, disposable boxes with fake
// commands, the storage code as the oracle, and a runner that keeps each part's output apart. Shared by
// agentsGuideCommands.test.ts and agentsGuideArchives.test.ts. Not a test file.
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import { splitArchiveRelative } from '../../../src/core/storage/archivePaths';
import { HistoryCore } from '../../../src/core/storage/historyCore';
import { locate, resolveStorageFolder, storageTarget } from '../../../src/core/storage/layout';
import { formatTimestamp, parseVersionFileName, TEMP_SUFFIX } from '../../../src/core/storage/names';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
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
} from '../../../src/model';
import { hasTool } from '../archive/zipTools';
import { RecordingLog } from '../storage/fakeFileSystem';
import { defaultStoreSettings, localTime } from '../storage/helpers';
import { NodeFileSystem } from '../storage/nodeFileSystem';

export const posix = path.posix;
/** The repository root, from `out/test/unit/docs`. */
export const REPO = path.resolve(__dirname, '../../../..');
export const GUIDE = fs.readFileSync(path.join(REPO, 'docs', 'agents-history-keeper.md'), 'utf8');
export const MANIFEST = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { publisher: string; name: string };
export const SHELL_LANGS = ['sh', 'bash', 'shell', 'zsh', 'console'];
export const MARKER = /^\s*<!-- sh: (\S+) -->\s*$/;
/** The guide's own note in the checkpoint and example blocks. */
export const GUIDE_NOTE = 'Before splitting parse()';
export const MB = 1024 * 1024;

// Guide text

/** One fenced block of the guide: its info string, its body dedented as Markdown reads it, and its name marker. */
export interface Fence {
  readonly lang: string;
  readonly body: string;
  /** 1-based line of the opening fence. */
  readonly line: number;
  /** The NAME of a `<!-- sh: NAME -->` line right above the fence. */
  readonly marker?: string;
}

/** Every fenced block of `text`, indented ones (under list items) included. */
export function fences(text: string): Fence[] {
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
export function shFences(): Fence[] {
  return fences(GUIDE).filter((fence) => fence.lang === 'sh');
}

/**
 * The names of the `sh` blocks the tests run, filled while mocha loads the spec files, before any test runs. Every
 * spec file that runs blocks records them here, so the coverage checks see the blocks of all of them.
 */
export const COVERED = new Set<string>();

/** Records that the tests of the enclosing `describe` run block `name`. */
export function covers(name: string): void {
  COVERED.add(name);
}

/** The body of the `sh` block named `name`, or a failed assertion. */
export function block(name: string): string {
  const found = shFences().filter((fence) => fence.marker === name);
  assert.equal(found.length, 1, `expected one sh block marked <!-- sh: ${name} -->, found ${found.length}`);
  return found[0]?.body ?? '';
}

/** `block(name)` with the line that matches `line` replaced by `replacement`, or a failed assertion when none does. */
export function blockWithLine(name: string, line: RegExp, replacement: string): string {
  const body = block(name);
  assert.match(body, line, `expected a line matching ${String(line)} in the ${name} block`);
  return body.replace(line, () => replacement);
}

/** The text of the guide under the `## heading` line, up to the next `## ` heading. */
export function guideSection(heading: string): string {
  const start = GUIDE.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `no "## ${heading}" section in the guide`);
  const next = GUIDE.indexOf('\n## ', start + 1);
  return GUIDE.slice(start, next < 0 ? undefined : next);
}

// Sandboxes

/** A disposable folder with a space in its name: HOME and working dir of the shell, with a project in it. */
export interface Box {
  readonly dir: string;
  /** The project's folder, `<dir>/my app` by default. */
  readonly root: string;
  readonly project: ProjectInfo;
  /** Where the runner keeps each part's output, outside every storage root. */
  readonly out: string;
  /** Put first on PATH when a test needs fake commands. */
  readonly bin: string;
  /** The shell's TMPDIR, outside the project: where the view block makes its scratch folder. */
  readonly tmp: string;
}

const boxes: string[] = [];

/** A new box under the OS temp folder, removed after the test. */
export function makeBox(rootName = 'my app'): Box {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk guide '));
  boxes.push(dir);
  const root = path.join(dir, rootName);
  const out = path.join(dir, 'shell out');
  const bin = path.join(dir, 'fake bin');
  const tmp = path.join(dir, 'tmp dir');
  for (const folder of [root, out, bin, tmp]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return { dir, root, project: { name: rootName, root }, out, bin, tmp };
}

/** Removes every box made since the last call. */
export function removeBoxes(): void {
  for (const dir of boxes.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes `content` to `file`, creating its folders. */
export function writeFile(file: string, content: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Writes an executable `name` into the box's `bin` that runs `body` with `/bin/sh`. */
export function fakeCommand(box: Box, name: string, body: string): void {
  const file = path.join(box.bin, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

/** The path of the real command `name` on the test's PATH, or a failed assertion. */
export function realCommand(name: string): string {
  const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  assert.ok(found !== '', `${name} is not on the PATH`);
  return found;
}

/**
 * What a fake link command does once, the first time it links a sidecar or a version, before it runs the real one:
 * the extension writes the user's version (and sidecar) at that name, or a folder appears at the exact name.
 */
export type LinkRace =
  | {
      /** Which link the race comes before. */
      readonly on: 'sidecar' | 'version';
      /** The user's version the extension writes at the name the block is about to take. */
      readonly content: string;
      /** The user's sidecar the extension writes with it, over whatever is there. */
      readonly sidecar?: string;
    }
  | {
      /** Which link the race comes before. */
      readonly on: 'sidecar' | 'version';
      /** An empty folder appears at the exact name the block is about to link. */
      readonly folder: true;
    };

/** The fake link commands in the box: where they log their calls, and where they record the path they raced for. */
export interface FakeLink {
  readonly log: string;
  readonly mark: string;
}

/** The commands a block may publish a file with, `link` and `ln`: the fakes stand in for both. */
const LINK_COMMANDS: readonly string[] = ['link', 'ln'];

/**
 * Puts a fake `link` and a fake `ln` first on the box's PATH. Each logs every call as one line of tab-separated
 * arguments, plays `race` once when given (both share one mark, so it runs once in all), then runs the real command.
 * The race stands for History Keeper saving a version at the same name between the block's check and its link (or,
 * for a restore, another writer creating the target), or for a folder taking the name.
 */
export function fakeLink(box: Box, race?: LinkRace): FakeLink {
  const log = path.join(box.dir, 'link log.txt');
  const mark = path.join(box.dir, 'link race.txt');
  for (const command of LINK_COMMANDS) {
    let real: string;
    try {
      real = realCommand(command);
    } catch {
      continue;
    }
    const lines = ['for last; do :; done', `( IFS='\t'; printf '%s\\n' "$*" ) >> ${shQuote(log)}`];
    if (race !== undefined) {
      lines.push(
        `case $last in *${META_SUFFIX}) call=sidecar ;; *) call=version ;; esac`,
        `if [ ! -e ${shQuote(mark)} ] && [ "$call" = ${race.on} ]; then`,
        ...('folder' in race
          ? [`  printf '%s' "$last" > ${shQuote(mark)}`, '  mkdir -- "$last"']
          : [
              `  v=\${last%${META_SUFFIX}}`,
              `  printf '%s' "$v" > ${shQuote(mark)}`,
              `  printf '%s' ${shQuote(race.content)} > "$v"`,
              ...(race.sidecar === undefined ? [] : [`  printf '%s' ${shQuote(race.sidecar)} > "$v${META_SUFFIX}"`]),
            ]),
        'fi',
      );
    }
    lines.push(`exec ${shQuote(real)} "$@"`);
    fakeCommand(box, command, lines.join('\n'));
  }
  return { log, mark };
}

/** The path the fake link commands raced for, or a failed assertion when the race never ran. */
export function racedFor(fake: FakeLink): string {
  assert.ok(fs.existsSync(fake.mark), 'the block never linked a file, so the race never ran');
  return fs.readFileSync(fake.mark, 'utf8');
}

/** The calls of the fake link commands, in order, each as its arguments. */
export function linkCalls(fake: FakeLink): string[][] {
  return fs.existsSync(fake.log) ? linesOf(fs.readFileSync(fake.log, 'utf8')).map((line) => line.split('\t')) : [];
}

/** The targets the fake link commands were called with, in order: the last argument of each call. */
export function linkTargets(fake: FakeLink): string[] {
  return linkCalls(fake).map((args) => args[args.length - 1] ?? '');
}

/**
 * The commands of a shell block: its lines with comments dropped, so a comment that names a command doesn't count as
 * running it. A `#` counts as a comment only at the start of a line or after a space, as `sh` reads it.
 */
export function commandText(body: string): string {
  return body
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
    .join('\n');
}

/** Puts a fake `sleep` first on the box's PATH that returns at once and logs its arguments. Returns the log's path. */
export function fakeSleep(box: Box): string {
  const log = path.join(box.dir, 'sleep log.txt');
  fakeCommand(box, 'sleep', `printf '%s\\n' "$*" >> ${shQuote(log)}`);
  return log;
}

/** The lines a fake command logged, none when it never ran. */
export function logLines(log: string): string[] {
  return fs.existsSync(log) ? linesOf(fs.readFileSync(log, 'utf8')) : [];
}

/** Every file under `dir`, relative path to base64 content, so a test can tell whether anything changed. */
export function snapshot(dir: string): Record<string, string> {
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
export function tempFilesUnder(dir: string): string[] {
  return Object.keys(snapshot(dir)).filter((file) => file.endsWith(TEMP_SUFFIX));
}

/**
 * Every file, folder and link under `dir`, as relative paths, with each file's content: a test can tell whether a block
 * made anything, an empty folder included. The box's runner and fake-command folders are left out.
 */
export function treeOf(dir: string): Record<string, string> {
  const skip = new Set(['shell out', 'fake bin']);
  const result: Record<string, string> = {};
  const walk = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      const relative = path.relative(dir, full);
      if (folder === dir && skip.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        result[`${relative}/`] = '';
        walk(full);
      } else if (entry.isSymbolicLink()) {
        result[relative] = `-> ${fs.readlinkSync(full)}`;
      } else {
        result[relative] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  if (fs.existsSync(dir)) {
    walk(dir);
  }
  return result;
}

/** Strings in byte order, as `LC_ALL=C sort` puts them. */
export function byteSorted(values: readonly string[]): string[] {
  return [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/** The lines of `text`, without the empty one after a final newline. */
export function linesOf(text: string): string[] {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

// The code as the oracle

/**
 * The storage folder of an empty `historyKeeper.storage.folder` for the VS Code build `host` (`Code`, `Code - Insiders`)
 * under `home`: the build's global storage of the extension (`<publisher>.<name>` from package.json) plus the code's own
 * subfolder, in the system's app-data folder.
 */
export function defaultStorageFolder(home: string, host = 'Code'): string {
  const appData = process.platform === 'darwin' ? posix.join(home, 'Library', 'Application Support') : posix.join(home, '.config');
  return userStorageFolder(posix.join(appData, host));
}

/** The extension's storage folder under a VS Code user-data folder `dataDir`, the folder that holds `User`. */
export function userStorageFolder(dataDir: string): string {
  return posix.join(dataDir, 'User', 'globalStorage', `${MANIFEST.publisher}.${MANIFEST.name}`, DEFAULT_STORAGE_SUBFOLDER);
}

/** The settings and projects a `HistoryCore` oracle runs with. */
export interface CoreOptions {
  readonly mode?: StorageMode;
  /** `historyKeeper.storage.folder` as the user writes it. */
  readonly folder?: string;
  readonly maxFileSizeMB?: number;
  readonly projects?: readonly ProjectInfo[];
  /** Keep versions in monthly archives on the real disk (`storage.archive` `monthly` with the node archive port). */
  readonly archive?: boolean;
  /** Archive limits for this core, like a small `maxEntries` that makes a month continue in a second part. */
  readonly tunables?: Partial<ArchiveTunables>;
}

/** A `HistoryCore` over the real disk of the box, HOME at the box, keeping every version it is given. */
export function coreFor(box: Box, options: CoreOptions = {}): HistoryCore {
  const settings = {
    ...defaultStoreSettings(),
    storageMode: options.mode ?? 'project',
    storageFolder: options.folder ?? '',
    maxFileSizeMB: options.maxFileSizeMB ?? DEFAULT_SETTINGS.maxFileSizeMB,
    daysLimit: 0,
    maxVersionsPerFile: 0,
    // No size trim either, so the box keeps every version a guide block writes.
    storageMaxSizeMB: 0,
    mergeWindow: 0,
    skipUnchanged: false,
    ...(options.archive === true ? { storageArchive: 'monthly' as const } : {}),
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
    ...(options.archive === true
      ? {
          archive: {
            files: new NodeArchiveFiles(),
            host: nodeArchiveHost(),
            mayWriteArchives: () => true,
            ...(options.tunables === undefined ? {} : { tunables: options.tunables }),
          },
        }
      : {}),
  });
}

/** Where the code keeps the versions of `file`, for the box's project and these options. */
export function codeLocation(box: Box, file: string, options: CoreOptions = {}): FileLocation {
  const folder = resolveStorageFolder(options.folder ?? '', box.dir, defaultStorageFolder(box.dir), posix).folder;
  return locate(file, options.projects ?? [box.project], storageTarget(options.mode ?? 'project', folder), posix);
}

/** What a version made through the code carries besides its content. */
export interface KeepOptions {
  readonly kind?: VersionKind;
  readonly note?: string;
  readonly source?: 'agent';
}

/** Saves a version of `sourcePath` with `content` at `time` through the code. Returns its path. */
export async function keep(core: HistoryCore, sourcePath: string, time: number, content: string | Uint8Array, options: KeepOptions = {}): Promise<string> {
  const outcome = await core.saveVersion(sourcePath, {
    kind: options.kind ?? 'save',
    content: typeof content === 'string' ? new TextEncoder().encode(content) : content,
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
export function past(minute: number): number {
  return localTime(2026, 11, 20, 9, minute, 0);
}

/** A local time today. */
export function todayAt(hour: number, minute: number, second: number): number {
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, second).getTime();
}

/** The search text of the recover blocks. */
export const SEARCH_TEXT = 'parseConfig';

/** A storage root with versions made by the code and files the store doesn't read as versions, all with the text. */
export interface MessyStore {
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
export async function messyStore(box: Box, options: CoreOptions): Promise<MessyStore> {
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
export async function storeVersions(box: Box, options: CoreOptions): Promise<Version[]> {
  return (await coreFor(box, options).listFiles(box.project)).flatMap((history) => history.versions);
}

/**
 * Where a version of the code sits in the plain layout of `storageRoot`: a plain version's own path, and for an archived
 * one (`<root>/history-YYYY-MM.zip/<entry>`) the path its entry takes when it is extracted into the root, `<root>/<entry>`.
 */
export function layoutPath(storageRoot: string, version: Version): string {
  const split = splitArchiveRelative(storageRoot, posix.relative(storageRoot, version.versionPath), posix);
  return split === undefined ? version.versionPath : posix.join(storageRoot, ...split.entryName.split('/'));
}

/**
 * After a race for the version name `taken`: the code reads the user's version there with its own kind and no source,
 * and exactly one agent checkpoint of `file`, under another name, with the guide's note and the file's content. No temp
 * file is left.
 */
export async function assertRaceOutcome(box: Box, file: string, taken: string, userKind: VersionKind): Promise<void> {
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
export interface Part {
  readonly key: string;
  readonly script: string;
}

/** The guide block `name`, unchanged. */
export function guidePart(name: string): Part {
  return { key: name, script: block(name) };
}

/** Lines the test adds, under `key`. */
export function rawPart(key: string, script: string): Part {
  return { key, script };
}

/** `text` in single quotes for `sh`. */
export function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Variable assignments, the values quoted, as an agent fills in the set block. */
export function assign(values: Readonly<Record<string, string>>): Part {
  return rawPart(
    'assign',
    Object.entries(values)
      .map(([name, value]) => `${name}=${shQuote(value)}`)
      .join('\n'),
  );
}

/** Prints `name=value` for each variable under the part key `key`, read back by `vars(result, key)`. */
export function showAs(key: string, ...names: string[]): Part {
  return rawPart(key, names.map((name) => `printf '%s=%s\\n' ${name} "$${name}"`).join('\n'));
}

/** Prints `name=value` for each variable, read back by `vars`. */
export function show(...names: string[]): Part {
  return showAs('vars', ...names);
}

/** What one part printed and its exit status. */
export interface PartOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number;
}

/** The outputs of a run, by part key; a key used twice gets `#2`. */
export interface RunResult {
  readonly parts: ReadonlyMap<string, PartOutput>;
}

/** How a program runs. */
export interface RunOptions {
  /** The POSIX shell to run it with. */
  readonly shell: string;
  /** Put the box's fake `bin` first on PATH. */
  readonly fakeBin?: boolean;
  /** The PATH to run with in place of the test's own, before the fake `bin` when that is on. */
  readonly path?: string;
  /** The shell's TMPDIR. Default: the box's `tmp`, so a view the blocks make stays in the box. */
  readonly tmpdir?: string;
}

/**
 * Runs the parts in one shell, in order, with HOME and the working dir at the box and TMPDIR in it. Each part runs in a
 * `{ }` group in the same shell, so variables and functions carry over, with its output and status kept apart.
 */
export function run(box: Box, parts: readonly Part[], options: RunOptions): RunResult {
  const keys: string[] = [];
  const script = parts
    .map((part, index) => {
      const file = (suffix: string): string => shQuote(path.join(box.out, `${index}.${suffix}`));
      const count = keys.filter((key) => key === part.key || key.startsWith(`${part.key}#`)).length;
      keys.push(count === 0 ? part.key : `${part.key}#${count + 1}`);
      return `{\n${part.script}\n} > ${file('out')} 2> ${file('err')}\nprintf '%s' "$?" > ${file('status')}`;
    })
    .join('\n');
  const basePath = options.path ?? process.env['PATH'] ?? '/usr/bin:/bin';
  const timeZone = process.env['TZ'];
  const result = spawnSync(options.shell, ['-c', script], {
    cwd: box.dir,
    env: {
      PATH: options.fakeBin === true ? `${box.bin}${path.delimiter}${basePath}` : basePath,
      HOME: box.dir,
      TMPDIR: options.tmpdir ?? box.tmp,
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
export function output(result: RunResult, key: string): PartOutput {
  const found = result.parts.get(key);
  assert.ok(found, `no part ${key} in the run`);
  return found;
}

/** The stdout of part `key`, after checking it wrote nothing to stderr. */
export function cleanStdout(result: RunResult, key: string): string {
  const found = output(result, key);
  assert.equal(found.stderr, '', `the ${key} block wrote to stderr`);
  return found.stdout;
}

/** The variables a `show` (or `showAs(key)`) part printed. */
export function vars(result: RunResult, key = 'vars'): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of linesOf(cleanStdout(result, key))) {
    const eq = line.indexOf('=');
    values[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return values;
}

/** What `setAndLocate` fills in. */
export interface SetValues {
  readonly root: string;
  readonly file: string;
  readonly mode?: StorageMode;
  readonly folder?: string;
}

/** The set block followed by the test's own values, then the locate block: what every block but example needs first. */
export function setAndLocate(values: SetValues): Part[] {
  return [
    guidePart('set'),
    assign({ root: values.root, file: values.file, mode: values.mode ?? 'project', folder: values.folder ?? '' }),
    guidePart('locate'),
  ];
}

/** The zip tools a test can force after the zip-tools block. */
export type ZipToolName = 'unzip' | 'python3';

/**
 * Skips the running test with a logged reason when neither unzip nor python3 is on the PATH: the blocks then can't read
 * an archive at all. A test that needs one tool in particular uses `requireTool` for it.
 */
export function requireAnyZipTool(context: Mocha.Context): void {
  if (!hasTool('unzip') && !hasTool('python3')) {
    console.log('      skipped: neither unzip nor python3 is installed');
    context.skip();
  }
}

/** Set, locate and zip-tools, then `zip_tool` forced when `tool` is given: what a block that reads archives by name needs. */
export function zipParts(values: SetValues, tool?: ZipToolName): Part[] {
  return [...setAndLocate(values), guidePart('zip-tools'), ...(tool === undefined ? [] : [rawPart('tool', `zip_tool=${tool}`)])];
}

/** `zipParts`, then the view block (or `view` in its place): what the reading blocks need first. */
export function viewParts(values: SetValues, options: { tool?: ZipToolName; view?: string } = {}): Part[] {
  return [...zipParts(values, options.tool), options.view === undefined ? guidePart('view') : rawPart('view', options.view)];
}

/** The part key of `viewVars`. */
const VIEW_VARS = 'view vars';

/** Prints the view and store variables, for `unview` and `viewVarsOf`. Put it last. */
export function viewVars(): Part {
  return showAs(VIEW_VARS, 'view', 'store', 'store_vdir', 'hist', 'vdir');
}

/** The variables `viewVars` printed. */
export function viewVarsOf(result: RunResult): Record<string, string> {
  return vars(result, VIEW_VARS);
}

/**
 * `text` with the view's paths turned back into the store's: every `<view>` becomes `<store>`. A view path stands for
 * the same relative path in the store's plain layout, which `layoutPath` gives for the code's versions.
 */
export function unview(result: RunResult, text: string): string {
  const { view, store } = viewVarsOf(result);
  assert.ok(view !== undefined && view !== '', 'the view block set no view');
  assert.ok(store !== undefined && store !== '', 'the locate block set no store');
  return text.split(view).join(store);
}

/** The POSIX shells to run blocks with: `/bin/sh`, and `dash` too when it is a different shell. */
export function shells(): string[] {
  const found = ['/bin/sh'];
  for (const candidate of ['/bin/dash', '/usr/bin/dash']) {
    if (fs.existsSync(candidate) && !found.some((shell) => fs.realpathSync(shell) === fs.realpathSync(candidate))) {
      found.push(candidate);
      break;
    }
  }
  return found;
}
