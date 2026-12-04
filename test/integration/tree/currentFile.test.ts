// The Current File filter: it follows the active editor, maps a history document to its source file, shows files
// outside every project, and sets the view's context keys and description.
import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import { Uri, window, workspace } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { showNotebook } from '../commands/helpers';
import { savedVersion, waitFor } from '../storage/helpers';
import {
  cleanupTree,
  fixNow,
  freshSource,
  isGroupRow,
  localTime,
  rootRows,
  runFilter,
  saveAt,
  setUpTree,
  showFile,
  showVersionDocument,
  versionPaths,
  versionRows,
  waitForDescription,
  type TreeEnv,
} from './helpers';

describe('tree: Current File', function () {
  this.timeout(30000);
  let env: TreeEnv;
  const mainTs = (): string => join(env.alpha.root, 'src', 'main.ts');
  const fixtureVersion = (name: string): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', name);

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  it('groups the fixture versions of alpha src/main.ts: 21 Nov under Today and 20 Nov under Yesterday', async () => {
    const { tree } = env;
    await fixNow(tree, localTime(2026, 11, 21, 15));
    await showFile(tree, mainTs());

    const roots = rootRows(await tree.rows());
    const groups = roots.filter(isGroupRow);
    assert.deepEqual(
      groups.map((row) => row.node.group),
      ['today', 'yesterday'],
    );
    assert.equal(groups.length, roots.length, 'Current File without paging has only group rows at the top');
    assert.deepEqual(versionPaths(groups.slice(0, 1)), [fixtureVersion('main_20261121100000.ts')]);
    assert.deepEqual(versionPaths(groups.slice(1, 2)), [fixtureVersion('main_20261120090000.ts')]);
  });

  it('lists the versions newest first', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());

    assert.deepEqual(versionPaths(await tree.rows()), [fixtureVersion('main_20261121100000.ts'), fixtureVersion('main_20261120090000.ts')]);
  });

  it("shows the source file's history while a historykeeper: document of one of its versions is active", async () => {
    const { tree } = env;
    await showVersionDocument(tree, fixtureVersion('main_20261120090000.ts'), mainTs());

    assert.deepEqual(versionPaths(await tree.rows()), [fixtureVersion('main_20261121100000.ts'), fixtureVersion('main_20261120090000.ts')]);
    assert.equal(tree.state().currentFileHasHistory, true);
  });

  it('shows the versions of a file outside every project', async () => {
    const { tree } = env;
    const notes = join(env.outside, 'notes.txt');
    const version = await saveAt(env, notes, localTime(2026, 11, 21, 9, 30));
    await showFile(tree, notes);

    const rows = versionRows(await tree.rows());
    assert.ok(
      rows.some((row) => row.node.version.versionPath === version.versionPath),
      `the version ${version.versionPath} of outside/notes.txt is not listed`,
    );
    assert.ok(
      rows.every((row) => row.node.version.sourcePath === notes),
      'Current File lists versions of another file',
    );
  });

  it('follows the active editor to another file', async () => {
    const { tree } = env;
    const other = freshSource(env.alpha.root, 'follow');
    const otherVersion = await saveAt(env, other, localTime(2026, 11, 22, 8));
    await showFile(tree, mainTs());
    await showFile(tree, other);

    assert.deepEqual(versionPaths(await tree.rows()), [otherVersion.versionPath]);
  });

  it('sets filter currentFile, currentFileHasHistory true and treeEmpty false for a file with history', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());

    const state = tree.state();
    assert.equal(state.filter, 'currentFile');
    assert.equal(state.currentFileHasHistory, true);
    assert.equal(state.treeEmpty, false);
  });

  it('shows no rows and sets currentFileHasHistory false and treeEmpty true for a file without history', async () => {
    const { tree } = env;
    const plain = freshSource(env.alpha.root, 'nohistory');
    await showFile(tree, plain);

    assert.deepEqual(await tree.rows(), []);
    const state = tree.state();
    assert.equal(state.currentFileHasHistory, false);
    assert.equal(state.treeEmpty, true);
  });

  it('turns currentFileHasHistory off when the editor moves from a file with history to one without', async () => {
    const { tree } = env;
    const plain = freshSource(env.alpha.root, 'switch-off');
    await showFile(tree, mainTs());
    await showFile(tree, plain);

    assert.equal(tree.state().currentFileHasHistory, false);
    assert.equal(tree.state().treeEmpty, true);
  });

  it('sets hasCurrentFile true for a file with history', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());

    assert.equal(tree.state().hasCurrentFile, true);
  });

  it('sets hasCurrentFile true, with treeEmpty true, for a file without history', async () => {
    const { tree } = env;
    const plain = freshSource(env.alpha.root, 'hascurrent-nohistory');
    await showFile(tree, plain);

    const state = tree.state();
    assert.equal(state.hasCurrentFile, true);
    assert.equal(state.treeEmpty, true);
  });

  it('sets hasCurrentFile false when no editor is open', async () => {
    const { tree } = env;

    assert.equal(tree.state().hasCurrentFile, false);
  });

  it('sets hasCurrentFile false under the All filter while a file with history is open', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());
    await runFilter(tree, COMMANDS.filterAll);

    assert.equal(tree.state().filter, 'all');
    assert.equal(tree.state().hasCurrentFile, false);
  });

  it('sets hasCurrentFile true again when the filter goes from All back to Current File', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());
    await runFilter(tree, COMMANDS.filterAll);
    await runFilter(tree, COMMANDS.filterCurrentFile);

    assert.equal(tree.state().hasCurrentFile, true);
  });

  it('sets hasCurrentFile true while a historykeeper: document of a version is active', async () => {
    const { tree } = env;
    await showVersionDocument(tree, fixtureVersion('main_20261120090000.ts'), mainTs());

    assert.equal(tree.state().hasCurrentFile, true);
  });

  it("names the active file in the view's description", async () => {
    const { tree } = env;
    await showFile(tree, mainTs());

    assert.equal(tree.state().description, 'main.ts');
    assert.equal(tree.views.explorer.description, 'main.ts');
  });

  it('shows nothing, with treeEmpty true and no description, when no editor is open', async () => {
    const { tree } = env;

    assert.deepEqual(await tree.rows(), []);
    assert.equal(tree.state().treeEmpty, true);
    assert.equal(tree.state().currentFileHasHistory, false);
    assert.equal(tree.state().description, undefined);
  });

  it('turns currentFileHasHistory off for an untitled editor and keeps naming the file shown before', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());
    assert.equal(tree.state().currentFileHasHistory, true);

    await window.showTextDocument(await workspace.openTextDocument({ content: 'x' }));

    await waitFor(() => !tree.state().currentFileHasHistory, 5000, 'currentFileHasHistory to turn off for the untitled editor');
    await tree.idle();
    assert.equal(tree.state().description, 'main.ts');
  });

  it("shows the source file's history, with currentFileHasHistory true, while a version file in alpha/.history is open as a plain file", async () => {
    const { tree } = env;
    const document = await workspace.openTextDocument(Uri.file(fixtureVersion('main_20261120090000.ts')));
    await window.showTextDocument(document);
    await waitForDescription(tree, 'main.ts');

    assert.deepEqual(versionPaths(await tree.rows()), [fixtureVersion('main_20261121100000.ts'), fixtureVersion('main_20261120090000.ts')]);
    // The commands resolve this editor to its version, so the file actions work here as for a history document.
    assert.equal(tree.state().currentFileHasHistory, true);
  });

  it('shows no file while a file in alpha/.history that is no version is open as a plain file', async () => {
    const { tree } = env;
    await showFile(tree, mainTs());
    const document = await workspace.openTextDocument(Uri.file(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'README.md')));
    await window.showTextDocument(document);
    await waitForDescription(tree, undefined);

    assert.deepEqual(await tree.rows(), []);
    assert.equal(tree.state().currentFileHasHistory, false);
  });

  it('follows a notebook editor and shows the notebook\'s versions', async () => {
    const { tree } = env;
    const notebookPath = join(env.alpha.root, 'hooks', 'notebook.ipynb');
    const version = savedVersion(await env.store.saveVersion(notebookPath, { kind: 'save', force: true }));
    await showNotebook(notebookPath);
    await waitForDescription(tree, 'notebook.ipynb');

    const rows = versionRows(await tree.rows());
    assert.ok(
      rows.some((row) => row.node.version.versionPath === version.versionPath),
      `the version ${version.versionPath} of hooks/notebook.ipynb is not listed`,
    );
    assert.ok(
      rows.every((row) => row.node.version.sourcePath === notebookPath),
      'Current File lists versions of another file',
    );
    assert.equal(tree.state().currentFileHasHistory, true);
  });
});
