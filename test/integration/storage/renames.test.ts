// moveHistory: the history of a renamed or moved file or folder follows it, within a project, across projects and out.
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Uri, workspace } from 'vscode';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import {
  cleanupStorage,
  externalDir,
  filesUnder,
  holdsTrackedAlphaHistory,
  recordChanges,
  savedVersion,
  setSetting,
  setUpStorage,
  sidecarPath,
  tempDir,
  timestampOf,
  track,
  unique,
  usePlainFiles,
  wholeSecond,
  writeSource,
  type StorageEnv,
} from './helpers';

/** Renames a file or folder on disk through VS Code, as a rename in the Explorer ends up. */
async function renameOnDisk(oldPath: string, newPath: string): Promise<void> {
  await workspace.fs.rename(Uri.file(oldPath), Uri.file(newPath));
}

describe('storage: renames and moves', () => {
  let env: StorageEnv;
  let id: string;
  const alphaHistory = (...parts: string[]): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, ...parts);
  const betaHistory = (...parts: string[]): string => join(env.beta.root, PROJECT_HISTORY_FOLDER, ...parts);

  beforeEach(async () => {
    env = await setUpStorage();
    // History in archives doesn't move in this version (archives.test.ts covers that): these tests move plain versions.
    await usePlainFiles();
    id = unique();
  });
  afterEach(cleanupStorage);

  /** A file in alpha/src with a checkpoint (with a note) and a later plain save. Returns the source and both times. */
  async function fileWithHistory(name: string): Promise<{ source: string; checkpointTime: number; saveTime: number }> {
    const source = writeSource(join(env.alpha.root, 'src', name), `first ${id}\n`);
    const checkpointTime = wholeSecond(20);
    const saveTime = wholeSecond(10);
    savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before rename', time: checkpointTime }));
    writeSource(source, `second ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: saveTime }));
    return { source, checkpointTime, saveTime };
  }

  it('renames the versions of a renamed file to the new name', async () => {
    const { source, checkpointTime, saveTime } = await fileWithHistory(`hk-ren-${id}.ts`);
    const renamed = track(join(env.alpha.root, 'src', `hk-ren-${id}-new.ts`));
    await renameOnDisk(source, renamed);
    await env.store.moveHistory(source, renamed);
    for (const time of [checkpointTime, saveTime]) {
      assert.ok(existsSync(alphaHistory('src', `hk-ren-${id}-new_${timestampOf(time)}.ts`)), `no renamed version for ${timestampOf(time)}`);
      assert.ok(!existsSync(alphaHistory('src', `hk-ren-${id}_${timestampOf(time)}.ts`)), `the old version for ${timestampOf(time)} is still there`);
    }
  });

  it('renames the sidecar with its version', async () => {
    const { source, checkpointTime } = await fileWithHistory(`hk-ren-${id}.ts`);
    const renamed = track(join(env.alpha.root, 'src', `hk-ren-${id}-new.ts`));
    await renameOnDisk(source, renamed);
    await env.store.moveHistory(source, renamed);
    const moved = alphaHistory('src', `hk-ren-${id}-new_${timestampOf(checkpointTime)}.ts`);
    assert.ok(existsSync(sidecarPath(moved)), 'the sidecar was not renamed');
    assert.ok(!existsSync(alphaHistory('src', `hk-ren-${id}_${timestampOf(checkpointTime)}.ts.meta.json`)), 'the old sidecar is still there');
  });

  it('lists the versions under the new path and none under the old one', async () => {
    const { source, checkpointTime, saveTime } = await fileWithHistory(`hk-ren-${id}.ts`);
    const renamed = track(join(env.alpha.root, 'src', `hk-ren-${id}-new.ts`));
    await renameOnDisk(source, renamed);
    await env.store.moveHistory(source, renamed);
    const versions = await env.store.listVersions(renamed);
    assert.deepEqual(
      versions.map((version) => ({ sourcePath: version.sourcePath, timestamp: version.timestamp, kind: version.kind, note: version.note })),
      [
        { sourcePath: renamed, timestamp: timestampOf(saveTime), kind: 'save', note: undefined },
        { sourcePath: renamed, timestamp: timestampOf(checkpointTime), kind: 'checkpoint', note: 'Before rename' },
      ],
    );
    assert.deepEqual(await env.store.listVersions(source), []);
  });

  it('uses the new extension when a rename changes it', async () => {
    const { source, saveTime } = await fileWithHistory(`hk-ext-${id}.ts`);
    const renamed = track(join(env.alpha.root, 'src', `hk-ext-${id}.tsx`));
    await renameOnDisk(source, renamed);
    await env.store.moveHistory(source, renamed);
    assert.ok(existsSync(alphaHistory('src', `hk-ext-${id}_${timestampOf(saveTime)}.tsx`)), 'no version with the new extension');
  });

  it('fires onDidChange naming the old and the new path of a file', async () => {
    const { source } = await fileWithHistory(`hk-ren-${id}.ts`);
    const renamed = track(join(env.alpha.root, 'src', `hk-ren-${id}-new.ts`));
    await renameOnDisk(source, renamed);
    const changes = recordChanges(env.store);
    await env.store.moveHistory(source, renamed);
    assert.ok(
      changes.some((change) => change.sourcePaths === undefined || (change.sourcePaths.includes(source) && change.sourcePaths.includes(renamed))),
      `no change named both paths: ${JSON.stringify(changes)}`,
    );
  });

  it('keeps both versions when the new name already has a different one of the same second (HK-06)', async () => {
    const time = wholeSecond(30);
    const oldSource = writeSource(join(env.alpha.root, 'src', `hk-clash-${id}.ts`), `moved ${id}\n`);
    const newSource = writeSource(join(env.alpha.root, 'src', `hk-clash-${id}-b.ts`), `existing ${id}\n`);
    savedVersion(await env.store.saveVersion(oldSource, { kind: 'save', time }));
    savedVersion(await env.store.saveVersion(newSource, { kind: 'checkpoint', note: 'Existing', time }));
    rmSync(newSource);
    await renameOnDisk(oldSource, newSource);
    await env.store.moveHistory(oldSource, newSource);
    const clash = alphaHistory('src', `hk-clash-${id}-b_${timestampOf(time)}.ts`);
    const left = alphaHistory('src', `hk-clash-${id}_${timestampOf(time)}.ts`);
    assert.equal(readFileSync(clash, 'utf8'), `existing ${id}\n`);
    assert.ok(existsSync(sidecarPath(clash)), 'the version that was there lost its checkpoint sidecar');
    assert.equal(readFileSync(left, 'utf8'), `moved ${id}\n`, 'the clashing version did not stay at its old name');
  });

  it('moves the history of a renamed folder, nested files included', async () => {
    const oldDir = track(join(env.beta.root, `hk-dir-${id}`));
    const newDir = track(join(env.beta.root, `hk-dir-${id}-moved`));
    const top = writeSource(join(oldDir, 'a.ts'), `a ${id}\n`);
    const nested = writeSource(join(oldDir, 'nested', 'b.md'), `b ${id}\n`);
    const topVersion = savedVersion(await env.store.saveVersion(top, { kind: 'save' }));
    const nestedVersion = savedVersion(await env.store.saveVersion(nested, { kind: 'checkpoint', note: 'Nested' }));
    await renameOnDisk(oldDir, newDir);
    await env.store.moveHistory(oldDir, newDir);
    assert.ok(existsSync(betaHistory(basename(newDir), basename(topVersion.versionPath))), 'the top version did not move');
    assert.ok(existsSync(betaHistory(basename(newDir), 'nested', basename(nestedVersion.versionPath))), 'the nested version did not move');
    assert.ok(existsSync(sidecarPath(betaHistory(basename(newDir), 'nested', basename(nestedVersion.versionPath)))), 'the nested sidecar did not move');
    assert.ok(!existsSync(betaHistory(basename(oldDir))), 'the old history folder is still there');
  });

  it('lists the versions of a file in a renamed folder under its new path', async () => {
    const oldDir = track(join(env.beta.root, `hk-dir-${id}`));
    const newDir = track(join(env.beta.root, `hk-dir-${id}-moved`));
    const top = writeSource(join(oldDir, 'a.ts'), `a ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(top, { kind: 'save' }));
    await renameOnDisk(oldDir, newDir);
    await env.store.moveHistory(oldDir, newDir);
    const versions = await env.store.listVersions(join(newDir, 'a.ts'));
    assert.deepEqual(
      versions.map((listed) => ({ sourcePath: listed.sourcePath, timestamp: listed.timestamp })),
      [{ sourcePath: join(newDir, 'a.ts'), timestamp: version.timestamp }],
    );
    assert.ok(existsSync(versions[0]?.versionPath ?? ''), 'the listed version is not on disk');
  });

  it('merges a renamed folder into history already kept under the new name', async () => {
    const oldDir = track(join(env.beta.root, `hk-src-${id}`));
    const newDir = track(join(env.beta.root, `hk-dest-${id}`));
    const earlier = writeSource(join(newDir, 'c.ts'), `c ${id}\n`);
    const earlierVersion = savedVersion(await env.store.saveVersion(earlier, { kind: 'save' }));
    rmSync(newDir, { recursive: true });
    const moving = writeSource(join(oldDir, 'a.ts'), `a ${id}\n`);
    const movingVersion = savedVersion(await env.store.saveVersion(moving, { kind: 'save' }));
    await renameOnDisk(oldDir, newDir);
    await env.store.moveHistory(oldDir, newDir);
    assert.deepEqual(filesUnder(betaHistory(basename(newDir))), [basename(movingVersion.versionPath), basename(earlierVersion.versionPath)].sort());
    assert.ok(!existsSync(betaHistory(basename(oldDir))), 'the old history folder is still there');
  });

  it('moves the history of a file moved from alpha to beta into beta/.history', async () => {
    const source = writeSource(join(env.alpha.root, 'src', `hk-cross-${id}.ts`), `cross ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Crossing' }));
    const moved = track(join(env.beta.root, 'src', `hk-cross-${id}.ts`));
    await renameOnDisk(source, moved);
    await env.store.moveHistory(source, moved);
    const target = betaHistory('src', basename(version.versionPath));
    assert.ok(existsSync(target), `the version is not at ${target}`);
    assert.ok(existsSync(sidecarPath(target)), 'the sidecar did not move to beta');
    assert.ok(!existsSync(version.versionPath), 'the version is still in alpha');
  });

  it('moves the history of a file moved out of every folder into _external', async () => {
    const folder = tempDir('rename-external');
    await setSetting('storage.folder', folder);
    await env.store.applyStorageSettings(false);
    const source = writeSource(join(env.alpha.root, 'src', `hk-out-${id}.ts`), `out ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    const moved = track(join(env.outside, `hk-out-${id}.ts`));
    await renameOnDisk(source, moved);
    await env.store.moveHistory(source, moved);
    const target = join(externalDir(folder, env.outside), basename(version.versionPath));
    assert.ok(existsSync(target), `the version is not at ${target}`);
    assert.ok(!existsSync(version.versionPath), 'the version is still in alpha');
  });

  it('keeps every version and sidecar of a file renamed only in case', async () => {
    const oldPath = writeSource(join(env.beta.root, 'src', `hk-Case-${id}.ts`), `first ${id}\n`);
    const newPath = track(join(env.beta.root, 'src', `hk-case-${id}.ts`));
    const checkpointTime = wholeSecond(20);
    const saveTime = wholeSecond(10);
    savedVersion(await env.store.saveVersion(oldPath, { kind: 'checkpoint', note: 'Before case rename', time: checkpointTime }));
    writeSource(oldPath, `second ${id}\n`);
    savedVersion(await env.store.saveVersion(oldPath, { kind: 'save', time: saveTime }));
    await renameOnDisk(oldPath, newPath);
    await env.store.moveHistory(oldPath, newPath);
    // `readdirSync` gives the names as stored, which `existsSync` can't tell apart on a case-insensitive disk.
    assert.deepEqual(
      readdirSync(betaHistory('src'))
        .filter((name) => name.toLowerCase().startsWith(`hk-case-${id}_`))
        .sort(),
      [`hk-case-${id}_${timestampOf(checkpointTime)}.ts`, `hk-case-${id}_${timestampOf(checkpointTime)}.ts.meta.json`, `hk-case-${id}_${timestampOf(saveTime)}.ts`].sort(),
    );
    const versions = await env.store.listVersions(newPath);
    assert.deepEqual(
      versions.map((listed) => [listed.timestamp, listed.kind, listed.note]),
      [
        [timestampOf(saveTime), 'save', undefined],
        [timestampOf(checkpointTime), 'checkpoint', 'Before case rename'],
      ],
    );
  });

  it('keeps every version and sidecar of a folder renamed only in case', async () => {
    const oldDir = track(join(env.beta.root, `hk-Dir-${id}`));
    const newDir = track(join(env.beta.root, `hk-dir-${id}`));
    const top = writeSource(join(oldDir, 'a.ts'), `a ${id}\n`);
    const nested = writeSource(join(oldDir, 'nested', 'b.ts'), `b ${id}\n`);
    const topVersion = savedVersion(await env.store.saveVersion(top, { kind: 'save', time: wholeSecond(20) }));
    const nestedVersion = savedVersion(await env.store.saveVersion(nested, { kind: 'checkpoint', note: 'Nested', time: wholeSecond(10) }));
    await renameOnDisk(oldDir, newDir);
    await env.store.moveHistory(oldDir, newDir);
    assert.ok(readdirSync(betaHistory()).includes(`hk-dir-${id}`), 'the history folder did not take the new name');
    assert.ok(!readdirSync(betaHistory()).includes(`hk-Dir-${id}`), 'the history folder kept the old name');
    assert.deepEqual(filesUnder(betaHistory(`hk-dir-${id}`)), [
      basename(topVersion.versionPath),
      `nested/${basename(nestedVersion.versionPath)}`,
      `nested/${basename(sidecarPath(nestedVersion.versionPath))}`,
    ].sort());
  });

  it('moves nothing for a path inside .history', async () => {
    const inside = alphaHistory('src', 'main_20261120090000.ts');
    await env.store.moveHistory(inside, join(env.alpha.root, 'src', `hk-none-${id}.ts`));
    assert.ok(holdsTrackedAlphaHistory(alphaHistory()), 'the fixture history changed');
  });
});
