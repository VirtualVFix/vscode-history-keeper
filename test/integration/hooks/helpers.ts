// Shared helpers of section B's integration tests (hooks and commands): the store and test hooks, fixture paths,
// settings and seams that put themselves back, editors and polling.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, ConfigurationTarget, extensions, Range, TabInputTextDiff, Uri, window, workspace, type FileSystem } from 'vscode';
import { CONFIG_SECTION, EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi, HistoryStore } from '../../../src/contracts';
import type { HooksTestHooks } from '../../../src/hooks';
import type { HooksUi } from '../../../src/hooks/ui';
import type { Version } from '../../../src/model';
import { outsideBase } from '../outsideBase';

/** The store and section B's test hooks. */
export interface HooksFixture {
  readonly store: HistoryStore;
  readonly hooks: HooksTestHooks;
}

/** Activates the extension and returns the store with `api.test.hooks`. */
export async function hooksFixture(): Promise<HooksFixture> {
  const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  const api = await extension.activate();
  const hooks = api.test?.hooks as HooksTestHooks | undefined;
  assert.ok(hooks && typeof hooks.idle === 'function' && hooks.ui !== undefined, 'api.test.hooks is missing');
  return { store: api.store, hooks };
}

/** Root of a workspace folder of the multi fixture, by name (`alpha` or `beta`). */
export function folderRoot(name: string): string {
  const folder = (workspace.workspaceFolders ?? []).find((candidate) => candidate.name === name);
  assert.ok(folder, `workspace folder ${name} not found`);
  return folder.uri.fsPath;
}

/** Absolute path inside a workspace folder. */
export function projectPath(folder: string, ...segments: string[]): string {
  return Uri.file(nodePath.join(folderRoot(folder), ...segments)).fsPath;
}

/**
 * Absolute path in the window's folder for outside files, inside no workspace folder. It sits under the OS temp folder,
 * not next to the workspace folders: their fixture copy is under `.vscode-test/`, which keeps an outside file out of the
 * history by the dot rule and the default exclude.
 */
export function outsidePath(...segments: string[]): string {
  return Uri.file(nodePath.join(outsideBase(), ...segments)).fsPath;
}

/** Runs registered clean-up steps in reverse order. One per test file, run in `afterEach`. */
export class Cleanup {
  private readonly steps: (() => unknown)[] = [];

  /** Registers a step. */
  defer(step: () => unknown): void {
    this.steps.push(step);
  }

  /** Runs every step, newest first, even when one fails, then throws the first failure. */
  async run(): Promise<void> {
    let failure: unknown;
    while (this.steps.length > 0) {
      const step = this.steps.pop();
      try {
        await step?.();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) {
      throw failure;
    }
  }

  /** Sets `historyKeeper.<key>` in the workspace (or `target`) and puts the old value back on clean-up. */
  async setting(key: string, value: unknown, target: ConfigurationTarget = ConfigurationTarget.Workspace): Promise<void> {
    const config = workspace.getConfiguration(CONFIG_SECTION);
    const inspected = config.inspect(key);
    const old =
      target === ConfigurationTarget.Global
        ? inspected?.globalValue
        : target === ConfigurationTarget.Workspace
          ? inspected?.workspaceValue
          : inspected?.workspaceFolderValue;
    await config.update(key, value, target);
    this.defer(() => workspace.getConfiguration(CONFIG_SECTION).update(key, old, target));
  }

  /** Replaces one field of the UI seam and puts it back on clean-up. */
  ui<K extends keyof HooksUi>(hooks: HooksTestHooks, key: K, value: HooksUi[K]): void {
    const ui = hooks.ui as { -readonly [P in keyof HooksUi]: HooksUi[P] };
    const old = ui[key];
    ui[key] = value;
    this.defer(() => {
      ui[key] = old;
    });
  }

  /** Replaces one method of the store object and puts it back on clean-up. Works on the stand-in and the real store. */
  store<K extends keyof HistoryStore>(store: HistoryStore, key: K, value: HistoryStore[K]): void {
    const target = store as unknown as Record<string, unknown>;
    const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
    const old = target[key as string];
    target[key as string] = value;
    this.defer(() => {
      if (hadOwn) {
        target[key as string] = old;
      } else {
        delete target[key as string];
      }
    });
  }

  /** Writes `content` to `path` with Node, creating folders, and on clean-up deletes the file and its history. */
  writeFile(store: HistoryStore, path: string, content: string): void {
    fs.mkdirSync(nodePath.dirname(path), { recursive: true });
    fs.writeFileSync(path, content);
    this.forget(store, path);
  }

  /** On clean-up: deletes `path` if it exists and every version of it. */
  forget(store: HistoryStore, path: string): void {
    this.defer(async () => {
      fs.rmSync(path, { force: true });
      await store.deleteFileHistory(path);
    });
  }
}

/** UI calls a test recorded. */
export interface UiCall {
  readonly method: keyof HooksUi;
  readonly message: string;
}

/** Replaces `info`, `warn` and `error` with recorders and returns the record. */
export function recordMessages(cleanup: Cleanup, hooks: HooksTestHooks): UiCall[] {
  const calls: UiCall[] = [];
  for (const method of ['info', 'warn', 'error'] as const) {
    cleanup.ui(hooks, method, (message: string) => {
      calls.push({ method, message });
    });
  }
  return calls;
}

/**
 * Replaces methods of `workspace.fs` with the ones `override` returns for the real file system, and puts the real one
 * back on clean-up. The extension and its tests share one `vscode` API object, so the extension's file access goes
 * through the replacement too. The file system object itself is frozen, so the `fs` getter of `workspace` is redefined.
 */
export function replaceWorkspaceFs(cleanup: Cleanup, override: (real: FileSystem) => Partial<FileSystem>): void {
  const target = workspace as object;
  const descriptor = Object.getOwnPropertyDescriptor(target, 'fs');
  assert.ok(descriptor?.configurable === true, "setup: workspace.fs can't be replaced in this VS Code");
  const real = workspace.fs;
  const fields: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(override(real))) {
    fields[key] = { value, enumerable: true };
  }
  const replaced = Object.create(real, fields) as FileSystem;
  Object.defineProperty(target, 'fs', { configurable: true, enumerable: descriptor.enumerable, get: () => replaced });
  cleanup.defer(() => {
    Object.defineProperty(target, 'fs', descriptor);
  });
  assert.equal(workspace.fs, replaced, 'setup: workspace.fs was not replaced');
}

/** Polls `condition` every 50 ms until it's true, or fails after `timeoutMs` with `what`. */
export async function waitFor(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) {
      return;
    }
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Waits `ms`. For "nothing happens" checks, which have no event to wait for. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Opens `path` in an editor, replaces its whole text with `text`, saves it and waits until section B is idle. */
export async function editAndSave(hooks: HooksTestHooks, path: string, text: string): Promise<void> {
  const document = await workspace.openTextDocument(Uri.file(path));
  const editor = await window.showTextDocument(document);
  const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
  const replaced = await editor.edit((builder) => builder.replace(whole, text));
  assert.ok(replaced, `edit of ${path} failed`);
  assert.ok(await document.save(), `save of ${path} failed`);
  await hooks.idle();
}

/** The versions of `path`, newest first. */
export function versionsOf(store: HistoryStore, path: string): Promise<readonly Version[]> {
  return store.listVersions(path);
}

/** The text of a version. */
export async function versionText(store: HistoryStore, version: Version): Promise<string> {
  return new TextDecoder().decode(await store.readVersion(version));
}

/** The active tab's diff, or undefined when the active tab isn't a text diff. */
export function activeDiff(): { readonly original: Uri; readonly modified: Uri; readonly label: string } | undefined {
  const tab = window.tabGroups.activeTabGroup.activeTab;
  if (!tab || !(tab.input instanceof TabInputTextDiff)) {
    return undefined;
  }
  return { original: tab.input.original, modified: tab.input.modified, label: tab.label };
}

/** Closes every editor without asking to save. */
export async function closeAllEditors(): Promise<void> {
  for (let i = 0; i < 30 && window.tabGroups.all.some((group) => group.tabs.length > 0); i++) {
    await commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  }
  await commands.executeCommand('workbench.action.closeAllEditors');
}
