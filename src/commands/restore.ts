// Restore Version and Restore Deleted File.
import { commands, Range, Uri, workspace, WorkspaceEdit, type QuickPickItem, type TextDocument } from 'vscode';
import { COMMANDS } from '../constants';
import { formatVersionTime } from '../core/rules/timeFormat';
import type { FileHistory, Version } from '../model';
import { fileExists, fileNameOf, openDocument, openNotebook, placeOf, unsavedBytes, writeFileWithFolder } from './files';
import { pickVersionOf } from './pickers';
import type { CommandDeps } from './index';
import type { CommandSpec } from './spec';
import { notSavedText, NO_ACTIVE_FILE, unsavedNotebookText } from './texts';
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
  // A dirty notebook's edits can't be read back as bytes, and writing over the file would drop them: stop before asking.
  if (openNotebook(path)?.isDirty) {
    deps.ui.warn(unsavedNotebookText(fileName, 'restore'));
    return;
  }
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
  // A save in the same second is replaced by this safety version (the store's same-timestamp rule); the dirty text is what is kept.
  const safety = await deps.store.saveVersion(path, { kind: 'beforeRestore', force: true, ...(content === undefined ? {} : { content }) });
  // A file that is already gone has nothing to keep. Anything else would lose the current content.
  if (!safety.saved && safety.reason !== 'missing') {
    deps.ui.warn(`${notSavedText(safety.reason, fileName)} Nothing was restored.`);
    return;
  }
  // The user may have edited the notebook while the question and the safety version were under way.
  if (document === undefined && openNotebook(path)?.isDirty) {
    deps.ui.warn(unsavedNotebookText(fileName, 'restore'));
    return;
  }
  if (document === undefined) {
    // Also a clean open notebook: its bytes are on disk, and VS Code reloads it after the write.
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
  const picked = await pickVersionOf(deps, target.sourcePath, 'Pick a version to restore');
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
  const items: DeletedFileItem[] = files.map((file) => ({
    label: fileNameOf(file.sourcePath),
    description: placeOf(file, several),
    sourcePath: file.sourcePath,
  }));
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
  if (await fileExists(path)) {
    deps.ui.warn(`${fileNameOf(path)} exists again. Use Restore Version to replace its content.`);
    return;
  }
  const version = await pickVersionOf(deps, path, 'Pick the version to bring back');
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
