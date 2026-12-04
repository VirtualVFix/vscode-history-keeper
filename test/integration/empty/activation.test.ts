// The extension starts in a window without folders, where every file is outside the workspace.
import * as assert from 'node:assert/strict';
import { extensions } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi } from '../../../src/contracts';

describe('activation without folders', () => {
  it('has no projects', async () => {
    const api = await extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID)?.activate();
    assert.deepEqual(api?.store.projects(), []);
  });
});
