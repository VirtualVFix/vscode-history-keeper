// The QuickPicks the commands share: one version of a file.
import type { QuickPickItem } from 'vscode';
import { versionItemText } from '../core/rules/versionItems';
import type { Version } from '../model';
import { fileNameOf } from './files';
import type { CommandDeps } from './index';
import { noVersionsText } from './texts';

/** A QuickPick row that carries the version it stands for. */
export interface VersionItem extends QuickPickItem {
  readonly version: Version;
}

/** Rows for `versions` in the order given: the version time, how long ago and the kind, the note below. */
export function versionItems(versions: readonly Version[], locale: string | undefined): VersionItem[] {
  const now = Date.now();
  return versions.map((version) => ({ ...versionItemText(version, now, locale), version }));
}

/** Asks which of `versions` (newest first) the user means. Undefined when dismissed. */
export async function pickVersion(deps: CommandDeps, versions: readonly Version[], placeHolder: string): Promise<Version | undefined> {
  const picked = await deps.ui.pick(versionItems(versions, deps.locale()), { placeHolder, matchOnDescription: true, matchOnDetail: true });
  return picked?.version;
}

/** Lists the versions of `sourcePath` and asks which one. Undefined when it has none (after saying so) or when dismissed. */
export async function pickVersionOf(deps: CommandDeps, sourcePath: string, placeHolder: string): Promise<Version | undefined> {
  const versions = await deps.store.listVersions(sourcePath);
  if (versions.length === 0) {
    deps.ui.info(noVersionsText(fileNameOf(sourcePath)));
    return undefined;
  }
  return pickVersion(deps, versions, placeHolder);
}
