// Save Checkpoint, Delete Version, Delete File History, Purge Old Versions and Relocate Project.
import { COMMANDS, HISTORY_SCHEME } from '../constants';
import { fileNameOf, openDocument, unsavedBytes } from './files';
import type { CommandDeps } from './index';
import type { CommandSpec } from './spec';
import { noVersionsText, notSavedText } from './texts';
import { activeResource, resolveTarget, resolveVersions, sourcePathOf } from './targets';

async function saveCheckpoint(deps: CommandDeps): Promise<void> {
  const resource = activeResource();
  if (resource === undefined || resource.scheme === HISTORY_SCHEME) {
    deps.ui.info('Open a file to save a checkpoint.');
    return;
  }
  if (resource.scheme !== 'file') {
    deps.ui.info('Save the file first, then save a checkpoint.');
    return;
  }
  const path = resource.fsPath;
  const answer = await deps.ui.input({ prompt: 'Note for the checkpoint (optional)', placeHolder: 'Before splitting parse()' });
  if (answer === undefined) {
    return;
  }
  const note = answer.trim();
  // Read the text after the question: the user may have typed more while it was open.
  const content = unsavedBytes(openDocument(path));
  const outcome = await deps.store.saveVersion(path, {
    kind: 'checkpoint',
    force: true,
    ...(note === '' ? {} : { note }),
    ...(content === undefined ? {} : { content }),
  });
  if (outcome.saved) {
    deps.ui.info(`Saved a checkpoint of ${fileNameOf(path)}.`);
  } else {
    deps.ui.warn(notSavedText(outcome.reason, fileNameOf(path)));
  }
}

async function deleteVersion(deps: CommandDeps, clicked: unknown, selected: unknown): Promise<void> {
  const versions = await resolveVersions(deps.store, clicked, selected);
  if (versions.length > 0) {
    await deps.store.deleteVersions(versions);
  }
}

async function deleteFileHistory(deps: CommandDeps, arg: unknown): Promise<void> {
  const target = await resolveTarget(deps.store, arg);
  if (target === undefined) {
    deps.ui.info('Open a file to see its versions.');
    return;
  }
  const path = sourcePathOf(target);
  const fileName = fileNameOf(path);
  const count = (await deps.store.listVersions(path)).length;
  if (count === 0) {
    deps.ui.info(noVersionsText(fileName));
    return;
  }
  const what = count === 1 ? 'the version' : `all ${count} versions`;
  if (await deps.ui.confirm(`Delete ${what} of ${fileName}?`, "This can't be undone.", 'Delete')) {
    await deps.store.deleteFileHistory(path);
  }
}

async function purge(deps: CommandDeps): Promise<void> {
  const deleted = await deps.store.purge();
  deps.ui.info(deleted === 0 ? 'No versions to purge.' : `Purged ${deleted} old ${deleted === 1 ? 'version' : 'versions'}.`);
}

async function relocateProject(deps: CommandDeps): Promise<void> {
  const orphans = await deps.store.orphanRoots();
  if (orphans.length === 0) {
    deps.ui.info('No moved projects found.');
    return;
  }
  const projects = deps.store.projects();
  if (projects.length === 0) {
    deps.ui.info('Open the project folder first, then relocate its history.');
    return;
  }
  const orphan = await deps.ui.pick(
    orphans.map((entry) => ({ label: entry.project.name, description: entry.project.root, entry })),
    { placeHolder: 'Pick the project whose folder moved', matchOnDescription: true },
  );
  if (orphan === undefined) {
    return;
  }
  // Always a pick, even with one open project: moving history is not something to do on a guess.
  const target = await deps.ui.pick(
    projects.map((project) => ({ label: project.name, description: project.root, project })),
    { placeHolder: 'Pick the open project that now holds these files', matchOnDescription: true },
  );
  if (target === undefined) {
    return;
  }
  await deps.store.relocate(orphan.entry.root, target.project);
  deps.ui.info(`Moved the history of ${orphan.entry.project.name} to ${target.project.name}.`);
}

/** The commands that keep, delete and move history. */
export function manageCommands(deps: CommandDeps): Record<string, CommandSpec> {
  return {
    [COMMANDS.saveCheckpoint]: { action: 'save a checkpoint', run: () => saveCheckpoint(deps) },
    [COMMANDS.deleteVersion]: { action: 'delete the version', run: (clicked, selected) => deleteVersion(deps, clicked, selected) },
    [COMMANDS.deleteFileHistory]: { action: 'delete the file history', run: (arg) => deleteFileHistory(deps, arg) },
    [COMMANDS.purge]: { action: 'purge old versions', run: () => purge(deps) },
    [COMMANDS.relocateProject]: { action: 'relocate the project', run: () => relocateProject(deps) },
  };
}
