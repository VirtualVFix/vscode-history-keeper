// Helpers of the command tests: files under `commands/` folders of the fixture, versions a few seconds apart,
// command arguments as tree rows pass them, recording UI stubs and diff checks.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import {
  ConfigurationTarget,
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
import { CONFIG_SECTION } from '../../../src/constants';
import type { FileTarget, HistoryChange, HistoryStore, SaveOutcome, SaveRequest, VersionTarget } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import type { HooksUi } from '../../../src/hooks/ui';
import type { Version, VersionKind } from '../../../src/model';
import { activeDiff, Cleanup, projectPath, waitFor } from '../hooks/helpers';
import { recordAsk } from '../hooks/scenario';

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

/**
 * Sets the user-level `historyKeeper.<key>` and waits until this window reads it back. Clean-up puts the old value back
 * the same way. User settings leave the fixture's .code-workspace file alone, so no save of it gets in the way.
 */
export async function userSetting(cleanup: Cleanup, key: string, value: unknown): Promise<void> {
  const old = workspace.getConfiguration(CONFIG_SECTION).inspect(key)?.globalValue;
  cleanup.defer(() => updateUserSetting(key, old));
  await updateUserSetting(key, value);
}

async function updateUserSetting(key: string, value: unknown): Promise<void> {
  await workspace.getConfiguration(CONFIG_SECTION).update(key, value, ConfigurationTarget.Global);
  await waitFor(
    () => JSON.stringify(workspace.getConfiguration(CONFIG_SECTION).inspect(key)?.globalValue) === JSON.stringify(value),
    `the user setting ${key} to reach this window`,
    5000,
  );
}

/**
 * Switches the store to `folder` mode in a new empty folder under the OS temp folder and returns the folder's real path.
 * Saving is off (`enabled: never`), so only the test writes there, and a storage switch question that still comes is
 * answered Keep Both. Clean-up puts the settings back, switches the store back, then deletes the folder.
 */
export async function useTempStorageFolder(cleanup: Cleanup, store: HistoryStore, hooks: HooksTestHooks, prefix: string): Promise<string> {
  const folder = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), `hk-${prefix}-`)));
  cleanup.defer(() => fs.rmSync(folder, { recursive: true, force: true }));
  recordAsk(cleanup, hooks, 'Keep Both');
  cleanup.defer(async () => {
    await store.applyStorageSettings(false);
    await hooks.idle();
  });
  await userSetting(cleanup, 'enabled', 'never');
  await userSetting(cleanup, 'storage.folder', folder);
  await userSetting(cleanup, 'storage.mode', 'folder');
  await store.applyStorageSettings(false);
  // The settings changes started the storage switch's quiet time: let it pass, it finds nothing left to switch.
  await hooks.idle();
  assert.equal(store.target.mode, 'folder', 'setup: the store is not in folder mode');
  assert.equal(store.target.folder, folder, 'setup: the store does not use the temp storage folder');
  return folder;
}

/** Writes each file of `files` (paths relative to `root`, with `/`) with Node, creating folders. */
export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, text] of Object.entries(files)) {
    const path = nodePath.join(root, ...relative.split('/'));
    fs.mkdirSync(nodePath.dirname(path), { recursive: true });
    fs.writeFileSync(path, text);
  }
}

/** Every file under `dir` with its text, keyed by its path relative to `dir` with `/`. Empty when `dir` is missing. */
export function readFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (folder: string, prefix: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(nodePath.join(folder, entry.name), relative);
      } else {
        files[relative] = fs.readFileSync(nodePath.join(folder, entry.name), 'utf8');
      }
    }
  };
  if (fs.existsSync(dir)) {
    walk(dir, '');
  }
  return files;
}

/** `files` without the keys in `drop`. */
export function withoutFiles(files: Readonly<Record<string, string>>, drop: readonly string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(files).filter(([relative]) => !drop.includes(relative)));
}

/**
 * A version file name, `<name>_<yyyyMMddHHmmss><ext>` with the local date parts of `time`, computed here
 * independently of the extension.
 */
export function versionFileName(name: string, ext: string, time: number): string {
  const date = new Date(time);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  const timestamp =
    pad(date.getFullYear(), 4) + pad(date.getMonth() + 1) + pad(date.getDate()) + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
  return `${name}_${timestamp}${ext}`;
}

/** Noon, local time, `days` days before today: far from midnight and from clock changes, so its timestamp is unambiguous. */
export function noonDaysAgo(days: number): number {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

/** A time on a whole second, `minutes` minutes before now. */
export function minutesAgo(minutes: number): number {
  return (Math.floor(Date.now() / 1000) - minutes * 60) * 1000;
}

/** The text of a `project.json` naming `name` and `root`, as the store writes one. */
export function projectFileText(name: string, root: string): string {
  return JSON.stringify({ name, root }, null, 2) + '\n';
}

/** The text of a sidecar with `kind` and an optional `note`. */
export function sidecarText(kind: VersionKind, note?: string): string {
  return JSON.stringify(note === undefined ? { kind } : { kind, note }, null, 2) + '\n';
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

/** Holds `store.readVersion` calls of one version until the test lets them go: the same handle as `SaveGate`. */
export type ReadGate = SaveGate;

/**
 * Makes `store.readVersion` wait for `release()` when it reads `version` (matched by its version file) and pass every
 * other read on at once, until clean-up. The first `skip` reads of `version` pass too. Tests release it in a `finally`,
 * as with `gateSaveVersion`.
 */
export function gateReadVersion(cleanup: Cleanup, store: HistoryStore, version: Version, skip = 0): ReadGate {
  const readVersion = store.readVersion.bind(store);
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let held = 0;
  let passed = 0;
  cleanup.store(store, 'readVersion', async (read: Version): Promise<Uint8Array> => {
    if (read.versionPath === version.versionPath) {
      if (passed < skip) {
        passed += 1;
        return readVersion(read);
      }
      held += 1;
      await opened;
    }
    return readVersion(read);
  });
  cleanup.defer(() => open());
  return {
    held: () => held,
    waitHeld: (timeoutMs = 8000) => waitFor(() => held > 0, `the read of ${baseName(version.versionPath)} to reach the store`, timeoutMs),
    release: () => open(),
  };
}

/** A new empty folder under the OS temp folder, by its real path. Clean-up deletes it. */
export function tempFolder(cleanup: Cleanup, prefix: string): string {
  const folder = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), `hk-${prefix}-`)));
  cleanup.defer(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/**
 * Makes the store write in `folder` mode in a new temp folder and returns the folder. No setting changes, so no storage
 * switch question comes, and nothing moves: the window's own history stays where it is, and a storage move the test
 * starts from here moves only what the test wrote. Clean-up switches the store back to the target it had, without
 * moving, then deletes the folder. Store calls run in order, so the switch back waits for a move still running.
 */
export async function writeToTempFolder(cleanup: Cleanup, store: HistoryStore, hooks: HooksTestHooks, prefix: string): Promise<string> {
  const folder = tempFolder(cleanup, prefix);
  const before = { ...store.target };
  cleanup.defer(async () => {
    await store.applyStorageSettings(false, before);
    await hooks.idle();
  });
  await store.applyStorageSettings(false, { mode: 'folder', folder });
  assert.deepEqual({ ...store.target }, { mode: 'folder', folder }, 'setup: the store does not write in the temp folder');
  return folder;
}
