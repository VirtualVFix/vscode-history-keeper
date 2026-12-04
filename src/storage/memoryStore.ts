// A stand-in `HistoryStore` that keeps versions in memory, written by the manager so sections B and C can run their
// integration tests before section A's real store is merged. Section A owns this file and replaces or deletes it.
import * as path from 'node:path';
import { EventEmitter, Uri, workspace } from 'vscode';
import type { HistoryChange, HistoryStore, SaveOutcome, SaveRequest, StorageTarget } from '../contracts';
import { PROJECT_HISTORY_FOLDER, type FileHistory, type FileLocation, type ProjectInfo, type Version } from '../model';

interface Entry {
  readonly version: Version;
  readonly content: Uint8Array;
}

/** `yyyyMMddHHmmss` from local date parts. */
function timestampOf(time: number): string {
  const date = new Date(time);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    pad(date.getFullYear(), 4) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Keeps versions in memory, laid out as `project` mode would name them. Nothing reaches the disk. */
export class MemoryHistoryStore implements HistoryStore {
  private readonly changes = new EventEmitter<HistoryChange>();
  private readonly entries = new Map<string, Entry[]>();
  readonly onDidChange = this.changes.event;
  readonly target: StorageTarget;

  constructor(storageFolder: string) {
    this.target = { mode: 'project', folder: storageFolder };
  }

  projects(): readonly ProjectInfo[] {
    return (workspace.workspaceFolders ?? []).map((folder) => ({ name: folder.name, root: folder.uri.fsPath }));
  }

  projectFor(filePath: string): ProjectInfo | undefined {
    return this.projects()
      .filter((project) => filePath === project.root || filePath.startsWith(project.root + path.sep))
      .sort((a, b) => b.root.length - a.root.length)[0];
  }

  locate(sourcePath: string): FileLocation {
    const project = this.projectFor(sourcePath);
    const parsed = path.parse(sourcePath);
    const storageRoot = project ? path.join(project.root, PROJECT_HISTORY_FOLDER) : path.join(this.target.folder, '_external');
    const relativeDir = project ? path.relative(project.root, parsed.dir) : parsed.dir.replace(/^[/\\]+/, '');
    return { sourcePath, ...(project ? { project } : {}), storageRoot, versionDir: path.join(storageRoot, relativeDir), name: parsed.name, ext: parsed.ext };
  }

  isHistoryPath(filePath: string): boolean {
    return filePath.split(path.sep).includes(PROJECT_HISTORY_FOLDER) || filePath.startsWith(this.target.folder + path.sep);
  }

  async versionAt(versionPath: string): Promise<Version | undefined> {
    for (const list of this.entries.values()) {
      const found = list.find((entry) => entry.version.versionPath === versionPath);
      if (found) {
        return found.version;
      }
    }
    return undefined;
  }

  async listVersions(sourcePath: string): Promise<readonly Version[]> {
    return (this.entries.get(sourcePath) ?? []).map((entry) => entry.version);
  }

  async saveVersion(sourcePath: string, request: SaveRequest): Promise<SaveOutcome> {
    if (this.isHistoryPath(sourcePath)) {
      return { saved: false, reason: 'insideStorage' };
    }
    let content = request.content;
    if (!content) {
      try {
        content = await workspace.fs.readFile(Uri.file(sourcePath));
      } catch {
        return { saved: false, reason: 'missing' };
      }
    }
    const list = this.entries.get(sourcePath) ?? [];
    const newest = list[0];
    if (!request.force && newest && sameBytes(newest.content, content)) {
      return { saved: false, reason: 'unchanged' };
    }
    const time = Math.floor((request.time ?? Date.now()) / 1000) * 1000;
    const timestamp = timestampOf(time);
    const location = this.locate(sourcePath);
    const version: Version = {
      sourcePath,
      versionPath: path.join(location.versionDir, `${location.name}_${timestamp}${location.ext}`),
      timestamp,
      time,
      kind: request.kind,
      ...(request.note ? { note: request.note } : {}),
      ...(request.source ? { source: request.source } : {}),
    };
    const replaced = list.find((entry) => entry.version.timestamp === timestamp);
    const kept = list.filter((entry) => entry !== replaced);
    kept.unshift({ version, content });
    kept.sort((a, b) => b.version.time - a.version.time);
    this.entries.set(sourcePath, kept);
    this.changes.fire({ sourcePaths: [sourcePath] });
    return { saved: true, version, ...(replaced ? { replaced: replaced.version } : {}), purged: 0 };
  }

  async readVersion(version: Version): Promise<Uint8Array> {
    const found = (this.entries.get(version.sourcePath) ?? []).find((entry) => entry.version.versionPath === version.versionPath);
    if (!found) {
      throw new Error(`No version at ${version.versionPath}`);
    }
    return found.content;
  }

  async deleteVersions(versions: readonly Version[]): Promise<void> {
    const paths = new Set(versions.map((version) => version.versionPath));
    const touched = new Set<string>();
    for (const [sourcePath, list] of this.entries) {
      const kept = list.filter((entry) => !paths.has(entry.version.versionPath));
      if (kept.length !== list.length) {
        this.entries.set(sourcePath, kept);
        touched.add(sourcePath);
      }
    }
    this.changes.fire({ sourcePaths: [...touched] });
  }

  async deleteFileHistory(sourcePath: string): Promise<number> {
    const count = this.entries.get(sourcePath)?.length ?? 0;
    this.entries.delete(sourcePath);
    this.changes.fire({ sourcePaths: [sourcePath] });
    return count;
  }

  async listFiles(project: ProjectInfo): Promise<readonly FileHistory[]> {
    const files: FileHistory[] = [];
    for (const [sourcePath, list] of this.entries) {
      if (list.length === 0 || this.projectFor(sourcePath)?.root !== project.root) {
        continue;
      }
      let deleted = false;
      try {
        await workspace.fs.stat(Uri.file(sourcePath));
      } catch {
        deleted = true;
      }
      files.push({ sourcePath, project, versions: list.map((entry) => entry.version), deleted });
    }
    return files.sort((a, b) => (b.versions[0]?.time ?? 0) - (a.versions[0]?.time ?? 0));
  }

  async purge(): Promise<number> {
    return 0;
  }

  async moveHistory(oldPath: string, newPath: string): Promise<void> {
    const list = this.entries.get(oldPath);
    if (!list) {
      return;
    }
    this.entries.delete(oldPath);
    this.entries.set(
      newPath,
      list.map((entry) => ({ ...entry, version: { ...entry.version, sourcePath: newPath } })),
    );
    this.changes.fire({ sourcePaths: [oldPath, newPath] });
  }

  storageSettingsChanged(): boolean {
    return false;
  }

  async applyStorageSettings(_move: boolean): Promise<void> {
    this.changes.fire({});
  }

  async orphanRoots(): Promise<readonly { readonly root: string; readonly project: ProjectInfo }[]> {
    return [];
  }

  async relocate(_oldRoot: string, _project: ProjectInfo): Promise<void> {
    // Nothing on disk to rename.
  }

  dispose(): void {
    this.changes.dispose();
  }
}
