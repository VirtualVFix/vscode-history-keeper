// `folder` mode: each project's versions live in `<storage folder>/<base>-<hash>`, which holds a `project.json`. The
// tests keep plain versions (`storage.archive` off) and read them on disk.
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_FILE, PROJECT_HISTORY_FOLDER } from '../../../src/model';
import {
  cleanupStorage,
  filesUnder,
  folderRoot,
  rootHash,
  savedVersion,
  setUpStorage,
  tempDir,
  trackedAlphaHistoryFiles,
  unique,
  useFolderMode,
  usePlainFiles,
  writeSource,
  type StorageEnv,
} from './helpers';

describe('storage: folder mode', () => {
  let env: StorageEnv;
  let folder: string;
  let id: string;

  beforeEach(async () => {
    env = await setUpStorage();
    // These tests read the plain layout on disk.
    await usePlainFiles();
    id = unique();
    folder = tempDir('folder-mode');
    await useFolderMode(env.store, folder);
  });
  afterEach(cleanupStorage);

  it('switches the target to folder mode in the set folder', () => {
    assert.deepEqual({ ...env.store.target }, { mode: 'folder', folder });
  });

  it('names the alpha root alpha-<first 8 hex of the SHA-1 of its path>', () => {
    const location = env.store.locate(join(env.alpha.root, 'src', 'main.ts'));
    assert.match(rootHash(env.alpha.root), /^[0-9a-f]{8}$/);
    assert.equal(location.storageRoot, join(folder, `alpha-${rootHash(env.alpha.root)}`));
    assert.equal(location.versionDir, join(folder, `alpha-${rootHash(env.alpha.root)}`, 'src'));
  });

  it('saves a file of alpha to <folder>/alpha-<hash>/<relative dir> with its bytes', async () => {
    const text = `folder mode ${id}\n`;
    const source = writeSource(join(env.alpha.root, 'src', `hk-folder-${id}.ts`), text);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    const expected = join(folderRoot(folder, env.alpha), 'src', `hk-folder-${id}_${version.timestamp}.ts`);
    assert.equal(version.versionPath, expected);
    assert.ok(existsSync(expected), `no version file at ${expected}`);
    assert.equal(readFileSync(expected, 'utf8'), text);
  });

  it('writes project.json with the project name and root in the storage root', async () => {
    const source = writeSource(join(env.alpha.root, 'src', `hk-folder-${id}.ts`), `project file ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    const projectFile = join(folderRoot(folder, env.alpha), PROJECT_FILE);
    assert.ok(existsSync(projectFile), `no ${PROJECT_FILE} at ${projectFile}`);
    const parsed: unknown = JSON.parse(readFileSync(projectFile, 'utf8'));
    assert.deepEqual(parsed, { name: 'alpha', root: env.alpha.root });
  });

  it('saves a file of beta to its own <folder>/beta-<hash> root', async () => {
    const source = writeSource(join(env.beta.root, `hk-folder-${id}.ts`), `beta ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.equal(version.versionPath, join(folderRoot(folder, env.beta), `hk-folder-${id}_${version.timestamp}.ts`));
    assert.ok(existsSync(version.versionPath), 'no version file on disk');
  });

  it('writes nothing into alpha/.history', async () => {
    const source = writeSource(join(env.alpha.root, 'src', `hk-folder-${id}.ts`), `no project history ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.deepEqual(filesUnder(join(env.alpha.root, PROJECT_HISTORY_FOLDER)), trackedAlphaHistoryFiles());
  });

  it('does not count project.json as a version or a file with history', async () => {
    const source = writeSource(join(env.alpha.root, `hk-folder-${id}.ts`), `root level ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.ok(readdirSync(folderRoot(folder, env.alpha)).includes(PROJECT_FILE), 'project.json is missing');
    const files = await env.store.listFiles(env.alpha);
    assert.deepEqual(
      files.map((file) => file.sourcePath),
      [source],
    );
    assert.equal(await env.store.versionAt(join(folderRoot(folder, env.alpha), PROJECT_FILE)), undefined);
    assert.ok(existsSync(version.versionPath));
  });

  it('treats a leftover alpha/.history as a history path in folder mode', () => {
    assert.equal(env.store.isHistoryPath(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', 'main_20261120090000.ts')), true);
  });
});
