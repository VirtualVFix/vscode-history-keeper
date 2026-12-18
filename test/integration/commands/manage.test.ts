// Save Checkpoint, Delete Version, Delete File History, Purge Old Versions and Relocate Project.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, Uri, window, workspace, type NotebookDocument } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryChange, HistoryStore } from '../../../src/contracts';
import { archiveFileName } from '../../../src/core/archive/names';
import { externalRelativeDir, folderRootName } from '../../../src/core/storage/layout';
import type { HooksTestHooks } from '../../../src/hooks';
import { EXTERNAL_FOLDER, META_SUFFIX, PROJECT_FILE, type Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, folderRoot, hooksFixture, outsidePath, projectPath, recordMessages, versionText, type UiCall } from '../hooks/helpers';
import { fixtureText } from '../hooks/scenario';
import { archivedAt, archiveReader } from '../storage/archiveHelpers';
import { writeArchive } from '../storage/intakeHelpers';
import {
  addVersions,
  commandFile,
  fileTarget,
  itemText,
  makeNotebookDirty,
  minutesAgo,
  noonDaysAgo,
  projectFileText,
  readFiles,
  recordStoreChanges,
  showNotebook,
  sidecarText,
  stubConfirm,
  stubInput,
  stubPick,
  stubTooLarge,
  TEST_LOCALE,
  uniqueName,
  useTempStorageFolder,
  userSetting,
  versionFileName,
  versionTarget,
  withoutFiles,
  writeFiles,
  type PickCall,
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
    // A workspace setting rewrites the fixture's .code-workspace file, and the save hook looks at it: let that finish.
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
   * The changes that name a file in the fixture's projects or in the window's folder for outside files (`outsidePath`).
   * Saving a workspace setting rewrites the .code-workspace file, and a change about it (or the store's watcher echo of
   * one) may arrive at any time, so it is left out. `{}` is left out too: the store fires it for folders it creates under
   * `_external`.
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

  // Purge and Relocate run on real storage: folder mode in a fresh temp folder, seeded with version files, sidecars
  // and other files written with Node. Only the user's answers are stubbed.

  describe('Purge Old Versions', () => {
    /** What a purge scene seeded in the storage folder, as paths relative to it with `/`. */
    interface PurgeScene {
      readonly folder: string;
      /** Every file seeded, with its text. */
      readonly seeded: Readonly<Record<string, string>>;
      /** Versions older than `daysLimit`, with their sidecars. */
      readonly pastDaysLimit: readonly string[];
      /** Versions beyond the newest `maxVersionsPerFile` of their file, with their sidecars. */
      readonly pastCount: readonly string[];
      /** Newer versions, with their sidecars. */
      readonly newer: readonly string[];
      /** Files that are no versions or sidecars: each root's `project.json`, a stray file, files in stray folders. */
      readonly unrelated: readonly string[];
      /** The source files of the seeded versions. */
      readonly sources: { readonly alpha: string; readonly beta: string; readonly external: string };
    }

    /** A purge scene with `daysLimit` 10 and `maxVersionsPerFile` 3 drops 4 of its versions. */
    const LIMITS = { daysLimit: 10, maxVersionsPerFile: 3 };

    /**
     * Folder mode in a fresh temp folder with `limits`, seeded with Node:
     * - alpha `src/purge-age.ts`: 20 days old (checkpoint), 5 days old, a minute old (checkpoint).
     * - beta `lib/purge-count.md`: five versions 1 to 5 minutes old, the 5 and 3 minute ones with sidecars.
     * - `commands/purge-outside.txt` of the outside folder (`outsidePath`) under `_external`: 30 days old and 2 days old,
     *   both with sidecars.
     * - Files that are no versions: `project.json` of both roots, `notes.txt` and `drafts/idea.md` in alpha's root,
     *   `lib/keep.txt` next to beta's versions, `readme.txt` in `_external`.
     */
    async function purgeScene(limits: { readonly daysLimit: number; readonly maxVersionsPerFile: number }): Promise<PurgeScene> {
      const folder = await useTempStorageFolder(cleanup, store, hooks, 'purge');
      await userSetting(cleanup, 'daysLimit', limits.daysLimit);
      await userSetting(cleanup, 'maxVersionsPerFile', limits.maxVersionsPerFile);
      const alpha = folderRootName(folderRoot('alpha'), nodePath);
      const beta = folderRootName(folderRoot('beta'), nodePath);
      const external = [EXTERNAL_FOLDER, ...externalRelativeDir(outsidePath('commands'), nodePath).split(nodePath.sep)].join('/');

      const seeded: Record<string, string> = {};
      const pastDaysLimit: string[] = [];
      const pastCount: string[] = [];
      const newer: string[] = [];
      const unrelated: string[] = [];
      const add = (list: string[], relative: string, text: string): void => {
        seeded[relative] = text;
        list.push(relative);
      };
      /** One version file, and its sidecar when `sidecar` is given, added to `list`. */
      const version = (list: string[], dir: string, name: string, ext: string, time: number, text: string, sidecar?: string): void => {
        const relative = `${dir}/${versionFileName(name, ext, time)}`;
        add(list, relative, text);
        if (sidecar !== undefined) {
          add(list, relative + META_SUFFIX, sidecar);
        }
      };

      version(pastDaysLimit, `${alpha}/src`, 'purge-age', '.ts', noonDaysAgo(20), 'alpha, 20 days ago\n', sidecarText('checkpoint', 'Before the old refactor'));
      version(newer, `${alpha}/src`, 'purge-age', '.ts', noonDaysAgo(5), 'alpha, 5 days ago\n');
      version(newer, `${alpha}/src`, 'purge-age', '.ts', minutesAgo(1), 'alpha, a minute ago\n', sidecarText('checkpoint', 'Kept'));

      version(pastCount, `${beta}/lib`, 'purge-count', '.md', minutesAgo(5), 'beta, 5 minutes ago\n', sidecarText('checkpoint', 'Oldest'));
      version(pastCount, `${beta}/lib`, 'purge-count', '.md', minutesAgo(4), 'beta, 4 minutes ago\n');
      version(newer, `${beta}/lib`, 'purge-count', '.md', minutesAgo(3), 'beta, 3 minutes ago\n', sidecarText('checkpoint', 'Third newest'));
      version(newer, `${beta}/lib`, 'purge-count', '.md', minutesAgo(2), 'beta, 2 minutes ago\n');
      version(newer, `${beta}/lib`, 'purge-count', '.md', minutesAgo(1), 'beta, a minute ago\n');

      version(pastDaysLimit, external, 'purge-outside', '.txt', noonDaysAgo(30), 'outside, 30 days ago\n', sidecarText('disk'));
      version(newer, external, 'purge-outside', '.txt', noonDaysAgo(2), 'outside, 2 days ago\n', sidecarText('checkpoint', 'Outside, kept'));

      add(unrelated, `${alpha}/${PROJECT_FILE}`, projectFileText('alpha', folderRoot('alpha')));
      add(unrelated, `${beta}/${PROJECT_FILE}`, projectFileText('beta', folderRoot('beta')));
      add(unrelated, `${alpha}/notes.txt`, 'not a version\n');
      add(unrelated, `${alpha}/drafts/idea.md`, 'a folder nobody versioned\n');
      add(unrelated, `${beta}/lib/keep.txt`, 'next to versions that go\n');
      add(unrelated, `${EXTERNAL_FOLDER}/readme.txt`, 'not a version either\n');
      writeFiles(folder, seeded);

      const sources = {
        alpha: projectPath('alpha', 'src', 'purge-age.ts'),
        beta: projectPath('beta', 'lib', 'purge-count.md'),
        external: outsidePath('commands', 'purge-outside.txt'),
      };
      // The store must see the seeded versions where the test put them, or the checks below prove nothing.
      assert.equal((await store.listVersions(sources.alpha)).length, 3, "setup: the store doesn't list alpha's seeded versions");
      assert.equal((await store.listVersions(sources.beta)).length, 5, "setup: the store doesn't list beta's seeded versions");
      assert.equal((await store.listVersions(sources.external)).length, 2, "setup: the store doesn't list the seeded versions in _external");
      return { folder, seeded, pastDaysLimit, pastCount, newer, unrelated, sources };
    }

    async function runPurge(): Promise<void> {
      await commands.executeCommand(COMMANDS.purge);
      await hooks.idle();
    }

    it('deletes the versions older than daysLimit with their sidecars, in a project and in _external', async () => {
      const scene = await purgeScene(LIMITS);

      await runPurge();

      const after = readFiles(scene.folder);
      assert.deepEqual(
        scene.pastDaysLimit.filter((relative) => relative in after),
        [],
        'versions or sidecars older than daysLimit are still there',
      );
    });

    it('deletes the oldest versions beyond maxVersionsPerFile with their sidecars', async () => {
      const scene = await purgeScene(LIMITS);

      await runPurge();

      const after = readFiles(scene.folder);
      assert.deepEqual(
        scene.pastCount.filter((relative) => relative in after),
        [],
        'versions or sidecars beyond maxVersionsPerFile are still there',
      );
    });

    it('keeps the newer versions and their sidecars with their bytes', async () => {
      const scene = await purgeScene(LIMITS);

      await runPurge();

      const after = readFiles(scene.folder);
      for (const relative of scene.newer) {
        assert.equal(after[relative], scene.seeded[relative], `${relative} is gone or changed`);
      }
    });

    it('leaves files and folders in the storage roots that are no versions alone', async () => {
      const scene = await purgeScene(LIMITS);

      await runPurge();

      const after = readFiles(scene.folder);
      for (const relative of scene.unrelated) {
        assert.equal(after[relative], scene.seeded[relative], `${relative} is gone or changed`);
      }
    });

    it('deletes nothing but the old versions and their sidecars', async () => {
      const scene = await purgeScene(LIMITS);

      await runPurge();

      assert.deepEqual(readFiles(scene.folder), withoutFiles(scene.seeded, [...scene.pastDaysLimit, ...scene.pastCount]));
    });

    it('leaves the store listing only the kept versions of each file', async () => {
      const scene = await purgeScene(LIMITS);

      await runPurge();

      const names = async (source: string): Promise<string[]> => (await store.listVersions(source)).map((version) => nodePath.basename(version.versionPath));
      const keptNames = (source: string): string[] => {
        const { name, ext } = nodePath.parse(source);
        return scene.newer
          .map((relative) => relative.slice(relative.lastIndexOf('/') + 1))
          .filter((file) => file.startsWith(`${name}_`) && file.endsWith(ext) && !file.endsWith(META_SUFFIX))
          .sort()
          .reverse();
      };
      assert.deepEqual(await names(scene.sources.alpha), keptNames(scene.sources.alpha), 'alpha');
      assert.deepEqual(await names(scene.sources.beta), keptNames(scene.sources.beta), 'beta');
      assert.deepEqual(await names(scene.sources.external), keptNames(scene.sources.external), '_external');
    });

    // HK-91: Purge applies the size limit too, which can take recent versions, so the message says "versions", not "old versions".
    it('HK-91: says how many versions it deleted, as "Purged N versions."', async () => {
      await purgeScene(LIMITS);

      await runPurge();

      assert.deepEqual(infos(), ['Purged 4 versions.'], `messages: ${JSON.stringify(messages)}`);
    });

    it('HK-91: says "Purged 1 version." when it deleted one', async () => {
      // No age limit and four versions per file: only beta's oldest, 5 minutes old, goes.
      await purgeScene({ daysLimit: 0, maxVersionsPerFile: 4 });

      await runPurge();

      assert.deepEqual(infos(), ['Purged 1 version.'], `messages: ${JSON.stringify(messages)}`);
    });

    it('says when there was nothing to purge', async () => {
      await purgeScene({ daysLimit: 365, maxVersionsPerFile: 0 });

      await runPurge();

      assert.deepEqual(infos(), ['No versions to purge.'], `messages: ${JSON.stringify(messages)}`);
    });

    it('deletes nothing when no version is past the limits', async () => {
      const scene = await purgeScene({ daysLimit: 365, maxVersionsPerFile: 0 });

      await runPurge();

      assert.deepEqual(readFiles(scene.folder), scene.seeded);
    });
  });

  describe('Relocate Project...', () => {
    /** What a relocate scene seeded in the storage folder. */
    interface RelocateScene {
      readonly folder: string;
      /** The root the moved project had. No folder is open there, and it doesn't exist. */
      readonly movedRoot: string;
      /** The moved project's storage root: `<folder>/<folderRootName(movedRoot)>`. */
      readonly oldRoot: string;
      /** The moved project's files in `oldRoot` other than `project.json`, relative with `/`. */
      readonly orphanFiles: Readonly<Record<string, string>>;
      /** beta's storage root in `folder`. */
      readonly betaRoot: string;
      /** The versions beta's storage root held before, relative with `/`, without `project.json`. */
      readonly betaFiles: Readonly<Record<string, string>>;
      /** Folders next to the roots that hold another tool's `project.json`, each with every file it holds. */
      readonly strangers: readonly { readonly dir: string; readonly root: string; readonly files: Readonly<Record<string, string>> }[];
    }

    /** The version of `src/app.ts` that both sides have under the same name in the clash scene. */
    const CLASH_NAME = 'app';

    /**
     * Folder mode in a fresh temp folder, seeded with Node:
     * - `orphan`: the storage root of `gamma`, whose folder moved away: its `project.json` names a root that isn't open,
     *   and it holds `src/app.ts` (two versions, the older one a checkpoint) and `README.md` (a disk version).
     * - beta's storage root with its `project.json` and a checkpoint of `src/util.ts`. With `clash`, also a version of
     *   `src/app.ts` with the same name as gamma's newer one and other bytes.
     * - `strangers`: `other-tool/`, whose `project.json` is `{"root": "/opt/other-tool/workspace"}`, and a folder named
     *   like the storage root of one path whose `project.json` names another. Each holds files of its own.
     */
    function relocateScene(folder: string, options: { readonly orphan: boolean; readonly strangers: boolean; readonly clash?: boolean }): RelocateScene {
      const parent = nodePath.dirname(folder);
      const movedRoot = nodePath.join(parent, `${nodePath.basename(folder)}-moved`, 'gamma');
      const oldRoot = nodePath.join(folder, folderRootName(movedRoot, nodePath));
      const older = minutesAgo(30);
      const newer = minutesAgo(20);
      const orphanFiles: Record<string, string> = options.orphan
        ? {
            [`src/${versionFileName(CLASH_NAME, '.ts', older)}`]: 'gamma app, first\n',
            [`src/${versionFileName(CLASH_NAME, '.ts', older)}${META_SUFFIX}`]: sidecarText('checkpoint', 'Before the move'),
            [`src/${versionFileName(CLASH_NAME, '.ts', newer)}`]: 'gamma app, second\n',
            [versionFileName('README', '.md', older)]: 'gamma readme\n',
            [`${versionFileName('README', '.md', older)}${META_SUFFIX}`]: sidecarText('disk'),
          }
        : {};
      if (options.orphan) {
        writeFiles(oldRoot, { ...orphanFiles, [PROJECT_FILE]: projectFileText('gamma', movedRoot) });
      }

      const betaRoot = nodePath.join(folder, folderRootName(folderRoot('beta'), nodePath));
      const betaFiles: Record<string, string> = {
        [`src/${versionFileName('util', '.ts', minutesAgo(40))}`]: 'beta util\n',
        [`src/${versionFileName('util', '.ts', minutesAgo(40))}${META_SUFFIX}`]: sidecarText('checkpoint', 'Beta before'),
        ...(options.clash === true ? { [`src/${versionFileName(CLASH_NAME, '.ts', newer)}`]: 'beta app, different bytes\n' } : {}),
      };
      writeFiles(betaRoot, { ...betaFiles, [PROJECT_FILE]: projectFileText('beta', folderRoot('beta')) });

      const strangers: RelocateScene['strangers'][number][] = [];
      if (options.strangers) {
        const otherToolRoot = '/opt/other-tool/workspace';
        strangers.push({
          dir: nodePath.join(folder, 'other-tool'),
          root: otherToolRoot,
          files: { [PROJECT_FILE]: `${JSON.stringify({ root: otherToolRoot })}\n`, 'data.txt': 'data of another tool\n', 'cache/blob.bin': 'cached\n' },
        });
        const namedFor = nodePath.join(parent, `${nodePath.basename(folder)}-elsewhere`, 'delta');
        const names = nodePath.join(parent, `${nodePath.basename(folder)}-elsewhere`, 'epsilon');
        strangers.push({
          dir: nodePath.join(folder, folderRootName(namedFor, nodePath)),
          root: names,
          files: { [PROJECT_FILE]: projectFileText('epsilon', names), 'notes.txt': 'not history of epsilon\n' },
        });
        for (const stranger of strangers) {
          writeFiles(stranger.dir, stranger.files);
        }
      }
      return { folder, movedRoot, oldRoot, orphanFiles, betaRoot, betaFiles, strangers };
    }

    /** Folder mode in a fresh temp folder with the scene of `options`. */
    async function sceneInTempFolder(options: { readonly orphan: boolean; readonly strangers: boolean; readonly clash?: boolean }): Promise<RelocateScene> {
      const folder = await useTempStorageFolder(cleanup, store, hooks, 'relocate');
      return relocateScene(folder, options);
    }

    /** Whether a pick offered an item that shows `path`. */
    function offers(call: PickCall | undefined, path: string): boolean {
      return (call?.items ?? []).some((item) => itemText(item).includes(path));
    }

    /**
     * Stubs the picks as a user who picks the moved project, then beta, on every run, and records every pick. Runs
     * after the first `runs` dismiss the first pick. A confirmation, should one come, is answered yes.
     */
    function pickMovedThenBeta(scene: RelocateScene, runs = Infinity): PickCall[] {
      stubConfirm(cleanup, hooks, true);
      return stubPick(cleanup, hooks, (items, call) => {
        if (Math.floor(call / 2) >= runs) {
          return undefined;
        }
        const wanted = call % 2 === 0 ? scene.movedRoot : folderRoot('beta');
        const index = items.findIndex((item) => itemText(item).includes(wanted));
        return index >= 0 ? index : undefined;
      });
    }

    async function runRelocate(): Promise<void> {
      await commands.executeCommand(COMMANDS.relocateProject);
      await hooks.idle();
    }

    /** The parsed `project.json` of a storage root. */
    function projectFileOf(root: string): { name?: unknown; root?: unknown } {
      return JSON.parse(fs.readFileSync(nodePath.join(root, PROJECT_FILE), 'utf8')) as { name?: unknown; root?: unknown };
    }

    it('offers the moved project first, then every open project', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: false });
      const picks = pickMovedThenBeta(scene);

      await runRelocate();

      assert.equal(picks.length, 2, `picks: ${JSON.stringify(picks.map((call) => call.items.map(itemText)))}`);
      assert.ok(offers(picks[0], scene.movedRoot), 'the first pick does not offer the moved project');
      assert.ok(offers(picks[1], folderRoot('alpha')) && offers(picks[1], folderRoot('beta')), 'the second pick does not offer alpha and beta');
    });

    it("moves the moved project's versions and sidecars into the picked project's storage root", async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      pickMovedThenBeta(scene);

      await runRelocate();

      const after = readFiles(scene.betaRoot);
      for (const [relative, text] of Object.entries(scene.orphanFiles)) {
        assert.equal(after[relative], text, `${relative} is not in beta's storage root with its bytes`);
      }
    });

    it('keeps the versions the picked project already had', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      pickMovedThenBeta(scene);

      await runRelocate();

      const after = readFiles(scene.betaRoot);
      for (const [relative, text] of Object.entries(scene.betaFiles)) {
        assert.equal(after[relative], text, `beta's ${relative} is gone or changed`);
      }
    });

    it('writes a project.json naming the picked project in its storage root', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      pickMovedThenBeta(scene);

      await runRelocate();

      const project = projectFileOf(scene.betaRoot);
      assert.equal(project.name, 'beta');
      assert.equal(project.root, folderRoot('beta'));
    });

    it('removes the old storage root once everything moved', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      pickMovedThenBeta(scene);

      await runRelocate();

      assert.ok(!fs.existsSync(scene.oldRoot), `${scene.oldRoot} is still there: ${JSON.stringify(readFiles(scene.oldRoot))}`);
    });

    it("lists the moved versions, with their kinds and notes, as history of the picked project's files", async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: false });
      pickMovedThenBeta(scene);

      await runRelocate();

      const versions = await store.listVersions(projectPath('beta', 'src', `${CLASH_NAME}.ts`));
      assert.deepEqual(
        versions.map((version) => ({ text: fs.readFileSync(version.versionPath, 'utf8'), kind: version.kind, note: version.note })),
        [
          { text: 'gamma app, second\n', kind: 'save', note: undefined },
          { text: 'gamma app, first\n', kind: 'checkpoint', note: 'Before the move' },
        ],
      );
    });

    it('says the history was moved', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: false });
      pickMovedThenBeta(scene);

      await runRelocate();

      assert.deepEqual(errors(), [], `messages: ${JSON.stringify(messages)}`);
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /Moved the history/);
    });

    it("leaves folders with another tool's project.json and their files untouched", async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      pickMovedThenBeta(scene);

      await runRelocate();

      for (const stranger of scene.strangers) {
        assert.deepEqual(readFiles(stranger.dir), stranger.files, `${stranger.dir} changed`);
      }
    });

    it('never offers a folder whose project.json comes from another tool', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      const picks = pickMovedThenBeta(scene);

      await runRelocate();

      const [otherTool] = scene.strangers;
      assert.ok(otherTool);
      assert.ok(offers(picks[0], scene.movedRoot), 'setup: the moved project was not offered');
      assert.ok(
        !offers(picks[0], otherTool.root) && !offers(picks[0], nodePath.basename(otherTool.dir)),
        `the pick offers ${otherTool.dir}: ${JSON.stringify(picks[0]?.items.map(itemText))}`,
      );
    });

    it('never offers a folder whose name is not the name and hash of the root its project.json gives', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      const picks = pickMovedThenBeta(scene);

      await runRelocate();

      const mismatched = scene.strangers[1];
      assert.ok(mismatched);
      assert.ok(offers(picks[0], scene.movedRoot), 'setup: the moved project was not offered');
      assert.ok(!offers(picks[0], mismatched.root), `the pick offers ${mismatched.dir}: ${JSON.stringify(picks[0]?.items.map(itemText))}`);
    });

    it('moves nothing when the moved project is not picked', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      const before = readFiles(scene.folder);
      stubPick(cleanup, hooks, () => undefined);

      await runRelocate();

      assert.deepEqual(readFiles(scene.folder), before);
    });

    it('moves nothing when no open project is picked', async () => {
      const scene = await sceneInTempFolder({ orphan: true, strangers: true });
      const before = readFiles(scene.folder);
      const picks = stubPick(cleanup, hooks, (items, call) => (call === 0 ? items.findIndex((item) => itemText(item).includes(scene.movedRoot)) : undefined));

      await runRelocate();

      assert.equal(picks.length, 2, 'setup: the second pick did not come');
      assert.deepEqual(readFiles(scene.folder), before);
    });

    it('says there are no moved projects and opens no pick when the storage folder holds none', async () => {
      await sceneInTempFolder({ orphan: false, strangers: false });
      const picks = stubPick(cleanup, hooks, () => 0);

      await runRelocate();

      assert.equal(picks.length, 0, 'ui.pick was called');
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /No moved projects/);
    });

    it("says there are no moved projects when the only other folders hold another tool's project.json", async () => {
      await sceneInTempFolder({ orphan: false, strangers: true });
      const picks = stubPick(cleanup, hooks, () => undefined);

      await runRelocate();

      assert.equal(picks.length, 0, `ui.pick was called with ${JSON.stringify(picks[0]?.items.map(itemText))}`);
      assert.equal(infos().length, 1, `messages: ${JSON.stringify(messages)}`);
      assert.match(infos()[0] ?? '', /No moved projects/);
    });

    describe('when a version clashes with a different one in the picked project', () => {
      /** The clashing version's path relative to both roots. */
      function clashing(scene: RelocateScene): string {
        const relative = Object.keys(scene.betaFiles).find((file) => file.startsWith(`src/${CLASH_NAME}_`));
        assert.ok(relative, 'setup: beta has no clashing version');
        return relative;
      }

      it('reports a partial move that says how many entries stayed', async () => {
        const scene = await sceneInTempFolder({ orphan: true, strangers: false, clash: true });
        pickMovedThenBeta(scene);

        await runRelocate();

        const said = [...infos(), ...warnings()];
        const partial = said.find((message) => /left|stayed/i.test(message));
        assert.ok(partial, `no message says what stayed: ${JSON.stringify(messages)}`);
        assert.match(partial, /\b1\b|\bone\b/i, 'the message does not say how many entries stayed');
      });

      it("keeps the clashing version in the old root and the picked project's version as it was", async () => {
        const scene = await sceneInTempFolder({ orphan: true, strangers: false, clash: true });
        pickMovedThenBeta(scene);

        await runRelocate();

        const relative = clashing(scene);
        assert.equal(readFiles(scene.betaRoot)[relative], scene.betaFiles[relative], "beta's version was replaced");
        assert.equal(readFiles(scene.oldRoot)[relative], scene.orphanFiles[relative], "gamma's version is not left in the old root");
      });

      it('moves the entries that do not clash', async () => {
        const scene = await sceneInTempFolder({ orphan: true, strangers: false, clash: true });
        pickMovedThenBeta(scene);

        await runRelocate();

        const after = readFiles(scene.betaRoot);
        for (const [relative, text] of Object.entries(withoutFiles(scene.orphanFiles, [clashing(scene)]))) {
          assert.equal(after[relative], text, `${relative} is not in beta's storage root with its bytes`);
        }
      });

      it('keeps the old root with its project.json and offers it again', async () => {
        const scene = await sceneInTempFolder({ orphan: true, strangers: false, clash: true });
        const picks = pickMovedThenBeta(scene, 1);

        await runRelocate();
        await runRelocate();

        assert.ok(fs.existsSync(nodePath.join(scene.oldRoot, PROJECT_FILE)), "the old root's project.json is gone");
        const project = projectFileOf(scene.oldRoot);
        assert.equal(project.root, scene.movedRoot, "the old root's project.json does not name the moved project");
        assert.ok(offers(picks[2], scene.movedRoot), `the second run does not offer the old root: ${JSON.stringify(messages)}`);
      });

      it('moves the rest on a retry once the clash is sorted out', async () => {
        const scene = await sceneInTempFolder({ orphan: true, strangers: false, clash: true });
        pickMovedThenBeta(scene);
        await runRelocate();
        // The user keeps gamma's version: beta's one goes.
        fs.rmSync(nodePath.join(scene.betaRoot, ...clashing(scene).split('/')));

        await runRelocate();

        assert.ok(!fs.existsSync(scene.oldRoot), `${scene.oldRoot} is still there: ${JSON.stringify(readFiles(scene.oldRoot))}`);
        assert.deepEqual(withoutFiles(readFiles(scene.betaRoot), [PROJECT_FILE]), {
          ...withoutFiles(scene.betaFiles, [clashing(scene)]),
          ...scene.orphanFiles,
        });
        assert.equal(projectFileOf(scene.betaRoot).root, folderRoot('beta'));
      });
    });

    describe('with history in month archives', () => {
      /** What an archived relocate scene seeded. */
      interface ArchivedScene {
        readonly scene: RelocateScene;
        /** gamma's archive in its old root, and beta's archive of the same month when there is a clash. */
        readonly oldArchive: string;
        readonly betaArchive: string;
        /** The entry of gamma's newer version of `src/app.ts`, which clashes with beta's in the clash scene. */
        readonly clashEntry: string;
      }

      /**
       * The scene of `relocateScene` with no plain orphan files: gamma's old root holds its `project.json` and one month
       * archive, written straight with the archive layer, with `src/app.ts` (an older checkpoint with a note and its
       * sidecar entry, and a newer save) and a `README.md` version. With `clash`, beta's root holds an archive of the
       * same month with a version of `src/app.ts` under the newer one's name and other bytes.
       */
      async function archivedScene(clash: boolean): Promise<ArchivedScene> {
        const scene = await sceneInTempFolder({ orphan: false, strangers: false });
        // Whole seconds of one month: the archive of a month holds only versions of that month.
        const month = new Date();
        const older = new Date(month.getFullYear(), month.getMonth(), 1, 9, 0, 0).getTime();
        const newer = new Date(month.getFullYear(), month.getMonth(), 1, 10, 0, 0).getTime();
        const monthName = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}`;
        const olderApp = `src/${versionFileName(CLASH_NAME, '.ts', older)}`;
        const clashEntry = `src/${versionFileName(CLASH_NAME, '.ts', newer)}`;
        writeFiles(scene.oldRoot, { [PROJECT_FILE]: projectFileText('gamma', scene.movedRoot) });
        const oldArchive = nodePath.join(scene.oldRoot, archiveFileName(monthName));
        await writeArchive(oldArchive, {
          [olderApp]: 'gamma app, first\n',
          [`${olderApp}${META_SUFFIX}`]: sidecarText('checkpoint', 'Before the move'),
          [clashEntry]: 'gamma app, second\n',
          [versionFileName('README', '.md', older)]: 'gamma readme\n',
        });
        const betaArchive = nodePath.join(scene.betaRoot, archiveFileName(monthName));
        if (clash) {
          await writeArchive(betaArchive, { [clashEntry]: 'beta app, different bytes\n' });
        }
        return { scene, oldArchive, betaArchive, clashEntry };
      }

      it("lists the moved project's archived versions, with their kinds, notes and bytes, as history of the picked project's files", async () => {
        const { scene } = await archivedScene(false);
        pickMovedThenBeta(scene);

        await runRelocate();

        const versions = await store.listVersions(projectPath('beta', 'src', `${CLASH_NAME}.ts`));
        const listed: { text: string; kind: string; note: string | undefined }[] = [];
        for (const version of versions) {
          listed.push({ text: await versionText(store, version), kind: version.kind, note: version.note });
        }
        assert.deepEqual(listed, [
          { text: 'gamma app, second\n', kind: 'save', note: undefined },
          { text: 'gamma app, first\n', kind: 'checkpoint', note: 'Before the move' },
        ]);
        for (const version of versions) {
          const archived = archivedAt(version.versionPath);
          assert.ok(archived, `${version.versionPath} is not in a month's archive`);
          assert.equal(nodePath.dirname(archived.archivePath), scene.betaRoot, `${version.versionPath} is not in beta's storage root`);
        }
      });

      it('removes the old storage root once its archive moved', async () => {
        const { scene } = await archivedScene(false);
        pickMovedThenBeta(scene);

        await runRelocate();

        assert.ok(!fs.existsSync(scene.oldRoot), `${scene.oldRoot} is still there: ${JSON.stringify(Object.keys(readFiles(scene.oldRoot)))}`);
      });

      it("HK-13: keeps the old root's project.json and the clashing version in its archive while that version stays there", async () => {
        const { scene, oldArchive, betaArchive, clashEntry } = await archivedScene(true);
        pickMovedThenBeta(scene);

        await runRelocate();

        assert.equal(projectFileOf(scene.oldRoot).root, scene.movedRoot, "the old root's project.json is gone or names another root");
        const reader = archiveReader();
        assert.equal(new TextDecoder().decode(await reader.readEntry(oldArchive, clashEntry)), 'gamma app, second\n', "gamma's clashing version left the old root");
        assert.equal(new TextDecoder().decode(await reader.readEntry(betaArchive, clashEntry)), 'beta app, different bytes\n', "beta's version was replaced");
      });
    });
  });
});
