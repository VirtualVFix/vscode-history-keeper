// Versions and sidecars written into a storage root from outside VS Code (a coding agent, another window) fire onDidChange.
import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import { ConfigurationTarget } from 'vscode';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import {
  cleanupStorage,
  delay,
  externalDir,
  folderRoot,
  recordChanges,
  savedVersion,
  setSetting,
  setUpStorage,
  sidecarPath,
  tempDir,
  timestampOf,
  unique,
  untilWatched,
  useFolderMode,
  waitForChange,
  wholeSecond,
  writeLikeAgent,
  writeSource,
  type StorageEnv,
} from './helpers';

describe('storage: versions written from outside', function () {
  // Up to 5 s for the watcher to start, then up to 5 s for the change itself.
  this.timeout(30000);
  let env: StorageEnv;
  let id: string;
  const mainTs = (): string => join(env.alpha.root, 'src', 'main.ts');

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
  });
  afterEach(cleanupStorage);

  it('fires onDidChange for src/main.ts when an agent writes a version into alpha/.history/src', async () => {
    const root = join(env.alpha.root, PROJECT_HISTORY_FOLDER);
    await untilWatched(env.store, root);
    const changes = recordChanges(env.store);
    writeLikeAgent(join(root, 'src', `main_${timestampOf(wholeSecond())}.ts`), `agent ${id}\n`);
    await waitForChange(changes, mainTs());
  });

  it('fires onDidChange for src/main.ts when a sidecar is written next to an existing version', async () => {
    const root = join(env.alpha.root, PROJECT_HISTORY_FOLDER);
    await untilWatched(env.store, root);
    const changes = recordChanges(env.store);
    // No `"source": "agent"`: with it, the sweep would take the fixture's version into an archive 2 s later.
    writeLikeAgent(sidecarPath(join(root, 'src', 'main_20261121100000.ts')), JSON.stringify({ kind: 'checkpoint', note: 'Another window wrote this' }));
    await waitForChange(changes, mainTs());
  });

  it('fires onDidChange when an agent writes a version into a folder mode root', async () => {
    const folder = tempDir('outside-write-folder');
    await useFolderMode(env.store, folder);
    const source = writeSource(join(env.alpha.root, 'src', `hk-agent-${id}.ts`), `first ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(30) }));
    const root = folderRoot(folder, env.alpha);
    await untilWatched(env.store, root);
    const changes = recordChanges(env.store);
    writeLikeAgent(join(root, 'src', `hk-agent-${id}_${timestampOf(wholeSecond())}.ts`), `agent ${id}\n`);
    await waitForChange(changes, source);
  });

  it('fires onDidChange when an agent writes a version into _external in folder mode', async () => {
    const folder = tempDir('outside-write-external');
    await useFolderMode(env.store, folder);
    const notes = writeSource(join(env.outside, `hk-agent-${id}.txt`), `first ${id}\n`);
    savedVersion(await env.store.saveVersion(notes, { kind: 'save', time: wholeSecond(30) }));
    await untilWatched(env.store, join(folder, '_external'));
    const changes = recordChanges(env.store);
    writeLikeAgent(join(externalDir(folder, env.outside), `hk-agent-${id}_${timestampOf(wholeSecond())}.txt`), `agent ${id}\n`);
    await waitForChange(changes, notes);
  });

  // VS Code builds whose workspace watcher obeys files.watcherExclude (1.81 in these tests) report nothing here, so
  // the version shows at the next refresh. Stable reports it. Either way, the store must list it.
  it('lists an agent version in alpha/.history while files.watcherExclude has **/.history/**, with onDidChange where the build reports it (watcherExclude case)', async () => {
    await setSetting('watcherExclude', { '**/.history/**': true }, ConfigurationTarget.Workspace, 'files');
    // Give VS Code a moment to restart its workspace watcher with the new excludes.
    await delay(500);
    const root = join(env.alpha.root, PROJECT_HISTORY_FOLDER);
    const changes = recordChanges(env.store);
    const versionPath = join(root, 'src', `main_${timestampOf(wholeSecond())}.ts`);
    writeLikeAgent(versionPath, `agent ${id}\n`);
    const reported = await waitForChange(changes, mainTs(), 3000).then(
      () => true,
      () => false,
    );
    const listed = (await env.store.listVersions(mainTs())).some((version) => version.versionPath === versionPath);
    assert.ok(listed, `listVersions does not find ${versionPath} (onDidChange ${reported ? 'fired' : 'did not fire'})`);
  });
});
