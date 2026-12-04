// Small file helpers of the commands, all through `workspace.fs`.
import * as nodePath from 'node:path';
import { FileSystemError, Uri, workspace, type NotebookDocument, type TextDocument } from 'vscode';
import type { FileHistory } from '../model';

/** The base name of a source path, as messages and diff titles show it. */
export function fileNameOf(path: string): string {
  return nodePath.basename(path);
}

/** The open text document of the file at `path`, if any. */
export function openDocument(path: string): TextDocument | undefined {
  return workspace.textDocuments.find((document) => document.uri.scheme === 'file' && document.uri.fsPath === path && !document.isClosed);
}

/** The open notebook of the file at `path`, if any. A notebook is not in `workspace.textDocuments`. */
export function openNotebook(path: string): NotebookDocument | undefined {
  return workspace.notebookDocuments.find((notebook) => notebook.uri.scheme === 'file' && notebook.uri.fsPath === path && !notebook.isClosed);
}

/**
 * The text of `document` as bytes when it has edits that are not on disk, else undefined: the disk bytes are then
 * the content, which keeps an encoding or a byte order mark that the decoded text would lose.
 */
export function unsavedBytes(document: TextDocument | undefined): Uint8Array | undefined {
  return document?.isDirty ? new TextEncoder().encode(document.getText()) : undefined;
}

/** Whether `path` exists. Only "not found" counts as missing: any other error (permissions, say) is thrown. */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await workspace.fs.stat(Uri.file(path));
    return true;
  } catch (error) {
    if (error instanceof FileSystemError && (error.code === 'FileNotFound' || /FileNotFound|EntryNotFound/.test(error.name))) {
      return false;
    }
    throw error;
  }
}

/** Writes `bytes` to `path`, creating its folder first: a restored file's folder may be gone too. */
export async function writeFileWithFolder(path: string, bytes: Uint8Array): Promise<void> {
  await workspace.fs.createDirectory(Uri.file(nodePath.dirname(path)));
  await workspace.fs.writeFile(Uri.file(path), bytes);
}

/** `folder` relative to `root` with forward slashes, or `''` for the root itself. */
function relativeFolder(root: string, folder: string): string {
  const relative = nodePath.relative(root, folder);
  return relative.split(nodePath.sep).join('/');
}

/**
 * Where a file with history lives, as pickers show it: its folder relative to the project root. Two projects can
 * hold the same folder, so with `nameProject` the project name leads.
 */
export function placeOf(file: FileHistory, nameProject: boolean): string {
  const folder = relativeFolder(file.project.root, nodePath.dirname(file.sourcePath));
  return nameProject ? [file.project.name, folder].filter((part) => part !== '').join('/') : folder;
}
