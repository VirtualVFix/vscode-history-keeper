// Watched outside files (`historyKeeper.watchOutsideFiles`): a file outside every workspace folder that is open in a
// tab, or got a version in this window, gets a `disk` version when another program changes it. One watcher per parent
// folder sees the other files there too, and their events are dropped before any rule or burst count. Each test sets
// `mergeWindow` to 0, so the time window never holds a version back. A file that leaves the watched set takes its
// pending capture with it (HK-43), and a checkpoint of an outside file keeps it watched like a save does (HK-54).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, Uri, window, workspace, type FileStat } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { SaveOutcome, SaveRequest } from '../../../src/contracts';
import { EXPECTED_WRITE_MS } from '../../../src/core/rules/expectedWrites';
import { DEFAULT_SETTINGS } from '../../../src/model';
import { stubInput, stubTooLarge } from '../commands/helpers';
import {
  Cleanup,
  closeAllEditors,
  editAndSave,
  hooksFixture,
  outsidePath,
  recordMessages,
  replaceWorkspaceFs,
  sleep,
  versionsOf,
  waitFor,
  type HooksFixture,
} from './helpers';
import {
  assertNoChangeSeen,
  freshFolder,
  hasVersionWith,
  replaceAtomically,
  sawChange,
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

  /** The recent list as `workspaceState` holds it, or empty when it holds none yet. */
  function recentList(): readonly unknown[] {
    const stored = fixture.hooks.storedOutsideFiles();
    return Array.isArray(stored) ? stored : [];
  }

  /** Opens `path` in the active editor and runs Save Checkpoint on it, with a note and without any message shown. */
  async function checkpointOf(path: string): Promise<void> {
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(path)));
    stubInput(cleanup, fixture.hooks, 'before the agent edits');
    recordMessages(cleanup, fixture.hooks);
    await commands.executeCommand(COMMANDS.saveCheckpoint);
    await fixture.hooks.idle();
  }

  it('HK-54: puts an outside file in the recent list when a checkpoint of it is saved', async () => {
    const file = outsideFile('checkpoint.txt');

    await checkpointOf(file);
    const kinds = (await versionsOf(fixture.store, file)).map((version) => version.kind);
    assert.deepEqual(kinds, ['checkpoint'], 'setup not reached: Save Checkpoint kept no checkpoint');

    await waitFor(() => recentList().includes(file), `${file} to join the recent list after its checkpoint`, 5000);
    assert.deepEqual(ownRecent(), [file]);
  });

  it('HK-54: keeps a disk version of an outside file changed on disk after a checkpoint of it was saved and its tab closed', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('checkpoint-closed.txt');
    await checkpointOf(file);
    const kinds = (await versionsOf(store, file)).map((version) => version.kind);
    assert.deepEqual(kinds, ['checkpoint'], 'setup not reached: Save Checkpoint kept no checkpoint');
    await closeAllEditors();
    // The watched set is rebuilt after the tab closed.
    await settle(hooks, 1000);

    const text = 'changed by an agent after the checkpoint\n';
    const from = hooks.logged.length;
    const deadline = Date.now() + 8000;
    // A write the watcher may miss is written again, as `writeUntilSeen` does, but a file nobody watches fails here.
    while (!sawChange(hooks, file, from) && Date.now() < deadline) {
      writeLanded(file, text);
      await sleep(1000);
    }
    assert.ok(sawChange(hooks, file, from), `no change on disk of ${file} was looked at: it left the watched set when its tab closed`);

    await waitForDiskVersion(store, file, text);
  });

  it('HK-54: leaves an outside file out of the recent list when its checkpoint keeps nothing', async () => {
    const file = outsideFile('checkpoint-refused.txt');
    stubTooLarge(cleanup, fixture.store, 'checkpoint');

    await checkpointOf(file);
    await settle(fixture.hooks, 500);

    assert.ok(!recentList().includes(file), `${file} joined the recent list without a version`);
  });

  it('HK-54: leaves a file inside a workspace folder out of the recent list when a checkpoint of it is saved', async () => {
    const inside = hooksFile('alpha', 'hk54-checkpoint-inside', '.txt');
    cleanup.writeFile(fixture.store, inside, 'inside\n');

    await checkpointOf(inside);
    const kinds = (await versionsOf(fixture.store, inside)).map((version) => version.kind);
    assert.deepEqual(kinds, ['checkpoint'], 'setup not reached: Save Checkpoint kept no checkpoint');
    await settle(fixture.hooks, 500);

    assert.ok(!recentList().includes(inside), `${inside} is in the recent list`);
  });
});

describe('outside files: leaving the watched set while a change waits (HK-43)', function () {
  // A control change, then a change whose capture waits behind a held stat, and the burst hold after it.
  this.timeout(45000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  let folder: string;
  /** Opens the gate of the running test, so `idle()` can't hang on it when the test fails early. */
  let openGate: (() => void) | undefined;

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
      openGate?.();
      openGate = undefined;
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

  /** Opens `path` in a tab of its own and waits until it is watched. */
  async function openWatched(path: string): Promise<void> {
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(path)), { preview: false });
    await untilWatched(fixture.hooks, path);
  }

  /**
   * Proves the watcher of `path` works: a change gets a `disk` version. Then leaves the recent list as the opt-out will
   * find it. A change to the recent list starts a rebuild that stats every file in it, and a stat gate set up before that
   * rebuild ends would hold it, with the rebuild for the setting change waiting behind it. Two changes would come late
   * otherwise: `path` joins the list only after its version is listed, and the opt-out writes a workspace setting, which
   * newer VS Code builds report as a save of the workspace file, an outside file that then goes to the front of the list.
   * Writing a workspace setting here puts the workspace file in front first, so the opt-out's save changes nothing. The
   * save event can come after the write resolves, and older builds send none, so there is nothing to wait for but time.
   */
  async function control(path: string): Promise<void> {
    await writeUntilSeen(fixture.hooks, path, 'control change\n');
    await waitForDiskVersion(fixture.store, path, 'control change\n');
    await waitFor(() => inRecentList(path), `${path} to join the recent list after its control version`, 15000);
    await cleanup.setting('watchOutsideFiles', true);
    await settle(fixture.hooks, 1000);
  }

  /** Whether the recent list in `workspaceState` holds `path`. */
  function inRecentList(path: string): boolean {
    const stored = fixture.hooks.storedOutsideFiles();
    return Array.isArray(stored) && stored.includes(path);
  }

  /** A hold on the extension's `workspace.fs.stat` calls of one file, and a count of its `workspace.fs.readFile` calls. */
  interface FileGate {
    /** From now on, every stat of the file waits until `open()`. */
    hold(): void;
    /** How many stats of the file wait now. */
    waiting(): number;
    /** How many reads of the file came in so far. */
    reads(): number;
    /** From now on, every read of the file is counted and then waits until `open()` before it gets the bytes. */
    holdReads(): void;
    /** Lets the held stats and reads go on, and every later one straight through. */
    open(): void;
  }

  /**
   * Replaces `workspace.fs.stat` and `workspace.fs.readFile` for `path`. Disk capture stats a file when its event comes
   * and again before it reads it, so a held stat keeps a capture from seeing the file until the test says so.
   */
  function gateFile(path: string): FileGate {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = false;
    let holdingReads = false;
    let waiting = 0;
    let reads = 0;
    const isFile = (uri: Uri): boolean => uri.scheme === 'file' && uri.fsPath === path;
    replaceWorkspaceFs(cleanup, (real) => ({
      stat: async (uri: Uri): Promise<FileStat> => {
        if (holding && isFile(uri)) {
          waiting += 1;
          try {
            await gate;
          } finally {
            waiting -= 1;
          }
        }
        return real.stat(uri);
      },
      readFile: async (uri: Uri): Promise<Uint8Array> => {
        if (isFile(uri)) {
          reads += 1;
          if (holdingReads) {
            await gate;
          }
        }
        return real.readFile(uri);
      },
    }));
    const open = (): void => {
      holding = false;
      holdingReads = false;
      release();
    };
    openGate = open;
    return {
      hold: () => {
        holding = true;
      },
      waiting: () => waiting,
      reads: () => reads,
      holdReads: () => {
        holdingReads = true;
      },
      open,
    };
  }

  it('HK-43: keeps no disk version of bytes written after watching outside files was turned off while an earlier change waited for its quiet time', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('quiet.txt');
    await openWatched(file);
    await control(file);
    const gate = gateFile(file);

    await writeUntilSeen(hooks, file, 'changed while watched\n');
    // The change waits for its quiet time. From here its capture can't look at the file until the gate opens, whether the
    // quiet time ends before the opt-out or after it.
    gate.hold();
    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, file);
    writeLanded(file, 'written after watching was turned off\n');
    gate.open();
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'written after watching was turned off\n'), false, 'the bytes written after the opt-out got a disk version');
  });

  it('HK-43: keeps no disk version of bytes a capture was reading when watching outside files was turned off, after its burst hold', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('burst-hold.txt');
    await openWatched(file);
    await control(file);
    const gate = gateFile(file);
    const readsBefore = gate.reads();
    const from = hooks.logged.length;
    // The read is let through only once watching is off. The capture checked membership before it read, so its bytes
    // come from a read that started while the file was watched, and only the check after the burst hold can drop them.
    // Waiting for the setting on a loaded window could otherwise outlast the hold, which made this setup a race.
    gate.holdReads();

    await writeUntilSeen(hooks, file, 'read while watched\n');
    await waitFor(() => gate.reads() > readsBefore, 'setup not reached: the capture to read the file', 5000);
    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, file);
    const decided = hooks.logged.slice(from).filter((line) => line.startsWith(`Capture of ${file} `));
    assert.deepEqual(decided, [], 'setup not reached: the capture was decided before watching was turned off');
    gate.open();
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'read while watched\n'), false, 'the capture kept its bytes after the file left the watched set');
  });

  it('HK-43: keeps no disk version of bytes written after the tab of an outside file closed while its change waited for its quiet time', async () => {
    const { store, hooks } = fixture;
    // Only open, never versioned: the tab is what keeps it watched.
    const file = outsideFile('tab-only.txt');
    await openWatched(file);
    const gate = gateFile(file);

    await writeUntilSeen(hooks, file, 'changed while open\n');
    gate.hold();
    await closeAllEditors();
    await untilNotWatched(hooks, file);
    writeLanded(file, 'written after the tab closed\n');
    gate.open();
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'written after the tab closed\n'), false, 'the bytes written after the tab closed got a disk version');
  });

  it('HK-43: does not read an outside file whose change event was still being looked at when watching outside files was turned off', async () => {
    const { hooks } = fixture;
    const file = outsideFile('unread.txt');
    await openWatched(file);
    await control(file);
    const gate = gateFile(file);

    // Every stat of the file waits, so the event's own look at the file is still running when watching is turned off.
    // The control showed that this file's watcher delivers its changes.
    gate.hold();
    writeLanded(file, 'changed just before the opt-out\n');
    await waitFor(() => gate.waiting() > 0, 'setup not reached: the change event to reach disk capture', 8000);
    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, file);
    const readsAtOptOut = gate.reads();
    gate.open();
    // The quiet time, and the burst hold a capture would add.
    await settle(hooks, 4000);

    assert.equal(gate.reads() - readsAtOptOut, 0, 'the file was read after it left the watched set');
  });

  it('HK-43: keeps capturing a workspace file whose change waited for its quiet time while watching outside files was turned off', async () => {
    const { store, hooks } = fixture;
    const outside = outsideFile('withdrawn.txt');
    await openWatched(outside);
    const inside = hooksFile('alpha', 'hk43-inside', '.txt');
    cleanup.writeFile(store, inside, 'inside\n');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(inside)), { preview: false });
    const gate = gateFile(inside);

    await writeUntilSeen(hooks, inside, 'changed inside the workspace\n');
    // The workspace file's capture waits too while the outside file leaves the watched set.
    gate.hold();
    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, outside);
    gate.open();

    await waitForDiskVersion(store, inside, 'changed inside the workspace\n');
  });

  /** A second capture of one file that passed its last check and waits for the turn of the first, which the store holds. */
  interface WaitingSecond {
    /** Lets the held save of the first capture, and every later save, through. */
    release(): void;
  }

  /**
   * Holds the store's saves of `path`, then has two captures of it: the first reaches the store and waits there, the
   * second reads its bytes, sits out its burst hold and passes its last check of the rules, which is the first look at
   * the storage roots for `path` after its read. From there it can only wait for the first capture's turn.
   */
  async function secondWaitsForFirst(path: string, firstText: string, secondText: string): Promise<WaitingSecond> {
    const { store, hooks } = fixture;
    const gate = gateFile(path);
    let releaseSaves: () => void = () => undefined;
    const savesHeld = new Promise<void>((resolve) => {
      releaseSaves = resolve;
    });
    let saveCalls = 0;
    const save = store.saveVersion.bind(store);
    cleanup.store(store, 'saveVersion', async (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> => {
      if (sourcePath === path) {
        saveCalls += 1;
        await savesHeld;
      }
      return save(sourcePath, request);
    });
    const release = (): void => {
      gate.open();
      releaseSaves();
    };
    openGate = release;

    await writeUntilSeen(hooks, path, firstText);
    await waitFor(() => saveCalls > 0, 'setup not reached: the first capture to reach the store', 10000);
    const readsBefore = gate.reads();
    let passedLastCheck = false;
    const isHistoryPath = store.isHistoryPath.bind(store);
    cleanup.store(store, 'isHistoryPath', (candidate: string): boolean => {
      if (candidate === path && gate.reads() > readsBefore) {
        passedLastCheck = true;
      }
      return isHistoryPath(candidate);
    });
    await writeUntilSeen(hooks, path, secondText);
    await waitFor(() => passedLastCheck, 'setup not reached: the second capture to pass its last check', 15000);
    assert.equal(saveCalls, 1, 'setup: the second capture reached the store before the first was let through');
    return { release };
  }

  it('HK-43: keeps no disk version of bytes whose capture waited for an earlier capture of the file while watching outside files was turned off', async () => {
    const { store, hooks } = fixture;
    const file = outsideFile('second-in-line.txt');
    await openWatched(file);
    await control(file);
    const second = await secondWaitsForFirst(file, 'first capture\n', 'second capture\n');

    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, file);
    second.release();
    await settle(hooks, 3000);

    assert.equal(await hasVersionWith(store, file, 'second capture\n'), false, 'the capture that waited its turn kept its bytes after the file left the watched set');
  });

  it('HK-43: keeps the second capture of a workspace file that waited for an earlier capture while watching outside files was turned off', async () => {
    const { store, hooks } = fixture;
    const outside = outsideFile('withdrawn-too.txt');
    await openWatched(outside);
    const inside = hooksFile('alpha', 'hk43-second', '.txt');
    cleanup.writeFile(store, inside, 'inside\n');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(inside)), { preview: false });
    const second = await secondWaitsForFirst(inside, 'first inside\n', 'second inside\n');

    await cleanup.setting('watchOutsideFiles', false);
    await untilNotWatched(hooks, outside);
    second.release();

    await waitForDiskVersion(store, inside, 'second inside\n');
  });
});
