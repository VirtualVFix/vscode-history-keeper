// `project.json` in a `folder` mode storage root: which project the root belongs to.
import type { PlatformPath } from 'node:path';
import { PROJECT_FILE, type ProjectInfo } from '../../model';
import type { HistoryFileSystem } from './fileSystem';

/** Writes `<root>/project.json` for `project`, replacing what is there. */
export async function writeProjectFile(fs: HistoryFileSystem, path: PlatformPath, root: string, project: ProjectInfo): Promise<void> {
  const text = JSON.stringify({ name: project.name, root: project.root }, null, 2) + '\n';
  await fs.writeFile(path.join(root, PROJECT_FILE), new TextEncoder().encode(text));
}

/** The project a root's `project.json` names, or undefined when it is missing or unusable. */
export async function readProjectFile(fs: HistoryFileSystem, path: PlatformPath, root: string): Promise<ProjectInfo | undefined> {
  const file = path.join(root, PROJECT_FILE);
  try {
    if ((await fs.stat(file))?.type !== 'file') {
      return undefined;
    }
    const data: unknown = JSON.parse(new TextDecoder().decode(await fs.readFile(file)));
    const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    const projectRoot = record['root'];
    const name = record['name'];
    if (typeof projectRoot !== 'string' || projectRoot === '') {
      return undefined;
    }
    return { name: typeof name === 'string' ? name : path.basename(projectRoot), root: projectRoot };
  } catch {
    return undefined;
  }
}
