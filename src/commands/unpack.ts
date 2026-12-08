// History: Unpack Archives. While `storage.archive` is `monthly` the next start would pack plain versions into archives
// again, so the confirmation offers to turn archives off along with the unpack. While it is `off` the unpack stands alone.
import { ConfigurationTarget, ProgressLocation, window, workspace } from 'vscode';
import { COMMANDS, CONFIG_SECTION } from '../constants';
import type { HistoryStore, UnpackReport } from '../contracts';
import { SETTING_KEYS } from '../core/settings';
import type { HooksUi } from '../hooks/ui';
import { readSettings } from '../shared/settings';
import { scopeOfEffectiveValue, type SettingScope } from './archiveScope';
import type { CommandDeps } from './index';
import type { CommandSpec } from './spec';

/** The question both the command and the `off` listener ask. */
export const UNPACK_QUESTION = 'Unpack archived history into plain files?';

/** What the command's confirmation says while archives are on. */
const TURN_OFF_DETAIL =
  'While archives are on, History Keeper packs plain versions into monthly archives again at the next start. ' +
  'So this also sets storage.archive to off, and new versions are saved as plain files.';

/** What the command's confirmation says while archives are off. */
const UNPACK_DETAIL = "Each version in a monthly archive is written back as a plain file, and the archive is deleted. A version whose file name is taken stays in its archive.";

/** What the user is told when `storage.archive` changed while a question about unpacking was open. */
export const SETTING_CHANGED_TEXT = 'The archive setting changed while the question was open. Nothing was unpacked.';

/** What the `off` listener tells the command: the setting was changed by the command, so no question follows. */
export interface ArchiveOffNotice {
  /** Takes the setting's current value as the one the listener compares the next change with. */
  settle(): void;
}

/** What the unpack needs from the rest of the extension. */
export interface UnpackDeps {
  readonly store: HistoryStore;
  readonly ui: HooksUi;
}

/** The `ConfigurationTarget` that writes to each setting scope. */
const TARGET_OF_SCOPE: Readonly<Record<SettingScope, ConfigurationTarget>> = {
  global: ConfigurationTarget.Global,
  workspace: ConfigurationTarget.Workspace,
  workspaceFolder: ConfigurationTarget.WorkspaceFolder,
};

/** The sentence about versions that stayed in their archives. */
function stayedText(count: number): string {
  return count === 1
    ? '1 version stayed in its archive because something different was in the way. The Output channel lists it.'
    : `${count} versions stayed in their archives because something different was in the way. The Output channel lists them.`;
}

/**
 * The message after an unpack: how many versions are plain files now, and a warning when something stayed. `archivesLeft`
 * says whether an archive is still there: one that couldn't be locked, or sits in a root that isn't trusted, stays whole and
 * is not in `report.left`, which names versions only.
 */
function showReport(ui: HooksUi, report: UnpackReport, archivesLeft: boolean): void {
  if (report.extracted > 0) {
    ui.info(report.extracted === 1 ? 'Unpacked 1 version.' : `Unpacked ${report.extracted} versions.`);
  }
  if (report.left.length > 0) {
    ui.warn(stayedText(report.left.length));
  } else if (archivesLeft) {
    ui.warn('Some archives stayed as they are. The Output channel says why.');
  } else if (report.extracted === 0) {
    ui.info('No archived history to unpack.');
  }
}

/** Unpacks every archive of this window under a progress notification and tells the user what came out of it. */
export async function unpackWithProgress(deps: UnpackDeps): Promise<void> {
  const report = await window.withProgress({ location: ProgressLocation.Notification, title: 'Unpacking archives' }, () => deps.store.unpackArchives());
  // Versions that stayed are named already; an archive that stayed whole is only found by looking.
  const archivesLeft = report.left.length === 0 && (await deps.store.holdsArchives().catch(() => false));
  showReport(deps.ui, report, archivesLeft);
}

/** Sets `storage.archive` to `off` in the scope its effective value comes from, Global when only the default applies. */
async function turnArchivesOff(): Promise<void> {
  const config = workspace.getConfiguration(CONFIG_SECTION);
  const key = SETTING_KEYS.storageArchive;
  await config.update(key, 'off', TARGET_OF_SCOPE[scopeOfEffectiveValue(config.inspect(key) ?? {})]);
}

/** Turns archives off first when they are on, so the `off` question stays quiet about it, then unpacks. */
async function turnOffAndUnpack(deps: CommandDeps, archivesOn: boolean): Promise<void> {
  if (archivesOn) {
    await turnArchivesOff();
  }
  // Also when archives were off already: the user may have turned them off a moment ago, and the question for that change
  // is still counting down. The user answered this one.
  deps.archiveOff.settle();
  await unpackWithProgress(deps);
}

/** The command: confirm, turn archives off when they are on, then unpack. */
async function unpackArchives(deps: CommandDeps): Promise<void> {
  const archivesOn = readSettings().storageArchive === 'monthly';
  const confirmed = archivesOn
    ? await deps.ui.confirm('Unpack archived history and turn archives off?', TURN_OFF_DETAIL, 'Unpack and Turn Off')
    : await deps.ui.confirm(UNPACK_QUESTION, UNPACK_DETAIL, 'Unpack');
  if (!confirmed) {
    return;
  }
  // The dialog may stay open for a long time, and the setting can change meanwhile (another window, the Settings editor).
  // The user confirmed the terms shown, so nothing else is done under other ones.
  if ((readSettings().storageArchive === 'monthly') !== archivesOn) {
    deps.ui.info(SETTING_CHANGED_TEXT);
    return;
  }
  // A write the user confirmed: shutdown waits for it.
  await deps.persist(turnOffAndUnpack(deps, archivesOn));
}

/** History: Unpack Archives. */
export function unpackCommands(deps: CommandDeps): Record<string, CommandSpec> {
  return {
    [COMMANDS.unpackArchives]: { action: 'unpack archives', run: () => unpackArchives(deps) },
  };
}
