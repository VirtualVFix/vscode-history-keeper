// Purge Old Versions and `historyKeeper.storage.maxSizeMB`: after `daysLimit` and `maxVersionsPerFile`, Purge trims every
// open project and `_external` to at or under the limit, and its message counts the versions the trim removed.
//
// Folder mode in a fresh temp folder, seeded with plain version files written with Node, ten per root of random bytes.
// `daysLimit` and `maxVersionsPerFile` are 0, so only the size trim removes anything.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import { PROJECT_FILE } from '../../../src/model';
import { Cleanup, closeAllEditors, folderRoot, hooksFixture, outsidePath, projectPath, recordMessages, type UiCall } from '../hooks/helpers';
import { historyBytesOnDisk, LIMIT_BYTES, LIMIT_MB, randomContent } from '../storage/sizeTrimHelpers';
import { projectFileText, uniqueName, useTempStorageFolder, userSetting, versionFileName } from './helpers';

/** Plain versions seeded per storage root: ten of 8,192 random bytes, over `LIMIT_MB`. */
const SEEDED_PER_ROOT = 10;

/** One seeded storage root. */
interface SeededRoot {
  readonly source: string;
  readonly storageRoot: string;
  /** The plain version files, oldest first. */
  readonly versions: readonly string[];
}

describe('Purge Old Versions and storage.maxSizeMB', function () {
  this.timeout(60000);
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;
  let messages: UiCall[];

  beforeEach(async () => {
    ({ store, hooks } = await hooksFixture());
    await closeAllEditors();
    // Node writes in these tests must not turn into `disk` versions.
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    messages = recordMessages(cleanup, hooks);
  });

  afterEach(async () => {
    try {
      await hooks.idle();
    } finally {
      await cleanup.run();
    }
  });

  /** Writes `SEEDED_PER_ROOT` plain versions of `source`, a minute apart and oldest first, where the store keeps them. */
  async function seedRoot(source: string): Promise<SeededRoot> {
    const { storageRoot, versionDir, name, ext } = store.locate(source);
    fs.mkdirSync(versionDir, { recursive: true });
    const now = Date.now();
    const versions: string[] = [];
    for (let index = 0; index < SEEDED_PER_ROOT; index++) {
      const file = nodePath.join(versionDir, versionFileName(name, ext, now - (SEEDED_PER_ROOT + 1 - index) * 60_000));
      fs.writeFileSync(file, randomContent());
      versions.push(file);
    }
    assert.equal((await store.listVersions(source)).length, SEEDED_PER_ROOT, `setup: the store doesn't list the versions seeded in ${storageRoot}`);
    return { source, storageRoot, versions };
  }

  /**
   * Folder mode in a fresh temp folder with `daysLimit` and `maxVersionsPerFile` at 0 and `storage.maxSizeMB` at
   * `LIMIT_MB`, seeded in alpha's root and in `_external`.
   */
  async function purgeLimitScene(): Promise<{ readonly alpha: SeededRoot; readonly external: SeededRoot }> {
    await useTempStorageFolder(cleanup, store, hooks, 'purge-limit');
    await userSetting(cleanup, 'daysLimit', 0);
    await userSetting(cleanup, 'maxVersionsPerFile', 0);
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    const alphaSource = projectPath('alpha', 'commands', uniqueName('purge-size', '.dat'));
    const alphaRoot = store.locate(alphaSource).storageRoot;
    fs.mkdirSync(alphaRoot, { recursive: true });
    fs.writeFileSync(nodePath.join(alphaRoot, PROJECT_FILE), projectFileText('alpha', folderRoot('alpha')));
    const alpha = await seedRoot(alphaSource);
    const external = await seedRoot(outsidePath('commands', uniqueName('purge-size', '.dat')));
    for (const root of [alpha, external]) {
      assert.ok(historyBytesOnDisk(root.storageRoot) > LIMIT_BYTES, `setup: ${root.storageRoot} is not over the limit`);
    }
    return { alpha, external };
  }

  async function runPurge(): Promise<void> {
    await commands.executeCommand(COMMANDS.purge);
    await hooks.idle();
  }

  /** How many seeded versions of `root` the store no longer lists. */
  async function removedFrom(root: SeededRoot): Promise<number> {
    return SEEDED_PER_ROOT - (await store.listVersions(root.source)).length;
  }

  it("trims alpha's history to at or under storage.maxSizeMB", async () => {
    const { alpha } = await purgeLimitScene();

    await runPurge();

    const onDisk = historyBytesOnDisk(alpha.storageRoot);
    assert.ok(onDisk <= LIMIT_BYTES, `alpha's history takes ${onDisk} bytes on disk, over the limit of ${LIMIT_BYTES}`);
  });

  it('trims the history of files outside the workspace, in _external, to at or under storage.maxSizeMB', async () => {
    const { external } = await purgeLimitScene();

    await runPurge();

    const onDisk = historyBytesOnDisk(external.storageRoot);
    assert.ok(onDisk <= LIMIT_BYTES, `_external takes ${onDisk} bytes on disk, over the limit of ${LIMIT_BYTES}`);
  });

  it('removes the oldest versions first under the default trimOrder', async () => {
    const { alpha } = await purgeLimitScene();

    await runPurge();

    const left = alpha.versions.map((file) => fs.existsSync(file));
    const firstLeft = left.indexOf(true);
    assert.ok(firstLeft > 0, `the oldest version is still there, or nothing is left: ${JSON.stringify(left)}`);
    assert.ok(left.slice(firstLeft).every((exists) => exists), `a newer version went before an older one: ${JSON.stringify(left)}`);
  });

  /** The info messages shown so far. */
  function infos(): string[] {
    return messages.filter((message) => message.method === 'info').map((message) => message.message);
  }

  it('HK-91: counts the versions the size trim removed in its message, "Purged N versions."', async () => {
    const { alpha, external } = await purgeLimitScene();

    await runPurge();

    const removed = (await removedFrom(alpha)) + (await removedFrom(external));
    assert.ok(removed > 0, 'setup: the purge removed nothing');
    assert.deepEqual(infos(), [`Purged ${removed} versions.`], `messages: ${JSON.stringify(messages)}`);
  });

  // HK-91: under newestVersions the size trim takes the newest versions, so "old versions" would be wrong.
  it('HK-91: says "Purged N versions." under trimOrder newestVersions, where the versions it removed are the newest', async () => {
    const { alpha, external } = await purgeLimitScene();
    await userSetting(cleanup, 'storage.trimOrder', 'newestVersions');

    await runPurge();

    // Each file keeps its newest version under newestVersions, so the trim starts at the one before it.
    const newest = alpha.versions[alpha.versions.length - 1] ?? '';
    const nextNewest = alpha.versions[alpha.versions.length - 2] ?? '';
    assert.deepEqual(
      { newest: fs.existsSync(newest), nextNewest: fs.existsSync(nextNewest) },
      { newest: true, nextNewest: false },
      'setup: under newestVersions the trim keeps the newest seeded version of alpha and takes the one before it',
    );
    const removed = (await removedFrom(alpha)) + (await removedFrom(external));
    assert.deepEqual(infos(), [`Purged ${removed} versions.`], `messages: ${JSON.stringify(messages)}`);
  });
});
