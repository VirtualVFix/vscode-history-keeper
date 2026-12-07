// Switching storage.mode and storage.folder: storageSettingsChanged, and applyStorageSettings with and without moving.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PROJECT_FILE, PROJECT_HISTORY_FOLDER, type FileHistory } from '../../../src/model';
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
    // A storage move refuses roots that hold archives in this version, so these tests keep plain versions. They start
    // from an empty storage folder of their own: the window's default one may hold the archive of `_external`, which
    // other tests' saves of files outside the folders fill, and a move takes `_external` along.
    await usePlainFiles();
    await setSetting('storage.folder', tempDir('switch-base'));
    await env.store.applyStorageSettings(false);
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

  it('moves the sidecar of a checkpoint with its version', async () => {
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
    assert.ok(existsSync(version.versionPath), 'no version in the first folder');
    await setSetting('storage.folder', second);
    await env.store.applyStorageSettings(true);
    const moved = join(externalDir(second, dirname(notes)), basename(version.versionPath));
    assert.ok(existsSync(moved), `the outside version is not at ${moved}`);
    assert.ok(!existsSync(version.versionPath), 'the outside version is still in the first folder');
  });

  it('fires one change without source paths when applying the settings', async () => {
    await setSetting('storage.mode', 'folder');
    await setSetting('storage.folder', tempDir('switch-event'));
    // The switch in `beforeEach` gives watcher events of its own, 200 ms late: they must not count as this apply's.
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
