// Sidecars `<version file>.meta.json`: written on save, read back, deleted with their version, and broken ones ignored.
// The tests that save through the store and look at sidecar files keep plain versions (`storage.archive` off). Sidecars
// written by hand are read with the default on.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import {
  cleanupStorage,
  savedVersion,
  setUpStorage,
  sidecarPath,
  timestampOf,
  unique,
  usePlainFiles,
  wholeSecond,
  writeLikeAgent,
  writeSource,
  type StorageEnv,
} from './helpers';
import { archivedPathOf } from './intakeHelpers';

describe('storage: sidecars', () => {
  let env: StorageEnv;
  let id: string;
  let source: string;
  /** The path of a version of `source` at `time` in alpha's `.history/src`. */
  const versionPathAt = (time: number): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', `hk-meta-${id}_${timestampOf(time)}.ts`);

  beforeEach(async () => {
    env = await setUpStorage();
    id = unique();
    source = writeSource(join(env.alpha.root, 'src', `hk-meta-${id}.ts`), `sidecar ${id}\n`);
  });
  afterEach(cleanupStorage);

  it('writes <version>.meta.json with the kind, note and source of a checkpoint', async () => {
    await usePlainFiles();
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before X', source: 'agent' }));
    const sidecar = sidecarPath(version.versionPath);
    assert.ok(existsSync(sidecar), `no sidecar at ${sidecar}`);
    assert.deepEqual(JSON.parse(readFileSync(sidecar, 'utf8')), { kind: 'checkpoint', note: 'Before X', source: 'agent' });
  });

  it('writes a sidecar for a save with a note', async () => {
    await usePlainFiles();
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save', note: 'Just a note' }));
    const sidecar = sidecarPath(version.versionPath);
    assert.ok(existsSync(sidecar), `no sidecar at ${sidecar}`);
    assert.deepEqual(JSON.parse(readFileSync(sidecar, 'utf8')), { kind: 'save', note: 'Just a note' });
  });

  it('writes no sidecar for a plain save', async () => {
    await usePlainFiles();
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.ok(existsSync(version.versionPath), 'no version file on disk');
    assert.ok(!existsSync(sidecarPath(version.versionPath)), 'a plain save got a sidecar');
  });

  it('reads the kind, note and source of a version from a sidecar written by hand', async () => {
    const time = wholeSecond(60);
    const versionPath = versionPathAt(time);
    writeLikeAgent(versionPath, `by hand ${id}\n`);
    writeLikeAgent(sidecarPath(versionPath), JSON.stringify({ kind: 'checkpoint', note: 'Agent was here', source: 'agent' }));
    const versions = await env.store.listVersions(source);
    // An agent's checkpoint is swept into the month's archive once both files are quiet for 2 s: it is read at either path.
    const sweptPath = archivedPathOf(join(env.alpha.root, PROJECT_HISTORY_FOLDER), versionPath);
    assert.deepEqual(
      versions.map((version) => ({ kind: version.kind, note: version.note, source: version.source })),
      [{ kind: 'checkpoint', note: 'Agent was here', source: 'agent' }],
    );
    assert.ok([versionPath, sweptPath].includes(versions[0]?.versionPath ?? ''), `listed at ${versions[0]?.versionPath ?? 'nothing'}`);
  });

  it('reads the sidecar in versionAt', async () => {
    const versionPath = versionPathAt(wholeSecond(60));
    writeLikeAgent(versionPath, `by hand ${id}\n`);
    writeLikeAgent(sidecarPath(versionPath), JSON.stringify({ kind: 'beforeRestore', note: 'Safety copy' }));
    const version = await env.store.versionAt(versionPath);
    assert.equal(version?.kind, 'beforeRestore');
    assert.equal(version?.note, 'Safety copy');
    assert.equal(version?.sourcePath, source);
  });

  it('does not list a sidecar as a version', async () => {
    const versionPath = versionPathAt(wholeSecond(60));
    writeLikeAgent(versionPath, `by hand ${id}\n`);
    writeLikeAgent(sidecarPath(versionPath), JSON.stringify({ kind: 'checkpoint' }));
    const files = await env.store.listFiles(env.alpha);
    const mine = files.find((file) => file.sourcePath === source);
    assert.deepEqual(
      mine?.versions.map((version) => version.versionPath),
      [versionPath],
    );
  });

  it('reads a version with a broken sidecar as a save', async () => {
    const versionPath = versionPathAt(wholeSecond(60));
    writeLikeAgent(versionPath, `by hand ${id}\n`);
    writeLikeAgent(sidecarPath(versionPath), '{ "kind": "checkpoint", ');
    const versions = await env.store.listVersions(source);
    assert.deepEqual(
      versions.map((version) => ({ versionPath: version.versionPath, kind: version.kind, note: version.note })),
      [{ versionPath, kind: 'save', note: undefined }],
    );
  });

  it('reads a version whose sidecar has an unknown kind as a save', async () => {
    const versionPath = versionPathAt(wholeSecond(60));
    writeLikeAgent(versionPath, `by hand ${id}\n`);
    writeLikeAgent(sidecarPath(versionPath), JSON.stringify({ kind: 'teleport', note: 'Weird' }));
    const versions = await env.store.listVersions(source);
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.kind, 'save');
  });

  it('deletes the sidecar with its version in deleteVersions', async () => {
    await usePlainFiles();
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Gone soon' }));
    assert.ok(existsSync(sidecarPath(version.versionPath)), 'no sidecar to delete');
    await env.store.deleteVersions([version]);
    assert.ok(!existsSync(version.versionPath), 'the version is still on disk');
    assert.ok(!existsSync(sidecarPath(version.versionPath)), 'the sidecar is still on disk');
  });

  it('deletes every version and sidecar of a file in deleteFileHistory and returns the count', async () => {
    await usePlainFiles();
    const first = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'One', time: wholeSecond(20) }));
    writeSource(source, `changed ${id}\n`);
    const second = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10) }));
    assert.ok(existsSync(first.versionPath) && existsSync(second.versionPath), 'the versions are not on disk');
    assert.equal(await env.store.deleteFileHistory(source), 2);
    assert.ok(!existsSync(first.versionPath), 'the first version is still on disk');
    assert.ok(!existsSync(sidecarPath(first.versionPath)), 'the sidecar is still on disk');
    assert.ok(!existsSync(second.versionPath), 'the second version is still on disk');
  });

  it('removes the sidecar of a replaced same-second version when the new one needs none', async () => {
    await usePlainFiles();
    const second = wholeSecond(5);
    const first = savedVersion(await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Replaced', time: second }));
    assert.ok(existsSync(sidecarPath(first.versionPath)), 'the checkpoint has no sidecar');
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: second, content: new TextEncoder().encode('newer\n') }));
    assert.ok(!existsSync(sidecarPath(first.versionPath)), 'the old sidecar stayed with the new plain save');
    const [listed] = await env.store.listVersions(source);
    assert.equal(listed?.kind, 'save');
  });
});
