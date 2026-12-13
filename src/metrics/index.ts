// The metrics section: follows `historyKeeper.metrics.enabled`, registers Show Metrics and keeps the one metrics page.
import { commands, ExtensionMode, window, workspace, type ExtensionContext } from 'vscode';
import { COMMANDS } from '../constants';
import type { CensusSource, Log, SectionActivation } from '../contracts';
import type { ActivitySnapshot } from '../core/metrics/aggregate';
import type { MetricsSwitch } from '../core/metrics/switch';
import { affectsSettings, readSettings } from '../shared/settings';
import { CensusProbe, type CensusHold } from './censusProbe';
import { MetricsPanel, type MetricsPanelTestHooks } from './panel';

export type { CensusHold } from './censusProbe';
export type { MetricsPanelTestHooks } from './panel';

/** What the integration tests read of the metrics section. */
export interface MetricsTestHooks {
  /** Every call made on the recorder since activation, kept across the setting going off and on. */
  recorderCalls(): number;
  /** The open page, or undefined when none is open. */
  panel(): MetricsPanelTestHooks | undefined;
  /** Every call made on the census port since activation, counted when it is made. */
  censusCalls(): number;
  /** Holds the census port's listings and stats until released, so a test can stop a count part way. */
  holdCensus(): CensusHold;
  /** The activity numbers so far, or undefined while metrics are off. */
  activity(): ActivitySnapshot | undefined;
}

/** What the metrics section is built from. */
export interface MetricsDeps {
  /** Holds the aggregate and gives the recorder source the rest of the extension reports to. */
  readonly metrics: MetricsSwitch;
  readonly census: CensusSource;
  readonly log: Log;
}

/** Starts the section. The switch already follows the setting as it was at start-up. */
export function activateMetrics(context: ExtensionContext, deps: MetricsDeps): SectionActivation {
  const { metrics, log } = deps;
  const inTest = context.extensionMode === ExtensionMode.Test;
  // Only test mode wraps the ports, to count their calls and to hold their reads.
  const probe = new CensusProbe();
  const census = inTest ? probe.wrapSource(deps.census) : deps.census;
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
    censusCalls: () => probe.callCount(),
    holdCensus: () => probe.hold(),
    activity: () => metrics.aggregate()?.snapshot(),
  };
  return inTest ? { testHooks } : {};
}
