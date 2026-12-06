// Graceful shutdown: the extension's `deactivate` waits for history a save has already queued, within the time the
// host gives an extension to shut down.
//
// These tests call the live module's `deactivate` while the extension keeps running. That only works because
// `deactivate` is a pure wait: it disposes nothing and turns no later work away, so the tests after these still find
// a working extension. A change that makes `deactivate` dispose or refuse work must move these tests to a window of
// their own.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as nodePath from 'node:path';
import { extensions, Range, Uri, window, workspace } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import { Cleanup, closeAllEditors, hooksFixture } from '../hooks/helpers';
import { commandFile, gateSaveVersion, uniqueName, type SaveGate } from './helpers';

const SAVED_TEXT = 'saved right before the window closed ✓\n';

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

  /** The texts of the version files of `path` on disk, read with Node, sidecars left out. */
  function versionTextsOnDisk(path: string): string[] {
    const { versionDir } = store.locate(path);
    if (!fs.existsSync(versionDir)) {
      return [];
    }
    const prefix = `${nodePath.parse(path).name}_`;
    return fs
      .readdirSync(versionDir)
      .filter((name) => name.startsWith(prefix) && !name.endsWith('.meta.json'))
      .map((name) => fs.readFileSync(nodePath.join(versionDir, name), 'utf8'));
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
    assert.ok(versionTextsOnDisk(path).includes(SAVED_TEXT), `no version holds the saved text: ${JSON.stringify(versionTextsOnDisk(path))}`);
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
});
