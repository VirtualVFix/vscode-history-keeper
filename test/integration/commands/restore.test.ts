// Restore Version and Restore Deleted File: they ask first, keep a safety version, replace the text in one undoable
// edit or write a closed file on disk, and bring back a deleted file at its path. An open notebook must be saved first.
// A file that comes back during Restore Deleted File and an edit made during the safety version are left alone, and a
// file that gets no history asks before anything is kept.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, Range, Uri, window, workspace, WorkspaceEdit, type TextDocument } from 'vscode';
import { COMMANDS, CONFIG_SECTION } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, projectPath, recordMessages, versionText, waitFor, type UiCall } from '../hooks/helpers';
import { fixtureText, recordAsk, type AskCall } from '../hooks/scenario';
import {
  addVersions,
  baseName,
  commandFile,
  fileTarget,
  gateSaveVersion,
  itemText,
  makeNotebookDirty,
  showNotebook,
  stubConfirm,
  stubPick,
  stubTooLarge,
  TEST_LOCALE,
  uniqueName,
  versionTarget,
  type ConfirmCall,
} from './helpers';

const CURRENT = 'current café\n';
const FIRST = 'first π ≈ 3.14\n';
const SECOND = 'second\n';
/** What another writer puts at the path of a deleted file while Restore Deleted File runs. */
const THEIRS = 'theirs, written by another tool ✓\n';
/** What the user types while the safety version is being written. */
const NEWER_EDIT = 'newer edit\n';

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

  describe('Restore Version... when the document changes while the safety version is written', () => {
    /**
     * Restores the older version of an open file while the store holds the safety version, and adds `NEWER_EDIT` to the
     * document before letting the safety version go on.
     */
    async function restoreWithEditDuringSafety(prefix: string): Promise<{ path: string; document: TextDocument }> {
      const { path, older, document } = await openFileWithVersions(prefix);
      stubConfirm(cleanup, hooks, true);
      const gate = gateSaveVersion(cleanup, store, 'beforeRestore');
      const running = commands.executeCommand(COMMANDS.restore, versionTarget(older));
      try {
        await gate.waitHeld();
        const edit = new WorkspaceEdit();
        edit.insert(document.uri, document.positionAt(document.getText().length), NEWER_EDIT);
        assert.ok(await workspace.applyEdit(edit), 'setup: the edit during the safety version failed');
      } finally {
        gate.release();
      }
      await running;
      await hooks.idle();
      return { path, document };
    }

    it('keeps an edit made while the safety version is written', async () => {
      const { document } = await restoreWithEditDuringSafety('restore-race-edit');

      assert.ok(document.getText().includes(NEWER_EDIT), `the newer edit was replaced: ${JSON.stringify(document.getText())}`);
    });

    it('leaves the file on disk as it was when the document changed during the safety version', async () => {
      const { path } = await restoreWithEditDuringSafety('restore-race-disk');

      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
    });

    it('warns that the file changed while Restore was running and nothing was restored', async () => {
      const { path } = await restoreWithEditDuringSafety('restore-race-warn');

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      const warning = warnings()[0] ?? '';
      assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
      assert.match(warning, /changed/);
      assert.match(warning, /Nothing was restored/);
    });

    it('leaves a file opened and edited while the safety version of the closed file is written', async () => {
      const { path, older } = await fileWithVersions('restore-race-opened');
      stubConfirm(cleanup, hooks, true);
      const gate = gateSaveVersion(cleanup, store, 'beforeRestore');
      const running = commands.executeCommand(COMMANDS.restore, versionTarget(older));
      let document: TextDocument | undefined;
      try {
        await gate.waitHeld();
        document = await workspace.openTextDocument(Uri.file(path));
        await window.showTextDocument(document);
        const edit = new WorkspaceEdit();
        edit.insert(document.uri, document.positionAt(document.getText().length), NEWER_EDIT);
        assert.ok(await workspace.applyEdit(edit), 'setup: the edit during the safety version failed');
      } finally {
        gate.release();
      }
      await running;
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
      assert.ok(document?.getText().includes(NEWER_EDIT), 'the edit is gone from the document');
      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(warnings()[0] ?? '', /changed/);
    });
  });

  describe('Restore Version... of a file that gets no history', () => {
    const WITHOUT_COPY = 'Restore Without a Copy';
    const KEEP_COPY = 'Restore and Keep a Copy';

    /** Adds a glob matching only `path` to `historyKeeper.exclude`, keeping the patterns already there. */
    async function exclude(path: string): Promise<void> {
      const current = workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? [];
      await cleanup.setting('exclude', [...current, `**/${baseName(path)}`]);
    }

    /** The question Restore must ask about `path`, excluded for `reason`, and its version `version`. */
    function expectedQuestion(path: string, version: Version, reason: 'exclude' | 'enabled'): string {
      return `${baseName(path)} gets no history (historyKeeper.${reason}). Restore the version from ${formatVersionTime(version.time, TEST_LOCALE)}?`;
    }

    /** An excluded file with versions, open or not, after Restore Version... of its older version got `answer`. */
    async function restoreExcluded(
      prefix: string,
      open: boolean,
      answer: string | undefined,
    ): Promise<{ path: string; older: Version; asks: AskCall[]; confirms: ConfirmCall[]; versionsBefore: readonly Version[]; document?: TextDocument }> {
      const file = open ? await openFileWithVersions(prefix) : await fileWithVersions(prefix);
      await exclude(file.path);
      const versionsBefore = await store.listVersions(file.path);
      const confirms = stubConfirm(cleanup, hooks, true);
      const asks = recordAsk(cleanup, hooks, answer);

      await commands.executeCommand(COMMANDS.restore, versionTarget(file.older));
      await hooks.idle();
      return { ...file, asks, confirms, versionsBefore };
    }

    function pathsOf(versions: readonly Version[]): string[] {
      return versions.map((version) => version.versionPath);
    }

    it('asks a modal question that names an excluded file, the exclude setting and the version time', async () => {
      const { path, older, asks } = await restoreExcluded('excluded-question', false, undefined);

      assert.equal(asks.length, 1, 'ui.ask was not called once');
      assert.equal(asks[0]?.message, expectedQuestion(path, older, 'exclude'));
      assert.equal(asks[0]?.modal, true, 'the question is not modal');
    });

    it('says in the question detail which version folder keeps the copy of an excluded file', async () => {
      const { path, asks } = await restoreExcluded('excluded-detail', false, undefined);

      const versionDir = store.locate(path).versionDir;
      assert.equal(
        asks[0]?.detail,
        `Restore and Keep a Copy also keeps the current content as a version in ${versionDir}. ` +
          'Restore Without a Copy keeps nothing; for an open file, Undo still brings the content back. Cancel changes nothing.',
      );
    });

    it('offers Restore Without a Copy and Restore and Keep a Copy for an excluded file', async () => {
      const { asks } = await restoreExcluded('excluded-buttons', false, undefined);

      assert.deepEqual(asks[0]?.actions, [WITHOUT_COPY, KEEP_COPY]);
    });

    it('does not ask the usual restore question for an excluded file', async () => {
      const { confirms } = await restoreExcluded('excluded-no-confirm', false, undefined);

      assert.equal(confirms.length, 0, `ui.confirm was called: ${JSON.stringify(confirms)}`);
    });

    it('names the enabled setting in the question when history is turned off', async () => {
      const { path, older } = await fileWithVersions('disabled-question');
      await cleanup.setting('enabled', 'never');
      stubConfirm(cleanup, hooks, true);
      const asks = recordAsk(cleanup, hooks, undefined);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(asks.length, 1, 'ui.ask was not called once');
      assert.equal(asks[0]?.message, expectedQuestion(path, older, 'enabled'));
    });

    for (const open of [true, false]) {
      const state = open ? 'open' : 'closed';

      it(`changes neither an excluded ${state} file nor its history when the question is cancelled`, async () => {
        const { path, asks, versionsBefore, document } = await restoreExcluded(`excluded-cancel-${state}`, open, undefined);

        assert.equal(asks.length, 1, 'the question about the excluded file was not asked');
        assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
        if (document !== undefined) {
          assert.equal(document.getText(), CURRENT);
          assert.equal(document.isDirty, false, 'the document was changed');
        }
        assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'the history changed');
      });

      it(`restores an excluded ${state} file and keeps no version on Restore Without a Copy`, async () => {
        const { path, asks, versionsBefore, document } = await restoreExcluded(`excluded-without-copy-${state}`, open, WITHOUT_COPY);

        assert.equal(asks.length, 1, 'the question about the excluded file was not asked');
        assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
        if (document !== undefined) {
          assert.equal(document.getText(), FIRST);
        }
        assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'a version was kept');
      });

      it(`restores an excluded ${state} file and keeps its old content in its version folder on Restore and Keep a Copy`, async () => {
        const { path, asks } = await restoreExcluded(`excluded-keep-copy-${state}`, open, KEEP_COPY);

        assert.equal(asks.length, 1, 'the question about the excluded file was not asked');
        assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
        const safety = await beforeRestoreVersions(path);
        assert.equal(safety.length, 1, 'no single beforeRestore version');
        const [kept] = safety;
        assert.ok(kept);
        assert.equal(nodePath.dirname(kept.versionPath), store.locate(path).versionDir);
        assert.equal(await versionText(store, kept), CURRENT);
      });
    }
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

    it('recreates a deleted file whose folder is gone too', async () => {
      const name = uniqueName('deleted-folder');
      const folder = projectPath('alpha', 'commands', `gone-${name}`);
      const path = projectPath('alpha', 'commands', `gone-${name}`, name);
      cleanup.writeFile(store, path, CURRENT);
      cleanup.defer(() => fs.rmSync(folder, { recursive: true, force: true }));
      const [older] = await addVersions(store, path, [FIRST, SECOND]);
      assert.ok(older);
      fs.rmSync(folder, { recursive: true, force: true });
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

    /**
     * Runs Restore Deleted File on a deleted file while another writer puts the file back with `THEIRS` as the
     * version pick is open, so the file exists again before the command writes.
     */
    async function restoreDeletedWhileFileReturns(prefix: string): Promise<{ path: string; versionsBefore: readonly Version[] }> {
      const { path } = await deletedFile(prefix);
      const versionsBefore = await store.listVersions(path);
      stubConfirm(cleanup, hooks, true);
      stubPick(cleanup, hooks, (items) => {
        fs.writeFileSync(path, THEIRS);
        return items.length > 0 ? 0 : undefined;
      });

      await commands.executeCommand(COMMANDS.restoreDeleted, fileTarget(path, true));
      await hooks.idle();
      return { path, versionsBefore };
    }

    it('keeps the bytes of a file that comes back while the version pick is open', async () => {
      const { path } = await restoreDeletedWhileFileReturns('deleted-race-bytes');

      assert.equal(fs.readFileSync(path, 'utf8'), THEIRS);
    });

    it('warns that a file that came back while the version pick was open exists again and nothing was restored', async () => {
      const { path } = await restoreDeletedWhileFileReturns('deleted-race-warn');

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      const warning = warnings()[0] ?? '';
      assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
      assert.match(warning, /exists again/);
      assert.match(warning, /Nothing was restored/);
    });

    it('adds no version when the file came back while the version pick was open', async () => {
      const { path, versionsBefore } = await restoreDeletedWhileFileReturns('deleted-race-history');

      assert.deepEqual(
        (await store.listVersions(path)).map((version) => version.versionPath),
        versionsBefore.map((version) => version.versionPath),
      );
    });

    // Restore Deleted File marks the path as its own write before it writes. When nothing was written, a change right
    // after it comes from another program and must still be captured, not taken for Restore's write.
    it('captures a change on disk right after the file came back while the version pick was open', async () => {
      const { path } = await deletedFile('deleted-race-capture');
      const LATER = 'written again by the other tool right after ✓\n';
      await cleanup.setting('captureExternalChanges', 'tracked');
      stubConfirm(cleanup, hooks, true);
      stubPick(cleanup, hooks, (items) => {
        fs.writeFileSync(path, THEIRS);
        return items.length > 0 ? 0 : undefined;
      });

      await commands.executeCommand(COMMANDS.restoreDeleted, fileTarget(path, true));
      assert.equal(fs.readFileSync(path, 'utf8'), THEIRS, 'setup: Restore Deleted File wrote over the file that came back');
      // Within the 2 s a mark of Restore's own write lasts.
      fs.writeFileSync(path, LATER);

      await waitFor(async () => {
        for (const version of await store.listVersions(path)) {
          if (version.kind === 'disk' && (await versionText(store, version)) === LATER) {
            return true;
          }
        }
        return false;
      }, 'a disk version of the change made right after Restore Deleted File stopped');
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
