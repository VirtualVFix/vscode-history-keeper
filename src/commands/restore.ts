// Restore Version and Restore Deleted File.
import { commands, Range, Uri, workspace, WorkspaceEdit, type QuickPickItem, type TextDocument } from 'vscode';
import { COMMANDS } from '../constants';
import { decodeText, detectEncoding, encodingLabel, type TextEncoding } from '../core/rules/encoding';
import { formatVersionTime } from '../core/rules/timeFormat';
import { historyBlock } from '../hooks/historyAllowed';
import type { FileHistory, Version } from '../model';
import { readSettings } from '../shared/settings';
import {
  createFileIfAbsent,
  documentEncoding,
  fileExists,
  fileNameOf,
  openDocument,
  openNotebook,
  placeOf,
  unsavedBytesIn,
  writeFileWithFolder,
} from './files';
import { pickVersionOf } from './pickers';
import type { CommandDeps } from './index';
import type { CommandSpec } from './spec';
import { notSavedText, NO_ACTIVE_FILE, unsavedNotebookText } from './texts';
import { resolveTarget, sourcePathOf, targetFromArg } from './targets';

const WITHOUT_COPY = 'Restore Without a Copy';
const KEEP_COPY = 'Restore and Keep a Copy';

/** The file changed under a running Restore: the safety version took time and the user kept typing, or closed it. */
function changedWhileRestoringText(file: string): string {
  return `${file} changed while Restore was running. Nothing was restored.`;
}

/** The version and the open document are in different encodings (or one is unknown), so the text can't be swapped safely. */
function encodingMismatchText(file: string, openedAs: TextEncoding | undefined, time: string, versionEncoding: TextEncoding | undefined): string {
  return (
    `${file} is open as ${encodingLabel(openedAs)}, and its version from ${time} is ${encodingLabel(versionEncoding)}. ` +
    `Nothing was restored. Close ${file} and run Restore again to write the version's bytes as they are.`
  );
}

/** An open text document read for Restore: the version's text in the document's encoding, and what to keep first. */
interface OpenTarget {
  readonly document: TextDocument;
  readonly text: string;
  /** `document.version` when `unsaved` was read, so an edit made later is caught before the text is replaced. */
  readonly expectedVersion: number;
  readonly unsaved: Uint8Array | undefined;
}

/** `OpenTarget`, or the two encodings when they differ or one is unknown and the text can't be swapped. */
type OpenTargetRead =
  | ({ readonly ok: true } & OpenTarget)
  | { readonly ok: false; readonly openedAs: TextEncoding | undefined; readonly versionEncoding: TextEncoding | undefined };

/** Reads `document` to take the version `bytes`. VS Code saves the document in its own encoding, so it must match. */
async function readOpenTarget(document: TextDocument, bytes: Uint8Array): Promise<OpenTargetRead> {
  const openedAs = await documentEncoding(document);
  const versionEncoding = detectEncoding(bytes);
  // An empty version has no bytes to tell an encoding by: it fits any encoding the document is known to be open as.
  if (openedAs === undefined || (bytes.length > 0 && openedAs !== versionEncoding)) {
    return { ok: false, openedAs, versionEncoding };
  }
  const text = bytes.length === 0 ? '' : decodeText(bytes, openedAs);
  // Taken right before the safety content, so an edit during the safety version shows up as another version.
  const expectedVersion = document.version;
  return { ok: true, document, text, expectedVersion, unsaved: unsavedBytesIn(document, openedAs) };
}

/**
 * Replaces the whole text of the target's document in one edit, so one undo brings the old text back, then saves it.
 * The text takes the document's line ending: a line ending change in the same edit makes VS Code's undo garble the text.
 * Stops, false, when the document is not the one the caller read (closed, or edited since `expectedVersion`) or when
 * VS Code refuses the edit because the document changed under it.
 */
async function replaceOpenDocument(deps: CommandDeps, { document, text, expectedVersion }: OpenTarget): Promise<boolean> {
  if (document.isClosed || document.version !== expectedVersion) {
    return false;
  }
  const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
  const edit = new WorkspaceEdit();
  edit.replace(document.uri, whole, text);
  if (!(await workspace.applyEdit(edit))) {
    return false;
  }
  deps.expectedWrites.expect(document.uri.fsPath, Date.now());
  if (!(await deps.saveUnrecorded(document.uri.fsPath, () => document.save()))) {
    throw new Error('the document could not be saved');
  }
  return true;
}

/** What Restore asks before it replaces a file that gets no history: undefined is Cancel, else whether to keep a copy. */
async function askAboutUnrecordedFile(deps: CommandDeps, path: string, block: 'exclude' | 'enabled', time: string): Promise<boolean | undefined> {
  const answer = await deps.ui.ask(
    `${fileNameOf(path)} gets no history (historyKeeper.${block}). Restore the version from ${time}?`,
    true,
    `${KEEP_COPY} also keeps the current content as a version in ${deps.store.locate(path).versionDir}. ` +
      `${WITHOUT_COPY} keeps nothing; for an open file, Undo still brings the content back. Cancel changes nothing.`,
    [WITHOUT_COPY, KEEP_COPY] as const,
  );
  return answer === undefined ? undefined : answer === KEEP_COPY;
}

/**
 * Asks whether to restore `version` and whether to keep the current content as a version first. Undefined when the
 * user cancels; false only for a file that gets no history and a user who chose to keep no copy.
 */
async function confirmRestore(deps: CommandDeps, version: Version, time: string): Promise<boolean | undefined> {
  const path = version.sourcePath;
  const block = historyBlock(deps.store, path, readSettings());
  // A path inside a storage root keeps the usual question: the store refuses to keep a copy of it and says so.
  if (block === 'exclude' || block === 'enabled') {
    return askAboutUnrecordedFile(deps, path, block, time);
  }
  const confirmed = await deps.ui.confirm(
    `Restore ${fileNameOf(path)} to the version from ${time}?`,
    'The current content is kept as a version first, so you can go back.',
    'Restore',
  );
  return confirmed ? true : undefined;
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
  const keepCopy = await confirmRestore(deps, version, time);
  if (keepCopy === undefined) {
    return;
  }
  // Read first: the safety version can merge with or replace the one being restored.
  const bytes = await deps.store.readVersion(version);
  const document = openDocument(path);
  let target: OpenTarget | undefined;
  if (document !== undefined) {
    const read = await readOpenTarget(document, bytes);
    // Stops before any write, the safety version included.
    if (!read.ok) {
      deps.ui.warn(encodingMismatchText(fileName, read.openedAs, time, read.versionEncoding));
      return;
    }
    target = read;
  }
  const content = target?.unsaved;
  if (keepCopy) {
    // A save in the same second is replaced by this safety version (the store's same-timestamp rule); the dirty text is what is kept.
    const safety = await deps.store.saveVersion(path, { kind: 'beforeRestore', force: true, ...(content === undefined ? {} : { content }) });
    // A file that is already gone has nothing to keep. Anything else would lose the current content.
    if (!safety.saved && safety.reason !== 'missing') {
      deps.ui.warn(`${notSavedText(safety.reason, fileName)} Nothing was restored.`);
      return;
    }
  }
  // The user may have edited the notebook while the question and the safety version were under way.
  if (target === undefined && openNotebook(path)?.isDirty) {
    deps.ui.warn(unsavedNotebookText(fileName, 'restore'));
    return;
  }
  if (target === undefined) {
    // The file may have been opened and edited during the safety version: writing over it would drop those edits.
    if (openDocument(path)?.isDirty) {
      deps.ui.warn(changedWhileRestoringText(fileName));
      return;
    }
    // Also a clean open notebook: its bytes are on disk, and VS Code reloads it after the write.
    deps.expectedWrites.expect(path, Date.now());
    await writeFileWithFolder(path, bytes);
  } else if (!(await replaceOpenDocument(deps, target))) {
    deps.ui.warn(changedWhileRestoringText(fileName));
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
  // The file may have come back while the version was being picked: create it only when nothing is there.
  if (!(await createFileIfAbsent(path, bytes))) {
    // Nothing was written, so the other writer's file is an outside change and must still be captured.
    deps.expectedWrites.forget(path);
    deps.ui.warn(`${fileNameOf(path)} exists again. Nothing was restored. Use Restore Version to replace its content.`);
    return;
  }
  await commands.executeCommand('vscode.open', Uri.file(path));
}

/** The restore commands. */
export function restoreCommands(deps: CommandDeps): Record<string, CommandSpec> {
  return {
    [COMMANDS.restore]: { action: 'restore the version', run: (arg) => restore(deps, arg) },
    [COMMANDS.restoreDeleted]: { action: 'restore the deleted file', run: (arg) => restoreDeleted(deps, arg) },
  };
}
