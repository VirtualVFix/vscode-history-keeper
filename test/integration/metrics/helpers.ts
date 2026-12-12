// Helpers of the metrics page's integration tests: the test hooks, the setting that puts itself back, the panel opened
// through its command, and the rows of the view the webview last got, read by their ids.
import * as assert from 'node:assert/strict';
import { commands, ConfigurationTarget, extensions, workspace } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi, HistoryStore } from '../../../src/contracts';
import type { MetricsView } from '../../../src/core/metrics/view';
import type { HooksTestHooks } from '../../../src/hooks';
import type { MetricsPanelTestHooks, MetricsTestHooks } from '../../../src/metrics';
import { type Cleanup, hooksFixture, sleep } from '../hooks/helpers';

/** The command that opens the metrics page. */
export const SHOW_METRICS = 'historyKeeper.showMetrics';

/** The setting under `historyKeeper.` that turns metrics on. */
export const METRICS_SETTING = 'metrics.enabled';

/** The API, the store, section B's hooks for saves and idle, and `api.test.metrics`. */
export interface MetricsFixture {
  readonly api: HistoryKeeperApi;
  readonly store: HistoryStore;
  readonly hooks: HooksTestHooks;
  readonly metrics: MetricsTestHooks;
}

/** Activates the extension and returns the metrics test hooks with the rest. */
export async function metricsFixture(): Promise<MetricsFixture> {
  const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  const api = await extension.activate();
  const metrics = api.test?.metrics as MetricsTestHooks | undefined;
  assert.ok(metrics && typeof metrics.recorderCalls === 'function' && typeof metrics.panel === 'function', 'api.test.metrics is missing');
  const { hooks } = await hooksFixture();
  return { api, store: api.store, hooks, metrics };
}

/**
 * Turns metrics on or off in the user settings and puts the old value back on clean-up. User settings, so the write
 * never saves the multi-root workspace file.
 */
export async function setMetrics(cleanup: Cleanup, on: boolean): Promise<void> {
  await cleanup.setting(METRICS_SETTING, on, ConfigurationTarget.Global);
  await waitUntil(() => workspace.getConfiguration('historyKeeper').get<unknown>(METRICS_SETTING) === on, `metrics.enabled to read ${String(on)}`);
}

/**
 * Runs Show Metrics until the page is visible and has its first snapshot, and returns its hooks. Run again after an
 * editor took the page's place, it reveals the page, which then gets a full snapshot.
 */
export async function openPanel(metrics: MetricsTestHooks): Promise<MetricsPanelTestHooks> {
  await waitUntil(async () => {
    try {
      await commands.executeCommand(SHOW_METRICS);
    } catch {
      // The switch may not have seen the setting yet; the next round tries again.
    }
    const panel = metrics.panel();
    return panel !== undefined && panel.visible && panel.snapshot() !== undefined;
  }, 'the metrics page to open with a snapshot');
  const panel = metrics.panel();
  assert.ok(panel, 'the metrics page closed again');
  return panel;
}

/** A row of `view` by id, or undefined. */
export function rowOf(view: MetricsView | undefined, id: string): { readonly label: string; readonly value: string } | undefined {
  return view?.groups.flatMap((group) => group.rows).find((row) => row.id === id);
}

/** The first number of a row's value, grouping commas taken out, or undefined when the row or its number is missing. */
export function countIn(view: MetricsView | undefined, id: string): number | undefined {
  const value = rowOf(view, id)?.value;
  const match = value === undefined ? null : /\d[\d,]*(?:\.\d+)?/.exec(value);
  return match ? Number(match[0].replace(/,/g, '')) : undefined;
}

/** Whether a row's value holds any number. */
export function hasNumber(view: MetricsView | undefined, id: string): boolean {
  return /\d/.test(rowOf(view, id)?.value ?? '');
}

/** The storage numbers of a finished count. */
export interface StorageCounts {
  readonly files: number;
  readonly versions: number;
  readonly plain: number;
  readonly zipped: number;
}

/** The storage numbers of `view`, failing when one is missing. */
export function storageCounts(view: MetricsView | undefined): StorageCounts {
  const read = (id: string): number => {
    const count = countIn(view, id);
    assert.ok(count !== undefined, `no number in row ${id}: ${JSON.stringify(rowOf(view, id))}`);
    return count;
  };
  return { files: read('storage.files'), versions: read('storage.versions'), plain: read('storage.plain'), zipped: read('storage.zipped') };
}

/** Polls the page's last snapshot until `condition` holds, and returns it; fails with `what` and the last snapshot. */
export async function waitForView(panel: MetricsPanelTestHooks, condition: (view: MetricsView) => boolean, what: string, timeoutMs = 10000): Promise<MetricsView> {
  const end = Date.now() + timeoutMs;
  let last: MetricsView | undefined;
  while (Date.now() < end) {
    last = panel.snapshot();
    if (last !== undefined && condition(last)) {
      return last;
    }
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}; last snapshot: ${JSON.stringify(last)}`);
}

/** Starts a new count, waits for it, and returns the first snapshot that shows its finished numbers by `condition`. */
export async function recount(panel: MetricsPanelTestHooks, condition: (view: MetricsView) => boolean, what: string): Promise<MetricsView> {
  panel.refresh();
  await panel.whenCounted();
  return waitForView(panel, (view) => !view.counting && condition(view), what);
}

/** Waits for the count the page started on opening, and returns the first snapshot with its numbers. */
export async function firstCount(panel: MetricsPanelTestHooks): Promise<MetricsView> {
  await panel.whenCounted();
  return waitForView(panel, (view) => !view.counting && countIn(view, 'storage.versions') !== undefined, 'the first count');
}

/** Polls `condition` every 50 ms until it's true, or fails after `timeoutMs` with `what`. */
export async function waitUntil(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) {
      return;
    }
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Settles within `ms`, or fails with `what`. */
export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The `when` clauses of every menu entry of Show Metrics in `menu`, from the manifest VS Code loaded. */
export function loadedWhens(menu: string): string[] {
  const extension = extensions.getExtension(EXTENSION_ID);
  assert.ok(extension, 'extension not found');
  const manifest = extension.packageJSON as { contributes?: { menus?: Record<string, { command?: string; when?: string }[]> } };
  return (manifest.contributes?.menus?.[menu] ?? []).filter((item) => item.command === SHOW_METRICS).map((item) => item.when ?? '');
}

/** The settings a `when` clause reads through `config.<key>` terms. */
export function configKeysOf(when: string): string[] {
  return [...when.matchAll(/config\.([\w.]+)/g)].map((match) => match[1] ?? '');
}
