// End to end, "Folder mode keeps every project under one folder, and switching modes with Move keeps all history":
// the user changes `storage.folder` and `storage.mode` in the settings, answers "Move existing history?" (through the
// same `ui.ask` seam the mode switch tests use), saves in the editor, and the test reads the storage folder on disk
// and the History view.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_FILE, PROJECT_HISTORY_FOLDER, type ProjectInfo, type StorageMode } from '../../../src/model';
import { Cleanup, editAndSave } from '../hooks/helpers';
import { recordAsk } from '../hooks/scenario';
import { folderRoot, holdsTrackedAlphaHistory, setSetting, tempDir, waitFor } from '../storage/helpers';
import { showFile, versionPaths, waitForRows, type TreeEnv } from '../tree/helpers';
import { cleanupE2e, freshFile, setUpE2e } from './helpers';
import { versionFilesIn } from './steps';

describe('e2e: storage modes', function () {
  this.timeout(40000);
  const cleanup = new Cleanup();
  let env: TreeEnv | undefined;

  afterEach(async () => {
    await cleanupE2e(env, cleanup);
    env = undefined;
  });

  /**
   * Changes the storage settings as a user does, answers the "Move existing history?" question with `answer`, and
   * waits until the store writes to the new place and the switch is over.
   */
  async function switchStorage(e: TreeEnv, answer: 'Move' | 'Keep Both', mode: StorageMode, folder?: string): Promise<void> {
    const asked = recordAsk(cleanup, e.hooks, answer);
    if (folder !== undefined) {
      await setSetting('storage.folder', folder);
    }
    await setSetting('storage.mode', mode);
    await waitFor(
      () => e.store.target.mode === mode && (folder === undefined || e.store.target.folder === folder),
      10000,
      `the store to switch to ${mode} mode`,
    );
    await e.hooks.idle();
    assert.ok(
      asked.some((call) => /Move existing history/.test(call.message)),
      `the switch did not ask "Move existing history?": ${JSON.stringify(asked)}`,
    );
  }

  /** Every version of both projects as `<source> @ <timestamp> @ <kind>`, sorted. */
  async function allVersions(e: TreeEnv): Promise<string[]> {
    const keys: string[] = [];
    for (const project of [e.alpha, e.beta]) {
      for (const file of await e.store.listFiles(project)) {
        keys.push(...file.versions.map((version) => `${version.sourcePath} @ ${version.timestamp} @ ${version.kind}`));
      }
    }
    return keys.sort();
  }

  /** Saves a fresh file in each project through the editor, so both have history. */
  async function saveInBothProjects(e: TreeEnv): Promise<{ alphaFile: string; betaFile: string }> {
    const alphaFile = freshFile(e.alpha.root, 'mode-alpha', '.ts', 'alpha on disk\n');
    const betaFile = freshFile(e.beta.root, 'mode-beta', '.ts', 'beta on disk\n');
    await editAndSave(e.hooks, alphaFile, 'alpha saved\n');
    await editAndSave(e.hooks, betaFile, 'beta saved\n');
    return { alphaFile, betaFile };
  }

  /** The text of each version file of `source` in `<root>/src`, oldest first. */
  function textsIn(root: string, source: string): string[] {
    return versionFilesIn(join(root, 'src'), source).map((file) => readFileSync(file.path, 'utf8'));
  }

  /**
   * Plain versions (`storage.archive` off): these tests read version files on disk, and a storage move refuses roots
   * that hold archives in this version.
   */
  const PLAIN: Readonly<Record<string, unknown>> = { 'storage.archive': 'off' };

  /**
   * Switches to an empty storage folder of the test's own in project mode with Keep Both, so a later Move takes no
   * `_external` along from the window's default folder, which may hold the archive other tests' outside saves filled.
   */
  async function startFromEmptyStorageFolder(e: TreeEnv): Promise<void> {
    await switchStorage(e, 'Keep Both', 'project', tempDir('e2e-move-base'));
  }

  describe('folder mode', () => {
    it('keeps the saves of alpha and beta under <folder>/<name>-<hash>/src in the one storage folder', async () => {
      env = await setUpE2e(PLAIN);
      const folder = tempDir('e2e-folder');
      await switchStorage(env, 'Keep Both', 'folder', folder);

      const { alphaFile, betaFile } = await saveInBothProjects(env);

      assert.ok(textsIn(folderRoot(folder, env.alpha), alphaFile).includes('alpha saved\n'), 'no alpha version in the folder root');
      assert.ok(textsIn(folderRoot(folder, env.beta), betaFile).includes('beta saved\n'), 'no beta version in the folder root');
      assert.deepEqual(versionFilesIn(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src'), alphaFile), [], 'a version went to alpha/.history');
      assert.equal(existsSync(join(env.beta.root, PROJECT_HISTORY_FOLDER)), false, 'beta got a .history folder');
    });

    it('writes a project.json with the name and root of its project into each storage root', async () => {
      env = await setUpE2e(PLAIN);
      const folder = tempDir('e2e-project-file');
      await switchStorage(env, 'Keep Both', 'folder', folder);

      await saveInBothProjects(env);

      for (const project of [env.alpha, env.beta]) {
        const projectFile = join(folderRoot(folder, project), PROJECT_FILE);
        assert.ok(existsSync(projectFile), `no ${PROJECT_FILE} at ${projectFile}`);
        assert.deepEqual(JSON.parse(readFileSync(projectFile, 'utf8')) as ProjectInfo, { name: project.name, root: project.root });
      }
    });
  });

  describe('switching modes with Move', () => {
    it('keeps every version of both projects, the classic fixture ones included, when moving to folder mode', async () => {
      env = await setUpE2e(PLAIN);
      await startFromEmptyStorageFolder(env);
      await saveInBothProjects(env);
      const before = await allVersions(env);
      assert.ok(before.some((key) => key.includes(join('src', 'main.ts'))), 'setup: the fixture versions of src/main.ts are not listed');
      const folder = tempDir('e2e-move');

      await switchStorage(env, 'Move', 'folder', folder);

      assert.deepEqual(await allVersions(env), before);
      assert.equal(existsSync(join(env.alpha.root, PROJECT_HISTORY_FOLDER)), false, 'alpha/.history is still there');
      assert.ok(holdsTrackedAlphaHistory(folderRoot(folder, env.alpha)), 'the fixture history is not in the folder root');
    });

    it('shows the fixture versions of src/main.ts from the folder root in Current File after moving to folder mode', async () => {
      env = await setUpE2e(PLAIN);
      await startFromEmptyStorageFolder(env);
      const folder = tempDir('e2e-move-tree');
      await switchStorage(env, 'Move', 'folder', folder);

      await showFile(env.tree, join(env.alpha.root, 'src', 'main.ts'));

      const root = folderRoot(folder, env.alpha);
      const expected = [join(root, 'src', 'main_20261121100000.ts'), join(root, 'src', 'main_20261120090000.ts')];
      await waitForRows(env.tree, (rows) => JSON.stringify(versionPaths(rows)) === JSON.stringify(expected), `the rows ${expected.join(', ')}`);
    });

    it('keeps every version of both projects when moving back from folder mode to project mode', async () => {
      env = await setUpE2e(PLAIN);
      await startFromEmptyStorageFolder(env);
      await saveInBothProjects(env);
      const before = await allVersions(env);
      const folder = tempDir('e2e-move-back');
      await switchStorage(env, 'Move', 'folder', folder);

      await switchStorage(env, 'Move', 'project');

      assert.deepEqual(await allVersions(env), before);
      assert.ok(holdsTrackedAlphaHistory(join(env.alpha.root, PROJECT_HISTORY_FOLDER)), 'the fixture history is not back in alpha/.history');
      assert.equal(existsSync(folderRoot(folder, env.alpha)), false, 'the alpha folder root is still there');
    });
  });
});
