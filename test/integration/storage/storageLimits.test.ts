// Storage limits through the store in a real window: `historyKeeper.storage.maxSizeMB` trims a project's history at a
// save, under each `historyKeeper.storage.trimOrder`, to at or under the limit on disk, compacting the month archives
// the trim touched and never removing the version just written; history over the limit from before this window, or
// under a higher limit, is trimmed at the next save; `0` means no limit; `store.onDidTrim` reports each trim; and the
// default `historyKeeper.maxVersionsPerFile` of 100 drops the oldest version at a file's 101st.
//
// Each test writes in `folder` mode in a fresh temp folder that only it uses, so the project's history there is only
// what the test seeded. The versions are saved through the store, not through the editor. A save resolves before the
// size check it schedules, so every check of a trim after a save first waits for the store to be idle
// (`untilSizeChecked`), and one test pins that order: the save resolves, then the trim fires.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { workspace } from 'vscode';
import { CONFIG_SECTION } from '../../../src/constants';
import type { HistoryStore, StorageTrim } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import { PROJECT_FILE, type TrimOrder, type Version } from '../../../src/model';
import { commandFile, projectFileText, uniqueName, userSetting, versionFileName, writeToTempFolder } from '../commands/helpers';
import { Cleanup, closeAllEditors, folderRoot, hooksFixture, recordMessages } from '../hooks/helpers';
import { recordAsk } from '../hooks/scenario';
import {
  archiveBytes,
  assertArchivesOn,
  historyBytesOnDisk,
  LIMIT_BYTES,
  LIMIT_MB,
  listedPaths,
  randomContent,
  recordTrims,
  saveTrigger,
  seedTrimScene,
  trimLogFromNow,
  untilSizeChecked,
  VERSION_BYTES,
  type SceneFile,
  type TrimScene,
} from './sizeTrimHelpers';

/** A scene after the trigger's save trimmed it. */
interface Trimmed {
  readonly scene: TrimScene;
  readonly trigger: Version;
  /** The month archives' bytes on disk just before the trigger's save. */
  readonly archiveBytesBefore: number;
  /** Seeded versions the store no longer lists, and the ones it still lists. */
  readonly gone: readonly { readonly file: SceneFile; readonly version: Version }[];
  readonly kept: readonly { readonly file: SceneFile; readonly version: Version }[];
  readonly trims: readonly StorageTrim[];
  /** Every version path the store lists after the trim. */
  readonly listed: ReadonlySet<string>;
}

describe('storage limits: storage.maxSizeMB', function () {
  // A scene is nine saves into a month archive, then a trim and a compaction.
  this.timeout(60000);
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;

  before(async () => {
    ({ store, hooks } = await hooksFixture());
  });

  beforeEach(async () => {
    // A storage switch or archive question an earlier suite's settings set off ends first: it would call off the check.
    await hooks.idle();
    await closeAllEditors();
    // The trim notice and the stuck warning are the hooks' tests: here they are answered at once, so no real message waits.
    recordAsk(cleanup, hooks, undefined);
    recordMessages(cleanup, hooks);
  });

  afterEach(async () => {
    try {
      // A size check still reading the temp root must end before clean-up removes it.
      await untilSizeChecked(hooks);
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /**
   * Seeds a scene with no limit, sets `storage.trimOrder` to `order` and `storage.maxSizeMB` to `LIMIT_MB`, then saves
   * the trigger version of `a` (dated before every other version) and waits until the size check that save scheduled
   * and the trim it queued have run.
   */
  async function trimmedScene(order: TrimOrder): Promise<Trimmed> {
    const logSoFar = await trimLogFromNow(hooks);
    const scene = await seedTrimScene(cleanup, store, hooks);
    assert.ok(historyBytesOnDisk(scene.root) > LIMIT_BYTES, `setup: the seeded history (${historyBytesOnDisk(scene.root)} bytes) is not over the limit`);
    const trims = recordTrims(cleanup, store);
    await userSetting(cleanup, 'storage.trimOrder', order);
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    const archiveBytesBefore = archiveBytes(scene.root);
    assert.ok(archiveBytesBefore > 0, 'setup: the seeded versions are in no month archive');
    assert.equal(trims.length, 0, 'setup: a size trim ran before the save');

    const trigger = await saveTrigger(store, scene);
    await untilSizeChecked(hooks);
    assert.ok(trims.length > 0, `no size trim had run once the store was idle after the save; ${logSoFar()}`);

    const listed = await listedPaths(store, scene);
    return {
      scene,
      trigger,
      archiveBytesBefore,
      gone: scene.seeded.filter((item) => !listed.has(item.version.versionPath)),
      kept: scene.seeded.filter((item) => listed.has(item.version.versionPath)),
      trims,
      listed,
    };
  }

  /** `items` as `file@time` labels, oldest first, for readable failures. */
  function labels(items: readonly { readonly file: SceneFile; readonly version: Version }[]): string {
    return JSON.stringify([...items].sort((x, y) => x.version.time - y.version.time).map((item) => `${item.file}@${item.version.timestamp}`));
  }

  const ORDERS: readonly { readonly order: TrimOrder; readonly removes: string; readonly check: (trimmed: Trimmed) => void }[] = [
    {
      order: 'oldestVersions',
      removes: 'removes the oldest versions of the project first, whatever their file',
      check: ({ gone, kept }) => {
        assert.ok(gone.length > 0, 'the trim removed no seeded version');
        assert.ok(kept.length > 0, 'the trim removed every seeded version');
        const newestGone = Math.max(...gone.map((item) => item.version.time));
        const oldestKept = Math.min(...kept.map((item) => item.version.time));
        assert.ok(newestGone < oldestKept, `a newer version went before an older one: gone ${labels(gone)}, kept ${labels(kept)}`);
      },
    },
    {
      order: 'newestVersions',
      removes: 'removes the newest versions first and keeps the newest version of each file',
      check: ({ gone, kept, scene }) => {
        const newestOf = (file: SceneFile): number => Math.max(...scene.seeded.filter((item) => item.file === file).map((item) => item.version.time));
        const isNewestOfFile = (item: { readonly file: SceneFile; readonly version: Version }): boolean => item.version.time === newestOf(item.file);
        assert.deepEqual(
          gone.filter(isNewestOfFile).map((item) => item.file),
          [],
          `the newest version of a file was removed: gone ${labels(gone)}`,
        );
        assert.ok(gone.length > 0, 'the trim removed no seeded version');
        const others = kept.filter((item) => !isNewestOfFile(item));
        assert.ok(others.length > 0, `the trim removed every version that is no file's newest: kept ${labels(kept)}`);
        const oldestGone = Math.min(...gone.map((item) => item.version.time));
        const newestOtherKept = Math.max(...others.map((item) => item.version.time));
        assert.ok(oldestGone > newestOtherKept, `an older version went before a newer one: gone ${labels(gone)}, kept ${labels(kept)}`);
      },
    },
    {
      order: 'oldestFiles',
      removes: 'removes the whole history of the file whose first version is oldest, then the next file, and cuts no file in half',
      check: ({ gone, scene }) => {
        // The files by their first version: a (the trigger, and 900 s), b (850 s), c (650 s).
        const files: readonly SceneFile[] = ['a', 'b', 'c'];
        const goneCount = (file: SceneFile): number => gone.filter((item) => item.file === file).length;
        const seededCount = (file: SceneFile): number => scene.seeded.filter((item) => item.file === file).length;
        for (const file of files) {
          assert.ok(goneCount(file) === 0 || goneCount(file) === seededCount(file), `file ${file} lost ${goneCount(file)} of its ${seededCount(file)} versions: gone ${labels(gone)}`);
        }
        const wholeGone = files.map((file) => goneCount(file) > 0);
        assert.ok(wholeGone[0] === true, `the oldest file, a, kept its history: gone ${labels(gone)}`);
        const firstKept = wholeGone.indexOf(false);
        assert.ok(firstKept === -1 || wholeGone.slice(firstKept).every((isGone) => !isGone), `a newer file went before an older one: gone ${labels(gone)}`);
      },
    },
  ];

  for (const { order, removes, check } of ORDERS) {
    describe(`trimOrder ${order}`, () => {
      it(`${removes}, at a save that takes the project over the limit`, async () => {
        check(await trimmedScene(order));
      });

      it('leaves the project at or under storage.maxSizeMB on disk', async () => {
        const { scene } = await trimmedScene(order);

        const onDisk = historyBytesOnDisk(scene.root);
        assert.ok(onDisk <= LIMIT_BYTES, `the project's history takes ${onDisk} bytes on disk, over the limit of ${LIMIT_BYTES}`);
      });

      it('leaves the month archives smaller on disk than before the save', async () => {
        const { scene, archiveBytesBefore } = await trimmedScene(order);

        const after = archiveBytes(scene.root);
        assert.ok(after < archiveBytesBefore, `the month archives take ${after} bytes after the trim, ${archiveBytesBefore} before the save`);
      });

      it('keeps the version just written, though its time is older than every other version', async () => {
        const { trigger, listed } = await trimmedScene(order);

        assert.ok(listed.has(trigger.versionPath), `the version just written is gone: ${trigger.versionPath}`);
      });
    });
  }

  it('fires store.onDidTrim once for the trim at a save, with alpha, the count removed, the bytes freed and the limit in bytes', async () => {
    // trimmedScene waits until the store is idle after the save, so a second trim from the same save has run by then.
    const { trims, gone } = await trimmedScene('oldestVersions');

    assert.equal(trims.length, 1, `onDidTrim fired ${trims.length} times`);
    const [trim] = trims;
    assert.ok(trim);
    assert.deepEqual(trim.project === undefined ? undefined : { name: trim.project.name, root: trim.project.root }, { name: 'alpha', root: folderRoot('alpha') });
    assert.equal(trim.removed, gone.length, 'removed is not the number of versions the store no longer lists');
    // Each removed version held VERSION_BYTES random bytes, which no archive makes smaller.
    assert.ok(trim.bytes >= gone.length * VERSION_BYTES, `bytes ${trim.bytes} is less than the ${gone.length * VERSION_BYTES} bytes of the removed versions`);
    assert.ok(Math.abs(trim.limitBytes - LIMIT_BYTES) < 1, `limitBytes ${trim.limitBytes} is not ${LIMIT_MB} MB in bytes`);
    assert.equal(trim.stuck, false);
  });

  it("resolves a save into a root over the limit with its version written before the trim's onDidTrim fires, and the trim follows", async () => {
    const scene = await seedTrimScene(cleanup, store, hooks);
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    const order: string[] = [];
    const subscription = store.onDidTrim(() => order.push('trim'));
    cleanup.defer(() => subscription.dispose());
    const content = randomContent();

    // Recorded in the save's own continuation: the size check reads the disk first, so its event can't come in between
    // unless the save waited for it.
    const outcome = await store.saveVersion(scene.sources.a, { kind: 'save', content, time: scene.start, force: true }).then((result) => {
      order.push('saved');
      return result;
    });
    assert.ok(outcome.saved, 'the save kept no version');
    assert.deepEqual([...(await store.readVersion(outcome.version))], [...content], 'the version the save resolved with does not hold its bytes');
    await untilSizeChecked(hooks);

    assert.deepEqual(order, ['saved', 'trim']);
  });

  it('trims plain versions written before this window, in a storage root the window never measured, at the first save in the project', async () => {
    assertArchivesOn();
    const logSoFar = await trimLogFromNow(hooks);
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    await writeToTempFolder(cleanup, store, hooks, 'size-trim-before');
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    const trims = recordTrims(cleanup, store);
    const source = commandFile(cleanup, store, 'alpha', uniqueName('trim-before', '.dat'), 'before\n');
    const { storageRoot, versionDir, name, ext } = store.locate(source);
    // A root another window, or an earlier version of History Keeper, filled: written with Node, so this window's store
    // never saw it.
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(nodePath.join(storageRoot, PROJECT_FILE), projectFileText('alpha', folderRoot('alpha')));
    const start = Math.floor(Date.now() / 1000) * 1000;
    const plain: string[] = [];
    for (let index = 0; index < 10; index++) {
      const file = nodePath.join(versionDir, versionFileName(name, ext, start - (900 - index * 60) * 1000));
      fs.writeFileSync(file, randomContent());
      plain.push(file);
    }
    assert.equal((await store.listVersions(source)).length, 10, "setup: the store doesn't list the plain versions written with Node");

    const outcome = await store.saveVersion(source, { kind: 'save', content: randomContent(), time: start, force: true });
    assert.ok(outcome.saved, 'setup: the save was not kept');
    await untilSizeChecked(hooks);
    assert.ok(trims.length > 0, `no size trim had run once the store was idle after the first save; ${logSoFar()}`);

    const onDisk = historyBytesOnDisk(storageRoot);
    assert.ok(onDisk <= LIMIT_BYTES, `the project's history takes ${onDisk} bytes on disk, over the limit of ${LIMIT_BYTES}`);
    assert.equal(fs.existsSync(plain[0] ?? ''), false, 'the oldest plain version is still there');
  });

  it('trims a project the window measured under a higher storage.maxSizeMB at its next save after the limit is lowered', async () => {
    const logSoFar = await trimLogFromNow(hooks);
    const scene = await seedTrimScene(cleanup, store, hooks, 100);
    const trims = recordTrims(cleanup, store);
    assert.ok(historyBytesOnDisk(scene.root) > LIMIT_BYTES, 'setup: the seeded history is not over the lower limit');
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    // The checks of the seeding saves ran under the higher limit; lowering it trims nothing until the next save.
    await untilSizeChecked(hooks);
    assert.equal(trims.length, 0, 'setup: a size trim ran before the next save');

    await saveTrigger(store, scene);
    await untilSizeChecked(hooks);
    assert.ok(trims.length > 0, `no size trim had run once the store was idle after the save; ${logSoFar()}`);

    const onDisk = historyBytesOnDisk(scene.root);
    assert.ok(onDisk <= LIMIT_BYTES, `the project's history takes ${onDisk} bytes on disk, over the limit of ${LIMIT_BYTES}`);
  });

  it('keeps every version with storage.maxSizeMB 0, which means no limit', async () => {
    const scene = await seedTrimScene(cleanup, store, hooks, 0);
    const trims = recordTrims(cleanup, store);

    const trigger = await saveTrigger(store, scene);
    await untilSizeChecked(hooks);

    assert.equal(trims.length, 0, `onDidTrim fired: ${JSON.stringify(trims)}`);
    const listed = await listedPaths(store, scene);
    assert.deepEqual(
      [...scene.seeded.map((item) => item.version.versionPath), trigger.versionPath].filter((path) => !listed.has(path)),
      [],
      'versions were removed with no limit',
    );
  });
});

describe('storage limits: the default maxVersionsPerFile', function () {
  // 101 saves into a month archive, each followed by the file's retention.
  this.timeout(120000);
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;

  before(async () => {
    ({ store, hooks } = await hooksFixture());
  });

  afterEach(async () => {
    try {
      // The size check the first save in the temp root scheduled must end before clean-up removes the root.
      await untilSizeChecked(hooks);
    } finally {
      await cleanup.run();
    }
  });

  it('keeps 100 versions of a file and drops the oldest at its 101st version, saved through the store with the default maxVersionsPerFile', async () => {
    const inspected = workspace.getConfiguration(CONFIG_SECTION).inspect('maxVersionsPerFile');
    assert.deepEqual(
      [inspected?.globalValue, inspected?.workspaceValue, inspected?.workspaceFolderValue],
      [undefined, undefined, undefined],
      'setup: maxVersionsPerFile is set, so its default is not what applies',
    );
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    await writeToTempFolder(cleanup, store, hooks, 'version-limit');
    const source = commandFile(cleanup, store, 'alpha', uniqueName('version-limit', '.txt'), 'on disk\n');
    // A second apart, all in the past, so every version has its own name.
    const start = Math.floor(Date.now() / 1000) * 1000;
    const saved: Version[] = [];
    const save = async (index: number): Promise<void> => {
      const content = new TextEncoder().encode(`version ${index}\n`);
      const outcome = await store.saveVersion(source, { kind: 'save', content, time: start - (200 - index) * 1000, force: true });
      assert.ok(outcome.saved, `setup: version ${index} was not saved`);
      saved.push(outcome.version);
    };
    for (let index = 0; index < 100; index++) {
      await save(index);
    }
    assert.equal((await store.listVersions(source)).length, 100, 'setup: the first 100 versions are not all kept');

    await save(100);

    const listed = (await store.listVersions(source)).map((version) => version.versionPath);
    assert.equal(listed.length, 100, `${listed.length} versions are kept`);
    assert.ok(!listed.includes(saved[0]?.versionPath ?? ''), 'the oldest version is still there');
    assert.deepEqual(new Set(listed), new Set(saved.slice(1).map((version) => version.versionPath)), 'the kept versions are not the newest 100');
  });
});
