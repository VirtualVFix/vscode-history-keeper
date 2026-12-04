// History documents: a `historykeeper:` URI opens a read-only document with the version's text, which follows the
// version when it's replaced and keeps the source file's language.
import * as assert from 'node:assert/strict';
import { window, workspace } from 'vscode';
import { HISTORY_SCHEME } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, waitFor, type HooksFixture } from './helpers';
import { fixtureText, hooksFile } from './scenario';

describe('history documents', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
  });

  /** A file under alpha/hooks with one `save` version holding `text`. */
  async function versionOf(store: HistoryStore, ext: string, text: string): Promise<Version> {
    await cleanup.setting('captureExternalChanges', 'off');
    const file = hooksFile('alpha', 'document', ext);
    cleanup.writeFile(store, file, 'on disk\n');
    const outcome = await store.saveVersion(file, { kind: 'save', content: new TextEncoder().encode(text) });
    assert.ok(outcome.saved, 'setup: the version was not kept');
    return outcome.version;
  }

  it('opens a version as a historykeeper document with the version text', async () => {
    const { store } = fixture;
    const version = await versionOf(store, '.txt', 'text of the version\n');

    const document = await workspace.openTextDocument(historyUri(version.versionPath));

    assert.equal(document.uri.scheme, HISTORY_SCHEME);
    assert.equal(document.getText(), 'text of the version\n');
  });

  it('updates an open history document when its version is replaced', async () => {
    const { store } = fixture;
    const version = await versionOf(store, '.txt', 'before the replacement\n');
    const document = await workspace.openTextDocument(historyUri(version.versionPath));
    await window.showTextDocument(document);
    assert.equal(document.getText(), 'before the replacement\n');

    const outcome = await store.saveVersion(version.sourcePath, {
      kind: 'save',
      time: version.time,
      force: true,
      content: new TextEncoder().encode('after the replacement\n'),
    });
    assert.ok(outcome.saved && outcome.version.versionPath === version.versionPath, 'setup: the version was not replaced in place');

    await waitFor(() => document.getText() === 'after the replacement\n', 'the open document to show the new text', 5000);
  });

  it('opens a version of a .ts file with the typescript language', async () => {
    const { store } = fixture;
    const version = await versionOf(store, '.ts', fixtureText('alpha', 'sample.ts'));

    const document = await workspace.openTextDocument(historyUri(version.versionPath));

    assert.equal(document.languageId, 'typescript');
  });
});
