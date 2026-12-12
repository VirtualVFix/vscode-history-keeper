// Helpers of the hooks tests only: unique file names under the fixture's `hooks/` folders, a recorder for `ui.ask`,
// and the wait used by "nothing happens" checks.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import type { HooksTestHooks } from '../../../src/hooks';
import type { HooksUi } from '../../../src/hooks/ui';
import type { Version } from '../../../src/model';
import { type Cleanup, outsidePath, projectPath, sleep } from './helpers';

let counter = 0;

/** A file name no other test uses in this run: `<prefix>-<run>-<n><ext>`. */
export function uniqueName(prefix: string, ext: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}${ext}`;
}

/** A fresh path under `<folder>/hooks/` of a workspace folder (`alpha` or `beta`), with optional subfolders. */
export function hooksFile(folder: string, prefix: string, ext: string, ...subfolders: string[]): string {
  return projectPath(folder, 'hooks', ...subfolders, uniqueName(prefix, ext));
}

/** A fresh path under `hooks/` of the window's folder for outside files (`outsidePath`), in no workspace folder. */
export function outsideHooksFile(prefix: string, ext: string): string {
  return outsidePath('hooks', uniqueName(prefix, ext));
}

/** The text of a fixture file under `<folder>/hooks/`, to copy into a per-test file. */
export function fixtureText(folder: string, name: string): string {
  return fs.readFileSync(projectPath(folder, 'hooks', name), 'utf8');
}

/** For checks that something does not happen: waits long enough for the watcher and quiet timers, then until section B is idle. */
export async function settle(hooks: HooksTestHooks, ms = 3000): Promise<void> {
  await sleep(ms);
  await hooks.idle();
}

/** The only element of `list`, failing with `what` when there are none or several. */
export function only<T>(list: readonly T[], what: string): T {
  assert.equal(list.length, 1, `expected exactly one ${what}, got ${list.length}`);
  const [item] = list;
  assert.ok(item !== undefined, `expected one ${what}`);
  return item;
}

/** The kinds of `versions`, sorted, for order-free comparisons. */
export function kindsOf(versions: readonly Version[]): string[] {
  return versions.map((version) => version.kind).sort();
}

/** One call of `ui.ask`. */
export interface AskCall {
  readonly message: string;
  readonly modal: boolean;
  readonly detail: string | undefined;
  readonly actions: readonly string[];
}

/** Replaces `ui.ask` with a recorder that answers `answer` (undefined: dismissed) and returns the record. */
export function recordAsk(cleanup: Cleanup, hooks: HooksTestHooks, answer: string | undefined): AskCall[] {
  const calls: AskCall[] = [];
  const ask: HooksUi['ask'] = <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
    calls.push({ message, modal, detail, actions: [...actions] });
    return Promise.resolve(actions.find((action) => action === answer));
  };
  cleanup.ui(hooks, 'ask', ask);
  return calls;
}
