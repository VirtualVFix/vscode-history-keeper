// Restore Version and Restore Deleted File.
import { commands, Range, Uri, workspace, WorkspaceEdit, type QuickPickItem, type TextDocument } from 'vscode';
import { COMMANDS } from '../constants';
import type { HistoryEligibility } from '../contracts';
import { decodeText, detectEncoding, encodingLabel, type TextEncoding } from '../core/rules/encoding';
import { formatVersionTime } from '../core/rules/timeFormat';
import { identityOf, resolveRestoreTarget, type CandidateStep, type PickedIdentity, type ResolvedRestore } from '../core/storage/restoreTarget';
import { historyBlock, type HistoryBlock } from '../hooks/historyAllowed';
import type { FileHistory, Version } from '../model';
import { readSettings } from '../shared/settings';
import {
  createFileIfAbsent,
  diskStamp,
  documentEncoding,
  ensureFolderOf,
  fileExists,
  fileNameOf,
  openDocument,
  openNotebook,
  placeOf,
  startWriteFile,
  unsavedBytesIn,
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
async function askAboutUnrecordedFile(
  deps: CommandDeps,
  path: string,
  block: Exclude<HistoryBlock, 'storage'>,
  time: string,
  lead: string,
): Promise<boolean | undefined> {
  const answer = await deps.ui.ask(
    `${fileNameOf(path)} gets no history (historyKeeper.${block}). Restore the version from ${time}?`,
    true,
    `${lead}${KEEP_COPY} also keeps the current content as a version in ${deps.store.locate(path).versionDir}. ` +
      `${WITHOUT_COPY} keeps nothing; for an open file, Undo still brings the content back. Cancel changes nothing.`,
    [WITHOUT_COPY, KEEP_COPY] as const,
  );
  return answer === undefined ? undefined : answer === KEEP_COPY;
}

/** What a Restore question is about: whether the file gets history, and the folder a kept copy would go to. */
interface Asked {
  readonly block: HistoryBlock | undefined;
  readonly versionDir: string;
}

/** What a question about `path` would be about right now. */
function askedAbout(deps: CommandDeps, path: string): Asked {
  return { block: historyBlock(deps.store, path, readSettings()), versionDir: deps.store.locate(path).versionDir };
}

/**
 * Whether an answer to the question `asked` still holds for the question about the file `now`. Undefined when it does;
 * else the turn that asks again: `moved` when the version folder differs (even if the block changed too), `askAgain`
 * when only the block differs.
 */
function turnForChangedQuestion(asked: Asked, now: Asked): RestoreTurn | undefined {
  if (now.versionDir !== asked.versionDir) {
    return 'moved';
  }
  return now.block === asked.block ? undefined : 'askAgain';
}

/**
 * Asks whether to restore `version` and whether to keep the current content as a version first. Undefined when the
 * user cancels; false only for a file that gets no history and a user who chose to keep no copy.
 * `lead` starts the detail: the reason for asking again, or nothing.
 */
async function confirmRestore(deps: CommandDeps, version: Version, time: string, { block }: Asked, lead: string): Promise<boolean | undefined> {
  const path = version.sourcePath;
  // A path inside a storage root keeps the usual question: the store refuses to keep a copy of it and says so.
  if (block !== undefined && block !== 'storage') {
    return askAboutUnrecordedFile(deps, path, block, time, lead);
  }
  const confirmed = await deps.ui.confirm(
    `Restore ${fileNameOf(path)} to the version from ${time}?`,
    `${lead}The current content is kept as a version first, so you can go back.`,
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
  // Each turn asks about the file as it is now. The answer only counts if the file is still that way right before the
  // first write; otherwise nothing is written and the next turn asks again, which takes a new answer from the user.
  let lead = '';
  // What the question is about: its bytes are read now and only their size and CRC-32 are kept through the dialog.
  const identity = identityOf(version.versionPath, await deps.store.readVersion(version));
  for (;;) {
    const asked = askedAbout(deps, path);
    const keepCopy = await confirmRestore(deps, version, time, asked, lead);
    if (keepCopy === undefined) {
      return;
    }
    // From the answer on, everything runs as persistent work: a window that closes now still finds the safety version
    // and the restored content on disk once deactivation finishes. Only the question above may be left unanswered.
    const turn = await deps.persist(restoreAfterAnswer(deps, version, identity, { keepCopy, asked, time }));
    if (turn === 'over') {
      return;
    }
    // The user answered a question about a version folder that is gone, which the new question's text doesn't show, so the
    // next one says why it comes again. A changed block (`askAgain`) shows in the question itself.
    lead = turn === 'moved' ? `The history folder of ${fileNameOf(path)} changed while Restore was waiting, so it asks again. ` : '';
  }
}

/**
 * How one turn of Restore ended: it is over, it asks again (the history block changed, before the write or while the
 * safety save waited in the store), or it asks again because the version folder changed.
 */
type RestoreTurn = 'over' | 'askAgain' | 'moved';

/** What one turn of Restore needs after the user answered: the answer, the question it was for, and the version's time. */
interface Answered {
  readonly keepCopy: boolean;
  readonly asked: Asked;
  readonly time: string;
}

/**
 * The version to write for `picked`, with the bytes that were checked against `identity`, or undefined when no version
 * holds them. The exact path first; then the same bytes where a sweep or migration moved them (the store finds them by
 * size and CRC-32 in any part of the month); then a version of the file now with the same time and version file name,
 * which is what a storage move leaves under a new folder. Whatever is found is read and compared again, so a different
 * revision of the same name is never taken for the picked one.
 */
async function versionNow(deps: CommandDeps, picked: Version, identity: PickedIdentity): Promise<ResolvedRestore<Version> | undefined> {
  const fileName = fileNameOf(identity.versionPath);
  let listed: Promise<readonly Version[]> | undefined;
  const versionsOfFile = (): Promise<readonly Version[]> => (listed ??= deps.store.listVersions(picked.sourcePath));
  const steps: CandidateStep<Version>[] = [
    async () => (await versionsOfFile()).filter((version) => version.versionPath === identity.versionPath),
    async () => {
      const moved = await deps.store.versionMovedFrom(identity.versionPath, identity);
      return moved === undefined ? [] : [moved];
    },
    async () => (await versionsOfFile()).filter((version) => version.time === picked.time && fileNameOf(version.versionPath) === fileName),
  ];
  return resolveRestoreTarget(identity, steps, (version) => deps.store.readVersion(version));
}

/** The warning when no version holds the bytes the user was asked about: nothing is written, no safety version either. */
function versionGoneText(file: string, time: string): string {
  return `The version from ${time} of ${file} is gone or was replaced. Nothing was restored.`;
}

/**
 * One turn of Restore after the answer. `over` when Restore is finished; `askAgain` or `moved` when the answer no
 * longer holds (the history block changed, or the version folder did) and Restore must ask again.
 */
async function restoreAfterAnswer(deps: CommandDeps, picked: Version, identity: PickedIdentity, { keepCopy, asked, time }: Answered): Promise<RestoreTurn> {
  const path = picked.sourcePath;
  // Looked up again in every turn: a sweep, a storage move or another window may have changed the version while the
  // question was open. Only a version with the bytes of the one the user was asked about is written.
  // Read first: the safety version can merge with or replace the one being restored.
  const resolved = await versionNow(deps, picked, identity);
  if (resolved === undefined) {
    deps.ui.warn(versionGoneText(fileNameOf(path), time));
    return 'over';
  }
  const { version, bytes } = resolved;
  const document = openDocument(path);
  let target: OpenTarget | undefined;
  if (document !== undefined) {
    const read = await readOpenTarget(document, bytes);
    // Stops before any write, the safety version included.
    if (!read.ok) {
      deps.ui.warn(encodingMismatchText(fileNameOf(path), read.openedAs, time, read.versionEncoding));
      return 'over';
    }
    target = read;
  }
  // What a closed file looks like on disk before the safety version, to tell later that something else wrote it.
  const stamp = target === undefined ? await diskStamp(path) : undefined;
  // Nothing is awaited between this check and the start of the safety write.
  const changed = turnForChangedQuestion(asked, askedAbout(deps, path));
  if (changed !== undefined) {
    return changed;
  }
  return writeRestored(deps, { version, bytes, keepCopy, target, stamp, versionDir: asked.versionDir, eligibility: asked.block ?? 'allowed' });
}

/** What `writeRestored` needs: the version and its bytes, whether to keep a copy first, and how the file was read. */
interface RestoreWrite {
  readonly version: Version;
  readonly bytes: Uint8Array;
  readonly keepCopy: boolean;
  /** The open text document read for Restore, if the file had one. */
  readonly target: OpenTarget | undefined;
  /** `diskStamp` of the file when it had no open text document. */
  readonly stamp: string | undefined;
  /** The version folder the question named: the safety version goes there or nowhere. */
  readonly versionDir: string;
  /** Whether the file got history when the question was asked: the store checks it again when the safety save runs. */
  readonly eligibility: HistoryEligibility;
}

/**
 * Keeps the current content when asked to, then writes `bytes` over the file: in its open document, or on disk.
 * `moved` when the store kept no safety version because the version folder moved after the question, and `askAgain`
 * when it kept none because `enabled`, `exclude` or a dot-file setting changed what the file gets after the question: nothing was
 * written and Restore must ask again. `over` when Restore is finished, written or stopped with a warning.
 */
async function writeRestored(
  deps: CommandDeps,
  { version, bytes, keepCopy, target, stamp, versionDir, eligibility }: RestoreWrite,
): Promise<RestoreTurn> {
  const path = version.sourcePath;
  const fileName = fileNameOf(path);
  const content = target?.unsaved;
  if (keepCopy) {
    // A save in the same second is replaced by this safety version (the store's same-timestamp rule); the dirty text is what is kept.
    const safety = await deps.store.saveVersion(path, {
      kind: 'beforeRestore',
      force: true,
      versionDir,
      eligibility,
      ...(content === undefined ? {} : { content }),
    });
    // A storage move ran between the question and this save: the user answered for a folder that is gone.
    if (!safety.saved && safety.reason === 'moved') {
      return 'moved';
    }
    // A setting changed while the save waited in the store's queue: the answer was for another question. The block shows
    // in the new question, so it needs no lead.
    if (!safety.saved && safety.reason === 'eligibilityChanged') {
      return 'askAgain';
    }
    // A file that is already gone has nothing to keep. Anything else would lose the current content.
    if (!safety.saved && safety.reason !== 'missing') {
      deps.ui.warn(`${notSavedText(safety.reason, fileName)} Nothing was restored.`);
      return 'over';
    }
  }
  if (target !== undefined) {
    if (!(await replaceOpenDocument(deps, target))) {
      deps.ui.warn(changedWhileRestoringText(fileName));
    }
    return 'over';
  }
  // The folder comes first, so that nothing is awaited between the last check below and the start of the write.
  await ensureFolderOf(path);
  const after = await diskStamp(path);
  // The user may have edited the notebook while the question and the safety version were under way.
  if (openNotebook(path)?.isDirty) {
    deps.ui.warn(unsavedNotebookText(fileName, 'restore'));
    return 'over';
  }
  // The file may have been opened (edited or not) or rewritten on disk during the safety version: writing over it would
  // drop what the editor or the other writer put there.
  if (openDocument(path) !== undefined || after !== stamp) {
    deps.ui.warn(changedWhileRestoringText(fileName));
    return 'over';
  }
  // Also a clean open notebook: its bytes are on disk, and VS Code reloads it after the write. Nothing is awaited
  // between the checks above and the start of the write.
  deps.expectedWrites.expect(path, Date.now());
  await startWriteFile(path, bytes);
  return 'over';
}

async function restore(deps: CommandDeps, arg: unknown): Promise<void> {
  const target = await resolveTarget(deps.store, arg, deps.served);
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
  const target = await targetFromArg(deps.store, arg, deps.served);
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
