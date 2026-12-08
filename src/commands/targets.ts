// Turns what VS Code passes a command into the version or file it works on. Every command goes through here.
import { Uri, window } from 'vscode';
import { isFileTarget, isVersionTarget, type FileTarget, type HistoryStore, type VersionTarget } from '../contracts';
import type { Version } from '../model';
import { versionPathOfResource } from '../core/tree/resourceVersion';
import { versionOfDocument, type ServedVersions } from '../documents/servedVersions';

/** What a command works on: a version, or a file. */
export type Target = VersionTarget | FileTarget;

/** The source file of a target. */
export function sourcePathOf(target: Target): string {
  return target.kind === 'version' ? target.version.sourcePath : target.sourcePath;
}

/** The scheme of the text of a notebook cell. The cell is not the file, so the notebook stands for it. */
const NOTEBOOK_CELL_SCHEME = 'vscode-notebook-cell';

/** The resource of the active editor: a text document, or the notebook when a cell has the focus. */
export function activeResource(): Uri | undefined {
  const text = window.activeTextEditor?.document.uri;
  if (text !== undefined && text.scheme !== NOTEBOOK_CELL_SCHEME) {
    return text;
  }
  return window.activeNotebookEditor?.notebook.uri;
}

/**
 * What a resource stands for: a history document, or a file inside a storage root, is its version (nothing when the
 * name isn't a version's); another file is itself; anything else is nothing.
 */
async function targetOfUri(store: HistoryStore, uri: Uri, served: ServedVersions | undefined): Promise<Target | undefined> {
  const versionPath = versionPathOfResource(uri, (path) => store.isHistoryPath(path));
  if (versionPath !== undefined) {
    // A swept history document still stands for its archived version, but only when that holds the bytes the document
    // showed. A `file:` editor was never served, so it keeps resolving the plain name only.
    const version =
      served === undefined ? await store.versionAt(versionPath) : await versionOfDocument(store, served, uri.toString(), versionPath, 'command');
    return version === undefined ? undefined : { kind: 'version', version };
  }
  if (uri.scheme === 'file') {
    return { kind: 'file', sourcePath: uri.fsPath, deleted: false };
  }
  return undefined;
}

/**
 * The target an argument names: a tree row, or a URI (the editor title passes its resource). Undefined for no argument.
 * `served` is what the history documents were served; without it a swept document resolves to nothing, as before HK-48.
 */
export async function targetFromArg(store: HistoryStore, arg: unknown, served?: ServedVersions): Promise<Target | undefined> {
  if (isVersionTarget(arg) || isFileTarget(arg)) {
    return arg;
  }
  return arg instanceof Uri ? targetOfUri(store, arg, served) : undefined;
}

/** The argument's target, else what the active editor shows. */
export async function resolveTarget(store: HistoryStore, arg: unknown, served?: ServedVersions): Promise<Target | undefined> {
  const fromArg = await targetFromArg(store, arg, served);
  if (fromArg !== undefined) {
    return fromArg;
  }
  const active = activeResource();
  return active === undefined ? undefined : targetOfUri(store, active, served);
}

/** The version a command works on: its argument's, else the active history document's. */
export async function resolveVersion(store: HistoryStore, arg: unknown, served?: ServedVersions): Promise<Version | undefined> {
  const target = await resolveTarget(store, arg, served);
  return target?.kind === 'version' ? target.version : undefined;
}

/** The versions of the rows in `rows`. Entries that are not version rows are skipped. */
export function versionsOfRows(rows: readonly unknown[]): Version[] {
  return rows.filter(isVersionTarget).map((row) => row.version);
}

/**
 * The rows a multi-select command works on. A tree passes `(clicked, selected[])`: the selection when it came, else
 * the clicked row, else the active history document.
 */
export async function resolveVersions(store: HistoryStore, clicked: unknown, selected: unknown, served?: ServedVersions): Promise<Version[]> {
  if (Array.isArray(selected)) {
    const versions = versionsOfRows(selected);
    if (versions.length > 0) {
      return versions;
    }
  }
  const version = await resolveVersion(store, clicked, served);
  return version === undefined ? [] : [version];
}
