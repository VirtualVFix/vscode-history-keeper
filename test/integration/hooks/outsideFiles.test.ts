// Watched outside files (`historyKeeper.watchOutsideFiles`): a file outside every workspace folder that is open in a
// tab, or got a version in this window, gets a `disk` version when another program changes it. One watcher per parent
// folder sees the other files there too, and their events are dropped before any rule or burst count. Each test sets
// `mergeWindow` to 0, so the time window never holds a version back.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { Uri, window, workspace } from 'vscode';
import { EXPECTED_WRITE_MS } from '../../../src/core/rules/expectedWrites';
import { DEFAULT_SETTINGS } from '../../../src/model';
import { Cleanup, closeAllEditors, editAndSave, hooksFixture, outsidePath, sleep, versionsOf, waitFor, type HooksFixture } from './helpers';
import {
  assertNoChangeSeen,
  freshFolder,
  hasVersionWith,
  replaceAtomically,
  storedRecent,
  untilNotWatched,
  untilWatched,
  waitForDiskVersion,
  writeLanded,
  writeUntilSeen,
} from './outsideWatch';
import { hooksFile, settle, uniqueName } from './scenario';

describe('outside files: changes on disk', function () {
  // A control change (event, quiet time, burst hold) and then the change under test.
  this.timeout(45000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  let folder: string;

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async function () {
    await closeAllEditors();
    await cleanup.setting('mergeWindow', 0);
    await cleanup.setting('enabled', 'always');
    await cleanup.setting('captureExternalChanges', 'tracked');
    const name = uniqueName((this.currentTest?.title ?? 'test').replace(/[^a-z]+/gi, '-').slice(0, 24), '');
    folder = freshFolder(cleanup, outsidePath('watch'), name);
  });

  afterEach(async () => {
    try {
      await fixture.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /** A new file in this test's outside folder, holding `text`, removed with its history on clean-up. */
  function outsideFile(name: string, text = 'first\n'): string {
    const file = Uri.file(nodePath.join(folder, name)).fsPath;
    cleanup.writeFile(fixture.store, file, text);
    return file;
  }

  /** Opens `path` in a tab and waits until it is watched. */
  async function openWatched(path: string): Promise<void> {
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(path)));
    await untilWatched(fixture.hooks, path);
  }

  /** Saves `text` into `path` in VS Code, closes every tab, and waits until the save can't explain a change any more. */
  async function saveAndClose(path: string, text: string): Promise<void> {
    await editAndSave(fixture.hooks, path, text);
    const kinds = (await versionsOf(fixture.store, path)).map((version) => version.kind);
    assert.ok(kinds.includes('save'), `setup not reached: the save of ${path} kept no version (${kinds.join(', ')})`);
    await closeAllEditors();
    await sleep(EXPECTED_WRITE_MS + 500);
  }

  /** Proves the watcher of `path` works: a change gets a `disk` version. */
  async function control(path: string): Promise<void> {
    await writeUntilSeen(fixture.hooks, path, 'control change\n');
    await waitForDiskVersion(fixture.store, path, 'control change\n');
  }

  it('keeps a disk version when an outside file open in a tab changes on disk', async () => {
    const file = outsideFile('open.txt');
    await openWatched(file);

    await writeUntilSeen(fixture.hooks, file, 'changed by another program\n');

    await waitForDiskVersion(fixture.store, file, 'changed by another program\n');
  });

  it('keeps a disk version when an outside file saved in VS Code and then closed changes on disk', async () => {
    const file = outsideFile('saved.txt');
    await saveAndClose(file, 'saved in VS Code\n');
    await untilWatched(fixture.hooks, file);

    await writeUntilSeen(fixture.hooks, file, 'changed after closing\n');

    await waitForDiskVersion(fixture.store, file, 'changed after closing\n');
  });

  it('keeps a disk version when an outside file saved in VS Code and then closed is replaced atomically on disk', async () => {
    const file = outsideFile('atomic.txt');
    await saveAndClose(file, 'saved in VS Code\n');
    await untilWatched(fixture.hooks, file);

    await writeUntilSeen(fixture.hooks, file, 'replaced by another program\n', replaceAtomically);

    await waitForDiskVersion(fixture.store, file, 'replaced by another program\n');
  });

  it('keeps no version of another file in the same outside folder that changes on disk, even when every change is captured', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'all');
    const watched = outsideFile('watched.txt');
    await openWatched(watched);
    await control(watched);
    const other = Uri.file(nodePath.join(folder, 'other.txt')).fsPath;
    cleanup.forget(store, other);
    const from = hooks.logged.length;

    writeLanded(other, 'written next to a watched file\n');
    await settle(hooks, 3000);

    assert.equal((await versionsOf(store, other)).length, 0, `${other} got a version`);
    assertNoChangeSeen(hooks, other, from);
  });

  it('does not count changes of other files in a watched outside folder toward a burst', async () => {
    const { store, hooks } = fixture;
    // Runs last: lets any burst end (3 s without events), so the next test starts outside it.
    cleanup.defer(() => settle(hooks, 3500));
    await cleanup.setting('captureExternalChanges', 'all');
    const watched = outsideFile('watched.txt');
    await openWatched(watched);
    await control(watched);
    const others = Array.from({ length: 25 }, (_, index) => Uri.file(nodePath.join(folder, `other-${index}.txt`)).fsPath);
    for (const other of others) {
      cleanup.forget(store, other);
    }
    const from = hooks.logged.length;

    for (const other of others) {
      writeLanded(other, `burst file ${other}\n`);
    }
    writeLanded(watched, 'changed among 25 other files\n');
    await settle(hooks, 4500);

    const burstLines = hooks.logged.slice(from).filter((line) => /more than 20 files/.test(line));
    assert.deepEqual(burstLines, [], 'changes of files outside the watched set started a burst');
    await waitForDiskVersion(store, watched, 'changed among 25 other files\n');
    for (const other of others) {
      assert.equal((await versionsOf(store, other)).length, 0, `${other} got a version`);
    }
  });

  it('keeps no version of an outside file open in a tab when watchOutsideFiles is false', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('switched-off.txt');
    await openWatched(file);
    await control(file);

    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, file);
    const from = hooks.logged.length;
    writeLanded(file, 'changed while watching is off\n');
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'changed while watching is off\n'), false, 'the change got a version');
    assertNoChangeSeen(hooks, file, from);
  });

  it('keeps no version of an outside file open in a tab that exclude matches', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile(uniqueName('hk-watch-excluded', '.txt'));
    await openWatched(file);
    await control(file);

    await cleanup.setting('exclude', [...DEFAULT_SETTINGS.exclude, '**/hk-watch-excluded-*']);
    await untilNotWatched(hooks, file);
    const from = hooks.logged.length;
    writeLanded(file, 'changed while excluded\n');
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'changed while excluded\n'), false, 'the change got a version');
    assertNoChangeSeen(hooks, file, from);
  });

  it('keeps no version of an outside file open in a tab when captureExternalChanges is off', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('capture-off.txt');
    await openWatched(file);
    await control(file);

    await cleanup.setting('captureExternalChanges', 'off');
    await untilNotWatched(hooks, file);
    const from = hooks.logged.length;
    writeLanded(file, 'changed while capture is off\n');
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'changed while capture is off\n'), false, 'the change got a version');
    assertNoChangeSeen(hooks, file, from);
  });

  it('keeps no version of an outside file open in a tab when enabled is workspace', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('workspace-only.txt');
    await openWatched(file);
    await control(file);

    await cleanup.setting('enabled', 'workspace');
    await untilNotWatched(hooks, file);
    const from = hooks.logged.length;
    writeLanded(file, 'changed while only workspace files get history\n');
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'changed while only workspace files get history\n'), false, 'the change got a version');
    assertNoChangeSeen(hooks, file, from);
  });

  it('watches the file again when watchOutsideFiles is turned back on', async () => {
    const file = outsideFile('back-on.txt');
    await openWatched(file);
    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(fixture.hooks, file);

    await cleanup.setting('watchOutsideFiles', true);
    await untilWatched(fixture.hooks, file);
    await writeUntilSeen(fixture.hooks, file, 'changed after turning it back on\n');

    await waitForDiskVersion(fixture.store, file, 'changed after turning it back on\n');
  });
});

describe('outside files: the watched set and the recent list', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  let folder: string;

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async function () {
    await closeAllEditors();
    await cleanup.setting('mergeWindow', 0);
    await cleanup.setting('enabled', 'always');
    await cleanup.setting('captureExternalChanges', 'tracked');
    const name = uniqueName((this.currentTest?.title ?? 'test').replace(/[^a-z]+/gi, '-').slice(0, 24), '');
    folder = freshFolder(cleanup, outsidePath('watch'), name);
  });

  afterEach(async () => {
    try {
      await fixture.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  function outsideFile(name: string, text = 'first\n'): string {
    const file = Uri.file(nodePath.join(folder, name)).fsPath;
    cleanup.writeFile(fixture.store, file, text);
    return file;
  }

  /**
   * The recent list without the paths of other tests and of the workspace file: a settings change saves the workspace
   * file, an outside file with history, so it can land anywhere in the list. Order assertions look at this test's own
   * folder only.
   */
  function ownRecent(): string[] {
    const own = Uri.file(folder).fsPath + nodePath.sep;
    return storedRecent(fixture.hooks).filter((path) => path.startsWith(own));
  }

  it('leaves a file inside a workspace folder that is open in a tab out of the watched set', async () => {
    const inside = hooksFile('alpha', 'watch-inside', '.txt');
    cleanup.writeFile(fixture.store, inside, 'inside\n');
    const outside = outsideFile('outside.txt');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(inside)), { preview: false });
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(outside)), { preview: false });

    await untilWatched(fixture.hooks, outside);

    assert.ok(!fixture.hooks.watchedOutsideFiles().includes(inside), `${inside} is in the watched set of outside files`);
  });

  it('leaves an outside file that is neither open nor has a version in this window out of the watched set', async () => {
    const lone = outsideFile('lone.txt');
    const open = outsideFile('open.txt');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(open)));

    await untilWatched(fixture.hooks, open);

    assert.ok(!fixture.hooks.watchedOutsideFiles().includes(lone), `${lone} is in the watched set`);
  });

  it('keeps an outside file in the watched set after its tab closes, once it was saved', async () => {
    const file = outsideFile('saved.txt');
    await editAndSave(fixture.hooks, file, 'saved in VS Code\n');
    await closeAllEditors();

    await untilWatched(fixture.hooks, file);
  });

  it('drops an outside file that was only open, never saved, from the watched set when its tab closes', async () => {
    const file = outsideFile('only-open.txt');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));
    await untilWatched(fixture.hooks, file);

    await closeAllEditors();

    await untilNotWatched(fixture.hooks, file);
  });

  it('puts an outside file saved in VS Code first in the recent list in workspaceState', async () => {
    const first = outsideFile('first.txt');
    const second = outsideFile('second.txt');

    await editAndSave(fixture.hooks, first, 'saved first\n');
    await editAndSave(fixture.hooks, second, 'saved second\n');

    await waitFor(() => storedRecent(fixture.hooks).includes(first), `${first} to join the recent list`, 5000);
    assert.deepEqual(ownRecent(), [second, first]);
  });

  it('moves an outside file saved again to the front of the recent list without listing it twice', async () => {
    const first = outsideFile('first.txt');
    const second = outsideFile('second.txt');
    await editAndSave(fixture.hooks, first, 'saved first\n');
    await editAndSave(fixture.hooks, second, 'saved second\n');

    await editAndSave(fixture.hooks, first, 'saved first again\n');

    await waitFor(() => ownRecent()[0] === first, `${first} to come first in the recent list again`, 5000);
    assert.deepEqual(ownRecent(), [first, second]);
    assert.equal(storedRecent(fixture.hooks).filter((path) => path === first).length, 1, `${first} is listed more than once`);
  });

  it('puts an outside file that got a disk version in the recent list and keeps watching it after its tab closes', async () => {
    const file = outsideFile('disk.txt');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));
    await untilWatched(fixture.hooks, file);
    await writeUntilSeen(fixture.hooks, file, 'changed by another program\n');
    await waitForDiskVersion(fixture.store, file, 'changed by another program\n');

    await waitFor(() => ownRecent()[0] === file, `${file} to come first in the recent list`, 5000);
    await closeAllEditors();
    await untilWatched(fixture.hooks, file);
  });

  it('leaves a file inside a workspace folder out of the recent list when it is saved', async () => {
    const inside = hooksFile('alpha', 'watch-recent-inside', '.txt');
    cleanup.writeFile(fixture.store, inside, 'inside\n');

    await editAndSave(fixture.hooks, inside, 'saved inside\n');

    const stored = fixture.hooks.storedOutsideFiles();
    assert.ok(stored === undefined || (Array.isArray(stored) && !stored.includes(inside)), `${inside} is in the recent list`);
  });

  /** Saves `gone` so it joins the recent list, closes its tab and deletes it from the disk. */
  async function recentThenGone(gone: string): Promise<void> {
    await editAndSave(fixture.hooks, gone, 'saved before deleting\n');
    await closeAllEditors();
    await waitFor(() => storedRecent(fixture.hooks).includes(gone), `setup not reached: ${gone} to join the recent list`, 5000);
    fs.rmSync(gone);
    assert.ok(!fs.existsSync(gone), `setup not reached: ${gone} is still on disk`);
  }

  it('drops a recent path whose file is gone when another outside file joins the recent list', async () => {
    const gone = outsideFile('gone.txt');
    const other = outsideFile('other.txt');
    await recentThenGone(gone);

    // A version of another outside file changes the recent list, which checks for gone files.
    await editAndSave(fixture.hooks, other, 'saved after the delete\n');
    await waitFor(() => storedRecent(fixture.hooks).includes(other), `setup not reached: ${other} to join the recent list`, 5000);

    await waitFor(() => !storedRecent(fixture.hooks).includes(gone), `${gone} to leave the recent list`, 5000);
    assert.deepEqual(ownRecent(), [other]);
    assert.ok(!fixture.hooks.watchedOutsideFiles().includes(gone), `${gone} is still watched`);
  });

  it('keeps a recent path whose file is gone when only a tab opens and closes', async () => {
    const gone = outsideFile('gone.txt');
    const other = outsideFile('other.txt');
    await recentThenGone(gone);

    // Opening and closing a tab of a file that is never saved rebuilds the watched set twice, and the recent list stays.
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(other)));
    await untilWatched(fixture.hooks, other);
    await settle(fixture.hooks, 1000);
    assert.ok(storedRecent(fixture.hooks).includes(gone), `${gone} left the recent list when a tab opened`);

    await closeAllEditors();
    await untilNotWatched(fixture.hooks, other);
    await settle(fixture.hooks, 1000);
    assert.ok(storedRecent(fixture.hooks).includes(gone), `${gone} left the recent list when a tab closed`);
    assert.ok(!storedRecent(fixture.hooks).includes(other), `${other} joined the recent list without a version`);
  });
});
