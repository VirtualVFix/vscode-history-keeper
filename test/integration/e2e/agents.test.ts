// End to end, the agent scenarios of the plan: a coding agent works with the history as plain files, with Node's fs
// here standing in for its shell. It writes a checkpoint into the history folder, edits a source file on disk, and
// finds a deleted file by its version files and recreates it. The checks are what the user then sees in the History
// view and on disk.
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { COMMANDS, TREE_ITEM_CONTEXT } from '../../../src/constants';
import { META_SUFFIX, PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { Cleanup, closeAllEditors, editAndSave, sleep } from '../hooks/helpers';
import { wholeSecond } from '../storage/helpers';
import { archivedPathOf } from '../storage/intakeHelpers';
import { descriptionText, fileRows, runFilter, showFile, tooltipText, versionRows, type TreeEnv, type VersionRow } from '../tree/helpers';
import { cleanupE2e, freshFile, setUpE2e } from './helpers';
import { classicName, localTimestamp, untilStoreWatches, writeByRename, writeClassicVersion, writeUntilSeen } from './steps';

/** A source file an agent found to be gone, with the newest of its version files. */
interface DeletedSource {
  readonly sourcePath: string;
  readonly newestVersion: string;
  readonly newestTimestamp: string;
}

/**
 * What an agent does to find deleted files: walks the history folder of `projectRoot`, reads each version name as
 * `<name>_<yyyyMMddHHmmss><ext>`, skips sidecars, and keeps the sources that no longer exist with their newest version.
 */
function findDeletedSources(projectRoot: string): DeletedSource[] {
  const historyRoot = join(projectRoot, PROJECT_HISTORY_FOLDER);
  const newest = new Map<string, { version: string; timestamp: string }>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const match = /^(.+)_(\d{14})(.*)$/.exec(entry.name);
      if (entry.name.endsWith(META_SUFFIX) || match === null) {
        continue;
      }
      const [, name = '', timestamp = '', ext = ''] = match;
      const sourcePath = join(projectRoot, relative(historyRoot, dir), `${name}${ext}`);
      const known = newest.get(sourcePath);
      if (known === undefined || known.timestamp < timestamp) {
        newest.set(sourcePath, { version: full, timestamp });
      }
    }
  };
  walk(historyRoot);
  return [...newest]
    .filter(([sourcePath]) => !existsSync(sourcePath))
    .map(([sourcePath, { version, timestamp }]) => ({ sourcePath, newestVersion: version, newestTimestamp: timestamp }));
}

describe('e2e: agent scenarios', function () {
  // Up to 15 s for the watcher to start, then up to 20 s for a row: on VS Code 1.81 the native watcher can restart.
  this.timeout(60000);
  const cleanup = new Cleanup();
  let env: TreeEnv | undefined;

  afterEach(async () => {
    await cleanupE2e(env, cleanup);
    env = undefined;
  });

  const historySrc = (e: TreeEnv): string => join(e.alpha.root, PROJECT_HISTORY_FOLDER, 'src');

  describe('a checkpoint before a risky edit', () => {
    const note = 'Before splitting parse()';

    it("shows a checkpoint the agent wrote into alpha/.history under Current File without a refresh, with its kind, note and agent mark", async () => {
      env = await setUpE2e();
      const source = freshFile(env.alpha.root, 'agent-checkpoint', '.ts', 'export const parse = 1;\n');
      await showFile(env.tree, source);
      await untilStoreWatches(env.store, join(env.alpha.root, PROJECT_HISTORY_FOLDER));
      const versionPath = join(historySrc(env), classicName(source, localTimestamp(wholeSecond())));
      // Once both files are quiet for 2 s the sweep moves the checkpoint into the month's archive, so the row shows it at
      // its plain path or at its path in the archive.
      const shownAt = [versionPath, archivedPathOf(join(env.alpha.root, PROJECT_HISTORY_FOLDER), versionPath)];
      const isCheckpointRow = (row: VersionRow): boolean => shownAt.includes(row.node.version.versionPath) && row.node.version.kind === 'checkpoint';

      // The sidecar first, then the version, each by temp name and rename, so the version never shows without its kind.
      await writeUntilSeen(
        `the agent's checkpoint ${versionPath} in the History view`,
        () => {
          writeByRename(`${versionPath}${META_SUFFIX}`, JSON.stringify({ kind: 'checkpoint', note, source: 'agent' }));
          writeByRename(versionPath, readFileSync(source));
        },
        async () => versionRows(await env?.tree.rows() ?? []).some(isCheckpointRow),
      );

      const rows = await env.tree.rows();
      const row = versionRows(rows).find(isCheckpointRow);
      assert.ok(row);
      assert.equal(row.node.version.note, note);
      assert.equal(row.node.version.source, 'agent');
      assert.equal(descriptionText(row.item), note);
      assert.equal(row.item.contextValue, TREE_ITEM_CONTEXT.versionAgent);
      assert.match(tooltipText(row.item), /agent/i);
    });
  });

  describe('its own edits get history', () => {
    it('keeps a disk version holding the text the agent wrote to a file with history, shown in the History view', async () => {
      env = await setUpE2e({ captureExternalChanges: 'tracked' });
      const source = freshFile(env.alpha.root, 'agent-edit', '.ts', 'written by the user\n');
      // History from an earlier session, so the file is tracked without a save in this window.
      writeClassicVersion(historySrc(env), source, Date.now() - 3_600_000, 'written by the user\n');
      await showFile(env.tree, source);

      // Read through the store: the disk version goes into the month's archive.
      const { store, tree } = env;
      const isAgentDiskRow = async (row: VersionRow): Promise<boolean> =>
        row.node.version.kind === 'disk' && new TextDecoder().decode(await store.readVersion(row.node.version)) === 'written by the agent\n';
      const someAgentDiskRow = async (): Promise<boolean> => {
        for (const row of versionRows(await tree.rows())) {
          if (await isAgentDiskRow(row)) {
            return true;
          }
        }
        return false;
      };

      // A second write of the same bytes after a missed event adds no second version: it equals the newest one.
      await writeUntilSeen('a disk version row holding the text the agent wrote', () => writeByRename(source, 'written by the agent\n'), someAgentDiskRow);

      const rows = await env.tree.rows();
      assert.equal(versionRows(rows).filter((row) => row.node.version.kind === 'disk').length, 1, 'expected one disk version');
    });
  });

  // The agent here reads version files with plain file tools, so these saves stay plain files (`storage.archive` off).
  describe('bringing back a deleted file', () => {
    const PLAIN: Readonly<Record<string, unknown>> = { 'storage.archive': 'off' };

    /** A file saved twice in the editor, a second apart, then deleted on disk outside VS Code. Returns its newest version. */
    async function savedThenDeleted(e: TreeEnv): Promise<{ source: string; newest: string }> {
      const source = freshFile(e.alpha.root, 'agent-deleted', '.ts', 'on disk\n');
      await editAndSave(e.hooks, source, 'first save\n');
      // A second later, so the second save gets its own timestamp.
      await sleep(1100);
      await editAndSave(e.hooks, source, 'second save\n');
      await closeAllEditors();
      const [newest] = await e.store.listVersions(source);
      assert.ok(newest, 'setup: the saves kept no version');
      unlinkSync(source);
      return { source, newest: newest.versionPath };
    }

    /** Whether the store lists `source` among alpha's files with history, and with which deleted flag. */
    async function listedAsDeleted(e: TreeEnv, source: string): Promise<boolean | undefined> {
      return (await e.store.listFiles(e.alpha)).find((file) => file.sourcePath === source)?.deleted;
    }

    it("finds by the agent's scan of version names the same newest version the extension lists for a deleted file", async () => {
      env = await setUpE2e(PLAIN);
      const { source, newest } = await savedThenDeleted(env);

      const found = findDeletedSources(env.alpha.root).find((candidate) => candidate.sourcePath === source);

      assert.ok(found, `the scan of alpha/.history did not find ${source}`);
      assert.equal(found.newestVersion, newest);
    });

    it('lists a file deleted outside VS Code as deleted, and as present again with the newest text after an agent recreates it', async () => {
      env = await setUpE2e(PLAIN);
      const { source, newest } = await savedThenDeleted(env);
      assert.equal(await listedAsDeleted(env, source), true, 'the store does not list the file as deleted');

      writeByRename(source, readFileSync(newest));

      assert.equal(await listedAsDeleted(env, source), false, 'the store still lists the recreated file as deleted');
      assert.equal(readFileSync(source, 'utf8'), 'second save\n');
    });

    it('drops the file the agent recreated from Deleted Files in the History view', async () => {
      env = await setUpE2e(PLAIN);
      const { source, newest } = await savedThenDeleted(env);
      await runFilter(env.tree, COMMANDS.filterDeletedFiles);
      const underDeleted = async (): Promise<boolean> => fileRows(await env?.tree.rows() ?? []).some((row) => row.node.sourcePath === source);
      // A delete the watcher missed is made again: the file comes back for a moment and goes.
      await writeUntilSeen(
        'the deleted file under Deleted Files',
        (attempt) => {
          if (attempt > 0) {
            writeFileSync(source, 'second save\n');
            unlinkSync(source);
          }
        },
        underDeleted,
      );

      await writeUntilSeen(
        'the recreated file to leave Deleted Files',
        () => writeByRename(source, readFileSync(newest)),
        async () => !(await underDeleted()),
      );
    });
  });
});
