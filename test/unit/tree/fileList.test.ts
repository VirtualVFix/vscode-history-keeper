// Keeping the History view's cached file list current from the files a store change names.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { ancestorFolders, compareFiles, ownedFiles, patchProjects, type FileState } from '../../../src/core/tree/fileList';
import type { ProjectFiles } from '../../../src/core/tree/model';
import type { FileHistory, ProjectInfo } from '../../../src/model';
import { ALPHA, BETA, at, fileHistory, local, versions } from './helpers';

/** A project nested inside `ALPHA`. */
const SUB: ProjectInfo = { name: 'sub', root: '/w/alpha/sub' };
const OPEN: readonly ProjectInfo[] = [ALPHA, SUB, BETA];

/** The open project with the longest root that holds `sourcePath`, like `store.projectFor`. */
function projectFor(sourcePath: string): ProjectInfo | undefined {
  let best: ProjectInfo | undefined;
  for (const project of OPEN) {
    const inside = sourcePath === project.root || sourcePath.startsWith(project.root + path.sep);
    if (inside && (best === undefined || project.root.length > best.root.length)) {
      best = project;
    }
  }
  return best;
}

/** A change for `sourcePath`: versions at `times`, newest first. */
function state(sourcePath: string, times: readonly number[], deleted = false, root = ALPHA.root): FileState {
  return { sourcePath, versions: versions(sourcePath, times, root), deleted };
}

/** The cached list: alpha with two files, sub with one, beta with one. */
function cached(): ProjectFiles[] {
  return [
    {
      project: ALPHA,
      files: [fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 17, 10)]), fileHistory(ALPHA, 'src/b.ts', [local(2026, 12, 16, 10)])],
    },
    { project: SUB, files: [fileHistory(SUB, 's.ts', [local(2026, 12, 15, 10)])] },
    { project: BETA, files: [fileHistory(BETA, 'z.ts', [local(2026, 12, 14, 10)])] },
  ];
}

/** The source paths of `project`'s files in `projects`, in order. */
function pathsOf(projects: readonly ProjectFiles[], project: ProjectInfo): string[] {
  const entry = projects.find((candidate) => candidate.project.root === project.root);
  return entry === undefined ? [] : entry.files.map((file) => file.sourcePath);
}

/** Every source path in `projects`. */
function allPaths(projects: readonly ProjectFiles[]): string[] {
  return projects.flatMap((entry) => entry.files.map((file) => file.sourcePath));
}

describe('patchProjects', () => {
  it('replaces a changed file with its new state', () => {
    const before = cached();
    const change = state('/w/alpha/src/b.ts', [local(2026, 12, 17, 12), local(2026, 12, 16, 10)]);
    const after = patchProjects(before, [change], projectFor);
    const alpha = at(after, 0);
    const file = alpha.files.find((candidate) => candidate.sourcePath === '/w/alpha/src/b.ts');
    assert.deepEqual(file, { sourcePath: '/w/alpha/src/b.ts', project: ALPHA, versions: change.versions, deleted: false });
  });

  it('moves a changed file to its new place in the newest-first order', () => {
    const change = state('/w/alpha/src/b.ts', [local(2026, 12, 17, 12), local(2026, 12, 16, 10)]);
    const after = patchProjects(cached(), [change], projectFor);
    assert.deepEqual(pathsOf(after, ALPHA), ['/w/alpha/src/b.ts', '/w/alpha/src/a.ts']);
  });

  it('takes the deleted flag from the change', () => {
    const change = state('/w/alpha/src/a.ts', [local(2026, 12, 17, 10)], true);
    const after = patchProjects(cached(), [change], projectFor);
    const file = at(after, 0).files.find((candidate) => candidate.sourcePath === '/w/alpha/src/a.ts');
    assert.equal(file?.deleted, true);
  });

  it('adds a new file to the project that holds it', () => {
    const change = state('/w/beta/new.ts', [local(2026, 12, 17, 9)], false, BETA.root);
    const after = patchProjects(cached(), [change], projectFor);
    assert.deepEqual(pathsOf(after, BETA), ['/w/beta/new.ts', '/w/beta/z.ts']);
  });

  it('adds a new file to the nested project with the longest root', () => {
    const change = state('/w/alpha/sub/deep/x.ts', [local(2026, 12, 17, 9)], false, SUB.root);
    const after = patchProjects(cached(), [change], projectFor);
    assert.deepEqual(pathsOf(after, SUB), ['/w/alpha/sub/deep/x.ts', '/w/alpha/sub/s.ts']);
    assert.ok(!pathsOf(after, ALPHA).includes('/w/alpha/sub/deep/x.ts'));
  });

  it('gives an added file the project that holds it', () => {
    const change = state('/w/alpha/sub/deep/x.ts', [local(2026, 12, 17, 9)], false, SUB.root);
    const after = patchProjects(cached(), [change], projectFor);
    const file = at(after, 1).files.find((candidate) => candidate.sourcePath === '/w/alpha/sub/deep/x.ts');
    assert.deepEqual(file?.project, SUB);
  });

  it('removes a file with no versions left', () => {
    const after = patchProjects(cached(), [state('/w/alpha/src/a.ts', [])], projectFor);
    assert.deepEqual(pathsOf(after, ALPHA), ['/w/alpha/src/b.ts']);
  });

  it('removes the last file of a project', () => {
    const after = patchProjects(cached(), [state('/w/beta/z.ts', [], false, BETA.root)], projectFor);
    assert.deepEqual(pathsOf(after, BETA), []);
  });

  it('ignores a new file with no versions', () => {
    const before = cached();
    const after = patchProjects(before, [state('/w/alpha/src/new.ts', [])], projectFor);
    assert.deepEqual(allPaths(after), allPaths(before));
  });

  it('drops a file no project holds', () => {
    const after = patchProjects(cached(), [state('/elsewhere/x.ts', [local(2026, 12, 17, 9)], false, '/elsewhere')], projectFor);
    assert.ok(!allPaths(after).includes('/elsewhere/x.ts'));
  });

  it('keeps every project object when only an outside file changed', () => {
    const before = cached();
    const after = patchProjects(before, [state('/elsewhere/x.ts', [local(2026, 12, 17, 9)], false, '/elsewhere')], projectFor);
    assert.equal(after.length, before.length);
    after.forEach((entry, index) => assert.equal(entry, before[index]));
  });

  it('keeps every project object when nothing changed', () => {
    const before = cached();
    const after = patchProjects(before, [], projectFor);
    assert.equal(after.length, before.length);
    after.forEach((entry, index) => assert.equal(entry, before[index]));
  });

  it('keeps the objects of projects the change does not touch', () => {
    const before = cached();
    const after = patchProjects(before, [state('/w/alpha/src/a.ts', [local(2026, 12, 17, 11)])], projectFor);
    assert.equal(at(after, 1), at(before, 1));
    assert.equal(at(after, 2), at(before, 2));
  });

  it('keeps the objects of unchanged files in a changed project', () => {
    const before = cached();
    const after = patchProjects(before, [state('/w/alpha/src/a.ts', [local(2026, 12, 17, 11)])], projectFor);
    const unchanged = at(after, 0).files.find((file) => file.sourcePath === '/w/alpha/src/b.ts');
    assert.equal(unchanged, at(at(before, 0).files, 1));
  });

  it('keeps the projects in their order', () => {
    const after = patchProjects(cached(), [state('/w/beta/new.ts', [local(2026, 12, 17, 9)], false, BETA.root)], projectFor);
    assert.deepEqual(
      after.map((entry) => entry.project.name),
      ['alpha', 'sub', 'beta'],
    );
  });

  it('orders files with the same newest time by path', () => {
    const time = local(2026, 12, 17, 10);
    const after = patchProjects(
      cached(),
      [state('/w/alpha/src/0.ts', [time]), state('/w/alpha/src/zz.ts', [time])],
      projectFor,
    );
    assert.deepEqual(pathsOf(after, ALPHA), ['/w/alpha/src/0.ts', '/w/alpha/src/a.ts', '/w/alpha/src/zz.ts', '/w/alpha/src/b.ts']);
  });

  it('applies changes to several projects at once', () => {
    const after = patchProjects(
      cached(),
      [state('/w/alpha/src/b.ts', []), state('/w/beta/y.ts', [local(2026, 12, 13, 10)], false, BETA.root)],
      projectFor,
    );
    assert.deepEqual(pathsOf(after, ALPHA), ['/w/alpha/src/a.ts']);
    assert.deepEqual(pathsOf(after, BETA), ['/w/beta/z.ts', '/w/beta/y.ts']);
  });

  it('leaves the list it was given as it was', () => {
    const before = cached();
    const snapshot = structuredClone(before);
    patchProjects(before, [state('/w/alpha/src/a.ts', []), state('/w/alpha/src/n.ts', [local(2026, 12, 17, 13)])], projectFor);
    assert.deepEqual(before, snapshot);
  });

  it('gives an empty list for no projects', () => {
    assert.deepEqual(patchProjects([], [state('/w/alpha/src/a.ts', [local(2026, 12, 17, 9)])], () => undefined), []);
  });
});

describe('compareFiles', () => {
  const newer = fileHistory(ALPHA, 'z.ts', [local(2026, 12, 17, 10), local(2026, 12, 1, 10)]);
  const older = fileHistory(ALPHA, 'a.ts', [local(2026, 12, 16, 10)]);

  it('puts the file with the newer newest version first', () => {
    assert.ok(compareFiles(newer, older) < 0);
  });

  it('puts the file with the older newest version last', () => {
    assert.ok(compareFiles(older, newer) > 0);
  });

  it('orders files with the same newest time by path', () => {
    const time = local(2026, 12, 17, 10);
    const a = fileHistory(ALPHA, 'a.ts', [time]);
    const b = fileHistory(ALPHA, 'b.ts', [time]);
    assert.ok(compareFiles(a, b) < 0);
    assert.ok(compareFiles(b, a) > 0);
  });

  it('gives 0 for the same file', () => {
    assert.equal(compareFiles(newer, newer), 0);
  });

  it('sorts a list newest first', () => {
    const time = local(2026, 12, 15, 10);
    const list: FileHistory[] = [older, fileHistory(ALPHA, 'm.ts', [time]), newer, fileHistory(ALPHA, 'b.ts', [time])];
    assert.deepEqual(
      [...list].sort(compareFiles).map((file) => path.basename(file.sourcePath)),
      ['z.ts', 'a.ts', 'b.ts', 'm.ts'],
    );
  });
});

describe('ownedFiles', () => {
  it('keeps the files the project owns', () => {
    const files = [fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 17, 10)]), fileHistory(ALPHA, 'src/b.ts', [local(2026, 12, 16, 10)])];
    assert.deepEqual(ownedFiles(ALPHA, files, projectFor), files);
  });

  it('drops a file a nested project owns', () => {
    const files = [fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 17, 10)]), fileHistory(ALPHA, 'sub/s.ts', [local(2026, 12, 16, 10)])];
    assert.deepEqual(
      ownedFiles(ALPHA, files, projectFor).map((file) => file.sourcePath),
      ['/w/alpha/src/a.ts'],
    );
  });

  it('keeps the nested project its own files', () => {
    const files = [fileHistory(SUB, 's.ts', [local(2026, 12, 16, 10)])];
    assert.deepEqual(ownedFiles(SUB, files, projectFor), files);
  });

  it('drops a file no project owns', () => {
    const outside: ProjectInfo = { name: 'elsewhere', root: '/elsewhere' };
    const files = [fileHistory(outside, 'x.ts', [local(2026, 12, 17, 10)]), fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 16, 10)])];
    assert.deepEqual(
      ownedFiles(ALPHA, files, projectFor).map((file) => file.sourcePath),
      ['/w/alpha/src/a.ts'],
    );
  });

  it('drops a file another open project owns', () => {
    const files = [fileHistory(BETA, 'z.ts', [local(2026, 12, 17, 10)])];
    assert.deepEqual(ownedFiles(ALPHA, files, projectFor), []);
  });

  it('keeps the files in their order', () => {
    const files = [
      fileHistory(ALPHA, 'src/z.ts', [local(2026, 12, 17, 10)]),
      fileHistory(ALPHA, 'sub/s.ts', [local(2026, 12, 16, 12)]),
      fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 16, 10)]),
      fileHistory(ALPHA, 'src/m.ts', [local(2026, 12, 15, 10)]),
    ];
    assert.deepEqual(
      ownedFiles(ALPHA, files, projectFor).map((file) => file.sourcePath),
      ['/w/alpha/src/z.ts', '/w/alpha/src/a.ts', '/w/alpha/src/m.ts'],
    );
  });

  it('compares the project by its root, not the object', () => {
    const sameRoot: ProjectInfo = { name: 'alpha', root: ALPHA.root };
    const files = [fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 17, 10)])];
    assert.deepEqual(ownedFiles(sameRoot, files, projectFor), files);
  });

  it('keeps the file objects it was given', () => {
    const files = [fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 17, 10)])];
    assert.equal(at(ownedFiles(ALPHA, files, projectFor), 0), at(files, 0));
  });

  it('gives an empty list for no files', () => {
    assert.deepEqual(ownedFiles(ALPHA, [], projectFor), []);
  });

  it('keeps a file with a unicode name', () => {
    const files = [fileHistory(ALPHA, 'docs/заметки.md', [local(2026, 12, 17, 10)])];
    assert.deepEqual(ownedFiles(ALPHA, files, projectFor), files);
  });

  it('leaves the list it was given as it was', () => {
    const files = [fileHistory(ALPHA, 'src/a.ts', [local(2026, 12, 17, 10)]), fileHistory(ALPHA, 'sub/s.ts', [local(2026, 12, 16, 10)])];
    const snapshot = structuredClone(files);
    ownedFiles(ALPHA, files, projectFor);
    assert.deepEqual(files, snapshot);
  });
});

describe('ancestorFolders', () => {
  it('lists every folder above a file up to its project root', () => {
    const folders = ancestorFolders(['/w/alpha/src/deep/a.ts'], ['/w/alpha']);
    assert.deepEqual([...folders].sort(), ['/w/alpha', '/w/alpha/src', '/w/alpha/src/deep']);
  });

  it('lists each folder once for files that share folders', () => {
    const folders = ancestorFolders(['/w/alpha/src/a.ts', '/w/alpha/src/b.ts', '/w/alpha/c.ts'], ['/w/alpha']);
    assert.deepEqual([...folders].sort(), ['/w/alpha', '/w/alpha/src']);
  });

  it('goes up to the filesystem root when no root holds the file', () => {
    const folders = ancestorFolders(['/o/notes/n.txt'], []);
    assert.deepEqual([...folders].sort(), ['/', '/o', '/o/notes']);
  });

  it('stops at the first root it meets', () => {
    const folders = ancestorFolders(['/w/alpha/sub/s.ts'], ['/w/alpha', '/w/alpha/sub']);
    assert.deepEqual([...folders].sort(), ['/w/alpha/sub']);
  });

  it('gives an empty set for no paths', () => {
    assert.equal(ancestorFolders([], ['/w/alpha']).size, 0);
  });
});
