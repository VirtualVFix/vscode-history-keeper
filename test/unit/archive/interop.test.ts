// Interop with real zip tools. Tools read what we write: unzip -t, zipinfo -1, bsdtar -tf, python3 -m zipfile -t, and
// the bytes they extract. We read what tools write: zip from files, zip streaming from stdin (data descriptors),
// zip -fz (zip64), bsdtar, and Python's zipfile (plain, force_zip64, and to a non-seekable stream). A missing tool
// skips its test with a logged reason.
import * as assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { NewEntry } from '../../../src/core/archive/format';
import { readArchive, readEntryData } from '../../../src/core/archive/reader';
import type { ParsedArchive } from '../../../src/core/archive/reader';
import { ourArchive } from './ourArchive';
import { assertBytes, DEFAULT_CAPS, localMs, noiseBytes, openBytes, textBytes, utf8 } from './zipBytes';
import { makeTempDir, removeTempDir, requireTool, runTool } from './zipTools';
import type { ToolRun } from './zipTools';

const MTIME = localMs(2026, 12, 7, 10, 30, 14);

/** Asserts a tool run exited with 0, showing its output when it didn't. */
function assertRan(run: ToolRun, what: string): void {
  assert.equal(run.status, 0, `${what} exited with ${String(run.status)}: ${run.stderr}${run.stdout.toString('utf8').slice(0, 2000)}`);
}

/** Non-empty output lines of a tool run. */
function lines(run: ToolRun): string[] {
  return run.stdout
    .toString('utf8')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line !== '');
}

/** Parses an archive and reads every listed entry. */
async function readAll(bytes: Uint8Array): Promise<{ archive: ParsedArchive; data: Map<string, Uint8Array> }> {
  const handle = await openBytes(bytes);
  const archive = await readArchive(handle, DEFAULT_CAPS);
  const data = new Map<string, Uint8Array>();
  for (const entry of archive.entries) {
    data.set(entry.name, await readEntryData(handle, archive, entry, DEFAULT_CAPS));
  }
  return { archive, data };
}

/** Asserts the read entries are exactly the expected names with the expected bytes. */
function assertSameFiles(data: ReadonlyMap<string, Uint8Array>, expected: ReadonlyMap<string, Uint8Array>): void {
  assert.deepEqual([...data.keys()].sort(), [...expected.keys()].sort());
  for (const [name, bytes] of expected) {
    const got = data.get(name);
    assert.ok(got !== undefined, `${name} missing`);
    assertBytes(got, bytes, name);
  }
}

/** Prints, as JSON, each entry's name, base64 bytes, DOS date_time, Unix mode and maker system, read by Python's zipfile. */
const PYTHON_LIST = `
import base64, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as zf:
    out = [{'name': i.filename, 'data': base64.b64encode(zf.read(i)).decode('ascii'), 'dateTime': list(i.date_time),
            'mode': i.external_attr >> 16, 'system': i.create_system} for i in zf.infolist()]
sys.stdout.write(json.dumps(out))
`;

/** One entry as PYTHON_LIST prints it. */
interface PythonEntry {
  readonly name: string;
  readonly data: string;
  readonly dateTime: number[];
  readonly mode: number;
  readonly system: number;
}

/** Runs PYTHON_LIST on an archive. */
function pythonList(archivePath: string): PythonEntry[] {
  const run = runTool('python3', ['-I', '-c', PYTHON_LIST, archivePath]);
  assertRan(run, 'python3 zipfile list');
  return JSON.parse(run.stdout.toString('utf8')) as PythonEntry[];
}

/**
 * Writes an archive with Python's zipfile. argv: output path ('-' for stdout, a pipe that can't seek), mode ('plain',
 * 'zip64' for force_zip64, 'stream' for zf.open writes), then pairs of entry name and source file. Every entry is
 * deflated with the DOS time 2026-12-07 10:30:14 and mode 0644.
 */
const PYTHON_WRITE = `
import sys, zipfile
out, mode = sys.argv[1], sys.argv[2]
pairs = list(zip(sys.argv[3::2], sys.argv[4::2]))
with zipfile.ZipFile(sys.stdout.buffer if out == '-' else out, 'w') as zf:
    for name, src in pairs:
        with open(src, 'rb') as f:
            data = f.read()
        info = zipfile.ZipInfo(name, date_time=(2026, 12, 7, 10, 30, 14))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        if mode == 'plain':
            zf.writestr(info, data)
        else:
            with zf.open(info, 'w', force_zip64=(mode == 'zip64')) as w:
                w.write(data)
`;

describe('archive interop: tools read what we write', function () {
  this.timeout(60000);

  const ours: readonly NewEntry[] = [
    { name: 'notes.txt', data: textBytes(20000, 1), mtimeMs: MTIME },
    { name: 'bin/random.dat', data: Uint8Array.of(0x8f, 0x13, 0xe7), mtimeMs: MTIME },
    { name: 'empty.txt', data: new Uint8Array(0), mtimeMs: MTIME },
    { name: 'deep/a/b/c/d.ts', data: noiseBytes(200 * 1024, 2), mtimeMs: MTIME },
  ];
  const unicode: readonly NewEntry[] = [
    { name: 'папка/файл.txt', data: utf8('cyrillic'), mtimeMs: MTIME },
    { name: '日本/テスト.md', data: textBytes(500, 4), mtimeMs: MTIME },
    { name: 'emoji/😀.txt', data: noiseBytes(30, 5), mtimeMs: MTIME },
  ];
  let dir = '';
  let oursPath = '';
  let unicodePath = '';

  before(() => {
    dir = makeTempDir();
    oursPath = path.join(dir, 'ours.zip');
    unicodePath = path.join(dir, 'unicode.zip');
    writeFileSync(oursPath, ourArchive(ours).bytes);
    writeFileSync(unicodePath, ourArchive(unicode).bytes);
  });

  after(() => {
    if (dir !== '') {
      removeTempDir(dir);
    }
  });

  it('passes unzip -t', function () {
    requireTool(this, 'unzip');
    assertRan(runTool('unzip', ['-t', oursPath]), 'unzip -t');
  });

  it('passes unzip -t with UTF-8 names', function () {
    requireTool(this, 'unzip');
    assertRan(runTool('unzip', ['-t', unicodePath]), 'unzip -t');
  });

  it('is listed in order by zipinfo -1', function () {
    requireTool(this, 'zipinfo');
    const run = runTool('zipinfo', ['-1', oursPath]);
    assertRan(run, 'zipinfo -1');
    assert.deepEqual(
      lines(run),
      ours.map((e) => e.name),
    );
  });

  it('shows mode -rw-r--r-- for every entry in zipinfo', function () {
    requireTool(this, 'zipinfo');
    const run = runTool('zipinfo', [oursPath]);
    assertRan(run, 'zipinfo');
    const entryLines = lines(run).filter((line) => ours.some((e) => line.endsWith(` ${e.name}`)));
    assert.equal(entryLines.length, ours.length, lines(run).join('\n'));
    for (const line of entryLines) {
      assert.ok(line.startsWith('-rw-r--r--'), line);
    }
  });

  it('is listed in order by bsdtar -tf', function () {
    requireTool(this, 'bsdtar');
    const run = runTool('bsdtar', ['-tf', oursPath]);
    assertRan(run, 'bsdtar -tf');
    assert.deepEqual(
      lines(run),
      ours.map((e) => e.name),
    );
  });

  it('passes python3 -m zipfile -t', function () {
    requireTool(this, 'python3');
    assertRan(runTool('python3', ['-I', '-m', 'zipfile', '-t', oursPath]), 'python3 -m zipfile -t');
  });

  it('gives back each entry’s bytes through unzip -p', function () {
    requireTool(this, 'unzip');
    for (const entry of ours) {
      const run = runTool('unzip', ['-p', oursPath, entry.name]);
      assertRan(run, `unzip -p ${entry.name}`);
      assertBytes(run.stdout, entry.data, entry.name);
    }
  });

  it('gives back each entry’s bytes through bsdtar -xOf', function () {
    requireTool(this, 'bsdtar');
    for (const entry of ours) {
      const run = runTool('bsdtar', ['-xOf', oursPath, entry.name]);
      assertRan(run, `bsdtar -xOf ${entry.name}`);
      assertBytes(run.stdout, entry.data, entry.name);
    }
  });

  it('gives Python’s zipfile the UTF-8 names and bytes', function () {
    requireTool(this, 'python3');
    const listed = pythonList(unicodePath);
    assert.deepEqual(
      listed.map((e) => e.name),
      unicode.map((e) => e.name),
    );
    for (const [i, entry] of unicode.entries()) {
      assertBytes(Buffer.from(listed[i]?.data ?? '', 'base64'), entry.data, entry.name);
    }
  });

  it('gives Python’s zipfile the DOS date and time in local time', function () {
    requireTool(this, 'python3');
    for (const entry of pythonList(oursPath)) {
      assert.deepEqual(entry.dateTime, [2026, 12, 7, 10, 30, 14], entry.name);
    }
  });

  it('gives Python’s zipfile a Unix maker and mode 0100644', function () {
    requireTool(this, 'python3');
    for (const entry of pythonList(oursPath)) {
      assert.deepEqual([entry.system, entry.mode], [3, 0o100644], entry.name);
    }
  });
});

describe('archive interop: we read what tools write', function () {
  this.timeout(60000);

  const sources = new Map<string, Uint8Array>([
    ['notes.txt', textBytes(20000, 11)],
    ['bin/random.dat', noiseBytes(3, 12)],
    ['empty.txt', new Uint8Array(0)],
    ['deep/x/y.ts', noiseBytes(50 * 1024, 13)],
  ]);
  /** Odd seconds, so only the extended timestamp, not the DOS time, can hold it exactly. */
  const NOTES_MTIME_SECONDS = Date.UTC(2026, 11, 7, 10, 30, 15) / 1000;
  let dir = '';
  let src = '';

  before(() => {
    dir = makeTempDir();
    src = path.join(dir, 'src');
    for (const [name, data] of sources) {
      const file = path.join(src, ...name.split('/'));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    utimesSync(path.join(src, 'notes.txt'), NOTES_MTIME_SECONDS, NOTES_MTIME_SECONDS);
  });

  after(() => {
    if (dir !== '') {
      removeTempDir(dir);
    }
  });

  /** Runs a tool in the source folder and returns the archive it wrote at `output`. */
  function made(tool: 'zip' | 'bsdtar', args: readonly string[], output: string): Uint8Array {
    assertRan(runTool(tool, args, { cwd: src }), `${tool} ${args.join(' ')}`);
    return Uint8Array.from(readFileSync(output));
  }

  /** Writes an archive with PYTHON_WRITE; `output` '-' returns what Python wrote to its stdout pipe. */
  function madeByPython(output: string, mode: 'plain' | 'zip64' | 'stream', entries: ReadonlyMap<string, string>): Uint8Array {
    const pairs = [...entries].flatMap(([name, file]) => [name, path.join(src, ...file.split('/'))]);
    const run = runTool('python3', ['-I', '-c', PYTHON_WRITE, output, mode, ...pairs]);
    assertRan(run, `python3 zipfile ${mode}`);
    return output === '-' ? Uint8Array.from(run.stdout) : Uint8Array.from(readFileSync(output));
  }

  /** The sources under their own names, plus one UTF-8 name for the copy of notes.txt. */
  function pythonEntries(): { names: Map<string, string>; expected: Map<string, Uint8Array> } {
    const names = new Map<string, string>([...sources.keys()].map((name) => [name, name]));
    names.set('папка/файл.txt', 'notes.txt');
    const expected = new Map(sources);
    expected.set('папка/файл.txt', sources.get('notes.txt') ?? new Uint8Array(0));
    return { names, expected };
  }

  it('reads an archive zip made from files and folders, skipping the folder entries', async function () {
    requireTool(this, 'zip');
    const output = path.join(dir, 'zip-files.zip');
    const { archive, data } = await readAll(made('zip', ['-q', '-r', output, 'notes.txt', 'bin', 'empty.txt', 'deep'], output));
    assertSameFiles(data, sources);
    assert.deepEqual(
      archive.skipped.map((s) => s.reason),
      archive.skipped.map(() => 'folder'),
    );
    assert.ok(archive.skipped.length >= 3, `folder entries: ${archive.skipped.map((s) => s.rawName).join(', ')}`);
  });

  it('takes the modification time from the extended timestamp zip writes', async function () {
    requireTool(this, 'zip');
    const output = path.join(dir, 'zip-time.zip');
    const { archive } = await readAll(made('zip', ['-q', output, 'notes.txt'], output));
    assert.equal(archive.entries[0]?.mtimeMs, NOTES_MTIME_SECONDS * 1000);
  });

  it('reads an archive zip streams from stdin, with a data descriptor', async function () {
    requireTool(this, 'zip');
    const input = textBytes(100 * 1024, 14);
    const run = runTool('zip', ['-q', '-', '-'], { input });
    assertRan(run, 'zip - -');
    const { archive, data } = await readAll(Uint8Array.from(run.stdout));
    assertSameFiles(data, new Map([['-', input]]));
    assert.equal(archive.appendable, false);
  });

  it('reads an archive zip -fz writes with zip64 fields', async function () {
    requireTool(this, 'zip');
    const output = path.join(dir, 'zip-fz.zip');
    const { data } = await readAll(made('zip', ['-q', '-fz', output, 'notes.txt', 'bin/random.dat', 'empty.txt', 'deep/x/y.ts'], output));
    assertSameFiles(data, sources);
  });

  it('reads an archive bsdtar writes in zip format', async function () {
    requireTool(this, 'bsdtar');
    const output = path.join(dir, 'bsdtar.zip');
    const { data } = await readAll(
      made('bsdtar', ['--format', 'zip', '-cf', output, 'notes.txt', 'bin/random.dat', 'empty.txt', 'deep/x/y.ts'], output),
    );
    assertSameFiles(data, sources);
  });

  it('reads an archive Python’s zipfile writes, UTF-8 names included', async function () {
    requireTool(this, 'python3');
    const { names, expected } = pythonEntries();
    const { data } = await readAll(madeByPython(path.join(dir, 'python-plain.zip'), 'plain', names));
    assertSameFiles(data, expected);
  });

  it('takes the modification time of a Python archive from its DOS date and time, in local time', async function () {
    requireTool(this, 'python3');
    const { names } = pythonEntries();
    const { archive } = await readAll(madeByPython(path.join(dir, 'python-time.zip'), 'plain', names));
    assert.deepEqual(
      archive.entries.map((e) => e.mtimeMs),
      archive.entries.map(() => MTIME),
    );
  });

  it('reads an archive Python writes with force_zip64', async function () {
    requireTool(this, 'python3');
    const { names, expected } = pythonEntries();
    const { data } = await readAll(madeByPython(path.join(dir, 'python-zip64.zip'), 'zip64', names));
    assertSameFiles(data, expected);
  });

  it('reads an archive Python writes to a non-seekable stream, with data descriptors', async function () {
    requireTool(this, 'python3');
    const { names, expected } = pythonEntries();
    const { archive, data } = await readAll(madeByPython('-', 'stream', names));
    assertSameFiles(data, expected);
    assert.equal(archive.appendable, false);
  });
});
