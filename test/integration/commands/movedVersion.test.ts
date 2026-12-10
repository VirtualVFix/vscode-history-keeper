// HK-48: the editor commands on a `historykeeper:` document whose plain version the sweep moved into its month's
// archive. The document stays open and is not read again; the commands find the archived version through the bytes the
// document was served, so Compare with Current and Show Current File keep working. When the archive holds that name
// with other bytes than the document shows, they find no version: a different revision is never taken for it. The
// scene is a folder mode storage root in a temp folder with `storage.archive` at its default, `monthly`.
import * as assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { commands, Uri, window, workspace, type TextDocument } from 'vscode';
import { COMMANDS, HISTORY_SCHEME } from '../../../src/constants';
import { historyUri } from '../../../src/shared/historyUri';
import { activeDiff, Cleanup, recordMessages } from '../hooks/helpers';
import { archivedAt, archiveReader, assertArchived } from '../storage/archiveHelpers';
import { folderRoot, savedVersion, tempDir, timestampOf, track, unique, useFolderMode, waitFor, wholeSecond } from '../storage/helpers';
import { allGone, archivedPathOf, dateFiles, writeAgentCheckpoint } from '../storage/intakeHelpers';
import { cleanupTree, freshSource, saveAt, setUpTree, type TreeEnv } from '../tree/helpers';
import { versionTarget, waitForActiveEditor, waitForDiff } from './helpers';

const NOTE = 'Before the sweep';

/** A history document of an agent checkpoint written as plain files, opened before the sweep moved it. */
interface SweptDocument {
  /** The plain path the document's URI names. */
  readonly versionPath: string;
  /** The path of the archived version the plain file became. */
  readonly archivedPath: string;
  /** When the checkpoint was made. */
  readonly time: number;
  readonly document: TextDocument;
}

describe('commands: a history document of a version the sweep moved', function () {
  this.timeout(40000);
  const cleanup = new Cleanup();
  let env: TreeEnv;
  let id: string;
  /** alpha's storage root in the temp storage folder. */
  let root: string;
  /** The test's source file in alpha/src, with one archived version that made the root. */
  let source: string;

  beforeEach(async () => {
    env = await setUpTree();
    id = unique();
    await useFolderMode(env.store, tempDir('moved-version'));
    source = freshSource(env.alpha.root, 'moved-version');
    // The first version makes the storage root and its month's archive.
    assertArchived(await saveAt(env, source, wholeSecond(120)), 'setup: the first version');
    root = folderRoot(env.store.target.folder, env.alpha);
    recordMessages(cleanup, env.hooks);
  });

  afterEach(async () => {
    try {
      await cleanup.run();
    } finally {
      await cleanupTree();
    }
  });

  /**
   * Writes an agent's checkpoint of the source holding `text` as plain files, opens its history document as the History
   * view's Open does, then lets the sweep move it into the month's archive. The document is not opened again.
   */
  async function sweptDocument(text: string): Promise<SweptDocument> {
    const time = wholeSecond(30);
    const versionPath = join(root, 'src', `${basename(source, '.ts')}_${timestampOf(time)}.ts`);
    const written = writeAgentCheckpoint(versionPath, text, NOTE);
    written.forEach((path) => track(path));
    // Busy for a while, so no sweep the watcher times takes it before the document is open.
    dateFiles(written, 5);
    const version = await env.store.versionAt(versionPath);
    assert.ok(version, `setup: the store has no version at ${versionPath}`);

    await commands.executeCommand(COMMANDS.open, versionTarget(version));
    await waitForActiveEditor(historyUri(versionPath));
    const document = window.activeTextEditor?.document;
    assert.ok(document, 'setup: no active editor');
    assert.equal(document.getText(), text, 'setup: the document does not show the plain checkpoint');

    dateFiles(written, -10);
    await env.store.sweep();
    await waitFor(() => allGone(written), 15000, `the sweep to move ${versionPath} into the archive`);
    const archivedPath = archivedPathOf(root, versionPath);
    const archived = archivedAt(archivedPath);
    assert.ok(archived, `setup: no month's archive at ${archivedPath}`);
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(archived.archivePath, archived.entryName)), text, 'setup: the archived bytes');
    assert.equal(window.activeTextEditor?.document, document, 'setup: the history document is no longer the active editor');
    return { versionPath, archivedPath, time, document };
  }

  /**
   * `sweptDocument`, then a checkpoint with `other` bytes saved under the same name, which replaces the swept one in the
   * archive. The open document still shows the swept checkpoint's text.
   */
  async function replacedInArchive(text: string, other: string): Promise<SweptDocument> {
    const swept = await sweptDocument(text);
    const replacement = savedVersion(
      await env.store.saveVersion(source, { kind: 'checkpoint', note: NOTE, content: new TextEncoder().encode(other), time: swept.time, force: true }),
    );
    assert.equal(replacement.versionPath, swept.archivedPath, 'setup: the other checkpoint is not under the same name in the archive');
    const archived = assertArchived(replacement, 'setup: the other checkpoint');
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(archived.archivePath, archived.entryName)), other, 'setup: the archive does not hold the other bytes');
    assert.equal(swept.document.getText(), text, 'setup: the open document was read again and shows the other checkpoint');
    return swept;
  }

  it('HK-48: Compare with Current opens a diff of the checkpoint against the source from a history document of a plain agent checkpoint the sweep moved, without reopening it', async () => {
    const text = `agent ${id}: café ✓\n`;
    await sweptDocument(text);

    await commands.executeCommand(COMMANDS.compareToCurrent);
    const diff = await waitForDiff();

    assert.equal(diff.modified.scheme, 'file', 'the right side is not the source file');
    assert.equal(diff.modified.fsPath, Uri.file(source).fsPath, 'the right side is not the source file');
    assert.equal(diff.original.scheme, HISTORY_SCHEME, 'the left side is not a history document');
    const left = workspace.textDocuments.find((candidate) => candidate.uri.toString() === diff.original.toString());
    assert.equal(left?.getText(), text, 'the left side does not show the checkpoint');
  });

  it('HK-48: Show Current File opens the source from a history document of a plain agent checkpoint the sweep moved, without reopening it', async () => {
    await sweptDocument(`agent ${id}: show source\n`);

    await commands.executeCommand(COMMANDS.showCurrent);

    await waitForActiveEditor(Uri.file(source));
    assert.equal(window.activeTextEditor?.document.getText(), readFileSync(source, 'utf8'));
  });

  it('HK-48: Compare with Current opens no diff from a history document whose name the archive now holds with other bytes', async () => {
    const { document } = await replacedInArchive(`agent ${id}: first\n`, `user ${id}: other bytes\n`);

    await commands.executeCommand(COMMANDS.compareToCurrent);
    await env.hooks.idle();

    assert.equal(activeDiff(), undefined, `a diff opened: ${JSON.stringify(activeDiff()?.label)}`);
    assert.equal(window.activeTextEditor?.document, document, 'the history document is no longer the active editor');
  });

  // The old plain path is taken again after the sweep, before the open document is served again: the command stands for
  // the bytes the document shows, which the archive holds, and never for the newcomer at that path.
  it('HK-48: Compare with Current diffs the moved checkpoint, not the new version at its old path, from a history document opened before the sweep', async () => {
    const text = `agent ${id}: swept\n`;
    const { versionPath, document } = await sweptDocument(text);
    // The sweep took the folder away with its last plain file.
    mkdirSync(dirname(versionPath), { recursive: true });
    writeFileSync(versionPath, `user ${id}: a new version at the old name\n`);
    track(versionPath);
    assert.ok(await env.store.versionAt(versionPath), `setup: the store has no version at ${versionPath} again`);
    assert.equal(document.getText(), text, 'setup: the open document was read again');

    await commands.executeCommand(COMMANDS.compareToCurrent);
    const diff = await waitForDiff();

    assert.equal(diff.modified.fsPath, Uri.file(source).fsPath, 'the right side is not the source file');
    const left = workspace.textDocuments.find((candidate) => candidate.uri.toString() === diff.original.toString());
    assert.equal(left?.getText(), text, 'the left side is not the checkpoint the document shows');
  });

  it('HK-48: Show Current File opens nothing from a history document whose name the archive now holds with other bytes', async () => {
    const { document } = await replacedInArchive(`agent ${id}: first\n`, `user ${id}: other bytes\n`);

    await commands.executeCommand(COMMANDS.showCurrent);
    await env.hooks.idle();

    assert.equal(window.activeTextEditor?.document, document, `the active editor moved to ${String(window.activeTextEditor?.document.uri.toString())}`);
  });
});
