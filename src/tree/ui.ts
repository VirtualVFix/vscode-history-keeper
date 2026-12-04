// The History view's prompts, behind one object so integration tests can replace each of them.
import { window } from 'vscode';
import type { TreeUi } from './testHooks';

/** The real prompts. The commands call through the one object this returns, so a test that replaces a field takes effect. */
export function createDefaultUi(): TreeUi {
  return {
    askPattern: (current) =>
      window.showInputBox({
        // Title case like the menu item that opens it; the prompt says how a pattern matches, the placeholder gives examples.
        title: 'Specific File',
        prompt: 'Text matches any part of the path in the project. A glob without a slash, like *.md, matches file names.',
        placeHolder: 'File name or glob pattern, like main.ts or src/**/*.ts',
        value: current,
      }),
  };
}
