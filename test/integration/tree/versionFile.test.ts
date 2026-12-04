// A version file opened as a plain `file:` editor: the commands resolve it to its version, as for its history document.
import { join } from 'node:path';
import { commands, Uri, window, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { assertSameUri, waitForDiff } from '../commands/helpers';
import { cleanupTree, setUpTree, type TreeEnv } from './helpers';

describe('tree: a version file open as a plain file', function () {
  this.timeout(30000);
  let env: TreeEnv;

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  it('compares the version file open as a plain file with its source file when Compare with Current runs without an argument', async () => {
    const versionPath = join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', 'main_20261121100000.ts');
    const sourcePath = join(env.alpha.root, 'src', 'main.ts');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(versionPath)));

    await commands.executeCommand(COMMANDS.compareToCurrent);

    const diff = await waitForDiff();
    assertSameUri(diff.original, historyUri(versionPath), 'left side');
    assertSameUri(diff.modified, Uri.file(sourcePath), 'right side');
  });
});
