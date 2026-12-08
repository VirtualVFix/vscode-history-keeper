// HK-40: the hooks check `enabled` and `exclude` before they ask the store for a version, and the request then waits in
// the store's queue. These tests hold that queue at `store.saveVersion`, change a setting while the request waits, and
// let it go on. For each automatic source (the original before the first save, the save, the capture of a change on
// disk) nothing is kept, and a version window that is open holds none of the bytes for later. Save Checkpoint stays the
// deliberate exception: it keeps a checkpoint of a file excluded while it waited.
import * as assert from 'node:assert/strict';
import { commands, Range, Uri, window, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryStore, SaveOutcome, SaveRequest } from '../../../src/contracts';
import { DEFAULT_SETTINGS } from '../../../src/model';
import { stubInput } from '../commands/helpers';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, sleep, versionsOf, versionText, waitFor, type HooksFixture } from './helpers';
import { DISK_VERSION_TIMEOUT_MS, hasVersionWith, writeUntilSeen } from './outsideWatch';
import { hooksFile, settle } from './scenario';

/** The version window of the save test, in seconds: room for a held save, a settings change and the release. */
const SAVE_WINDOW_S = 10;
/** The version window of the disk test, in seconds: room for the quiet time, the burst hold and a settings change too. */
const DISK_WINDOW_S = 20;
/** How long before the window's end the release must come, so the window is surely still open when the store gets it. */
const WINDOW_MARGIN_MS = 1500;

/** `outcome` without its undefined fields and as plain data, for deep comparisons. */
function plainOutcome(outcome: SaveOutcome): unknown {
  return JSON.parse(JSON.stringify(outcome)) as unknown;
}

/** A hold on `store.saveVersion` for one path: its calls wait until `open()`, then run as they came. */
interface SaveGate {
  /** The requests of the path that came in so far, held ones included, in order. */
  readonly requests: readonly SaveRequest[];
  /** What the store answered to them, in the order the answers came. */
  readonly outcomes: readonly SaveOutcome[];
  /** Lets every held call and every later one through. */
  open(): void;
}

describe('automatic versions of a file whose eligibility changed in the store queue (HK-40)', function () {
  // The disk test waits for a quiet time and a burst hold, and an old build holds its capture for a 20 s window.
  this.timeout(60000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  /** Opens the gate of the running test, so `idle()` can't hang on it when the test fails early. */
  let openGate: (() => void) | undefined;

  before(async () => {
    fixture = await hooksFixture();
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

  /** Holds the store's saves of `path` until the gate opens, and records the requests and the answers. */
  function holdSaves(store: HistoryStore, path: string): SaveGate {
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
    openGate = release;
    return { requests, outcomes, open: release };
  }

  /** Waits until the gate holds a request of `kind`, failing as "setup not reached" otherwise. */
  async function untilHeld(gate: SaveGate, kind: SaveRequest['kind'], timeoutMs = 8000): Promise<void> {
    await waitFor(() => gate.requests.length > 0, `setup not reached: the ${kind} request to reach the store`, timeoutMs);
    assert.equal(gate.requests[0]?.kind, kind, `setup not reached: the first request to reach the store is a ${gate.requests[0]?.kind ?? 'none'}`);
  }

  /** Opens the gate and waits for the store's answer to the held request. */
  async function release(gate: SaveGate): Promise<SaveOutcome> {
    gate.open();
    await waitFor(() => gate.outcomes.length > 0, 'the store to answer the held request');
    const [outcome] = gate.outcomes;
    assert.ok(outcome !== undefined);
    return outcome;
  }

  /** Adds `**\/<prefix>-*` to `exclude`, which matches the files `hooksFile` names with that prefix. */
  async function excludeByPrefix(prefix: string): Promise<void> {
    await cleanup.setting('exclude', [...DEFAULT_SETTINGS.exclude, `**/${prefix}-*`]);
  }

  /** Turns `enabled` to `never`. */
  async function disableHistory(): Promise<void> {
    await cleanup.setting('enabled', 'never');
  }

  /** Replaces the editor's whole text with `text` and saves, without waiting for the hooks: the store is held. */
  async function editAndSaveHeld(path: string, text: string): Promise<void> {
    const document = await workspace.openTextDocument(Uri.file(path));
    const editor = await window.showTextDocument(document);
    const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
    assert.ok(await editor.edit((builder) => builder.replace(whole, text)), `setup not reached: the edit of ${path} failed`);
    assert.ok(await document.save(), `setup not reached: the save of ${path} failed`);
  }

  /** Save hooks only: capture of changes on disk off and `mergeWindow` as given. */
  async function saveSettings(saveOriginal: boolean, mergeWindow: number): Promise<void> {
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('saveOriginal', saveOriginal);
    await cleanup.setting('mergeWindow', mergeWindow);
  }

  /**
   * A fresh file under alpha/hooks with a checkpoint, so `tracked` capture looks at it, then capture on: the creation's
   * own events and the burst window around them are over first.
   */
  async function trackedFile(prefix: string, mergeWindow: number): Promise<string> {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('mergeWindow', mergeWindow);
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(store, file, 'start\n');
    assert.ok((await store.saveVersion(file, { kind: 'checkpoint', force: true })).saved, 'setup not reached: no checkpoint of the file');
    await settle(hooks, 3500);
    await cleanup.setting('captureExternalChanges', 'tracked');
    return file;
  }

  const NOT_KEPT = { saved: false, reason: 'eligibilityChanged' };

  it('HK-40: keeps no original of a file that exclude gained while the original waited in the store queue', async () => {
    const { store, hooks } = fixture;
    const prefix = 'hk40-original-excluded';
    await saveSettings(true, 0);
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(store, file, 'before the first save\n');
    const gate = holdSaves(store, file);

    await editAndSaveHeld(file, 'first save\n');
    await untilHeld(gate, 'original');
    await excludeByPrefix(prefix);
    const outcome = await release(gate);
    await hooks.idle();

    assert.deepEqual(plainOutcome(outcome), NOT_KEPT);
    assert.deepEqual((await versionsOf(store, file)).map((version) => version.kind), [], 'a version of the excluded file was kept');
  });

  it('HK-40: keeps no original of a file when enabled turned to never while the original waited in the store queue', async () => {
    const { store, hooks } = fixture;
    await saveSettings(true, 0);
    const file = hooksFile('alpha', 'hk40-original-disabled', '.txt');
    cleanup.writeFile(store, file, 'before the first save\n');
    const gate = holdSaves(store, file);

    await editAndSaveHeld(file, 'first save\n');
    await untilHeld(gate, 'original');
    await disableHistory();
    const outcome = await release(gate);
    await hooks.idle();

    assert.deepEqual(plainOutcome(outcome), NOT_KEPT);
    assert.deepEqual((await versionsOf(store, file)).map((version) => version.kind), [], 'a version was kept while history is off');
  });

  it('HK-40: holds and keeps nothing of a save that reached an open version window after exclude gained its file', async () => {
    const { store, hooks } = fixture;
    const prefix = 'hk40-save-window';
    await saveSettings(false, SAVE_WINDOW_S);
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(store, file, 'on disk\n');
    // Each step's time since the test began, so a miss tells a slow settings write from a save slow to reach the store.
    const start = Date.now();
    const steps: string[] = [];
    const mark = (step: string): void => {
      steps.push(`${step} +${Date.now() - start} ms`);
    };
    // The first save is written at once and opens the window. `idle()` would wait for the window to close too, and the
    // test needs it open, so wait for the first version itself.
    await editAndSaveHeld(file, 'opens the window\n');
    mark('first saved');
    await waitFor(async () => (await versionsOf(store, file)).length > 0, 'setup not reached: the first save to keep its version at once', 3000);
    mark('first version');
    const [first] = await versionsOf(store, file);
    assert.ok(first?.kind === 'save', 'setup not reached: the first save kept no version');
    steps.push(`first version time +${first.time - start} ms`);
    const windowEnd = first.time + SAVE_WINDOW_S * 1000;
    // A second later, so the next save can't replace the first one by name.
    await sleep(1100);
    const gate = holdSaves(store, file);

    mark('paused');
    await editAndSaveHeld(file, 'saved before the exclusion\n');
    mark('saved');
    await untilHeld(gate, 'save');
    mark('held in the store');
    await excludeByPrefix(prefix);
    mark('excluded');
    assert.ok(
      Date.now() < windowEnd - WINDOW_MARGIN_MS,
      `setup not reached: the window was about to end before the save was let go (${steps.join(', ')}; window ${SAVE_WINDOW_S} s)`,
    );
    const outcome = await release(gate);
    await hooks.idle();

    assert.deepEqual(plainOutcome(outcome), NOT_KEPT, 'the store held the save for the end of its window or wrote it');
    assert.equal(await hasVersionWith(store, file, 'saved before the exclusion\n'), false, 'the save was kept');
  });

  it('HK-40: keeps nothing of a save when enabled turned to never while it waited in the store queue', async () => {
    const { store, hooks } = fixture;
    await saveSettings(false, 0);
    const file = hooksFile('alpha', 'hk40-save-disabled', '.txt');
    cleanup.writeFile(store, file, 'on disk\n');
    const gate = holdSaves(store, file);

    await editAndSaveHeld(file, 'saved before history was turned off\n');
    await untilHeld(gate, 'save');
    await disableHistory();
    const outcome = await release(gate);
    await hooks.idle();

    assert.deepEqual(plainOutcome(outcome), NOT_KEPT);
    assert.equal(await hasVersionWith(store, file, 'saved before history was turned off\n'), false, 'the save was kept');
  });

  it('HK-40: holds and keeps nothing of a change on disk that reached an open version window after exclude gained its file', async () => {
    const { store, hooks } = fixture;
    const prefix = 'hk40-disk-window';
    const file = await trackedFile(prefix, DISK_WINDOW_S);
    // A plain save written now opens the file's window.
    const opener = await store.saveVersion(file, { kind: 'save', content: new TextEncoder().encode('opens the window\n') });
    assert.ok(opener.saved, 'setup not reached: the save that opens the window kept nothing');
    const windowEnd = opener.version.time + DISK_WINDOW_S * 1000;
    const gate = holdSaves(store, file);

    await writeUntilSeen(hooks, file, 'changed on disk before the exclusion\n');
    await untilHeld(gate, 'disk', DISK_VERSION_TIMEOUT_MS);
    await excludeByPrefix(prefix);
    assert.ok(Date.now() < windowEnd - WINDOW_MARGIN_MS, 'setup not reached: the window was about to end before the capture was let go');
    const outcome = await release(gate);
    await hooks.idle();

    assert.deepEqual(plainOutcome(outcome), NOT_KEPT, 'the store held the change for the end of its window or wrote it');
    assert.equal(await hasVersionWith(store, file, 'changed on disk before the exclusion\n'), false, 'the change on disk was kept');
  });

  it('HK-40: keeps nothing of a change on disk when enabled turned to never while its capture waited in the store queue', async () => {
    const { store, hooks } = fixture;
    const file = await trackedFile('hk40-disk-disabled', 0);
    const gate = holdSaves(store, file);

    await writeUntilSeen(hooks, file, 'changed on disk before history was turned off\n');
    await untilHeld(gate, 'disk', DISK_VERSION_TIMEOUT_MS);
    await disableHistory();
    const outcome = await release(gate);
    await hooks.idle();

    assert.deepEqual(plainOutcome(outcome), NOT_KEPT);
    assert.equal(await hasVersionWith(store, file, 'changed on disk before history was turned off\n'), false, 'the change on disk was kept');
  });

  it('HK-40: Save Checkpoint still keeps a checkpoint of a file that exclude gained while the checkpoint waited in the store queue', async () => {
    const { store, hooks } = fixture;
    const prefix = 'hk40-checkpoint';
    await saveSettings(false, 0);
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(store, file, 'checkpoint café ✓\n');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));
    stubInput(cleanup, hooks, 'kept on purpose');
    recordMessages(cleanup, hooks);
    const gate = holdSaves(store, file);

    const run = commands.executeCommand(COMMANDS.saveCheckpoint);
    await untilHeld(gate, 'checkpoint');
    await excludeByPrefix(prefix);
    gate.open();
    await run;
    await hooks.idle();

    const checkpoints = (await versionsOf(store, file)).filter((version) => version.kind === 'checkpoint');
    assert.equal(checkpoints.length, 1, 'the checkpoint of the excluded file was not kept');
    const [checkpoint] = checkpoints;
    assert.ok(checkpoint !== undefined);
    assert.equal(await versionText(store, checkpoint), 'checkpoint café ✓\n');
  });
});
