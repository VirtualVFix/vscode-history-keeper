// The version commands on versions kept in a month's archive: Compare with Current Version shows the archived text,
// Restore Version and Restore Deleted File write the archived bytes, Delete Version leaves no trace of the bytes in the
// archive file, and Restore takes exactly the version picked when a plain version file has the same name.
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, Uri, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, type UiCall } from '../hooks/helpers';
import { assertArchived, rawFileHolds } from '../storage/archiveHelpers';
import {
  addVersionBytes,
  addVersions,
  assertSameUri,
  commandFile,
  commandFileBytes,
  fileTarget,
  hex,
  stubConfirm,
  stubPick,
  TEST_LOCALE,
  uniqueName,
  versionTarget,
  waitForDiff,
} from './helpers';

const CURRENT = 'current café\n';
const FIRST = 'first π ≈ 3.14 ✓\n';
const SECOND = 'second\n';
/** What the version in the archive holds when a plain version file has the same name. */
const ARCHIVED_TEXT = 'kept in the archive ✓\n';
/** What the plain version file with the same name as an archived version holds. */
const PLAIN_TEXT = 'kept as a plain file ✓\n';

describe('commands on archived versions', () => {
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;
  let messages: UiCall[];

  beforeEach(async () => {
    ({ store, hooks } = await hooksFixture());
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

  /** A file in `alpha/commands` holding `CURRENT`, with versions `FIRST` (older) and `SECOND`, both in a month's archive. */
  async function fileWithArchivedVersions(prefix: string): Promise<{ path: string; older: Version; newer: Version }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), CURRENT);
    const [older, newer] = await addVersions(store, path, [FIRST, SECOND]);
    assert.ok(older && newer);
    assertArchived(older, 'setup: the older version');
    assertArchived(newer, 'setup: the newer version');
    return { path, older, newer };
  }

  /**
   * A file in `alpha/commands` holding `CURRENT` with a version saved through the store, in a month's archive, holding
   * `ARCHIVED_TEXT`, and a plain version file of the same name in the file's version folder holding `PLAIN_TEXT`,
   * written with Node as an earlier session or another tool leaves one. The store lists both.
   */
  async function plainAndArchivedTwins(prefix: string): Promise<{ path: string; archived: Version; plain: Version }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), CURRENT);
    const [archived] = await addVersions(store, path, [ARCHIVED_TEXT]);
    assert.ok(archived);
    assertArchived(archived, 'setup: the version saved through the store');
    const plainPath = nodePath.join(store.locate(path).versionDir, nodePath.basename(archived.versionPath));
    fs.mkdirSync(nodePath.dirname(plainPath), { recursive: true });
    fs.writeFileSync(plainPath, PLAIN_TEXT);
    cleanup.defer(() => fs.rmSync(plainPath, { force: true }));
    const listed = await store.listVersions(path);
    const plain = listed.find((version) => version.versionPath === plainPath);
    assert.ok(plain, `setup: the plain version file is not listed: ${JSON.stringify(listed.map((version) => version.versionPath))}`);
    assert.ok(
      listed.some((version) => version.versionPath === archived.versionPath),
      'setup: the archived version is not listed next to the plain one',
    );
    assert.equal(plain.timestamp, archived.timestamp, 'setup: the two versions have different times');
    return { path, archived, plain };
  }

  /** Runs Restore Version... on `version`, answering Restore. */
  async function restore(version: Version): Promise<void> {
    stubConfirm(cleanup, hooks, true);
    await commands.executeCommand(COMMANDS.restore, versionTarget(version));
    await hooks.idle();
  }

  it('compares an archived version with the current file, showing the archived text on the left', async () => {
    const { path, older } = await fileWithArchivedVersions('archived-compare');

    await commands.executeCommand(COMMANDS.compareToCurrent, versionTarget(older));

    const diff = await waitForDiff();
    assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
    assertSameUri(diff.modified, Uri.file(path), 'right side');
    assert.equal((await workspace.openTextDocument(diff.original)).getText(), FIRST);
  });

  it('restores an archived version onto the disk with its bytes', async () => {
    const { path, older } = await fileWithArchivedVersions('archived-restore');

    await restore(older);

    assert.equal(hex(fs.readFileSync(path)), hex(new TextEncoder().encode(FIRST)));
  });

  it('recreates a deleted file from the archived version picked under Restore Deleted File', async () => {
    const { path, older } = await fileWithArchivedVersions('archived-deleted');
    fs.unlinkSync(path);
    stubConfirm(cleanup, hooks, true);
    const olderLabel = formatVersionTime(older.time, TEST_LOCALE);
    stubPick(cleanup, hooks, (items) => {
      const index = items.findIndex((item) => item.label === olderLabel);
      return index < 0 ? undefined : index;
    });

    await commands.executeCommand(COMMANDS.restoreDeleted, fileTarget(path, true));
    await hooks.idle();

    assert.ok(fs.existsSync(path), 'the file was not recreated');
    assert.equal(hex(fs.readFileSync(path)), hex(new TextEncoder().encode(FIRST)));
  });

  it('deletes an archived version so its bytes are gone from the archive file, and keeps the other version', async () => {
    // Random bytes don't deflate, so the archive stores them as they are and a scan of its raw bytes can find them.
    const doomed = new Uint8Array(randomBytes(4096));
    const kept = new Uint8Array(randomBytes(4096));
    const path = commandFileBytes(cleanup, store, 'alpha', uniqueName('archived-delete', '.bin'), kept);
    const [gone, stays] = await addVersionBytes(store, path, [doomed, kept]);
    assert.ok(gone && stays);
    const goneArchive = assertArchived(gone, 'setup: the version to delete').archivePath;
    const staysArchive = assertArchived(stays, 'setup: the version to keep').archivePath;
    assert.ok(rawFileHolds(goneArchive, doomed), "setup: the archive doesn't hold the version's bytes as they are, so a scan proves nothing");

    await commands.executeCommand(COMMANDS.deleteVersion, versionTarget(gone));
    await hooks.idle();

    assert.deepEqual(
      (await store.listVersions(path)).map((version) => version.versionPath),
      [stays.versionPath],
    );
    assert.equal(rawFileHolds(goneArchive, doomed), false, `the bytes of the deleted version are still in ${goneArchive}`);
    assert.ok(rawFileHolds(staysArchive, kept), `the bytes of the other version are gone from ${staysArchive}`);
    assert.equal(hex(await store.readVersion(stays)), hex(kept));
  });

  it('restores the archived version, not the plain version file of the same name with other bytes', async () => {
    const { path, archived } = await plainAndArchivedTwins('twins-archived');

    await restore(archived);

    assert.equal(fs.readFileSync(path, 'utf8'), ARCHIVED_TEXT);
  });

  it('restores the plain version file, not the archived version of the same name with other bytes', async () => {
    const { path, plain } = await plainAndArchivedTwins('twins-plain');

    await restore(plain);

    assert.equal(fs.readFileSync(path, 'utf8'), PLAIN_TEXT);
  });

  /**
   * Answers the first restore question Restore after running `change`, and returns the version paths of `path`, sorted,
   * as they were right after it: the history the answer was given for. Any later question is cancelled.
   */
  function answerRestoreAfter(path: string, change: () => Promise<void>): { listed: readonly string[] | undefined } {
    const atAnswer: { listed: readonly string[] | undefined } = { listed: undefined };
    let asked = 0;
    cleanup.ui(hooks, 'confirm', async () => {
      asked += 1;
      if (asked > 1) {
        return false;
      }
      await change();
      atAnswer.listed = (await store.listVersions(path)).map((version) => version.versionPath).sort();
      return true;
    });
    return atAnswer;
  }

  /** Asserts that Restore wrote neither the file nor a version after the answer, and said that nothing was restored. */
  async function assertNothingRestored(path: string, listedAtAnswer: readonly string[] | undefined): Promise<void> {
    assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'another revision was restored in place of the one picked');
    assert.ok(listedAtAnswer, 'setup: the restore question was not asked');
    assert.deepEqual(
      (await store.listVersions(path)).map((version) => version.versionPath).sort(),
      listedAtAnswer,
      'a version was written after the answer: Restore kept a safety version',
    );
    const warnings = messages.filter((call) => call.method === 'warn').map((call) => call.message);
    assert.equal(warnings.length, 1, `no single warning: ${JSON.stringify(messages)}`);
    assert.ok(warnings[0]?.endsWith(' Nothing was restored.'), `the warning doesn't end with "Nothing was restored.": ${warnings[0]}`);
  }

  it('HK-32: restores nothing and keeps no safety version when the archived version picked is gone and a plain version file has its time and name', async () => {
    const { path, archived, plain } = await plainAndArchivedTwins('twins-gone');
    // The archived version is deleted while the confirmation is open, as another window could do.
    const atAnswer = answerRestoreAfter(path, () => store.deleteVersions([archived]));

    await commands.executeCommand(COMMANDS.restore, versionTarget(archived));
    await hooks.idle();

    assert.deepEqual(atAnswer.listed, [plain.versionPath], 'setup: the plain version file is not the only version left at the answer');
    await assertNothingRestored(path, atAnswer.listed);
  });

  it('HK-32: restores nothing and keeps no safety version when the plain version file picked is gone and the archive holds another revision of its time and name', async () => {
    const { path, archived, plain } = await plainAndArchivedTwins('twins-plain-gone');
    // The plain version file is removed while the confirmation is open, as another tool could do.
    const atAnswer = answerRestoreAfter(path, () => {
      fs.rmSync(plain.versionPath);
      return Promise.resolve();
    });

    await commands.executeCommand(COMMANDS.restore, versionTarget(plain));
    await hooks.idle();

    assert.deepEqual(atAnswer.listed, [archived.versionPath], 'setup: the archived version is not the only version left at the answer');
    await assertNothingRestored(path, atAnswer.listed);
  });
});
