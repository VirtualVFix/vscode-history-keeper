// Small file helpers of the commands. They use `workspace.fs`, and `node:fs` where it has no equivalent: reading a
// file's bytes for its encoding, and creating a file only when it is absent.
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { FileSystemError, Uri, workspace, type NotebookDocument, type TextDocument } from 'vscode';
import { detectEncoding, encodeText, type TextEncoding } from '../core/rules/encoding';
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
  return unsavedBytesIn(document, 'utf8');
}

/** The encoding ids of VS Code (`TextDocument.encoding`, newer than the 1.81 typings) that History Keeper can read and write. */
const HOST_ENCODINGS: Readonly<Record<string, TextEncoding>> = { utf8: 'utf8', utf8bom: 'utf8bom', utf16le: 'utf16le', utf16be: 'utf16be' };

/** The encoding the host reports for `document`: undefined when the host has no such property, and `null` when it has one we can't use. */
function hostEncoding(document: TextDocument): TextEncoding | undefined | null {
  const reported = (document as { encoding?: unknown }).encoding;
  if (typeof reported !== 'string') {
    return undefined;
  }
  return HOST_ENCODINGS[reported] ?? null;
}

/** The `files.encoding` setting of `document`, with the override of its language. */
function configuredEncoding(document: TextDocument): string | undefined {
  return workspace.getConfiguration('files', { uri: document.uri, languageId: document.languageId }).get<string>('encoding');
}

/**
 * The encoding `document` is open as, or undefined when it can't be told. Uses `document.encoding` when the host has
 * it. Otherwise it reads the file's bytes on disk, and a file without a byte order mark counts as unknown when
 * `files.encoding` is something other than UTF-8: VS Code then decodes it with that setting, not as UTF-8. A file that
 * is gone from disk has no bytes to read, so `files.encoding` alone decides: UTF-8 (also unset), UTF-8 with BOM, else unknown.
 */
export async function documentEncoding(document: TextDocument): Promise<TextEncoding | undefined> {
  const reported = hostEncoding(document);
  if (reported !== undefined) {
    return reported ?? undefined;
  }
  let bytes: Uint8Array;
  try {
    bytes = await nodeFs.promises.readFile(document.uri.fsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return undefined;
    }
    const configured = configuredEncoding(document);
    if (configured === undefined || configured === 'utf8') {
      return 'utf8';
    }
    return configured === 'utf8bom' ? 'utf8bom' : undefined;
  }
  const detected = detectEncoding(bytes);
  if (detected !== 'utf8') {
    return detected;
  }
  const configured = configuredEncoding(document);
  return configured === undefined || configured === 'utf8' || configured === 'utf8bom' ? detected : undefined;
}

/**
 * The text of `document` as bytes when it has edits that are not on disk, else undefined: the disk bytes are then
 * the content. Written in `encoding` with its byte order mark, so restoring the safety version gives the same bytes
 * back; UTF-8 when the encoding is unknown.
 */
export function unsavedBytesIn(document: TextDocument | undefined, encoding: TextEncoding | undefined): Uint8Array | undefined {
  return document?.isDirty ? encodeText(document.getText(), encoding ?? 'utf8') : undefined;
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

/**
 * A stamp of the file at `path` on disk: its size and modification time, or `missing`. Two stamps taken at different
 * times are equal only when nothing wrote the file between them, which Restore uses to tell that a closed file is
 * still the one it read. Any other failure to read the file becomes a stamp of its own, so it never reads as a change.
 */
export async function diskStamp(path: string): Promise<string> {
  try {
    const stats = await nodeFs.promises.stat(path);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'missing' : `unreadable:${code ?? 'unknown'}`;
  }
}

/** Creates the folder that holds `path`, and its parents; nothing happens when it exists: a restored file's folder may be gone too. */
export async function ensureFolderOf(path: string): Promise<void> {
  await workspace.fs.createDirectory(Uri.file(nodePath.dirname(path)));
}

/**
 * Starts writing `bytes` over the file at `path`, whose folder must exist. It is not async, so a caller that wants
 * nothing to slip in between its last check and the write can call it right after the check with nothing awaited.
 */
export function startWriteFile(path: string, bytes: Uint8Array): Thenable<void> {
  return workspace.fs.writeFile(Uri.file(path), bytes);
}

/**
 * Creates the file at `path` with `bytes`, and its folder first, only when no file is there: another writer may have put
 * one back since the caller looked. False, with nothing written, when the file exists.
 */
export async function createFileIfAbsent(path: string, bytes: Uint8Array): Promise<boolean> {
  await workspace.fs.createDirectory(Uri.file(nodePath.dirname(path)));
  try {
    // `wx` fails with EEXIST instead of replacing: `workspace.fs` has no such mode.
    await nodeFs.promises.writeFile(path, bytes, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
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
