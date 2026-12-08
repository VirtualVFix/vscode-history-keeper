// Finds the file Current File shows from the active editor (a text editor, or a notebook).
import { window } from 'vscode';
import type { HistoryStore } from '../contracts';
import { activeResource } from '../commands/targets';
import { versionPathOfResource } from '../core/tree/resourceVersion';
import { versionOfDocument, type ServedVersions } from '../documents/servedVersions';

/**
 * The file Current File should show after an editor change: a path, no file (`path` undefined), or whatever is shown
 * now (`keep`). A version file opened as a plain `file:` editor stands for its source, like a `historykeeper:`
 * document, and the commands resolve both to the version. `keep` is also how the view tells that the active editor
 * does not stand for the shown file, so `currentFileHasHistory` is false then.
 */
export type ActiveFile = { readonly keep: false; readonly path: string | undefined } | { readonly keep: true };

/** What the active editor stands for: its file, the source of a history document, nothing, or "keep what is shown". */
export async function activeFile(store: HistoryStore, served: ServedVersions): Promise<ActiveFile> {
  const uri = activeResource();
  if (uri === undefined) {
    // VS Code reports no active editor for a moment while it switches editors, and for editors that aren't text (a
    // webview, the settings UI). Only a window with no editor tab open at all shows no file.
    return window.tabGroups.activeTabGroup.activeTab === undefined ? { keep: false, path: undefined } : { keep: true };
  }
  const versionPath = versionPathOfResource(uri, (path) => store.isHistoryPath(path));
  if (versionPath === undefined) {
    // A file outside the storage roots is itself; an output panel, a git diff side or an untitled file has no history.
    return uri.scheme === 'file' ? { keep: false, path: uri.fsPath } : { keep: true };
  }
  // A swept history document still stands for its archived version, when that holds the bytes the document showed.
  const version = await versionOfDocument(store, served, uri.toString(), versionPath, 'command');
  return { keep: false, path: version?.sourcePath };
}
