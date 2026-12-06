// Helpers of the command tests: files under `commands/` folders of the fixture, versions a few seconds apart,
// command arguments as tree rows pass them, recording UI stubs and diff checks.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import {
  NotebookCellData,
  NotebookCellKind,
  NotebookEdit,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
  type InputBoxOptions,
  type NotebookDocument,
  type QuickPickItem,
  type QuickPickOptions,
} from 'vscode';
import type { FileTarget, HistoryChange, HistoryStore, SaveOutcome, SaveRequest, VersionTarget } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import type { HooksUi } from '../../../src/hooks/ui';
import type { Version, VersionKind } from '../../../src/model';
import { activeDiff, Cleanup, projectPath, waitFor } from '../hooks/helpers';

/** The locale every command test sets, so expected titles and labels match what the commands show. */
export const TEST_LOCALE = 'en-GB';

let fileCounter = 0;

/** A file name no other test in this run uses, like `compare-3.ts`, so no cached document gets in the way. */
export function uniqueName(prefix: string, ext = '.ts'): string {
  fileCounter += 1;
  return `${prefix}-${fileCounter}${ext}`;
}

/** Writes `<folder>/commands/<name>` with `content`. Clean-up deletes it and its history. */
export function commandFile(cleanup: Cleanup, store: HistoryStore, folder: 'alpha' | 'beta', name: string, content: string): string {
  const path = projectPath(folder, 'commands', name);
  cleanup.writeFile(store, path, content);
  return path;
}

/**
 * Saves one forced `save` version per entry of `contents`, oldest first, 30 s apart and ending 30 s ago,
 * and returns them in the same order (oldest first).
 */
export async function addVersions(store: HistoryStore, sourcePath: string, contents: readonly string[], endsAgoMs = 30_000): Promise<Version[]> {
  const now = Date.now();
  const versions: Version[] = [];
  for (const [index, content] of contents.entries()) {
    const time = now - endsAgoMs - (contents.length - 1 - index) * 30_000;
    const outcome = await store.saveVersion(sourcePath, { kind: 'save', content: new TextEncoder().encode(content), time, force: true });
    assert.ok(outcome.saved, `setup: version ${index} of ${sourcePath} was not saved`);
    versions.push(outcome.version);
  }
  return versions;
}

/** What a version row passes to a command. */
export function versionTarget(version: Version): VersionTarget {
  return { kind: 'version', version };
}

/** What a file row passes to a command. */
export function fileTarget(sourcePath: string, deleted: boolean): FileTarget {
  return { kind: 'file', sourcePath, deleted };
}

/** The base name of a path, as diff titles show it. */
export function baseName(path: string): string {
  return nodePath.basename(path);
}

/** Label, description and detail of a QuickPick item, joined, for matching by text. */
export function itemText(item: QuickPickItem): string {
  return [item.label, item.description ?? '', item.detail ?? ''].join(' ');
}

/** One `ui.pick` call. */
export interface PickCall {
  readonly items: readonly QuickPickItem[];
  readonly options: QuickPickOptions;
}

/**
 * Replaces `ui.pick` with a recorder. `choose` gets the items and the call number (0 for the first pick) and returns
 * the index of the item to pick, or undefined for Escape.
 */
export function stubPick(
  cleanup: Cleanup,
  hooks: HooksTestHooks,
  choose: (items: readonly QuickPickItem[], call: number) => number | undefined,
): PickCall[] {
  const calls: PickCall[] = [];
  const pick: HooksUi['pick'] = (items, options) => {
    calls.push({ items, options });
    const index = choose(items, calls.length - 1);
    return Promise.resolve(index === undefined ? undefined : items[index]);
  };
  cleanup.ui(hooks, 'pick', pick);
  return calls;
}

/** One `ui.confirm` call. */
export interface ConfirmCall {
  readonly message: string;
  readonly detail: string | undefined;
  readonly action: string;
}

/** Replaces `ui.confirm` with a recorder that answers `answer`. */
export function stubConfirm(cleanup: Cleanup, hooks: HooksTestHooks, answer: boolean): ConfirmCall[] {
  const calls: ConfirmCall[] = [];
  cleanup.ui(hooks, 'confirm', (message: string, detail: string | undefined, action: string) => {
    calls.push({ message, detail, action });
    return Promise.resolve(answer);
  });
  return calls;
}

/** Replaces `ui.input` with a recorder that answers `answer` (undefined is Escape). */
export function stubInput(cleanup: Cleanup, hooks: HooksTestHooks, answer: string | undefined): InputBoxOptions[] {
  const calls: InputBoxOptions[] = [];
  cleanup.ui(hooks, 'input', (options: InputBoxOptions) => {
    calls.push(options);
    return Promise.resolve(answer);
  });
  return calls;
}

/** Makes `store.saveVersion` answer `tooLarge` for versions of `kind` and pass every other request on, until clean-up. */
export function stubTooLarge(cleanup: Cleanup, store: HistoryStore, kind: VersionKind): void {
  const saveVersion = store.saveVersion.bind(store);
  cleanup.store(store, 'saveVersion', (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> =>
    request.kind === kind ? Promise.resolve({ saved: false, reason: 'tooLarge' }) : saveVersion(sourcePath, request),
  );
}

/** Opens the notebook at `path` in the active editor. */
export async function showNotebook(path: string): Promise<NotebookDocument> {
  const notebook = await workspace.openNotebookDocument(Uri.file(path));
  await window.showNotebookDocument(notebook);
  return notebook;
}

/** Adds a cell, so `notebook` has changes that are not on disk. */
export async function makeNotebookDirty(notebook: NotebookDocument): Promise<void> {
  const edit = new WorkspaceEdit();
  edit.set(notebook.uri, [NotebookEdit.insertCells(notebook.cellCount, [new NotebookCellData(NotebookCellKind.Code, 'print("unsaved")', 'python')])]);
  assert.ok(await workspace.applyEdit(edit), 'setup: notebook edit failed');
  assert.ok(notebook.isDirty, 'setup: the notebook is not dirty');
}

/** Records every `store.onDidChange` until clean-up. */
export function recordStoreChanges(cleanup: Cleanup, store: HistoryStore): HistoryChange[] {
  const changes: HistoryChange[] = [];
  const subscription = store.onDidChange((change) => changes.push(change));
  cleanup.defer(() => subscription.dispose());
  return changes;
}

/** Waits until the active tab is a text diff and returns it. */
export async function waitForDiff(): Promise<{ readonly original: Uri; readonly modified: Uri; readonly label: string }> {
  await waitFor(() => activeDiff() !== undefined, 'a diff editor to become active', 4000);
  const diff = activeDiff();
  assert.ok(diff);
  return diff;
}

/** Asserts that `actual` is `expected`, comparing scheme and path. */
export function assertSameUri(actual: Uri, expected: Uri, what: string): void {
  assert.equal(actual.scheme, expected.scheme, `${what}: scheme`);
  assert.equal(actual.fsPath, expected.fsPath, `${what}: path`);
}

/** Waits until the active text editor shows `uri` (same scheme and path). */
export async function waitForActiveEditor(uri: Uri): Promise<void> {
  await waitFor(() => {
    const active = window.activeTextEditor?.document.uri;
    return active !== undefined && active.scheme === uri.scheme && active.fsPath === uri.fsPath;
  }, `the active editor to show ${uri.toString()}`, 4000);
}

/** The text of `bytes` as UTF-8. */
export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** The file URI of a source path. */
export function fileUri(path: string): Uri {
  return Uri.file(path);
}

/** Writes `<folder>/commands/<name>` with `bytes` as they are. Clean-up deletes it and its history. */
export function commandFileBytes(cleanup: Cleanup, store: HistoryStore, folder: 'alpha' | 'beta', name: string, bytes: Uint8Array): string {
  const path = projectPath(folder, 'commands', name);
  fs.mkdirSync(nodePath.dirname(path), { recursive: true });
  fs.writeFileSync(path, bytes);
  cleanup.forget(store, path);
  return path;
}

/** Like `addVersions`, with the bytes of each version given as they are. */
export async function addVersionBytes(store: HistoryStore, sourcePath: string, contents: readonly Uint8Array[], endsAgoMs = 30_000): Promise<Version[]> {
  const now = Date.now();
  const versions: Version[] = [];
  for (const [index, content] of contents.entries()) {
    const time = now - endsAgoMs - (contents.length - 1 - index) * 30_000;
    const outcome = await store.saveVersion(sourcePath, { kind: 'save', content, time, force: true });
    assert.ok(outcome.saved, `setup: version ${index} of ${sourcePath} was not saved`);
    versions.push(outcome.version);
  }
  return versions;
}

/** `text` as UTF-16 little endian with its byte order mark, FF FE. */
export function utf16le(text: string): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
}

/** `text` as UTF-16 big endian with its byte order mark, FE FF. */
export function utf16be(text: string): Uint8Array {
  const little = Buffer.from(text, 'utf16le');
  return new Uint8Array(Buffer.concat([Buffer.from([0xfe, 0xff]), little.swap16()]));
}

/** `bytes` as hex, so a byte comparison fails with a readable message. */
export function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/** The bytes of the file at `path` on disk, as hex. */
export function diskHex(path: string): string {
  return fs.readFileSync(path).toString('hex');
}

/** Holds `store.saveVersion` calls of one kind until the test lets them go. */
export interface SaveGate {
  /** How many held calls have started. */
  held(): number;
  /** Waits until a held call has started, or fails after `timeoutMs`. */
  waitHeld(timeoutMs?: number): Promise<void>;
  /** Lets every held call, and every later one, go on to the real store. */
  release(): void;
}

/**
 * Makes `store.saveVersion` wait for `release()` on requests of `kind` and pass every other request on at once, until
 * clean-up. Tests release it in a `finally`: `idle()` in `afterEach` waits for a held call, so a gate left shut would hang.
 */
export function gateSaveVersion(cleanup: Cleanup, store: HistoryStore, kind: VersionKind): SaveGate {
  const saveVersion = store.saveVersion.bind(store);
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let held = 0;
  cleanup.store(store, 'saveVersion', async (sourcePath: string, request: SaveRequest): Promise<SaveOutcome> => {
    if (request.kind === kind) {
      held += 1;
      await opened;
    }
    return saveVersion(sourcePath, request);
  });
  cleanup.defer(() => open());
  return {
    held: () => held,
    waitHeld: (timeoutMs = 8000) => waitFor(() => held > 0, `a ${kind} version to reach the store`, timeoutMs),
    release: () => open(),
  };
}
