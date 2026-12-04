// The filter commands: All, Specific File, Deleted Files and back to Current File, the filter the view keeps, its
// context key and its description.
import * as assert from 'node:assert/strict';
import { basename, join, sep } from 'node:path';
import { COMMANDS } from '../../../src/constants';
import { tempDir, unique, useFolderMode, wholeSecond } from '../storage/helpers';
import {
  answerPattern,
  cleanupTree,
  fileRows,
  flatRows,
  freshSource,
  isProjectRow,
  localTime,
  rootRows,
  runFilter,
  saveAt,
  setUpTree,
  showFile,
  versionRows,
  waitForRows,
  type TreeEnv,
} from './helpers';

describe('tree: filters', function () {
  this.timeout(30000);
  let env: TreeEnv;
  const mainTs = (): string => join(env.alpha.root, 'src', 'main.ts');
  const oldTs = (): string => join(env.alpha.root, 'src', 'old.ts');

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  /** The source paths of every file row. */
  function fileSources(rows: Parameters<typeof fileRows>[0]): string[] {
    return fileRows(rows).map((row) => row.node.sourcePath);
  }

  describe('All', () => {
    it('leads with a row for alpha and one for beta, in workspace order, in a multi-root window', async () => {
      const { tree } = env;
      await saveAt(env, freshSource(env.beta.root, 'all-beta'), localTime(2026, 11, 22, 8));
      await runFilter(tree, COMMANDS.filterAll);

      const roots = rootRows(await tree.rows());
      assert.ok(roots.every(isProjectRow), 'every root is a project row');
      assert.deepEqual(
        roots.filter(isProjectRow).map((row) => row.node.project.name),
        ['alpha', 'beta'],
      );
    });

    it('leaves out a project row for a project without history', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);

      const roots = rootRows(await tree.rows());
      assert.deepEqual(
        roots.filter(isProjectRow).map((row) => row.node.project.name),
        ['alpha'],
      );
    });

    it("lists alpha's files with history, deleted ones too, under alpha's row", async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);

      const alphaRow = rootRows(await tree.rows())
        .filter(isProjectRow)
        .find((row) => row.node.project.name === 'alpha');
      assert.ok(alphaRow, 'no alpha row');
      const sources = fileSources([alphaRow]);
      assert.ok(sources.includes(mainTs()), 'src/main.ts is missing');
      assert.ok(sources.includes(oldTs()), 'the deleted src/old.ts is missing');
    });

    it('never lists a file outside every project', async () => {
      const { tree } = env;
      const notes = join(env.outside, 'notes.txt');
      await saveAt(env, notes, localTime(2026, 11, 22, 8));
      await runFilter(tree, COMMANDS.filterAll);

      const rows = await tree.rows();
      const outsidePrefix = env.outside + sep;
      assert.ok(!fileSources(rows).some((path) => path.startsWith(outsidePrefix)), 'a file row of outside/ is listed');
      assert.ok(!versionRows(rows).some((row) => row.node.version.sourcePath.startsWith(outsidePrefix)), 'a version row of outside/ is listed');
    });

    it('keeps All as the filter, sets the filter context key and describes the view as All files', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);

      assert.deepEqual(tree.filter(), { kind: 'all' });
      assert.equal(tree.state().filter, 'all');
      assert.equal(tree.state().description, 'All files');
    });
  });

  describe('Specific File', () => {
    it('with the glob *.ts shows only TypeScript files', async () => {
      const { tree } = env;
      answerPattern(tree, '*.ts');
      await runFilter(tree, COMMANDS.filterSpecificFile);

      const sources = fileSources(await tree.rows());
      assert.ok(sources.includes(mainTs()), 'src/main.ts is missing');
      assert.ok(sources.includes(oldTs()), 'src/old.ts is missing');
      assert.deepEqual(
        sources.filter((path) => !path.endsWith('.ts')).map((path) => basename(path)),
        [],
      );
    });

    it('with plain text matches the path relative to its project, ignoring case', async () => {
      const { tree } = env;
      answerPattern(tree, 'MAIN');
      await runFilter(tree, COMMANDS.filterSpecificFile);

      assert.deepEqual(fileSources(await tree.rows()), [mainTs()]);
    });

    it('keeps the pattern as the filter, sets the filter context key and describes the view by the pattern', async () => {
      const { tree } = env;
      answerPattern(tree, '*.ts');
      await runFilter(tree, COMMANDS.filterSpecificFile);

      assert.deepEqual(tree.filter(), { kind: 'specificFile', pattern: '*.ts' });
      assert.equal(tree.state().filter, 'specificFile');
      assert.equal(tree.state().description, 'Files matching *.ts');
    });

    it('shows no rows and sets treeEmpty true when no file matches', async () => {
      const { tree } = env;
      answerPattern(tree, `hk-no-such-file-${unique()}`);
      await runFilter(tree, COMMANDS.filterSpecificFile);

      assert.deepEqual(await tree.rows(), []);
      assert.equal(tree.state().treeEmpty, true);
    });

    it('starts the prompt from the pattern in use', async () => {
      const { tree } = env;
      answerPattern(tree, '*.ts');
      await runFilter(tree, COMMANDS.filterSpecificFile);
      const asked = answerPattern(tree, '*.md');
      await runFilter(tree, COMMANDS.filterSpecificFile);

      assert.deepEqual(asked, ['*.ts']);
      assert.deepEqual(tree.filter(), { kind: 'specificFile', pattern: '*.md' });
    });

    it('keeps the previous filter when the prompt is cancelled', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterAll);
      const asked = answerPattern(tree, undefined);
      await runFilter(tree, COMMANDS.filterSpecificFile);

      assert.equal(asked.length, 1, 'the prompt was not shown');
      assert.deepEqual(tree.filter(), { kind: 'all' });
      assert.equal(tree.state().filter, 'all');
    });
  });

  describe('Deleted Files', () => {
    it('shows src/old.ts, which is gone from disk, and not src/main.ts', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterDeletedFiles);

      const files = fileRows(await tree.rows());
      const old = files.find((row) => row.node.sourcePath === oldTs());
      assert.ok(old, 'src/old.ts is missing');
      assert.equal(old.node.deleted, true);
      assert.ok(!files.some((row) => row.node.sourcePath === mainTs()), 'src/main.ts is listed');
    });

    it('keeps Deleted Files as the filter, sets the filter context key and describes the view as Deleted files', async () => {
      const { tree } = env;
      await runFilter(tree, COMMANDS.filterDeletedFiles);

      assert.deepEqual(tree.filter(), { kind: 'deletedFiles' });
      assert.equal(tree.state().filter, 'deletedFiles');
      assert.equal(tree.state().description, 'Deleted files');
    });

    it('shows no rows and sets treeEmpty true when no file with history is deleted', async () => {
      const { tree } = env;
      // A fresh storage folder holds no fixture history, so the only file with history is this one, which exists.
      await useFolderMode(env.store, tempDir('tree-no-deleted'));
      const source = freshSource(env.alpha.root, 'not-deleted');
      await saveAt(env, source, wholeSecond(60));
      await runFilter(tree, COMMANDS.filterAll);
      await waitForRows(
        tree,
        (rows) => {
          const sources = fileSources(rows);
          return sources.includes(source) && !sources.includes(oldTs());
        },
        'setup: All to list the saved file and no fixture history after the switch to the fresh storage folder',
      );

      await runFilter(tree, COMMANDS.filterDeletedFiles);

      assert.deepEqual(await tree.rows(), []);
      assert.equal(tree.state().treeEmpty, true);
    });
  });

  describe('Current File', () => {
    it('goes back to the active file after another filter', async () => {
      const { tree } = env;
      await showFile(tree, mainTs());
      await runFilter(tree, COMMANDS.filterAll);
      await runFilter(tree, COMMANDS.filterCurrentFile);

      assert.deepEqual(tree.filter(), { kind: 'currentFile' });
      assert.equal(tree.state().filter, 'currentFile');
      assert.equal(tree.state().description, 'main.ts');
      const rows = await tree.rows();
      assert.equal(fileRows(rows).length, 0, 'Current File has no file rows');
      assert.ok(
        flatRows(rows).length > 0 && versionRows(rows).every((row) => row.node.version.sourcePath === mainTs()),
        'Current File does not show only src/main.ts',
      );
    });
  });
});
