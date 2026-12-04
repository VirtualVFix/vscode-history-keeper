// Save Checkpoint, Delete Version, Delete File History, Purge Old Versions and Relocate Project.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, Uri, window, workspace, type NotebookDocument } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryChange, HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import type { ProjectInfo, Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, folderRoot, hooksFixture, outsidePath, recordMessages, versionText, type UiCall } from '../hooks/helpers';
import { fixtureText } from '../hooks/scenario';
import {
  addVersions,
  commandFile,
  fileTarget,
  itemText,
  makeNotebookDirty,
  recordStoreChanges,
  showNotebook,
  stubConfirm,
  stubInput,
  stubPick,
  stubTooLarge,
  TEST_LOCALE,
  uniqueName,
  versionTarget,
} from './helpers';

const TEXT = 'export const answer = 42;\n';
const NOTE = 'Before splitting parse()';

describe('manage commands', () => {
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
    // A workspace setting rewrites the fixture's .code-workspace file, and the save hook keeps a version of it.
    await hooks.idle();
  });

  afterEach(async () => {
    try {
      await closeAllEditors();
      await hooks.idle();
    } finally {
      await cleanup.run();
      // The restored settings rewrite the .code-workspace file again: let that save finish inside this test.
      await hooks.idle();
    }
  });

  function infos(): string[] {
    return messages.filter((call) => call.method === 'info').map((call) => call.message);
  }

  function warnings(): string[] {
    return messages.filter((call) => call.method === 'warn').map((call) => call.message);
  }

  function errors(): string[] {
    return messages.filter((call) => call.method === 'error').map((call) => call.message);
  }

  /**
   * The changes that name a file in the fixture's projects or in `outside/`. Saving a workspace setting keeps a version
   * of the .code-workspace file, whose change (and the store's watcher echo of it) may arrive at any time, so it is left
   * out. `{}` is left out too: the store fires it for folders it creates under `_external` for that version.
   */
  function fixtureChanges(changes: readonly HistoryChange[]): HistoryChange[] {
    const roots = [folderRoot('alpha'), folderRoot('beta'), outsidePath()];
    const inFixture = (path: string): boolean => roots.some((root) => path === root || path.startsWith(root + nodePath.sep));
    return changes.filter((change) => (change.sourcePaths ?? []).some(inFixture));
  }

  function paths(versions: readonly Version[]): string[] {
    return versions.map((version) => version.versionPath);
  }

  /** A file in `alpha/commands` holding `TEXT`, with versions of the given contents, oldest first. */
  async function fileWithVersions(prefix: string, contents: readonly string[]): Promise<{ path: string; versions: Version[] }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), TEXT);
    const versions = await addVersions(store, path, contents);
    return { path, versions };
  }

  describe('Save Checkpoint...', () => {
    /** A file whose newest version already holds its text, open in the active editor. */
    async function unchangedActiveFile(prefix: string): Promise<{ path: string; versions: Version[] }> {
      const file = await fileWithVersions(prefix, [TEXT]);
      await window.showTextDocument(Uri.file(file.path));
      return file;
    }

    it('asks for an optional note', async () => {
      await unchangedActiveFile('checkpoint-ask');
      const inputs = stubInput(cleanup, hooks, undefined);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.equal(inputs.length, 1, 'ui.input was not called once');
      assert.match(inputs[0]?.prompt ?? '', /note/i);
    });

    it('keeps a checkpoint with its note and the current text even when nothing changed since the last version', async () => {
      const { path } = await unchangedActiveFile('checkpoint-note');
      stubInput(cleanup, hooks, NOTE);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      const versions = await store.listVersions(path);
      assert.equal(versions.length, 2, 'no new version');
      const [newest] = versions;
      assert.ok(newest);
      assert.equal(newest.kind, 'checkpoint');
      assert.equal(newest.note, NOTE);
      assert.equal(await versionText(store, newest), TEXT);
    });

    it('keeps a checkpoint without a note when the note is left empty', async () => {
      const { path } = await unchangedActiveFile('checkpoint-empty-note');
      stubInput(cleanup, hooks, '');

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      const [newest] = await store.listVersions(path);
      assert.ok(newest);
      assert.equal(newest.kind, 'checkpoint');
      assert.equal(newest.note, undefined);
    });

    it('keeps nothing when the note box is dismissed', async () => {
      const { path, versions } = await unchangedActiveFile('checkpoint-escape');
      stubInput(cleanup, hooks, undefined);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.deepEqual(paths(await store.listVersions(path)), paths(versions));
    });

    it('says so and keeps nothing when a history document is active', async () => {
      const { path, versions } = await fileWithVersions('checkpoint-history-doc', ['old\n']);
      const [version] = versions;
      assert.ok(version);
      await window.showTextDocument(historyUri(version.versionPath));
      stubInput(cleanup, hooks, NOTE);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.deepEqual(paths(await store.listVersions(path)), paths(versions));
    });

    // These two set up no versions, so any change to a fixture file's history during the command comes from the command.
    it('asks to save an untitled document first and keeps nothing', async () => {
      const document = await workspace.openTextDocument({ content: 'draft\n', language: 'plaintext' });
      await window.showTextDocument(document);
      stubInput(cleanup, hooks, NOTE);
      const changes = recordStoreChanges(cleanup, store);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Save the file first/);
      assert.deepEqual(fixtureChanges(changes), []);
    });

    it('says so and keeps nothing when no editor is active', async () => {
      stubInput(cleanup, hooks, NOTE);
      const changes = recordStoreChanges(cleanup, store);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.deepEqual(fixtureChanges(changes), []);
    });

    it('warns that the file is bigger than the size limit when the store keeps no checkpoint for that reason', async () => {
      const { path } = await unchangedActiveFile('checkpoint-too-large-warn');
      stubTooLarge(cleanup, store, 'checkpoint');
      stubInput(cleanup, hooks, NOTE);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.equal(warnings().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(warnings()[0] ?? '', /bigger than the size limit/);
      assert.ok((warnings()[0] ?? '').includes(nodePath.basename(path)), `the warning doesn't name the file: ${warnings()[0] ?? ''}`);
    });

    it('adds no version when the file is too large', async () => {
      const { path, versions } = await unchangedActiveFile('checkpoint-too-large-none');
      stubTooLarge(cleanup, store, 'checkpoint');
      stubInput(cleanup, hooks, NOTE);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await hooks.idle();

      assert.deepEqual(paths(await store.listVersions(path)), paths(versions));
    });

    describe('of a notebook', () => {
      /** The fixture notebook's JSON. */
      const notebookText = (): string => fixtureText('alpha', 'notebook.ipynb');

      /** A notebook in `alpha/commands` holding the fixture notebook, open in the active editor. */
      async function activeNotebook(prefix: string): Promise<{ path: string; notebook: NotebookDocument }> {
        const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix, '.ipynb'), notebookText());
        return { path, notebook: await showNotebook(path) };
      }

      it('warns to save first when the notebook has unsaved changes', async () => {
        const { path, notebook } = await activeNotebook('checkpoint-notebook-dirty-warn');
        await makeNotebookDirty(notebook);
        stubInput(cleanup, hooks, NOTE);

        await commands.executeCommand(COMMANDS.saveCheckpoint);
        await hooks.idle();

        assert.deepEqual(warnings(), [`${nodePath.basename(path)} has unsaved changes. Save it, then save a checkpoint.`], `messages: ${JSON.stringify(messages)}`);
      });

      it('keeps no version when the notebook has unsaved changes', async () => {
        const { path, notebook } = await activeNotebook('checkpoint-notebook-dirty-none');
        await makeNotebookDirty(notebook);
        stubInput(cleanup, hooks, NOTE);

        await commands.executeCommand(COMMANDS.saveCheckpoint);
        await hooks.idle();

        assert.deepEqual(await store.listVersions(path), []);
      });

      it('keeps the notebook as it is on disk when it has no unsaved changes', async () => {
        const { path } = await activeNotebook('checkpoint-notebook-clean');
        stubInput(cleanup, hooks, NOTE);

        await commands.executeCommand(COMMANDS.saveCheckpoint);
        await hooks.idle();

        const versions = await store.listVersions(path);
        assert.equal(versions.length, 1, 'no single version');
        const [kept] = versions;
        assert.ok(kept);
        assert.equal(kept.kind, 'checkpoint');
        assert.equal(await versionText(store, kept), notebookText());
      });
    });
  });

  describe('Delete Version', () => {
    it('deletes the version of a row without asking', async () => {
      const { path, versions } = await fileWithVersions('delete-one', ['one\n', 'two\n', 'three\n']);
      const [first, second, third] = versions;
      assert.ok(first && second && third);
      const confirms = stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.deleteVersion, versionTarget(second));
      await hooks.idle();

      assert.equal(confirms.length, 0, 'Delete Version asked');
      assert.deepEqual(paths(await store.listVersions(path)), paths([third, first]));
    });

    it('deletes every selected row', async () => {
      const { path, versions } = await fileWithVersions('delete-many', ['one\n', 'two\n', 'three\n']);
      const [first, second, third] = versions;
      assert.ok(first && second && third);

      await commands.executeCommand(COMMANDS.deleteVersion, versionTarget(first), [versionTarget(first), versionTarget(third)]);
      await hooks.idle();

      assert.deepEqual(paths(await store.listVersions(path)), paths([second]));
    });

    it('shows an error with the reason when the store fails', async () => {
      const { versions } = await fileWithVersions('delete-fails', ['one\n']);
      const [version] = versions;
      assert.ok(version);
      cleanup.store(store, 'deleteVersions', () => Promise.reject(new Error('disk is read-only')));

      await commands.executeCommand(COMMANDS.deleteVersion, versionTarget(version));
      await hooks.idle();

      assert.equal(errors().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(errors()[0] ?? '', /^Couldn't .*disk is read-only/);
    });
  });

  describe('Delete File History', () => {
    it('asks first, naming how many versions it deletes', async () => {
      const { path } = await fileWithVersions('history-ask', ['one\n', 'two\n', 'three\n']);
      const confirms = stubConfirm(cleanup, hooks, false);

      await commands.executeCommand(COMMANDS.deleteFileHistory, fileTarget(path, false));
      await hooks.idle();

      assert.equal(confirms.length, 1, 'ui.confirm was not called once');
      assert.match(confirms[0]?.message ?? '', /Delete all 3 versions/);
    });

    it('asks about "the version" when the file has only one', async () => {
      const { path } = await fileWithVersions('history-ask-one', ['one\n']);
      const confirms = stubConfirm(cleanup, hooks, false);

      await commands.executeCommand(COMMANDS.deleteFileHistory, fileTarget(path, false));
      await hooks.idle();

      assert.equal(confirms.length, 1, 'ui.confirm was not called once');
      assert.match(confirms[0]?.message ?? '', /Delete the version of/);
    });

    it('deletes every version of a file row after confirming', async () => {
      const { path } = await fileWithVersions('history-delete', ['one\n', 'two\n', 'three\n']);
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.deleteFileHistory, fileTarget(path, false));
      await hooks.idle();

      assert.deepEqual(await store.listVersions(path), []);
    });

    it('leaves the source file on disk', async () => {
      const { path } = await fileWithVersions('history-keeps-file', ['one\n']);
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.deleteFileHistory, fileTarget(path, false));
      await hooks.idle();

      assert.equal(fs.readFileSync(path, 'utf8'), TEXT);
    });

    it('keeps every version when the question is cancelled', async () => {
      const { path, versions } = await fileWithVersions('history-cancel', ['one\n', 'two\n', 'three\n']);
      stubConfirm(cleanup, hooks, false);

      await commands.executeCommand(COMMANDS.deleteFileHistory, fileTarget(path, false));
      await hooks.idle();

      assert.equal((await store.listVersions(path)).length, versions.length);
    });

    it('deletes the history of the active file when run without an argument', async () => {
      const { path } = await fileWithVersions('history-active', ['one\n', 'two\n']);
      await window.showTextDocument(Uri.file(path));
      stubConfirm(cleanup, hooks, true);

      await commands.executeCommand(COMMANDS.deleteFileHistory);
      await hooks.idle();

      assert.deepEqual(await store.listVersions(path), []);
    });
  });

  describe('Purge Old Versions', () => {
    it('runs the purge and says how many versions it deleted', async () => {
      let purges = 0;
      cleanup.store(store, 'purge', () => {
        purges += 1;
        return Promise.resolve(3);
      });

      await commands.executeCommand(COMMANDS.purge);
      await hooks.idle();

      assert.equal(purges, 1, 'store.purge was not called once');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Purged 3/);
    });

    it('says when there was nothing to purge', async () => {
      cleanup.store(store, 'purge', () => Promise.resolve(0));

      await commands.executeCommand(COMMANDS.purge);
      await hooks.idle();

      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /No versions to purge/);
    });
  });

  describe('Relocate Project...', () => {
    /** The storage root of a project that was moved away, and the calls `store.relocate` got. */
    function oneOrphanRoot(): { root: string; relocations: { root: string; project: ProjectInfo }[] } {
      const root = nodePath.join(store.target.folder, 'gamma-1a2b3c4d');
      const relocations: { root: string; project: ProjectInfo }[] = [];
      cleanup.store(store, 'orphanRoots', () => Promise.resolve([{ root, project: { name: 'gamma', root: nodePath.join(nodePath.sep, 'moved', 'gamma') } }]));
      cleanup.store(store, 'relocate', (oldRoot: string, project: ProjectInfo) => {
        relocations.push({ root: oldRoot, project });
        return Promise.resolve();
      });
      stubConfirm(cleanup, hooks, true);
      return { root, relocations };
    }

    /** Picks the `alpha` project where one is offered, else the first item. */
    function pickAlpha(): void {
      stubPick(cleanup, hooks, (items) => {
        const alpha = items.findIndex((item) => itemText(item).includes('alpha'));
        return alpha >= 0 ? alpha : items.length > 0 ? 0 : undefined;
      });
    }

    it('moves the picked history to the chosen open project', async () => {
      const { root, relocations } = oneOrphanRoot();
      pickAlpha();

      await commands.executeCommand(COMMANDS.relocateProject);
      await hooks.idle();

      assert.equal(relocations.length, 1, 'store.relocate was not called once');
      assert.equal(relocations[0]?.root, root);
      assert.equal(relocations[0]?.project.root, folderRoot('alpha'));
      assert.equal(relocations[0]?.project.name, 'alpha');
    });

    it('says the history was moved', async () => {
      oneOrphanRoot();
      pickAlpha();

      await commands.executeCommand(COMMANDS.relocateProject);
      await hooks.idle();

      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Moved the history/);
    });

    it('moves nothing when the pick is dismissed', async () => {
      const { relocations } = oneOrphanRoot();
      stubPick(cleanup, hooks, () => undefined);

      await commands.executeCommand(COMMANDS.relocateProject);
      await hooks.idle();

      assert.deepEqual(relocations, []);
    });

    it('says there are no moved projects and moves nothing', async () => {
      const relocations: string[] = [];
      cleanup.store(store, 'orphanRoots', () => Promise.resolve([]));
      cleanup.store(store, 'relocate', (oldRoot: string) => {
        relocations.push(oldRoot);
        return Promise.resolve();
      });
      const picks = stubPick(cleanup, hooks, () => 0);

      await commands.executeCommand(COMMANDS.relocateProject);
      await hooks.idle();

      assert.equal(picks.length, 0, 'ui.pick was called');
      assert.deepEqual(relocations, []);
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /No moved projects/);
    });
  });
});
