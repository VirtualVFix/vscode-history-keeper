// The metrics section: follows `historyKeeper.metrics.enabled`, registers Show Metrics and keeps the one metrics page.
import { commands, ExtensionMode, window, workspace, type ExtensionContext } from 'vscode';
import { COMMANDS } from '../constants';
import type { CensusPort, Log, SectionActivation } from '../contracts';
import type { MetricsSwitch } from '../core/metrics/switch';
import { affectsSettings, readSettings } from '../shared/settings';
import { MetricsPanel, type MetricsPanelTestHooks } from './panel';

export type { MetricsPanelTestHooks } from './panel';

/** What the integration tests read of the metrics section. */
export interface MetricsTestHooks {
  /** Every call made on the recorder since activation, kept across the setting going off and on. */
  recorderCalls(): number;
  /** The open page, or undefined when none is open. */
  panel(): MetricsPanelTestHooks | undefined;
}

/** What the metrics section is built from. */
export interface MetricsDeps {
  /** Holds the aggregate and gives the recorder source the rest of the extension reports to. */
  readonly metrics: MetricsSwitch;
  readonly census: CensusPort;
  readonly log: Log;
}

/** Starts the section. The switch already follows the setting as it was at start-up. */
export function activateMetrics(context: ExtensionContext, deps: MetricsDeps): SectionActivation {
  const { metrics, census, log } = deps;
  const inTest = context.extensionMode === ExtensionMode.Test;
  let panel: MetricsPanel | undefined;

  /** Reads the setting into the switch. Turning metrics off closes the page, which cancels its count. */
  const follow = (): boolean => {
    const on = readSettings().metricsEnabled;
    metrics.setEnabled(on);
    if (!on) {
      panel?.dispose();
    }
    return on;
  };

  const open = (): void => {
    if (!follow()) {
      void window.showInformationMessage('Metrics are off. Turn on the setting historyKeeper.metrics.enabled first.');
      return;
    }
    if (panel !== undefined) {
      panel.reveal();
      return;
    }
    const opened: MetricsPanel = new MetricsPanel({ census, aggregate: () => metrics.aggregate(), log }, () => {
      if (panel === opened) {
        panel = undefined;
      }
    });
    panel = opened;
  };

  context.subscriptions.push(
    commands.registerCommand(COMMANDS.showMetrics, open),
    workspace.onDidChangeConfiguration((event) => {
      if (affectsSettings(event, 'metricsEnabled')) {
        follow();
      }
    }),
    { dispose: () => panel?.dispose() },
  );

  const testHooks: MetricsTestHooks = {
    recorderCalls: () => metrics.calls(),
    panel: () => panel?.hooks,
  };
  return inTest ? { testHooks } : {};
}
