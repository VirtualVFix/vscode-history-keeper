// Graceful shutdown: the extension's `deactivate` waits for history a save has already queued, and for the version a
// confirmed Save Checkpoint or Restore is writing, within the time the host gives an extension to shut down. It does
// not wait for a question the user has not answered.
//
// These tests call the live module's `deactivate` while the extension keeps running. That only works because
// `deactivate` is a pure wait: it disposes nothing and turns no later work away, so the tests after these still find
// a working extension. A change that makes `deactivate` dispose or refuse work must move these tests to a window of
// their own.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as nodePath from 'node:path';
import { commands, extensions, Range, Uri, window, workspace } from 'vscode';
import { COMMANDS, EXTENSION_ID } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, waitFor } from '../hooks/helpers';
import { versionTextsOnDisk as textsOnDisk } from '../storage/archiveHelpers';
import {
  addVersions,
  commandFile,
  gateReadVersion,
  gateSaveVersion,
  stubConfirm,
  stubInput,
  uniqueName,
  versionTarget,
  type ReadGate,
  type SaveGate,
} from './helpers';

const SAVED_TEXT = 'saved right before the window closed ✓\n';
/** What a file holds when Save Checkpoint keeps it right before the window closes. */
const CHECKPOINT_TEXT = 'checkpoint right before the window closed ✓\n';
/** What a file holds when Restore keeps it as the safety version right before the window closes. */
const CURRENT_TEXT = 'current text, kept before the restore ✓\n';
/** The older version Restore brings back. */
const OLDER_TEXT = 'older version ✓\n';

/** How long `deactivate` may take before the test calls it stuck: the host's budget is about 5 s, the fix waits about 4 s. */
const SHUTDOWN_LIMIT_MS = 6000;

/** What the bundle exports besides `activate`. */
interface ExtensionModule {
  readonly deactivate?: () => unknown;
}

/**
 * The bundle the extension host loaded (`main` in `package.json` is `./dist/extension.js`). Node caches a module by
 * its path, so requiring it again gives the live instance, with the state `activate` set up.
 */
function liveExtensionModule(): ExtensionModule {
  const extension = extensions.getExtension(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  const load = createRequire(__filename);
  const main = load.resolve(nodePath.join(extension.extensionPath, 'dist', 'extension.js'));
  assert.ok(load.cache[main] !== undefined, `setup: the extension host has not loaded ${main} through Node's module cache`);
  const loaded = load(main) as ExtensionModule;
  assert.equal(typeof loaded.deactivate, 'function', 'setup: the bundle exports no deactivate');
  return loaded;
}

/** Starts `deactivate` without waiting for it. A plain return value counts as already done. */
function startDeactivate(module: ExtensionModule): Promise<unknown> {
  return Promise.resolve(module.deactivate?.());
}

/** Whether `work` settles (resolves or rejects) within `ms`. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('deactivation', () => {
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;

  beforeEach(async () => {
    ({ store, hooks } = await hooksFixture());
    await closeAllEditors();
    // Node writes in these tests must not turn into `disk` versions.
    await cleanup.setting('captureExternalChanges', 'off');
  });

  afterEach(async () => {
    try {
      await closeAllEditors();
      await hooks.idle();
    } finally {
      await cleanup.run();
    }
  });

  /**
   * A new file in `alpha/commands`, saved in an editor with `SAVED_TEXT` while the store holds `save` versions, once
   * the save hook has handed its version to the store. The caller releases the gate.
   */
  async function savedWhileStoreHolds(prefix: string): Promise<{ path: string; gate: SaveGate }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix, '.txt'), 'before the save\n');
    const gate = gateSaveVersion(cleanup, store, 'save');
    try {
      const document = await workspace.openTextDocument(Uri.file(path));
      const editor = await window.showTextDocument(document);
      const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
      assert.ok(await editor.edit((builder) => builder.replace(whole, SAVED_TEXT)), 'setup: edit failed');
      assert.ok(await document.save(), 'setup: save failed');
      await gate.waitHeld();
    } catch (error) {
      gate.release();
      throw error;
    }
    return { path, gate };
  }

  /**
   * The texts of the versions of `path` on disk, sidecars left out: plain version files and the entries of the month's
   * archives, read with Node and the archive layer, not through the store.
   */
  function versionTextsOnDisk(path: string): Promise<string[]> {
    return textsOnDisk(store, path);
  }

  it('does not finish deactivation while a version a save queued is still being written', async () => {
    const module = liveExtensionModule();
    const { gate } = await savedWhileStoreHolds('lifecycle-pending');
    let settledEarly: boolean;
    let deactivating: Promise<unknown> | undefined;
    try {
      deactivating = startDeactivate(module);
      settledEarly = await settlesWithin(deactivating, 300);
    } finally {
      gate.release();
    }
    await deactivating;

    assert.equal(settledEarly, false, 'deactivate finished while the version was still on its way to disk');
  });

  it('has the version a save queued on disk once deactivation finishes', async () => {
    const module = liveExtensionModule();
    const { path, gate } = await savedWhileStoreHolds('lifecycle-on-disk');
    let deactivating: Promise<unknown>;
    try {
      deactivating = startDeactivate(module);
    } finally {
      gate.release();
    }
    await deactivating;

    // Read right away, with no `idle()`: what deactivation waited for is all a closing window gets.
    const texts = await versionTextsOnDisk(path);
    assert.ok(texts.includes(SAVED_TEXT), `no version holds the saved text: ${JSON.stringify(texts)}`);
  });

  it('finishes deactivation within the shutdown budget when a queued version never gets written', async () => {
    const module = liveExtensionModule();
    const { gate } = await savedWhileStoreHolds('lifecycle-budget');
    let settled: boolean;
    try {
      settled = await settlesWithin(startDeactivate(module), SHUTDOWN_LIMIT_MS);
    } finally {
      gate.release();
    }

    assert.ok(settled, `deactivate did not finish within ${SHUTDOWN_LIMIT_MS} ms`);
  });

  // Save Checkpoint and Restore write a version the user already asked for. Once the answer is in, that write joins what
  // deactivation waits for. The questions before it stay outside: a window must not wait for a user who isn't there.
  describe('commands', () => {
    /** How long `deactivate` may take when only an unanswered question is pending: well under the 4 s it waits for writes. */
    const PROMPT_LIMIT_MS = 1000;

    /** A command started and not yet finished, and the file it works on. */
    interface RunningCommand {
      readonly path: string;
      readonly running: Thenable<unknown>;
    }

    /** A new file in `alpha/commands` holding `CHECKPOINT_TEXT`, open in the active editor, with Save Checkpoint started. */
    async function startCheckpoint(prefix: string): Promise<RunningCommand> {
      const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix, '.txt'), CHECKPOINT_TEXT);
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(path)));
      return { path, running: commands.executeCommand(COMMANDS.saveCheckpoint) };
    }

    /** A new file in `alpha/commands` holding `CURRENT_TEXT` with one older version, not open, with Restore Version... of it started. */
    async function startRestore(prefix: string): Promise<RunningCommand> {
      const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix, '.txt'), CURRENT_TEXT);
      const [older] = await addVersions(store, path, [OLDER_TEXT]);
      assert.ok(older);
      return { path, running: commands.executeCommand(COMMANDS.restore, versionTarget(older)) };
    }

    /** Save Checkpoint with a note, once its version has reached the store, which holds it. The caller releases the gate. */
    async function checkpointWhileStoreHolds(prefix: string): Promise<RunningCommand & { gate: SaveGate }> {
      stubInput(cleanup, hooks, 'before the window closed');
      const gate = gateSaveVersion(cleanup, store, 'checkpoint');
      try {
        const command = await startCheckpoint(prefix);
        await gate.waitHeld();
        return { ...command, gate };
      } catch (error) {
        gate.release();
        throw error;
      }
    }

    /** Restore Version..., confirmed, once its safety version has reached the store, which holds it. The caller releases the gate. */
    async function restoreWhileStoreHolds(prefix: string): Promise<RunningCommand & { gate: SaveGate }> {
      stubConfirm(cleanup, hooks, true);
      const gate = gateSaveVersion(cleanup, store, 'beforeRestore');
      try {
        const command = await startRestore(prefix);
        await gate.waitHeld();
        return { ...command, gate };
      } catch (error) {
        gate.release();
        throw error;
      }
    }

    /** Whether `deactivate` finishes within 300 ms while `gate` holds the command's version; the gate is let go after. */
    async function deactivateSettlesWhileHeld(module: ExtensionModule, command: RunningCommand & { gate: SaveGate }): Promise<boolean> {
      let settledEarly: boolean;
      let deactivating: Promise<unknown> | undefined;
      try {
        deactivating = startDeactivate(module);
        settledEarly = await settlesWithin(deactivating, 300);
      } finally {
        command.gate.release();
      }
      await deactivating;
      await command.running;
      return settledEarly;
    }

    /** Starts `deactivate` while `gate` holds the command's version, lets the gate go, and waits for `deactivate` only. */
    async function deactivateThenRelease(module: ExtensionModule, command: RunningCommand & { gate: SaveGate }): Promise<void> {
      let deactivating: Promise<unknown>;
      try {
        deactivating = startDeactivate(module);
      } finally {
        command.gate.release();
      }
      // Not the command: the caller reads what deactivation alone waited for. `afterEach` waits for the rest.
      await deactivating;
    }

    /**
     * Restore Version..., confirmed, of a new file in `alpha/commands` holding `CURRENT_TEXT` with one older version,
     * once Restore reads that version and the store holds the read: the answer is in and nothing is written yet. With
     * `open`, the file is open in the active editor first. The caller releases the gate.
     */
    async function restoreWhileReadHolds(prefix: string, open: boolean): Promise<RunningCommand & { gate: ReadGate }> {
      stubConfirm(cleanup, hooks, true);
      const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix, '.txt'), CURRENT_TEXT);
      const [older] = await addVersions(store, path, [OLDER_TEXT]);
      assert.ok(older);
      if (open) {
        await window.showTextDocument(await workspace.openTextDocument(Uri.file(path)));
      }
      // Restore reads the version once before its question, for the size and CRC-32 the answer is about (HK-32): that read
      // passes, and the one after the answer is held.
      const gate = gateReadVersion(cleanup, store, older, 1);
      try {
        const running = commands.executeCommand(COMMANDS.restore, versionTarget(older));
        await gate.waitHeld();
        return { path, running, gate };
      } catch (error) {
        gate.release();
        throw error;
      }
    }

    beforeEach(() => {
      recordMessages(cleanup, hooks);
    });

    it('does not finish deactivation while a confirmed checkpoint is still being written', async () => {
      const module = liveExtensionModule();
      const command = await checkpointWhileStoreHolds('lifecycle-checkpoint-pending');

      const settledEarly = await deactivateSettlesWhileHeld(module, command);

      assert.equal(settledEarly, false, 'deactivate finished while the checkpoint was still on its way to disk');
    });

    it('has the checkpoint on disk once deactivation finishes', async () => {
      const module = liveExtensionModule();
      const command = await checkpointWhileStoreHolds('lifecycle-checkpoint-on-disk');

      await deactivateThenRelease(module, command);

      // Read right away, with no `idle()`: what deactivation waited for is all a closing window gets.
      const texts = await versionTextsOnDisk(command.path);
      assert.ok(texts.includes(CHECKPOINT_TEXT), `no version holds the checkpoint text: ${JSON.stringify(texts)}`);
    });

    it('does not finish deactivation while the safety version of a confirmed restore is still being written', async () => {
      const module = liveExtensionModule();
      const command = await restoreWhileStoreHolds('lifecycle-restore-pending');

      const settledEarly = await deactivateSettlesWhileHeld(module, command);

      assert.equal(settledEarly, false, 'deactivate finished while the safety version was still on its way to disk');
    });

    it('has the safety version of a confirmed restore on disk once deactivation finishes', async () => {
      const module = liveExtensionModule();
      const command = await restoreWhileStoreHolds('lifecycle-restore-on-disk');

      await deactivateThenRelease(module, command);

      // Only the safety version holds the text the file had before Restore.
      const texts = await versionTextsOnDisk(command.path);
      assert.ok(texts.includes(CURRENT_TEXT), `no version holds the text from before the restore: ${JSON.stringify(texts)}`);
    });

    // Between the answer and the safety version, Restore reads the version, the open document or the file's stamp. A
    // window that closes in that gap must still get the safety version and the restore.
    it('HK-16: does not finish deactivation while a confirmed restore is still reading the version', async () => {
      const module = liveExtensionModule();
      const command = await restoreWhileReadHolds('lifecycle-restore-reading', false);

      const settledEarly = await deactivateSettlesWhileHeld(module, command);

      assert.equal(settledEarly, false, 'deactivate finished while the confirmed restore was still reading the version');
    });

    it('HK-16: has the safety version and the restored content on disk once deactivation finishes when the window closes while a confirmed restore reads the version', async () => {
      const module = liveExtensionModule();
      const command = await restoreWhileReadHolds('lifecycle-restore-reading-on-disk', false);

      await deactivateThenRelease(module, command);

      // Read right away, with no `idle()`: what deactivation waited for is all a closing window gets.
      const texts = await versionTextsOnDisk(command.path);
      const onDisk = fs.readFileSync(command.path, 'utf8');
      assert.ok(texts.includes(CURRENT_TEXT), `no version holds the text from before the restore: ${JSON.stringify(texts)}`);
      assert.equal(onDisk, OLDER_TEXT, 'the file does not hold the restored version');
    });

    it('HK-16: does not finish deactivation while a confirmed restore of a file open in an editor is still reading the version', async () => {
      const module = liveExtensionModule();
      const command = await restoreWhileReadHolds('lifecycle-restore-reading-open', true);

      const settledEarly = await deactivateSettlesWhileHeld(module, command);

      assert.equal(settledEarly, false, 'deactivate finished while the confirmed restore of an open file was still reading the version');
    });

    it('finishes deactivation quickly while the checkpoint note is still unanswered', async () => {
      const module = liveExtensionModule();
      let answer: (note: string | undefined) => void = () => undefined;
      const pending = new Promise<string | undefined>((resolve) => {
        answer = resolve;
      });
      let asked = 0;
      cleanup.ui(hooks, 'input', () => {
        asked += 1;
        return pending;
      });
      let settled: boolean;
      let command: RunningCommand | undefined;
      try {
        command = await startCheckpoint('lifecycle-checkpoint-unanswered');
        await waitFor(() => asked > 0, 'Save Checkpoint to ask for the note', 4000);
        settled = await settlesWithin(startDeactivate(module), PROMPT_LIMIT_MS);
      } finally {
        answer(undefined);
        await command?.running;
      }

      assert.ok(settled, `deactivate waited for the unanswered note for more than ${PROMPT_LIMIT_MS} ms`);
    });

    it('finishes deactivation quickly while the restore question is still unanswered', async () => {
      const module = liveExtensionModule();
      let answer: (confirmed: boolean) => void = () => undefined;
      const pending = new Promise<boolean>((resolve) => {
        answer = resolve;
      });
      let asked = 0;
      cleanup.ui(hooks, 'confirm', () => {
        asked += 1;
        return pending;
      });
      let settled: boolean;
      let command: RunningCommand | undefined;
      try {
        command = await startRestore('lifecycle-restore-unanswered');
        await waitFor(() => asked > 0, 'Restore to ask its question', 4000);
        settled = await settlesWithin(startDeactivate(module), PROMPT_LIMIT_MS);
      } finally {
        answer(false);
        await command?.running;
      }

      assert.ok(settled, `deactivate waited for the unanswered question for more than ${PROMPT_LIMIT_MS} ms`);
    });
  });
});
