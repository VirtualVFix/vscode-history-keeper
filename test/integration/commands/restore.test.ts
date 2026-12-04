// Restore Version and Restore Deleted File: they ask first, keep a safety version, replace the text in one undoable
// edit or write a closed file on disk, and bring back a deleted file at its path. An open notebook must be saved first.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { commands, Range, Uri, window, workspace, type TextDocument } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, versionText, waitFor, type UiCall } from '../hooks/helpers';
import { fixtureText } from '../hooks/scenario';
import {
  addVersions,
  baseName,
  commandFile,
  fileTarget,
  itemText,
  makeNotebookDirty,
  showNotebook,
  stubConfirm,
  stubPick,
  stubTooLarge,
  TEST_LOCALE,
  uniqueName,
  versionTarget,
} from './helpers';

const CURRENT = 'current café\n';
const FIRST = 'first π ≈ 3.14\n';
const SECOND = 'second\n';

describe('restore commands', () => {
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

  /** A file in `alpha/commands` holding `CURRENT`, with versions `FIRST` (older) and `SECOND`. */
  async function fileWithVersions(prefix: string): Promise<{ path: string; older: Version; newer: Version }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), CURRENT);
    const [older, newer] = await addVersions(store, path, [FIRST, SECOND]);
    assert.ok(older && newer);
    return { path, older, newer };
  }

  /** The same file, open in the active editor. */
  async function openFileWithVersions(prefix: string): Promise<{ path: string; older: Version; document: TextDocument }> {
    const { path, older } = await fileWithVersions(prefix);
    const document = await workspace.openTextDocument(Uri.file(path));
    await window.showTextDocument(document);
    return { path, older, document };
  }

  async function beforeRestoreVersions(path: string): Promise<Version[]> {
    return (await store.listVersions(path)).filter((version) => version.kind === 'beforeRestore');
  }

  function infos(): string[] {
    return messages.filter((call) => call.method === 'info').map((call) => call.message);
  }

  function warnings(): string[] {
    return messages.filter((call) => call.method === 'warn').map((call) => call.message);
  }

  describe('Restore Version...', () => {
    it('asks first, naming the file and the time of the version', async () => {
      const { path, older } = await openFileWithVersions('restore-ask');
      const confirms = stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(confirms.length, 1, 'ui.confirm was not called once');
      const message = confirms[0]?.message ?? '';
      assert.match(message, /Restore .* to the version from/);
      assert.ok(message.includes(baseName(path)), `the question doesn't name the file: ${message}`);
      assert.ok(message.includes(formatVersionTime(older.time, TEST_LOCALE)), `the question doesn't name the version time: ${message}`);
    });

    it('replaces the text of an open document with the version and saves it', async () => {
      const { path, older, document } = await openFileWithVersions('restore-open');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(document.getText(), FIRST);
      assert.equal(document.isDirty, false, 'the document is left unsaved');
      assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
    });

    it('keeps the text of an open document as a beforeRestore version first', async () => {
      const { path, older } = await openFileWithVersions('restore-open-safety');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      const safety = await beforeRestoreVersions(path);
      assert.equal(safety.length, 1, 'no single beforeRestore version');
      const [kept] = safety;
      assert.ok(kept);
      assert.equal(await versionText(store, kept), CURRENT);
    });

    it('keeps the unsaved text of a dirty document as the beforeRestore version', async () => {
      const { path, older, document } = await openFileWithVersions('restore-dirty');
      const editor = window.activeTextEditor;
      assert.ok(editor);
      const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
      assert.ok(await editor.edit((builder) => builder.replace(whole, 'unsaved edit\n')), 'setup: edit failed');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      const [kept] = await beforeRestoreVersions(path);
      assert.ok(kept, 'no beforeRestore version');
      assert.equal(await versionText(store, kept), 'unsaved edit\n');
    });

    it('brings the old text back with undo after restoring an open document', async () => {
      const { older, document } = await openFileWithVersions('restore-undo');
      stubConfirm(cleanup, hooks, true);
      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();
      assert.equal(document.getText(), FIRST, 'setup: restore did not replace the text');

      await window.showTextDocument(document);
      await commands.executeCommand('undo');

      await waitFor(() => document.getText() === CURRENT, 'undo to bring back the old text', 4000);
    });

    it('changes nothing and adds no version when the question is cancelled', async () => {
      const { path, older, document } = await openFileWithVersions('restore-cancel');
      const before = await store.listVersions(path);
      stubConfirm(cleanup, hooks, false);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(document.getText(), CURRENT);
      assert.equal(document.isDirty, false);
      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
      assert.deepEqual(
        (await store.listVersions(path)).map((version) => version.versionPath),
        before.map((version) => version.versionPath),
      );
    });

    it('writes the version to disk when the file is not open', async () => {
      const { path, older } = await fileWithVersions('restore-closed');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
    });

    it('keeps the old content of a file that is not open as a beforeRestore version', async () => {
      const { path, older } = await fileWithVersions('restore-closed-safety');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      const [kept] = await beforeRestoreVersions(path);
      assert.ok(kept, 'no beforeRestore version');
      assert.equal(await versionText(store, kept), CURRENT);
    });

    it('restores the active history document when run without an argument', async () => {
      const { path, older } = await fileWithVersions('restore-palette');
      await window.showTextDocument(historyUri(older.versionPath));
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore);
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
    });

    it('restores the version whose history URI the editor title passes', async () => {
      const { path, older } = await fileWithVersions('restore-title-menu');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, historyUri(older.versionPath));
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
    });
  });

  describe('Restore Version... when the safety version cannot be kept', () => {
    it('warns that nothing was restored', async () => {
      const { path, older } = await openFileWithVersions('restore-too-large-warn');
      stubTooLarge(cleanup, store, 'beforeRestore');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      const warning = warnings()[0] ?? '';
      assert.ok(warning.endsWith(' Nothing was restored.'), `the warning doesn't end with "Nothing was restored.": ${warning}`);
      assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
    });

    it('leaves the open document and the file on disk as they were', async () => {
      const { path, older, document } = await openFileWithVersions('restore-too-large-open');
      stubTooLarge(cleanup, store, 'beforeRestore');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(document.getText(), CURRENT);
      assert.equal(document.isDirty, false, 'the document was changed');
      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
    });

    it('leaves a file that is not open as it was', async () => {
      const { path, older } = await fileWithVersions('restore-too-large-closed');
      stubTooLarge(cleanup, store, 'beforeRestore');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
    });
  });

  describe('Restore Version... of a notebook', () => {
    /** The fixture notebook with its one cell printing `text`. */
    function notebookJson(text: string): string {
      const json = fixtureText('alpha', 'notebook.ipynb');
      assert.ok(json.includes('first cell'), 'setup: the fixture notebook changed');
      return json.replace('first cell', text);
    }

    /** A notebook in `alpha/commands` whose cell prints `now`, with one older version whose cell prints `restored`. */
    async function notebookWithVersion(prefix: string): Promise<{ path: string; version: Version; onDisk: string }> {
      const onDisk = notebookJson('now');
      const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix, '.ipynb'), onDisk);
      const [version] = await addVersions(store, path, [notebookJson('restored')]);
      assert.ok(version);
      return { path, version, onDisk };
    }

    /** The text of every cell of the open notebook at `path`. */
    function cellTexts(path: string): string[] {
      const notebook = workspace.notebookDocuments.find((candidate) => candidate.uri.scheme === 'file' && candidate.uri.fsPath === path);
      return notebook === undefined ? [] : notebook.getCells().map((cell) => cell.document.getText());
    }

    it('warns to save first when the notebook has unsaved changes', async () => {
      const { path, version } = await notebookWithVersion('restore-notebook-dirty-warn');
      await makeNotebookDirty(await showNotebook(path));
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(version));
      await hooks.idle();

      assert.deepEqual(warnings(), [`${baseName(path)} has unsaved changes. Save it, then restore.`], `messages: ${JSON.stringify(messages)}`);
    });

    it('leaves the file on disk and the history alone when the notebook has unsaved changes', async () => {
      const { path, version, onDisk } = await notebookWithVersion('restore-notebook-dirty-file');
      await makeNotebookDirty(await showNotebook(path));
      const before = await store.listVersions(path);
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(version));
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), onDisk);
      assert.deepEqual(
        (await store.listVersions(path)).map((kept) => kept.versionPath),
        before.map((kept) => kept.versionPath),
        'a version was added',
      );
    });

    it('writes the version to disk when the notebook is open without unsaved changes', async () => {
      const { path, version } = await notebookWithVersion('restore-notebook-clean-file');
      await showNotebook(path);
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(version));
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), notebookJson('restored'));
    });

    it('shows the restored cells in the open notebook', async () => {
      const { path, version } = await notebookWithVersion('restore-notebook-clean-cells');
      await showNotebook(path);
      assert.ok(cellTexts(path).some((text) => text.includes('now')), 'setup: the notebook does not show its cell');
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(version));
      await hooks.idle();

      await waitFor(
        () => cellTexts(path).some((text) => text.includes('restored')) && !cellTexts(path).some((text) => text.includes('now')),
        'the open notebook to show the restored cell',
        8000,
      );
    });

    it('keeps the notebook as it is on disk as a beforeRestore version', async () => {
      const { path, version, onDisk } = await notebookWithVersion('restore-notebook-clean-safety');
      await showNotebook(path);
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.restore, versionTarget(version));
      await hooks.idle();

      const safety = await beforeRestoreVersions(path);
      assert.equal(safety.length, 1, 'no single beforeRestore version');
      const [kept] = safety;
      assert.ok(kept);
      assert.equal(await versionText(store, kept), onDisk);
    });
  });

  describe('Restore Deleted File...', () => {
    /** A file with versions `FIRST` and `SECOND`, then deleted from disk. */
    async function deletedFile(prefix: string): Promise<{ path: string; older: Version; newer: Version }> {
      const file = await fileWithVersions(prefix);
      fs.unlinkSync(file.path);
      return file;
    }

    it('recreates a deleted file of a file row from the picked version', async () => {
      const { path, older } = await deletedFile('deleted-row');
      stubConfirm(cleanup, hooks, true);
      const olderLabel = formatVersionTime(older.time, TEST_LOCALE);
      stubPick(cleanup, hooks, (items) => {
        const index = items.findIndex((item) => item.label === olderLabel);
        return index < 0 ? undefined : index;
      });

      await commands.executeCommand(COMMANDS.restoreDeleted, fileTarget(path, true));
      await hooks.idle();

      assert.ok(fs.existsSync(path), 'the file was not recreated');
      assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
    });

    it('asks for the deleted file, then the version, when run from the palette', async () => {
      const { path } = await deletedFile('deleted-palette');
      stubConfirm(cleanup, hooks, true);
      const picks = stubPick(cleanup, hooks, (items, call) => {
        if (call === 0) {
          const index = items.findIndex((item) => itemText(item).includes(baseName(path)));
          return index < 0 ? undefined : index;
        }
        return call === 1 ? 0 : undefined;
      });

      await commands.executeCommand(COMMANDS.restoreDeleted);
      await hooks.idle();

      assert.equal(picks.length, 2, `ui.pick was called ${picks.length} times`);
      assert.ok(
        picks[0]?.items.some((item) => itemText(item).includes(baseName(path))),
        'the first pick does not list the deleted file',
      );
      assert.equal(fs.readFileSync(path, 'utf8'), SECOND);
    });

    it('leaves the file deleted when the version pick is dismissed', async () => {
      const { path } = await deletedFile('deleted-escape');
      stubConfirm(cleanup, hooks, true);
      stubPick(cleanup, hooks, () => undefined);

      await commands.executeCommand(COMMANDS.restoreDeleted, fileTarget(path, true));
      await hooks.idle();

      assert.equal(fs.existsSync(path), false, 'the file was recreated');
    });

    it('says there are no deleted files when every file with history exists', async () => {
      // The real store also sees the fixture's own `.history`, which has a deleted file: keep only existing files.
      const listFiles = store.listFiles.bind(store);
      cleanup.store(store, 'listFiles', async (project) => (await listFiles(project)).filter((file) => !file.deleted));
      await fileWithVersions('deleted-none');
      const picks = stubPick(cleanup, hooks, () => 0);

      await commands.executeCommand(COMMANDS.restoreDeleted);
      await hooks.idle();

      assert.equal(picks.length, 0, 'ui.pick was called');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /No deleted files/);
    });

    it('warns and leaves the file alone when it exists again', async () => {
      const { path } = await fileWithVersions('deleted-back');
      stubConfirm(cleanup, hooks, true);
      stubPick(cleanup, hooks, () => 0);

      await commands.executeCommand(COMMANDS.restoreDeleted, fileTarget(path, true));
      await hooks.idle();

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(warnings()[0] ?? '', /exists again/);
      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
    });
  });
});
