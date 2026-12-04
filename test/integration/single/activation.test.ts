// The extension starts with one folder open, as one project.
import * as assert from 'node:assert/strict';
import { extensions } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi } from '../../../src/contracts';

describe('activation with one folder', () => {
  it('has alpha as its only project', async () => {
    const api = await extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID)?.activate();
    assert.deepEqual(api?.store.projects().map((project) => project.name), ['alpha']);
  });
});
