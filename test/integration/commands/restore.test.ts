// Restore Version and Restore Deleted File: they ask first, keep a safety version, replace the text in one undoable
// edit or write a closed file on disk, and bring back a deleted file at its path. An open notebook must be saved first.
// A file that comes back during Restore Deleted File and an edit made during the safety version are left alone, and so
// is a closed file opened, saved or rewritten on disk during it. A file that gets no history asks before anything is
// kept, and asks again when its history settings or the copy's version folder change before the write. The safety save
// names the version folder the question was about, and when the store says that folder moved, Restore asks again and
// reads the version from where the move put it. A question asked again because the version folder changed starts its
// detail with that reason; one asked again because only the history settings changed doesn't.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, Range, Uri, window, workspace, WorkspaceEdit, type TextDocument } from 'vscode';
import { COMMANDS, CONFIG_SECTION } from '../../../src/constants';
import type { HistoryStore, MoveReport, SaveOutcome, SaveRequest } from '../../../src/contracts';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import type { HooksTestHooks } from '../../../src/hooks';
import type { HooksUi } from '../../../src/hooks/ui';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, projectPath, recordMessages, sleep, versionText, waitFor, type UiCall } from '../hooks/helpers';
import { fixtureText, recordAsk, type AskCall } from '../hooks/scenario';
import { versionFolderOf } from '../storage/archiveHelpers';
import {
  addVersions,
  baseName,
  commandFile,
  fileTarget,
  gateSaveVersion,
  itemText,
  makeNotebookDirty,
  readFiles,
  showNotebook,
  stubConfirm,
  stubPick,
  stubTooLarge,
  tempFolder,
  TEST_LOCALE,
  uniqueName,
  userSetting,
  versionTarget,
  writeToTempFolder,
  type ConfirmCall,
} from './helpers';

const CURRENT = 'current café\n';
const FIRST = 'first π ≈ 3.14\n';
const SECOND = 'second\n';
/** What another writer puts at the path of a deleted file while Restore Deleted File runs. */
const THEIRS = 'theirs, written by another tool ✓\n';
/** What the user types while the safety version is being written. */
const NEWER_EDIT = 'newer edit\n';
/** The detail of the usual restore question, for a file that gets history. */
const USUAL_DETAIL = 'The current content is kept as a version first, so you can go back.';
/** The part of the folder-changed reason that no other detail has, to check that a question doesn't carry it. */
const FOLDER_CHANGED = 'changed while Restore was waiting';

/** The sentence a question asked again because the version folder of `path` changed starts its detail with. */
function movedReason(path: string): string {
  return `The history folder of ${baseName(path)} ${FOLDER_CHANGED}, so it asks again.`;
}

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

  // A storage move queued or running when the user answers runs before the safety save. The store then keeps nothing
  // and says `moved` if the file's version folder is no longer the one Restore asked about, so Restore must tell it
  // that folder, write nothing on that turn and ask again.
  describe('Restore Version... when the store says the version folder moved (HK-11 store side)', () => {
    const KEEP_COPY = 'Restore and Keep a Copy';

    /** Wraps `store.saveVersion` until clean-up: records every safety save request and passes it on to the store. */
    function recordSafetyRequests(): SaveRequest[] {
      const saveVersion = store.saveVersion.bind(store);
      const requests: SaveRequest[] = [];
      cleanup.store(store, 'saveVersion', (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> => {
        if (request.kind === 'beforeRestore') {
          requests.push(request);
        }
        return saveVersion(sourcePath, request);
      });
      return requests;
    }

    it('HK-11 store side: Restore passes the folder named in its question with the safety save', async () => {
      const { path, older } = await fileWithVersions('hk11-store-folder');
      const requests = recordSafetyRequests();
      const foldersAtQuestion: string[] = [];
      cleanup.ui(hooks, 'confirm', () => {
        foldersAtQuestion.push(store.locate(path).versionDir);
        return Promise.resolve(true);
      });

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(foldersAtQuestion.length, 1, 'setup: the restore question was not asked once');
      assert.equal(requests.length, 1, `no single safety save: ${JSON.stringify(requests.map((request) => request.versionDir))}`);
      assert.equal(requests[0]?.versionDir, foldersAtQuestion[0], 'the safety save does not name the version folder of the question');
    });

    /** Adds the base name of `path` to `exclude` until clean-up, so Restore asks its no-history question about it. */
    async function excludeFromHistory(path: string): Promise<void> {
      const excluded = workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? [];
      await cleanup.setting('exclude', [...excluded, `**/${baseName(path)}`]);
      await waitFor(
        () => (workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? []).includes(`**/${baseName(path)}`),
        'the exclude setting to reach this window',
        5000,
      );
    }

    it('HK-11 store side: Restore passes the folder its no-history question names with the safety save', async () => {
      const { path, older } = await fileWithVersions('hk11-store-folder-excluded');
      await excludeFromHistory(path);
      const requests = recordSafetyRequests();
      const asks = recordAsk(cleanup, hooks, KEEP_COPY);
      const named = store.locate(path).versionDir;

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(asks.length, 1, 'setup: the no-history question was not asked once');
      assert.ok(asks[0]?.detail?.includes(named), `setup: the question doesn't name ${named}: ${asks[0]?.detail}`);
      assert.equal(requests.length, 1, 'no single safety save');
      assert.equal(requests[0]?.versionDir, named, 'the safety save does not name the version folder of the question');
    });

    /** A file, its open document if any, and its history, as they are at one moment. */
    interface FileState {
      readonly disk: string;
      readonly text: string | undefined;
      readonly dirty: boolean | undefined;
      readonly versions: readonly string[];
    }

    /** The state of `path`, of `document` when given, and of the history of `path`, now. */
    async function fileState(path: string, document: TextDocument | undefined): Promise<FileState> {
      return {
        disk: fs.readFileSync(path, 'utf8'),
        text: document?.getText(),
        dirty: document?.isDirty,
        versions: (await store.listVersions(path)).map((version) => version.versionPath),
      };
    }

    /** What `restoreMovedOnce` leaves for the assertions. */
    interface MovedOnceRun {
      readonly path: string;
      readonly document: TextDocument | undefined;
      readonly confirms: ConfirmCall[];
      /** The file and its history when the second question was asked; undefined when there was none. */
      readonly atSecondQuestion: FileState | undefined;
      readonly before: FileState;
    }

    /** Wraps `store.saveVersion` until clean-up: answers the first safety save with `moved`, the real store takes the rest. */
    function answerMovedOnce(): void {
      const saveVersion = store.saveVersion.bind(store);
      let movedAnswers = 0;
      cleanup.store(store, 'saveVersion', (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> => {
        if (request.kind === 'beforeRestore' && movedAnswers === 0) {
          movedAnswers += 1;
          return Promise.resolve<SaveOutcome>({ saved: false, reason: 'moved' });
        }
        return saveVersion(sourcePath, request);
      });
    }

    /**
     * Restores the older version of a file, open or not. The first question is answered Restore, and the store answers
     * the safety save that follows with `moved`, once; the real store takes every later save. A second question gets
     * `secondAnswer`, and any later one is cancelled, so a Restore that kept asking can't hang the test.
     */
    async function restoreMovedOnce(prefix: string, open: boolean, secondAnswer: boolean): Promise<MovedOnceRun> {
      const { path, older, document } = open ? await openFileWithVersions(prefix) : { ...(await fileWithVersions(prefix)), document: undefined };
      const before = await fileState(path, document);
      answerMovedOnce();
      const confirms: ConfirmCall[] = [];
      let atSecondQuestion: FileState | undefined;
      cleanup.ui(hooks, 'confirm', async (message: string, detail: string | undefined, action: string) => {
        confirms.push({ message, detail, action });
        if (confirms.length === 1) {
          return true;
        }
        if (confirms.length === 2) {
          atSecondQuestion = await fileState(path, document);
          return secondAnswer;
        }
        return false;
      });

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();
      return { path, document, confirms, atSecondQuestion, before };
    }

    for (const open of [true, false]) {
      const state = open ? 'open' : 'closed';

      it(`HK-11 store side: has changed neither the ${state} file nor its history when it asks again after the store said the version folder moved`, async () => {
        const { atSecondQuestion, before } = await restoreMovedOnce(`hk11-store-moved-nothing-${state}`, open, false);

        assert.ok(atSecondQuestion, 'the restore question was not asked a second time');
        assert.deepEqual(atSecondQuestion, before, 'something was written on the turn the store said the version folder moved');
      });

      it(`HK-11 store side: restores the ${state} file with one safety version after the second answer once the store said the version folder moved`, async () => {
        const { path, document, confirms } = await restoreMovedOnce(`hk11-store-moved-restore-${state}`, open, true);

        assert.equal(confirms.length, 2, `the restore question was not asked a second time: ${JSON.stringify(confirms)}`);
        assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
        if (document !== undefined) {
          assert.equal(document.getText(), FIRST);
          assert.equal(document.isDirty, false, 'the document is left unsaved');
        }
        const safety = await beforeRestoreVersions(path);
        assert.equal(safety.length, 1, 'no single beforeRestore version');
        const [kept] = safety;
        assert.ok(kept);
        assert.equal(await versionText(store, kept), CURRENT);
        assert.deepEqual(warnings(), [], 'Restore warned');
      });

      it(`HK-11 store side: leaves the ${state} file and its history unchanged and shows no warning when the second answer after a moved version folder is Cancel`, async () => {
        const { path, document, confirms, before } = await restoreMovedOnce(`hk11-store-moved-cancel-${state}`, open, false);

        assert.equal(confirms.length, 2, `the restore question was not asked a second time: ${JSON.stringify(confirms)}`);
        assert.deepEqual(await fileState(path, document), before, 'the file or its history changed');
        assert.deepEqual(warnings(), [], 'Restore warned');
      });
    }

    it('HK-11 store side: the second question after a moved version folder starts its detail with the reason and keeps the usual detail, and the first has no reason', async () => {
      const usual = 'The current content is kept as a version first, so you can go back.';
      const { path, confirms } = await restoreMovedOnce('hk11-store-moved-reason', false, false);

      assert.equal(confirms.length, 2, `the restore question was not asked a second time: ${JSON.stringify(confirms)}`);
      assert.equal(confirms[0]?.detail, usual, 'the first question does not carry the usual detail alone');
      assert.equal(confirms[1]?.detail, `${movedReason(path)} ${usual}`, 'the second question does not start with the reason followed by the usual detail');
    });

    it('HK-11 store side: the second no-history question after a moved version folder starts its detail with the reason and still names the version folder', async () => {
      const { path, older } = await fileWithVersions('hk11-store-moved-reason-excluded');
      await excludeFromHistory(path);
      answerMovedOnce();
      const named = store.locate(path).versionDir;
      const asks: AskCall[] = [];
      // Restore and Keep a Copy first, then Cancel, so a Restore that kept asking can't hang the test.
      const ask: HooksUi['ask'] = <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
        asks.push({ message, modal, detail, actions: [...actions] });
        return Promise.resolve(asks.length === 1 ? actions.find((action) => action === KEEP_COPY) : undefined);
      };
      cleanup.ui(hooks, 'ask', ask);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(asks.length, 2, `the no-history question was not asked a second time: ${JSON.stringify(asks)}`);
      const first = asks[0]?.detail ?? '';
      const second = asks[1]?.detail ?? '';
      assert.ok(first.includes(named), `setup: the first question doesn't name ${named}: ${first}`);
      assert.ok(!first.includes(movedReason(path)), `the first question carries the reason: ${first}`);
      assert.equal(second, `${movedReason(path)} ${first}`, 'the second question does not start with the reason followed by the usual detail');
      assert.ok(second.includes(named), `the second question doesn't name ${named}: ${second}`);
    });

    // A storage move that finishes while the question is open: the check before the write finds another version folder
    // than the one the question was about. `store.locate` stands in for the move, as in the no-history tests below.
    it('asks the usual restore question again, its detail starting with the folder-changed reason, when the version folder changes while the question is open', async () => {
      const { path, older } = await fileWithVersions('folder-changed-while-open-reason');
      const realDir = store.locate(path).versionDir;
      const movedDir = nodePath.join(nodePath.dirname(realDir), `moved-${baseName(realDir)}`);
      cleanup.defer(() => fs.rmSync(movedDir, { recursive: true, force: true }));
      const locate = store.locate.bind(store);
      const confirms: ConfirmCall[] = [];
      // Restore first, with the folder changed before the answer; any later question is cancelled.
      cleanup.ui(hooks, 'confirm', (message: string, detail: string | undefined, action: string) => {
        confirms.push({ message, detail, action });
        if (confirms.length === 1) {
          cleanup.store(store, 'locate', (sourcePath: string) => {
            const location = locate(sourcePath);
            return sourcePath === path ? { ...location, versionDir: movedDir } : location;
          });
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      });

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(confirms.length, 2, `the restore question was not asked a second time: ${JSON.stringify(confirms)}`);
      assert.equal(confirms[0]?.detail, USUAL_DETAIL, 'the first question does not carry the usual detail alone');
      assert.equal(
        confirms[1]?.detail,
        `${movedReason(path)} ${USUAL_DETAIL}`,
        'the second question does not start with the reason followed by the usual detail',
      );
    });

    // The real case behind the stubbed `moved` answers above: a storage move that runs between the answer and the safety
    // save takes the version being restored to a new folder too, so the second turn must read it from there. The store
    // writes in a temp folder for this test and the move goes to another one, so the window's own history never moves.
    it('HK-11 store side: restores the version from its new folder and keeps one safety version there when a real storage move runs between the answer and the safety save', async () => {
      // A storage move refuses roots that hold archives in this version, so the versions here are plain files.
      await userSetting(cleanup, 'storage.archive', 'off');
      await writeToTempFolder(cleanup, store, hooks, 'hk11-real-move-from');
      // Made before the file, so clean-up deletes it only after the file's history, which waits for the move.
      const destination = tempFolder(cleanup, 'hk11-real-move-to');
      const { path, older } = await fileWithVersions('hk11-store-real-move');
      const oldDir = store.locate(path).versionDir;
      const confirms: ConfirmCall[] = [];
      // Restore and Restore again; any later question is cancelled, so a Restore that kept asking can't hang the test.
      cleanup.ui(hooks, 'confirm', (message: string, detail: string | undefined, action: string) => {
        confirms.push({ message, detail, action });
        return Promise.resolve(confirms.length <= 2);
      });
      const gate = gateSaveVersion(cleanup, store, 'beforeRestore');

      const running = commands.executeCommand(COMMANDS.restore, versionTarget(older));
      let moving: Promise<MoveReport> | undefined;
      try {
        await gate.waitHeld();
        // Queued in the store right away, so it runs before the held safety save, which reaches the store only once released.
        moving = store.applyStorageSettings(true, { mode: 'folder', folder: destination });
      } finally {
        gate.release();
      }
      const report = await moving;
      await running;
      await hooks.idle();

      assert.deepEqual(report?.left, [], 'setup: the move left entries behind');
      const newDir = store.locate(path).versionDir;
      assert.ok(newDir.startsWith(destination + nodePath.sep), `setup: the version folder ${newDir} is not under ${destination}`);
      assert.equal(confirms.length, 2, `the restore question was not asked a second time: ${JSON.stringify(confirms)}`);
      assert.equal(
        confirms[1]?.detail,
        `${movedReason(path)} ${USUAL_DETAIL}`,
        'the second question does not start with the folder-changed reason followed by the usual detail',
      );
      assert.deepEqual(
        messages.filter((call) => call.method === 'warn' || call.method === 'error'),
        [],
        'Restore warned or failed',
      );
      assert.equal(fs.readFileSync(path, 'utf8'), FIRST, 'the file does not hold the restored version');
      const safety = await beforeRestoreVersions(path);
      assert.equal(safety.length, 1, `no single beforeRestore version: ${JSON.stringify(safety.map((version) => version.versionPath))}`);
      const [kept] = safety;
      assert.ok(kept);
      assert.equal(nodePath.dirname(kept.versionPath), newDir, 'the safety version is not in the new version folder');
      assert.equal(await versionText(store, kept), CURRENT);
      assert.deepEqual(readFiles(oldDir), {}, 'something of this restore sits in the old version folder');
    });

    it('HK-11 store side: warns that the version is gone and writes nothing when it was deleted while the question was open', async () => {
      const { path, older } = await fileWithVersions('hk11-store-version-gone');
      const confirms: ConfirmCall[] = [];
      // The user (or another window) deletes the version while the question is open, then answers Restore.
      cleanup.ui(hooks, 'confirm', async (message: string, detail: string | undefined, action: string) => {
        confirms.push({ message, detail, action });
        if (confirms.length === 1) {
          await store.deleteVersions([older]);
          return true;
        }
        return false;
      });

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(confirms.length, 1, `the restore question was not asked once: ${JSON.stringify(confirms)}`);
      assert.deepEqual(
        messages.filter((call) => call.method === 'error'),
        [],
        'Restore failed',
      );
      assert.equal(warnings().length, 1, `no single warning: ${JSON.stringify(messages)}`);
      const warning = warnings()[0] ?? '';
      assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
      assert.ok(warning.includes(formatVersionTime(older.time, TEST_LOCALE)), `the warning doesn't name the version time: ${warning}`);
      // HK-32 gave this warning one wording for a version that is gone and one whose bytes were replaced.
      const gone = ' is gone or was replaced. Nothing was restored.';
      assert.ok(warning.endsWith(gone), `the warning doesn't end with "${gone.trim()}": ${warning}`);
      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'the file was written');
      assert.deepEqual(await beforeRestoreVersions(path), [], 'a beforeRestore version was kept');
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

    /**
     * Restores the older version of a closed file while the store holds the safety version, and runs `change` on the
     * file before letting the safety version go on. Returns what `change` returns.
     */
    async function restoreClosedWithChangeDuringSafety<T>(prefix: string, change: (path: string) => Promise<T>): Promise<{ path: string; changed: T }> {
      const { path, older } = await fileWithVersions(prefix);
      stubConfirm(cleanup, hooks, true);
      const gate = gateSaveVersion(cleanup, store, 'beforeRestore');
      const running = commands.executeCommand(COMMANDS.restore, versionTarget(older));
      let changed: T;
      try {
        await gate.waitHeld();
        changed = await change(path);
      } finally {
        gate.release();
      }
      await running;
      await hooks.idle();
      return { path, changed };
    }

    /** Opens the file, adds `NEWER_EDIT` and saves it, so the editor is clean again and the disk holds the newer text. */
    async function openEditAndSave(path: string): Promise<TextDocument> {
      const document = await workspace.openTextDocument(Uri.file(path));
      await window.showTextDocument(document);
      const edit = new WorkspaceEdit();
      edit.insert(document.uri, document.positionAt(document.getText().length), NEWER_EDIT);
      assert.ok(await workspace.applyEdit(edit), 'setup: the edit during the safety version failed');
      assert.ok(await document.save(), 'setup: the save during the safety version failed');
      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT + NEWER_EDIT, 'setup: the save did not reach the disk');
      return document;
    }

    it('keeps on disk the text saved in a file opened while the safety version of the closed file is written', async () => {
      const { path } = await restoreClosedWithChangeDuringSafety('restore-race-saved-disk', openEditAndSave);

      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT + NEWER_EDIT);
    });

    it('leaves the saved text in a clean document opened while the safety version of the closed file is written', async () => {
      const { changed: document } = await restoreClosedWithChangeDuringSafety('restore-race-saved-document', openEditAndSave);
      // A write over the file reaches a clean document through VS Code's reload, which nothing here can wait for.
      await sleep(1000);

      assert.equal(document.getText(), CURRENT + NEWER_EDIT, 'the document lost the saved text');
      assert.equal(document.isDirty, false, 'the document is dirty');
    });

    it('warns that nothing was restored when the closed file was opened, edited and saved during the safety version', async () => {
      const { path } = await restoreClosedWithChangeDuringSafety('restore-race-saved-warn', openEditAndSave);

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      const warning = warnings()[0] ?? '';
      assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
      assert.match(warning, /changed/);
      assert.match(warning, /Nothing was restored/);
    });

    /** What another tool writes over the closed file during the safety version: other bytes and another size than `CURRENT`. */
    const REWRITTEN = 'rewritten on disk by another tool while Restore ran ✓\n';

    /** Rewrites the closed file with Node, without opening it. */
    function rewriteOnDisk(path: string): Promise<void> {
      fs.writeFileSync(path, REWRITTEN);
      return Promise.resolve();
    }

    it('keeps the bytes another tool wrote to the closed file while its safety version is written', async () => {
      const { path } = await restoreClosedWithChangeDuringSafety('restore-race-rewritten-disk', rewriteOnDisk);

      assert.equal(fs.readFileSync(path, 'utf8'), REWRITTEN);
    });

    it('warns that nothing was restored when another tool wrote the closed file during the safety version', async () => {
      const { path } = await restoreClosedWithChangeDuringSafety('restore-race-rewritten-warn', rewriteOnDisk);

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      const warning = warnings()[0] ?? '';
      assert.ok(warning.includes(baseName(path)), `the warning doesn't name the file: ${warning}`);
      assert.match(warning, /changed/);
      assert.match(warning, /Nothing was restored/);
    });
  });

  describe('Restore Version... of a file that gets no history', function () {
    // Two waits of up to 12 s for a setting to reach a loaded 1.81 window can follow each other in one test: past mocha's
    // 20 s default, a slow run would fail on the timeout instead of the setup step that names what didn't happen.
    this.timeout(40000);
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
        // The version folder the copy belongs to, through the month's archive or not.
        assert.equal(versionFolderOf(kept.versionPath), store.locate(path).versionDir);
        assert.equal(await versionText(store, kept), CURRENT);
      });
    }

    /**
     * Replaces `ui.ask` with a recorder whose answer comes from `answer`, called with the call number (0 for the first
     * question) before the answer is given, so a test can change the world while the question is open.
     */
    function scriptAsk(answer: (call: number) => Promise<string | undefined>): AskCall[] {
      const calls: AskCall[] = [];
      const ask: HooksUi['ask'] = async <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
        calls.push({ message, modal, detail, actions: [...actions] });
        const chosen = await answer(calls.length - 1);
        return actions.find((action) => action === chosen);
      };
      cleanup.ui(hooks, 'ask', ask);
      return calls;
    }

    /**
     * Adds `path` to `historyKeeper.exclude` and waits until this window reads it back. A workspace setting is written to
     * the workspace file, and VS Code 1.81 can take seconds under load to read it back, so the wait is long.
     */
    async function excludeAndWait(path: string): Promise<void> {
      await exclude(path);
      await waitFor(
        () => (workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? []).includes(`**/${baseName(path)}`),
        'the exclude setting to reach this window',
        // Well under this suite's 40 s test timeout, so a slow setting still fails with this message.
        12000,
      );
    }

    /**
     * A closed file that gets history, restored to its older version: the usual question is answered Restore, but the
     * file is added to `historyKeeper.exclude` while that question is open. The question that may follow gets `answer`.
     *
     * The setup steps are checked here, each with its own message, so a failure says which one didn't happen: the usual
     * question wasn't asked, the setting didn't reach this window while it was open (a throw inside the question would
     * only show as Restore's error toast and no second question), or Restore stopped with an error.
     */
    async function restoreExcludedDuringConfirm(
      prefix: string,
      answer: string | undefined,
    ): Promise<{ path: string; older: Version; asks: AskCall[]; confirms: ConfirmCall[]; versionsBefore: readonly Version[] }> {
      const { path, older } = await fileWithVersions(prefix);
      const versionsBefore = await store.listVersions(path);
      const confirms: ConfirmCall[] = [];
      let settingFailure: string | undefined;
      cleanup.ui(hooks, 'confirm', async (message: string, detail: string | undefined, action: string) => {
        confirms.push({ message, detail, action });
        try {
          await excludeAndWait(path);
        } catch (error) {
          settingFailure = error instanceof Error ? error.message : String(error);
        }
        return true;
      });
      const asks = recordAsk(cleanup, hooks, answer);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(confirms.length, 1, `setup: the usual restore question was not asked once: ${JSON.stringify({ confirms, messages })}`);
      assert.equal(settingFailure, undefined, 'setup: the exclude setting did not reach this window while the usual question was open');
      const errors = messages.filter((call) => call.method === 'error');
      assert.deepEqual(errors, [], 'setup: Restore stopped with an error');
      return { path, older, asks, confirms, versionsBefore };
    }

    it('keeps no version when the file is excluded while the usual restore question is open', async () => {
      const { path, confirms, versionsBefore } = await restoreExcludedDuringConfirm('excluded-during-confirm-history', undefined);

      assert.equal(confirms.length, 1, 'setup: the usual restore question was not asked once');
      assert.deepEqual(await beforeRestoreVersions(path), [], 'a beforeRestore version was kept for a file that is now excluded');
      assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'the history changed');
    });

    it('asks the excluded-file question when the file is excluded while the usual restore question is open', async () => {
      const { path, older, asks } = await restoreExcludedDuringConfirm('excluded-during-confirm-ask', undefined);

      assert.equal(asks.length, 1, `the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
      assert.equal(asks[0]?.message, expectedQuestion(path, older, 'exclude'));
    });

    it('gives the excluded-file question asked after the usual one no folder-changed reason when only the exclude setting changed', async () => {
      const { asks } = await restoreExcludedDuringConfirm('excluded-during-confirm-no-reason', undefined);

      assert.equal(asks.length, 1, `setup: the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
      const detail = asks[0]?.detail ?? '';
      assert.ok(!detail.includes(FOLDER_CHANGED), `the question carries the folder-changed reason: ${detail}`);
    });

    it('gives the usual restore question asked after the excluded-file one no folder-changed reason when the file gets history again while it is open', async () => {
      const { path, older } = await fileWithVersions('history-again-no-reason');
      const included = workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? [];
      await excludeAndWait(path);
      const confirms: ConfirmCall[] = [];
      // Any usual question is cancelled, so nothing is written whatever Restore does.
      cleanup.ui(hooks, 'confirm', (message: string, detail: string | undefined, action: string) => {
        confirms.push({ message, detail, action });
        return Promise.resolve(false);
      });
      // The first answer is Restore and Keep a Copy, given after the file gets history again; any later one is Cancel.
      const asks = scriptAsk(async (call) => {
        if (call > 0) {
          return undefined;
        }
        await cleanup.setting('exclude', included);
        await waitFor(
          () => !(workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? []).includes(`**/${baseName(path)}`),
          'the exclude setting without the file to reach this window',
          12000,
        );
        return KEEP_COPY;
      });

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await hooks.idle();

      assert.equal(asks.length, 1, `setup: the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
      assert.equal(confirms.length, 1, `the usual restore question was not asked after the file got history again: ${JSON.stringify(confirms)}`);
      assert.equal(confirms[0]?.detail, USUAL_DETAIL, 'the usual question does not carry the usual detail alone');
    });

    it('leaves the file alone when the file is excluded while the usual restore question is open and the next question is cancelled', async () => {
      const { path } = await restoreExcludedDuringConfirm('excluded-during-confirm-cancel', undefined);

      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
    });

    it('restores without a copy when the file is excluded while the usual restore question is open and the next question gets Restore Without a Copy', async () => {
      const { path, asks, versionsBefore } = await restoreExcludedDuringConfirm('excluded-during-confirm-without-copy', WITHOUT_COPY);

      assert.equal(asks.length, 1, `the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
      assert.equal(fs.readFileSync(path, 'utf8'), FIRST);
      assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'a version was kept');
    });

    // The store's real destination comes from storage settings that only change through the storage switch, which
    // asks its own question and waits for idle: it can't run inside an open Restore question. So `store.locate`, which
    // the question's detail and the check before the write read, answers another version folder once the first
    // question is answered. The real store still writes to the real folder, so a copy that slips through shows there.
    describe('when the version folder of the copy changes while the question is open', () => {
      /**
       * An excluded closed file restored to its older version: the first question is answered Restore and Keep a Copy
       * after `store.locate` starts answering another version folder; every later question is cancelled.
       */
      async function restoreWithMovedDestination(
        prefix: string,
      ): Promise<{ path: string; asks: AskCall[]; versionsBefore: readonly Version[]; realDir: string; movedDir: string }> {
        const { path, older } = await fileWithVersions(prefix);
        await excludeAndWait(path);
        const versionsBefore = await store.listVersions(path);
        stubConfirm(cleanup, hooks, true);
        const realDir = store.locate(path).versionDir;
        const movedDir = nodePath.join(nodePath.dirname(realDir), `moved-${baseName(realDir)}`);
        cleanup.defer(() => fs.rmSync(movedDir, { recursive: true, force: true }));
        const locate = store.locate.bind(store);
        const asks = scriptAsk((call) => {
          if (call === 0) {
            cleanup.store(store, 'locate', (sourcePath: string) => {
              const location = locate(sourcePath);
              return sourcePath === path ? { ...location, versionDir: movedDir } : location;
            });
            return Promise.resolve(KEEP_COPY);
          }
          return Promise.resolve(undefined);
        });

        await commands.executeCommand(COMMANDS.restore, versionTarget(older));
        await hooks.idle();
        return { path, asks, versionsBefore, realDir, movedDir };
      }

      it('keeps no version in the folder the question named or in the new one', async () => {
        const { path, versionsBefore, movedDir } = await restoreWithMovedDestination('excluded-moved-history');

        assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'a version was kept in the folder the question named');
        assert.equal(fs.existsSync(movedDir), false, 'something was written to the new version folder');
      });

      it('asks again, naming the new version folder', async () => {
        const { asks, realDir, movedDir } = await restoreWithMovedDestination('excluded-moved-ask');

        assert.equal(asks.length, 2, `the question was not asked a second time: ${JSON.stringify(asks)}`);
        assert.ok(asks[0]?.detail?.includes(realDir), `setup: the first question doesn't name ${realDir}: ${asks[0]?.detail}`);
        assert.ok(asks[1]?.detail?.includes(movedDir), `the second question doesn't name ${movedDir}: ${asks[1]?.detail}`);
      });

      it('asks again, the detail starting with the folder-changed reason followed by the usual detail naming the new folder, and the first question has no reason', async () => {
        const { path, asks, movedDir } = await restoreWithMovedDestination('excluded-moved-reason');

        assert.equal(asks.length, 2, `the question was not asked a second time: ${JSON.stringify(asks)}`);
        const first = asks[0]?.detail ?? '';
        assert.ok(!first.includes(FOLDER_CHANGED), `the first question carries the folder-changed reason: ${first}`);
        assert.equal(
          asks[1]?.detail,
          `${movedReason(path)} Restore and Keep a Copy also keeps the current content as a version in ${movedDir}. ` +
            'Restore Without a Copy keeps nothing; for an open file, Undo still brings the content back. Cancel changes nothing.',
          'the second question does not start with the reason followed by the usual detail',
        );
      });

      it('leaves the file alone when the version folder changed and the second question is cancelled', async () => {
        const { path } = await restoreWithMovedDestination('excluded-moved-file');

        assert.equal(fs.readFileSync(path, 'utf8'), CURRENT);
      });
    });

    // Restore checks the history settings right before it queues the safety save, but the store's write queue may be
    // busy, so the save can wait. `gateSaveVersion` holds it before it reaches the store, as a busy queue would, while a
    // setting changes. The answer was for the file as it was, so the store keeps nothing and Restore asks again.
    describe('when the history settings change while the safety version waits (HK-11)', () => {
      /** What a question saw of the file and its history when it was asked. */
      interface AtQuestion {
        readonly disk: string;
        readonly beforeRestore: number;
        /** The open document's text, or undefined when the file is closed. */
        readonly document: string | undefined;
      }

      /** What `restoreWhileSafetyWaits` leaves for the assertions. */
      interface SafetyWaitRun {
        readonly path: string;
        readonly older: Version;
        readonly document: TextDocument | undefined;
        readonly versionsBefore: readonly Version[];
        readonly confirms: ConfirmCall[];
        readonly asks: AskCall[];
        /** One entry per question, usual or no-history, in the order they were asked. */
        readonly atQuestions: AtQuestion[];
      }

      /** How a run starts and what changes while the safety version is held. */
      interface SafetyWaitScript {
        readonly open: boolean;
        /** Whether the file is in `historyKeeper.exclude` before Restore starts. */
        readonly excluded: boolean;
        /** Runs while the safety version is held, and returns once this window reads the new setting. */
        readonly change: (path: string, included: readonly string[]) => Promise<void>;
        /** The answers to the usual questions, in order; any later one is Cancel. */
        readonly confirmAnswers: readonly boolean[];
        /** The answers to the no-history questions, in order; any later one is Cancel. */
        readonly askAnswers: readonly (string | undefined)[];
      }

      /**
       * Restores the older version of a file, open or not. The safety version Restore keeps after the first answer is
       * held before it reaches the store until `change` ran; later ones go through at once. Each question records the file
       * and its history as they are when it is asked, then gets its scripted answer.
       */
      async function restoreWhileSafetyWaits(prefix: string, script: SafetyWaitScript): Promise<SafetyWaitRun> {
        const { path, older, document } = script.open ? await openFileWithVersions(prefix) : { ...(await fileWithVersions(prefix)), document: undefined };
        const included = workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? [];
        if (script.excluded) {
          await excludeAndWait(path);
        }
        const versionsBefore = await store.listVersions(path);
        const atQuestions: AtQuestion[] = [];
        const seen = async (): Promise<void> => {
          atQuestions.push({ disk: fs.readFileSync(path, 'utf8'), beforeRestore: (await beforeRestoreVersions(path)).length, document: document?.getText() });
        };
        const confirms: ConfirmCall[] = [];
        cleanup.ui(hooks, 'confirm', async (message: string, detail: string | undefined, action: string) => {
          confirms.push({ message, detail, action });
          await seen();
          return script.confirmAnswers[confirms.length - 1] ?? false;
        });
        const asks: AskCall[] = [];
        const ask: HooksUi['ask'] = async <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
          asks.push({ message, modal, detail, actions: [...actions] });
          await seen();
          const chosen = script.askAnswers[asks.length - 1];
          return actions.find((action) => action === chosen);
        };
        cleanup.ui(hooks, 'ask', ask);
        const gate = gateSaveVersion(cleanup, store, 'beforeRestore');

        const running = commands.executeCommand(COMMANDS.restore, versionTarget(older));
        try {
          await gate.waitHeld();
          await script.change(path, included);
        } finally {
          gate.release();
        }
        await running;
        await hooks.idle();
        return { path, older, document, versionsBefore, confirms, asks, atQuestions };
      }

      /** Turns `enabled` to `never` and waits until this window reads it. */
      async function disableWhileHeld(): Promise<void> {
        await cleanup.setting('enabled', 'never');
        await waitFor(() => workspace.getConfiguration(CONFIG_SECTION).get<string>('enabled') === 'never', 'enabled never to reach this window', 5000);
      }

      /** Puts `exclude` back to the list without the file and waits until this window reads it. */
      async function includeWhileHeld(path: string, included: readonly string[]): Promise<void> {
        await cleanup.setting('exclude', [...included]);
        await waitFor(
          () => !(workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? []).includes(`**/${baseName(path)}`),
          'the exclude setting without the file to reach this window',
          12000,
        );
      }

      for (const open of [true, false]) {
        const state = open ? 'open' : 'closed';

        it(`HK-11: leaves the ${state} file and its history unchanged and warns nothing when exclude gains the file while the safety version waits and the next question is cancelled`, async () => {
          const { path, document, versionsBefore, asks } = await restoreWhileSafetyWaits(`hk11-wait-exclude-nothing-${state}`, {
            open,
            excluded: false,
            change: excludeAndWait,
            confirmAnswers: [true],
            askAnswers: [undefined],
          });

          assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'the file on disk was restored');
          if (document !== undefined) {
            assert.equal(document.getText(), CURRENT, 'the open document was restored');
            assert.equal(document.isDirty, false, 'the open document was changed');
          }
          assert.deepEqual(await beforeRestoreVersions(path), [], 'a beforeRestore version was kept for a file that is now excluded');
          assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'the history changed');
          assert.equal(asks.length, 1, `the excluded-file question was not asked: ${JSON.stringify(asks)}`);
          assert.deepEqual(warnings(), [], 'Restore warned');
        });

        it(`HK-11: restores the ${state} file and keeps one copy, made after the second question, when exclude gains the file while the safety version waits and the second answer is Restore and Keep a Copy`, async () => {
          const { path, document, asks, atQuestions } = await restoreWhileSafetyWaits(`hk11-wait-exclude-keep-copy-${state}`, {
            open,
            excluded: false,
            change: excludeAndWait,
            confirmAnswers: [true],
            askAnswers: [KEEP_COPY],
          });

          assert.equal(asks.length, 1, `the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
          assert.deepEqual(
            atQuestions[1],
            { disk: CURRENT, beforeRestore: 0, document: open ? CURRENT : undefined },
            'something was written to the file, its history or its open document before the second question',
          );
          assert.equal(fs.readFileSync(path, 'utf8'), FIRST, 'the file on disk was not restored');
          if (document !== undefined) {
            assert.equal(document.getText(), FIRST, 'the open document was not restored');
          }
          const safety = await beforeRestoreVersions(path);
          assert.equal(safety.length, 1, `no single beforeRestore version: ${JSON.stringify(pathsOf(safety))}`);
          const [kept] = safety;
          assert.ok(kept);
          assert.equal(await versionText(store, kept), CURRENT);
          assert.deepEqual(warnings(), [], 'Restore warned');
        });
      }

      it('HK-11: asks the excluded-file question again, without the folder-changed reason, when exclude gains the file while the safety version waits', async () => {
        const { path, older, confirms, asks } = await restoreWhileSafetyWaits('hk11-wait-exclude-question', {
          open: false,
          excluded: false,
          change: excludeAndWait,
          confirmAnswers: [true],
          askAnswers: [undefined],
        });

        assert.equal(confirms.length, 1, `setup: the usual restore question was not asked once: ${JSON.stringify(confirms)}`);
        assert.equal(asks.length, 1, `the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
        assert.equal(asks[0]?.message, expectedQuestion(path, older, 'exclude'));
        const detail = asks[0]?.detail ?? '';
        assert.ok(!detail.includes(FOLDER_CHANGED), `the question carries the folder-changed reason: ${detail}`);
      });

      it('HK-11: keeps nothing, restores nothing and warns nothing when enabled turns to never while the safety version waits and the next question is cancelled', async () => {
        const { path, versionsBefore } = await restoreWhileSafetyWaits('hk11-wait-disabled-nothing', {
          open: false,
          excluded: false,
          change: disableWhileHeld,
          confirmAnswers: [true],
          askAnswers: [undefined],
        });

        assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'the file was restored');
        assert.deepEqual(await beforeRestoreVersions(path), [], 'a beforeRestore version was kept while history is off');
        assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'the history changed');
        assert.deepEqual(warnings(), [], 'Restore warned');
      });

      it('HK-11: asks the history-off question again, without the folder-changed reason, when enabled turns to never while the safety version waits', async () => {
        const { path, older, asks } = await restoreWhileSafetyWaits('hk11-wait-disabled-question', {
          open: false,
          excluded: false,
          change: disableWhileHeld,
          confirmAnswers: [true],
          askAnswers: [undefined],
        });

        assert.equal(asks.length, 1, `the history-off question was not asked once: ${JSON.stringify(asks)}`);
        assert.equal(asks[0]?.message, expectedQuestion(path, older, 'enabled'));
        const detail = asks[0]?.detail ?? '';
        assert.ok(!detail.includes(FOLDER_CHANGED), `the question carries the folder-changed reason: ${detail}`);
      });

      it('HK-11: keeps nothing, restores nothing and warns nothing when the excluded file gets history again while its safety copy waits and the next question is cancelled', async () => {
        const { path, versionsBefore } = await restoreWhileSafetyWaits('hk11-wait-included-nothing', {
          open: false,
          excluded: true,
          change: includeWhileHeld,
          confirmAnswers: [false],
          askAnswers: [KEEP_COPY],
        });

        assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'the file was restored');
        assert.deepEqual(await beforeRestoreVersions(path), [], 'a beforeRestore version was kept under the old answer');
        assert.deepEqual(pathsOf(await store.listVersions(path)), pathsOf(versionsBefore), 'the history changed');
        assert.deepEqual(warnings(), [], 'Restore warned');
      });

      it('HK-11: asks the usual restore question with the usual detail alone when the excluded file gets history again while its safety copy waits', async () => {
        const { asks, confirms } = await restoreWhileSafetyWaits('hk11-wait-included-question', {
          open: false,
          excluded: true,
          change: includeWhileHeld,
          confirmAnswers: [false],
          askAnswers: [KEEP_COPY],
        });

        assert.equal(asks.length, 1, `setup: the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
        assert.equal(confirms.length, 1, `the usual restore question was not asked after the file got history again: ${JSON.stringify(confirms)}`);
        assert.equal(confirms[0]?.detail, USUAL_DETAIL, 'the usual question does not carry the usual detail alone');
      });

      it('HK-11: restores an excluded file and keeps its deliberate copy when the file is still excluded once its safety copy waited', async () => {
        const { path, asks, confirms } = await restoreWhileSafetyWaits('hk11-wait-still-excluded', {
          open: false,
          excluded: true,
          // Another pattern comes in; the file stays excluded.
          change: async () => {
            const current = workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? [];
            await cleanup.setting('exclude', [...current, '**/*.hk11-other']);
            await waitFor(
              () => (workspace.getConfiguration(CONFIG_SECTION).get<string[]>('exclude') ?? []).includes('**/*.hk11-other'),
              'the exclude setting to reach this window',
              5000,
            );
          },
          confirmAnswers: [],
          askAnswers: [KEEP_COPY],
        });

        assert.equal(asks.length, 1, `the excluded-file question was not asked once: ${JSON.stringify(asks)}`);
        assert.equal(confirms.length, 0, `the usual restore question was asked: ${JSON.stringify(confirms)}`);
        assert.equal(fs.readFileSync(path, 'utf8'), FIRST, 'the file was not restored');
        const safety = await beforeRestoreVersions(path);
        assert.equal(safety.length, 1, `no single beforeRestore version: ${JSON.stringify(pathsOf(safety))}`);
        const [kept] = safety;
        assert.ok(kept);
        assert.equal(await versionText(store, kept), CURRENT);
        assert.deepEqual(warnings(), [], 'Restore warned');
      });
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
