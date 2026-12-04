// The extension starts in the two-folder workspace and exports its store.
import * as assert from 'node:assert/strict';
import { extensions, workspace } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi } from '../../../src/contracts';

describe('activation in a multi-root workspace', () => {
  it('exports a store with both folders as projects', async () => {
    const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
    assert.ok(extension, 'extension not found');
    const api = await extension.activate();
    assert.deepEqual(
      api.store.projects().map((project) => project.name),
      ['alpha', 'beta'],
    );
    assert.ok(api.test, 'test hooks are missing in test mode');
  });

  it('runs with the chat input off, so editor commands reach the editor', () => {
    assert.equal(workspace.getConfiguration('chat').get('disableAIFeatures'), true);
  });
});
