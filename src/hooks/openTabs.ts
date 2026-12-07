// The files the tabs show, for the places that treat an open file as tracked.
import { TabInputNotebook, TabInputText, TabInputTextDiff, window } from 'vscode';

/** The paths of the `file:` files that tabs show now: as text, as a notebook, or as either side of a diff. */
export function openTabPaths(): string[] {
  const paths: string[] = [];
  for (const group of window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      const uris =
        input instanceof TabInputText || input instanceof TabInputNotebook
          ? [input.uri]
          : input instanceof TabInputTextDiff
            ? [input.original, input.modified]
            : [];
      for (const uri of uris) {
        if (uri.scheme === 'file') {
          paths.push(uri.fsPath);
        }
      }
    }
  }
  return paths;
}

/** Whether a tab shows `path`. */
export function isOpenInTab(path: string): boolean {
  return openTabPaths().includes(path);
}
