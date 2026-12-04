// Keeps the History view's list of files current from store changes, reading only the files a change names.
import { dirname } from 'node:path';
import type { FileHistory, ProjectInfo, Version } from '../../model';
import type { ProjectFiles } from './model';

/** What a refresh of one changed file found: its versions now (newest first) and whether the source still exists. */
export interface FileState {
  readonly sourcePath: string;
  readonly versions: readonly Version[];
  readonly deleted: boolean;
}

/**
 * `projects` with the files in `changed` replaced by their new state. A file goes to the open project whose root is
 * the longest one that holds it (`projectFor`), and is dropped from every project when it has no versions left or no
 * project holds it. Each project's files stay newest change first, ties by path, like `store.listFiles`. Projects and
 * files not named in `changed` are the same objects as before. A project `projectFor` names that isn't in
 * `projects` gets no files: the list holds the open projects only. Two states for one path: the last one wins.
 */
export function patchProjects(
  projects: readonly ProjectFiles[],
  changed: readonly FileState[],
  projectFor: (sourcePath: string) => ProjectInfo | undefined,
): ProjectFiles[] {
  const latest = new Map<string, FileState>();
  for (const state of changed) {
    latest.set(state.sourcePath, state);
  }
  const added = new Map<string, FileHistory[]>();
  for (const state of latest.values()) {
    const owner = state.versions.length === 0 ? undefined : projectFor(state.sourcePath);
    if (owner === undefined) {
      continue;
    }
    const entry = projects.find((candidate) => candidate.project.root === owner.root);
    if (entry !== undefined) {
      const files = added.get(entry.project.root) ?? [];
      files.push({ sourcePath: state.sourcePath, project: entry.project, versions: state.versions, deleted: state.deleted });
      added.set(entry.project.root, files);
    }
  }
  return projects.map((entry) => {
    const additions = added.get(entry.project.root) ?? [];
    if (additions.length === 0 && !entry.files.some((file) => latest.has(file.sourcePath))) {
      return entry;
    }
    const kept = entry.files.filter((file) => !latest.has(file.sourcePath));
    return { project: entry.project, files: [...kept, ...additions].sort(compareFiles) };
  });
}

/** The `FileHistory` order of `store.listFiles`: newest version first, ties by source path. */
export function compareFiles(a: FileHistory, b: FileHistory): number {
  const byTime = (b.versions[0]?.time ?? 0) - (a.versions[0]?.time ?? 0);
  if (byTime !== 0) {
    return byTime;
  }
  return a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0;
}

/**
 * The files of `project`'s listing that `project` owns: those `projectFor` gives `project` for. A project's storage
 * root can still hold versions of files under a nested workspace folder (saved before that folder was added), and
 * those belong to the nested project only, so no file shows twice.
 */
export function ownedFiles(
  project: ProjectInfo,
  files: readonly FileHistory[],
  projectFor: (sourcePath: string) => ProjectInfo | undefined,
): FileHistory[] {
  return files.filter((file) => projectFor(file.sourcePath)?.root === project.root);
}

/**
 * The folders above `paths`, each up to and including the first folder in `roots` it meets (up to the filesystem root
 * when none is met). A deleted or created folder only matters to the view when it is in this set or is a known path.
 */
export function ancestorFolders(paths: Iterable<string>, roots: readonly string[]): Set<string> {
  const rootSet = new Set(roots);
  const folders = new Set<string>();
  for (const path of paths) {
    let folder = dirname(path);
    while (!folders.has(folder)) {
      folders.add(folder);
      const parent = dirname(folder);
      if (rootSet.has(folder) || parent === folder) {
        break;
      }
      folder = parent;
    }
  }
  return folders;
}
