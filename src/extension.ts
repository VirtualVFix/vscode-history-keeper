// Wires the four sections together: the store first, then the tree, then the hooks and commands, which read the tree's selection, then the metrics page.
import { ExtensionMode, window, type ExtensionContext } from 'vscode';
import { OUTPUT_CHANNEL } from './constants';
import type { HistoryKeeperApi, Log } from './contracts';
import { MetricsSwitch } from './core/metrics/switch';
import { settleWithin, SHUTDOWN_BUDGET_MS } from './core/rules/shutdown';
import { ServedVersions } from './documents/servedVersions';
import { activateHooks } from './hooks';
import { activateMetrics } from './metrics';
import { readSettings } from './shared/settings';
import { activateStorage } from './storage';
import { activateTree } from './tree';

/** What `deactivate` waits for and where it reports, set by `activate`. Undefined before it and when it failed. */
let shutdown: { readonly whenPersisted: () => Promise<void>; readonly log: Log } | undefined;

/** Starts History Keeper. Returns the store, plus each section's test hooks in test mode. */
export function activate(context: ExtensionContext): HistoryKeeperApi {
  // First, so every section can report to it from the start. It answers nothing while `metrics.enabled` is off.
  const metrics = new MetricsSwitch({ now: () => performance.now(), wallClock: () => Date.now() });
  metrics.setEnabled(readSettings().metricsEnabled);
  const channel = window.createOutputChannel(OUTPUT_CHANNEL, { log: true });
  context.subscriptions.push(channel);
  // Wrapped once, so a line logged at error level counts for the metrics page wherever it comes from.
  const log: Log = {
    debug: (message) => channel.debug(message),
    info: (message) => channel.info(message),
    warn: (message) => channel.warn(message),
    error: (message) => {
      channel.error(message);
      metrics.source()?.errorLogged();
    },
  };
  const storage = activateStorage(context, log, metrics.source);
  const served = new ServedVersions();
  const tree = activateTree(context, storage.store, log, served);
  const hooks = activateHooks(context, storage.store, tree.selection, log, served, metrics.source);
  const metricsPage = activateMetrics(context, { metrics, census: storage.census, log });
  shutdown = { whenPersisted: hooks.whenPersisted, log };
  if (context.extensionMode !== ExtensionMode.Test) {
    return { store: storage.store };
  }
  return { store: storage.store, test: { storage: storage.testHooks, hooks: hooks.testHooks, tree: tree.testHooks, metrics: metricsPage.testHooks } };
}

/**
 * Waits for the history that saves, changes on disk and renames have queued, for at most `SHUTDOWN_BUDGET_MS`, so a
 * closing window keeps the last versions. It only waits: it disposes nothing and turns no later work away. VS Code
 * disposes the subscriptions right after calling it, so the log may be closed by the time the budget runs out.
 */
export async function deactivate(): Promise<void> {
  const current = shutdown;
  if (current === undefined) {
    return;
  }
  const outcome = await settleWithin(current.whenPersisted, SHUTDOWN_BUDGET_MS);
  if (outcome === 'timedOut') {
    try {
      current.log.warn('Closed with history still being written. The last versions may be missing.');
    } catch {
      // The channel is already disposed: there is nowhere left to say it.
    }
  }
}
