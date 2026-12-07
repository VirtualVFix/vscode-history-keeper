// Files outside every workspace folder: their versions go to `_external` in the storage folder, in both modes. The
// layout tests keep plain versions (`storage.archive` off); listing and mapping back run on the default, the archives.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DEFAULT_STORAGE_SUBFOLDER } from '../../../src/model';
import {
  cleanupStorage,
  externalDir,
  savedVersion,
  setSetting,
  setUpStorage,
  tempDir,
  unique,
  useFolderMode,
  usePlainFiles,
  writeSource,
  type StorageEnv,
} from './helpers';

describe('storage: files outside the workspace', () => {
  let env: StorageEnv;
  let notes: string;

  beforeEach(async () => {
    env = await setUpStorage();
    // A fresh outside file each time: skipUnchanged must never meet a version an earlier run left.
    notes = writeSource(join(env.outside, `hk-notes-${unique()}.txt`), `outside ${unique()}\n`);
  });
  afterEach(cleanupStorage);

  it('uses <global storage>/history, outside every folder, when storage.folder is empty', () => {
    const folder = env.store.target.folder;
    assert.ok(isAbsolute(folder), `not absolute: ${folder}`);
    assert.equal(basename(folder), DEFAULT_STORAGE_SUBFOLDER);
    assert.equal(env.store.target.mode, 'project');
    for (const project of env.store.projects()) {
      assert.ok(!folder.startsWith(project.root), `${folder} is inside ${project.root}`);
    }
  });

  it('saves an outside file under _external/<absolute dir> in the global storage folder', async () => {
    await usePlainFiles();
    const version = savedVersion(await env.store.saveVersion(notes, { kind: 'save' }));
    const expected = join(externalDir(env.store.target.folder, dirname(notes)), `${basename(notes, '.txt')}_${version.timestamp}.txt`);
    assert.equal(version.versionPath, expected);
    assert.ok(existsSync(expected), `no version file at ${expected}`);
    assert.equal(readFileSync(expected, 'utf8'), readFileSync(notes, 'utf8'));
  });

  it('locates an outside file in _external with no project', () => {
    const location = env.store.locate(notes);
    assert.equal(location.project, undefined);
    assert.equal(location.storageRoot, join(env.store.target.folder, '_external'));
    assert.equal(location.versionDir, externalDir(env.store.target.folder, dirname(notes)));
  });

  it('saves an outside file under _external in a set storage.folder in project mode', async () => {
    await usePlainFiles();
    const folder = tempDir('outside-project');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    assert.deepEqual({ ...env.store.target }, { mode: 'project', folder });
    const version = savedVersion(await env.store.saveVersion(notes, { kind: 'save' }));
    const expected = join(externalDir(folder, dirname(notes)), `${basename(notes, '.txt')}_${version.timestamp}.txt`);
    assert.equal(version.versionPath, expected);
    assert.ok(existsSync(expected), `no version file at ${expected}`);
  });

  it('saves an outside file under _external in a set storage.folder in folder mode', async () => {
    await usePlainFiles();
    const folder = tempDir('outside-folder');
    await useFolderMode(env.store, folder);
    const version = savedVersion(await env.store.saveVersion(notes, { kind: 'save' }));
    const expected = join(externalDir(folder, dirname(notes)), `${basename(notes, '.txt')}_${version.timestamp}.txt`);
    assert.equal(version.versionPath, expected);
    assert.ok(existsSync(expected), `no version file at ${expected}`);
  });

  it('lists the versions of an outside file', async () => {
    const folder = tempDir('outside-list');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    const version = savedVersion(await env.store.saveVersion(notes, { kind: 'save' }));
    const versions = await env.store.listVersions(notes);
    assert.deepEqual(
      versions.map((listed) => listed.versionPath),
      [version.versionPath],
    );
    assert.equal(new TextDecoder().decode(await env.store.readVersion(version)), readFileSync(notes, 'utf8'), 'the listed version does not read back');
  });

  it('maps an _external version path back to the outside file', async () => {
    const folder = tempDir('outside-map');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    const version = savedVersion(await env.store.saveVersion(notes, { kind: 'save' }));
    const mapped = await env.store.versionAt(version.versionPath);
    assert.equal(mapped?.sourcePath, notes);
  });

  it('treats a path in the storage folder as a history path', async () => {
    const folder = tempDir('outside-history');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    assert.equal(env.store.isHistoryPath(join(folder, '_external', 'x', 'a_20261120090000.txt')), true);
    assert.equal(env.store.isHistoryPath(notes), false);
  });
});
