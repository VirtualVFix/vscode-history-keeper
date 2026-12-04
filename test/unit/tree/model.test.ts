// The History view's layout for each filter: groups, files, versions, paging, projects, and the parent and child lookups.
import * as assert from 'node:assert/strict';
import { isFileTarget, isVersionTarget } from '../../../src/contracts';
import { buildTree, type CurrentFile, type ProjectFiles, type TreeInput, type TreeModel } from '../../../src/core/tree/model';
import { nodeId, type FileNode, type TreeNode, type VersionNode } from '../../../src/core/tree/nodes';
import type { FileHistory, ProjectInfo, TreeFilter } from '../../../src/model';
import { ALPHA, BETA, P, at, fileHistory, local, outline, stamp, versions, walk } from './helpers';

// December 2026: Mon 14, Tue 15, Wed 16, Thu 17.
/** Thursday 17 December 2026, 15:00. */
const NOW = local(2026, 12, 17, 15);
const FILE = '/p/src/main.ts';
const GAMMA: ProjectInfo = { name: 'gamma', root: '/w/gamma' };

const CURRENT_FILE: TreeFilter = { kind: 'currentFile' };
const ALL: TreeFilter = { kind: 'all' };
const DELETED: TreeFilter = { kind: 'deletedFiles' };

/** A build input with the defaults most tests share. */
function input(overrides: Partial<TreeInput> & { readonly filter: TreeFilter }): TreeInput {
  return { now: NOW, pageSize: 10, pages: new Map(), projects: [], ...overrides };
}

/** The current file `FILE` with versions at `times`. */
function current(times: readonly number[], deleted = false): CurrentFile {
  return { sourcePath: FILE, versions: versions(FILE, times), deleted };
}

/** Seven versions of `FILE`: three today, two yesterday, two earlier this week. Newest first. */
const SEVEN = [
  local(2026, 12, 17, 14),
  local(2026, 12, 17, 13),
  local(2026, 12, 17, 12),
  local(2026, 12, 16, 11),
  local(2026, 12, 16, 10),
  local(2026, 12, 15, 10),
  local(2026, 12, 14, 9),
];

/** `outline` lines for versions at `times`, at `depth`. */
function versionLines(times: readonly number[], depth: number): string[] {
  return times.map((time) => `${'  '.repeat(depth)}version ${stamp(time)}`);
}

/** The project rows of a single project `P` with four files, listed newest first like `store.listFiles`. */
function singleProject(): ProjectFiles {
  return {
    project: P,
    files: [
      fileHistory(P, 'src/a.ts', [local(2026, 12, 17, 14), local(2026, 12, 10, 10)]),
      fileHistory(P, 'c.ts', [local(2026, 12, 17, 10)]),
      fileHistory(P, 'lib/b.ts', [local(2026, 12, 16, 9)]),
      fileHistory(P, 'd.md', [local(2026, 11, 2, 10), local(2026, 10, 1, 10)]),
    ],
  };
}

/** Every node of `model` that `test` accepts. */
function nodesWhere<T extends TreeNode>(model: TreeModel, test: (node: TreeNode) => node is T): T[] {
  return walk(model)
    .map((entry) => entry.node)
    .filter(test);
}

describe('buildTree', () => {
  describe('Current File', () => {
    it('puts the versions in date groups, newest first, skipping empty groups', () => {
      const times = [local(2026, 12, 17, 14), local(2026, 12, 17, 9), local(2026, 12, 16, 10), local(2026, 11, 2, 10)];
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(times) }));
      assert.deepEqual(outline(model), [
        'group today',
        ...versionLines(times.slice(0, 2), 1),
        'group yesterday',
        ...versionLines(times.slice(2, 3), 1),
        'group older',
        ...versionLines(times.slice(3), 1),
      ]);
    });

    it('lists every non-empty group in the fixed order', () => {
      const times = [
        local(2026, 12, 17, 14),
        local(2026, 12, 16, 14),
        local(2026, 12, 15, 14),
        local(2026, 12, 3, 14),
        local(2026, 11, 3, 14),
      ];
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(times) }));
      assert.deepEqual(
        model.roots.map((node) => (node.kind === 'group' ? node.group : node.kind)),
        ['today', 'yesterday', 'thisWeek', 'thisMonth', 'older'],
      );
    });

    it('counts the versions under each group', () => {
      const times = [local(2026, 12, 17, 14), local(2026, 12, 17, 9), local(2026, 12, 16, 10)];
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(times) }));
      assert.deepEqual(
        model.roots.map((node) => model.children(node).length),
        [2, 1],
      );
    });

    it('gives its groups an empty scope', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current([local(2026, 12, 17, 14)]) }));
      const group = at(model.roots, 0);
      assert.ok(group.kind === 'group');
      assert.equal(group.scope, '');
    });

    it('carries each version in its row', () => {
      const file = current([local(2026, 12, 17, 14)]);
      const model = buildTree(input({ filter: CURRENT_FILE, current: file }));
      const row = at(model.children(at(model.roots, 0)), 0);
      assert.ok(row.kind === 'version');
      assert.deepEqual(row.version, at(file.versions, 0));
    });

    it('marks version rows of a deleted file as deleted', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current([local(2026, 12, 17, 14)], true) }));
      const row = at(model.children(at(model.roots, 0)), 0);
      assert.ok(row.kind === 'version');
      assert.equal(row.deleted, true);
    });

    it('marks version rows of an existing file as not deleted', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current([local(2026, 12, 17, 14)]) }));
      const row = at(model.children(at(model.roots, 0)), 0);
      assert.ok(row.kind === 'version');
      assert.equal(row.deleted, false);
    });

    it('shows the first page and a Show More root with the hidden count', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 3 }));
      assert.deepEqual(outline(model), ['group today', ...versionLines(SEVEN.slice(0, 3), 1), 'showMore 4']);
    });

    it('names the current file in its Show More row', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 3 }));
      const last = at(model.roots, model.roots.length - 1);
      assert.deepEqual(last, { kind: 'showMore', sourcePath: FILE, hidden: 4 });
    });

    it('shows one more page for each page Show More added', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 3, pages: new Map([[FILE, 1]]) }));
      assert.deepEqual(outline(model), [
        'group today',
        ...versionLines(SEVEN.slice(0, 3), 1),
        'group yesterday',
        ...versionLines(SEVEN.slice(3, 5), 1),
        'group thisWeek',
        ...versionLines(SEVEN.slice(5, 6), 1),
        'showMore 1',
      ]);
    });

    it('drops Show More once every version shows', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 3, pages: new Map([[FILE, 2]]) }));
      assert.ok(model.roots.every((node) => node.kind !== 'showMore'));
      assert.equal(walk(model).filter((entry) => entry.node.kind === 'version').length, 7);
    });

    it('has no Show More with exactly one page of versions', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 7 }));
      assert.ok(model.roots.every((node) => node.kind !== 'showMore'));
      assert.equal(walk(model).filter((entry) => entry.node.kind === 'version').length, 7);
    });

    it('ignores pages of other files', () => {
      const model = buildTree(
        input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 3, pages: new Map([['/p/src/other.ts', 5]]) }),
      );
      assert.deepEqual(outline(model), ['group today', ...versionLines(SEVEN.slice(0, 3), 1), 'showMore 4']);
    });

    it('shows only the paged versions in a group cut by paging', () => {
      // Page size 4: three today, one of the two from yesterday.
      const model = buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 4 }));
      assert.deepEqual(outline(model), [
        'group today',
        ...versionLines(SEVEN.slice(0, 3), 1),
        'group yesterday',
        ...versionLines(SEVEN.slice(3, 4), 1),
        'showMore 3',
      ]);
    });

    it('has no rows without a current file', () => {
      const model = buildTree(input({ filter: CURRENT_FILE }));
      assert.deepEqual(model.roots, []);
    });

    it('has no rows for a current file without versions', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, current: current([]) }));
      assert.deepEqual(model.roots, []);
    });

    it('ignores the projects', () => {
      const model = buildTree(input({ filter: CURRENT_FILE, projects: [singleProject()] }));
      assert.deepEqual(model.roots, []);
    });
  });

  describe('All with one project', () => {
    it('puts file rows in groups by their newest version, newest file first, with every version under each file', () => {
      const project = singleProject();
      const model = buildTree(input({ filter: ALL, projects: [project] }));
      assert.deepEqual(outline(model), [
        'group today',
        '  file /p/src/a.ts',
        ...versionLines([local(2026, 12, 17, 14), local(2026, 12, 10, 10)], 2),
        '  file /p/c.ts',
        ...versionLines([local(2026, 12, 17, 10)], 2),
        'group yesterday',
        '  file /p/lib/b.ts',
        ...versionLines([local(2026, 12, 16, 9)], 2),
        'group older',
        '  file /p/d.md',
        ...versionLines([local(2026, 11, 2, 10), local(2026, 10, 1, 10)], 2),
      ]);
    });

    it('counts the files under each group', () => {
      const model = buildTree(input({ filter: ALL, projects: [singleProject()] }));
      assert.deepEqual(
        model.roots.map((node) => model.children(node).length),
        [2, 1, 1],
      );
    });

    it('scopes its groups to the project root', () => {
      const model = buildTree(input({ filter: ALL, projects: [singleProject()] }));
      for (const root of model.roots) {
        assert.ok(root.kind === 'group');
        assert.equal(root.scope, P.root);
      }
    });

    it('fills file rows from the file history', () => {
      const file = fileHistory(P, 'src/a.ts', [local(2026, 12, 17, 14), local(2026, 12, 10, 10), local(2026, 12, 9, 10)], true);
      const model = buildTree(input({ filter: ALL, projects: [{ project: P, files: [file] }] }));
      const row = at(model.children(at(model.roots, 0)), 0);
      assert.deepEqual(row, { kind: 'file', sourcePath: file.sourcePath, deleted: true, project: P, versionCount: 3 });
    });

    it('keeps deleted files', () => {
      const files = [fileHistory(P, 'gone.ts', [local(2026, 12, 17, 14)], true), fileHistory(P, 'here.ts', [local(2026, 12, 17, 13)])];
      const model = buildTree(input({ filter: ALL, projects: [{ project: P, files }] }));
      assert.deepEqual(
        nodesWhere(model, (node): node is FileNode => node.kind === 'file').map((node) => node.sourcePath),
        ['/p/gone.ts', '/p/here.ts'],
      );
    });

    it('marks the version rows of a deleted file as deleted', () => {
      const files = [fileHistory(P, 'gone.ts', [local(2026, 12, 17, 14), local(2026, 12, 17, 13)], true)];
      const model = buildTree(input({ filter: ALL, projects: [{ project: P, files }] }));
      const rows = nodesWhere(model, (node): node is VersionNode => node.kind === 'version');
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.deleted));
    });

    it('marks the version rows of an existing file as not deleted', () => {
      const model = buildTree(input({ filter: ALL, projects: [singleProject()] }));
      const rows = nodesWhere(model, (node): node is VersionNode => node.kind === 'version');
      assert.ok(rows.length > 0);
      assert.ok(rows.every((row) => !row.deleted));
    });

    it('pages the versions of each file with Show More last under the file', () => {
      const file = fileHistory(P, 'src/main.ts', SEVEN);
      const model = buildTree(input({ filter: ALL, pageSize: 3, projects: [{ project: P, files: [file] }] }));
      assert.deepEqual(outline(model), ['group today', '  file /p/src/main.ts', ...versionLines(SEVEN.slice(0, 3), 2), '    showMore 4']);
    });

    it('names the file in its Show More row', () => {
      const file = fileHistory(P, 'src/main.ts', SEVEN);
      const model = buildTree(input({ filter: ALL, pageSize: 3, projects: [{ project: P, files: [file] }] }));
      const rows = model.children(at(model.children(at(model.roots, 0)), 0));
      assert.deepEqual(at(rows, rows.length - 1), { kind: 'showMore', sourcePath: FILE, hidden: 4 });
    });

    it('shows more versions of a file with pages, and keeps its version count', () => {
      const file = fileHistory(P, 'src/main.ts', SEVEN);
      const model = buildTree(input({ filter: ALL, pageSize: 3, pages: new Map([[FILE, 1]]), projects: [{ project: P, files: [file] }] }));
      assert.deepEqual(outline(model), ['group today', '  file /p/src/main.ts', ...versionLines(SEVEN.slice(0, 6), 2), '    showMore 1']);
      const row = at(model.children(at(model.roots, 0)), 0);
      assert.ok(row.kind === 'file');
      assert.equal(row.versionCount, 7);
    });

    it('pages each file on its own', () => {
      const main = fileHistory(P, 'src/main.ts', SEVEN);
      const other = fileHistory(P, 'src/other.ts', SEVEN.slice(0, 5).map((time) => time - 1000));
      const model = buildTree(
        input({ filter: ALL, pageSize: 3, pages: new Map([[FILE, 1]]), projects: [{ project: P, files: [main, other] }] }),
      );
      const files = model.children(at(model.roots, 0));
      const lastOf = (node: TreeNode): TreeNode => {
        const rows = model.children(node);
        return at(rows, rows.length - 1);
      };
      assert.deepEqual(lastOf(at(files, 0)), { kind: 'showMore', sourcePath: FILE, hidden: 1 });
      assert.deepEqual(lastOf(at(files, 1)), { kind: 'showMore', sourcePath: other.sourcePath, hidden: 2 });
    });

    it('has no Show More under a file with exactly one page of versions', () => {
      const file = fileHistory(P, 'src/main.ts', SEVEN.slice(0, 3));
      const model = buildTree(input({ filter: ALL, pageSize: 3, projects: [{ project: P, files: [file] }] }));
      assert.equal(walk(model).filter((entry) => entry.node.kind === 'showMore').length, 0);
    });

    it('has no rows for a project without files', () => {
      const model = buildTree(input({ filter: ALL, projects: [{ project: P, files: [] }] }));
      assert.deepEqual(model.roots, []);
    });

    it('has no rows without projects', () => {
      const model = buildTree(input({ filter: ALL }));
      assert.deepEqual(model.roots, []);
    });

    it('ignores the current file', () => {
      const model = buildTree(input({ filter: ALL, current: current(SEVEN) }));
      assert.deepEqual(model.roots, []);
    });
  });

  describe('All with several projects', () => {
    function threeProjects(): ProjectFiles[] {
      return [
        { project: BETA, files: [fileHistory(BETA, 'b.ts', [local(2026, 12, 16, 9)])] },
        { project: GAMMA, files: [] },
        { project: ALPHA, files: [fileHistory(ALPHA, 'a.ts', [local(2026, 12, 17, 9)])] },
      ];
    }

    it('leads with project rows in project order, leaving out projects without rows', () => {
      const model = buildTree(input({ filter: ALL, projects: threeProjects() }));
      assert.deepEqual(outline(model), [
        'project beta',
        '  group yesterday',
        '    file /w/beta/b.ts',
        ...versionLines([local(2026, 12, 16, 9)], 3),
        'project alpha',
        '  group today',
        '    file /w/alpha/a.ts',
        ...versionLines([local(2026, 12, 17, 9)], 3),
      ]);
    });

    it('scopes each group to its project root', () => {
      const model = buildTree(input({ filter: ALL, projects: threeProjects() }));
      const groupOf = (project: TreeNode): TreeNode => at(model.children(project), 0);
      const beta = groupOf(at(model.roots, 0));
      const alpha = groupOf(at(model.roots, 1));
      assert.ok(beta.kind === 'group' && alpha.kind === 'group');
      assert.equal(beta.scope, BETA.root);
      assert.equal(alpha.scope, ALPHA.root);
    });

    it('gives every row a unique id when two projects have the same group', () => {
      const projects: ProjectFiles[] = [
        { project: ALPHA, files: [fileHistory(ALPHA, 'a.ts', [local(2026, 12, 17, 9)])] },
        { project: BETA, files: [fileHistory(BETA, 'a.ts', [local(2026, 12, 17, 9)])] },
      ];
      const ids = walk(buildTree(input({ filter: ALL, projects }))).map((entry) => nodeId(entry.node));
      assert.equal(new Set(ids).size, ids.length, ids.join('\n'));
    });

    it('carries the project in its row', () => {
      const model = buildTree(input({ filter: ALL, projects: threeProjects() }));
      assert.deepEqual(at(model.roots, 0), { kind: 'project', project: BETA });
    });
  });

  describe('Specific File', () => {
    function mixedFiles(): ProjectFiles {
      return {
        project: P,
        files: [
          fileHistory(P, 'src/a.ts', [local(2026, 12, 17, 14)]),
          fileHistory(P, 'lib/b.js', [local(2026, 12, 17, 13)]),
          fileHistory(P, 'README.md', [local(2026, 12, 17, 12)]),
          fileHistory(P, 'src/core/c.ts', [local(2026, 12, 16, 12)]),
        ],
      };
    }

    function filesShown(model: TreeModel): string[] {
      return nodesWhere(model, (node): node is FileNode => node.kind === 'file').map((node) => node.sourcePath);
    }

    it('keeps the files a glob matches by base name', () => {
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: '*.ts' }, projects: [mixedFiles()] }));
      assert.deepEqual(filesShown(model), ['/p/src/a.ts', '/p/src/core/c.ts']);
    });

    it('keeps the files a glob with a folder matches', () => {
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: 'src/core/**' }, projects: [mixedFiles()] }));
      assert.deepEqual(filesShown(model), ['/p/src/core/c.ts']);
    });

    it('keeps the files plain text matches, ignoring case', () => {
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: 'readme' }, projects: [mixedFiles()] }));
      assert.deepEqual(filesShown(model), ['/p/README.md']);
    });

    it('matches the path relative to the project, not the absolute path', () => {
      const files = [fileHistory(ALPHA, 'alpha/x.js', [local(2026, 12, 17, 14)]), fileHistory(ALPHA, 'src/y.js', [local(2026, 12, 17, 13)])];
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: 'alpha' }, projects: [{ project: ALPHA, files }] }));
      assert.deepEqual(filesShown(model), ['/w/alpha/alpha/x.js']);
    });

    it('has no rows when nothing matches', () => {
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: '*.py' }, projects: [mixedFiles()] }));
      assert.deepEqual(model.roots, []);
    });

    it('has no rows for an empty pattern', () => {
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: '' }, projects: [mixedFiles()] }));
      assert.deepEqual(model.roots, []);
    });

    it('leaves out a project with no matching file', () => {
      const projects: ProjectFiles[] = [
        { project: ALPHA, files: [fileHistory(ALPHA, 'a.ts', [local(2026, 12, 17, 9)])] },
        { project: BETA, files: [fileHistory(BETA, 'b.md', [local(2026, 12, 17, 9)])] },
        { project: GAMMA, files: [fileHistory(GAMMA, 'g.ts', [local(2026, 12, 17, 8)])] },
      ];
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: '*.ts' }, projects }));
      assert.deepEqual(
        model.roots.map((node) => (node.kind === 'project' ? node.project.name : node.kind)),
        ['alpha', 'gamma'],
      );
    });

    it('recounts the groups after filtering', () => {
      const model = buildTree(input({ filter: { kind: 'specificFile', pattern: '*.ts' }, projects: [mixedFiles()] }));
      assert.deepEqual(
        model.roots.map((node) => (node.kind === 'group' ? `${node.group} ${model.children(node).length}` : node.kind)),
        ['today 1', 'yesterday 1'],
      );
    });
  });

  describe('Deleted Files', () => {
    function someDeleted(): ProjectFiles {
      return {
        project: P,
        files: [
          fileHistory(P, 'here.ts', [local(2026, 12, 17, 14)]),
          fileHistory(P, 'gone.ts', [local(2026, 12, 17, 13)], true),
          fileHistory(P, 'old/gone.md', [local(2026, 11, 3, 13)], true),
        ],
      };
    }

    it('keeps only deleted files', () => {
      const model = buildTree(input({ filter: DELETED, projects: [someDeleted()] }));
      assert.deepEqual(outline(model), [
        'group today',
        '  file /p/gone.ts',
        ...versionLines([local(2026, 12, 17, 13)], 2),
        'group older',
        '  file /p/old/gone.md',
        ...versionLines([local(2026, 11, 3, 13)], 2),
      ]);
    });

    it('marks its file and version rows as deleted', () => {
      const model = buildTree(input({ filter: DELETED, projects: [someDeleted()] }));
      for (const { node } of walk(model)) {
        if (node.kind === 'file' || node.kind === 'version') {
          assert.equal(node.deleted, true, node.kind);
        }
      }
    });

    it('has no rows when no file is deleted', () => {
      const files: FileHistory[] = [fileHistory(P, 'here.ts', [local(2026, 12, 17, 14)])];
      const model = buildTree(input({ filter: DELETED, projects: [{ project: P, files }] }));
      assert.deepEqual(model.roots, []);
    });

    it('leaves out a project without deleted files', () => {
      const projects: ProjectFiles[] = [
        { project: ALPHA, files: [fileHistory(ALPHA, 'a.ts', [local(2026, 12, 17, 9)])] },
        { project: BETA, files: [fileHistory(BETA, 'b.ts', [local(2026, 12, 17, 9)], true)] },
      ];
      const model = buildTree(input({ filter: DELETED, projects }));
      assert.deepEqual(
        model.roots.map((node) => (node.kind === 'project' ? node.project.name : node.kind)),
        ['beta'],
      );
    });
  });

  describe('lookups', () => {
    /** A Current File tree with Show More, and an All tree over two projects with paging. */
    function sampleModels(): { readonly name: string; readonly model: TreeModel }[] {
      const projects: ProjectFiles[] = [
        {
          project: ALPHA,
          files: [fileHistory(ALPHA, 'src/main.ts', SEVEN), fileHistory(ALPHA, 'old.ts', [local(2026, 10, 3, 9)], true)],
        },
        { project: BETA, files: [fileHistory(BETA, 'b.ts', [local(2026, 12, 16, 9), local(2026, 12, 1, 9)])] },
      ];
      return [
        { name: 'Current File', model: buildTree(input({ filter: CURRENT_FILE, current: current(SEVEN), pageSize: 3 })) },
        { name: 'All', model: buildTree(input({ filter: ALL, pageSize: 3, projects })) },
        { name: 'All, one project', model: buildTree(input({ filter: ALL, pageSize: 3, projects: [singleProject()] })) },
      ];
    }

    it('gives every row its parent object, and roots none', () => {
      for (const { name, model } of sampleModels()) {
        for (const { node, parent } of walk(model)) {
          assert.equal(model.parent(node), parent, `${name}: ${nodeId(node)}`);
        }
      }
    });

    it('lists each row among the children of its parent', () => {
      for (const { name, model } of sampleModels()) {
        for (const { node, parent } of walk(model)) {
          const siblings = parent === undefined ? model.roots : model.children(parent);
          assert.ok(siblings.includes(node), `${name}: ${nodeId(node)}`);
        }
      }
    });

    it('finds the parent of a structurally equal copy of a row', () => {
      for (const { name, model } of sampleModels()) {
        for (const { node, parent } of walk(model)) {
          assert.deepEqual(model.parent(structuredClone(node)), parent, `${name}: ${nodeId(node)}`);
        }
      }
    });

    it('finds the children of a structurally equal copy of a row', () => {
      for (const { name, model } of sampleModels()) {
        for (const { node } of walk(model)) {
          assert.deepEqual(model.children(structuredClone(node)), model.children(node), `${name}: ${nodeId(node)}`);
        }
      }
    });

    it('gives version and Show More rows no children', () => {
      for (const { name, model } of sampleModels()) {
        for (const { node } of walk(model)) {
          if (node.kind === 'version' || node.kind === 'showMore') {
            assert.deepEqual(model.children(node), [], `${name}: ${nodeId(node)}`);
          }
        }
      }
    });

    it('gives an unknown row no children and no parent', () => {
      const model = buildTree(input({ filter: ALL, projects: [singleProject()] }));
      const stranger: TreeNode = { kind: 'file', sourcePath: '/elsewhere/x.ts', deleted: false, project: P, versionCount: 1 };
      assert.deepEqual(model.children(stranger), []);
      assert.equal(model.parent(stranger), undefined);
    });

    it('gives a row of an empty tree no children and no parent', () => {
      const model = buildTree(input({ filter: CURRENT_FILE }));
      const group: TreeNode = { kind: 'group', group: 'today', scope: '' };
      assert.deepEqual(model.children(group), []);
      assert.equal(model.parent(group), undefined);
    });

    it('gives every row a unique id', () => {
      for (const { name, model } of sampleModels()) {
        const ids = walk(model).map((entry) => nodeId(entry.node));
        assert.equal(new Set(ids).size, ids.length, name);
      }
    });
  });

  describe('command arguments', () => {
    function allNodes(): TreeNode[] {
      const all = buildTree(input({ filter: ALL, pageSize: 1, projects: [singleProject()] }));
      const currentFile = buildTree(input({ filter: CURRENT_FILE, pageSize: 1, current: current(SEVEN) }));
      return [...walk(all), ...walk(currentFile)].map((entry) => entry.node);
    }

    it('makes every version row a version target', () => {
      const rows = allNodes().filter((node) => node.kind === 'version');
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.ok(isVersionTarget(row), nodeId(row));
      }
    });

    it('makes every file row a file target', () => {
      const rows = allNodes().filter((node) => node.kind === 'file');
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.ok(isFileTarget(row), nodeId(row));
      }
    });

    it('makes no other row a version or file target', () => {
      const rows = allNodes().filter((node) => node.kind !== 'version' && node.kind !== 'file');
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.equal(isVersionTarget(row) || isFileTarget(row), false, nodeId(row));
      }
    });
  });
});
