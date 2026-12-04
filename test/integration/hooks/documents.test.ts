// History documents: a `historykeeper:` URI opens a read-only document with the version's text, which follows the
// version when it's replaced, keeps the source file's language, and can't change the stored version.
import * as assert from 'node:assert/strict';
import { Position, Range, window, workspace, WorkspaceEdit } from 'vscode';
import { HISTORY_SCHEME } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, versionsOf, versionText, waitFor, type HooksFixture } from './helpers';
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

  // VS Code shows provider documents read-only in the editor, but an extension's edit can still change the in-memory
  // copy (a workspace edit does, on 1.81 and on stable). What must hold is that no edit reaches the stored version.
  it('keeps the version bytes in the store when an editor edit is tried on a history document', async () => {
    const { store, hooks } = fixture;
    const version = await versionOf(store, '.txt', 'kept as it was\n');
    const editor = await window.showTextDocument(historyUri(version.versionPath));

    await Promise.resolve(editor.edit((builder) => builder.insert(new Position(0, 0), 'typed over\n'))).catch(() => false);
    await hooks.idle();

    assert.equal(await versionText(store, version), 'kept as it was\n');
    assert.deepEqual(
      (await versionsOf(store, version.sourcePath)).map((kept) => kept.versionPath),
      [version.versionPath],
      'the edit added or removed a version',
    );
  });

  it('keeps the version bytes in the store when a workspace edit is applied to a history document', async () => {
    const { store, hooks } = fixture;
    const version = await versionOf(store, '.txt', 'kept as it was\n');
    const document = await workspace.openTextDocument(historyUri(version.versionPath));
    const edit = new WorkspaceEdit();
    edit.replace(document.uri, new Range(document.positionAt(0), document.positionAt(document.getText().length)), 'replaced\n');

    await Promise.resolve(workspace.applyEdit(edit)).catch(() => false);
    await hooks.idle();

    assert.equal(await versionText(store, version), 'kept as it was\n');
    assert.deepEqual(
      (await versionsOf(store, version.sourcePath)).map((kept) => kept.versionPath),
      [version.versionPath],
      'the edit added or removed a version',
    );
  });

  it('opens a version of a .ts file with the typescript language', async () => {
    const { store } = fixture;
    const version = await versionOf(store, '.ts', fixtureText('alpha', 'sample.ts'));

    const document = await workspace.openTextDocument(historyUri(version.versionPath));

    assert.equal(document.languageId, 'typescript');
  });
});
