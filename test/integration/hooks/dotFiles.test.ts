// Dot files and the default excludes, in the window with folders. A file whose path inside its workspace folder (or full
// path, outside the folders) has a name that starts with a dot gets no history from saves or changes on disk
// (`historyKeeper.excludeDotFiles`), unless `historyKeeper.includeDotFiles` lists it. Generated files the default
// `historyKeeper.exclude` names get none either. Save Checkpoint still keeps a version, Restore asks about a dot file by
// the setting that keeps it out, and the watched set of outside files leaves outside dot files out. Each test works in a
// fresh folder of its own and checks a plain file next to the dot file, so a test can't pass because nothing works.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, RelativePattern, Uri, window, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import { DEFAULT_SETTINGS, type Version } from '../../../src/model';
import { addVersions, stubConfirm, stubInput, TEST_LOCALE, versionTarget } from '../commands/helpers';
import {
  Cleanup,
  closeAllEditors,
  editAndSave,
  hooksFixture,
  outsidePath,
  projectPath,
  recordMessages,
  sleep,
  versionsOf,
  versionText,
  type HooksFixture,
} from './helpers';
import { logMark, storeLogLinesSince } from '../storage/archiveHelpers';
import { extensionApi } from '../storage/sizeTrimHelpers';
import { freshFolder, untilWatched, waitForDiskVersion } from './outsideWatch';
import { kindsOf, only, recordAsk, settle, uniqueName } from './scenario';

describe('dot files and the default excludes', function () {
  // A save of a control file and of the file under test, or a change on disk with its quiet time and burst hold.
  this.timeout(40000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  /** This test's own folder under `alpha/hooks/`, removed on clean-up. */
  let folder: string;

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async function () {
    await closeAllEditors();
    await cleanup.setting('mergeWindow', 0);
    await cleanup.setting('enabled', 'always');
    const name = uniqueName((this.currentTest?.title ?? 'test').replace(/[^a-z]+/gi, '-').slice(0, 24), '');
    folder = freshFolder(cleanup, projectPath('alpha', 'hooks'), name);
  });

  afterEach(async () => {
    try {
      await fixture.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /** A file at `relative` in this test's folder, holding `text`, removed with its history on clean-up. */
  function fileAt(relative: string, text: string): string {
    const path = Uri.file(nodePath.join(folder, ...relative.split('/'))).fsPath;
    cleanup.writeFile(fixture.store, path, text);
    return path;
  }

  /** Saves `text` into a plain file next to the file under test and checks it got a save version: the hooks work here. */
  async function controlSave(): Promise<void> {
    const control = fileAt('control.txt', 'control\n');
    await editAndSave(fixture.hooks, control, 'control saved\n');
    const kinds = kindsOf(await versionsOf(fixture.store, control));
    assert.ok(kinds.includes('save'), `setup not reached: the save of the control file kept no version (${kinds.join(', ')})`);
  }

  /** Changes on disk stay out of the save tests. */
  async function withoutDiskCapture(): Promise<void> {
    await cleanup.setting('captureExternalChanges', 'off');
  }

  describe('saves', () => {
    it('keeps no version of a saved .env', async () => {
      await withoutDiskCapture();
      await controlSave();
      const env = fileAt('.env', 'KEY=before\n');

      await editAndSave(fixture.hooks, env, 'KEY=after\n');

      assert.deepEqual(kindsOf(await versionsOf(fixture.store, env)), []);
    });

    it('keeps no version of a saved file in a dot folder, .notes/todo.md', async () => {
      await withoutDiskCapture();
      await controlSave();
      const todo = fileAt('.notes/todo.md', 'before\n');

      await editAndSave(fixture.hooks, todo, 'after\n');

      assert.deepEqual(kindsOf(await versionsOf(fixture.store, todo)), []);
    });

    it('keeps a save version of .github/workflows/ci.yml, which the default exceptions list', async () => {
      await withoutDiskCapture();
      const ci = fileAt('.github/workflows/ci.yml', 'on: push\n');

      await editAndSave(fixture.hooks, ci, 'on: [push, pull_request]\n');

      const save = only((await versionsOf(fixture.store, ci)).filter((version) => version.kind === 'save'), 'save version of ci.yml');
      assert.equal(await versionText(fixture.store, save), 'on: [push, pull_request]\n');
    });

    it('keeps no version of a saved __pycache__/x.pyc, which the default exclude lists', async () => {
      await withoutDiskCapture();
      await controlSave();
      const pyc = fileAt('__pycache__/x.pyc', 'compiled\n');

      await editAndSave(fixture.hooks, pyc, 'compiled again\n');

      assert.deepEqual(kindsOf(await versionsOf(fixture.store, pyc)), []);
    });

    it('keeps no version of a saved build.log, which the default exclude lists', async () => {
      await withoutDiskCapture();
      await controlSave();
      const log = fileAt('build.log', 'line 1\n');

      await editAndSave(fixture.hooks, log, 'line 1\nline 2\n');

      assert.deepEqual(kindsOf(await versionsOf(fixture.store, log)), []);
    });

    it('keeps a save version of a saved .env when excludeDotFiles is false', async () => {
      await withoutDiskCapture();
      await cleanup.setting('excludeDotFiles', false);
      const env = fileAt('.env', 'KEY=before\n');

      await editAndSave(fixture.hooks, env, 'KEY=after\n');

      const save = only((await versionsOf(fixture.store, env)).filter((version) => version.kind === 'save'), 'save version of .env with the dot rule off');
      assert.equal(await versionText(fixture.store, save), 'KEY=after\n');
    });

    it('keeps a save version of a saved .env that an includeDotFiles exception lists', async () => {
      await withoutDiskCapture();
      await cleanup.setting('includeDotFiles', [...DEFAULT_SETTINGS.includeDotFiles, '**/.env']);
      const env = fileAt('.env', 'KEY=before\n');

      await editAndSave(fixture.hooks, env, 'KEY=after\n');

      assert.ok(kindsOf(await versionsOf(fixture.store, env)).includes('save'), 'no save version of the excepted .env');
    });

    // On POSIX a backslash is part of a name, so `report\.draft.txt` is one plain file with no dot at the start.
    it('HK-63: keeps a save version of report\\.draft.txt, a POSIX name with a backslash before a dot', async function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      await withoutDiskCapture();
      const report = fileAt('report\\.draft.txt', 'draft 1\n');

      await editAndSave(fixture.hooks, report, 'draft 2\n');

      const save = only((await versionsOf(fixture.store, report)).filter((version) => version.kind === 'save'), 'save version of report\\.draft.txt');
      assert.equal(await versionText(fixture.store, save), 'draft 2\n');
    });

    it('HK-63: keeps no version of a saved file in a real hidden folder, .hidden/a.txt', async () => {
      await withoutDiskCapture();
      await controlSave();
      const hidden = fileAt('.hidden/a.txt', 'before\n');

      await editAndSave(fixture.hooks, hidden, 'after\n');

      assert.deepEqual(kindsOf(await versionsOf(fixture.store, hidden)), []);
    });

    it('keeps a checkpoint of .env from Save Checkpoint', async () => {
      const env = fileAt('.env', 'KEY=value\n');
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(env)));
      stubInput(cleanup, fixture.hooks, 'before the agent edits');
      recordMessages(cleanup, fixture.hooks);

      await commands.executeCommand(COMMANDS.saveCheckpoint);
      await fixture.hooks.idle();

      const checkpoint = only((await versionsOf(fixture.store, env)).filter((version) => version.kind === 'checkpoint'), 'checkpoint of .env');
      assert.equal(await versionText(fixture.store, checkpoint), 'KEY=value\n');
    });
  });

  describe('changes on disk', () => {
    it('keeps no disk version of a .env changed on disk, while a plain file changed in the same step gets one', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'all');
      // Both files exist and are quiet before the step, so the step is a change of each.
      const env = fileAt('.env', 'KEY=before\n');
      const control = fileAt('control.txt', 'before\n');
      await settle(hooks, 3500);

      fs.writeFileSync(env, 'KEY=changed by another program\n');
      fs.writeFileSync(control, 'changed by another program\n');

      await waitForDiskVersion(store, control, 'changed by another program\n');
      await settle(hooks, 3000);
      assert.deepEqual(kindsOf(await versionsOf(store, env)), [], 'the change on disk of .env got a version');
    });

    it('keeps no disk version of a .env open in an editor that changes on disk in tracked mode, while an open plain file gets one', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'tracked');
      const env = fileAt('.env', 'KEY=before\n');
      const control = fileAt('control.txt', 'before\n');
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(env)), { preview: false });
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(control)), { preview: false });

      fs.writeFileSync(env, 'KEY=changed while open\n');
      fs.writeFileSync(control, 'changed while open\n');

      await waitForDiskVersion(store, control, 'changed while open\n');
      await settle(hooks, 3000);
      assert.deepEqual(kindsOf(await versionsOf(store, env)), [], 'the change on disk of the open .env got a version');
    });

    // The limit on backslash names is for files outside the workspace: the workspace folders' own watcher reports them.
    it('HK-63: keeps a disk version of a project file report\\.draft.txt changed on disk, a POSIX name with a backslash before a dot', async function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'all');
      const report = fileAt('report\\.draft.txt', 'draft 1\n');
      await settle(hooks, 3500);
      const reported = watchReported(report);
      const api = await extensionApi();
      const mark = logMark(api);

      fs.writeFileSync(report, 'draft 2 from another program\n');

      try {
        await waitForDiskVersion(store, report, 'draft 2 from another program\n');
      } catch (error) {
        // Where the change got lost: VS Code never reported it, or the hooks or the store saw it and left it.
        const lines = storeLogLinesSince(api, mark);
        const naming = lines.filter((line) => line.includes(nodePath.basename(report)));
        const shown = naming.length > 0 ? `the store and hooks lines since the write that name the file: ${JSON.stringify(naming)}` : `no store or hooks line since the write names the file; all of them: ${JSON.stringify(lines)}`;
        assert.fail(`${error instanceof Error ? error.message : String(error)}\n${reported()}\n${shown}`);
      }
    });

    /**
     * A watcher of the test's own on the folder of `path`, started before the change on disk. It counts the change and
     * create events VS Code reports for exactly that path, so a failure can say whether the change reached the window.
     * The name holds a backslash, a glob escape, so the watcher takes every file of the folder and compares paths.
     */
    function watchReported(path: string): () => string {
      const counts = { change: 0, create: 0 };
      const watcher = workspace.createFileSystemWatcher(new RelativePattern(Uri.file(nodePath.dirname(path)), '*'), false, false, true);
      cleanup.defer(() => watcher.dispose());
      watcher.onDidChange((uri) => {
        if (uri.fsPath === path) {
          counts.change++;
        }
      });
      watcher.onDidCreate((uri) => {
        if (uri.fsPath === path) {
          counts.create++;
        }
      });
      return () => `the test's own watcher saw ${counts.change} change and ${counts.create} create event(s) for ${path}`;
    }
  });

  describe('Restore Version... of a dot file', () => {
    const WITHOUT_COPY = 'Restore Without a Copy';
    const KEEP_COPY = 'Restore and Keep a Copy';
    const CURRENT = 'KEY=current ✓\n';
    const FIRST = 'KEY=first\n';

    /** `.env` holding CURRENT, with versions FIRST (older) and a newer one, kept through the store. */
    async function envWithVersions(): Promise<{ path: string; older: Version }> {
      await cleanup.setting('dateLocale', TEST_LOCALE);
      // Node writes here must not turn into `disk` versions.
      await cleanup.setting('captureExternalChanges', 'off');
      const path = fileAt('.env', CURRENT);
      const [older, newer] = await addVersions(fixture.store, path, [FIRST, 'KEY=second\n']);
      assert.ok(older && newer, 'setup: the versions of .env were not kept');
      return { path, older };
    }

    it('asks a question that names .env, historyKeeper.excludeDotFiles and the version time', async () => {
      const { path, older } = await envWithVersions();
      stubConfirm(cleanup, fixture.hooks, true);
      const asks = recordAsk(cleanup, fixture.hooks, undefined);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await fixture.hooks.idle();

      assert.equal(asks.length, 1, 'ui.ask was not called once');
      assert.equal(
        asks[0]?.message,
        `${nodePath.basename(path)} gets no history (historyKeeper.excludeDotFiles). Restore the version from ${formatVersionTime(older.time, TEST_LOCALE)}?`,
      );
      assert.equal(asks[0]?.modal, true, 'the question is not modal');
    });

    it('offers Restore Without a Copy and Restore and Keep a Copy for a dot file, and Cancel changes nothing', async () => {
      const { path, older } = await envWithVersions();
      const confirms = stubConfirm(cleanup, fixture.hooks, true);
      const asks = recordAsk(cleanup, fixture.hooks, undefined);
      const before = await versionsOf(fixture.store, path);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await fixture.hooks.idle();

      assert.deepEqual(asks[0]?.actions, [WITHOUT_COPY, KEEP_COPY]);
      assert.equal(confirms.length, 0, 'the usual restore question was asked too');
      assert.equal(fs.readFileSync(path, 'utf8'), CURRENT, 'Cancel changed the file');
      assert.deepEqual(
        (await versionsOf(fixture.store, path)).map((version) => version.versionPath),
        before.map((version) => version.versionPath),
        'Cancel changed the versions',
      );
    });

    it('restores the version of a dot file and keeps the current content as a version with Restore and Keep a Copy', async () => {
      const { path, older } = await envWithVersions();
      stubConfirm(cleanup, fixture.hooks, true);
      const asks = recordAsk(cleanup, fixture.hooks, KEEP_COPY);

      await commands.executeCommand(COMMANDS.restore, versionTarget(older));
      await fixture.hooks.idle();

      assert.equal(asks.length, 1, 'ui.ask was not called once');
      assert.equal(fs.readFileSync(path, 'utf8'), FIRST, 'the version was not restored');
      const safety = only((await versionsOf(fixture.store, path)).filter((version) => version.kind === 'beforeRestore'), 'copy of the current content');
      assert.equal(await versionText(fixture.store, safety), CURRENT);
    });
  });

  describe('outside dot files and the watched set', () => {
    /** This test's own folder for outside files, removed on clean-up. */
    let outside: string;

    beforeEach(async function () {
      await cleanup.setting('captureExternalChanges', 'tracked');
      await cleanup.setting('watchOutsideFiles', true);
      const name = uniqueName((this.currentTest?.title ?? 'test').replace(/[^a-z]+/gi, '-').slice(0, 24), '');
      outside = freshFolder(cleanup, outsidePath('dot'), name);
    });

    /** An outside file at `relative` in this test's outside folder, removed with its history on clean-up. */
    function outsideFileAt(relative: string, text: string): string {
      const path = Uri.file(nodePath.join(outside, ...relative.split('/'))).fsPath;
      cleanup.writeFile(fixture.store, path, text);
      return path;
    }

    /**
     * Opens an outside dot file `.config/tool.json` and a plain outside file next to it, each in a tab, and waits until
     * the plain one is watched, so the watched set has been rebuilt with both tabs.
     */
    async function openBoth(): Promise<{ dot: string; plain: string }> {
      const dot = outsideFileAt('.config/tool.json', '{}\n');
      const plain = outsideFileAt('tool.json', '{}\n');
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(dot)), { preview: false });
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(plain)), { preview: false });
      await untilWatched(fixture.hooks, plain);
      // One more rebuild could still be on its way for the tab opened first.
      await sleep(500);
      return { dot, plain };
    }

    it('leaves an outside file in a dot folder that is open in a tab out of the watched set', async () => {
      const { dot } = await openBoth();

      assert.ok(!fixture.hooks.watchedOutsideFiles().includes(dot), `${dot} is in the watched set of outside files`);
    });

    it('watches the outside dot file once includeDotFiles gains an exception for it', async () => {
      const { dot } = await openBoth();
      assert.ok(!fixture.hooks.watchedOutsideFiles().includes(dot), `setup not reached: ${dot} is watched before the exception`);

      await cleanup.setting('includeDotFiles', [...DEFAULT_SETTINGS.includeDotFiles, '**/.config/tool.json']);

      await untilWatched(fixture.hooks, dot);
    });

    it('watches the outside dot file once excludeDotFiles is turned off', async () => {
      const { dot } = await openBoth();
      assert.ok(!fixture.hooks.watchedOutsideFiles().includes(dot), `setup not reached: ${dot} is watched while the dot rule is on`);

      await cleanup.setting('excludeDotFiles', false);

      await untilWatched(fixture.hooks, dot);
    });

    // The rule lets the backslash name into the watched set. VS Code's own watcher doesn't report a change to it (an
    // accepted limit, in the README and the agents guide), so the test checks the rule's decision, and a plain sibling
    // in the same folder shows the watcher itself works.
    it('HK-63: watches an outside report\\.draft.txt open in a tab, a POSIX name with a backslash before a dot, next to a plain sibling that gets a disk version', async function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      const report = outsideFileAt('report\\.draft.txt', 'draft 1\n');
      const sibling = outsideFileAt('report.txt', 'report 1\n');
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(report)), { preview: false });
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(sibling)), { preview: false });
      await untilWatched(fixture.hooks, report);
      await untilWatched(fixture.hooks, sibling);

      fs.writeFileSync(report, 'draft 2 from another program\n');
      fs.writeFileSync(sibling, 'report 2 from another program\n');

      await waitForDiskVersion(fixture.store, sibling, 'report 2 from another program\n');
    });
  });
});
