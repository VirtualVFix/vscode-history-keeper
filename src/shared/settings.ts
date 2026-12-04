// Reads the `historyKeeper.*` settings. Every section uses this, so all of them agree on defaults and checks.
import { workspace, type ConfigurationChangeEvent } from 'vscode';
import { CONFIG_SECTION } from '../constants';
import { parseSettings, settingKey } from '../core/settings';
import type { Settings } from '../model';

/** The current settings, checked. Window-level values: none of the settings is read per folder. */
export function readSettings(): Settings {
  const config = workspace.getConfiguration(CONFIG_SECTION);
  return parseSettings((key) => config.get(key));
}

/** Whether a configuration change touches any of `fields`. */
export function affectsSettings(event: ConfigurationChangeEvent, ...fields: (keyof Settings)[]): boolean {
  return fields.some((field) => event.affectsConfiguration(settingKey(field)));
}
