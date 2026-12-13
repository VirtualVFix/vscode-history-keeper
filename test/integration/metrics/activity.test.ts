// The Activity numbers of the metrics page for saves that keep nothing (HK-69) and for Refresh's sweep (HK-73). Each
// save that ends without a version counts once, under the reason that ended it: a file gone before the hooks looked
// at it, a file excluded while its save waited, or bytes a later save or another program replaced before they were
// read. Restore's own save of the file it restored stays uncounted. A save that began before metrics went off and on
// again counts nothing in the new session (HK-70). Refresh adds a sweep sample only when the sweep looked at a root.
//
// The races are made deterministic by holding one step until the test lets it go: the hooks' first `workspace.fs.stat`
// or `workspace.fs.readFile` of the saved file (through `replaceWorkspaceFs`, which the hooks' file access reads at
// each call), or the store's `saveVersion` for the file (through `cleanup.store`). No sleep waits for an order.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { commands, Range, Uri, window, workspace, type FileStat } from 'vscode';
import { COMMANDS, CONFIG_SECTION } from '../../../src/constants';
import type { SaveOutcome, SaveRequest } from '../../../src/contracts';
import type { ActivitySnapshot } from '../../../src/core/metrics/aggregate';
import { DEFAULT_SETTINGS } from '../../../src/model';
import { addVersions, commandFile, stubConfirm, uniqueName, userSetting, versionTarget } from '../commands/helpers';
import { Cleanup, closeAllEditors, recordMessages, replaceWorkspaceFs, versionsOf, versionText, waitFor } from '../hooks/helpers';
import { hooksFile, recordAsk } from '../hooks/scenario';
import { untilStoreIdle } from '../storage/archiveHelpers';
import { metricsFixture, setMetrics, within, type MetricsFixture } from './helpers';

/** How long a held step may take to be reached before the test says its setup failed. */
const REACH_MS = 8000;

/** A step held until the test lets it go: `reached` once it waits. */
interface Hold {
  readonly reached: Promise<void>;
  release(): void;
}

/** A hold on the store's saves of one path, with the requests that came and the store's answers to them. */
interface StoreHold {
  readonly requests: readonly SaveRequest[];
  readonly outcomes: readonly SaveOutcome[];
  open(): void;
}

/** Whether the file at `path` holds exactly `text` now. */
function holdsText(path: string, text: string): boolean {
  try {
    return fs.readFileSync(path, 'utf8') === text;
  } catch {
    return false;
  }
}

describe('metrics activity: saves that keep nothing (HK-69) and the sweep of Refresh (HK-73)', function () {
  this.timeout(60000);
  const cleanup = new Cleanup();
  let fixture: MetricsFixture;
  /** Lets the hold of the running test go, so `idle()` can't hang on it when the test fails early. */
  let openGate: (() => void) | undefined;

  before(async () => {
    fixture = await metricsFixture();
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

  /** The Activity numbers now; fails while metrics are off. */
  function activity(): ActivitySnapshot {
    const snapshot: ActivitySnapshot | undefined = fixture.metrics.activity();
    assert.ok(snapshot, 'no Activity numbers while metrics are on');
    return snapshot;
  }

  /** The saves counted under `key` (a skip reason or the setting that blocked them). */
  function skipped(key: string): number {
    const counts: Readonly<Record<string, number | undefined>> = activity().skipped;
    return counts[key] ?? 0;
  }

  /** Every save counted under any skip reason or block. */
  function skippedTotal(): number {
    return Object.values(activity().skipped).reduce<number>((sum, count) => sum + (count ?? 0), 0);
  }

  /**
   * Only the saves a test makes reach the recorder: no capture of changes on disk, no original before the first save.
   * User settings, so no write saves the workspace file, a save the page would count. Metrics on last, so the session
   * starts with the settings in place.
   */
  async function onlyTestSaves(): Promise<void> {
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    await userSetting(cleanup, 'saveOriginal', false);
    await setMetrics(cleanup, true);
  }

  /** A fresh file under alpha's `hooks/` with `text` on disk, deleted with its history on clean-up. */
  function newFile(prefix: string, text: string): string {
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(fixture.store, file, text);
    return file;
  }

  /** Replaces the editor's whole text with `text` and saves, without waiting for the hooks: a step of theirs is held. */
  async function editAndSaveHeld(path: string, text: string): Promise<void> {
    const document = await workspace.openTextDocument(Uri.file(path));
    const editor = await window.showTextDocument(document);
    const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
    assert.ok(await editor.edit((builder) => builder.replace(whole, text)), `setup not reached: the edit of ${path} failed`);
    assert.ok(await document.save(), `setup not reached: the save of ${path} failed`);
  }

  /** Adds `**\/<prefix>-*` to the user-level `exclude`, which matches the files `hooksFile` names with that prefix. */
  async function excludeByPrefix(prefix: string): Promise<void> {
    await userSetting(cleanup, 'exclude', [...DEFAULT_SETTINGS.exclude, `**/${prefix}-*`]);
  }

  /**
   * Whether the `workspace.fs` call running now comes from the hooks' read of a saved file. The replacement serves every
   * caller: the History view stats the active file after a save too (whether it is gone), and once that view exists it
   * can get there first, take a one-shot hold, and leave the hooks' own look unheld (seen in grouped runs).
   */
  function fromHooksRead(): boolean {
    return (new Error().stack ?? '').includes('readSavedRevision');
  }

  /**
   * Holds the first `workspace.fs.stat` of `path` that the hooks make while the file holds `text`: the look they start in
   * the save event of that text. Any other caller's stat, and a stat before VS Code wrote `text` or after it changed
   * again, passes.
   */
  function holdStatOfSaved(path: string, text: string): Hold {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let used = false;
    replaceWorkspaceFs(cleanup, (real) => ({
      stat: async (uri: Uri): Promise<FileStat> => {
        if (!used && uri.scheme === 'file' && uri.fsPath === path && fromHooksRead() && holdsText(path, text)) {
          used = true;
          reach();
          await released;
        }
        return real.stat(uri);
      },
    }));
    openGate = () => release();
    return { reached, release: () => release() };
  }

  /**
   * Holds the first `workspace.fs.readFile` of `path` that the hooks make while the file holds `text`: their read of the
   * bytes of that save, after their first stat and before their second. Any other caller's read passes.
   */
  function holdReadOfSaved(path: string, text: string): Hold {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let used = false;
    replaceWorkspaceFs(cleanup, (real) => ({
      readFile: async (uri: Uri): Promise<Uint8Array> => {
        if (!used && uri.scheme === 'file' && uri.fsPath === path && fromHooksRead() && holdsText(path, text)) {
          used = true;
          reach();
          await released;
        }
        return real.readFile(uri);
      },
    }));
    openGate = () => release();
    return { reached, release: () => release() };
  }

  /** Turns metrics off and on again, and waits until the page's numbers are a new session's. */
  async function restartMetrics(): Promise<void> {
    await setMetrics(cleanup, false);
    await waitFor(() => fixture.metrics.activity() === undefined, 'metrics to go off', REACH_MS);
    await setMetrics(cleanup, true);
    await waitFor(() => fixture.metrics.activity() !== undefined, 'metrics to come back on', REACH_MS);
  }

  /** Holds the store's saves of `path` until opened, recording the requests and the answers. */
  function holdStoreSaves(path: string): StoreHold {
    const { store } = fixture;
    const original = store.saveVersion.bind(store);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: SaveRequest[] = [];
    const outcomes: SaveOutcome[] = [];
    cleanup.store(store, 'saveVersion', async (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> => {
      if (sourcePath !== path) {
        return original(sourcePath, request);
      }
      requests.push(request);
      await gate;
      const outcome = await original(sourcePath, request);
      outcomes.push(outcome);
      return outcome;
    });
    openGate = () => release();
    return { requests, outcomes, open: () => release() };
  }

  it('HK-69: counts a save whose file is gone before the hooks look at it under missing', async () => {
    await onlyTestSaves();
    const text = 'saved, then deleted ✓\n';
    const file = newFile('hk69-vanished', 'on disk\n');
    const hold = holdStatOfSaved(file, text);
    const before = { missing: skipped('missing'), total: skippedTotal() };

    await editAndSaveHeld(file, text);
    await within(hold.reached, REACH_MS, "setup not reached: the hooks' look at the saved file");
    fs.rmSync(file);
    hold.release();
    await fixture.hooks.idle();

    assert.deepEqual({ missing: skipped('missing'), total: skippedTotal() }, { missing: before.missing + 1, total: before.total + 1 });
  });

  it('HK-69: counts a save whose file exclude took in while the hooks waited to read it under exclude, not eligibilityChanged', async () => {
    await onlyTestSaves();
    const prefix = 'hk69-excluded-read';
    const text = 'saved before the exclusion ✓\n';
    const file = newFile(prefix, 'on disk\n');
    const hold = holdStatOfSaved(file, text);
    const before = { exclude: skipped('exclude'), eligibilityChanged: skipped('eligibilityChanged'), total: skippedTotal() };

    await editAndSaveHeld(file, text);
    await within(hold.reached, REACH_MS, "setup not reached: the hooks' look at the saved file");
    await excludeByPrefix(prefix);
    hold.release();
    await fixture.hooks.idle();

    assert.equal((await versionsOf(fixture.store, file)).length, 0, 'setup: the save of the excluded file was kept');
    assert.deepEqual(
      { exclude: skipped('exclude'), eligibilityChanged: skipped('eligibilityChanged'), total: skippedTotal() },
      { exclude: before.exclude + 1, eligibilityChanged: before.eligibilityChanged, total: before.total + 1 },
    );
  });

  it('HK-69: counts a save whose file exclude took in while it waited in the store queue under exclude, not eligibilityChanged', async () => {
    await onlyTestSaves();
    const prefix = 'hk69-excluded-queue';
    const file = newFile(prefix, 'on disk\n');
    const gate = holdStoreSaves(file);
    const before = { exclude: skipped('exclude'), eligibilityChanged: skipped('eligibilityChanged'), total: skippedTotal() };

    await editAndSaveHeld(file, 'saved before the exclusion ✓\n');
    await waitFor(() => gate.requests.length > 0, 'setup not reached: the save to reach the store', REACH_MS);
    await excludeByPrefix(prefix);
    gate.open();
    await waitFor(() => gate.outcomes.length > 0, 'the store to answer the held save');
    await fixture.hooks.idle();

    assert.equal(gate.outcomes[0]?.saved, false, 'setup: the store kept the save of the excluded file');
    assert.deepEqual(
      { exclude: skipped('exclude'), eligibilityChanged: skipped('eligibilityChanged'), total: skippedTotal() },
      { exclude: before.exclude + 1, eligibilityChanged: before.eligibilityChanged, total: before.total + 1 },
    );
  });

  it('HK-69: counts an earlier save whose bytes a later save replaced before they were read under superseded', async () => {
    await onlyTestSaves();
    const first = 'first save, never read ✓\n';
    const second = 'second save, read by both ✓\n';
    const file = newFile('hk69-superseded', 'on disk\n');
    const hold = holdStatOfSaved(file, first);
    const before = { superseded: skipped('superseded'), total: skippedTotal() };

    await editAndSaveHeld(file, first);
    await within(hold.reached, REACH_MS, "setup not reached: the hooks' look at the first save");
    await editAndSaveHeld(file, second);
    hold.release();
    await fixture.hooks.idle();

    const kept = await Promise.all((await versionsOf(fixture.store, file)).map((version) => versionText(fixture.store, version)));
    assert.deepEqual(kept, [second], 'setup: the saves did not keep the second save alone');
    assert.deepEqual({ superseded: skipped('superseded'), total: skippedTotal() }, { superseded: before.superseded + 1, total: before.total + 1 });
  });

  it('HK-69: counts a save whose file another program wrote while the hooks read it under superseded', async () => {
    await onlyTestSaves();
    const text = 'saved, then overwritten during the read ✓\n';
    const file = newFile('hk69-outside', 'on disk\n');
    const hold = holdReadOfSaved(file, text);
    const before = { superseded: skipped('superseded'), total: skippedTotal() };

    await editAndSaveHeld(file, text);
    await within(hold.reached, REACH_MS, "setup not reached: the hooks' read of the saved file");
    // Another length, so the hooks' second stat tells the change apart whatever the mtime resolution.
    fs.writeFileSync(file, 'written by another program while the hooks read the save, a longer text ✓\n');
    hold.release();
    await fixture.hooks.idle();

    assert.deepEqual({ superseded: skipped('superseded'), total: skippedTotal() }, { superseded: before.superseded + 1, total: before.total + 1 });
    // Nothing was kept, and the other program's bytes are what the file holds.
    assert.equal((await versionsOf(fixture.store, file)).length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'written by another program while the hooks read the save, a longer text ✓\n');
  });

  it('HK-70: counts nothing in a new session for a save that started before metrics went off and on, its file gone meanwhile', async () => {
    await onlyTestSaves();
    const text = 'saved in the old session ✓\n';
    const file = newFile('hk70-missing', 'on disk\n');
    const hold = holdStatOfSaved(file, text);

    await editAndSaveHeld(file, text);
    await within(hold.reached, REACH_MS, "setup not reached: the hooks' look at the saved file");
    await restartMetrics();
    fs.rmSync(file);
    const calls = fixture.metrics.recorderCalls();
    hold.release();
    await fixture.hooks.idle();

    assert.deepEqual({ missing: skipped('missing'), total: skippedTotal(), calls: fixture.metrics.recorderCalls() }, { missing: 0, total: 0, calls });
  });

  it('HK-70: counts nothing in a new session for a save that started before metrics went off and on, its file excluded meanwhile', async () => {
    await onlyTestSaves();
    const prefix = 'hk70-excluded';
    const text = 'saved in the old session ✓\n';
    const file = newFile(prefix, 'on disk\n');
    const hold = holdStatOfSaved(file, text);

    await editAndSaveHeld(file, text);
    await within(hold.reached, REACH_MS, "setup not reached: the hooks' look at the saved file");
    await restartMetrics();
    await excludeByPrefix(prefix);
    hold.release();
    await fixture.hooks.idle();

    assert.equal((await versionsOf(fixture.store, file)).length, 0, 'setup: the save of the excluded file was kept');
    assert.deepEqual({ exclude: skipped('exclude'), total: skippedTotal() }, { exclude: 0, total: 0 });

    // A save that starts in the new session counts there: the hooks use that session's recorder.
    await editAndSaveHeld(file, 'saved in the new session ✓\n');
    await fixture.hooks.idle();
    assert.deepEqual({ exclude: skipped('exclude'), total: skippedTotal() }, { exclude: 1, total: 1 });
  });

  it("HK-69: counts no skip for Restore's own save of the file it restored", async () => {
    const { store, hooks } = fixture;
    await onlyTestSaves();
    recordMessages(cleanup, hooks);
    const path = commandFile(cleanup, store, 'alpha', uniqueName('hk69-restore', '.txt'), 'current ✓\n');
    const [older] = await addVersions(store, path, ['first ✓\n', 'second\n']);
    assert.ok(older, 'setup: no versions to restore');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(path)));
    stubConfirm(cleanup, hooks, true);
    await hooks.idle();
    const before = { total: skippedTotal(), saves: activity().writtenByKind.save, safety: activity().writtenByKind.beforeRestore };

    await commands.executeCommand(COMMANDS.restore, versionTarget(older));
    await hooks.idle();

    assert.equal(fs.readFileSync(path, 'utf8'), 'first ✓\n', 'setup: Restore did not write the version');
    assert.equal(activity().writtenByKind.beforeRestore, before.safety + 1, 'setup: Restore kept no safety copy');
    assert.deepEqual({ total: skippedTotal(), saves: activity().writtenByKind.save }, { total: before.total, saves: before.saves });
  });

  it('HK-73: adds no sweep sample when Refresh runs with storage.archive off', async () => {
    const { hooks } = fixture;
    await setMetrics(cleanup, true);
    // Turning archives off may ask whether to unpack: closed unanswered, so the archives stay as they are.
    recordAsk(cleanup, hooks, undefined);
    await userSetting(cleanup, 'storage.archive', 'off');
    await hooks.idle();
    // A sweep check an earlier test armed would add its own sample during the Refresh.
    await untilStoreIdle(fixture.api);
    const before = activity().sweep.count;

    await commands.executeCommand(COMMANDS.refresh);

    assert.equal(activity().sweep.count, before);
  });

  it('HK-73: adds one sweep sample when Refresh runs with storage.archive monthly', async () => {
    const { hooks } = fixture;
    await setMetrics(cleanup, true);
    assert.equal(workspace.getConfiguration(CONFIG_SECTION).get<string>('storage.archive'), 'monthly', 'setup: archives are not on in this window');
    await hooks.idle();
    // A sweep check an earlier test armed would add its own sample during the Refresh.
    await untilStoreIdle(fixture.api);
    const before = activity().sweep.count;

    await commands.executeCommand(COMMANDS.refresh);

    assert.equal(activity().sweep.count, before + 1);
  });
});
