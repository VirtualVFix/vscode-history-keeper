// What a save keeps when the store is slow, and with no size limit: each save keeps the bytes and time of its own
// event even when the store's queue holds it back, a save whose read of the file comes after a later save keeps nothing
// under its own time (HK-04), and `maxFileSizeMB: 0` keeps the first save's original (HK-09).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import {
  commands,
  NotebookCellData,
  NotebookCellKind,
  NotebookEdit,
  Range,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
  type FileStat,
} from 'vscode';
import type { HistoryStore, SaveOutcome, SaveRequest } from '../../../src/contracts';
import type { Version } from '../../../src/model';
import {
  Cleanup,
  closeAllEditors,
  editAndSave,
  hooksFixture,
  replaceWorkspaceFs,
  sleep,
  versionsOf,
  waitFor,
  type HooksFixture,
} from './helpers';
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

  // The hooks take a save's time when its event comes, then stat and read the file. These tests hold that read of the
  // first save until the second save is on disk and its own read is done, so the first read returns the second save's
  // bytes. Today the hooks keep those bytes under the first save's time (and the second save adds nothing, as its bytes
  // are the newest version's): a version dated to a save that never wrote them. The first save's bytes are gone from
  // disk by then, so the right outcome is to keep the second save's bytes once, under the second save's time, and say
  // once in the log that the first save's revision couldn't be captured.
  describe('with the read of the first save held across the second (HK-04)', () => {
    /** A hold on `workspace.fs` calls of one file: the held ones wait until `open()`. */
    interface FsGate {
      /** How many reads of the file came in so far, held ones included. */
      reads(): number;
      /** How many calls of the file wait for the gate now. */
      waiting(): number;
      /** From now on, calls go straight through. The ones already held keep waiting for `open()`. */
      stopHolding(): void;
      /** Lets the held calls go on: they see the file as it is then. */
      open(): void;
    }

    /**
     * Replaces `workspace.fs.readFile` and `workspace.fs.stat` for `path`: counts the reads, and holds each call that
     * `holds(kind, nth)` picks (`nth` counts the calls of that kind, from 1) until the gate opens, while holding is on.
     */
    function holdCalls(path: string, holds: (kind: 'readFile' | 'stat', nth: number) => boolean): FsGate {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const counts = { readFile: 0, stat: 0 };
      let holding = true;
      let waiting = 0;
      /** Counts a call of `kind` on the file, and waits for the gate when it is one to hold. */
      const pass = async (uri: Uri, kind: 'readFile' | 'stat'): Promise<void> => {
        if (uri.scheme !== 'file' || uri.fsPath !== path) {
          return;
        }
        counts[kind] += 1;
        if (holding && holds(kind, counts[kind])) {
          waiting += 1;
          await gate;
          waiting -= 1;
        }
      };
      replaceWorkspaceFs(cleanup, (real) => ({
        readFile: async (uri: Uri): Promise<Uint8Array> => {
          await pass(uri, 'readFile');
          return real.readFile(uri);
        },
        stat: async (uri: Uri): Promise<FileStat> => {
          await pass(uri, 'stat');
          return real.stat(uri);
        },
      }));
      openGate = release;
      return {
        reads: () => counts.readFile,
        waiting: () => waiting,
        stopHolding: () => {
          holding = false;
        },
        open: release,
      };
    }

    /** Holds the first `workspace.fs.readFile` of `path` until the returned gate opens. */
    function holdFirstRead(path: string): FsGate {
      return holdCalls(path, (kind, nth) => kind === 'readFile' && nth === 1);
    }

    /**
     * Holds every `workspace.fs.stat` of `path` until the returned gate opens, until `stopHolding()`. Every stat, since
     * the History view stats the file too, and a hold on the first stat alone may catch the view's and not the save's.
     */
    function holdStats(path: string): FsGate {
      return holdCalls(path, (kind) => kind === 'stat');
    }

    /**
     * Fails if a version holds `bytes2` with a time within the first save, then fails unless the only version is a save
     * of exactly `bytes2` timed within the second save.
     */
    async function assertOnlySecondSaveKept(
      store: HistoryStore,
      file: string,
      first: { readonly before: number; readonly after: number },
      second: { readonly before: number; readonly after: number; readonly bytes: Buffer },
    ): Promise<void> {
      const versions = await versionsOf(store, file);
      const firstEarliest = Math.floor(first.before / 1000) * 1000;
      for (const version of versions) {
        const inFirstSave = version.time >= firstEarliest && version.time <= first.after + EVENT_SLACK_MS;
        assert.ok(
          !(inFirstSave && (await versionBytes(store, version)).equals(second.bytes)),
          `version ${version.timestamp} pairs the first save's time with the second save's bytes`,
        );
      }
      const kept = only(versions, 'version');
      assert.equal(kept.kind, 'save');
      assert.deepEqual(await versionBytes(store, kept), second.bytes, 'the version should hold the second save exactly');
      assertSavedWithin(kept, second.before, second.after, 'the second save version');
    }

    /** Fails unless exactly one new log line names `file` and says a later save took the first save's place. */
    function assertOneLostRevisionLine(logged: readonly string[], file: string): void {
      const lines = logged.filter((line) => line.includes(file) && /later save/i.test(line));
      assert.equal(lines.length, 1, `expected one log line about the lost revision of ${file}, got: ${JSON.stringify(logged)}`);
    }

    it('HK-04: keeps only the second save, under its own time, and logs once when the first save read the second save bytes', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      await cleanup.setting('saveOriginal', false);
      const file = hooksFile('alpha', 'held-read', '.txt');
      cleanup.writeFile(store, file, 'on disk before the saves\n');
      const gate = holdFirstRead(file);
      const loggedBefore = hooks.logged.length;

      const before1 = Date.now();
      await editAndSaveHeld(file, 'first save\n');
      const after1 = Date.now();
      await waitFor(() => gate.reads() >= 1, 'the first save to read the file');
      await sleep(BETWEEN_SAVES_MS);
      const before2 = Date.now();
      await editAndSaveHeld(file, 'second save, a little longer\n');
      const after2 = Date.now();
      const bytes2 = fs.readFileSync(file);
      await waitFor(() => gate.reads() >= 2, 'the second save to read the file');
      gate.open();
      await hooks.idle();

      await assertOnlySecondSaveKept(store, file, { before: before1, after: after1 }, { before: before2, after: after2, bytes: bytes2 });
      assertOneLostRevisionLine(hooks.logged.slice(loggedBefore), file);
    });

    it('HK-04: keeps only the exact bytes of the second save of a clean UTF-16LE file with a BOM when the first save read them', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      await cleanup.setting('saveOriginal', false);
      const file = hooksFile('alpha', 'held-read-utf16', '.txt');
      cleanup.forget(store, file);
      fs.mkdirSync(nodePath.dirname(file), { recursive: true });
      fs.writeFileSync(file, utf16WithBom('ünïcödé, ✓ and 𝄞 in UTF-16\r\n'));
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));
      const gate = holdFirstRead(file);
      const loggedBefore = hooks.logged.length;

      // The editor's Save command saves a clean document too.
      const before1 = Date.now();
      await commands.executeCommand('workbench.action.files.save');
      const after1 = Date.now();
      await waitFor(() => gate.reads() >= 1, 'the clean save to read the file', 5000);
      await sleep(BETWEEN_SAVES_MS);
      const before2 = Date.now();
      await editAndSaveHeld(file, 'ünïcödé, ✓ and 𝄞 in UTF-16, edited\r\n');
      const after2 = Date.now();
      const bytes2 = fs.readFileSync(file);
      assert.deepEqual(bytes2.subarray(0, 2), Buffer.from([0xff, 0xfe]), 'setup: the edited file lost its UTF-16LE BOM');
      await waitFor(() => gate.reads() >= 2, 'the edited save to read the file');
      gate.open();
      await hooks.idle();

      await assertOnlySecondSaveKept(store, file, { before: before1, after: after1 }, { before: before2, after: after2, bytes: bytes2 });
      assertOneLostRevisionLine(hooks.logged.slice(loggedBefore), file);
    });

    // Here the first save's stat waits too, so its stat, read and second stat all come after the second save is on disk:
    // the file holds still during the first save's read, and only the second save's stat, equal to the first's, tells
    // that the bytes are the second save's. Every stat of the file waits until the second save starts, so the first
    // save's is among them whatever else stats the file meanwhile; the second save's goes straight through.
    it('HK-04: keeps only the second save, under its own time, and logs once when the first save stat and read the file after the second save', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      await cleanup.setting('saveOriginal', false);
      const file = hooksFile('alpha', 'held-stat', '.txt');
      cleanup.writeFile(store, file, 'on disk before the saves\n');
      const gate = holdStats(file);
      const loggedBefore = hooks.logged.length;

      const before1 = Date.now();
      await editAndSaveHeld(file, 'first save\n');
      const after1 = Date.now();
      await waitFor(() => gate.waiting() >= 1, 'the first save to stat the file');
      await sleep(BETWEEN_SAVES_MS);
      // The hooks read the file only after a stat, and every stat waits: a read now would come from elsewhere.
      assert.equal(gate.reads(), 0, 'setup: the file was read before the second save, while every stat of it was held');
      gate.stopHolding();
      const before2 = Date.now();
      await editAndSaveHeld(file, 'second save, a little longer\n');
      const after2 = Date.now();
      const bytes2 = fs.readFileSync(file);
      await waitFor(() => gate.reads() >= 1, 'the second save to read the file');
      gate.open();
      await hooks.idle();

      assert.ok(gate.reads() >= 2, `setup: the first save never read the file (${gate.reads()} reads)`);
      await assertOnlySecondSaveKept(store, file, { before: before1, after: after1 }, { before: before2, after: after2, bytes: bytes2 });
      assertOneLostRevisionLine(hooks.logged.slice(loggedBefore), file);
    });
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
