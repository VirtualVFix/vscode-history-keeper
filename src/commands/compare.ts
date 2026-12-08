// Compare, show and open commands: diffs between versions and the current file, and the pickers that lead to them.
import { commands, Uri, ViewColumn, window } from 'vscode';
import { COMMANDS } from '../constants';
import { diffTitle, formatVersionTime } from '../core/rules/timeFormat';
import { kindLabel, olderFirst, previousVersion } from '../core/rules/versionItems';
import type { Version } from '../model';
import { historyUri } from '../shared/historyUri';
import { fileExists, fileNameOf, placeOf } from './files';
import { pickVersionOf, type VersionItem } from './pickers';
import type { CommandDeps } from './index';
import type { CommandSpec } from './spec';
import { NO_ACTIVE_FILE, sourceGoneText } from './texts';
import { resolveTarget, resolveVersion, sourcePathOf, versionsOfRows } from './targets';

/** Shows two documents in VS Code's diff editor. */
async function openDiff(left: Uri, right: Uri, title: string): Promise<void> {
  await commands.executeCommand('vscode.diff', left, right, title);
}

/** Diff of `version` (left) and the file as it is now (right, editable). Warns when the file is gone. */
async function openVersionAgainstCurrent(deps: CommandDeps, version: Version): Promise<void> {
  const fileName = fileNameOf(version.sourcePath);
  if (!(await fileExists(version.sourcePath))) {
    deps.ui.warn(sourceGoneText(fileName));
    return;
  }
  const sourcePath = version.sourcePath;
  const title = diffTitle({ fileName, sourcePath, time: version.time }, { fileName, sourcePath, current: true }, deps.locale());
  await openDiff(historyUri(version.versionPath), Uri.file(sourcePath), title);
}

/** Diff of two versions, the older on the left. */
async function openVersionsDiff(deps: CommandDeps, a: Version, b: Version): Promise<void> {
  const [older, newer] = olderFirst(a, b);
  const title = diffTitle(
    { fileName: fileNameOf(older.sourcePath), sourcePath: older.sourcePath, time: older.time },
    { fileName: fileNameOf(newer.sourcePath), sourcePath: newer.sourcePath, time: newer.time },
    deps.locale(),
  );
  await openDiff(historyUri(older.versionPath), historyUri(newer.versionPath), title);
}

/** Lists the versions of `sourcePath`, newest first, and compares the picked one with the file. */
async function compareFileWithPickedVersion(deps: CommandDeps, sourcePath: string): Promise<void> {
  const picked = await pickVersionOf(deps, sourcePath, 'Pick a version to compare with the current file');
  if (picked !== undefined) {
    await openVersionAgainstCurrent(deps, picked);
  }
}

async function compareToCurrent(deps: CommandDeps, arg: unknown): Promise<void> {
  const target = await resolveTarget(deps.store, arg, deps.served);
  if (target === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
  } else if (target.kind === 'version') {
    await openVersionAgainstCurrent(deps, target.version);
  } else {
    // A plain file has no version to start from, so ask which one.
    await compareFileWithPickedVersion(deps, target.sourcePath);
  }
}

async function compareToPrevious(deps: CommandDeps, arg: unknown): Promise<void> {
  const version = await resolveVersion(deps.store, arg, deps.served);
  if (version === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
    return;
  }
  const previous = previousVersion(await deps.store.listVersions(version.sourcePath), version);
  if (previous === undefined) {
    deps.ui.info(`This is the oldest version of ${fileNameOf(version.sourcePath)}.`);
    return;
  }
  await openVersionsDiff(deps, previous, version);
}

async function compareToActive(deps: CommandDeps): Promise<void> {
  const target = await resolveTarget(deps.store, undefined, deps.served);
  if (target === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
    return;
  }
  await compareFileWithPickedVersion(deps, sourcePathOf(target));
}

async function selectForCompare(deps: CommandDeps, arg: unknown): Promise<void> {
  const version = await resolveVersion(deps.store, arg, deps.served);
  if (version !== undefined) {
    deps.compareSelection.set(version);
  }
}

async function compareWithSelected(deps: CommandDeps, arg: unknown): Promise<void> {
  const selected = deps.compareSelection.get();
  if (selected === undefined) {
    deps.ui.info('Pick a version with Select for Compare first.');
    return;
  }
  const version = await resolveVersion(deps.store, arg, deps.served);
  if (version === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
    return;
  }
  await openVersionsDiff(deps, selected, version);
}

/** Compare Selected from a row menu gets `(clicked, selected[])`. From the palette it reads the History view's selection. */
async function compareSelected(deps: CommandDeps, _clicked: unknown, selected: unknown): Promise<void> {
  const versions = Array.isArray(selected) ? versionsOfRows(selected) : deps.selection.selected();
  const [first, second] = versions;
  if (versions.length !== 2 || first === undefined || second === undefined) {
    deps.ui.info('Select two versions to compare.');
    return;
  }
  await openVersionsDiff(deps, first, second);
}

/** Every version of every file in the open projects, newest first, as picker rows. */
async function allVersionItems(deps: CommandDeps): Promise<VersionItem[]> {
  const locale = deps.locale();
  const projects = deps.store.projects();
  const lists = await Promise.all(projects.map((project) => deps.store.listFiles(project)));
  const items: VersionItem[] = [];
  for (const file of lists.flat()) {
    const place = placeOf(file, projects.length > 1);
    for (const version of file.versions) {
      const kind = kindLabel(version.kind);
      items.push({
        label: fileNameOf(file.sourcePath),
        description: [place, formatVersionTime(version.time, locale), kind].filter((part) => part !== '').join(' · '),
        ...(version.note === undefined || version.note === '' ? {} : { detail: version.note }),
        version,
      });
    }
  }
  return items.sort((a, b) => b.version.time - a.version.time);
}

async function showAll(deps: CommandDeps): Promise<void> {
  const items = await allVersionItems(deps);
  if (items.length === 0) {
    deps.ui.info('No versions yet.');
    return;
  }
  const picked = await deps.ui.pick(items, { placeHolder: 'Pick a version to open', matchOnDescription: true, matchOnDetail: true });
  if (picked !== undefined) {
    await window.showTextDocument(historyUri(picked.version.versionPath), { preview: true });
  }
}

async function showCurrent(deps: CommandDeps, arg: unknown): Promise<void> {
  const target = await resolveTarget(deps.store, arg, deps.served);
  if (target === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
    return;
  }
  const path = sourcePathOf(target);
  if (!(await fileExists(path))) {
    deps.ui.warn(sourceGoneText(fileNameOf(path)));
    return;
  }
  // `vscode.open` picks the right editor for text files and notebooks alike.
  await commands.executeCommand('vscode.open', Uri.file(path));
}

/** Opens a version as its read-only history document. */
async function openVersion(deps: CommandDeps, arg: unknown, viewColumn: ViewColumn | undefined): Promise<void> {
  const version = await resolveVersion(deps.store, arg, deps.served);
  if (version === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
    return;
  }
  await window.showTextDocument(historyUri(version.versionPath), { preview: true, ...(viewColumn === undefined ? {} : { viewColumn }) });
}

/** The compare, show and open commands. */
export function compareCommands(deps: CommandDeps): Record<string, CommandSpec> {
  return {
    [COMMANDS.compareToCurrent]: { action: 'compare with the current version', run: (arg) => compareToCurrent(deps, arg) },
    [COMMANDS.compareToPrevious]: { action: 'compare with the previous version', run: (arg) => compareToPrevious(deps, arg) },
    [COMMANDS.compareToActive]: { action: 'compare the file with a version', run: () => compareToActive(deps) },
    [COMMANDS.selectForCompare]: { action: 'select the version', run: (arg) => selectForCompare(deps, arg) },
    [COMMANDS.compareWithSelected]: { action: 'compare with the selected version', run: (arg) => compareWithSelected(deps, arg) },
    [COMMANDS.compareSelected]: { action: 'compare the selected versions', run: (clicked, selected) => compareSelected(deps, clicked, selected) },
    [COMMANDS.showAll]: { action: 'show all versions', run: () => showAll(deps) },
    [COMMANDS.showCurrent]: { action: 'show the current version', run: (arg) => showCurrent(deps, arg) },
    [COMMANDS.open]: { action: 'open the version', run: (arg) => openVersion(deps, arg, undefined) },
    [COMMANDS.openToSide]: { action: 'open the version', run: (arg) => openVersion(deps, arg, ViewColumn.Beside) },
  };
}
