// Switching storage.mode and storage.folder: storageSettingsChanged, and applyStorageSettings with and without moving.
// New versions go into month archives (the default), and the moves take them along.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { EXTERNAL_FOLDER, META_SUFFIX, PROJECT_FILE, PROJECT_HISTORY_FOLDER, type FileHistory } from '../../../src/model';
import { archiveFilesIn, assertArchived, entryNamesIn, versionFolderOf } from './archiveHelpers';
import {
  cleanupStorage,
  externalDir,
  folderRoot,
  holdsTrackedAlphaHistory,
  recordChanges,
  savedVersion,
  setSetting,
  setUpStorage,
  sidecarPath,
  tempDir,
  timestampOf,
  unique,
  useFolderMode,
  usePlainFiles,
  wholeSecond,
  writeSource,
  type StorageEnv,
} from './helpers';
import { untilQuiet } from '../tree/helpers';

/** Each listed version as `<source> @ <timestamp>`, sorted, to compare listings across a move. */
function versionKeys(files: readonly FileHistory[]): string[] {
  return files.flatMap((file) => file.versions.map((version) => `${version.sourcePath} @ ${version.timestamp}`)).sort();
}

describe('storage: switching modes', () => {
  let env: StorageEnv;
  let id: string;
  const alphaHistory = (): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER);

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
  });
  afterEach(cleanupStorage);

  it('moves alpha/.history with the fixture versions into the folder root and removes alpha/.history', async () => {
    const folder = tempDir('switch-move');
    await useFolderMode(env.store, folder, true);
    assert.ok(holdsTrackedAlphaHistory(folderRoot(folder, env.alpha)), 'the fixture history is not in the folder root');
    assert.ok(!existsSync(alphaHistory()), 'alpha/.history is still there');
  });

  it('writes project.json into a root it moves into folder mode', async () => {
    const folder = tempDir('switch-project-file');
    await useFolderMode(env.store, folder, true);
    const projectFile = join(folderRoot(folder, env.alpha), PROJECT_FILE);
    assert.ok(existsSync(projectFile), `no ${PROJECT_FILE} at ${projectFile}`);
    assert.deepEqual(JSON.parse(readFileSync(projectFile, 'utf8')), { name: 'alpha', root: env.alpha.root });
  });

  it('lists the same versions after moving to folder mode', async () => {
    const before = versionKeys(await env.store.listFiles(env.alpha));
    assert.ok(before.length >= 8, 'the fixture versions are not listed before the move');
    const folder = tempDir('switch-list');
    await useFolderMode(env.store, folder, true);
    assert.ok(existsSync(folderRoot(folder, env.alpha)), 'nothing was moved to the folder root');
    assert.deepEqual(versionKeys(await env.store.listFiles(env.alpha)), before);
  });

  it('moves the sidecar of a plain checkpoint with its version', async () => {
    // The plain layout on disk is the point here: the archived case is the next test.
    await usePlainFiles();
    const source = writeSource(join(env.alpha.root, 'src', `hk-switch-${id}.ts`), `checkpoint ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before the move', source: 'agent' }));
    assert.ok(existsSync(sidecarPath(version.versionPath)), 'the checkpoint has no sidecar before the move');
    const folder = tempDir('switch-sidecar');
    await useFolderMode(env.store, folder, true);
    const moved = join(folderRoot(folder, env.alpha), 'src', basename(version.versionPath));
    assert.ok(existsSync(moved), 'the version was not moved');
    assert.ok(existsSync(sidecarPath(moved)), 'the sidecar was not moved');
    const [listed] = await env.store.listVersions(source);
    assert.deepEqual(
      { kind: listed?.kind, note: listed?.note, source: listed?.source, versionPath: listed?.versionPath },
      { kind: 'checkpoint', note: 'Before the move', source: 'agent', versionPath: moved },
    );
  });

  it("moves an archived checkpoint with its sidecar entry into the folder root's archive of its month", async () => {
    const source = writeSource(join(env.alpha.root, 'src', `hk-switch-${id}.ts`), `checkpoint ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before the move', source: 'agent' }));
    const before = assertArchived(version, 'setup: the checkpoint');
    const folder = tempDir('switch-archived');
    await useFolderMode(env.store, folder, true);
    const root = folderRoot(folder, env.alpha);
    const moved = join(root, relative(alphaHistory(), version.versionPath));
    const [listed] = await env.store.listVersions(source);
    assert.deepEqual(
      { kind: listed?.kind, note: listed?.note, source: listed?.source, versionPath: listed?.versionPath },
      { kind: 'checkpoint', note: 'Before the move', source: 'agent', versionPath: moved },
    );
    const after = assertArchived({ ...version, versionPath: moved }, 'the moved checkpoint');
    assert.ok(
      (await entryNamesIn(after.archivePath)).includes(`${before.entryName}${META_SUFFIX}`),
      `the sidecar entry ${before.entryName}${META_SUFFIX} is not in ${after.archivePath}`,
    );
    assert.ok(listed);
    assert.equal(new TextDecoder().decode(await env.store.readVersion(listed)), `checkpoint ${id}\n`);
  });

  it('moves the history back into alpha/.history when switching from folder to project mode', async () => {
    const folder = tempDir('switch-back');
    await useFolderMode(env.store, folder, true);
    assert.ok(!existsSync(alphaHistory()), 'the first move left alpha/.history');
    await setSetting('storage.mode', 'project');
    await env.store.applyStorageSettings(true);
    assert.equal(env.store.target.mode, 'project');
    assert.ok(holdsTrackedAlphaHistory(alphaHistory()), 'the fixture history is not back in alpha/.history');
    assert.ok(!existsSync(folderRoot(folder, env.alpha)), 'the folder root is still there');
  });

  it('merges moved history with versions already in the folder root', async () => {
    const folder = tempDir('switch-merge');
    const source = writeSource(join(env.alpha.root, 'src', `hk-merge-${id}.ts`), `in folder ${id}\n`);
    await useFolderMode(env.store, folder, false);
    const inFolder = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(20) }));
    await setSetting('storage.mode', 'project');
    await env.store.applyStorageSettings(false);
    writeSource(source, `in project ${id}\n`);
    const inProject = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10) }));
    await setSetting('storage.mode', 'folder');
    await env.store.applyStorageSettings(true);
    const versions = await env.store.listVersions(source);
    assert.deepEqual(
      versions.map((version) => version.timestamp),
      [timestampOf(inProject.time), timestampOf(inFolder.time)],
    );
    assert.ok(holdsTrackedAlphaHistory(folderRoot(folder, env.alpha)), 'the fixture history was not merged in');
  });

  it('leaves alpha/.history in place when switching without moving', async () => {
    const folder = tempDir('switch-stay');
    await useFolderMode(env.store, folder, false);
    assert.equal(env.store.target.mode, 'folder');
    assert.ok(holdsTrackedAlphaHistory(alphaHistory()), 'alpha/.history changed');
    assert.deepEqual(await env.store.listFiles(env.alpha), []);
  });

  it('moves _external to the new storage folder when the folder changes', async () => {
    const first = tempDir('switch-external-a');
    const second = tempDir('switch-external-b');
    await setSetting('storage.folder', first);
    await env.store.applyStorageSettings(false);
    const notes = writeSource(join(env.outside, `hk-switch-${id}.txt`), `outside ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(notes, { kind: 'save' }));
    // An outside version goes into the month's archive directly in `_external`.
    const archived = assertArchived(version, 'setup: the outside version in the first folder');
    assert.equal(dirname(archived.archivePath), join(first, EXTERNAL_FOLDER), 'setup: the archive is not directly in _external');
    await setSetting('storage.folder', second);
    await env.store.applyStorageSettings(true);
    const moved = join(second, EXTERNAL_FOLDER, relative(join(first, EXTERNAL_FOLDER), version.versionPath));
    const listed = await env.store.listVersions(notes);
    assert.deepEqual(
      listed.map((item) => item.versionPath),
      [moved],
    );
    assert.equal(dirname(assertArchived({ ...version, versionPath: moved }, 'the moved version').archivePath), join(second, EXTERNAL_FOLDER));
    assert.equal(versionFolderOf(moved), externalDir(second, dirname(notes)), 'the moved version is not in the folder that mirrors the outside file');
    assert.deepEqual(archiveFilesIn(join(first, EXTERNAL_FOLDER)), [], 'an archive is still in the first folder');
    const [movedVersion] = listed;
    assert.ok(movedVersion);
    assert.equal(new TextDecoder().decode(await env.store.readVersion(movedVersion)), `outside ${id}\n`);
  });

  it('fires one change without source paths when applying the settings', async () => {
    await setSetting('storage.mode', 'folder');
    await setSetting('storage.folder', tempDir('switch-event'));
    // `setUpStorage` put alpha's `.history` back, which gives watcher events of their own, about 200 ms late: they must
    // not count as this apply's.
    await untilQuiet(recordChanges(env.store));
    const changes = recordChanges(env.store);
    await env.store.applyStorageSettings(false);
    assert.equal(changes.length, 1, `expected one change, got ${JSON.stringify(changes)}`);
    assert.equal(changes[0]?.sourcePaths, undefined);
  });
});

describe('storage: storageSettingsChanged', () => {
  let env: StorageEnv;

  beforeEach(async () => {
    env = await setUpStorage();
  });
  afterEach(cleanupStorage);

  it('is false right after the settings were applied', () => {
    assert.equal(env.store.storageSettingsChanged(), false);
  });

  it('is true after storage.mode changes', async () => {
    await setSetting('storage.mode', 'folder');
    assert.equal(env.store.storageSettingsChanged(), true);
  });

  it('is true after storage.folder changes', async () => {
    await setSetting('storage.folder', tempDir('changed-folder'));
    assert.equal(env.store.storageSettingsChanged(), true);
  });

  it('is false again after applyStorageSettings', async () => {
    await setSetting('storage.mode', 'folder');
    await setSetting('storage.folder', tempDir('changed-apply'));
    assert.equal(env.store.storageSettingsChanged(), true);
    await env.store.applyStorageSettings(false);
    assert.equal(env.store.storageSettingsChanged(), false);
  });

  it('does not change the target until applyStorageSettings', async () => {
    const before = { ...env.store.target };
    const folder = tempDir('changed-target');
    await setSetting('storage.mode', 'folder');
    await setSetting('storage.folder', folder);
    assert.deepEqual({ ...env.store.target }, before);
    await env.store.applyStorageSettings(false);
    assert.deepEqual({ ...env.store.target }, { mode: 'folder', folder });
  });
});
