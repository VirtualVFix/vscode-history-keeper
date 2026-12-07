// Archives in Restricted Mode: alpha's own `.history` is a folder the repository can fill, so until the workspace is
// trusted History Keeper never writes archives there. The classic versions of the fixture stay plain files after
// startup (no migration), an agent's checkpoint written as plain files stays plain (no sweep), and Unpack leaves an
// archive there as it is. Like startup.test.ts these tests never call activate() and never use the test hooks, which
// the installed extension doesn't have: they wait for VS Code to activate it, and call only the store it exports.
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { extensions, workspace } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi } from '../../../src/contracts';
import { archiveFileName, parseArchiveFileName } from '../../../src/core/archive/names';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { dateFiles, entryNameOf, writeAgentCheckpoint, writeArchive } from '../storage/intakeHelpers';

/** The tracked fixture's `alpha/.history`: this file runs from out/test/integration/restricted. */
const TRACKED_HISTORY = resolve(__dirname, '..', '..', '..', '..', 'test', 'fixtures', 'workspace', 'alpha', PROJECT_HISTORY_FOLDER);
/** How long VS Code may take after startup to activate an `onStartupFinished` extension. */
const ACTIVATION_TIMEOUT_MS = 30000;
/** Longer than the sweep's quiet time of 2 s, with room for the watcher: the wait of "nothing happens" checks. */
const PAST_QUIET_MS = 3000;

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Waits until VS Code activated History Keeper on its own, and returns the store it exports. */
async function activeStore(): Promise<HistoryKeeperApi['store']> {
  const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
  assert.ok(extension, `${EXTENSION_ID} is not loaded in this window`);
  for (const end = Date.now() + ACTIVATION_TIMEOUT_MS; !extension.isActive && Date.now() < end; ) {
    await pause(100);
  }
  assert.ok(extension.isActive, `${EXTENSION_ID} did not become active on its own within ${ACTIVATION_TIMEOUT_MS} ms`);
  return extension.exports.store;
}

/** Every file under `dir`, relative with `/`, sorted. */
function filesUnder(dir: string): string[] {
  const files: string[] = [];
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const full = join(folder, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        files.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  return files.sort();
}

/** The archive files directly in `dir`. */
function archivesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => parseArchiveFileName(name) !== undefined) : [];
}

describe('archives in Restricted Mode', function () {
  this.timeout(60000);
  let root: string;
  let history: string;
  /** Paths a test made, removed after it. */
  const made: string[] = [];

  beforeEach(() => {
    assert.equal(workspace.isTrusted, false, 'setup: the restricted window trusts its workspace');
    const [folder] = workspace.workspaceFolders ?? [];
    assert.ok(folder, 'setup: the restricted window has no folder');
    root = folder.uri.fsPath;
    history = join(root, PROJECT_HISTORY_FOLDER);
  });

  afterEach(() => {
    for (const path of made.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
    // An archive a test wrote, and whatever the archive layer left next to it under that name.
    for (const name of existsSync(history) ? readdirSync(history) : []) {
      if (name.startsWith('history-')) {
        rmSync(join(history, name), { recursive: true, force: true });
      }
    }
  });

  it("keeps the fixture's classic versions in the untrusted alpha/.history as plain files after startup, with no archive", async () => {
    await activeStore();
    // The migration of a trusted window starts at activation; give it the time it would take.
    await pause(PAST_QUIET_MS);

    for (const file of filesUnder(TRACKED_HISTORY)) {
      const copy = join(history, ...file.split('/'));
      assert.ok(existsSync(copy), `${file} left alpha/.history`);
      assert.ok(readFileSync(copy).equals(readFileSync(join(TRACKED_HISTORY, ...file.split('/')))), `${file} changed`);
    }
    assert.deepEqual(archivesIn(history), [], 'an archive was written into the untrusted alpha/.history');
  });

  it('keeps an agent checkpoint written as plain files into the untrusted alpha/.history plain after it was quiet and after a sweep', async () => {
    const store = await activeStore();
    const id = Math.random().toString(16).slice(2, 10);
    const versionPath = join(history, 'src', `hk-restricted-${id}_20261201120000.ts`);
    const written = writeAgentCheckpoint(versionPath, `agent ${id}\n`, 'Before the edit');
    made.push(...written);
    dateFiles(written, -10);

    await pause(PAST_QUIET_MS);
    await store.sweep();

    assert.ok(written.every((path) => existsSync(path)), `the plain files left: ${written.filter((path) => !existsSync(path)).join(', ')}`);
    assert.equal(readFileSync(versionPath, 'utf8'), `agent ${id}\n`);
    assert.deepEqual(archivesIn(history), [], 'an archive was written into the untrusted alpha/.history');
  });

  it('leaves an archive in the untrusted alpha/.history as it is when Unpack runs, and extracts nothing', async () => {
    const store = await activeStore();
    const id = Math.random().toString(16).slice(2, 10);
    const versionPath = join(history, 'src', `hk-restricted-${id}_20261201120000.ts`);
    const archivePath = join(history, archiveFileName('2026-12'));
    // As a trusted window left it, before this one opened the folder untrusted.
    await writeArchive(archivePath, { [entryNameOf(history, versionPath)]: `archived ${id}\n` });
    const before = readFileSync(archivePath);

    const report = await store.unpackArchives();

    assert.deepEqual(report, { extracted: 0, left: [] });
    assert.ok(readFileSync(archivePath).equals(before), 'the archive changed');
    assert.ok(!existsSync(versionPath), 'a plain version was written into the untrusted alpha/.history');
  });
});
