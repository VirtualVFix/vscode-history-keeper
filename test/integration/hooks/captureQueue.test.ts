// What a save keeps when the store is slow, and with no size limit: each save keeps the bytes and time of its own
// event even when the store's queue holds it back (HK-04), and `maxFileSizeMB: 0` keeps the first save's original
// (HK-09).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, NotebookCellData, NotebookCellKind, NotebookEdit, Range, Uri, window, workspace, WorkspaceEdit } from 'vscode';
import type { HistoryStore, SaveOutcome, SaveRequest } from '../../../src/contracts';
import type { Version } from '../../../src/model';
import { Cleanup, closeAllEditors, editAndSave, hooksFixture, sleep, versionsOf, waitFor, type HooksFixture } from './helpers';
import { fixtureText, hooksFile, only } from './scenario';

/** How late a save event may reach the hooks after `save()` resolved. */
const EVENT_SLACK_MS = 500;
/** Between the two saves: more than a second plus the slack, so the second save's event falls in a later second. */
const BETWEEN_SAVES_MS = 1600;
/**
 * How long the gate stays shut after the second save: more than a second plus the slack, so a version timed when the
 * queue lets it through can't pass for either save.
 */
const HOLD_AFTER_MS = 2000;

/** A hold on `store.saveVersion` for some paths: their calls wait until `open()`, then run as they came. */
interface SaveGate {
  /** How many calls for the held paths came in so far. */
  calls(): number;
  /** Lets every held call and every later one through. */
  open(): void;
}

describe('save capture with a held store queue (HK-04)', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  /** Opens the gate of the running test, so `idle()` can't hang on it when the test fails early. */
  let openGate: (() => void) | undefined;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    openGate?.();
    openGate = undefined;
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
  });

  /** Holds the store's saves of `paths` until the returned gate opens. The real `saveVersion` runs after. */
  function holdSaves(store: HistoryStore, paths: readonly string[]): SaveGate {
    const original = store.saveVersion.bind(store);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    cleanup.store(store, 'saveVersion', async (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> => {
      if (paths.includes(sourcePath)) {
        count += 1;
        await gate;
      }
      return original(sourcePath, request);
    });
    openGate = release;
    return { calls: () => count, open: release };
  }

  /** Replaces the editor's whole text with `text` and saves, without waiting for the hooks: the store is held. */
  async function editAndSaveHeld(path: string, text: string): Promise<void> {
    const document = await workspace.openTextDocument(Uri.file(path));
    const editor = await window.showTextDocument(document);
    const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
    assert.ok(await editor.edit((builder) => builder.replace(whole, text)), `edit of ${path} failed`);
    assert.ok(await document.save(), `save of ${path} failed`);
  }

  /** The bytes of a version as a Buffer, for exact comparisons. */
  async function versionBytes(store: HistoryStore, version: Version): Promise<Buffer> {
    return Buffer.from(await store.readVersion(version));
  }

  /**
   * Fails unless the version's time (whole seconds, as versions are named) lies within the save that ran from `before`
   * to `after`. The save event can reach the hooks a moment after `save()` resolved, hence the slack.
   */
  function assertSavedWithin(version: Version, before: number, after: number, what: string): void {
    const earliest = Math.floor(before / 1000) * 1000;
    const latest = after + EVENT_SLACK_MS;
    assert.ok(
      version.time >= earliest && version.time <= latest,
      `${what} is timed ${version.timestamp} (${version.time}), not within its save (${earliest} to ${latest})`,
    );
  }

  /** UTF-16LE bytes of `text` behind a byte order mark. */
  function utf16WithBom(text: string): Buffer {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  }

  it('HK-04: keeps both saves with their own bytes and times when the store queue holds them across two seconds', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('saveOriginal', false);
    const file = hooksFile('alpha', 'held-queue', '.txt');
    cleanup.writeFile(store, file, 'on disk before the saves\n');
    const gate = holdSaves(store, [file]);

    const before1 = Date.now();
    await editAndSaveHeld(file, 'first save\n');
    const after1 = Date.now();
    const bytes1 = fs.readFileSync(file);
    await waitFor(() => gate.calls() >= 1, 'the first save to reach the store');
    await sleep(BETWEEN_SAVES_MS);
    const before2 = Date.now();
    await editAndSaveHeld(file, 'second save, a little longer\n');
    const after2 = Date.now();
    const bytes2 = fs.readFileSync(file);
    await sleep(HOLD_AFTER_MS);
    gate.open();
    await hooks.idle();

    const saves = (await versionsOf(store, file)).filter((version) => version.kind === 'save');
    assert.equal(saves.length, 2, `expected two save versions, got ${saves.map((version) => version.timestamp).join(', ')}`);
    const [newer, older] = saves;
    assert.ok(newer && older);
    assert.deepEqual(await versionBytes(store, older), bytes1, 'the older version should hold the first save');
    assert.deepEqual(await versionBytes(store, newer), bytes2, 'the newer version should hold the second save');
    assertSavedWithin(older, before1, after1, 'the first save version');
    assertSavedWithin(newer, before2, after2, 'the second save version');
  });

  it('HK-04: keeps the exact disk bytes of a clean UTF-16LE file with a BOM saved without edits while the queue is held', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('saveOriginal', false);
    const file = hooksFile('alpha', 'held-utf16', '.txt');
    cleanup.forget(store, file);
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, utf16WithBom('ünïcödé, ✓ and 𝄞 in UTF-16\r\n'));
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));
    const gate = holdSaves(store, [file]);

    // The editor's Save command saves a clean document too.
    const before1 = Date.now();
    await commands.executeCommand('workbench.action.files.save');
    const after1 = Date.now();
    await waitFor(() => gate.calls() >= 1, 'the save event of the clean UTF-16 file', 5000);
    const bytes1 = fs.readFileSync(file);
    await sleep(BETWEEN_SAVES_MS);
    const before2 = Date.now();
    await editAndSaveHeld(file, 'ünïcödé, ✓ and 𝄞 in UTF-16, edited\r\n');
    const after2 = Date.now();
    const bytes2 = fs.readFileSync(file);
    assert.deepEqual(bytes2.subarray(0, 2), Buffer.from([0xff, 0xfe]), 'setup: the edited file lost its UTF-16LE BOM');
    await sleep(HOLD_AFTER_MS);
    gate.open();
    await hooks.idle();

    const saves = (await versionsOf(store, file)).filter((version) => version.kind === 'save');
    assert.equal(saves.length, 2, `expected two save versions, got ${saves.map((version) => version.timestamp).join(', ')}`);
    const [newer, older] = saves;
    assert.ok(newer && older);
    assert.deepEqual(await versionBytes(store, older), bytes1, 'the clean save version should hold the disk bytes exactly');
    assert.deepEqual(await versionBytes(store, newer), bytes2, 'the edited save version should hold the disk bytes exactly');
    assertSavedWithin(older, before1, after1, 'the clean save version');
    assertSavedWithin(newer, before2, after2, 'the edited save version');
  });
});

describe('first-save original and the size limit (HK-09)', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
  });

  /** Capture on disk off and `saveOriginal` on, with `maxFileSizeMB` set to `limit`. */
  async function settings(limit: number): Promise<void> {
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('saveOriginal', true);
    await cleanup.setting('maxFileSizeMB', limit);
  }

  /** The bytes of a version as a Buffer, for exact comparisons. */
  async function versionBytes(store: HistoryStore, version: Version): Promise<Buffer> {
    return Buffer.from(await store.readVersion(version));
  }

  it('HK-09: keeps the original with the pre-save bytes and the save with the saved bytes of a text file with no size limit', async () => {
    const { store, hooks } = fixture;
    await settings(0);
    const file = hooksFile('alpha', 'unlimited-original', '.txt');
    cleanup.writeFile(store, file, 'content before the first save\n');
    const beforeSave = fs.readFileSync(file);

    await editAndSave(hooks, file, 'content of the first save\n');
    const afterSave = fs.readFileSync(file);

    const versions = await versionsOf(store, file);
    const original = only(versions.filter((version) => version.kind === 'original'), 'original version');
    const save = only(versions.filter((version) => version.kind === 'save'), 'save version');
    assert.deepEqual(await versionBytes(store, original), beforeSave);
    assert.deepEqual(await versionBytes(store, save), afterSave);
    assert.ok(original.time < save.time, `original (${original.timestamp}) should be older than the save (${save.timestamp})`);
  });

  it('HK-09: keeps the original with the pre-save bytes and the save with the saved bytes of a notebook with no size limit', async () => {
    const { store, hooks } = fixture;
    await settings(0);
    const file = hooksFile('alpha', 'unlimited-notebook', '.ipynb');
    cleanup.writeFile(store, file, fixtureText('alpha', 'notebook.ipynb'));
    const beforeSave = fs.readFileSync(file);

    const notebook = await workspace.openNotebookDocument(Uri.file(file));
    const edit = new WorkspaceEdit();
    edit.set(notebook.uri, [
      NotebookEdit.insertCells(notebook.cellCount, [new NotebookCellData(NotebookCellKind.Code, 'print("added before the save")', 'python')]),
    ]);
    assert.ok(await workspace.applyEdit(edit), 'notebook edit failed');
    assert.ok(await notebook.save(), 'notebook save failed');
    await hooks.idle();
    const afterSave = fs.readFileSync(file);

    const versions = await versionsOf(store, file);
    const original = only(versions.filter((version) => version.kind === 'original'), 'original version');
    const save = only(versions.filter((version) => version.kind === 'save'), 'save version');
    assert.deepEqual(await versionBytes(store, original), beforeSave);
    assert.deepEqual(await versionBytes(store, save), afterSave);
  });

  it('HK-09: keeps no original of a file over a positive size limit', async () => {
    const { store, hooks } = fixture;
    // About 105 bytes.
    await settings(0.0001);
    const file = hooksFile('alpha', 'limited-original', '.txt');
    cleanup.writeFile(store, file, `${'over the limit '.repeat(20)}\n`);

    await editAndSave(hooks, file, `${'still over the limit '.repeat(20)}\n`);

    assert.deepEqual(
      (await versionsOf(store, file)).map((version) => version.kind),
      [],
      'a file over the limit should get neither an original nor a save',
    );
  });

  it('HK-09: keeps the original of a file under a positive size limit', async () => {
    const { store, hooks } = fixture;
    await settings(1);
    const file = hooksFile('alpha', 'under-limit-original', '.txt');
    cleanup.writeFile(store, file, 'small before the save\n');
    const beforeSave = fs.readFileSync(file);

    await editAndSave(hooks, file, 'small after the save\n');

    const original = only((await versionsOf(store, file)).filter((version) => version.kind === 'original'), 'original version');
    assert.deepEqual(await versionBytes(store, original), beforeSave);
  });
});
