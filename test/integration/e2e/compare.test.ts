// End to end, "A version can be compared with the current file, with the previous version and with any other version.
// History documents are read-only": the user saves in the editor or opens a file with classic fixture history, then
// clicks a row of the History view or runs a command of its row menu with the arguments the menu passes.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { commands, Position, window } from 'vscode';
import { COMMANDS, HISTORY_SCHEME } from '../../../src/constants';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { waitForActiveEditor } from '../commands/helpers';
import { Cleanup, editAndSave } from '../hooks/helpers';
import { showFile, versionRows, waitForRows, type TreeEnv, type VersionRow } from '../tree/helpers';
import { cleanupE2e, E2E_LOCALE, freshFile, setUpE2e } from './helpers';
import { clickRow, expectDiffOfVersions, expectDiffWithCurrent, openFile, TITLE_TIME } from './steps';

describe('e2e: comparing', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let env: TreeEnv | undefined;

  afterEach(async () => {
    env?.hooks.clearSelectedForCompare();
    await cleanupE2e(env, cleanup);
    env = undefined;
  });

  const mainTs = (e: TreeEnv): string => join(e.alpha.root, 'src', 'main.ts');
  const fixtureVersion = (e: TreeEnv, name: string): string => join(e.alpha.root, PROJECT_HISTORY_FOLDER, 'src', name);

  /** A version time as the titles show it in the test locale. */
  const titleTime = (time: number): string => formatVersionTime(time, E2E_LOCALE);

  /** The two version rows of alpha's `src/main.ts` from the classic fixture under Current File, newest first. */
  async function fixtureRows(e: TreeEnv): Promise<{ newer: VersionRow; older: VersionRow }> {
    await showFile(e.tree, mainTs(e));
    const [newer, older] = versionRows(await e.tree.rows());
    assert.ok(newer && older, 'setup: src/main.ts does not show two version rows');
    assert.equal(newer.node.version.versionPath, fixtureVersion(e, 'main_20261121100000.ts'));
    assert.equal(older.node.version.versionPath, fixtureVersion(e, 'main_20261120090000.ts'));
    return { newer, older };
  }

  /** Asserts the title of a diff of two versions of main.ts: `main.ts (<older>) ↔ (<newer>)`, the older first. */
  function assertTwoVersionTitle(label: string, older: VersionRow, newer: VersionRow): void {
    assert.match(label, new RegExp(`^main\\.ts \\(${TITLE_TIME}\\) ↔ \\(${TITLE_TIME}\\)$`));
    assert.equal(label, `main.ts (${titleTime(older.node.version.time)}) ↔ (${titleTime(newer.node.version.time)})`);
  }

  it('compares a clicked row of a saved version with the current file, version left, file right, titled "<file> (<time>) ↔ Current"', async () => {
    env = await setUpE2e();
    const source = freshFile(env.alpha.root, 'compare-current', '.ts', 'on disk\n');
    await editAndSave(env.hooks, source, 'saved in the editor\n');
    const rows = await waitForRows(env.tree, (candidate) => versionRows(candidate).length === 2, 'the original and the save under Current File');
    const [saved] = versionRows(rows);
    assert.ok(saved);

    await clickRow(saved);

    const label = await expectDiffWithCurrent(saved.node.version.versionPath, source);
    const name = basename(source);
    assert.match(label, new RegExp(`^${name.replace(/\./g, '\\.')} \\(${TITLE_TIME}\\) ↔ Current$`));
    assert.equal(label, `${name} (${titleTime(saved.node.version.time)}) ↔ Current`);
  });

  it('compares a classic fixture version with the previous one from its row menu, older left, newer right, titled with both times', async () => {
    env = await setUpE2e();
    const { newer, older } = await fixtureRows(env);

    await commands.executeCommand(COMMANDS.compareToPrevious, newer.node);

    const label = await expectDiffOfVersions(older.node.version.versionPath, newer.node.version.versionPath);
    assertTwoVersionTitle(label, older, newer);
  });

  it('compares the two rows Compare Selected gets from the row menu, older left, newer right, titled with both times', async () => {
    env = await setUpE2e();
    const { newer, older } = await fixtureRows(env);

    await commands.executeCommand(COMMANDS.compareSelected, newer.node, [newer.node, older.node]);

    const label = await expectDiffOfVersions(older.node.version.versionPath, newer.node.version.versionPath);
    assertTwoVersionTitle(label, older, newer);
  });

  it('compares a row picked with Select for Compare with the row Compare with Selected runs on, older left, newer right', async () => {
    env = await setUpE2e();
    const { newer, older } = await fixtureRows(env);

    await commands.executeCommand(COMMANDS.selectForCompare, older.node);
    await commands.executeCommand(COMMANDS.compareWithSelected, newer.node);

    const label = await expectDiffOfVersions(older.node.version.versionPath, newer.node.version.versionPath);
    assertTwoVersionTitle(label, older, newer);
  });

  it('keeps a version opened from its row read-only: an editor edit changes neither the history document nor the version file', async () => {
    env = await setUpE2e();
    const { newer } = await fixtureRows(env);
    const versionPath = newer.node.version.versionPath;
    const onDisk = readFileSync(versionPath);
    // Control: the same edit changes a plain file's editor in this window, so an unchanged history document below means
    // read-only, not an edit that never reached an editor.
    const control = freshFile(env.alpha.root, 'read-only-control', '.ts', 'plain file\n');
    const controlEditor = await window.showTextDocument(await openFile(control));
    assert.equal(await controlEditor.edit((builder) => builder.insert(new Position(0, 0), 'edited\n')), true, 'setup: the edit of a plain file failed');
    assert.equal(controlEditor.document.getText(), 'edited\nplain file\n', 'setup: the edit did not change the plain file');

    await commands.executeCommand(COMMANDS.open, newer.node);
    await waitForActiveEditor(historyUri(versionPath));
    const editor = window.activeTextEditor;
    assert.ok(editor, 'no active editor');
    const document = editor.document;
    assert.equal(document.uri.scheme, HISTORY_SCHEME, 'the row did not open a history document');
    const text = document.getText();
    const applied = await editor.edit((builder) => builder.insert(new Position(0, 0), 'edited by an extension\n'));
    await env.hooks.idle();

    assert.equal(document.getText(), text, `the edit changed the history document (edit resolved to ${String(applied)})`);
    assert.equal(document.isDirty, false, 'the history document is dirty');
    assert.ok(readFileSync(versionPath).equals(onDisk), 'the version file changed on disk');
  });
});
