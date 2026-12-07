// The sweep of agent checkpoints in a real window: a checkpoint an agent writes as plain files (sidecar with
// `"source": "agent"` first, then the version, as the agents guide's Rule 10 says) shows in the History view at once,
// moves into its month's archive once both files were quiet for 2 s, and still shows from there without a refresh. Other
// plain versions, and every plain version while `storage.archive` is `off`, stay plain. A checkpoint whose name the
// archive holds with other bytes stays plain, with a warning. A `historykeeper:` document of a swept checkpoint keeps
// its text. The scene is a folder mode storage root in a temp folder, which every VS Code build watches.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Range, window, workspace, WorkspaceEdit, type TextDocument } from 'vscode';
import { TREE_ITEM_CONTEXT } from '../../../src/constants';
import { historyUri } from '../../../src/shared/historyUri';
import { cleanupTree, freshSource, saveAt, setUpTree, showFile, versionPaths, versionRows, waitForRows, type TreeEnv } from '../tree/helpers';
import type { RowSnapshot } from '../../../src/tree/testHooks';
import { archivedAt, archiveReader, assertArchived, entryNamesIn, logMark, storeLogLinesSince } from './archiveHelpers';
import { delay, folderRoot, tempDir, timestampOf, track, unique, untilWatched, useFolderMode, usePlainFiles, waitFor, wholeSecond } from './helpers';
import { allGone, archivedPathOf, dateFiles, sidecarOf, writeAgentCheckpoint, writePlainVersion } from './intakeHelpers';

const NOTE = 'Before splitting parse()';
/** Longer than the sweep's quiet time of 2 s, with room for the watcher: the wait of "nothing happens" checks. */
const PAST_QUIET_MS = 3000;

describe('storage: the sweep of agent checkpoints', function () {
  // Up to 5 s for the watcher to start, then up to 10 s for each row.
  this.timeout(40000);
  let env: TreeEnv;
  let id: string;
  /** alpha's storage root in the temp storage folder. */
  let root: string;
  /** The test's source file in alpha/src, with one archived version that made the root. */
  let source: string;

  beforeEach(async () => {
    env = await setUpTree();
    id = unique();
    await useFolderMode(env.store, tempDir('sweep'));
    source = freshSource(env.alpha.root, 'sweep');
    // The first version makes the storage root, so its watcher has something to watch.
    await saveAt(env, source, wholeSecond(120));
    root = folderRoot(env.store.target.folder, env.alpha);
    await untilWatched(env.store, root);
  });
  afterEach(cleanupTree);

  /** The plain path of a version of the test's source at `time` in alpha's root. */
  const plainPathAt = (time: number): string => join(root, 'src', `${basename(source, '.ts')}_${timestampOf(time)}.ts`);

  /** Whether `rows` show the agent's checkpoint at `versionPath`, with its kind, note and agent mark. */
  const showsCheckpointAt =
    (versionPath: string) =>
    (rows: readonly RowSnapshot[]): boolean =>
      versionRows(rows).some(
        (row) =>
          row.node.version.versionPath === versionPath &&
          row.node.version.kind === 'checkpoint' &&
          row.node.version.note === NOTE &&
          row.item.contextValue === TREE_ITEM_CONTEXT.versionAgent,
      );

  it('shows an agent checkpoint written as plain files under Current File before the sweep', async () => {
    await showFile(env.tree, source);
    const versionPath = plainPathAt(wholeSecond());
    const written = writeAgentCheckpoint(versionPath, `agent ${id} ✓\n`, NOTE);
    written.forEach((path) => track(path));
    // Dated a few seconds ahead, so the files stay busy for the sweep that much longer and the plain row can be seen.
    dateFiles(written, 3);

    await waitForRows(env.tree, showsCheckpointAt(versionPath), `the plain checkpoint ${versionPath}`, 10000);
  });

  it("moves an agent checkpoint written as plain files into its month's archive once both files were quiet for 2 s, and shows it from there without a refresh", async () => {
    await showFile(env.tree, source);
    const versionPath = plainPathAt(wholeSecond());
    const text = `agent ${id} ✓\n`;
    const written = writeAgentCheckpoint(versionPath, text, NOTE);
    written.forEach((path) => track(path));
    const archived = archivedPathOf(root, versionPath);

    await waitForRows(
      env.tree,
      (rows) => showsCheckpointAt(archived)(rows) && !versionPaths(rows).includes(versionPath),
      `the checkpoint at ${archived} and no row at its plain path`,
      15000,
    );

    assert.ok(allGone(written), `the plain files are still there: ${written.filter((path) => existsSync(path)).join(', ')}`);
    const archive = archivedAt(archived);
    assert.ok(archive, `no month's archive at ${archived}`);
    assert.deepEqual(
      (await entryNamesIn(archive.archivePath)).filter((name) => name.startsWith(archive.entryName)),
      [archive.entryName, `${archive.entryName}.meta.json`],
    );
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(archive.archivePath, archive.entryName)), text);
  });

  /**
   * Waits until the store lists `versionPath`, dates `written` 10 s back so they count as quiet, runs a sweep over every
   * root, then waits past the quiet time for a sweep the watcher timed.
   */
  async function quietAndSwept(versionPath: string, written: readonly string[]): Promise<void> {
    await waitFor(async () => (await env.store.listVersions(source)).some((version) => version.versionPath === versionPath), 5000, `${versionPath} to be listed`);
    dateFiles(written, -10);
    await env.store.sweep();
    await delay(PAST_QUIET_MS);
  }

  it('leaves a plain version whose sidecar has no agent source plain after both files were quiet', async () => {
    const versionPath = plainPathAt(wholeSecond(10));
    const written = writePlainVersion(versionPath, `the user's ${id}\n`, { kind: 'checkpoint', note: 'Mine' });
    written.forEach((path) => track(path));

    await quietAndSwept(versionPath, written);

    assert.ok(written.every((path) => existsSync(path)), `the plain files left: ${written.filter((path) => !existsSync(path)).join(', ')}`);
    assert.ok(
      (await env.store.listVersions(source)).some((version) => version.versionPath === versionPath),
      `${versionPath} is no longer listed at its plain path`,
    );
  });

  it('leaves a plain version without a sidecar plain after it was quiet', async () => {
    const versionPath = plainPathAt(wholeSecond(10));
    const written = writePlainVersion(versionPath, `no sidecar ${id}\n`);
    written.forEach((path) => track(path));

    await quietAndSwept(versionPath, written);

    assert.ok(existsSync(versionPath), `${versionPath} left its plain place`);
  });

  it('leaves an agent checkpoint written as plain files plain while storage.archive is off', async () => {
    await usePlainFiles();
    const versionPath = plainPathAt(wholeSecond());
    const written = writeAgentCheckpoint(versionPath, `agent ${id}\n`, NOTE);
    written.forEach((path) => track(path));

    await quietAndSwept(versionPath, written);

    assert.ok(written.every((path) => existsSync(path)), `the plain files left: ${written.filter((path) => !existsSync(path)).join(', ')}`);
  });

  it('keeps an agent checkpoint plain, listed next to the archived version, and names it in a warning when the archive holds its name with other bytes', async () => {
    const time = wholeSecond(30);
    const inArchive = await saveAt(env, source, time, { content: new TextEncoder().encode(`archived ${id}\n`) });
    const { archivePath, entryName } = assertArchived(inArchive, 'setup: the version saved through the store');
    const versionPath = plainPathAt(time);
    const mark = logMark(env.api);
    const written = writeAgentCheckpoint(versionPath, `agent ${id}, other bytes\n`, NOTE);
    written.forEach((path) => track(path));

    await quietAndSwept(versionPath, written);

    const named = storeLogLinesSince(env.api, mark).filter((line) => line.includes(basename(versionPath)));
    assert.ok(named.length > 0, `no log line names ${basename(versionPath)}`);
    assert.equal(readFileSync(versionPath, 'utf8'), `agent ${id}, other bytes\n`, 'the plain checkpoint changed or left');
    assert.ok(existsSync(sidecarOf(versionPath)), 'the sidecar of the plain checkpoint left');
    assert.equal(new TextDecoder().decode(await archiveReader().readEntry(archivePath, entryName)), `archived ${id}\n`, 'the archived version changed');
    assert.deepEqual(
      (await env.store.listVersions(source)).filter((version) => version.timestamp === inArchive.timestamp).map((version) => version.versionPath).sort(),
      [inArchive.versionPath, versionPath].sort(),
    );
  });
});

describe('storage: a history document of a swept agent checkpoint', function () {
  this.timeout(40000);
  let env: TreeEnv;
  let id: string;
  let root: string;
  let source: string;

  beforeEach(async () => {
    env = await setUpTree();
    id = unique();
    await useFolderMode(env.store, tempDir('sweep-document'));
    source = freshSource(env.alpha.root, 'sweep-document');
    await saveAt(env, source, wholeSecond(120));
    root = folderRoot(env.store.target.folder, env.alpha);
    await untilWatched(env.store, root);
  });
  afterEach(cleanupTree);

  /** Writes an agent's checkpoint holding `text` as plain files and waits until the sweep moved it. Returns its plain path. */
  async function sweptCheckpoint(text: string, beforeSweep?: (versionPath: string) => Promise<void>): Promise<string> {
    const versionPath = join(root, 'src', `${basename(source, '.ts')}_${timestampOf(wholeSecond())}.ts`);
    const written = writeAgentCheckpoint(versionPath, text, NOTE);
    written.forEach((path) => track(path));
    await beforeSweep?.(versionPath);
    await waitFor(() => allGone(written), 15000, `the sweep to move ${versionPath} into the archive`);
    return versionPath;
  }

  it('opens a historykeeper: document of a plain agent checkpoint the sweep moved with the text it had, as an editor restored after a reload does', async () => {
    const text = `agent ${id}: café ✓\n`;
    const versionPath = await sweptCheckpoint(text);

    const document = await workspace.openTextDocument(historyUri(versionPath));

    assert.equal(document.getText(), text);
  });

  it('shows the same text in an open historykeeper: document of a plain agent checkpoint when it is read again after the sweep moved it', async () => {
    const text = `agent ${id}: read again ✓\n`;
    let opened: TextDocument | undefined;
    await sweptCheckpoint(text, async (versionPath) => {
      opened = await workspace.openTextDocument(historyUri(versionPath));
      await window.showTextDocument(opened);
    });
    const document = opened;
    assert.ok(document, 'setup: the document was not opened');
    assert.equal(document.getText(), text, 'setup: the document did not show the plain checkpoint');
    // Scribbles over the copy in memory, which an extension's edit can change: only a new read brings the text back.
    const edit = new WorkspaceEdit();
    edit.replace(document.uri, new Range(document.positionAt(0), document.positionAt(document.getText().length)), 'scribbled\n');
    await Promise.resolve(workspace.applyEdit(edit)).catch(() => false);
    assert.equal(document.getText(), 'scribbled\n', "setup: the edit didn't reach the document, so a new read can't be seen");

    // A change without source paths makes every open history document read its version again.
    await env.store.applyStorageSettings(false);

    await waitFor(() => document.getText() === text, 5000, `the document to show ${JSON.stringify(text)} again, it shows ${JSON.stringify(document.getText())}`);
  });
});
