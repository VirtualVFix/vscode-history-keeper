// The compare and open commands: which diff they open, which side each version goes on, the title, and what they say
// when there is nothing to compare.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { commands, Uri, ViewColumn, window, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import { diffTitle, formatVersionTime } from '../../../src/core/rules/timeFormat';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { activeDiff, Cleanup, closeAllEditors, hooksFixture, recordMessages, sleep, waitFor, type UiCall } from '../hooks/helpers';
import {
  addVersions,
  assertSameUri,
  baseName,
  commandFile,
  itemText,
  stubPick,
  TEST_LOCALE,
  uniqueName,
  versionTarget,
  waitForActiveEditor,
  waitForDiff,
} from './helpers';

describe('compare commands', () => {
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

  /** A file in `alpha/commands` with two versions, oldest first. */
  async function fileWithTwoVersions(prefix: string): Promise<{ path: string; older: Version; newer: Version }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), 'current\n');
    const versions = await addVersions(store, path, ['first\n', 'second\n']);
    const [older, newer] = versions;
    assert.ok(older && newer);
    return { path, older, newer };
  }

  function infos(): string[] {
    return messages.filter((call) => call.method === 'info').map((call) => call.message);
  }

  function warnings(): string[] {
    return messages.filter((call) => call.method === 'warn').map((call) => call.message);
  }

  describe('Compare with Current Version', () => {
    it('opens a diff of a version row with the version on the left and the current file on the right', async () => {
      const { path, older } = await fileWithTwoVersions('current-row');

      await commands.executeCommand(COMMANDS.compareToCurrent, versionTarget(older));

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, Uri.file(path), 'right side');
    });

    it('titles the diff with the file name, the version time and Current', async () => {
      const { path, older } = await fileWithTwoVersions('current-title');

      await commands.executeCommand(COMMANDS.compareToCurrent, versionTarget(older));

      const diff = await waitForDiff();
      const fileName = baseName(path);
      assert.equal(diff.label, diffTitle({ fileName, sourcePath: path, time: older.time }, { fileName, sourcePath: path, current: true }, TEST_LOCALE));
    });

    it('compares the active history document with its file when run without an argument', async () => {
      const { path, older } = await fileWithTwoVersions('current-palette');
      await window.showTextDocument(historyUri(older.versionPath));

      await commands.executeCommand(COMMANDS.compareToCurrent);

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, Uri.file(path), 'right side');
    });

    it('compares the history document whose URI the editor title passes', async () => {
      const { path, older } = await fileWithTwoVersions('current-title-menu');

      await commands.executeCommand(COMMANDS.compareToCurrent, historyUri(older.versionPath));

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, Uri.file(path), 'right side');
    });

    it('opens the diff of a file whose name has spaces and non-ASCII letters', async () => {
      const path = commandFile(cleanup, store, 'alpha', uniqueName('café ünï côde'), 'current\n');
      const [version] = await addVersions(store, path, ['first\n']);
      assert.ok(version);

      await commands.executeCommand(COMMANDS.compareToCurrent, versionTarget(version));

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(version.versionPath), 'left side');
      assertSameUri(diff.modified, Uri.file(path), 'right side');
    });

    it('warns and opens no diff when the source file no longer exists', async () => {
      const { path, older } = await fileWithTwoVersions('current-gone');
      fs.unlinkSync(path);

      await commands.executeCommand(COMMANDS.compareToCurrent, versionTarget(older));
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(warnings().length, 1, `warnings: ${JSON.stringify(messages)}`);
      assert.match(warnings()[0] ?? '', /no longer exists/);
    });
  });

  describe('Compare with Previous Version', () => {
    it('compares the newest version with the one before it, the older on the left', async () => {
      const { older, newer } = await fileWithTwoVersions('previous');

      await commands.executeCommand(COMMANDS.compareToPrevious, versionTarget(newer));

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, historyUri(newer.versionPath), 'right side');
    });

    it('titles the diff with both version times, the older first', async () => {
      const { path, older, newer } = await fileWithTwoVersions('previous-title');

      await commands.executeCommand(COMMANDS.compareToPrevious, versionTarget(newer));

      const diff = await waitForDiff();
      const fileName = baseName(path);
      assert.equal(diff.label, diffTitle({ fileName, sourcePath: path, time: older.time }, { fileName, sourcePath: path, time: newer.time }, TEST_LOCALE));
    });

    it('says the oldest version has no previous one and opens no diff', async () => {
      const { older } = await fileWithTwoVersions('previous-oldest');

      await commands.executeCommand(COMMANDS.compareToPrevious, versionTarget(older));
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /oldest version/);
    });
  });

  describe('Compare Active File with Version...', () => {
    it("lists the active file's versions newest first, labelled with their times", async () => {
      const { path, older, newer } = await fileWithTwoVersions('active-list');
      await window.showTextDocument(Uri.file(path));
      const picks = stubPick(cleanup, hooks, () => undefined);

      await commands.executeCommand(COMMANDS.compareToActive);

      assert.equal(picks.length, 1, 'ui.pick was not called once');
      assert.deepEqual(
        picks[0]?.items.map((item) => item.label),
        [formatVersionTime(newer.time, TEST_LOCALE), formatVersionTime(older.time, TEST_LOCALE)],
      );
    });

    it('describes every version in the list', async () => {
      const { path } = await fileWithTwoVersions('active-describe');
      await window.showTextDocument(Uri.file(path));
      const picks = stubPick(cleanup, hooks, () => undefined);

      await commands.executeCommand(COMMANDS.compareToActive);

      assert.equal(picks.length, 1, 'ui.pick was not called once');
      for (const item of picks[0]?.items ?? []) {
        assert.ok(item.description !== undefined && item.description.trim() !== '', `item ${item.label} has no description`);
      }
    });

    it('opens a diff of the picked version on the left with the active file on the right', async () => {
      const { path, older } = await fileWithTwoVersions('active-pick');
      await window.showTextDocument(Uri.file(path));
      stubPick(cleanup, hooks, () => 1);

      await commands.executeCommand(COMMANDS.compareToActive);

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, Uri.file(path), 'right side');
    });

    it('opens no diff when the pick is dismissed', async () => {
      const { path } = await fileWithTwoVersions('active-escape');
      await window.showTextDocument(Uri.file(path));
      stubPick(cleanup, hooks, () => undefined);

      await commands.executeCommand(COMMANDS.compareToActive);
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.deepEqual(messages, []);
    });

    it('says the active file has no versions yet', async () => {
      const path = commandFile(cleanup, store, 'alpha', uniqueName('active-none'), 'current\n');
      await window.showTextDocument(Uri.file(path));
      const picks = stubPick(cleanup, hooks, () => 0);

      await commands.executeCommand(COMMANDS.compareToActive);
      await hooks.idle();

      assert.equal(picks.length, 0, 'ui.pick was called');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /has no versions yet/);
    });

    it('asks to open a file when no editor is active', async () => {
      const picks = stubPick(cleanup, hooks, () => 0);

      await commands.executeCommand(COMMANDS.compareToActive);
      await hooks.idle();

      assert.equal(picks.length, 0, 'ui.pick was called');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Open a file/);
    });
  });

  describe('Select for Compare and Compare with Selected', () => {
    it('asks to use Select for Compare first when no version is picked', async () => {
      const { older } = await fileWithTwoVersions('selected-none');
      hooks.clearSelectedForCompare();

      await commands.executeCommand(COMMANDS.compareWithSelected, versionTarget(older));
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Select for Compare first/);
    });

    it('remembers the version picked with Select for Compare', async () => {
      const { newer } = await fileWithTwoVersions('select');

      await commands.executeCommand(COMMANDS.selectForCompare, versionTarget(newer));

      assert.equal(hooks.selectedForCompare()?.versionPath, newer.versionPath);
    });

    it('compares the selected version with another one, the older on the left', async () => {
      const { older, newer } = await fileWithTwoVersions('with-selected');

      await commands.executeCommand(COMMANDS.selectForCompare, versionTarget(newer));
      await commands.executeCommand(COMMANDS.compareWithSelected, versionTarget(older));

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, historyUri(newer.versionPath), 'right side');
    });

    it('names both files in the title when two files with the same base name in different folders are compared', async () => {
      const name = uniqueName('index');
      const alphaPath = commandFile(cleanup, store, 'alpha', name, 'alpha now\n');
      const betaPath = commandFile(cleanup, store, 'beta', name, 'beta now\n');
      const [alphaVersion] = await addVersions(store, alphaPath, ['alpha 1\n'], 60_000);
      const [betaVersion] = await addVersions(store, betaPath, ['beta 1\n'], 30_000);
      assert.ok(alphaVersion && betaVersion);
      cleanup.defer(() => hooks.clearSelectedForCompare());

      await commands.executeCommand(COMMANDS.selectForCompare, versionTarget(alphaVersion));
      await commands.executeCommand(COMMANDS.compareWithSelected, versionTarget(betaVersion));

      const diff = await waitForDiff();
      const alphaTime = formatVersionTime(alphaVersion.time, TEST_LOCALE);
      const betaTime = formatVersionTime(betaVersion.time, TEST_LOCALE);
      assert.equal(diff.label, `${name} (${alphaTime}) ↔ ${name} (${betaTime})`);
    });

    it('forgets the version picked with Select for Compare when that version is deleted', async () => {
      const { newer } = await fileWithTwoVersions('select-deleted');
      cleanup.defer(() => hooks.clearSelectedForCompare());
      await commands.executeCommand(COMMANDS.selectForCompare, versionTarget(newer));
      assert.equal(hooks.selectedForCompare()?.versionPath, newer.versionPath, 'setup: the version was not picked');

      await commands.executeCommand(COMMANDS.deleteVersion, versionTarget(newer));
      await hooks.idle();

      await waitFor(() => hooks.selectedForCompare() === undefined, 'the pick to be forgotten', 4000);
    });

    it('keeps the version picked with Select for Compare when another version of the file is deleted', async () => {
      const { older, newer } = await fileWithTwoVersions('select-other-deleted');
      cleanup.defer(() => hooks.clearSelectedForCompare());
      await commands.executeCommand(COMMANDS.selectForCompare, versionTarget(newer));

      await commands.executeCommand(COMMANDS.deleteVersion, versionTarget(older));
      await hooks.idle();
      // The pick is checked after the store's change event, which nothing tracks: give it time to run.
      await sleep(500);

      assert.equal(hooks.selectedForCompare()?.versionPath, newer.versionPath);
    });
  });

  describe('Compare Selected Versions', () => {
    it('compares the two versions selected in the History view when run from the palette', async () => {
      const { path, older, newer } = await fileWithTwoVersions('selected-palette');
      hooks.overrideSelection([newer, older]);
      cleanup.defer(() => hooks.overrideSelection(undefined));

      await commands.executeCommand(COMMANDS.compareSelected);

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, historyUri(newer.versionPath), 'right side');
      const olderTime = formatVersionTime(older.time, TEST_LOCALE);
      const newerTime = formatVersionTime(newer.time, TEST_LOCALE);
      assert.equal(diff.label, `${baseName(path)} (${olderTime}) ↔ (${newerTime})`);
    });

    it('asks for two versions when one version is selected in the History view and it runs from the palette', async () => {
      const { older } = await fileWithTwoVersions('selected-palette-one');
      hooks.overrideSelection([older]);
      cleanup.defer(() => hooks.overrideSelection(undefined));

      await commands.executeCommand(COMMANDS.compareSelected);
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Select two versions/);
    });

    it('compares two selected rows with the older on the left', async () => {
      const { older, newer } = await fileWithTwoVersions('selected-two');

      await commands.executeCommand(COMMANDS.compareSelected, versionTarget(newer), [versionTarget(newer), versionTarget(older)]);

      const diff = await waitForDiff();
      assertSameUri(diff.original, historyUri(older.versionPath), 'left side');
      assertSameUri(diff.modified, historyUri(newer.versionPath), 'right side');
    });

    it('asks for two versions when only one row is selected', async () => {
      const { older } = await fileWithTwoVersions('selected-one');

      await commands.executeCommand(COMMANDS.compareSelected, versionTarget(older), [versionTarget(older)]);
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Select two versions/);
    });

    it('asks for two versions when three rows are selected', async () => {
      const path = commandFile(cleanup, store, 'alpha', uniqueName('selected-three'), 'current\n');
      const versions = await addVersions(store, path, ['first\n', 'second\n', 'third\n']);
      const targets = versions.map(versionTarget);

      await commands.executeCommand(COMMANDS.compareSelected, targets[0], targets);
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Select two versions/);
    });

    it('asks for two versions when run from the palette with nothing selected in the view', async () => {
      await commands.executeCommand(COMMANDS.compareSelected);
      await hooks.idle();

      assert.equal(activeDiff(), undefined, 'a diff opened');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Select two versions/);
    });
  });

  describe('Show All Versions...', () => {
    /** A file with two versions in alpha and one with one version in beta, all at different times. */
    async function filesInBothProjects(): Promise<{ alphaPath: string; betaPath: string; alphaVersions: Version[]; betaVersions: Version[] }> {
      const alphaPath = commandFile(cleanup, store, 'alpha', uniqueName('show-all-alpha'), 'alpha now\n');
      const betaPath = commandFile(cleanup, store, 'beta', uniqueName('show-all-beta'), 'beta now\n');
      const alphaVersions = await addVersions(store, alphaPath, ['alpha 1\n', 'alpha 2\n'], 40_000);
      const betaVersions = await addVersions(store, betaPath, ['beta 1\n'], 25_000);
      return { alphaPath, betaPath, alphaVersions, betaVersions };
    }

    it('lists every version of files in both projects', async () => {
      const { alphaPath, betaPath, alphaVersions, betaVersions } = await filesInBothProjects();
      const picks = stubPick(cleanup, hooks, () => undefined);

      await commands.executeCommand(COMMANDS.showAll);

      assert.equal(picks.length, 1, 'ui.pick was not called once');
      const texts = (picks[0]?.items ?? []).map(itemText);
      const expected = [
        ...alphaVersions.map((version) => ({ name: baseName(alphaPath), version })),
        ...betaVersions.map((version) => ({ name: baseName(betaPath), version })),
      ];
      for (const { name, version } of expected) {
        const time = formatVersionTime(version.time, TEST_LOCALE);
        assert.ok(
          texts.some((text) => text.includes(name) && text.includes(time)),
          `no item names ${name} at ${time}; items: ${JSON.stringify(texts)}`,
        );
      }
    });

    it('opens the picked version as a history document', async () => {
      const { alphaPath, alphaVersions } = await filesInBothProjects();
      const wanted = alphaVersions[1];
      assert.ok(wanted);
      const time = formatVersionTime(wanted.time, TEST_LOCALE);
      stubPick(cleanup, hooks, (items) => {
        const index = items.findIndex((item) => itemText(item).includes(baseName(alphaPath)) && itemText(item).includes(time));
        return index < 0 ? undefined : index;
      });

      await commands.executeCommand(COMMANDS.showAll);

      await waitForActiveEditor(historyUri(wanted.versionPath));
    });
  });

  describe('Show Current Version', () => {
    it('opens the source file of the active history document', async () => {
      const { path, older } = await fileWithTwoVersions('show-current');
      await window.showTextDocument(historyUri(older.versionPath));

      await commands.executeCommand(COMMANDS.showCurrent);

      await waitForActiveEditor(Uri.file(path));
    });

    it('warns when the source file of the history document no longer exists', async () => {
      const { path, older } = await fileWithTwoVersions('show-current-gone');
      await window.showTextDocument(historyUri(older.versionPath));
      fs.unlinkSync(path);

      await commands.executeCommand(COMMANDS.showCurrent);
      await hooks.idle();

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(warnings()[0] ?? '', /no longer exists/);
      assert.ok(
        !workspace.textDocuments.some((document) => document.uri.scheme === 'file' && document.uri.fsPath === path),
        'the missing source file was opened',
      );
    });
  });

  describe('Open and Open to the Side', () => {
    it('opens a version row as its history document', async () => {
      const { older } = await fileWithTwoVersions('open');

      await commands.executeCommand(COMMANDS.open, versionTarget(older));

      await waitForActiveEditor(historyUri(older.versionPath));
    });

    it('opens a version row to the side, in the second column', async () => {
      const { path, older } = await fileWithTwoVersions('open-side');
      await window.showTextDocument(Uri.file(path), { viewColumn: ViewColumn.One });

      await commands.executeCommand(COMMANDS.openToSide, versionTarget(older));

      await waitForActiveEditor(historyUri(older.versionPath));
      assert.equal(window.activeTextEditor?.viewColumn, ViewColumn.Two);
    });
  });
});
