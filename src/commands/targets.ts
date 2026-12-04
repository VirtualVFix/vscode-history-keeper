// Turns what VS Code passes a command into the version or file it works on. Every command goes through here.
import { Uri, window } from 'vscode';
import { isFileTarget, isVersionTarget, type FileTarget, type HistoryStore, type VersionTarget } from '../contracts';
import type { Version } from '../model';
import { versionPathOfResource } from '../core/tree/resourceVersion';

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
async function targetOfUri(store: HistoryStore, uri: Uri): Promise<Target | undefined> {
  const versionPath = versionPathOfResource(uri, (path) => store.isHistoryPath(path));
  if (versionPath !== undefined) {
    const version = await store.versionAt(versionPath);
    return version === undefined ? undefined : { kind: 'version', version };
  }
  if (uri.scheme === 'file') {
    return { kind: 'file', sourcePath: uri.fsPath, deleted: false };
  }
  return undefined;
}

/** The target an argument names: a tree row, or a URI (the editor title passes its resource). Undefined for no argument. */
export async function targetFromArg(store: HistoryStore, arg: unknown): Promise<Target | undefined> {
  if (isVersionTarget(arg) || isFileTarget(arg)) {
    return arg;
  }
  return arg instanceof Uri ? targetOfUri(store, arg) : undefined;
}

/** The argument's target, else what the active editor shows. */
export async function resolveTarget(store: HistoryStore, arg: unknown): Promise<Target | undefined> {
  const fromArg = await targetFromArg(store, arg);
  if (fromArg !== undefined) {
    return fromArg;
  }
  const active = activeResource();
  return active === undefined ? undefined : targetOfUri(store, active);
}

/** The version a command works on: its argument's, else the active history document's. */
export async function resolveVersion(store: HistoryStore, arg: unknown): Promise<Version | undefined> {
  const target = await resolveTarget(store, arg);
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
export async function resolveVersions(store: HistoryStore, clicked: unknown, selected: unknown): Promise<Version[]> {
  if (Array.isArray(selected)) {
    const versions = versionsOfRows(selected);
    if (versions.length > 0) {
      return versions;
    }
  }
  const version = await resolveVersion(store, clicked);
  return version === undefined ? [] : [version];
}
