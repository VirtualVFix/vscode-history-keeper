// Restore Version and Restore Deleted File.
import * as nodePath from 'node:path';
import { commands, Range, Uri, workspace, WorkspaceEdit, type QuickPickItem, type TextDocument } from 'vscode';
import { COMMANDS } from '../constants';
import { formatVersionTime } from '../core/rules/timeFormat';
import type { FileHistory, Version } from '../model';
import { fileExists, fileNameOf, openDocument, relativeFolder, unsavedBytes, writeFileWithFolder } from './files';
import { pickVersion } from './pickers';
import type { CommandDeps } from './index';
import type { CommandSpec } from './spec';
import { notSavedText, noVersionsText, NO_ACTIVE_FILE } from './texts';
import { resolveTarget, sourcePathOf, targetFromArg } from './targets';

/** Replaces the whole text of `document` in one edit, so one undo brings the old text back, then saves it. */
async function replaceOpenDocument(deps: CommandDeps, document: TextDocument, bytes: Uint8Array): Promise<void> {
  const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
  const edit = new WorkspaceEdit();
  edit.replace(document.uri, whole, new TextDecoder().decode(bytes));
  if (!(await workspace.applyEdit(edit))) {
    throw new Error('VS Code could not change the document');
  }
  deps.expectedWrites.expect(document.uri.fsPath, Date.now());
  if (!(await deps.saveUnrecorded(document.uri.fsPath, () => document.save()))) {
    throw new Error('the document could not be saved');
  }
}

/** Restores `version` over its source file, after asking and keeping the current content as a version. */
async function restoreVersion(deps: CommandDeps, version: Version): Promise<void> {
  const path = version.sourcePath;
  const fileName = fileNameOf(path);
  const time = formatVersionTime(version.time, deps.locale());
  const confirmed = await deps.ui.confirm(
    `Restore ${fileName} to the version from ${time}?`,
    'The current content is kept as a version first, so you can go back.',
    'Restore',
  );
  if (!confirmed) {
    return;
  }
  // Read first: the safety version can merge with or replace the one being restored.
  const bytes = await deps.store.readVersion(version);
  const document = openDocument(path);
  const content = unsavedBytes(document);
  const safety = await deps.store.saveVersion(path, { kind: 'beforeRestore', force: true, ...(content === undefined ? {} : { content }) });
  // A file that is already gone has nothing to keep. Anything else would lose the current content.
  if (!safety.saved && safety.reason !== 'missing') {
    deps.ui.warn(`${notSavedText(safety.reason, fileName)} Nothing was restored.`);
    return;
  }
  if (document === undefined) {
    deps.expectedWrites.expect(path, Date.now());
    await writeFileWithFolder(path, bytes);
  } else {
    await replaceOpenDocument(deps, document, bytes);
  }
}

async function restore(deps: CommandDeps, arg: unknown): Promise<void> {
  const target = await resolveTarget(deps.store, arg);
  if (target === undefined) {
    deps.ui.info(NO_ACTIVE_FILE);
    return;
  }
  if (target.kind === 'version') {
    await restoreVersion(deps, target.version);
    return;
  }
  // A plain file has no version to start from, so ask which one.
  const versions = await deps.store.listVersions(target.sourcePath);
  if (versions.length === 0) {
    deps.ui.info(noVersionsText(fileNameOf(target.sourcePath)));
    return;
  }
  const picked = await pickVersion(deps, versions, 'Pick a version to restore');
  if (picked !== undefined) {
    await restoreVersion(deps, picked);
  }
}

/** A QuickPick row of a deleted file. */
interface DeletedFileItem extends QuickPickItem {
  readonly sourcePath: string;
}

/** Files in the open projects that have history and are gone from disk. */
async function deletedFiles(deps: CommandDeps): Promise<FileHistory[]> {
  const lists = await Promise.all(deps.store.projects().map((project) => deps.store.listFiles(project)));
  return lists.flat().filter((file) => file.deleted);
}

/** Asks which deleted file to bring back. Undefined when none exist (after saying so) or when dismissed. */
async function pickDeletedFile(deps: CommandDeps): Promise<string | undefined> {
  const files = await deletedFiles(deps);
  if (files.length === 0) {
    deps.ui.info('No deleted files with history.');
    return undefined;
  }
  const several = deps.store.projects().length > 1;
  const items: DeletedFileItem[] = files.map((file) => {
    const folder = relativeFolder(file.project.root, nodePath.dirname(file.sourcePath));
    return {
      label: fileNameOf(file.sourcePath),
      description: several ? [file.project.name, folder].filter((part) => part !== '').join('/') : folder,
      sourcePath: file.sourcePath,
    };
  });
  const picked = await deps.ui.pick(items, { placeHolder: 'Pick a deleted file to bring back', matchOnDescription: true });
  return picked?.sourcePath;
}

async function restoreDeleted(deps: CommandDeps, arg: unknown): Promise<void> {
  // A row or a history document names the file. With no argument the user picks one: the active editor is not the point here.
  const target = await targetFromArg(deps.store, arg);
  const path = target === undefined ? await pickDeletedFile(deps) : sourcePathOf(target);
  if (path === undefined) {
    return;
  }
  const fileName = fileNameOf(path);
  if (await fileExists(path)) {
    deps.ui.warn(`${fileName} exists again. Use Restore Version to replace its content.`);
    return;
  }
  const versions = await deps.store.listVersions(path);
  if (versions.length === 0) {
    deps.ui.info(noVersionsText(fileName));
    return;
  }
  const version = await pickVersion(deps, versions, 'Pick the version to bring back');
  if (version === undefined) {
    return;
  }
  const bytes = await deps.store.readVersion(version);
  deps.expectedWrites.expect(path, Date.now());
  await writeFileWithFolder(path, bytes);
  await commands.executeCommand('vscode.open', Uri.file(path));
}

/** The restore commands. */
export function restoreCommands(deps: CommandDeps): Record<string, CommandSpec> {
  return {
    [COMMANDS.restore]: { action: 'restore the version', run: (arg) => restore(deps, arg) },
    [COMMANDS.restoreDeleted]: { action: 'restore the deleted file', run: (arg) => restoreDeleted(deps, arg) },
  };
}
