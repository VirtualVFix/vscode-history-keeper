// Save hooks: a save keeps a version, the first save keeps the original, and the `enabled`, `exclude` and
// `saveOriginal` settings decide which saves get history.
import * as assert from 'node:assert/strict';
import { NotebookCellData, NotebookCellKind, NotebookEdit, Uri, workspace, WorkspaceEdit } from 'vscode';
import { Cleanup, closeAllEditors, editAndSave, hooksFixture, sleep, versionsOf, versionText, type HooksFixture } from './helpers';
import { fixtureText, hooksFile, kindsOf, only, outsideHooksFile, settle } from './scenario';

describe('save hooks', () => {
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

  /** Changes on disk stay out of these tests, except in the one that checks a save adds no `disk` version. */
  async function withoutDiskCapture(): Promise<void> {
    await cleanup.setting('captureExternalChanges', 'off');
  }

  it('keeps a save version holding the saved content', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    const file = hooksFile('alpha', 'save', '.txt');
    cleanup.writeFile(store, file, 'before the save\n');

    await editAndSave(hooks, file, 'after the save\n');

    const save = only((await versionsOf(store, file)).filter((version) => version.kind === 'save'), 'save version');
    assert.equal(await versionText(store, save), 'after the save\n');
  });

  it('keeps the on-disk content as an original, older than the save, on the first save of a file without history', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    const file = hooksFile('alpha', 'original', '.txt');
    cleanup.writeFile(store, file, 'content before the first save\n');

    await editAndSave(hooks, file, 'content of the first save\n');

    const versions = await versionsOf(store, file);
    const original = only(versions.filter((version) => version.kind === 'original'), 'original version');
    const save = only(versions.filter((version) => version.kind === 'save'), 'save version');
    assert.equal(await versionText(store, original), 'content before the first save\n');
    assert.ok(original.time < save.time, `original (${original.timestamp}) should be older than the save (${save.timestamp})`);
  });

  it('keeps no second original on a second save', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    const file = hooksFile('alpha', 'second-save', '.txt');
    cleanup.writeFile(store, file, 'on disk\n');

    await editAndSave(hooks, file, 'first save\n');
    // A second later, so the second save gets its own timestamp.
    await sleep(1100);
    await editAndSave(hooks, file, 'second save\n');

    const versions = await versionsOf(store, file);
    assert.equal(versions.filter((version) => version.kind === 'original').length, 1);
    const newest = versions[0];
    assert.ok(newest, 'no versions');
    assert.equal(await versionText(store, newest), 'second save\n');
  });

  it('keeps only the save version when saveOriginal is off', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    await cleanup.setting('saveOriginal', false);
    const file = hooksFile('alpha', 'no-original', '.txt');
    cleanup.writeFile(store, file, 'on disk\n');

    await editAndSave(hooks, file, 'saved\n');

    assert.deepEqual(kindsOf(await versionsOf(store, file)), ['save']);
  });

  it('keeps history of a file outside every workspace folder with the default settings', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    const file = outsideHooksFile('outside', '.txt');
    cleanup.writeFile(store, file, fixtureText('alpha', 'sample.txt'));
    assert.equal(store.projectFor(file), undefined, 'the outside file should be in no project');

    await editAndSave(hooks, file, 'saved outside\n');

    const save = only((await versionsOf(store, file)).filter((version) => version.kind === 'save'), 'save version');
    assert.equal(await versionText(store, save), 'saved outside\n');
  });

  it('skips a file outside the workspace folders but keeps a workspace file with enabled: workspace', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    await cleanup.setting('enabled', 'workspace');
    const outside = outsideHooksFile('enabled-workspace', '.txt');
    const inside = hooksFile('alpha', 'enabled-workspace', '.txt');
    cleanup.writeFile(store, outside, 'outside\n');
    cleanup.writeFile(store, inside, 'inside\n');

    await editAndSave(hooks, outside, 'outside saved\n');
    await editAndSave(hooks, inside, 'inside saved\n');

    assert.equal((await versionsOf(store, outside)).length, 0, 'the outside file got history');
    assert.ok(
      (await versionsOf(store, inside)).some((version) => version.kind === 'save'),
      'the workspace file got no save version',
    );
  });

  it('keeps nothing with enabled: never', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    await cleanup.setting('enabled', 'never');
    const file = hooksFile('alpha', 'enabled-never', '.txt');
    cleanup.writeFile(store, file, 'on disk\n');

    await editAndSave(hooks, file, 'saved\n');

    assert.equal((await versionsOf(store, file)).length, 0);
  });

  it('skips a file that an exclude pattern matches', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    await cleanup.setting('exclude', ['**/hooks/excluded/**']);
    const file = hooksFile('alpha', 'excluded', '.txt', 'excluded');
    cleanup.writeFile(store, file, 'on disk\n');

    await editAndSave(hooks, file, 'saved\n');

    assert.equal((await versionsOf(store, file)).length, 0);
  });

  it('keeps a save version of a saved notebook', async () => {
    const { store, hooks } = fixture;
    await withoutDiskCapture();
    const file = hooksFile('alpha', 'notebook', '.ipynb');
    cleanup.writeFile(store, file, fixtureText('alpha', 'notebook.ipynb'));

    const notebook = await workspace.openNotebookDocument(Uri.file(file));
    const edit = new WorkspaceEdit();
    edit.set(notebook.uri, [
      NotebookEdit.insertCells(notebook.cellCount, [new NotebookCellData(NotebookCellKind.Code, 'print("added before the save")', 'python')]),
    ]);
    assert.ok(await workspace.applyEdit(edit), 'notebook edit failed');
    assert.ok(await notebook.save(), 'notebook save failed');
    await hooks.idle();

    const save = only((await versionsOf(store, file)).filter((version) => version.kind === 'save'), 'save version');
    assert.match(await versionText(store, save), /added before the save/);
  });

  it('adds no disk version for a save made in VS Code', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'tracked');
    const file = hooksFile('alpha', 'save-not-disk', '.txt');
    cleanup.writeFile(store, file, 'on disk\n');
    // Let the watcher report the file's creation while it has no history and no editor, so `tracked` drops it.
    await settle(hooks, 2500);

    await editAndSave(hooks, file, 'saved in VS Code\n');
    await settle(hooks, 2500);

    const kinds = kindsOf(await versionsOf(store, file));
    assert.ok(kinds.includes('save'), `no save version: ${kinds.join(', ')}`);
    assert.ok(!kinds.includes('disk'), `the save also added a disk version: ${kinds.join(', ')}`);
  });
});
