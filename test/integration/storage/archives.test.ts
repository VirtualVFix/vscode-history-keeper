// Monthly archives through the store in a real window: a save lands in `<storage root>/history-YYYY-MM.zip` and the
// History view shows it, `storage.archive: off` writes plain files and still lists what is in an archive, a rename
// leaves archived history under the old name and says so in the log, and a second process appending to the same
// archive under the lock loses nothing, of its own entries or of the window's versions.
import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Uri, workspace, WorkspaceEdit } from 'vscode';
import type { HistoryStore } from '../../../src/contracts';
import { archiveFileName } from '../../../src/core/archive/names';
import { EXTERNAL_FOLDER, PROJECT_HISTORY_FOLDER, type Version } from '../../../src/model';
import { childEntryName, childEntryText, type LockChildReport } from '../../unit/archive/lockChild';
import { cleanupTree, freshSource, saveAt, setUpTree, showFile, versionPaths, waitForRows, type TreeEnv } from '../tree/helpers';
import { archivedVersionPath, archiveReader, assertArchived, entryNamesIn, monthOf, storeLogLines } from './archiveHelpers';
import {
  cleanupStorage,
  savedVersion,
  setSetting,
  setUpStorage,
  tempDir,
  track,
  unique,
  waitFor,
  wholeSecond,
  writeSource,
  type StorageEnv,
} from './helpers';

/** The compiled child script of the unit tests that appends to an archive from another process, under the lock. */
const LOCK_CHILD = join(__dirname, '..', '..', 'unit', 'archive', 'lockChild.js');
/** The writer number the child stamps into its entry names, `w7/entry-000.txt`. */
const CHILD_WRITER = 7;
const CHILD_APPENDS = 150;
/** A long lock wait with short polls: the child and the window take turns on the lock many times. */
const CHILD_TUNABLES = { lockWaitMs: 20000, lockPollMs: 2 };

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

  it('keeps the archived history of a file renamed in VS Code under the old name, every version and byte, and logs that it did not move it', async () => {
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

    const logged = `Didn't move the history of ${source}`;
    await waitFor(() => storeLogLines(env.api).some((line) => line.includes(logged)), 10000, `the log line "${logged}..."`);
    assert.deepEqual(await readBack(env.store, source), before, 'the history under the old name changed');
    assert.deepEqual(await env.store.listVersions(renamed), [], 'versions showed up under the new name');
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
    const saved: { readonly sourcePath: string; readonly version: Version }[] = [];
    const save = async (index: number): Promise<void> => {
      const sourcePath = fileAt(index);
      // Times a second apart and in the past, so the versions never meet one another or the clock.
      const version = savedVersion(await env.store.saveVersion(sourcePath, { kind: 'save', time: wholeSecond(200 - index), force: true }));
      saved.push({ sourcePath, version });
    };
    await save(0);
    const first = saved[0];
    assert.ok(first);
    const { archivePath } = assertArchived(first.version, 'setup: the first outside version');
    assert.equal(dirname(archivePath), join(folder, EXTERNAL_FOLDER), 'setup: the archive is not directly in _external');

    const writer = startLockChild(archivePath, CHILD_APPENDS);
    let running = true;
    const stopped = (): void => {
      running = false;
    };
    void writer.done.then(stopped, stopped);
    // At least ten saves, and on while the child appends, up to a hundred.
    for (let index = 1; index < 100 && (index <= 10 || running); index++) {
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
});
