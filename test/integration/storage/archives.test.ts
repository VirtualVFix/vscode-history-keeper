// Monthly archives through the store in a real window: a save lands in `<storage root>/history-YYYY-MM.zip` and the
// History view shows it, `storage.archive: off` writes plain files and still lists what is in an archive, a rename
// moves archived history to the new name, a storage move with Move takes a root's archives along (merging a month that
// is at both places, leaving a clashing version where it was), and a second process appending to the same archive
// under the lock loses nothing, of its own entries or of the window's versions.
import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { Uri, workspace, WorkspaceEdit } from 'vscode';
import type { HistoryStore } from '../../../src/contracts';
import { archiveFileName } from '../../../src/core/archive/names';
import { EXTERNAL_FOLDER, PROJECT_HISTORY_FOLDER, type Version } from '../../../src/model';
import { childEntryName, childEntryText, type LockChildReport } from '../../unit/archive/lockChild';
import { cleanupTree, freshSource, saveAt, setUpTree, showFile, versionPaths, waitForRows, type TreeEnv } from '../tree/helpers';
import {
  archivedAt,
  archivedVersionPath,
  archiveFilesIn,
  archiveReader,
  assertArchived,
  entryNamesIn,
  lockWaits,
  monthOf,
  type ArchivedAt,
} from './archiveHelpers';
import {
  cleanupStorage,
  folderRoot,
  savedVersion,
  setSetting,
  setUpStorage,
  tempDir,
  track,
  unique,
  useFolderMode,
  waitFor,
  wholeSecond,
  writeSource,
  type StorageEnv,
} from './helpers';
import { HELD_LINE, type HoldChildReport } from './holdChild';

/** The compiled child script of the unit tests that appends to an archive from another process, under the lock. */
const LOCK_CHILD = join(__dirname, '..', '..', 'unit', 'archive', 'lockChild.js');
/** The writer number the child stamps into its entry names, `w7/entry-000.txt`. */
const CHILD_WRITER = 7;
const CHILD_APPENDS = 150;
/** A long lock wait with short polls: the child and the window take turns on the lock many times. */
const CHILD_TUNABLES = { lockWaitMs: 20000, lockPollMs: 2 };
/** The compiled child script that holds an archive's lock until the test lets it go, then appends under it. */
const HOLD_CHILD = join(__dirname, 'holdChild.js');
/** The writer number the hold child stamps into its entry names. */
const HOLD_WRITER = 8;
const HOLD_APPENDS = 20;
/** How long the test waits for the window's save to meet the held lock before it gives up on seeing that. */
const LOCK_WAIT_SEEN_MS = 10000;
/** How long the test waits for the hold child to say it holds the lock. */
const HELD_WAIT_MS = 10000;

/** One version as the store gives it back: where it is, what it is, and its text. */
interface ReadBack {
  readonly versionPath: string;
  readonly kind: string;
  readonly note: string | undefined;
  readonly text: string;
}

/** Every version of `sourcePath` the store lists, newest first, read back through the store. */
async function readBack(store: HistoryStore, sourcePath: string): Promise<ReadBack[]> {
  const out: ReadBack[] = [];
  for (const version of await store.listVersions(sourcePath)) {
    out.push({ versionPath: version.versionPath, kind: version.kind, note: version.note, text: new TextDecoder().decode(await store.readVersion(version)) });
  }
  return out;
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** The archive `versionPath` runs through, failing with `what` when it is a plain path. */
function archiveOf(versionPath: string, what: string): ArchivedAt {
  const archived = archivedAt(versionPath);
  assert.ok(archived, `${what} is not in a month's archive: ${versionPath}`);
  return archived;
}

describe('storage: monthly archives', () => {
  let env: StorageEnv;
  let id: string;
  const alphaHistory = (...parts: string[]): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, ...parts);
  /** A new source file in alpha/src with `content`. */
  const alphaFile = (content: string, name = `hk-archive-${id}.ts`): string => writeSource(join(env.alpha.root, 'src', name), content);

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
  });
  afterEach(cleanupStorage);

  it("keeps a save as one entry in the history-YYYY-MM.zip of its month directly in the project's .history, and no plain file", async () => {
    const text = `export const archived = 'héllo ${id}';\n`;
    const source = alphaFile(text);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    const expected = archivedVersionPath(alphaHistory(), alphaHistory('src'), source, version.timestamp);
    assert.equal(version.versionPath, expected);
    const archivePath = alphaHistory(archiveFileName(monthOf(version.timestamp)));
    assert.ok(existsSync(archivePath) && statSync(archivePath).isFile(), `no archive file at ${archivePath}`);
    assert.ok((await entryNamesIn(archivePath)).includes(`src/${basename(expected)}`), `no entry src/${basename(expected)} in ${archivePath}`);
    assert.equal(existsSync(alphaHistory('src', basename(expected))), false, 'a plain version file was written too');
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(archivePath, `src/${basename(expected)}`)), text);
  });

  it('lists an archived checkpoint with its kind, note, source and size, and reads its bytes back', async () => {
    const source = alphaFile(`on disk ${id}\n`);
    const content = encode(`checkpoint ${id} ✓\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before X', source: 'agent', content }));
    assertArchived(version);
    const listed = await env.store.listVersions(source);
    assert.deepEqual(
      listed.map((item) => ({ versionPath: item.versionPath, kind: item.kind, note: item.note, source: item.source, size: item.size })),
      [{ versionPath: version.versionPath, kind: 'checkpoint', note: 'Before X', source: 'agent', size: content.length }],
    );
    const [first] = listed;
    assert.ok(first);
    assert.deepEqual([...(await env.store.readVersion(first))], [...content]);
    const mapped = await env.store.versionAt(version.versionPath);
    assert.deepEqual({ sourcePath: mapped?.sourcePath, kind: mapped?.kind, note: mapped?.note }, { sourcePath: source, kind: 'checkpoint', note: 'Before X' });
  });

  it('writes a plain version file with storage.archive off and still lists the version already in an archive', async () => {
    const source = alphaFile(`on disk ${id}\n`);
    const archived = savedVersion(await env.store.saveVersion(source, { kind: 'save', content: encode(`in the archive ${id}\n`), time: wholeSecond(20), force: true }));
    assertArchived(archived, 'setup: the first version');
    await setSetting('storage.archive', 'off');

    const plain = savedVersion(await env.store.saveVersion(source, { kind: 'save', content: encode(`plain ${id}\n`), time: wholeSecond(10), force: true }));

    assert.equal(plain.versionPath, alphaHistory('src', `hk-archive-${id}_${plain.timestamp}.ts`));
    assert.equal(readFileSync(plain.versionPath, 'utf8'), `plain ${id}\n`);
    assert.deepEqual(await readBack(env.store, source), [
      { versionPath: plain.versionPath, kind: 'save', note: undefined, text: `plain ${id}\n` },
      { versionPath: archived.versionPath, kind: 'save', note: undefined, text: `in the archive ${id}\n` },
    ]);
  });

  it('moves the archived history of a file renamed in VS Code to the new name, every version and byte, and leaves none under the old name', async () => {
    await setSetting('trackRenames', true);
    const source = alphaFile(`first ${id}\n`);
    assertArchived(savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before the rename', time: wholeSecond(20) })), 'setup: the checkpoint');
    writeSource(source, `second ${id}\n`);
    assertArchived(savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10) })), 'setup: the save');
    const before = await readBack(env.store, source);
    assert.equal(before.length, 2, 'setup: two versions');
    const renamed = track(join(env.alpha.root, 'src', `hk-archive-${id}-renamed.ts`));

    const edit = new WorkspaceEdit();
    edit.renameFile(Uri.file(source), Uri.file(renamed));
    assert.equal(await workspace.applyEdit(edit), true, 'VS Code did not apply the rename');

    await waitFor(async () => (await env.store.listVersions(renamed)).length === before.length, 10000, `the two versions under ${renamed}`);
    const after = await readBack(env.store, renamed);
    // The same month's archive, under the new name: only the name part before `_<timestamp>` changes.
    const renamedPath = (versionPath: string): string =>
      join(dirname(versionPath), basename(versionPath).replace(`hk-archive-${id}_`, `hk-archive-${id}-renamed_`));
    assert.deepEqual(
      after,
      before.map((version) => ({ ...version, versionPath: renamedPath(version.versionPath) })),
    );
    for (const version of after) {
      archiveOf(version.versionPath,`the renamed ${version.kind}`);
    }
    assert.deepEqual(await env.store.listVersions(source), [], 'versions stayed under the old name');
    const { archivePath } = archiveOf(after[0]?.versionPath ?? '', 'the renamed versions');
    assert.deepEqual(
      (await entryNamesIn(archivePath)).filter((name) => name.includes(`hk-archive-${id}_`)),
      [],
      `${archivePath} still holds entries under the old name`,
    );
  });
});

describe('storage: moving archived history to another storage folder', () => {
  let env: StorageEnv;
  let id: string;
  const alphaHistory = (...parts: string[]): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, ...parts);

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
  });
  afterEach(cleanupStorage);

  /** A new source file in alpha/src with two archived versions: a checkpoint with a note, then a save. */
  async function twoArchivedVersions(): Promise<string> {
    const source = writeSource(join(env.alpha.root, 'src', `hk-archive-move-${id}.ts`), `first ${id} ✓\n`);
    assertArchived(savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before the move', time: wholeSecond(20) })), 'setup: the checkpoint');
    writeSource(source, `second ${id}\n`);
    assertArchived(savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10) })), 'setup: the save');
    return source;
  }

  it("moves alpha's archived versions into the folder root with Move, listed with their kinds, notes and bytes from the archive there", async () => {
    const source = await twoArchivedVersions();
    const before = await readBack(env.store, source);
    const folder = tempDir('archive-move');

    await useFolderMode(env.store, folder, true);

    const root = folderRoot(folder, env.alpha);
    const after = await readBack(env.store, source);
    assert.deepEqual(
      after,
      before.map((version) => ({ ...version, versionPath: join(root, relative(alphaHistory(), version.versionPath)) })),
    );
    for (const version of after) {
      assert.equal(dirname(archiveOf(version.versionPath,`the moved ${version.kind}`).archivePath), root);
    }
    assert.deepEqual(archiveFilesIn(alphaHistory()), [], 'an archive is still in alpha/.history');
  });

  it("merges alpha's archive of a month into the folder root's archive of that month, keeping the versions of both", async () => {
    const folder = tempDir('archive-merge');
    const source = writeSource(join(env.alpha.root, 'src', `hk-archive-merge-${id}.ts`), `in folder ${id}\n`);
    await useFolderMode(env.store, folder, false);
    const inFolder = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(20) }));
    assertArchived(inFolder, 'setup: the version in the folder root');
    await setSetting('storage.mode', 'project');
    await env.store.applyStorageSettings(false);
    writeSource(source, `in project ${id}\n`);
    const inProject = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10) }));
    assertArchived(inProject, 'setup: the version in alpha/.history');
    await setSetting('storage.mode', 'folder');

    await env.store.applyStorageSettings(true);

    const root = folderRoot(folder, env.alpha);
    const after = await readBack(env.store, source);
    assert.deepEqual(
      after.map(({ versionPath, text }) => ({ versionPath, text })),
      [
        { versionPath: join(root, relative(alphaHistory(), inProject.versionPath)), text: `in project ${id}\n` },
        { versionPath: inFolder.versionPath, text: `in folder ${id}\n` },
      ],
    );
    assert.deepEqual(archiveFilesIn(alphaHistory()), [], 'an archive is still in alpha/.history');
  });

  it("leaves an archived version whose name the folder root's archive holds with other bytes in alpha/.history and reports it in left", async () => {
    const folder = tempDir('archive-clash');
    const source = writeSource(join(env.alpha.root, 'src', `hk-archive-clash-${id}.ts`), `unused ${id}\n`);
    const time = wholeSecond(20);
    await useFolderMode(env.store, folder, false);
    const inFolder = savedVersion(await env.store.saveVersion(source, { kind: 'save', time, content: encode(`in folder ${id}\n`), force: true }));
    await setSetting('storage.mode', 'project');
    await env.store.applyStorageSettings(false);
    const inProject = savedVersion(await env.store.saveVersion(source, { kind: 'save', time, content: encode(`in project ${id}\n`), force: true }));
    const stays = assertArchived(inProject, 'setup: the version in alpha/.history');
    await setSetting('storage.mode', 'folder');

    const report = await env.store.applyStorageSettings(true);

    assert.equal(report.left.length, 1, `left: ${JSON.stringify(report.left)}`);
    assert.ok(report.left[0]?.includes(basename(inProject.versionPath)), `left does not name ${basename(inProject.versionPath)}: ${JSON.stringify(report.left)}`);
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(stays.archivePath, stays.entryName)), `in project ${id}\n`, 'the version in alpha/.history changed');
    const kept = assertArchived(inFolder, "the folder root's version");
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(kept.archivePath, kept.entryName)), `in folder ${id}\n`, "the folder root's version was replaced");
  });
});

describe('storage: an archived version in the History view', () => {
  let env: TreeEnv;

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  it('shows a version kept in a month archive under Current File', async () => {
    const source = freshSource(env.alpha.root, 'archived-row');
    const version = await saveAt(env, source, wholeSecond(60));
    assertArchived(version, 'setup: the saved version');

    await showFile(env.tree, source);

    await waitForRows(env.tree, (rows) => JSON.stringify(versionPaths(rows)) === JSON.stringify([version.versionPath]), `the row of ${version.versionPath}`);
  });
});

describe('storage: a second process writing to the same archive', function () {
  this.timeout(60000);
  let env: StorageEnv;
  let id: string;
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
  });
  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    await cleanupStorage();
  });

  /**
   * Starts the unit tests' lock child as a plain Node process (VS Code's own binary with ELECTRON_RUN_AS_NODE), appending
   * `count` entries to `archivePath` under the lock. It watches this extension host's PID and exits once it is gone.
   */
  function startLockChild(archivePath: string, count: number): { readonly child: ChildProcess; readonly done: Promise<{ code: number | null; stdout: string; stderr: string }> } {
    const args = [LOCK_CHILD, String(process.pid), 'lock', archivePath, String(CHILD_WRITER), String(count), JSON.stringify(CHILD_TUNABLES)];
    const child = spawn(process.execPath, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    return { child, done };
  }

  it('keeps every entry another process appends to the _external archive while the window saves files outside the folders, and lists every version the window saved', async () => {
    assert.ok(existsSync(LOCK_CHILD), `setup: no compiled lock child at ${LOCK_CHILD}`);
    const folder = tempDir('archive-writer');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    const fileAt = (index: number): string => writeSource(join(env.outside, `hk-writer-${id}-${index}.txt`), `outside ${id} ${index}\n`);
    /** `whileChildRuns`: the save started after the child was started and before it ended. */
    const saved: { readonly sourcePath: string; readonly version: Version; readonly whileChildRuns: boolean }[] = [];
    let childRunning = false;
    const save = async (index: number): Promise<void> => {
      const sourcePath = fileAt(index);
      const whileChildRuns = childRunning;
      // Times a second apart and in the past, so the versions never meet one another or the clock.
      const version = savedVersion(await env.store.saveVersion(sourcePath, { kind: 'save', time: wholeSecond(200 - index), force: true }));
      saved.push({ sourcePath, version, whileChildRuns });
    };
    await save(0);
    const first = saved[0];
    assert.ok(first);
    const { archivePath } = assertArchived(first.version, 'setup: the first outside version');
    assert.equal(dirname(archivePath), join(folder, EXTERNAL_FOLDER), 'setup: the archive is not directly in _external');

    const writer = startLockChild(archivePath, CHILD_APPENDS);
    childRunning = true;
    const stopped = (): void => {
      childRunning = false;
    };
    void writer.done.then(stopped, stopped);
    // At least ten saves, and on while the child appends, up to a hundred.
    for (let index = 1; index < 100 && (index <= 10 || childRunning); index++) {
      await save(index);
    }
    const result = await writer.done;

    assert.equal(result.code, 0, `the child ended with ${String(result.code)}: ${result.stderr}`);
    const line = result.stdout.trim().split('\n').pop() ?? '';
    assert.ok(line.startsWith('{'), `the child printed no report; stdout: ${result.stdout} stderr: ${result.stderr}`);
    const report = JSON.parse(line) as LockChildReport;
    assert.equal(report.failed, 0, `the child failed: ${report.errors.join(', ')}`);
    assert.equal(report.ok, CHILD_APPENDS);

    const names = new Set(await entryNamesIn(archivePath));
    const reader = archiveReader();
    for (let index = 0; index < CHILD_APPENDS; index++) {
      const name = childEntryName(CHILD_WRITER, index);
      assert.ok(names.has(name), `the archive lost the child's entry ${name}`);
      assert.equal(new TextDecoder().decode(await reader.readEntry(archivePath, name)), childEntryText(CHILD_WRITER, index), `the bytes of ${name}`);
    }
    // HK-46: a save starved of the lock may stay plain, as documented, but not every save made while the child ran: at
    // least one of them went into the archive the child writes to.
    const contended = saved.filter((item) => item.whileChildRuns);
    assert.ok(contended.length > 0, 'setup: no save started while the child was running');
    assert.ok(
      contended.some((item) => archivedAt(item.version.versionPath)?.archivePath === archivePath),
      `none of the ${contended.length} saves made while the child was running is in ${archivePath}: ${JSON.stringify(contended.map((item) => item.version.versionPath))}`,
    );
    // Every save, plain or archived, lists with its bytes.
    for (const { sourcePath, version } of saved) {
      const listed = await env.store.listVersions(sourcePath);
      assert.deepEqual(
        listed.map((item) => item.versionPath),
        [version.versionPath],
        `the versions of ${basename(sourcePath)}`,
      );
      assert.equal(new TextDecoder().decode(await env.store.readVersion(version)), readFileSync(sourcePath, 'utf8'), `the bytes of ${basename(sourcePath)}`);
    }
  });

  /**
   * Starts the hold child as a plain Node process, like the lock child. `held` resolves once it says it holds the lock on
   * `archivePath`, and fails when it ends first or says nothing within `HELD_WAIT_MS`. It keeps the lock until
   * `releaseFile` exists, then appends `HOLD_APPENDS` entries under it.
   */
  function startHoldChild(
    archivePath: string,
    releaseFile: string,
  ): { readonly held: Promise<void>; readonly done: Promise<{ code: number | null; stdout: string; stderr: string }> } {
    const args = [HOLD_CHILD, String(process.pid), archivePath, releaseFile, String(HOLD_WRITER), String(HOLD_APPENDS)];
    const child = spawn(process.execPath, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let stdout = '';
    let stderr = '';
    let saidHeld: () => void = () => undefined;
    const said = new Promise<void>((resolve) => {
      saidHeld = resolve;
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.split('\n').includes(HELD_LINE)) {
        saidHeld();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const held = Promise.race([
      said,
      done.then((result) => {
        throw new Error(`the hold child ended with ${String(result.code)} before it held the lock: ${result.stderr}`);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the hold child did not hold the lock within ${HELD_WAIT_MS} ms: ${stderr}`)), HELD_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    return { held, done };
  }

  /**
   * Sets an explicit storage folder, saves a first outside version into its month's archive, and starts the hold child on
   * that archive. Resolves once the child holds the lock.
   */
  async function heldArchive(): Promise<{ readonly first: Version; readonly archivePath: string; readonly releaseFile: string; readonly holder: ReturnType<typeof startHoldChild> }> {
    assert.ok(existsSync(HOLD_CHILD), `setup: no compiled hold child at ${HOLD_CHILD}`);
    const folder = tempDir('archive-hold');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    const first = savedVersion(
      await env.store.saveVersion(writeSource(join(env.outside, `hk-hold-${id}-0.txt`), `outside ${id} 0\n`), { kind: 'save', time: wholeSecond(20), force: true }),
    );
    const { archivePath } = assertArchived(first, 'setup: the first outside version');
    const releaseFile = join(tempDir('archive-hold-release'), 'release');
    const holder = startHoldChild(archivePath, releaseFile);
    await holder.held;
    return { first, archivePath, releaseFile, holder };
  }

  /** The hold child's report, failing unless it ended well after appending all its entries. */
  function holdReport(result: { code: number | null; stdout: string; stderr: string }): HoldChildReport {
    assert.equal(result.code, 0, `the hold child ended with ${String(result.code)}: ${result.stderr}`);
    const line = result.stdout.trim().split('\n').pop() ?? '';
    assert.ok(line.startsWith('{'), `the hold child printed no report; stdout: ${result.stdout} stderr: ${result.stderr}`);
    const report = JSON.parse(line) as HoldChildReport;
    assert.equal(report.appended, HOLD_APPENDS);
    return report;
  }

  /**
   * The contention check: fails unless the window met the other process's lock on `archivePath` before the test let it
   * go. `waitsAtRelease` are the window's lock waits, from `lockWaits`, that came after the child took the lock and before
   * the test let it go.
   */
  function assertContended(waitsAtRelease: readonly string[], archivePath: string): void {
    assert.ok(
      waitsAtRelease.includes(archivePath),
      `the window never found ${archivePath} locked by the other process before the test let it go; its lock waits: ${JSON.stringify(waitsAtRelease)}`,
    );
  }

  it("HK-46: keeps a save of the window that waited for the lock another process held in that archive, next to the other process's entries", async () => {
    const { first, archivePath, releaseFile, holder } = await heldArchive();
    const text = `contended ${id} ✓\n`;
    const source = writeSource(join(env.outside, `hk-hold-${id}-1.txt`), text);
    const mark = lockWaits(env.api).length;

    const started = Date.now();
    let finished: number | undefined;
    const saving = env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10), force: true }).then((outcome) => {
      finished = Date.now();
      return outcome;
    });
    // Let the child go only once the window was seen waiting on its lock: a fixed pause can't tell a save that waited from
    // one that hadn't reached the lock yet.
    await waitFor(() => finished !== undefined || lockWaits(env.api).slice(mark).includes(archivePath), LOCK_WAIT_SEEN_MS, `a lock wait on ${archivePath}`).catch(() => undefined);
    const waitsAtRelease = lockWaits(env.api).slice(mark);
    const pendingAtRelease = finished === undefined;
    writeFileSync(releaseFile, '');
    const version = savedVersion(await saving);
    const report = holdReport(await holder.done);

    assertContended(waitsAtRelease, archivePath);
    assert.ok(pendingAtRelease, 'the save of the window finished while the other process held the lock, so it never waited for it');
    assert.ok(started < report.released, `the save started at ${started}, after the other process let the lock go at ${report.released}`);
    assert.ok(finished !== undefined && finished > report.released, `the save finished at ${String(finished)}, not after the other process let the lock go at ${report.released}`);
    const archived = assertArchived(version, 'the save made while the other process held the lock');
    assert.equal(archived.archivePath, archivePath, 'the save went to another archive');
    const reader = archiveReader();
    assert.equal(new TextDecoder().decode(await reader.readEntry(archivePath, archived.entryName)), text, "the bytes of the window's save in the archive");
    const names = new Set(await entryNamesIn(archivePath));
    for (let index = 0; index < HOLD_APPENDS; index++) {
      const name = childEntryName(HOLD_WRITER, index);
      assert.ok(names.has(name), `the archive lost the other process's entry ${name}`);
      assert.equal(new TextDecoder().decode(await reader.readEntry(archivePath, name)), childEntryText(HOLD_WRITER, index), `the bytes of ${name}`);
    }
    const firstAt = assertArchived(first, 'the first outside version after the hold');
    assert.equal(firstAt.archivePath, archivePath, 'the first outside version left the archive');
  });

  it('HK-46 control: a save the window starts only after the other process let the lock go fails the contention check', async () => {
    const { archivePath, releaseFile, holder } = await heldArchive();
    const mark = lockWaits(env.api).length;
    writeFileSync(releaseFile, '');
    const report = holdReport(await holder.done);
    const started = Date.now();
    const version = savedVersion(await env.store.saveVersion(writeSource(join(env.outside, `hk-hold-${id}-1.txt`), `late ${id}\n`), { kind: 'save', time: wholeSecond(10), force: true }));

    assert.ok(started > report.released, `setup: the save started at ${started}, before the other process let the lock go at ${report.released}`);
    assert.throws(() => assertContended(lockWaits(env.api).slice(mark), archivePath), /never found .* locked by the other process/);
    assert.equal(assertArchived(version, 'the save made after the hold').archivePath, archivePath, 'the save went to another archive');
  });
});
