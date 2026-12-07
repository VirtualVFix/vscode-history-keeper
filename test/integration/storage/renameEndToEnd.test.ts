// A folder renamed through a VS Code edit: the rename hook asks the store to move the history, and the versions and
// their sidecars show up under the new path. The test calls no store method to move anything: it relies on the rename
// hook in `src/hooks/renames.ts`.
import * as assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Uri, workspace, WorkspaceEdit } from 'vscode';
import {
  cleanupStorage,
  savedVersion,
  setSetting,
  setUpStorage,
  sidecarPath,
  track,
  unique,
  usePlainFiles,
  waitFor,
  wholeSecond,
  writeSource,
  type StorageEnv,
} from './helpers';

describe('storage: a folder renamed through a workspace edit', () => {
  let env: StorageEnv;
  let id: string;

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
    // Set outright, so the test doesn't depend on the window's own value. `cleanupStorage` puts the old one back.
    await setSetting('trackRenames', true);
    // History in archives doesn't move in this version (archives.test.ts covers that): this test moves plain versions.
    await usePlainFiles();
  });
  afterEach(cleanupStorage);

  it('moves the versions and sidecars of the files in the folder to the new path without a call to the store', async () => {
    const oldDir = track(join(env.alpha.root, `hk-e2e-${id}`));
    const newDir = track(join(env.alpha.root, `hk-e2e-${id}-moved`));
    const top = writeSource(join(oldDir, 'a.ts'), `a ${id}\n`);
    const nested = writeSource(join(oldDir, 'nested', 'b.md'), `b ${id}\n`);
    savedVersion(await env.store.saveVersion(top, { kind: 'checkpoint', note: 'Before the folder rename', time: wholeSecond(20) }));
    savedVersion(await env.store.saveVersion(nested, { kind: 'save', time: wholeSecond(10) }));

    const edit = new WorkspaceEdit();
    edit.renameFile(Uri.file(oldDir), Uri.file(newDir));
    assert.equal(await workspace.applyEdit(edit), true, 'VS Code did not apply the rename');

    // Tracked, so cleanup deletes the history under the new paths too.
    const newTop = track(join(newDir, 'a.ts'));
    const newNested = track(join(newDir, 'nested', 'b.md'));
    await waitFor(
      async () => (await env.store.listVersions(newTop)).length === 1 && (await env.store.listVersions(newNested)).length === 1,
      10000,
      'the history to follow the renamed folder',
    );
    const [topVersion] = await env.store.listVersions(newTop);
    assert.equal(topVersion?.kind, 'checkpoint');
    assert.equal(topVersion?.note, 'Before the folder rename');
    assert.ok(existsSync(sidecarPath(topVersion?.versionPath ?? '')), 'the sidecar did not follow the version');
    assert.deepEqual(await env.store.listVersions(join(oldDir, 'a.ts')), []);
    assert.deepEqual(await env.store.listVersions(join(oldDir, 'nested', 'b.md')), []);
  });
});
