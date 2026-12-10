// The agents guide's blocks for monthly archives (zip-tools, view, view-drop) and the blocks that changed for them,
// run with a POSIX `sh` over real archives that History Keeper's own writer made, and checked against the storage code.
// Each zip tool branch runs where the tool exists, and skips with a logged reason where it doesn't.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Archives, type NewEntry } from '../../../src/core/archive/archives';
import { parseArchiveFileName } from '../../../src/core/archive/names';
import { splitArchiveRelative } from '../../../src/core/storage/archivePaths';
import type { HistoryCore } from '../../../src/core/storage/historyCore';
import { formatTimestamp, versionFileName } from '../../../src/core/storage/names';
import { serializeSidecar } from '../../../src/core/storage/sidecar';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { META_SUFFIX, type FileLocation, type StorageMode, type Version } from '../../../src/model';
import { crc32, zipBytes } from '../archive/lockTestKit';
import { noise } from '../archive/writerHelpers';
import { requireTool } from '../archive/zipTools';
import { RecordingLog } from '../storage/fakeFileSystem';
import { localTime } from '../storage/helpers';
import {
  assign,
  block,
  blockWithLine,
  byteSorted,
  cleanStdout,
  codeLocation,
  coreFor,
  covers,
  fakeCommand,
  fakeLink,
  fakeSleep,
  GUIDE_NOTE,
  guidePart,
  keep,
  layoutPath,
  linesOf,
  linkCalls,
  logLines,
  makeBox,
  output,
  posix,
  racedFor,
  rawPart,
  realCommand,
  removeBoxes,
  requireAnyZipTool,
  run,
  SEARCH_TEXT,
  setAndLocate,
  shells,
  shFences,
  shQuote,
  show,
  showAs,
  snapshot,
  tempFilesUnder,
  todayAt,
  unview,
  vars,
  viewParts,
  viewVars,
  viewVarsOf,
  writeFile,
  zipParts,
  type Box,
  type CoreOptions,
  type Part,
  type RunResult,
  type ZipToolName,
} from './guideShell';

/** What the writing blocks print, and do nothing else, while hist or vdir points into the view. */
const REFUSAL = 'hist or vdir points into the view: run view-drop first. Nothing written.';
/** The zip tools whose branches the blocks have. */
const TOOLS: readonly ZipToolName[] = ['unzip', 'python3'];
/** The root the example block names, which a test replaces with the box's project. */
const EXAMPLE_ROOT = '/Users/me/projects/alpha';

/** What cleanup prints for a version name that is not a plain checkpoint of the agent. */
function notPlain(vname: string): string {
  return `${vname} is not a plain checkpoint of yours. If it is in the month's archive, ask the user to delete it in the History view.`;
}

/** A local time in November 2026. */
function nov(day: number, hour = 9, minute = 0, second = 0): number {
  return localTime(2026, 11, day, hour, minute, second);
}

/** A local time in December 2026. */
function dec(day: number, hour = 9, minute = 0, second = 0): number {
  return localTime(2026, 12, day, hour, minute, second);
}

/** The archive layer on the real disk, as History Keeper runs it. */
function archiveLayer(): Archives {
  return new Archives({ files: new NodeArchiveFiles(), host: nodeArchiveHost(), log: new RecordingLog() });
}

/** Writes a new archive of `items` at `archivePath` with the archive layer's own writer. */
async function writeArchive(archivePath: string, items: readonly { name: string; data: string }[]): Promise<void> {
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  const entries: NewEntry[] = items.map((item) => ({ name: item.name, data: new TextEncoder().encode(item.data), mtimeMs: dec(1) }));
  await archiveLayer().update(archivePath, async (writer) => {
    await writer.append(entries, 'fail');
  });
}

/** The names of the archive files directly in `store`, byte-sorted. */
function archivesIn(store: string): string[] {
  return fs.existsSync(store) ? byteSorted(fs.readdirSync(store).filter((name) => /^history-.*\.zip$/.test(name))) : [];
}

/** Every entry of every archive in `store`, by entry name, with its bytes in base64: what an extraction gives. */
async function archivedFiles(store: string, month?: string): Promise<Record<string, string>> {
  const layer = archiveLayer();
  const files: Record<string, string> = {};
  for (const name of archivesIn(store).filter((archive) => month === undefined || archive.startsWith(`history-${month}.`))) {
    const archivePath = path.join(store, name);
    for (const entry of (await layer.read(archivePath))?.entries ?? []) {
      files[entry.name] = Buffer.from(await layer.readEntry(archivePath, entry.name)).toString('base64');
    }
  }
  return files;
}

/** The archive and entry of an archived version of the code: what zip_versions prints for it. */
function entryRef(storageRoot: string, version: Version): { archivePath: string; entryName: string } {
  const split = splitArchiveRelative(storageRoot, posix.relative(storageRoot, version.versionPath), posix);
  assert.ok(split, `not an archived version: ${version.versionPath}`);
  return { archivePath: split.archivePath, entryName: split.entryName };
}

/** A zip_versions line for an archived version of the code. */
function zipVersionLine(storageRoot: string, version: Version): string {
  const { archivePath, entryName } = entryRef(storageRoot, version);
  return `${archivePath}\t${entryName}`;
}

/** Writes a plain agent checkpoint of the file at `loc` by hand, as the checkpoint block leaves it. Returns its path. */
function plainCheckpoint(loc: FileLocation, time: number, content: string): string {
  const versionPath = path.join(loc.versionDir, versionFileName(loc, formatTimestamp(time)));
  writeFile(versionPath, content);
  writeFile(versionPath + META_SUFFIX, serializeSidecar({ kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' }));
  return versionPath;
}

/** Writes a plain version without a sidecar by hand, as a save of an older History Keeper leaves it. Returns its path. */
function plainVersion(loc: FileLocation, time: number, content: string): string {
  const versionPath = path.join(loc.versionDir, versionFileName(loc, formatTimestamp(time)));
  writeFile(versionPath, content);
  return versionPath;
}

/** The bytes the code reads for a version. */
async function codeBytes(core: HistoryCore, version: Version): Promise<Buffer> {
  return Buffer.from(await core.readVersion(version));
}

/** The versions of `file` the code lists, as the paths they take in the store's plain layout. */
async function layoutOf(core: HistoryCore, store: string, file: string): Promise<string[]> {
  return (await core.listVersions(file)).map((version) => layoutPath(store, version));
}

/** A project with history in two months of archives and one plain agent checkpoint, all made the way History Keeper makes them. */
interface TwoMonths {
  readonly core: HistoryCore;
  readonly options: CoreOptions;
  /** `src/a.ts`: versions in November and December archives, and the plain checkpoint, which is its newest version. */
  readonly file: string;
  readonly loc: FileLocation;
  readonly store: string;
  /** The plain agent checkpoint of `file`, without the search text. */
  readonly plain: string;
  /** `old.md` at the root of the project: deleted, with one archived version. */
  readonly deleted: string;
}

/**
 * `src/a.ts` saved on 20 November (with the search text), 1 December (a checkpoint the user made, with a sidecar entry)
 * and 3 December (with the text); `lib dir/b c.js` on 2 December (with the text); `old.md` at the root on 21 November
 * (with the text, its source gone). Then a plain agent checkpoint of `src/a.ts` on 5 December, written by hand.
 */
async function twoMonths(box: Box, mode: StorageMode = 'project'): Promise<TwoMonths> {
  const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir'), archive: true };
  const core = coreFor(box, options);
  const file = path.join(box.root, 'src', 'a.ts');
  writeFile(file, 'const now = 1;\n');
  await keep(core, file, nov(20), `function ${SEARCH_TEXT}() {}\n`);
  await keep(core, file, dec(1), 'no text here\n', { kind: 'checkpoint', note: 'user note' });
  await keep(core, file, dec(3), `${SEARCH_TEXT}(2);\n`);
  await keep(core, path.join(box.root, 'lib dir', 'b c.js'), dec(2), `x = ${SEARCH_TEXT}\n`);
  const deleted = path.join(box.root, 'old.md');
  await keep(core, deleted, nov(21), `${SEARCH_TEXT} in a deleted file\n`);
  const loc = codeLocation(box, file, options);
  const plain = plainCheckpoint(loc, dec(5), 'agent copy, no text\n');
  assert.deepEqual(archivesIn(loc.storageRoot), ['history-2026-11.zip', 'history-2026-12.zip'], 'the code did not write an archive of each month');
  return { core, options, file, loc, store: loc.storageRoot, plain, deleted };
}

/** Runs `find "$view" -type f` with a checksum of each file, sorted: a part that shows whether the view changed. */
function viewFiles(): Part {
  return rawPart('view files', 'find "$view" -type f -exec cksum {} + | LC_ALL=C sort');
}

/**
 * Puts a fake `unzip` first on the box's PATH. Each call is logged as one line of its arguments; then `body` runs, with
 * `$real` the real unzip (empty when there is none) and `$n` the number of this call, counted from 1.
 */
function fakeUnzip(box: Box, body: string): string {
  const log = path.join(box.dir, 'unzip log.txt');
  const count = path.join(box.dir, 'unzip count.txt');
  const real = (() => {
    try {
      return realCommand('unzip');
    } catch {
      return '';
    }
  })();
  fakeCommand(
    box,
    'unzip',
    [
      `real=${shQuote(real)}`,
      `n=$(( $(cat ${shQuote(count)} 2>/dev/null || echo 0) + 1 ))`,
      `printf '%s' "$n" > ${shQuote(count)}`,
      `printf '%s\\n' "$*" >> ${shQuote(log)}`,
      body,
    ].join('\n'),
  );
  return log;
}

/** Puts a fake `date` first on the box's PATH that prints `stamps` one by one for `+%Y%m%d%H%M%S`, and the real date otherwise. */
function fakeDate(box: Box, stamps: readonly string[]): void {
  const list = path.join(box.dir, 'date stamps.txt');
  const count = path.join(box.dir, 'date count.txt');
  writeFile(list, `${stamps.join('\n')}\n`);
  fakeCommand(
    box,
    'date',
    [
      `if [ "$#" -ne 1 ] || [ "$1" != '+%Y%m%d%H%M%S' ]; then exec ${shQuote(realCommand('date'))} "$@"; fi`,
      `n=$(( $(cat ${shQuote(count)} 2>/dev/null || echo 0) + 1 ))`,
      `printf '%s' "$n" > ${shQuote(count)}`,
      `sed -n "\${n}p" ${shQuote(list)}`,
    ].join('\n'),
  );
}

/** Ten stamps one second apart from 3 December 2026 10:00:00: what the fake date gives the writing blocks. */
const STAMPS: readonly string[] = Array.from({ length: 10 }, (_, second) => formatTimestamp(dec(3, 10, 0, second)));

/** What view prints, and makes no view, when its new folder would be inside the project or the store. */
const VIEW_INSIDE = 'the view would be inside the project or the storage root: set TMPDIR to a folder outside them. No view made.';

/** The Unix mode of a symbolic link, as zip tools keep it in the high half of an entry's external attributes. */
const LINK_MODE = 0o120777;

/** One entry of `zipWithModes`: a link entry's data is the path it points to. */
interface ModeItem {
  readonly name: string;
  readonly data: string;
  /** The Unix mode; a regular file (0o100644) when left out. */
  readonly mode?: number;
}

/** A stored zip made by a Unix zip tool, each entry with its Unix mode, so an archive can hold links as another tool would make them. */
function zipWithModes(items: readonly ModeItem[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name, 'utf8');
    const data = Buffer.from(item.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.length + data.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE((10 << 11) | (30 << 5), 10);
    local.writeUInt16LE(((2026 - 1980) << 9) | (12 << 5) | 1, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    data.copy(local, 30 + name.length);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(10, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE((10 << 11) | (30 << 5), 12);
    central.writeUInt16LE(((2026 - 1980) << 9) | (12 << 5) | 1, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

/** Every symbolic link under `dir`, walked with lstat, relative to `dir`. */
function linksUnder(dir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        found.push(path.relative(dir, full));
      } else if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(dir);
  return found;
}

/** Gives the owner write access to every folder and file under `dir` again, so the box can be removed after a test of hostile modes. */
function makeWritable(dir: string): void {
  const walk = (folder: string): void => {
    fs.chmodSync(folder, 0o700);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        fs.chmodSync(full, 0o600);
      }
    }
  };
  if (fs.existsSync(dir)) {
    walk(dir);
  }
}

/** Puts a fake `tool` first on the box's PATH that logs each call as one line of its arguments, then runs the real one. Returns the log's path. */
function fakeLogged(box: Box, tool: ZipToolName): string {
  const log = path.join(box.dir, `${tool} log.txt`);
  fakeCommand(box, tool, [`printf '%s\\n' "$*" >> ${shQuote(log)}`, `exec ${shQuote(realCommand(tool))} "$@"`].join('\n'));
  return log;
}

for (const shell of shells()) {
  describe(`agents guide: archive blocks run with ${shell}`, function () {
    this.timeout(60_000);

    before(function () {
      if (process.platform === 'win32') {
        this.skip();
      }
    });

    afterEach(removeBoxes);

    describe('locate: the store', () => {
      for (const mode of ['project', 'folder'] as const) {
        it(`sets store and store_vdir to the storage root and the version folder the code finds, in ${mode} mode`, () => {
          const box = makeBox();
          const folder = path.join(box.dir, 'store dir');
          const file = path.join(box.root, 'src', 'a.ts');
          const result = run(box, [...setAndLocate({ root: box.root, file, mode, folder }), show('store', 'store_vdir', 'hist', 'vdir')], { shell });
          const values = vars(result);
          const loc = codeLocation(box, file, { mode, folder });
          assert.equal(values['store'], loc.storageRoot, 'store');
          assert.equal(values['store_vdir'], loc.versionDir, 'store_vdir');
          assert.equal(values['hist'], loc.storageRoot, 'hist');
          assert.equal(values['vdir'], loc.versionDir, 'vdir');
        });
      }
    });

    describe('zip-tools', () => {
      covers('zip-tools');

      /** November in one archive, December in two parts (`maxEntries` 2), all through the code. */
      async function withParts(box: Box): Promise<{ core: HistoryCore; file: string; store: string }> {
        const core = coreFor(box, { archive: true, tunables: { maxEntries: 2 } });
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'now\n');
        await keep(core, file, nov(20), 'nov\n');
        for (const day of [1, 2, 3]) {
          await keep(core, file, dec(day), `dec ${day}\n`);
        }
        const store = codeLocation(box, file).storageRoot;
        assert.deepEqual(archivesIn(store), ['history-2026-11.zip', 'history-2026-12.2.zip', 'history-2026-12.zip'], 'the code did not write a second part');
        return { core, file, store };
      }

      it("prints the store's archives, parts included, byte-sorted, and no lock file, other zip or archive in a folder", async () => {
        const box = makeBox();
        const { file, store } = await withParts(box);
        writeFile(path.join(store, 'history-2026-12.zip.hk-lock'), '{}\n');
        writeFile(path.join(store, 'notes.zip'), 'not an archive of the store\n');
        writeFile(path.join(store, 'src', 'history-2026-10.zip'), 'a version folder, not the store\n');
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('zip-tools')], { shell });
        const expected = byteSorted(['history-2026-11.zip', 'history-2026-12.zip', 'history-2026-12.2.zip'].map((name) => path.join(store, name)));
        assert.deepEqual(linesOf(cleanStdout(result, 'zip-tools')), expected);
      });

      it('zips MONTH prints only the archive of that month and its parts, byte-sorted', async () => {
        const box = makeBox();
        const { file, store } = await withParts(box);
        const result = run(box, [...zipParts({ root: box.root, file }), rawPart('zips', 'zips 2026-12')], { shell });
        assert.deepEqual(linesOf(cleanStdout(result, 'zips')), [path.join(store, 'history-2026-12.2.zip'), path.join(store, 'history-2026-12.zip')]);
      });

      it('zips prints nothing, not a literal pattern, for a month without archives and for a store without any', async () => {
        const box = makeBox();
        const { file } = await withParts(box);
        const result = run(
          box,
          [
            ...zipParts({ root: box.root, file }),
            rawPart('other month', 'zips 2026-10'),
            ...setAndLocate({ root: path.join(box.dir, 'no history'), file: path.join(box.dir, 'no history', 'x.ts') }),
            guidePart('zip-tools'),
            rawPart('no store', 'zips'),
          ],
          { shell },
        );
        assert.equal(cleanStdout(result, 'other month'), '');
        assert.equal(cleanStdout(result, 'zip-tools#2'), '');
        assert.equal(cleanStdout(result, 'no store'), '');
      });

      it("says on stderr that it can't read the archives when neither unzip nor python3 is on the PATH", () => {
        const box = makeBox();
        // A PATH of links to the tools the blocks may use, without unzip and python3.
        const tools = path.join(box.dir, 'some tools');
        fs.mkdirSync(tools);
        for (const tool of ['awk', 'sed', 'grep', 'sort', 'cut', 'tr', 'head', 'tail', 'wc', 'find', 'ls', 'cat', 'mkdir', 'rm', 'cp', 'ln', 'cmp', 'date', 'mktemp', 'basename', 'dirname', 'uname', 'shasum', 'sha1sum', 'env', 'expr', 'xargs', 'od', 'sleep']) {
          const found = (() => {
            try {
              return realCommand(tool);
            } catch {
              return '';
            }
          })();
          if (found.startsWith('/')) {
            fs.symlinkSync(found, path.join(tools, tool));
          }
        }
        const file = path.join(box.root, 'a.ts');
        const result = run(box, [...setAndLocate({ root: box.root, file }), guidePart('zip-tools'), show('zip_tool')], { shell, path: tools });
        assert.ok(
          linesOf(output(result, 'zip-tools').stderr).includes("no unzip or python3: can't read the archives"),
          `stderr: ${output(result, 'zip-tools').stderr}`,
        );
        assert.equal(vars(result)['zip_tool'], '');
      });

      it('picks unzip when it is on the PATH', function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'a.ts') }), show('zip_tool')], { shell });
        assert.equal(vars(result)['zip_tool'], 'unzip');
      });

      it('zip_try runs a command that keeps failing four times, sleeps one second three times, and returns its last status', () => {
        const box = makeBox();
        const sleeps = fakeSleep(box);
        const calls = path.join(box.dir, 'calls.txt');
        fakeCommand(box, 'flaky', `printf '%s\\n' "$*" >> ${shQuote(calls)}\nexit 3`);
        const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'a.ts') }), rawPart('try', 'zip_try flaky "a b" c')], {
          shell,
          fakeBin: true,
        });
        const tried = output(result, 'try');
        assert.equal(tried.status, 3, 'the last status');
        assert.equal(tried.stdout, '', 'zip_try printed something itself');
        assert.deepEqual(logLines(calls), ['a b c', 'a b c', 'a b c', 'a b c']);
        assert.deepEqual(logLines(sleeps), ['1', '1', '1']);
      });

      it('zip_try stops at the first run that works', () => {
        const box = makeBox();
        const sleeps = fakeSleep(box);
        const count = path.join(box.dir, 'count.txt');
        fakeCommand(box, 'flaky', [`n=$(( $(cat ${shQuote(count)} 2>/dev/null || echo 0) + 1 ))`, `printf '%s' "$n" > ${shQuote(count)}`, '[ "$n" -ge 3 ]'].join('\n'));
        const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'a.ts') }), rawPart('try', 'zip_try flaky')], { shell, fakeBin: true });
        assert.equal(output(result, 'try').status, 0);
        assert.equal(fs.readFileSync(count, 'utf8'), '3', 'runs');
        assert.deepEqual(logLines(sleeps), ['1', '1']);
      });

      for (const tool of TOOLS) {
        it(`zip_names lists every entry of an archive the code wrote, sidecars included, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const fx = await twoMonths(box);
          const zip = path.join(fx.store, 'history-2026-12.zip');
          const expected = Object.keys(await archivedFiles(fx.store, '2026-12'));
          assert.ok(expected.some((name) => name.endsWith(META_SUFFIX)), 'the fixture needs a sidecar entry');
          const result = run(box, [...zipParts({ root: box.root, file: fx.file }, tool), rawPart('names', `zip_names ${shQuote(zip)}`)], { shell });
          assert.equal(output(result, 'names').status, 0);
          assert.deepEqual(byteSorted(linesOf(cleanStdout(result, 'names'))), byteSorted(expected));
        });

        it(`zip_names leaves out folder entries, with zip_tool=${tool}`, function () {
          requireTool(this, tool);
          const box = makeBox();
          const store = path.join(box.root, '.history');
          const zip = path.join(store, 'history-2026-12.zip');
          // Another tool's archive of the store: it has folder entries, which History Keeper's writer never makes.
          writeFile(
            zip,
            zipBytes([
              { name: 'src/', data: '' },
              { name: 'src/a_20261201090000.ts', data: 'a\n' },
              { name: 'src/deep/', data: '' },
            ]),
          );
          const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, tool), rawPart('names', `zip_names ${shQuote(zip)}`)], {
            shell,
          });
          assert.deepEqual(linesOf(cleanStdout(result, 'names')), ['src/a_20261201090000.ts']);
        });
      }

      it('zip_names gives the names of the run that worked after two failed ones, and no line of a failed run', async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const fx = await twoMonths(box);
        const zip = path.join(fx.store, 'history-2026-12.zip');
        const expected = Object.keys(await archivedFiles(fx.store, '2026-12'));
        fakeSleep(box);
        fakeUnzip(box, ['if [ "$n" -le 2 ]; then', "  printf 'junk_20261201000000.ts\\n'", '  exit 1', 'fi', 'exec "$real" "$@"'].join('\n'));
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }, 'unzip'), rawPart('names', `zip_names ${shQuote(zip)}`)], {
          shell,
          fakeBin: true,
        });
        assert.equal(output(result, 'names').status, 0);
        assert.deepEqual(byteSorted(linesOf(output(result, 'names').stdout)), byteSorted(expected));
      });

      it('zip_names gives up after four failed runs, says so on stderr and returns 1', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const zip = path.join(fx.store, 'history-2026-12.zip');
        const sleeps = fakeSleep(box);
        const log = fakeUnzip(box, "printf 'junk_20261201000000.ts\\n'\nexit 1");
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }, 'unzip'), rawPart('names', `zip_names ${shQuote(zip)}`)], {
          shell,
          fakeBin: true,
        });
        const names = output(result, 'names');
        assert.equal(names.status, 1);
        assert.equal(names.stdout, '', 'printed lines of a failed run');
        assert.ok(linesOf(names.stderr).includes(`can't read ${zip}: tried 4 times`), `stderr: ${names.stderr}`);
        assert.equal(logLines(log).length, 4, 'unzip runs');
        assert.equal(logLines(sleeps).length, 3, 'sleeps');
      });

      for (const tool of TOOLS) {
        for (const mode of ['project', 'folder'] as const) {
          it(`zip_versions prints exactly the archived versions of the file, newest first over two months, not a neighbor, another folder or a sidecar, with zip_tool=${tool} in ${mode} mode`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir'), archive: true };
            const core = coreFor(box, options);
            const file = path.join(box.root, 'src', 'a.ts');
            writeFile(file, 'now\n');
            await keep(core, file, nov(20), 'nov\n');
            await keep(core, file, dec(1), 'dec 1\n', { kind: 'checkpoint', note: 'with a sidecar' });
            await keep(core, file, dec(3), 'dec 3\n');
            for (const other of ['src/ab.ts', 'src/a.tsx', 'src/sub/a.ts', 'lib/src/a.ts', 'lib/a.ts', 'a.ts', 'src/xa.ts']) {
              await keep(core, path.join(box.root, ...other.split('/')), dec(2), `${other}\n`);
            }
            const store = codeLocation(box, file, options).storageRoot;
            const expected = (await core.listVersions(file)).map((version) => zipVersionLine(store, version));
            assert.equal(expected.length, 3);
            const result = run(box, [...zipParts({ root: box.root, file, mode, folder: options.folder ?? '' }, tool), rawPart('versions', 'zip_versions')], {
              shell,
            });
            assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
          });
        }

        it(`zip_versions finds the versions of a file at the root of the store, and not those of a file of that name in a folder, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const core = coreFor(box, { archive: true });
          const file = path.join(box.root, 'a.ts');
          await keep(core, file, nov(20), 'root nov\n');
          await keep(core, file, dec(4), 'root dec\n');
          await keep(core, path.join(box.root, 'src', 'a.ts'), dec(5), 'src\n');
          await keep(core, path.join(box.root, 'ab.ts'), dec(6), 'neighbor\n');
          const store = codeLocation(box, file).storageRoot;
          const expected = (await core.listVersions(file)).map((version) => zipVersionLine(store, version));
          assert.equal(expected.length, 2);
          assert.ok(expected.every((line) => !line.includes('\t/')), 'an entry at the root has no leading /');
          const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('versions', 'zip_versions')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
        });

        it(`zip_get writes the bytes the code reads of a deflated text, a binary and an empty version, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const core = coreFor(box, { archive: true });
          const file = path.join(box.root, 'src', 'data.bin');
          await keep(core, file, dec(1), 'a line of text that deflate shrinks\n'.repeat(4000));
          await keep(core, file, dec(2), noise(5000, 7));
          await keep(core, file, dec(3), new Uint8Array(0));
          const store = codeLocation(box, file).storageRoot;
          const versions = await core.listVersions(file);
          assert.equal(versions.length, 3);
          const outs = versions.map((_, index) => path.join(box.tmp, `got ${index}`));
          const gets = versions.map((version, index) => {
            const { archivePath, entryName } = entryRef(store, version);
            return rawPart(`get ${index}`, `zip_get ${shQuote(archivePath)} ${shQuote(entryName)} ${shQuote(outs[index] ?? '')}`);
          });
          const result = run(box, [...zipParts({ root: box.root, file }, tool), ...gets], { shell });
          for (const [index, version] of versions.entries()) {
            const got = output(result, `get ${index}`);
            assert.equal(got.stderr, '', `zip_get ${index} wrote to stderr`);
            assert.equal(got.status, 0, `zip_get ${index} failed`);
            assert.deepEqual(fs.readFileSync(outs[index] ?? ''), await codeBytes(core, version), `the bytes of ${version.versionPath}`);
          }
        });

        for (const [what, name, lookalike] of [
          ['brackets', 'my file [1].ts', 'my file 1.ts'],
          ['* and ?', 'a*b?.ts', 'aXXbY.ts'],
        ] as const) {
          it(`zip_versions lists a name with ${what} exactly, and not ${lookalike}, which the name read as a pattern also matches, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const core = coreFor(box, { archive: true });
            const file = path.join(box.root, 'src', name);
            await keep(core, file, nov(20), 'the name, november\n');
            await keep(core, file, dec(1), 'the name, december\n');
            await keep(core, path.join(box.root, 'src', lookalike), dec(1), 'the lookalike\n');
            const store = codeLocation(box, file).storageRoot;
            const expected = (await core.listVersions(file)).map((version) => zipVersionLine(store, version));
            assert.equal(expected.length, 2);
            const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('versions', 'zip_versions')], { shell });
            assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
          });

          it(`zip_get gets the entry of a name with ${what}, not the one of ${lookalike}, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const core = coreFor(box, { archive: true });
            const file = path.join(box.root, 'src', name);
            await keep(core, file, dec(1), 'the name\n');
            await keep(core, path.join(box.root, 'src', lookalike), dec(1), 'the lookalike, longer\n');
            const store = codeLocation(box, file).storageRoot;
            const [version] = await core.listVersions(file);
            assert.ok(version);
            const { archivePath, entryName } = entryRef(store, version);
            const out = path.join(box.tmp, 'got');
            const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('get', `zip_get ${shQuote(archivePath)} ${shQuote(entryName)} ${shQuote(out)}`)], {
              shell,
            });
            assert.equal(output(result, 'get').status, 0, `zip_get failed: ${output(result, 'get').stderr}`);
            assert.equal(fs.readFileSync(out, 'utf8'), 'the name\n');
          });
        }
      }

      it('zip_get counts a short read as a failure and gives up after four runs, says so on stderr and returns 1', async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const fx = await twoMonths(box);
        const [version] = (await fx.core.listVersions(fx.file)).filter((found) => found.versionPath.includes('.zip/'));
        assert.ok(version);
        const { archivePath, entryName } = entryRef(fx.store, version);
        fakeSleep(box);
        // Every -p run writes 3 bytes and reports success: only the size check can tell.
        const log = fakeUnzip(box, ['for a; do if [ "$a" = -p ]; then "$real" "$@" | head -c 3; exit 0; fi; done', 'exec "$real" "$@"'].join('\n'));
        const out = path.join(box.tmp, 'got');
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }, 'unzip'), rawPart('get', `zip_get ${shQuote(archivePath)} ${shQuote(entryName)} ${shQuote(out)}`)], {
          shell,
          fakeBin: true,
        });
        const got = output(result, 'get');
        assert.equal(got.status, 1);
        assert.ok(linesOf(got.stderr).includes(`can't read ${entryName} from ${archivePath}: tried 4 times`), `stderr: ${got.stderr}`);
        assert.equal(logLines(log).filter((line) => line.split(' ').includes('-p')).length, 4, 'unzip -p runs');
      });

      it('zip_get gives the whole entry, and only it, after two short reads', async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const fx = await twoMonths(box);
        const [version] = (await fx.core.listVersions(fx.file)).filter((found) => found.versionPath.includes('.zip/'));
        assert.ok(version);
        const { archivePath, entryName } = entryRef(fx.store, version);
        fakeSleep(box);
        const shortReads = path.join(box.dir, 'short reads.txt');
        fakeUnzip(
          box,
          [
            'for a; do',
            '  if [ "$a" = -p ]; then',
            `    k=$(( $(cat ${shQuote(shortReads)} 2>/dev/null || echo 0) + 1 )); printf '%s' "$k" > ${shQuote(shortReads)}`,
            '    if [ "$k" -le 2 ]; then "$real" "$@" | head -c 3; exit 1; fi',
            '  fi',
            'done',
            'exec "$real" "$@"',
          ].join('\n'),
        );
        const out = path.join(box.tmp, 'got');
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }, 'unzip'), rawPart('get', `zip_get ${shQuote(archivePath)} ${shQuote(entryName)} ${shQuote(out)}`)], {
          shell,
          fakeBin: true,
        });
        assert.equal(output(result, 'get').status, 0, `zip_get failed: ${output(result, 'get').stderr}`);
        assert.deepEqual(fs.readFileSync(out), await codeBytes(fx.core, version));
      });

      for (const tool of TOOLS) {
        it(`zip_get gets each of two names that differ only by case its own bytes, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const store = path.join(box.root, '.history');
          const zip = path.join(store, 'history-2026-12.zip');
          const items = [
            { name: 'docs/Readme_20261201100000.md', data: 'lower\n' },
            { name: 'docs/README_20261201100000.md', data: 'UPPER\n' },
            { name: 'Lib/x_20261201100000.ts', data: 'folder upper\n' },
            { name: 'lib/x_20261201100000.ts', data: 'folder lower\n' },
          ];
          await writeArchive(zip, items);
          const outs = items.map((_, index) => path.join(box.tmp, `got ${index}`));
          const gets = items.map((item, index) => rawPart(`get ${index}`, `zip_get ${shQuote(zip)} ${shQuote(item.name)} ${shQuote(outs[index] ?? '')}`));
          const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'docs', 'README.md') }, tool), ...gets], { shell });
          for (const [index, item] of items.entries()) {
            assert.equal(output(result, `get ${index}`).status, 0, `zip_get ${item.name} failed`);
            assert.equal(fs.readFileSync(outs[index] ?? '', 'utf8'), item.data, item.name);
          }
        });
      }
    });

    describe('view and view-drop', () => {
      covers('view');
      covers('view-drop');

      beforeEach(function () {
        requireAnyZipTool(this);
      });

      for (const tool of TOOLS) {
        it(`extracts every entry of every archive and copies the plain versions with their sidecars into the view, and changes nothing in the store, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const fx = await twoMonths(box);
          const expected: Record<string, string> = await archivedFiles(fx.store);
          for (const plainFile of [fx.plain, fx.plain + META_SUFFIX]) {
            expected[posix.relative(fx.store, plainFile)] = fs.readFileSync(plainFile).toString('base64');
          }
          const before = snapshot(fx.store);
          const result = run(box, [...viewParts({ root: box.root, file: fx.file }, { tool }), viewVars()], { shell });
          assert.equal(output(result, 'view').stderr, '');
          const { view } = viewVarsOf(result);
          assert.deepEqual(snapshot(view ?? ''), expected);
          assert.deepEqual(snapshot(fx.store), before, 'the store changed');
        });
      }

      it('makes the view under TMPDIR, outside the project, points hist and vdir into it, keeps store and store_vdir, and prints the new vdir last', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), viewVars()], { shell });
        const values = viewVarsOf(result);
        const view = values['view'] ?? '';
        assert.ok(posix.dirname(view) === box.tmp && posix.basename(view).startsWith('hk-view.'), `the view is not a hk-view folder in TMPDIR: ${view}`);
        assert.ok(!view.startsWith(`${box.root}/`), 'the view is inside the project');
        assert.equal(values['hist'], view, 'hist');
        assert.equal(values['vdir'], posix.join(view, 'src'), 'vdir');
        assert.equal(values['store'], fx.store, 'store');
        assert.equal(values['store_vdir'], fx.loc.versionDir, 'store_vdir');
        assert.equal(cleanStdout(result, 'view'), `${posix.join(view, 'src')}\n`);
      });

      it('recover lists the versions the code lists over two months and a plain checkpoint, then those with the text, then diffs the newest of them', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const versions = await fx.core.listVersions(fx.file);
        const withText: Version[] = [];
        for (const version of versions) {
          if ((await codeBytes(fx.core, version)).toString('utf8').includes(SEARCH_TEXT)) {
            withText.push(version);
          }
        }
        assert.equal(versions.length, 4);
        assert.equal(withText.length, 2);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), guidePart('recover'), show('v'), viewVars()], { shell });
        const recover = output(result, 'recover');
        assert.equal(recover.stderr, '');
        const stdout = unview(result, recover.stdout);
        const listed = [...versions, ...withText].map((version) => `${layoutPath(fx.store, version)}\n`).join('');
        assert.ok(stdout.startsWith(listed), `expected the lists first:\n${stdout}\nexpected:\n${listed}`);
        assert.ok(withText[0]);
        const newestWithText = layoutPath(fx.store, withText[0]);
        assert.ok(stdout.slice(listed.length).startsWith(`--- ${newestWithText}\n+++ ${fx.file}\n`), `expected the diff of ${newestWithText}:\n${stdout}`);
        assert.equal(unview(result, vars(result)['v'] ?? ''), newestWithText);
      });

      it('recover-replace copies the bytes of the newest archived version with the text over the file, through the view', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const [newestWithText] = (await fx.core.listVersions(fx.file)).filter((version) => version.versionPath.endsWith(formatTimestamp(dec(3)) + '.ts'));
        assert.ok(newestWithText && newestWithText.versionPath.includes('.zip/'), 'the fixture needs an archived newest version with the text');
        const expected = await codeBytes(fx.core, newestWithText);
        const before = snapshot(fx.store);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), guidePart('recover'), guidePart('recover-replace')], { shell });
        assert.equal(cleanStdout(result, 'recover-replace'), '');
        assert.deepEqual(fs.readFileSync(fx.file), expected);
        assert.deepEqual(snapshot(fx.store), before, 'the store changed');
      });

      it('recover-project lists every version with the text over the archives and the plain files, as the code does', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const expected: string[] = [];
        for (const history of await fx.core.listFiles(box.project)) {
          for (const version of history.versions) {
            if ((await codeBytes(fx.core, version)).toString('utf8').includes(SEARCH_TEXT)) {
              expected.push(layoutPath(fx.store, version));
            }
          }
        }
        assert.equal(expected.length, 4);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), guidePart('recover-project'), viewVars()], { shell });
        assert.deepEqual(byteSorted(linesOf(unview(result, cleanStdout(result, 'recover-project')))), byteSorted(expected));
      });

      it("recent over a view of the current month lists today's archived and plain versions newest first, as the code does", async () => {
        const box = makeBox();
        const options: CoreOptions = { archive: true };
        const core = coreFor(box, options);
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'now\n');
        const now = new Date();
        await keep(core, file, new Date(now.getFullYear(), now.getMonth() - 1, 15, 9, 0, 0).getTime(), 'last month\n');
        await keep(core, file, todayAt(0, 0, 5), 'one\n');
        await keep(core, path.join(box.root, 'lib dir', 'b.ts'), todayAt(0, 0, 7), 'b\n', { kind: 'checkpoint', note: 'b' });
        await keep(core, file, todayAt(0, 0, 9), 'two\n', { kind: 'disk' });
        const loc = codeLocation(box, file, options);
        plainCheckpoint(loc, todayAt(0, 0, 11), 'agent\n');
        const todayStamp = formatTimestamp(todayAt(12, 0, 0)).slice(0, 8);
        const expected = (await core.listFiles(box.project))
          .flatMap((history) => history.versions)
          .filter((version) => version.timestamp.startsWith(todayStamp))
          .sort((a, b) => b.time - a.time)
          .map((version) => layoutPath(loc.storageRoot, version));
        assert.equal(expected.length, 4);
        const view = blockWithLine('view', /^months=.*$/m, 'months=$(date +%Y-%m)');
        const result = run(box, [...viewParts({ root: box.root, file }, { view }), guidePart('recent'), viewVars()], { shell });
        const recent = output(result, 'recent');
        assert.equal(recent.stderr, '');
        const listed = unview(result, recent.stdout)
          .split('\n')
          .filter((line) => line.startsWith('/'));
        assert.deepEqual(listed, expected);
      });

      it("extracts only the month the first line names, its parts included, and still copies every plain version", async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true, tunables: { maxEntries: 2 } });
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'now\n');
        await keep(core, file, nov(20), 'nov\n');
        for (const day of [1, 2, 3]) {
          await keep(core, file, dec(day), `dec ${day}\n`);
        }
        const loc = codeLocation(box, file);
        assert.deepEqual(archivesIn(loc.storageRoot), ['history-2026-11.zip', 'history-2026-12.2.zip', 'history-2026-12.zip']);
        const plain = plainVersion(loc, localTime(2026, 10, 5, 9, 0, 0), 'october, plain\n');
        const expected = await archivedFiles(loc.storageRoot, '2026-12');
        expected[posix.relative(loc.storageRoot, plain)] = fs.readFileSync(plain).toString('base64');
        const view = blockWithLine('view', /^months=.*$/m, "months='2026-12'");
        const result = run(box, [...viewParts({ root: box.root, file }, { view }), viewVars()], { shell });
        assert.deepEqual(snapshot(viewVarsOf(result)['view'] ?? ''), expected);
      });

      it('starts with a line that sets months to * for every month', () => {
        assert.match(block('view'), /^# needs: [^\n]*\nmonths='\*'/);
      });

      it('view-drop removes the view, points hist and vdir back to the store, empties view, and prints nothing', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const before = snapshot(fx.store);
        const result = run(
          box,
          [...viewParts({ root: box.root, file: fx.file }), showAs('in view', 'view'), guidePart('view-drop'), show('view', 'hist', 'vdir', 'store', 'store_vdir')],
          { shell },
        );
        const made = vars(result, 'in view')['view'] ?? '';
        assert.ok(made !== '' && !fs.existsSync(made), `the view is still there: ${made}`);
        const values = vars(result);
        assert.equal(values['view'], '');
        assert.equal(values['hist'], fx.store);
        assert.equal(values['vdir'], fx.loc.versionDir);
        assert.equal(cleanStdout(result, 'view-drop'), '');
        assert.deepEqual(snapshot(fx.store), before, 'the store changed');
      });

      it('view-drop changes nothing when no view was made', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const before = snapshot(box.dir);
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }), guidePart('view-drop'), show('hist', 'vdir')], { shell });
        assert.equal(output(result, 'view-drop').status, 0);
        assert.deepEqual(vars(result), { hist: fx.store, vdir: fx.loc.versionDir });
        const after = snapshot(box.dir);
        assert.deepEqual(
          Object.keys(after).filter((file) => !file.startsWith('shell out')),
          Object.keys(before).filter((file) => !file.startsWith('shell out')),
        );
      });

      it('shows a plain version once when an archive entry has its name and bytes, and prints no differs line', async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'a.ts');
        await keep(core, file, nov(20), 'nov\n');
        await keep(core, file, dec(1), 'same\n');
        const loc = codeLocation(box, file);
        plainVersion(loc, dec(1), 'same\n');
        const expected = await layoutOf(core, loc.storageRoot, file);
        assert.equal(expected.length, 2, 'the code lists the twin once');
        const result = run(box, [...viewParts({ root: box.root, file }), rawPart('versions', 'versions'), viewVars()], { shell });
        assert.equal(cleanStdout(result, 'view'), `${viewVarsOf(result)['vdir'] ?? ''}\n`);
        assert.deepEqual(linesOf(unview(result, cleanStdout(result, 'versions'))), expected);
      });

      it('keeps the archived bytes in the view and prints differs: with the plain path when a plain version has the name of an entry but other bytes', async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'a.ts');
        await keep(core, file, dec(1), 'archived\n');
        const loc = codeLocation(box, file);
        const plain = plainVersion(loc, dec(1), 'plain, other bytes\n');
        assert.equal((await core.listVersions(file)).length, 2, 'the code lists both');
        const result = run(box, [...viewParts({ root: box.root, file }), viewVars()], { shell });
        const values = viewVarsOf(result);
        const lines = linesOf(cleanStdout(result, 'view'));
        assert.deepEqual(lines, [`differs: ${plain}`, values['vdir'] ?? '']);
        assert.equal(fs.readFileSync(path.join(values['view'] ?? '', posix.relative(loc.storageRoot, plain)), 'utf8'), 'archived\n');
      });

      for (const tool of TOOLS) {
        it(`prints a case: line for every entry whose path differs from another only by case, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const store = path.join(box.root, '.history');
          const zip = path.join(store, 'history-2026-12.zip');
          const caseNames = ['docs/Readme_20261201100000.md', 'docs/README_20261201100000.md', 'Lib/x_20261201100000.ts', 'lib/x_20261201100000.ts'];
          await writeArchive(zip, [...caseNames.map((name) => ({ name, data: `${name}\n` })), { name: 'src/a_20261201100000.ts', data: 'alone\n' }]);
          const result = run(box, [...viewParts({ root: box.root, file: path.join(box.root, 'docs', 'README.md') }, { tool }), viewVars()], { shell });
          const lines = linesOf(cleanStdout(result, 'view'));
          assert.deepEqual(byteSorted(lines.filter((line) => line.startsWith('case: '))), byteSorted(caseNames.map((name) => `case: ${zip}\t${name}`)));
          assert.equal(lines[lines.length - 1], viewVarsOf(result)['vdir']);
          assert.equal(lines.length, caseNames.length + 1, `other lines:\n${lines.join('\n')}`);
        });
      }

      it("goes on without an archive it can't read, says so on stderr, and still extracts the others", async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const fx = await twoMonths(box);
        const broken = path.join(fx.store, 'history-2026-11.zip');
        fakeSleep(box);
        fakeUnzip(box, ['case "$*" in *history-2026-11.zip*) exit 1 ;; esac', 'exec "$real" "$@"'].join('\n'));
        const expected = await archivedFiles(fx.store, '2026-12');
        for (const plainFile of [fx.plain, fx.plain + META_SUFFIX]) {
          expected[posix.relative(fx.store, plainFile)] = fs.readFileSync(plainFile).toString('base64');
        }
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }, { tool: 'unzip' }), viewVars()], { shell, fakeBin: true });
        const view = output(result, 'view');
        assert.ok(linesOf(view.stderr).includes(`can't read ${broken}: tried 4 times`), `stderr: ${view.stderr}`);
        const values = viewVarsOf(result);
        assert.equal(linesOf(view.stdout).pop(), values['vdir']);
        assert.deepEqual(snapshot(values['view'] ?? ''), expected);
      });
    });

    describe('deleted over archives', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      for (const mode of ['project', 'folder'] as const) {
        it(`lists a file deleted with versions in two months and a plain one once, and a deleted file at the root, not a file that exists, and makes no view, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir'), archive: true };
          const core = coreFor(box, options);
          const kept = path.join(box.root, 'src', 'kept.ts');
          writeFile(kept, 'kept\n');
          await keep(core, kept, nov(20), 'kept nov\n');
          await keep(core, kept, dec(1), 'kept dec\n');
          const gone = path.join(box.root, 'src', 'gone dir', 'gone.ts');
          await keep(core, gone, nov(21), 'gone nov\n');
          await keep(core, gone, dec(2), 'gone dec\n', { kind: 'checkpoint', note: 'with a sidecar' });
          plainVersion(codeLocation(box, gone, options), dec(5), 'gone, plain\n');
          await keep(core, path.join(box.root, 'old.md'), nov(22), 'old\n');
          const expected = byteSorted((await core.listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath));
          assert.deepEqual(expected, byteSorted([gone, path.join(box.root, 'old.md')]));
          const result = run(box, [...zipParts({ root: box.root, file: kept, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
          assert.deepEqual(fs.readdirSync(box.tmp), [], 'the deleted block made a view');
        });
      }
    });

    describe('deleted-restore from archives', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      /** `src/gone dir/gone file.ts`, deleted: a plain version on 1 December, archived ones on 20 November and 3 December. */
      async function goneFile(box: Box): Promise<{ core: HistoryCore; file: string; store: string }> {
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'gone dir', 'gone file.ts');
        await keep(core, file, nov(20), 'november\n');
        await keep(core, file, dec(3), 'newest, archived\n');
        plainVersion(codeLocation(box, file), dec(1), 'older, plain\n');
        return { core, file, store: codeLocation(box, file).storageRoot };
      }

      it('restores the newest version from an archive through a temp file next to the target, linked into place, and leaves no temp file', async () => {
        const box = makeBox();
        const { file, store } = await goneFile(box);
        const before = snapshot(store);
        const fake = fakeLink(box);
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore'), rawPart('pid', "printf '%s' \"$$\"")], { shell, fakeBin: true });
        assert.equal(cleanStdout(result, 'deleted-restore'), '');
        assert.equal(fs.readFileSync(file, 'utf8'), 'newest, archived\n');
        const link = linkCalls(fake).find((args) => args[args.length - 1] === file);
        assert.ok(link, `the block did not link the target into place: ${JSON.stringify(linkCalls(fake))}`);
        assert.equal(link[link.length - 2], `${file}.${cleanStdout(result, 'pid')}.hk-tmp`, 'the linked temp file');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        assert.deepEqual(snapshot(store), before, 'the store changed');
      });

      it('restores a plain version when it is the newest, through a temp file, so the file is no link to the version', async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'gone.ts');
        await keep(core, file, nov(20), 'november\n');
        await keep(core, file, dec(1), 'december, archived\n');
        const plain = plainVersion(codeLocation(box, file), dec(5), 'newest, plain\n');
        const fake = fakeLink(box);
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore'), rawPart('pid', "printf '%s' \"$$\"")], { shell, fakeBin: true });
        assert.equal(fs.readFileSync(file, 'utf8'), 'newest, plain\n');
        assert.notEqual(fs.statSync(file).ino, fs.statSync(plain).ino, 'the restored file is a hard link to the version');
        const link = linkCalls(fake).find((args) => args[args.length - 1] === file);
        assert.ok(link, 'the block did not link the target into place');
        assert.equal(link[link.length - 2], `${file}.${cleanStdout(result, 'pid')}.hk-tmp`);
        assert.equal(fs.readFileSync(plain, 'utf8'), 'newest, plain\n', 'the version changed');
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it('never replaces a file that appears at the target right before the link, says so, and leaves no temp file', async () => {
        const box = makeBox();
        const { file, store } = await goneFile(box);
        const before = snapshot(store);
        const fake = fakeLink(box, { on: 'version', content: 'theirs\n' });
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore')], { shell, fakeBin: true });
        assert.equal(racedFor(fake), file);
        assert.equal(fs.readFileSync(file, 'utf8'), 'theirs\n', 'the block replaced the file another writer made');
        assert.equal(output(result, 'deleted-restore').stdout, `the file exists or can't be written, nothing restored: ${file}\n`);
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        assert.deepEqual(snapshot(store), before, 'the store changed');
      });

      it("leaves no target and no temp file when the archive read keeps failing, and says it can't read the version", async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const { core, file, store } = await goneFile(box);
        const [newest] = await core.listVersions(file);
        assert.ok(newest);
        const { archivePath, entryName } = entryRef(store, newest);
        fakeSleep(box);
        // Each -p run writes the first bytes of the entry, then fails.
        fakeUnzip(box, ['for a; do if [ "$a" = -p ]; then "$real" "$@" | head -c 4; exit 1; fi; done', 'exec "$real" "$@"'].join('\n'));
        const result = run(box, [...zipParts({ root: box.root, file }, 'unzip'), guidePart('deleted-restore')], { shell, fakeBin: true });
        const restore = output(result, 'deleted-restore');
        assert.ok(!fs.existsSync(file), 'a target was left');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        assert.equal(restore.stdout, `can't read the version, nothing restored: ${file}\n`);
        assert.ok(linesOf(restore.stderr).includes(`can't read ${entryName} from ${archivePath}: tried 4 times`), `stderr: ${restore.stderr}`);
      });

      it('restores nothing and says the file exists when a link is at the target', async () => {
        const box = makeBox();
        const { file } = await goneFile(box);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.symlinkSync('nowhere', file);
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore')], { shell });
        assert.equal(cleanStdout(result, 'deleted-restore'), `the file exists, nothing restored: ${file}\n`);
        assert.equal(fs.readlinkSync(file), 'nowhere');
      });

      it('never writes the target with a redirection or noclobber', () => {
        const body = block('deleted-restore');
        assert.doesNotMatch(body, />>?\s*"?\$\{?file\}?"?(\s|;|\)|$)/m, 'the block redirects into the target');
        assert.doesNotMatch(body, /set -C/, 'the block still writes with noclobber');
      });
    });

    describe("Rule 8: the month's archive", () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      /**
       * Runs set, locate, zip-tools, the parts `before` and checkpoint with the fake date and sleep, and returns the run and
       * the version name.
       */
      function checkpointAt(box: Box, file: string, tool?: ZipToolName, before: readonly Part[] = []): { result: RunResult; vname: string } {
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const result = run(box, [...zipParts({ root: box.root, file }, tool), ...before, guidePart('checkpoint'), show('vname'), guidePart('checkpoint-keep')], {
          shell,
          fakeBin: true,
        });
        return { result, vname: vars(result)['vname'] ?? '' };
      }

      /** The checkpoint at the second stamp is the agent's, as the code reads it, and the user's archived version at the first is unchanged. */
      async function assertMovedOn(core: HistoryCore, file: string, taken: string, vname: string, loc: FileLocation): Promise<void> {
        assert.equal(vname, versionFileName(loc, STAMPS[1] ?? ''), 'the checkpoint did not take the next second');
        assert.ok(!fs.existsSync(path.join(loc.versionDir, versionFileName(loc, STAMPS[0] ?? ''))), 'a plain version was written at the taken name');
        const versions = await core.listVersions(file);
        const user = versions.find((version) => version.versionPath === taken);
        assert.ok(user, "the code no longer lists the user's archived version");
        assert.equal(user.source, undefined);
        assert.equal((await codeBytes(core, user)).toString('utf8'), 'user save\n');
        const agent = versions.find((version) => version.source === 'agent');
        assert.equal(agent?.versionPath, path.join(loc.versionDir, vname));
        assert.equal(agent?.kind, 'checkpoint');
      }

      it("checkpoint takes the next second when the version name is in the month's archive", async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
        assert.ok(taken.includes('history-2026-12.zip/'), 'the fixture needs the name in the archive');
        const { vname } = checkpointAt(box, file);
        await assertMovedOn(core, file, taken, vname, codeLocation(box, file));
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it('checkpoint takes the next second when the version name is in a later part of the month', async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true, tunables: { maxEntries: 1 } });
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        await keep(core, file, dec(1), 'first part\n');
        const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
        assert.ok(taken.includes('history-2026-12.2.zip/'), `the fixture needs the name in the second part: ${taken}`);
        const { vname } = checkpointAt(box, file);
        await assertMovedOn(core, file, taken, vname, codeLocation(box, file));
      });

      it('checkpoint takes the next second when the name of a file at the root of the store is in the archive', async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'README.md');
        writeFile(file, 'agent copy\n');
        const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
        const { vname } = checkpointAt(box, file);
        await assertMovedOn(core, file, taken, vname, codeLocation(box, file));
      });

      it("checkpoint writes nothing and says so when the month's archive can't be listed", async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        await keep(core, file, dec(1), 'user save\n');
        const store = codeLocation(box, file).storageRoot;
        const before = snapshot(store);
        fakeUnzip(box, 'exit 1');
        const { result } = checkpointAt(box, file, 'unzip');
        assert.ok(
          linesOf(output(result, 'checkpoint').stdout).includes(`can't read ${path.join(store, 'history-2026-12.zip')}, no checkpoint written: ${file}`),
          `stdout: ${output(result, 'checkpoint').stdout}`,
        );
        assert.deepEqual(snapshot(store), before, 'something was written');
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      for (const [what, tunables, firstPart] of [
        ['the archive', undefined, false],
        ['a later part', { maxEntries: 1 }, true],
      ] as const) {
        it(`example takes the next second when the version name is in ${what} of the month`, async function () {
          requireTool(this, 'unzip');
          const box = makeBox('alpha');
          const core = coreFor(box, { archive: true, ...(tunables === undefined ? {} : { tunables }) });
          const file = path.join(box.root, 'src', 'parse.ts');
          writeFile(file, 'export function parse() {}\n');
          if (firstPart) {
            await keep(core, file, dec(1), 'first part\n');
          }
          const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
          assert.ok(taken.includes(firstPart ? 'history-2026-12.2.zip/' : 'history-2026-12.zip/'), `the fixture's archive: ${taken}`);
          fakeDate(box, STAMPS);
          fakeSleep(box);
          const script = block('example').split(EXAMPLE_ROOT).join(box.root);
          const result = run(box, [rawPart('example', script), show('vname')], { shell, fakeBin: true });
          await assertMovedOn(core, file, taken, vars(result)['vname'] ?? '', codeLocation(box, file));
        });
      }

      it("example writes nothing and says so when the month's archive can't be listed", async () => {
        const box = makeBox('alpha');
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        await keep(core, file, dec(1), 'user save\n');
        const store = path.join(box.root, '.history');
        const before = snapshot(store);
        fakeUnzip(box, 'exit 1');
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script)], { shell, fakeBin: true });
        assert.equal(output(result, 'example').stdout, `can't read ${path.join(store, 'history-2026-12.zip')}, no checkpoint written: ${file}\n`);
        assert.deepEqual(snapshot(store), before, 'something was written');
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it('L7: example tries a failing listing four times, one second apart', async () => {
        const box = makeBox('alpha');
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        await keep(core, file, dec(1), 'user save\n');
        const listings = fakeUnzip(box, 'exit 1');
        fakeDate(box, STAMPS);
        const sleeps = fakeSleep(box);
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        run(box, [rawPart('example', script)], { shell, fakeBin: true });
        assert.equal(logLines(listings).length, 4, 'unzip runs');
        assert.deepEqual(logLines(sleeps), ['1', '1', '1']);
      });

      it('L7: example ignores a file named like history-2026-12 copy.zip and writes its checkpoint', () => {
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        writeFile(path.join(box.root, '.history', 'history-2026-12 copy.zip'), 'a copy the user made, not an archive of the store\n');
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script), show('vname')], { shell, fakeBin: true });
        const loc = codeLocation(box, file);
        assert.equal(vars(result)['vname'], versionFileName(loc, STAMPS[0] ?? ''), `stdout: ${output(result, 'example').stdout}`);
        assert.ok(fs.existsSync(path.join(loc.versionDir, versionFileName(loc, STAMPS[0] ?? ''))));
      });

      for (const tool of TOOLS) {
        it(`checkpoint of src/日本.md takes the next second when the name is in the month's archive, with no LANG or LC_ALL, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const core = coreFor(box, { archive: true });
          const file = path.join(box.root, 'src', '日本.md');
          writeFile(file, 'agent copy\n');
          const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
          assert.ok(taken.includes('history-2026-12.zip/'), 'the fixture needs the name in the archive');
          const { vname } = checkpointAt(box, file, tool);
          await assertMovedOn(core, file, taken, vname, codeLocation(box, file));
          assert.deepEqual(tempFilesUnder(box.dir), []);
        });
      }

      for (const tool of TOOLS) {
        it(`R2-L1: checkpoint under set -e writes nothing and says so when the month's archive can't be read, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const core = coreFor(box, { archive: true });
          const file = path.join(box.root, 'src', 'a.ts');
          writeFile(file, 'agent copy\n');
          await keep(core, file, dec(1), 'user save\n');
          const store = codeLocation(box, file).storageRoot;
          const before = snapshot(store);
          // The tool fails on December's archive only, on every try.
          fakeCommand(box, tool, `case "$*" in *history-2026-12.zip*) exit 1 ;; esac\nexec ${shQuote(realCommand(tool))} "$@"`);
          const { result } = checkpointAt(box, file, tool, [rawPart('set -e', 'set -e')]);
          assert.equal(output(result, 'checkpoint').stdout, `can't read ${path.join(store, 'history-2026-12.zip')}, no checkpoint written: ${file}\n`);
          assert.deepEqual(snapshot(store), before, 'something was written');
          assert.deepEqual(tempFilesUnder(box.dir), []);
        });

        it(`R2-L1: checkpoint under set -e takes the next second when the name is free in the month's first archive and taken in a later part, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const core = coreFor(box, { archive: true, tunables: { maxEntries: 1 } });
          const file = path.join(box.root, 'src', 'a.ts');
          writeFile(file, 'agent copy\n');
          await keep(core, file, dec(1), 'first part\n');
          const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
          assert.ok(taken.includes('history-2026-12.2.zip/'), `the fixture needs the name in the second part: ${taken}`);
          const { vname } = checkpointAt(box, file, tool, [rawPart('set -e', 'set -e')]);
          await assertMovedOn(core, file, taken, vname, codeLocation(box, file));
        });
      }

      it("example of src/日本.md takes the next second when the name is in the month's archive, with no LANG or LC_ALL", async function () {
        requireTool(this, 'unzip');
        const box = makeBox('alpha');
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', '日本.md');
        writeFile(file, 'agent copy\n');
        const taken = await keep(core, file, dec(3, 10, 0, 0), 'user save\n');
        assert.ok(taken.includes('history-2026-12.zip/'), 'the fixture needs the name in the archive');
        fakeDate(box, STAMPS);
        fakeSleep(box);
        // The example's file is src/parse.ts: point its file line and its name split at src/日本.md.
        const lines = [
          [/^file="\$root\/src\/parse\.ts"$/m, 'file="$root/src/日本.md"'],
          [/^name=parse; ext=\.ts(?=\s)/m, 'name=日本; ext=.md'],
        ] as const;
        let script = block('example').split(EXAMPLE_ROOT).join(box.root);
        for (const [line, replacement] of lines) {
          assert.match(script, line, `expected a line matching ${String(line)} in the example block`);
          script = script.replace(line, replacement);
        }
        const result = run(box, [rawPart('example', script), show('vname'), guidePart('checkpoint-keep')], { shell, fakeBin: true });
        await assertMovedOn(core, file, taken, vars(result)['vname'] ?? '', codeLocation(box, file));
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });
    });

    describe('writing blocks refuse inside a view', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      it('checkpoint refuses while hist and vdir point into the view, and writes nothing', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const before = snapshot(fx.store);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), viewFiles(), guidePart('checkpoint'), viewFiles()], { shell });
        assert.equal(cleanStdout(result, 'checkpoint'), `${REFUSAL}\n`);
        assert.deepEqual(snapshot(fx.store), before, 'the store changed');
        assert.equal(cleanStdout(result, 'view files#2'), cleanStdout(result, 'view files'), 'the view changed');
      });

      it('checkpoint refuses while only vdir points into the view', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const before = snapshot(fx.store);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), rawPart('hist back', 'hist=$store'), guidePart('checkpoint')], { shell });
        assert.equal(cleanStdout(result, 'checkpoint'), `${REFUSAL}\n`);
        assert.deepEqual(snapshot(fx.store), before, 'the store changed');
      });

      it('checkpoint writes into the store again after view-drop', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), guidePart('view-drop'), guidePart('checkpoint'), show('vname')], { shell });
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        const agent = (await fx.core.listVersions(fx.file)).find((version) => version.versionPath === path.join(fx.loc.versionDir, vname));
        assert.equal(agent?.source, 'agent');
      });

      it('example refuses while hist points into the view, and writes nothing', async () => {
        const box = makeBox('alpha');
        const fx = await twoMonths(box);
        writeFile(path.join(box.root, 'src', 'parse.ts'), 'export function parse() {}\n');
        const before = snapshot(fx.store);
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), viewFiles(), rawPart('example', script), viewFiles()], { shell });
        assert.equal(cleanStdout(result, 'example'), `${REFUSAL}\n`);
        assert.deepEqual(snapshot(fx.store), before, 'the store changed');
        assert.equal(cleanStdout(result, 'view files#2'), cleanStdout(result, 'view files'), 'the view changed');
      });

      it('deleted-restore refuses while hist and vdir point into the view, and creates no file', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const result = run(box, [...viewParts({ root: box.root, file: fx.deleted }), viewFiles(), guidePart('deleted-restore'), viewFiles()], { shell });
        assert.equal(cleanStdout(result, 'deleted-restore'), `${REFUSAL}\n`);
        assert.ok(!fs.existsSync(fx.deleted), 'the file was restored');
        assert.equal(cleanStdout(result, 'view files#2'), cleanStdout(result, 'view files'), 'the view changed');
      });

      it('cleanup refuses while hist and vdir point into the view, and deletes nothing', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const before = snapshot(fx.store);
        const vname = posix.basename(fx.plain);
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }), viewFiles(), assign({ vname }), guidePart('cleanup'), viewFiles()], { shell });
        assert.equal(cleanStdout(result, 'cleanup'), `${REFUSAL}\n`);
        assert.deepEqual(snapshot(fx.store), before, 'the store changed');
        assert.equal(cleanStdout(result, 'view files#2'), cleanStdout(result, 'view files'), 'the view changed');
      });
    });

    describe('cleanup with archives', () => {
      it("deletes the session's plain checkpoint and its sidecar, and leaves the archives and the other plain files alone", async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const before = snapshot(fx.store);
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }), guidePart('checkpoint'), show('vname'), guidePart('cleanup')], {
          shell,
          fakeBin: true,
        });
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        const written = path.join(fx.loc.versionDir, vname);
        assert.ok(!fs.existsSync(written), 'the checkpoint is still there');
        assert.ok(!fs.existsSync(written + META_SUFFIX), 'its sidecar is still there');
        assert.deepEqual(snapshot(fx.store), before);
        assert.ok(!output(result, 'cleanup').stdout.includes(notPlain(vname)), 'it said the checkpoint is not plain');
      });

      it('refuses a checkpoint of the agent that is only in the archive, says to ask the user, and deletes nothing', async () => {
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'now\n');
        const archived = await keep(core, file, dec(2), 'agent\n', { kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' });
        assert.ok(archived.includes('.zip/'), 'the fixture needs the checkpoint in the archive');
        const store = codeLocation(box, file).storageRoot;
        const before = snapshot(store);
        const vname = posix.basename(archived);
        const result = run(box, [...setAndLocate({ root: box.root, file }), assign({ vname }), guidePart('cleanup')], { shell });
        assert.equal(output(result, 'cleanup').stdout, `${notPlain(vname)}\n`);
        assert.equal(output(result, 'cleanup').stderr, '', 'the cleanup block wrote to stderr');
        assert.deepEqual(snapshot(store), before, 'the store changed');
        assert.equal((await core.listVersions(file)).find((version) => version.versionPath === archived)?.source, 'agent');
      });
    });

    // Round 2: the findings of the review, by their IDs in .work/spec.md.

    describe('H1, L2: view extracts each try into its own folder', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      for (const tool of TOOLS) {
        it(`H1: writes nothing outside the view and leaves no link in it when an archive holds links, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const store = codeLocation(box, path.join(box.root, 'src', 'a.ts')).storageRoot;
          const outside = path.join(box.dir, 'outside dir');
          writeFile(path.join(outside, 'secret.txt'), 'secret\n');
          const outsideBefore = snapshot(outside);
          // November links a folder and a version name to places outside the box's project; December has files under them.
          writeFile(
            path.join(store, 'history-2026-11.zip'),
            zipWithModes([
              { name: 'lib', data: outside, mode: LINK_MODE },
              { name: 'src/a_20261120090000.ts', data: path.join(outside, 'secret.txt'), mode: LINK_MODE },
              { name: 'src/a_20261121090000.ts', data: 'november\n' },
            ]),
          );
          writeFile(
            path.join(store, 'history-2026-12.zip'),
            zipWithModes([
              { name: 'lib/b_20261201090000.ts', data: 'through the link\n' },
              { name: 'src/a_20261201090000.ts', data: 'december\n' },
            ]),
          );
          const storeBefore = snapshot(store);
          const result = run(box, [...viewParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, { tool }), viewVars()], { shell });
          const view = viewVarsOf(result)['view'] ?? '';
          assert.notEqual(view, '', 'no view was made');
          assert.deepEqual(snapshot(outside), outsideBefore, 'something was written outside the view');
          assert.deepEqual(linksUnder(view), [], 'the view holds links');
          assert.deepEqual(fs.readdirSync(box.tmp), [posix.basename(view)], 'a try folder was left in TMPDIR');
          assert.equal(fs.readFileSync(path.join(view, 'src', 'a_20261201090000.ts'), 'utf8'), 'december\n');
          assert.deepEqual(snapshot(store), storeBefore, 'the store changed');
        });
      }

      it('L2: a try that fails half way leaves nothing behind, so the view ends with the right bytes', async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const fx = await twoMonths(box);
        const entry = `src/${versionFileName(fx.loc, formatTimestamp(nov(20)))}`;
        const expected = (await archivedFiles(fx.store, '2026-11'))[entry];
        assert.ok(expected !== undefined, `the fixture has no ${entry}`);
        const mark = path.join(box.dir, 'bad run.txt');
        fakeSleep(box);
        // The first extraction writes bad bytes for the entry into its folder and fails; later runs are the real unzip.
        fakeUnzip(
          box,
          [
            'd=; prev=',
            'for a; do if [ "$prev" = -d ]; then d=$a; fi; prev=$a; done',
            `if [ -n "$d" ] && [ ! -e ${shQuote(mark)} ]; then`,
            `  : > ${shQuote(mark)}`,
            '  mkdir -p "$d/src"',
            `  printf 'bad bytes' > "$d/${entry}"`,
            '  exit 2',
            'fi',
            'exec "$real" "$@"',
          ].join('\n'),
        );
        const result = run(box, [...viewParts({ root: box.root, file: fx.file }, { tool: 'unzip' }), viewVars()], { shell, fakeBin: true });
        assert.ok(fs.existsSync(mark), 'the fake never failed an extraction');
        const view = viewVarsOf(result)['view'] ?? '';
        assert.equal(fs.readFileSync(path.join(view, entry)).toString('base64'), expected, 'the view kept the bytes of the failed try');
        assert.deepEqual(fs.readdirSync(box.tmp), [posix.basename(view)], 'a try folder was left in TMPDIR');
      });
    });

    describe('M1: names that start with -', () => {
      /** `-docs.md` at the root (November and December) and `-dist/app.js`, both deleted, plus other files in the same archives. */
      async function dashNames(box: Box): Promise<{ core: HistoryCore; store: string; docs: string; app: string }> {
        const core = coreFor(box, { archive: true });
        const docs = path.join(box.root, '-docs.md');
        const app = path.join(box.root, '-dist', 'app.js');
        await keep(core, docs, nov(20), 'docs, november\n');
        await keep(core, docs, dec(1), 'docs, december\n');
        await keep(core, app, dec(1), 'app\n');
        await keep(core, path.join(box.root, 'a.md'), dec(1), 'another file at the root, longer than the others\n');
        await keep(core, path.join(box.root, 'src', 'x.ts'), dec(1), 'x\n');
        return { core, store: codeLocation(box, docs).storageRoot, docs, app };
      }

      for (const tool of TOOLS) {
        for (const which of ['docs', 'app'] as const) {
          it(`M1: zip_versions lists the versions of ${which === 'docs' ? '-docs.md' : '-dist/app.js'}, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const fx = await dashNames(box);
            const file = fx[which];
            const expected = (await fx.core.listVersions(file)).map((version) => zipVersionLine(fx.store, version));
            const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('versions', 'zip_versions')], { shell });
            assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
          });

          it(`M1: zip_get gets only the entry of ${which === 'docs' ? '-docs.md' : '-dist/app.js'}, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const fx = await dashNames(box);
            const [version] = await fx.core.listVersions(fx[which]);
            assert.ok(version);
            const { archivePath, entryName } = entryRef(fx.store, version);
            const out = path.join(box.tmp, 'got');
            const result = run(box, [...zipParts({ root: box.root, file: fx[which] }, tool), rawPart('get', `zip_get ${shQuote(archivePath)} ${shQuote(entryName)} ${shQuote(out)}`)], {
              shell,
            });
            assert.equal(output(result, 'get').status, 0, `zip_get failed: ${output(result, 'get').stderr}`);
            assert.deepEqual(fs.readFileSync(out), await codeBytes(fx.core, version));
          });
        }

        it(`M1: deleted-restore restores -docs.md with its own bytes, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const fx = await dashNames(box);
          const result = run(box, [...zipParts({ root: box.root, file: fx.docs }, tool), guidePart('deleted-restore')], { shell });
          assert.equal(output(result, 'deleted-restore').stdout, '', 'the block said it restored nothing');
          assert.equal(fs.readFileSync(fx.docs, 'utf8'), 'docs, december\n');
          assert.deepEqual(tempFilesUnder(box.dir), []);
        });
      }
    });

    describe("M2: an archive that can't be listed", () => {
      /** A fake unzip that fails on November's archive and runs the real one for the rest, and a fake sleep. */
      function novemberFails(box: Box): void {
        fakeSleep(box);
        fakeUnzip(box, ['case "$*" in *history-2026-11.zip*) exit 1 ;; esac', 'exec "$real" "$@"'].join('\n'));
      }

      it("M2: zip_versions prints the versions of the months it can read and returns 1 when one archive can't be listed", async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const fx = await twoMonths(box);
        const expected = (await fx.core.listVersions(fx.file))
          .filter((version) => version.versionPath.includes('history-2026-12.zip/'))
          .map((version) => zipVersionLine(fx.store, version));
        assert.equal(expected.length, 2);
        novemberFails(box);
        const result = run(box, [...zipParts({ root: box.root, file: fx.file }, 'unzip'), rawPart('versions', 'zip_versions')], { shell, fakeBin: true });
        const versions = output(result, 'versions');
        assert.deepEqual(linesOf(versions.stdout), expected);
        assert.equal(versions.status, 1, 'zip_versions returned 0 with an archive it could not list');
        assert.ok(linesOf(versions.stderr).includes(`can't read ${path.join(fx.store, 'history-2026-11.zip')}: tried 4 times`), `stderr: ${versions.stderr}`);
      });

      it("M2: deleted-restore restores nothing when an archive can't be listed, even when a plain version is the newest", async function () {
        requireTool(this, 'unzip');
        const box = makeBox();
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', 'gone.ts');
        await keep(core, file, nov(20), 'november\n');
        await keep(core, file, dec(1), 'december, archived\n');
        plainVersion(codeLocation(box, file), dec(5), 'newest, plain\n');
        novemberFails(box);
        const result = run(box, [...zipParts({ root: box.root, file }, 'unzip'), guidePart('deleted-restore')], { shell, fakeBin: true });
        assert.equal(output(result, 'deleted-restore').stdout, `can't read every archive, nothing restored: ${file}\n`);
        assert.ok(!fs.existsSync(file), 'the file was restored');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      });
    });

    describe('L1: a 0-byte archive is an empty one', () => {
      /** `src/<fileName>` with an archived version in November, and a 0-byte December archive. */
      async function emptyDecember(box: Box, fileName = 'a.ts'): Promise<{ file: string; store: string; loc: FileLocation }> {
        const core = coreFor(box, { archive: true });
        const file = path.join(box.root, 'src', fileName);
        writeFile(file, 'agent copy\n');
        await keep(core, file, nov(20), 'november\n');
        const loc = codeLocation(box, file);
        writeFile(path.join(loc.storageRoot, 'history-2026-12.zip'), '');
        return { file, store: loc.storageRoot, loc };
      }

      for (const tool of TOOLS) {
        it(`L1: zip_names prints nothing and returns 0 for a 0-byte archive, without running ${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const { file, store } = await emptyDecember(box);
          const runs = fakeLogged(box, tool);
          const sleeps = fakeSleep(box);
          const zip = path.join(store, 'history-2026-12.zip');
          const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('names', `zip_names ${shQuote(zip)}`)], { shell, fakeBin: true });
          const names = output(result, 'names');
          assert.equal(names.status, 0);
          assert.equal(names.stdout, '');
          assert.equal(names.stderr, '');
          assert.deepEqual(logLines(runs), [], `${tool} ran`);
          assert.deepEqual(logLines(sleeps), [], 'zip_names retried');
        });
      }

      it('L1: view skips a 0-byte archive and extracts the others', async function () {
        requireAnyZipTool(this);
        const box = makeBox();
        const { file, store } = await emptyDecember(box);
        const expected = await archivedFiles(store, '2026-11');
        fakeSleep(box);
        const result = run(box, [...viewParts({ root: box.root, file }), viewVars()], { shell, fakeBin: true });
        const view = output(result, 'view');
        assert.equal(view.stderr, '');
        assert.equal(linesOf(view.stdout).pop(), viewVarsOf(result)['vdir']);
        assert.deepEqual(snapshot(viewVarsOf(result)['view'] ?? ''), expected);
      });

      it("L1: checkpoint writes its checkpoint when the month's archive is 0 bytes", async function () {
        requireAnyZipTool(this);
        const box = makeBox();
        const { file, loc } = await emptyDecember(box);
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('checkpoint'), show('vname')], { shell, fakeBin: true });
        assert.equal(vars(result)['vname'], versionFileName(loc, STAMPS[0] ?? ''), `stdout: ${output(result, 'checkpoint').stdout}`);
        assert.ok(fs.existsSync(path.join(loc.versionDir, versionFileName(loc, STAMPS[0] ?? ''))));
      });

      it("L1: example writes its checkpoint when the month's archive is 0 bytes", async () => {
        const box = makeBox('alpha');
        const { loc } = await emptyDecember(box, 'parse.ts');
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script), show('vname')], { shell, fakeBin: true });
        assert.equal(vars(result)['vname'], versionFileName(loc, STAMPS[0] ?? ''), `stdout: ${output(result, 'example').stdout}`);
        assert.ok(fs.existsSync(path.join(loc.versionDir, versionFileName(loc, STAMPS[0] ?? ''))));
      });
    });

    describe('L3: no view inside the project or the store', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      for (const [what, mode, inStore] of [
        ['the project', 'project', false],
        ['the storage root', 'folder', true],
      ] as const) {
        it(`L3: view refuses when TMPDIR is inside ${what}, makes no folder that stays, and leaves hist, vdir and view as they were`, async () => {
          const box = makeBox();
          const fx = await twoMonths(box, mode);
          const tmp = inStore ? path.join(fx.store, 'tmp in store') : path.join(box.root, 'tmp in project');
          fs.mkdirSync(tmp, { recursive: true });
          const result = run(box, [...viewParts({ root: box.root, file: fx.file, mode, folder: path.join(box.dir, 'store dir') }), show('view', 'hist', 'vdir')], {
            shell,
            tmpdir: tmp,
          });
          assert.equal(output(result, 'view').stdout, `${VIEW_INSIDE}\n`);
          assert.deepEqual(fs.readdirSync(tmp), [], 'a folder was left in TMPDIR');
          assert.deepEqual(vars(result), { view: '', hist: fx.store, vdir: fx.loc.versionDir });
        });
      }
    });

    describe('N1: zips lists only the names the code reads', () => {
      it('N1: zips leaves out month 13, parts .0 and .01, part .1 and a folder named like an archive, and keeps parts .2 and .10', () => {
        const box = makeBox();
        const store = codeLocation(box, path.join(box.root, 'a.ts')).storageRoot;
        const names = [
          'history-2026-11.zip',
          'history-2026-12.2.zip',
          'history-2026-12.10.zip',
          'history-2026-13.zip',
          'history-2026-00.zip',
          'history-2026-12.0.zip',
          'history-2026-12.01.zip',
          'history-2026-12.1.zip',
        ];
        for (const name of names) {
          writeFile(path.join(store, name), 'zips reads no bytes\n');
        }
        fs.mkdirSync(path.join(store, 'history-2026-12.zip'));
        const kept = byteSorted(names.filter((name) => parseArchiveFileName(name) !== undefined));
        assert.deepEqual(kept, ['history-2026-11.zip', 'history-2026-12.10.zip', 'history-2026-12.2.zip'], 'the code reads other names');
        const result = run(
          box,
          [...zipParts({ root: box.root, file: path.join(box.root, 'a.ts') }), rawPart('all', 'zips'), rawPart('december', 'zips 2026-12')],
          { shell },
        );
        assert.deepEqual(linesOf(cleanStdout(result, 'all')), kept.map((name) => path.join(store, name)));
        assert.deepEqual(
          linesOf(cleanStdout(result, 'december')),
          kept.filter((name) => name.startsWith('history-2026-12.')).map((name) => path.join(store, name)),
        );
      });
    });

    describe('L5: view-drop and names outside ASCII', () => {
      it('L5: view-drop deletes nothing when view names a folder that is not a hk-view folder', () => {
        const box = makeBox();
        const precious = path.join(box.tmp, 'precious');
        writeFile(path.join(precious, 'keep.txt'), 'keep\n');
        run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'a.ts') }), rawPart('set view', `view=${shQuote(precious)}`), guidePart('view-drop')], { shell });
        assert.equal(fs.readFileSync(path.join(precious, 'keep.txt'), 'utf8'), 'keep\n');
      });

      for (const tool of TOOLS) {
        for (const name of ['café.md', '日本.md']) {
          /** The file `src/<name>` with versions in two months, archived by the code. */
          const nonAscii = async (box: Box): Promise<{ core: HistoryCore; file: string; store: string }> => {
            const core = coreFor(box, { archive: true });
            const file = path.join(box.root, 'src', name);
            await keep(core, file, nov(20), `${name}, november\n`);
            await keep(core, file, dec(1), `${name}, december\n`);
            return { core, file, store: codeLocation(box, file).storageRoot };
          };

          it(`L5: zip_versions lists src/${name} with no LANG or LC_ALL, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const fx = await nonAscii(box);
            const expected = (await fx.core.listVersions(fx.file)).map((version) => zipVersionLine(fx.store, version));
            const result = run(box, [...zipParts({ root: box.root, file: fx.file }, tool), rawPart('versions', 'zip_versions')], { shell });
            assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
          });

          it(`L5: zip_get gets src/${name} with no LANG or LC_ALL, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const fx = await nonAscii(box);
            const [version] = await fx.core.listVersions(fx.file);
            assert.ok(version);
            const { archivePath, entryName } = entryRef(fx.store, version);
            const out = path.join(box.tmp, 'got');
            const result = run(box, [...zipParts({ root: box.root, file: fx.file }, tool), rawPart('get', `zip_get ${shQuote(archivePath)} ${shQuote(entryName)} ${shQuote(out)}`)], {
              shell,
            });
            assert.equal(output(result, 'get').status, 0, `zip_get failed: ${output(result, 'get').stderr}`);
            assert.deepEqual(fs.readFileSync(out), await codeBytes(fx.core, version));
          });

          it(`L5: view extracts src/${name} under its own name with no LANG or LC_ALL, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const fx = await nonAscii(box);
            const expected = await archivedFiles(fx.store);
            const result = run(box, [...viewParts({ root: box.root, file: fx.file }, { tool }), viewVars()], { shell });
            assert.equal(output(result, 'view').stderr, '');
            assert.deepEqual(snapshot(viewVarsOf(result)['view'] ?? ''), expected);
          });
        }
      }
    });

    // Round 3: zip_has, an exact test for one entry, which the writing blocks use for Rule 8.

    describe('zip_has: whether an archive holds exactly one entry', () => {
      /** The entries December's archive holds: names outside ASCII, and one with the pattern characters `[` and `]`. */
      const HELD = ['src/日本_20261201090000.md', 'src/café_20261201090000.md', 'src/a[1]_20261201090000.ts'];
      /**
       * Names December's archive doesn't hold, each close to one it does: another second; `本` (E6 9C AC) as `杬` (E6 9D AC),
       * whose bytes differ only in one that the unzip of macOS prints as `?`; `é` as `è`, and as `e` with a combining accent;
       * a `?` that a pattern would match; the name without its extension; and `a1`, which the pattern `a[1]` matches.
       */
      const NOT_HELD = [
        'src/日本_20261201090001.md',
        'src/日杬_20261201090000.md',
        'src/cafè_20261201090000.md',
        'src/café_20261201090000.md',
        'src/日本_2026120109000?.md',
        'src/日本_20261201090000',
        'src/a1_20261201090000.ts',
      ];

      /** December's archive with HELD, written by the archive layer, and November's with `src/a1_…ts` only. Returns December's path. */
      async function heldArchives(box: Box): Promise<{ december: string; november: string }> {
        const store = codeLocation(box, path.join(box.root, 'src', 'a.ts')).storageRoot;
        const december = path.join(store, 'history-2026-12.zip');
        const november = path.join(store, 'history-2026-11.zip');
        await writeArchive(december, HELD.map((name) => ({ name, data: `${name}\n` })));
        await writeArchive(november, [{ name: 'src/a1_20261120090000.ts', data: 'a1\n' }]);
        assert.deepEqual(Object.keys(await archivedFiles(store, '2026-12')), HELD, 'the archive layer wrote other names');
        assert.deepEqual(NOT_HELD.filter((name) => HELD.includes(name)), [], 'a look-alike is a name the archive holds');
        return { december, november };
      }

      /** One part per query, `zip_has ZIP ENTRY` and nothing else, under the keys `has 0`, `has 1`, … */
      function hasParts(queries: readonly (readonly [string, string])[]): Part[] {
        return queries.map(([zip, entry], index) => rawPart(`has ${index}`, `zip_has ${shQuote(zip)} ${shQuote(entry)}`));
      }

      for (const tool of TOOLS) {
        it(`zip_has gives 0 for each entry the archive holds and 1 for each look-alike it doesn't, with no LANG or LC_ALL, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const { december, november } = await heldArchives(box);
          const queries: (readonly [string, string])[] = [
            ...HELD.map((entry) => [december, entry] as const),
            ...NOT_HELD.map((entry) => [december, entry] as const),
            [november, 'src/a[1]_20261120090000.ts'],
          ];
          const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, tool), ...hasParts(queries)], { shell });
          const statuses = Object.fromEntries(queries.map(([zip, entry], index) => [`${path.basename(zip)} ${entry}`, output(result, `has ${index}`).status]));
          const expected = Object.fromEntries(queries.map(([zip, entry], index) => [`${path.basename(zip)} ${entry}`, index < HELD.length ? 0 : 1]));
          assert.deepEqual(statuses, expected);
          queries.forEach((_, index) => assert.equal(output(result, `has ${index}`).stderr, '', `zip_has wrote to stderr for query ${index}`));
        });

        it(`zip_has gives 2 and names the archive on stderr when it can't be read after four tries, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const { december } = await heldArchives(box);
          const runs = path.join(box.dir, `${tool} log.txt`);
          fakeCommand(box, tool, [`printf '%s\\n' "$*" >> ${shQuote(runs)}`, 'exit 1'].join('\n'));
          const sleeps = fakeSleep(box);
          const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, tool), ...hasParts([[december, HELD[0] ?? '']])], {
            shell,
            fakeBin: true,
          });
          const has = output(result, 'has 0');
          assert.equal(has.status, 2);
          assert.equal(has.stderr, `can't read ${december}: tried 4 times\n`);
          assert.equal(logLines(runs).length, 4, `${tool} runs`);
          assert.deepEqual(logLines(sleeps), ['1', '1', '1']);
        });

        it(`zip_has gives 1 for a 0-byte archive without running ${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const zip = path.join(codeLocation(box, path.join(box.root, 'src', 'a.ts')).storageRoot, 'history-2026-12.zip');
          writeFile(zip, '');
          const runs = fakeLogged(box, tool);
          const sleeps = fakeSleep(box);
          const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, tool), ...hasParts([[zip, HELD[0] ?? '']])], {
            shell,
            fakeBin: true,
          });
          const has = output(result, 'has 0');
          assert.equal(has.status, 1);
          assert.equal(has.stderr, '');
          assert.deepEqual(logLines(runs), [], `${tool} ran`);
          assert.deepEqual(logLines(sleeps), [], 'zip_has retried');
        });
      }
    });

    // Round 4: the findings of review pass 2, by their IDs in .work/spec.md.

    describe('R2-L2: extensions outside ASCII', () => {
      /** `src/a.é` and `src/a.ü`, both deleted, each with archived versions at stamps of its own. */
      async function twoExtensions(box: Box): Promise<{ core: HistoryCore; acute: string; umlaut: string; store: string }> {
        const core = coreFor(box, { archive: true });
        const acute = path.join(box.root, 'src', `a.${String.fromCharCode(0xe9)}`);
        const umlaut = path.join(box.root, 'src', `a.${String.fromCharCode(0xfc)}`);
        await keep(core, acute, nov(20), 'acute, november\n');
        await keep(core, acute, dec(1), 'acute, newest\n');
        await keep(core, umlaut, nov(21), 'umlaut, november\n');
        await keep(core, umlaut, dec(2), 'umlaut, newest of all\n');
        return { core, acute, umlaut, store: codeLocation(box, acute).storageRoot };
      }

      for (const tool of TOOLS) {
        for (const which of ['acute', 'umlaut'] as const) {
          it(`R2-L2: zip_versions lists only the versions of src/a.${which === 'acute' ? 'é' : 'ü'}, not those of the other extension, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const fx = await twoExtensions(box);
            const expected = (await fx.core.listVersions(fx[which])).map((version) => zipVersionLine(fx.store, version));
            assert.equal(expected.length, 2);
            const result = run(box, [...zipParts({ root: box.root, file: fx[which] }, tool), rawPart('versions', 'zip_versions')], { shell });
            assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
          });
        }

        it(`R2-L2: deleted-restore of src/a.é restores its own newest bytes, not the newer version of src/a.ü, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const fx = await twoExtensions(box);
          const result = run(box, [...zipParts({ root: box.root, file: fx.acute }, tool), guidePart('deleted-restore')], { shell });
          assert.equal(fs.existsSync(fx.acute) ? fs.readFileSync(fx.acute, 'utf8') : '(no file)', 'acute, newest\n', `stdout: ${output(result, 'deleted-restore').stdout}`);
          assert.ok(!fs.existsSync(fx.umlaut), 'the other file was restored');
          assert.deepEqual(tempFilesUnder(box.dir), []);
        });
      }
    });

    describe('R2-L3, R2-N4: view refuses a folder that is in the project or the store by its physical path', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      /** Runs set to view with TMPDIR at `tmpdir`, and checks the refusal: the exact line, nothing left in `inside`, and the variables kept. */
      function assertRefused(box: Box, values: Parameters<typeof viewParts>[0], tmpdir: string, inside: string): void {
        const result = run(box, [...viewParts(values), show('view', 'hist', 'vdir', 'store', 'store_vdir')], { shell, tmpdir });
        assert.equal(output(result, 'view').stdout, `${VIEW_INSIDE}\n`);
        assert.deepEqual(fs.readdirSync(inside), [], 'a folder was left where TMPDIR leads');
        const after = vars(result);
        assert.equal(after['view'], '');
        assert.equal(after['hist'], after['store']);
        assert.equal(after['vdir'], after['store_vdir']);
      }

      it('R2-L3: view refuses when TMPDIR is a link that leads into the project', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const inside = path.join(box.root, 'tmp in project');
        fs.mkdirSync(inside);
        const link = path.join(box.dir, 'tmp link');
        fs.symlinkSync(inside, link);
        assertRefused(box, { root: box.root, file: fx.file }, link, inside);
      });

      it('R2-L3: view refuses when TMPDIR is a link that leads into the store', async () => {
        const box = makeBox();
        const fx = await twoMonths(box, 'folder');
        const inside = path.join(fx.store, 'tmp in store');
        fs.mkdirSync(inside);
        const link = path.join(box.dir, 'tmp link');
        fs.symlinkSync(inside, link);
        assertRefused(box, { root: box.root, file: fx.file, mode: 'folder', folder: fx.options.folder ?? '' }, link, inside);
      });

      it('R2-L3: view refuses when TMPDIR is inside the store and the storage folder is spelled with a trailing slash', async () => {
        const box = makeBox();
        const fx = await twoMonths(box, 'folder');
        const inside = path.join(fx.store, 'tmp in store');
        fs.mkdirSync(inside);
        assertRefused(box, { root: box.root, file: fx.file, mode: 'folder', folder: `${fx.options.folder ?? ''}/` }, inside, inside);
      });

      it('R2-N4: a view that refuses keeps the earlier view open, with hist and vdir as they were', async () => {
        const box = makeBox();
        const fx = await twoMonths(box);
        const inside = path.join(box.root, 'tmp in project');
        fs.mkdirSync(inside);
        const result = run(
          box,
          [
            ...viewParts({ root: box.root, file: fx.file }),
            showAs('first', 'view', 'hist', 'vdir'),
            rawPart('tmp', `TMPDIR=${shQuote(inside)}`),
            guidePart('view'),
            show('view', 'hist', 'vdir'),
          ],
          { shell },
        );
        const first = vars(result, 'first');
        assert.ok((first['view'] ?? '') !== '', 'the first view was not made');
        assert.equal(output(result, 'view#2').stdout, `${VIEW_INSIDE}\n`);
        assert.deepEqual(vars(result), first);
        assert.ok(fs.existsSync(first['view'] ?? ''), 'the earlier view is gone');
        assert.deepEqual(fs.readdirSync(inside), [], 'a folder was left in the project');
      });
    });

    describe('R2-L4, R2-L6: hostile archives', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      for (const tool of TOOLS) {
        it(`R2-L4: a folder entry of mode 0555 and a file of mode 0000 keep the first copy, leave no try folder, and view-drop removes the view, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          try {
            const store = codeLocation(box, path.join(box.root, 'src', 'a.ts')).storageRoot;
            // A file of mode 0000 can be read anyway as root, so that part only runs for another user.
            const asRoot = process.getuid?.() === 0;
            writeFile(
              path.join(store, 'history-2026-11.zip'),
              zipWithModes([
                { name: 'src/', data: '', mode: 0o040555 },
                { name: 'src/a_20261120090000.ts', data: 'first copy\n', mode: 0o100444 },
                ...(asRoot ? [] : [{ name: 'src/z_20261120090000.ts', data: 'no mode bits\n', mode: 0o100000 }]),
              ]),
            );
            writeFile(
              path.join(store, 'history-2026-12.zip'),
              zipWithModes([
                { name: 'src/', data: '', mode: 0o040555 },
                { name: 'src/a_20261120090000.ts', data: 'second copy\n' },
                { name: 'src/b_20261201090000.ts', data: 'december\n' },
              ]),
            );
            const names = ['src/a_20261120090000.ts', 'src/b_20261201090000.ts', 'src/z_20261120090000.ts'];
            // The view is gone after view-drop, so its files are printed before: one `name<TAB>content` line each.
            const read = rawPart(
              'view files',
              `for f in ${names.join(' ')}; do printf '%s\\t' "$f"; cat -- "$view/$f" 2>/dev/null || printf '(unreadable)\\n'; done`,
            );
            const result = run(
              box,
              [...viewParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, { tool }), viewVars(), read, guidePart('view-drop')],
              { shell },
            );
            const view = viewVarsOf(result)['view'] ?? '';
            assert.notEqual(view, '', 'no view was made');
            const made = output(result, 'view');
            assert.equal(made.stderr, '', 'the view block wrote to stderr');
            assert.equal(linesOf(made.stdout).pop(), viewVarsOf(result)['vdir'], 'the view block stopped before its last line');
            const files = Object.fromEntries(
              linesOf(output(result, 'view files').stdout).map((line) => [line.slice(0, line.indexOf('\t')), `${line.slice(line.indexOf('\t') + 1)}\n`]),
            );
            assert.equal(files['src/a_20261120090000.ts'], 'first copy\n', 'the first copy did not stay');
            assert.equal(files['src/b_20261201090000.ts'], 'december\n');
            if (!asRoot) {
              assert.equal(files['src/z_20261120090000.ts'], 'no mode bits\n');
            }
            assert.deepEqual(
              fs.readdirSync(box.tmp).filter((name) => name.startsWith('hk-try.')),
              [],
              'a try folder was left in TMPDIR',
            );
            assert.ok(!fs.existsSync(view), 'view-drop left the view');
          } finally {
            makeWritable(box.dir);
          }
        });

        for (const order of ['the link first', 'the file first'] as const) {
          it(`R2-L6: a link entry lib and a file lib/x in the same archive, ${order}, write nothing outside the view and leave no link in it, with zip_tool=${tool}`, async function () {
            requireTool(this, tool);
            const box = makeBox();
            const store = codeLocation(box, path.join(box.root, 'src', 'a.ts')).storageRoot;
            const outside = path.join(box.dir, 'outside dir');
            writeFile(path.join(outside, 'kept.txt'), 'kept\n');
            const outsideBefore = snapshot(outside);
            const link = { name: 'lib', data: outside, mode: LINK_MODE };
            const file = { name: 'lib/x_20261201090000.ts', data: 'through the link\n' };
            writeFile(path.join(store, 'history-2026-12.zip'), zipWithModes(order === 'the link first' ? [link, file] : [file, link]));
            const result = run(box, [...viewParts({ root: box.root, file: path.join(box.root, 'src', 'a.ts') }, { tool }), viewVars()], { shell });
            const view = viewVarsOf(result)['view'] ?? '';
            assert.notEqual(view, '', 'no view was made');
            assert.deepEqual(snapshot(outside), outsideBefore, 'something was written outside the view');
            assert.deepEqual(linksUnder(view), [], 'the view holds links');
            assert.deepEqual(fs.readdirSync(box.tmp), [posix.basename(view)], 'a try folder was left in TMPDIR');
          });
        }
      }
    });

    describe('R2-N2: zip_locale', () => {
      for (const [listed, expected] of [
        [['af_ZA.UTF-8', 'en_US.UTF-8'], 'en_US.UTF-8'],
        [['af_ZA.UTF-8', 'C.utf8', 'en_US.UTF-8'], 'C.utf8'],
        [['af_ZA.UTF-8', 'en_US.UTF-8', 'C.utf8', 'C.UTF-8'], 'C.UTF-8'],
        [['C', 'POSIX', 'af_ZA.UTF-8', 'de_DE.UTF-8'], 'af_ZA.UTF-8'],
      ] as const) {
        it(`R2-N2: zip_locale is ${expected} when locale -a lists ${listed.join(', ')}`, () => {
          const box = makeBox();
          fakeCommand(
            box,
            'locale',
            [`if [ "$1" = -a ]; then printf '%s\\n' ${listed.map(shQuote).join(' ')}; exit 0; fi`, `exec ${shQuote(realCommand('locale'))} "$@"`].join('\n'),
          );
          const result = run(box, [...zipParts({ root: box.root, file: path.join(box.root, 'a.ts') }), show('zip_locale')], { shell, fakeBin: true });
          assert.equal(vars(result)['zip_locale'], expected);
        });
      }
    });

    // HK-01: the two-operand `ln SRC DIR` links into a folder that has the target's name and reports success. The blocks
    // publish with the two-argument `link`, which fails when anything, a folder included, has the name.
    describe('HK-01: a folder at the name a block links', () => {
      /** The name of the version of the file at `loc` at the stamp `index` of STAMPS. */
      function stampName(loc: FileLocation, index: number): string {
        return versionFileName(loc, STAMPS[index] ?? '');
      }

      /** Fails unless `folder` is still a folder with nothing in it. */
      function assertEmptyFolder(folder: string): void {
        assert.ok(fs.lstatSync(folder).isDirectory(), `${folder} is no longer a folder`);
        assert.deepEqual(fs.readdirSync(folder), [], `the block wrote into the folder at ${folder}`);
      }

      /** Fails unless the only agent checkpoint of `file` is `vname`, at the second stamp, as the code reads it, and no temp file is left. */
      async function assertNextSecond(box: Box, file: string, vname: string): Promise<void> {
        const loc = codeLocation(box, file);
        assert.equal(vname, stampName(loc, 1), 'the block did not take the next second');
        const agents = (await coreFor(box).listVersions(file)).filter((version) => version.source === 'agent');
        assert.deepEqual(
          agents.map((version) => version.versionPath),
          [path.join(loc.versionDir, vname)],
        );
        assert.equal(agents[0]?.note, GUIDE_NOTE);
        assert.deepEqual(fs.readFileSync(path.join(loc.versionDir, vname)), fs.readFileSync(file));
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      }

      /** The checkpoint block, or the example block pointed at the box's project, as one part. */
      const WRITERS: readonly (readonly [string, string, (box: Box, file: string) => Part[]])[] = [
        // Each ends with checkpoint-keep, as for an agent that keeps the checkpoint: its staged files go.
        ['checkpoint', 'my app', (box, file) => [...zipParts({ root: box.root, file }), guidePart('checkpoint'), guidePart('checkpoint-keep')]],
        ['example', 'alpha', (box) => [rawPart('checkpoint', block('example').split(EXAMPLE_ROOT).join(box.root)), guidePart('checkpoint-keep')]],
      ];

      for (const [writer, rootName, parts] of WRITERS) {
        it(`HK-01: ${writer} leaves a folder at the sidecar name empty, publishes nothing at that second, and takes the next one`, async () => {
          const box = makeBox(rootName);
          const file = path.join(box.root, 'src', 'parse.ts');
          writeFile(file, 'export function parse() {}\n');
          const loc = codeLocation(box, file);
          const folder = path.join(loc.versionDir, stampName(loc, 0) + META_SUFFIX);
          fs.mkdirSync(folder, { recursive: true });
          fakeDate(box, STAMPS);
          fakeSleep(box);
          const result = run(box, [...parts(box, file), show('vname')], { shell, fakeBin: true });
          assertEmptyFolder(folder);
          assert.ok(!fs.existsSync(path.join(loc.versionDir, stampName(loc, 0))), 'a version was published at the second whose sidecar name is a folder');
          await assertNextSecond(box, file, vars(result)['vname'] ?? '');
        });

        it(`HK-01: ${writer} leaves a folder that takes the version name right before the link empty, takes its sidecar back, and takes the next second`, async () => {
          const box = makeBox(rootName);
          const file = path.join(box.root, 'src', 'parse.ts');
          writeFile(file, 'export function parse() {}\n');
          const loc = codeLocation(box, file);
          const fake = fakeLink(box, { on: 'version', folder: true });
          fakeDate(box, STAMPS);
          fakeSleep(box);
          const result = run(box, [...parts(box, file), show('vname')], { shell, fakeBin: true });
          const taken = racedFor(fake);
          assert.equal(taken, path.join(loc.versionDir, stampName(loc, 0)));
          assertEmptyFolder(taken);
          assert.ok(!fs.existsSync(taken + META_SUFFIX), 'the sidecar of the second the folder took is still there');
          await assertNextSecond(box, file, vars(result)['vname'] ?? '');
        });
      }

      it('HK-01: deleted-restore leaves a folder that takes the file name right before the link empty, and says nothing was restored', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'gone.ts');
        await keep(coreFor(box), file, nov(20), 'old content\n');
        const store = codeLocation(box, file).storageRoot;
        const before = snapshot(store);
        const fake = fakeLink(box, { on: 'version', folder: true });
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore')], { shell, fakeBin: true });
        assert.equal(racedFor(fake), file);
        assertEmptyFolder(file);
        assert.equal(output(result, 'deleted-restore').stdout, `the file exists or can't be written, nothing restored: ${file}\n`);
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        assert.deepEqual(snapshot(store), before, 'the store changed');
      });
    });

    // HK-20: the store reads only regular archive files and never follows a link to one. A month whose archive is a link
    // is not part of the history: no reader lists it, and its names are no collision for a checkpoint.
    describe('HK-20: a month whose archive is a link', () => {
      beforeEach(function () {
        requireAnyZipTool(this);
      });

      /** A store with a regular November archive and a December archive that is a link to a zip outside the store. */
      interface LinkedMonth {
        readonly core: HistoryCore;
        readonly loc: FileLocation;
        readonly store: string;
        /** The November archive, a regular file the code wrote. */
        readonly regular: string;
        /** The December archive, a link. */
        readonly linked: string;
        /** The entry only the linked month holds: the file's version at the first of STAMPS. */
        readonly linkedEntry: string;
      }

      /** `file` saved by the code in November; a version of it at the first of STAMPS only in a linked December archive. */
      async function linkedMonth(box: Box, file: string): Promise<LinkedMonth> {
        const core = coreFor(box, { archive: true });
        writeFile(file, 'agent copy\n');
        await keep(core, file, nov(20), 'november\n');
        const loc = codeLocation(box, file);
        const store = loc.storageRoot;
        const linkedEntry = posix.relative(store, path.join(loc.versionDir, versionFileName(loc, STAMPS[0] ?? '')));
        const target = path.join(box.dir, 'elsewhere', 'history-2026-12.zip');
        await writeArchive(target, [{ name: linkedEntry, data: 'only in the linked month\n' }]);
        const linked = path.join(store, 'history-2026-12.zip');
        fs.symlinkSync(target, linked);
        const regular = path.join(store, 'history-2026-11.zip');
        const listed = await core.listVersions(file);
        assert.deepEqual(
          listed.map((version) => entryRef(store, version).archivePath),
          [regular],
          'the code must read the regular month alone',
        );
        return { core, loc, store, regular, linked, linkedEntry };
      }

      it('HK-20: zips lists the regular month and not the month whose archive is a link', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        const fx = await linkedMonth(box, file);
        const result = run(box, [...zipParts({ root: box.root, file }), rawPart('zips', 'zips')], { shell });
        assert.deepEqual(linesOf(cleanStdout(result, 'zips')), [fx.regular]);
      });

      for (const tool of TOOLS) {
        it(`HK-20: zip_versions lists the versions in the regular month and not the one only a linked month holds, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const file = path.join(box.root, 'src', 'a.ts');
          const fx = await linkedMonth(box, file);
          const expected = (await fx.core.listVersions(file)).map((version) => zipVersionLine(fx.store, version));
          const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('versions', 'zip_versions')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'versions')), expected);
        });

        it(`HK-20: view leaves out the entries of a linked month, with zip_tool=${tool}`, async function () {
          requireTool(this, tool);
          const box = makeBox();
          const file = path.join(box.root, 'src', 'a.ts');
          const fx = await linkedMonth(box, file);
          const expected = await layoutOf(fx.core, fx.store, file);
          const result = run(box, [...viewParts({ root: box.root, file }, { tool }), rawPart('versions', 'versions'), viewVars()], { shell });
          assert.deepEqual(linesOf(unview(result, cleanStdout(result, 'versions'))), expected);
          assert.ok(!fs.existsSync(path.join(viewVarsOf(result)['view'] ?? '', fx.linkedEntry)), "the view holds the linked month's entry");
        });
      }

      it('HK-20: checkpoint takes a name that only a linked month holds, which is no collision for the store', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        const fx = await linkedMonth(box, file);
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('checkpoint'), show('vname')], { shell, fakeBin: true });
        const vname = vars(result)['vname'] ?? '';
        assert.equal(vname, versionFileName(fx.loc, STAMPS[0] ?? ''), `the block took another second: ${output(result, 'checkpoint').stdout}`);
        const agent = (await fx.core.listVersions(file)).find((version) => version.source === 'agent');
        assert.equal(agent?.versionPath, path.join(fx.loc.versionDir, vname));
      });

      it('HK-20: example takes a name that only a linked month holds, which is no collision for the store', async function () {
        requireTool(this, 'unzip');
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        const fx = await linkedMonth(box, file);
        fakeDate(box, STAMPS);
        fakeSleep(box);
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script), show('vname')], { shell, fakeBin: true });
        assert.equal(vars(result)['vname'], versionFileName(fx.loc, STAMPS[0] ?? ''), `the block took another second: ${output(result, 'example').stdout}`);
      });
    });

    // HK-44: an archive another tool wrote can hold two records of one exact name. The store reads the last one, the
    // readers of the guide would stream both or keep the first. The blocks refuse such a name instead.
    describe('HK-44: a name an archive holds twice', () => {
      /** The entry the archive holds twice: the newest version of `src/a.ts`. */
      const TWICE = 'src/a_20261203100000.ts';
      /** The entry the archive holds once: an older version of `src/a.ts`. */
      const ONCE = 'src/a_20261201100000.ts';
      const FIRST = 'first record\n';
      const SECOND = 'second record\n';

      /** A project store whose December archive holds `TWICE` in two records with distinct bytes, and `ONCE`; `src/a.ts` is deleted. */
      function twiceStore(box: Box): { file: string; store: string; zip: string } {
        const store = path.join(box.root, '.history');
        const zip = path.join(store, 'history-2026-12.zip');
        writeFile(
          zip,
          zipWithModes([
            { name: TWICE, data: FIRST },
            { name: ONCE, data: 'older\n' },
            { name: TWICE, data: SECOND },
          ]),
        );
        return { file: path.join(box.root, 'src', 'a.ts'), store, zip };
      }

      /** Fails when any file in the box, outside the runner's output, holds the two records one after the other. */
      function assertNoConcatenation(box: Box): void {
        const joined = Buffer.from(FIRST + SECOND).toString('base64');
        const found = Object.entries(snapshot(box.dir))
          .filter(([relative, content]) => !relative.startsWith('shell out') && content === joined)
          .map(([relative]) => relative);
        assert.deepEqual(found, [], 'a file holds both records joined');
      }

      for (const tool of TOOLS) {
        it(`HK-44: zip_get refuses an entry the archive holds twice, says so, and doesn't retry, with zip_tool=${tool}`, function () {
          requireTool(this, tool);
          const box = makeBox();
          const { file, zip } = twiceStore(box);
          const sleeps = fakeSleep(box);
          const out = path.join(box.tmp, 'got');
          const result = run(box, [...zipParts({ root: box.root, file }, tool), rawPart('get', `zip_get ${shQuote(zip)} ${shQuote(TWICE)} ${shQuote(out)}`)], {
            shell,
            fakeBin: true,
          });
          const got = output(result, 'get');
          assert.notEqual(got.status, 0, 'zip_get read an entry the archive holds twice');
          assert.ok(
            linesOf(got.stdout + got.stderr).some((line) => line.includes(TWICE) && /\bmore than once\b/.test(line)),
            `no line says the archive holds ${TWICE} more than once:\n${got.stdout}${got.stderr}`,
          );
          assert.deepEqual(logLines(sleeps), [], 'zip_get retried');
          assertNoConcatenation(box);
        });

        it(`HK-44: view leaves out a name an archive holds twice and prints twice: with the archive and the entry, with zip_tool=${tool}`, function () {
          requireTool(this, tool);
          const box = makeBox();
          const { file, zip } = twiceStore(box);
          const result = run(box, [...viewParts({ root: box.root, file }, { tool }), viewVars()], { shell });
          const view = viewVarsOf(result)['view'] ?? '';
          assert.ok(linesOf(output(result, 'view').stdout).includes(`twice: ${zip}\t${TWICE}`), `no twice: line:\n${output(result, 'view').stdout}`);
          assert.ok(!fs.existsSync(path.join(view, TWICE)), 'the view holds one of the records');
          assert.equal(fs.readFileSync(path.join(view, ONCE), 'utf8'), 'older\n', 'the entry the archive holds once is missing');
          assertNoConcatenation(box);
        });

        it(`HK-44: view leaves the slot of a name an archive holds twice empty, also when a plain version has that name, with zip_tool=${tool}`, function () {
          requireTool(this, tool);
          const box = makeBox();
          const { file, store } = twiceStore(box);
          writeFile(path.join(store, TWICE), 'plain\n');
          const result = run(box, [...viewParts({ root: box.root, file }, { tool }), viewVars()], { shell });
          assert.ok(!fs.existsSync(path.join(viewVarsOf(result)['view'] ?? '', TWICE)), 'the view fills the slot of the name the archive holds twice');
        });

        it(`HK-44: deleted-restore restores nothing when the newest version is a name the archive holds twice, with zip_tool=${tool}`, function () {
          requireTool(this, tool);
          const box = makeBox();
          const { file, store } = twiceStore(box);
          const before = snapshot(store);
          fakeSleep(box);
          const result = run(box, [...zipParts({ root: box.root, file }, tool), guidePart('deleted-restore')], { shell, fakeBin: true });
          assert.ok(!fs.existsSync(file), `the file was restored: ${JSON.stringify(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')}`);
          assert.match(output(result, 'deleted-restore').stdout, /\bnothing restored\b/);
          assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
          assert.deepEqual(snapshot(store), before, 'the store changed');
          assertNoConcatenation(box);
        });

        it(`HK-44: deleted-restore restores nothing when a plain version ties with a name the archive holds twice, with zip_tool=${tool}`, function () {
          requireTool(this, tool);
          const box = makeBox();
          const { file, store } = twiceStore(box);
          writeFile(path.join(store, TWICE), 'plain\n');
          const before = snapshot(store);
          fakeSleep(box);
          const result = run(box, [...zipParts({ root: box.root, file }, tool), guidePart('deleted-restore')], { shell, fakeBin: true });
          assert.ok(!fs.existsSync(file), `the file was restored: ${JSON.stringify(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')}`);
          assert.match(output(result, 'deleted-restore').stdout, /\bnothing restored\b/);
          assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
          assert.deepEqual(snapshot(store), before, 'the store changed');
        });
      }
    });
  });
}

describe('agents guide: R2-N1, no sh block assigns status', () => {
  it('R2-N1: no sh block assigns a variable named status, which zsh keeps read-only', () => {
    const assigning = shFences().flatMap((fence) =>
      fence.body
        .split('\n')
        .map((line, index) => ({ line, at: fence.line + 1 + index }))
        .filter(({ line }) => /(?:^|[\s;&|(`{])status=/.test(line))
        .map(({ line, at }) => `line ${at}: ${line.trim()}`),
    );
    assert.deepEqual(assigning, []);
  });
});
