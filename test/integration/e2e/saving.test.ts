// End to end, "Saving a file creates a version in .history/ with the classic naming" and "Unchanged saves add no
// versions. daysLimit (including 0), maxVersionsPerFile and maxFileSizeMB work": a user edits and saves in the editor.
// The classic layout test reads the version files on disk with `storage.archive` off; the others read through the store,
// with new versions in the month's archive next to classic version files an earlier session left.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { Cleanup, editAndSave, sleep } from '../hooks/helpers';
import type { TreeEnv } from '../tree/helpers';
import { cleanupE2e, freshFile, setUpE2e } from './helpers';
import { localTimestamp, noonDaysAgo, openFile, typeOver, versionFilesIn, writeClassicVersion } from './steps';

describe('e2e: saving', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let env: TreeEnv | undefined;

  afterEach(async () => {
    await cleanupE2e(env, cleanup);
    env = undefined;
  });

  /** alpha's `.history/src`, where the versions of `alpha/src/*` live in `project` mode. */
  const historySrc = (e: TreeEnv): string => join(e.alpha.root, PROJECT_HISTORY_FOLDER, 'src');

  /** The text of each version of `source` the store lists, plain and archived, oldest first. */
  async function versionTexts(e: TreeEnv, source: string): Promise<string[]> {
    const versions = [...(await e.store.listVersions(source))].reverse();
    const texts: string[] = [];
    for (const version of versions) {
      texts.push(new TextDecoder().decode(await e.store.readVersion(version)));
    }
    return texts;
  }

  /** The version paths of `source` the store lists, newest first. */
  async function versionPathsOf(e: TreeEnv, source: string): Promise<string[]> {
    return (await e.store.listVersions(source)).map((version) => version.versionPath);
  }

  describe('the classic layout', () => {
    it('keeps a save of src/<name>.test.ts as .history/src/<name>.test_<yyyyMMddHHmmss>.ts holding the saved text', async () => {
      // The classic layout is what `storage.archive: off` writes; the default puts new versions into a month's archive.
      env = await setUpE2e({ 'storage.archive': 'off' });
      const source = freshFile(env.alpha.root, 'classic', '.test.ts', 'on disk\n');
      const before = localTimestamp(Math.floor(Date.now() / 1000) * 1000);

      await editAndSave(env.hooks, source, 'saved in the editor\n');

      const after = localTimestamp(Date.now());
      const saved = versionFilesIn(historySrc(env), source).find((file) => readFileSync(file.path, 'utf8') === 'saved in the editor\n');
      assert.ok(saved, `no version file with the saved text in ${historySrc(env)}`);
      assert.match(basename(saved.path), /^hk-e2e-classic-[0-9a-f]+\.test_\d{14}\.ts$/);
      assert.ok(before <= saved.timestamp && saved.timestamp <= after, `timestamp ${saved.timestamp} is not the local time of the save (${before}..${after})`);
    });
  });

  describe('skipUnchanged', () => {
    it('adds no version when a file is saved with the same text as its newest version', async () => {
      env = await setUpE2e();
      const source = freshFile(env.alpha.root, 'unchanged', '.ts', 'on disk\n');
      await editAndSave(env.hooks, source, 'kept\n');
      const before = await versionPathsOf(env, source);
      assert.ok(before.length > 0, 'setup: the first save kept no version');
      // A save a second later gets its own timestamp, so a kept version could not hide by replacing the first one.
      await sleep(1100);
      const document = await openFile(source);
      await typeOver(document, 'typed, then typed back\n');
      await typeOver(document, 'kept\n');
      assert.ok(document.isDirty, 'setup: the document has no unsaved changes');

      assert.ok(await document.save(), 'the save failed');
      await env.hooks.idle();

      assert.deepEqual(await versionPathsOf(env, source), before);
    });
  });

  describe('daysLimit', () => {
    it('drops the versions older than daysLimit days on the next save and keeps the younger ones', async () => {
      env = await setUpE2e({ daysLimit: 30 });
      const source = freshFile(env.alpha.root, 'days', '.ts', 'now\n');
      const old = writeClassicVersion(historySrc(env), source, noonDaysAgo(40), '40 days ago\n');
      const young = writeClassicVersion(historySrc(env), source, noonDaysAgo(10), '10 days ago\n');

      await editAndSave(env.hooks, source, 'saved today\n');

      assert.equal(existsSync(old), false, 'the 40 day old version is still there');
      assert.equal(existsSync(young), true, 'the 10 day old version was dropped');
      assert.deepEqual(await versionTexts(env, source), ['10 days ago\n', 'saved today\n']);
    });

    it('keeps a version of any age on a save with daysLimit 0', async () => {
      env = await setUpE2e({ daysLimit: 0 });
      const source = freshFile(env.alpha.root, 'days-zero', '.ts', 'now\n');
      const ancient = writeClassicVersion(historySrc(env), source, noonDaysAgo(800), '800 days ago\n');

      await editAndSave(env.hooks, source, 'saved today\n');

      assert.equal(existsSync(ancient), true, 'the 800 day old version was dropped');
      assert.deepEqual(await versionTexts(env, source), ['800 days ago\n', 'saved today\n']);
    });
  });

  describe('maxVersionsPerFile', () => {
    it('keeps the newest maxVersionsPerFile versions after a save, the new one among them', async () => {
      env = await setUpE2e({ maxVersionsPerFile: 3 });
      const source = freshFile(env.alpha.root, 'max-versions', '.ts', 'now\n');
      const hour = 3_600_000;
      for (const hoursAgo of [4, 3, 2, 1]) {
        writeClassicVersion(historySrc(env), source, Date.now() - hoursAgo * hour, `${hoursAgo}h ago\n`);
      }

      await editAndSave(env.hooks, source, 'saved now\n');

      assert.deepEqual(await versionTexts(env, source), ['2h ago\n', '1h ago\n', 'saved now\n']);
    });
  });

  describe('maxFileSizeMB', () => {
    it('keeps no version of a file bigger than maxFileSizeMB, neither the original nor the save, and keeps a smaller one', async () => {
      // 0.001 MB is about 1 KB, so an 8 KB file is over it and a 12 byte file under it.
      env = await setUpE2e({ maxFileSizeMB: 0.001 });
      const large = freshFile(env.alpha.root, 'too-large', '.ts', `${'a'.repeat(8192)}\n`);
      const small = freshFile(env.alpha.root, 'small-enough', '.ts', 'small file\n');

      await editAndSave(env.hooks, large, `${'b'.repeat(8192)}\n`);
      await editAndSave(env.hooks, small, 'small save\n');

      assert.equal(readFileSync(large, 'utf8'), `${'b'.repeat(8192)}\n`, 'setup: the save did not reach the disk');
      assert.deepEqual(await versionPathsOf(env, large), []);
      assert.ok((await versionTexts(env, small)).includes('small save\n'), 'the small file under the same limit got no version');
    });
  });
});
