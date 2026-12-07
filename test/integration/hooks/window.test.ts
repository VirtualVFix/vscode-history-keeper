// The version window (`mergeWindow`) in a real window: saves and changes on disk within one window give the first
// version and the state at the window's end, `0` keeps every save, a checkpoint writes the held state first, and the
// test hooks' `idle()` waits for the version held for the window's end. Timing setup that the host didn't deliver
// fails as "setup not reached", not as a wrong result.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { commands, Range, Uri, window, workspace, type TextDocument, type TextEditor } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { Version } from '../../../src/model';
import { stubInput } from '../commands/helpers';
import { Cleanup, closeAllEditors, hooksFixture, sleep, versionsOf, versionText, type HooksFixture } from './helpers';
import { hooksFile, settle } from './scenario';

/** The window of these tests, in seconds: the default. */
const WINDOW_S = 5;
/**
 * The window of the test of changes on disk, in seconds: long enough that the last change, its quiet time and its
 * burst hold all fit in it with writes `DISK_WRITE_GAP_MS` apart.
 */
const DISK_WINDOW_S = 8;
/** How far apart the changes on disk are written: the quiet time plus room for an event that arrives late. */
const DISK_WRITE_GAP_MS = 1600;
/** How long disk capture waits after the last event of a file before it reads the file. */
const QUIET_MS = 1000;
/** Slack for the read after the quiet time, so an event that only just made it doesn't count as in time. */
const EVENT_MARGIN_MS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Waits until `time` (ms since the epoch). */
function sleepUntil(time: number): Promise<void> {
  return sleep(Math.max(0, time - Date.now()));
}

/** Waits for the next whole second and returns it, so a test knows where the first version's window starts. */
async function nextWholeSecond(): Promise<number> {
  const second = (Math.floor(Date.now() / 1000) + 1) * 1000;
  await sleepUntil(second);
  return second;
}

/** Polls `condition` every 50 ms; fails as "setup not reached: <what>" when it isn't true within `timeoutMs`. */
async function untilSetup(condition: () => boolean | Promise<boolean>, what: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) {
      return;
    }
    await sleep(50);
  }
  assert.fail(`setup not reached: ${what}`);
}

/** Wall-clock time of day (UTC, to the millisecond), the form the capture debug lines use. */
function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 23);
}

/** The time (ms since the epoch) of a `clock` text, taken as the one nearest to `near`. */
function fromClock(text: string, near: number): number {
  const [hours = 0, minutes = 0, seconds = 0] = text.split(':').map(Number);
  const dayStart = Math.floor(near / DAY_MS) * DAY_MS;
  const sameDay = dayStart + Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000);
  return [sameDay - DAY_MS, sameDay, sameDay + DAY_MS].reduce((best, candidate) => (Math.abs(candidate - near) < Math.abs(best - near) ? candidate : best));
}

/**
 * When the events of changes on disk to `file` arrived, in log order, from the debug lines
 * `Change on disk <file>: changed HH:MM:SS.mmm, arrived HH:MM:SS.mmm.`
 */
function changeArrivals(lines: readonly string[], file: string, near: number): number[] {
  const prefix = `Change on disk ${file}: `;
  return lines.flatMap((line) => {
    const arrived = line.startsWith(prefix) ? /arrived (\d\d:\d\d:\d\d\.\d\d\d)/.exec(line)?.[1] : undefined;
    return arrived === undefined ? [] : [fromClock(arrived, near)];
  });
}

describe('version window', () => {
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

  /** A fresh file under alpha/hooks, open in an editor, with saves and changes on disk kept apart from the counts. */
  async function openFile(prefix: string, mergeWindow: number): Promise<{ file: string; document: TextDocument; editor: TextEditor }> {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('saveOriginal', false);
    await cleanup.setting('mergeWindow', mergeWindow);
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(store, file, 'on disk\n');
    const document = await workspace.openTextDocument(Uri.file(file));
    const editor = await window.showTextDocument(document);
    // The settings above save the workspace file, which gets versions of its own: let that finish first.
    await hooks.idle();
    return { file, document, editor };
  }

  /** Replaces the whole text of the open document and saves it, without waiting for the hooks. */
  async function replaceAndSave(editor: TextEditor, text: string): Promise<void> {
    await replaceText(editor, text);
    assert.ok(await editor.document.save(), `setup not reached: the save of ${editor.document.uri.fsPath} failed`);
  }

  /** Replaces the whole text of the open document, leaving it unsaved. */
  async function replaceText(editor: TextEditor, text: string): Promise<void> {
    const document = editor.document;
    const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
    assert.ok(await editor.edit((builder) => builder.replace(whole, text)), `setup not reached: the edit of ${document.uri.fsPath} failed`);
  }

  /** The versions of `file` of one kind, newest first, with their texts. */
  async function versionsOfKind(file: string, kind: Version['kind']): Promise<{ versions: Version[]; texts: string[] }> {
    const { store } = fixture;
    const versions = (await versionsOf(store, file)).filter((version) => version.kind === kind);
    const texts = await Promise.all(versions.map((version) => versionText(store, version)));
    return { versions, texts };
  }

  it('keeps two versions of ten saves made within 4.5 s: the first state and the last', async () => {
    const { hooks } = fixture;
    const { file, editor } = await openFile('window-ten-saves', WINDOW_S);
    const start = await nextWholeSecond();

    for (let i = 0; i < 10; i += 1) {
      await sleepUntil(start + 30 + i * 450);
      await replaceAndSave(editor, `state ${i}\n`);
    }
    const lastSaved = Date.now() - start;
    assert.ok(lastSaved < WINDOW_S * 1000 - 300, `setup not reached: the tenth save ended ${lastSaved} ms into the window, too close to its end`);
    await hooks.idle();

    const { versions, texts } = await versionsOfKind(file, 'save');
    const oldest = versions[versions.length - 1];
    assert.ok(oldest, 'no save version at all');
    assert.ok(oldest.time === start, `setup not reached: the first save landed at ${oldest.timestamp}, not in the second its window was planned from`);
    assert.deepEqual(texts, ['state 9\n', 'state 0\n']);
  }).timeout(30_000);

  it('keeps every save with mergeWindow 0', async () => {
    const { hooks } = fixture;
    const { file, editor } = await openFile('window-zero', 0);

    for (let i = 0; i < 3; i += 1) {
      if (i > 0) {
        // Each save in a second of its own, so none replaces another by name.
        await sleep(1100);
      }
      await replaceAndSave(editor, `state ${i}\n`);
      await hooks.idle();
    }

    const { texts } = await versionsOfKind(file, 'save');
    assert.deepEqual(texts, ['state 2\n', 'state 1\n', 'state 0\n']);
  }).timeout(30_000);

  it('makes idle() wait for the version held for the end of the window', async () => {
    const { store, hooks } = fixture;
    const { file, editor } = await openFile('window-idle', WINDOW_S);
    await replaceAndSave(editor, 'first\n');
    await hooks.idle();
    // A second later, so the held version doesn't replace the first one by name.
    await sleep(1100);

    await replaceAndSave(editor, 'second\n');
    await untilSetup(() => store.isHolding(), 'the second save was not held for the end of the window', 2500);
    await hooks.idle();

    assert.equal(store.isHolding(), false, 'idle() resolved while a version was still held');
    const { texts } = await versionsOfKind(file, 'save');
    assert.deepEqual(texts, ['second\n', 'first\n']);
  }).timeout(30_000);

  it('writes the held state before a checkpoint saved inside the window, without waiting for its end', async () => {
    const { store, hooks } = fixture;
    const { file, editor } = await openFile('window-checkpoint', WINDOW_S);
    stubInput(cleanup, hooks, 'before the refactor');
    const start = await nextWholeSecond();

    await replaceAndSave(editor, 'first\n');
    await hooks.idle();
    // A second later, so the held state, the first version and the checkpoint each get a name of their own.
    await sleepUntil(start + 1100);
    await replaceAndSave(editor, 'held\n');
    await untilSetup(() => store.isHolding(), 'the second save was not held for the end of the window', 1500);
    await sleepUntil(start + 2200);
    await replaceText(editor, 'checkpoint text\n');

    await commands.executeCommand(COMMANDS.saveCheckpoint);
    await untilSetup(async () => (await versionsOf(store, file)).some((version) => version.kind === 'checkpoint'), 'the checkpoint was not written', 2500);
    const checkpointDone = Date.now();
    assert.ok(checkpointDone < start + WINDOW_S * 1000 - 200, `setup not reached: the checkpoint was written ${checkpointDone - start} ms into the window, too close to its end`);

    assert.equal(store.isHolding(), false, 'the held state is still waiting for the end of the window');
    const versions = await versionsOf(store, file);
    const summary = await Promise.all(versions.map(async (version) => `${version.kind}: ${await versionText(store, version)}`));
    assert.deepEqual(summary, ['checkpoint: checkpoint text\n', 'save: held\n', 'save: first\n']);
  }).timeout(30_000);

  it('keeps two versions of three changes on disk within one window: the first state and the end state', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'off');
    await cleanup.setting('mergeWindow', DISK_WINDOW_S);
    const file = hooksFile('alpha', 'window-disk', '.txt');
    cleanup.writeFile(store, file, 'start\n');
    // A checkpoint gives the file history and leaves no window open.
    assert.ok((await store.saveVersion(file, { kind: 'checkpoint', force: true })).saved, 'setup not reached: no checkpoint of the file');
    // The creation's own events and the burst window around them are over before capture starts.
    await settle(hooks, 3500);
    await cleanup.setting('captureExternalChanges', 'tracked');
    const loggedBefore = hooks.logged.length;
    const captures = (): string[] => hooks.logged.slice(loggedBefore).filter((line) => line.startsWith(`Capture of ${file} kept`));

    const start = await nextWholeSecond();
    const texts = ['disk 1\n', 'disk 2\n', 'disk 3\n'];
    /** When each write is planned: more than the quiet time apart, with room for an event that comes late. */
    const plannedAt = texts.map((_, index) => start + 50 + index * DISK_WRITE_GAP_MS);
    /** When each write started, so the events after it can be told from the ones before. */
    const wroteFrom: number[] = [];
    for (const [index, text] of texts.entries()) {
      const planned = plannedAt[index] ?? start;
      await sleepUntil(planned);
      wroteFrom.push(Date.now());
      fs.writeFileSync(file, text);
      const late = Date.now() - planned;
      assert.ok(late < 300, `setup not reached: change ${index + 1} landed ${late} ms late`);
    }
    await untilSetup(() => captures().length >= texts.length, `${captures().length} of ${texts.length} changes reached the store: ${JSON.stringify(captures())}`, 15_000);
    await hooks.idle();

    // A capture reads the file a quiet time after the last event of its change. An event of change i that arrives too
    // close to the next write makes that read see the next change's bytes, so the test would check the host, not the
    // window. Some hosts send two events per write: the first one after a write is its event, and every one before the
    // next write counts, since each starts the quiet time again.
    const arrivals = changeArrivals(hooks.logged.slice(loggedBefore), file, start);
    for (let index = 0; index + 1 < texts.length; index += 1) {
      const from = wroteFrom[index] ?? start;
      const next = wroteFrom[index + 1] ?? Number.POSITIVE_INFINITY;
      const own = arrivals.filter((arrived) => arrived >= from && arrived < next);
      assert.ok(own.length > 0, `setup not reached: no event of change ${index + 1} arrived before the next write`);
      const latest = Math.max(...own);
      const limit = (plannedAt[index + 1] ?? start) - QUIET_MS - EVENT_MARGIN_MS;
      assert.ok(latest < limit, `setup not reached: change ${index + 1} arrived ${latest - (plannedAt[index] ?? start)} ms late`);
    }

    const disk = await versionsOfKind(file, 'disk');
    const first = disk.versions[disk.versions.length - 1];
    assert.ok(first, 'no disk version at all');
    // The window opens at the first disk version's second; every later capture has to reach the store before it ends.
    const windowEnd = first.time + DISK_WINDOW_S * 1000;
    for (const line of captures()) {
      const held = /held until (\d\d:\d\d:\d\d\.\d\d\d)/.exec(line)?.[1];
      assert.ok(held !== undefined && held < clock(windowEnd), `setup not reached: a capture went to the store after the window's end at ${clock(windowEnd)}: ${line}`);
    }
    assert.deepEqual(disk.texts, ['disk 3\n', 'disk 1\n']);
  }).timeout(40_000);
});
