// Restore Version writes the revision the user confirmed, or nothing (HK-32). Before the question Restore knows which
// version it asks about: its storage root, its archive part and entry or its plain path, its size and CRC-32. When that
// version changes or goes away while the question is open, Restore writes neither the file nor a safety version, even
// when another revision with the same time and name is still there: in another part of the month, in the archive while
// the picked one was plain, or at the same path. A checkpoint the sweep moved into its month's archive with the same
// bytes is still the version the user picked, and is restored from there. Each test writes in folder mode in a temp
// storage folder of its own, so the only archives and parts are the ones the test made. The question is answered
// through the hooks' `ui.confirm` seam, and the change "during the question" runs inside that answer.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, extensions } from 'vscode';
import { COMMANDS, EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi, HistoryStore, SaveOutcome } from '../../../src/contracts';
import { archiveFileName, parseArchiveFileName } from '../../../src/core/archive/names';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, type UiCall } from '../hooks/helpers';
import { assertArchived, untilStoreIdle } from '../storage/archiveHelpers';
import { allGone, archivedPathOf, dateFiles, writeAgentCheckpoint, writeArchive } from '../storage/intakeHelpers';
import {
  addVersions,
  baseName,
  commandFile,
  minutesAgo,
  tempFolder,
  TEST_LOCALE,
  uniqueName,
  versionFileName,
  versionTarget,
  writeToTempFolder,
  type ConfirmCall,
} from './helpers';

const CURRENT = 'current café\n';
/** The bytes of the version the user picks. */
const PICKED_TEXT = 'picked π ≈ 3.14 ✓\n';
/** Another revision with the picked version's time and name: other bytes, another size. */
const OTHER_TEXT = 'another revision of the same second, not the one picked ✓✓\n';
/** What an agent's checkpoint holds. */
const CHECKPOINT_TEXT = 'agent checkpoint ✓\n';
const NOTE = 'Before the restore';

/** What a run of Restore saw at its question: the calls, and the file's history right after the change made during it. */
interface QuestionRun<T> {
  readonly confirms: ConfirmCall[];
  /** The version paths of the file, sorted, listed right after `change` ran. Undefined when no question came. */
  listed: readonly string[] | undefined;
  /** What `change` returned. Undefined when no question came. */
  changed: T | undefined;
}

/** `YYYY-MM` of `time` in local time, as the store files a version of that time. */
function monthAt(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

describe('Restore Version... restores the revision it asked about, or nothing (HK-32)', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;
  let api: HistoryKeeperApi;
  let messages: UiCall[];

  beforeEach(async () => {
    ({ store, hooks } = await hooksFixture());
    const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
    assert.ok(extension);
    api = await extension.activate();
    await closeAllEditors();
    await cleanup.setting('dateLocale', TEST_LOCALE);
    // Node writes in these tests must not turn into `disk` versions.
    await cleanup.setting('captureExternalChanges', 'off');
    messages = recordMessages(cleanup, hooks);
  });

  afterEach(async () => {
    try {
      await closeAllEditors();
      await hooks.idle();
    } finally {
      await cleanup.run();
    }
  });

  function warnings(): string[] {
    return messages.filter((call) => call.method === 'warn').map((call) => call.message);
  }

  /** The version paths of `path`, sorted. */
  async function versionPaths(path: string): Promise<string[]> {
    return (await store.listVersions(path)).map((version) => version.versionPath).sort();
  }

  /**
   * Makes the store write in folder mode in a new temp folder until clean-up, and waits for the store's background work
   * there before it switches back. Call it before the test's file is made, so clean-up deletes the file's history first.
   */
  async function storeInTempFolder(prefix: string): Promise<void> {
    await writeToTempFolder(cleanup, store, hooks, prefix);
    cleanup.defer(() => untilStoreIdle(api));
  }

  /**
   * Makes the store write in folder mode in `<temp>/history-<month>.zip/storage` until clean-up: a folder above every
   * storage root is named like the archive of `month`, as a project kept under such a folder would have one above its
   * `.history`. The folder is a folder, so every version under it that isn't in a real archive file is plain.
   */
  async function storeUnderArchiveNamedFolder(prefix: string, month: string): Promise<string> {
    const archiveNamed = nodePath.join(tempFolder(cleanup, prefix), archiveFileName(month));
    const folder = nodePath.join(archiveNamed, 'storage');
    fs.mkdirSync(folder, { recursive: true });
    const before = { ...store.target };
    cleanup.defer(async () => {
      await store.applyStorageSettings(false, before);
      await hooks.idle();
    });
    await store.applyStorageSettings(false, { mode: 'folder', folder });
    assert.deepEqual({ ...store.target }, { mode: 'folder', folder }, 'setup: the store does not write under the archive-named folder');
    cleanup.defer(() => untilStoreIdle(api));
    return archiveNamed;
  }

  /**
   * Answers the first restore question Restore, after running `change` and listing the history of `path`; any later
   * question is cancelled, so a Restore that kept asking can't hang the test.
   */
  function answerRestoreAfter<T>(path: string, change: () => Promise<T>): QuestionRun<T> {
    const run: QuestionRun<T> = { confirms: [], listed: undefined, changed: undefined };
    cleanup.ui(hooks, 'confirm', async (message: string, detail: string | undefined, action: string) => {
      run.confirms.push({ message, detail, action });
      if (run.confirms.length > 1) {
        return false;
      }
      run.changed = await change();
      run.listed = await versionPaths(path);
      return true;
    });
    return run;
  }

  /** Runs Restore Version... on `version` and waits for it. */
  async function restore(version: Version): Promise<void> {
    await commands.executeCommand(COMMANDS.restore, versionTarget(version));
    await hooks.idle();
  }

  /** Asserts that Restore wrote nothing: the file still holds `CURRENT`, the history is as it was at the answer, and one warning says so. */
  async function assertNothingRestored<T>(path: string, run: QuestionRun<T>): Promise<void> {
    assert.equal(run.confirms.length, 1, `the restore question was not asked once: ${JSON.stringify(run.confirms)}`);
    assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'the file was written with another revision than the one confirmed');
    assert.deepEqual(await versionPaths(path), run.listed, 'a version was written after the answer: Restore kept a safety version');
    assert.deepEqual(
      messages.filter((call) => call.method === 'error'),
      [],
      'Restore failed',
    );
    assert.equal(warnings().length, 1, `no single warning: ${JSON.stringify(messages)}`);
    const warning = warnings()[0] ?? '';
    assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
    assert.ok(warning.endsWith(' Nothing was restored.'), `the warning doesn't end with "Nothing was restored.": ${warning}`);
  }

  it('HK-32: restores nothing and keeps no safety version when the picked archived version goes during the question and another part of its month holds a different revision of its name', async () => {
    await storeInTempFolder('hk32-parts');
    const path = commandFile(cleanup, store, 'alpha', uniqueName('hk32-parts'), CURRENT);
    const [picked] = await addVersions(store, path, [PICKED_TEXT]);
    assert.ok(picked);
    const { archivePath, entryName } = assertArchived(picked, 'setup: the picked version');
    const part = parseArchiveFileName(nodePath.basename(archivePath));
    assert.ok(part, `setup: ${archivePath} is not named like a month's archive`);
    // The next part of the same month holds the same entry name with other bytes, as a second window's save can leave it.
    const otherPart = nodePath.join(nodePath.dirname(archivePath), archiveFileName(part.month, part.part + 1));
    await writeArchive(otherPart, { [entryName]: OTHER_TEXT });
    const otherPath = nodePath.join(otherPart, ...entryName.split('/'));
    assert.deepEqual(await versionPaths(path), [picked.versionPath, otherPath].sort(), 'setup: the store does not list both revisions');
    const run = answerRestoreAfter(path, () => store.deleteVersions([picked]));

    await restore(picked);

    assert.deepEqual(run.listed, [otherPath], "setup: the other part's revision is not the only version left at the answer");
    await assertNothingRestored(path, run);
  });

  it("HK-32: restores nothing and keeps no safety version when the picked plain version goes during the question and the archive holds a different revision of its name, with a folder above the storage root named like that month's archive", async () => {
    const time = minutesAgo(2);
    const archiveNamed = await storeUnderArchiveNamedFolder('hk32-archive-named', monthAt(time));
    const path = commandFile(cleanup, store, 'alpha', uniqueName('hk32-archive-named'), CURRENT);
    const saved = await store.saveVersion(path, { kind: 'save', content: new TextEncoder().encode(OTHER_TEXT), time, force: true });
    assert.ok(saved.saved, 'setup: the archived revision was not saved');
    const archived = saved.version;
    assertArchived(archived, 'setup: the revision saved through the store');
    const { storageRoot, versionDir } = store.locate(path);
    assert.ok(storageRoot.startsWith(archiveNamed + nodePath.sep), `setup: the storage root ${storageRoot} is not under ${archiveNamed}`);
    // A plain version file of the same name with other bytes, as an earlier session or another tool leaves one.
    const plainPath = nodePath.join(versionDir, nodePath.basename(archived.versionPath));
    fs.mkdirSync(nodePath.dirname(plainPath), { recursive: true });
    fs.writeFileSync(plainPath, PICKED_TEXT);
    const picked = (await store.listVersions(path)).find((version) => version.versionPath === plainPath);
    assert.ok(picked, `setup: the plain version file is not listed: ${JSON.stringify(await versionPaths(path))}`);
    const run = answerRestoreAfter(path, () => {
      fs.rmSync(plainPath);
      return Promise.resolve();
    });

    await restore(picked);

    assert.deepEqual(run.listed, [archived.versionPath], 'setup: the archived revision is not the only version left at the answer');
    await assertNothingRestored(path, run);
  });

  it("HK-32: restores a plain agent checkpoint that the sweep moved into its month's archive with the same bytes during the question", async () => {
    await storeInTempFolder('hk32-swept');
    const path = commandFile(cleanup, store, 'alpha', uniqueName('hk32-swept'), CURRENT);
    // The first version makes the storage root the sweep works in.
    await addVersions(store, path, [PICKED_TEXT]);
    await untilStoreIdle(api);
    const { name, ext } = nodePath.parse(path);
    const { storageRoot, versionDir } = store.locate(path);
    const plainPath = nodePath.join(versionDir, versionFileName(name, ext, minutesAgo(2)));
    const written = writeAgentCheckpoint(plainPath, CHECKPOINT_TEXT, NOTE);
    // Dated ahead, so the files stay busy and the sweep takes the checkpoint only when the test lets it, during the question.
    dateFiles(written, 30);
    const picked = (await store.listVersions(path)).find((version) => version.versionPath === plainPath);
    assert.ok(picked, `setup: the plain checkpoint is not listed: ${JSON.stringify(await versionPaths(path))}`);
    const archivedPath = archivedPathOf(storageRoot, plainPath);
    const run = answerRestoreAfter(path, async () => {
      dateFiles(written, -10);
      await store.sweep();
      return allGone(written);
    });

    await restore(picked);

    assert.equal(run.changed, true, 'setup: the sweep did not take the plain checkpoint during the question');
    assert.ok(run.listed?.includes(archivedPath), `setup: the swept checkpoint is not listed at ${archivedPath}: ${JSON.stringify(run.listed)}`);
    assert.equal(fs.readFileSync(path, 'utf8'), CHECKPOINT_TEXT, 'the checkpoint the sweep moved was not restored');
    assert.deepEqual(warnings(), [], 'Restore warned');
  });

  it('HK-32: restores nothing and keeps no safety version when a different revision of the same second replaces the picked version at its path during the question', async () => {
    await storeInTempFolder('hk32-same-second');
    const path = commandFile(cleanup, store, 'alpha', uniqueName('hk32-same-second'), CURRENT);
    const [picked] = await addVersions(store, path, [PICKED_TEXT]);
    assert.ok(picked);
    // A save of the same second, as another window makes it: the store replaces the version of that timestamp.
    const run = answerRestoreAfter(
      path,
      (): Promise<SaveOutcome> => store.saveVersion(path, { kind: 'save', content: new TextEncoder().encode(OTHER_TEXT), time: picked.time, force: true }),
    );

    await restore(picked);

    const replacement = run.changed;
    assert.ok(replacement?.saved, 'setup: the revision of the same second was not saved');
    assert.equal(replacement.version.versionPath, picked.versionPath, 'setup: the revision of the same second is not at the picked path');
    assert.equal(new TextDecoder().decode(await store.readVersion(replacement.version)), OTHER_TEXT, 'setup: the picked path does not hold the other revision');
    await assertNothingRestored(path, run);
  });
});
