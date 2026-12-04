// The history store's logic over a file system port. The `vscode` store in `src/storage/` wraps it with events and
// watchers. Method docs that match `HistoryStore` in `src/contracts.ts` follow that contract.
import { randomBytes } from 'node:crypto';
import * as nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import type { HistoryChange, Log, SaveOutcome, SaveRequest, StorageTarget } from '../../contracts';
import {
  EXTERNAL_FOLDER,
  META_SUFFIX,
  PROJECT_FILE,
  type FileHistory,
  type FileLocation,
  type ProjectInfo,
  type Settings,
  type Version,
  type VersionMeta,
} from '../../model';
import type { HistoryFileSystem, ListedEntryType } from './fileSystem';
import { mergeMove, removeEmptyFolders } from './folderMove';
import { moveFileVersions, moveFolderVersions, moveStorage } from './historyMoves';
import {
  externalRoot,
  externalSourceDir,
  isHistoryPath,
  joinRelative,
  locate,
  projectFor,
  projectStorageRoot,
  resolveStorageFolder,
  splitStoragePath,
  storageRoots,
  storageTarget,
} from './layout';
import { formatTimestamp, parseVersionFileName, tempFileName, TEMP_SUFFIX, versionFileName, versionNameOfSidecar } from './names';
import { readProjectFile, writeProjectFile, writeProjectFileIfMissing } from './projectFile';
import { mergeTarget, newestFirst, sameBytes, selectPurge } from './rules';
import { needsSidecar, serializeSidecar } from './sidecar';
import { buildVersion, readMeta, versionsInEntries, walkVersions, type FolderDeps } from './versionFolder';
import { WriteQueue } from './writeQueue';

/** The settings the store reads. Read again for every operation, so a change applies at once (except the target). */
export type StoreSettings = Pick<
  Settings,
  'storageMode' | 'storageFolder' | 'daysLimit' | 'maxVersionsPerFile' | 'maxFileSizeMB' | 'mergeWindow' | 'skipUnchanged'
>;

/** What `HistoryCore` works with. */
export interface HistoryCoreDeps {
  readonly fs: HistoryFileSystem;
  /** Path rules of the platform. Default: `node:path`. */
  readonly path?: PlatformPath;
  /** The open projects, in workspace folder order. Read on every call, so folder changes apply at once. */
  projects(): readonly ProjectInfo[];
  /** The current settings. Read on every call. */
  settings(): StoreSettings;
  /** The home folder, for `~` in `storage.folder`. */
  readonly home: string;
  /** The folder used when `storage.folder` is empty or unusable: `<globalStorageUri>/history`. */
  readonly fallbackFolder: string;
  /** Milliseconds since the epoch. Default: `Date.now`. */
  now?(): number;
  readonly log: Log;
  /** Called after every change the core makes, before the call that made it resolves. */
  notify(change: HistoryChange): void;
}

/** A folder mode storage root that belongs to no open project, with the project its `project.json` names. */
export interface OrphanRoot {
  readonly root: string;
  readonly project: ProjectInfo;
}

/**
 * The history store without `vscode`: layout, saving, listing, purge, moves, storage switches and relocate. Writes run
 * one at a time, so a save and a move of the same file can't interleave.
 */
export class HistoryCore {
  private readonly path: PlatformPath;
  private readonly fs: HistoryFileSystem;
  private readonly folderDeps: FolderDeps;
  private readonly queue = new WriteQueue();
  private readonly warnedFolders = new Set<string>();
  private currentTarget: StorageTarget;

  constructor(private readonly deps: HistoryCoreDeps) {
    this.path = deps.path ?? nodePath;
    this.fs = deps.fs;
    this.folderDeps = { fs: deps.fs, path: this.path, log: deps.log };
    this.currentTarget = this.targetFromSettings();
  }

  /**
   * The mode and folder the store writes to now. Read from the settings at construction, then set only by
   * `applyStorageSettings`.
   */
  get target(): StorageTarget {
    return this.currentTarget;
  }

  /** The target the settings ask for now, with a warning logged once per unusable `storage.folder` value. */
  targetFromSettings(): StorageTarget {
    const settings = this.deps.settings();
    const resolved = resolveStorageFolder(settings.storageFolder, this.deps.home, this.deps.fallbackFolder, this.path);
    if (resolved.warning !== undefined && !this.warnedFolders.has(settings.storageFolder)) {
      this.warnedFolders.add(settings.storageFolder);
      this.deps.log.warn(resolved.warning);
    }
    return storageTarget(settings.storageMode, resolved.folder);
  }

  projects(): readonly ProjectInfo[] {
    return this.deps.projects();
  }

  projectFor(filePath: string): ProjectInfo | undefined {
    return projectFor(this.projects(), filePath, this.path);
  }

  locate(sourcePath: string): FileLocation {
    return locate(sourcePath, this.projects(), this.currentTarget, this.path);
  }

  isHistoryPath(filePath: string): boolean {
    return isHistoryPath(filePath, this.projects(), this.currentTarget, this.path);
  }

  /** The storage roots in use, as `storageRoots` in `layout.ts` gives them. */
  storageRoots(): readonly string[] {
    return storageRoots(this.projects(), this.currentTarget, this.path);
  }

  /**
   * What a change on disk at `changedPath` means for listeners: the source file of a version or sidecar, `{}` for any
   * other path in a storage root (a folder, an unknown file), or undefined to ignore it (temp files, `project.json`,
   * paths outside every storage root).
   */
  changeFor(changedPath: string): HistoryChange | undefined {
    if (this.storageRoots().includes(changedPath)) {
      return {};
    }
    const split = splitStoragePath(changedPath, this.projects(), this.currentTarget, this.path);
    if (split === undefined || split.fileName.endsWith(TEMP_SUFFIX)) {
      return undefined;
    }
    if (split.fileName === PROJECT_FILE && this.path.dirname(changedPath) === split.storageRoot) {
      return undefined;
    }
    const versionName = versionNameOfSidecar(split.fileName) ?? split.fileName;
    const parsed = parseVersionFileName(versionName);
    return parsed === undefined ? {} : { sourcePaths: [this.path.join(split.sourceDir, parsed.name + parsed.ext)] };
  }

  async versionAt(versionPath: string): Promise<Version | undefined> {
    const split = splitStoragePath(versionPath, this.projects(), this.currentTarget, this.path);
    const parsed = split === undefined ? undefined : parseVersionFileName(split.fileName);
    if (split === undefined || parsed === undefined) {
      return undefined;
    }
    if ((await this.fs.stat(versionPath))?.type !== 'file') {
      return undefined;
    }
    const sidecar = versionPath + META_SUFFIX;
    const meta = (await this.fs.stat(sidecar)) === undefined ? { kind: 'save' as const } : await readMeta(this.folderDeps, sidecar);
    return buildVersion(this.path.join(split.sourceDir, parsed.name + parsed.ext), versionPath, parsed, meta);
  }

  async listVersions(sourcePath: string): Promise<readonly Version[]> {
    // A project's root has no folder of its own in the storage root: its versions would be looked up outside it.
    return this.isProjectRoot(sourcePath) ? [] : this.versionsOf(this.locate(sourcePath));
  }

  async saveVersion(sourcePath: string, request: SaveRequest): Promise<SaveOutcome> {
    return this.queue.run(() => this.save(sourcePath, request));
  }

  async readVersion(version: Version): Promise<Uint8Array> {
    return this.fs.readFile(version.versionPath);
  }

  async deleteVersions(versions: readonly Version[]): Promise<void> {
    await this.queue.run(async () => {
      // Never delete what isn't in a storage root, whatever the caller passes.
      const inStorage = versions.filter((version) => this.splitStorage(version.versionPath) !== undefined);
      if (inStorage.length < versions.length) {
        this.deps.log.warn(`Skipped ${versions.length - inStorage.length} version(s) that are not in a storage folder.`);
      }
      const sourcePaths = await this.removeVersions(inStorage);
      this.deps.notify({ sourcePaths });
    });
  }

  async deleteFileHistory(sourcePath: string): Promise<number> {
    if (this.isProjectRoot(sourcePath)) {
      return 0;
    }
    return this.queue.run(async () => {
      const versions = await this.versionsOf(this.locate(sourcePath));
      if (versions.length === 0) {
        return 0;
      }
      await this.removeVersions(versions);
      this.deps.notify({ sourcePaths: [sourcePath] });
      return versions.length;
    });
  }

  async listFiles(project: ProjectInfo): Promise<readonly FileHistory[]> {
    const root = projectStorageRoot(project, this.currentTarget, this.path);
    const groups = await walkVersions(this.folderDeps, root, (relativeDir) => joinRelative(project.root, relativeDir, this.path));
    const files = await Promise.all(
      [...groups].map(
        async ([sourcePath, versions]): Promise<FileHistory> => ({
          sourcePath,
          project,
          versions: newestFirst(versions),
          deleted: (await this.fs.stat(sourcePath)) === undefined,
        }),
      ),
    );
    return files.sort((a, b) => (b.versions[0]?.time ?? 0) - (a.versions[0]?.time ?? 0) || (a.sourcePath < b.sourcePath ? -1 : 1));
  }

  async purge(): Promise<number> {
    return this.queue.run(async () => {
      const limits = this.deps.settings();
      const now = this.now();
      let deleted = 0;
      for (const { root, sourceDirOf } of this.rootsWithSources()) {
        for (const versions of (await walkVersions(this.folderDeps, root, sourceDirOf)).values()) {
          const dropped = selectPurge(versions, now, limits);
          if (dropped.length > 0) {
            await this.removeVersions(dropped);
            deleted += dropped.length;
          }
        }
      }
      if (deleted > 0) {
        this.deps.notify({});
      }
      return deleted;
    });
  }

  async moveHistory(oldPath: string, newPath: string): Promise<void> {
    const unmovable = (candidate: string): boolean => this.isHistoryPath(candidate) || this.isProjectRoot(candidate);
    if (oldPath === newPath || unmovable(oldPath) || unmovable(newPath)) {
      return;
    }
    await this.queue.run(async () => {
      // What is at the new path says whether a file or a folder moved. With nothing there, try both.
      const type = (await this.fs.stat(newPath))?.type;
      const from = this.locate(oldPath);
      const to = this.locate(newPath);
      const folderMoved = type !== 'file' && (await moveFolderVersions(this.folderDeps, from, to));
      const fileMoved = type !== 'directory' && (await moveFileVersions(this.folderDeps, await this.versionsOf(from), from, to));
      if (folderMoved) {
        this.deps.notify({});
      } else if (fileMoved) {
        this.deps.notify({ sourcePaths: [oldPath, newPath] });
      }
    });
  }

  storageSettingsChanged(): boolean {
    const next = this.targetFromSettings();
    return next.mode !== this.currentTarget.mode || next.folder !== this.currentTarget.folder;
  }

  async applyStorageSettings(move: boolean): Promise<void> {
    await this.queue.run(async () => {
      const next = this.targetFromSettings();
      if (move) {
        await moveStorage(this.folderDeps, this.projects(), this.currentTarget, next);
      }
      this.currentTarget = next;
      this.deps.notify({});
    });
  }

  async orphanRoots(): Promise<readonly OrphanRoot[]> {
    if (this.currentTarget.mode !== 'folder') {
      return [];
    }
    const orphans: OrphanRoot[] = [];
    for (const [name, type] of await this.fs.readDirectory(this.currentTarget.folder)) {
      const orphan = type === 'directory' ? await this.orphanRootAt(this.path.join(this.currentTarget.folder, name), type) : undefined;
      if (orphan !== undefined) {
        orphans.push(orphan);
      }
    }
    return orphans;
  }

  async relocate(oldRoot: string, project: ProjectInfo): Promise<void> {
    await this.queue.run(async () => {
      if ((await this.orphanRootAt(oldRoot)) === undefined) {
        throw new Error(
          `Can't relocate ${oldRoot}: it is not the root of a project that is closed, directly in the storage folder ${this.currentTarget.folder} (folder mode).`,
        );
      }
      const newRoot = projectStorageRoot(project, this.currentTarget, this.path);
      if (oldRoot !== newRoot) {
        await mergeMove(this.folderDeps, oldRoot, newRoot);
      }
      await writeProjectFile(this.fs, this.path, newRoot, project);
      this.deps.notify({});
    });
  }

  /**
   * The orphan at `root`, or undefined when it isn't one. What `orphanRoots` lists and `relocate` accepts: a folder
   * mode root directly in the storage folder, listed there as a folder (not a link), not `_external`, not the storage
   * root of an open project, with a readable `project.json` that names a project that isn't open. `listedAs` is what
   * the storage folder's listing says about `root`, when the caller has it.
   */
  private async orphanRootAt(root: string, listedAs?: ListedEntryType): Promise<OrphanRoot | undefined> {
    const { mode, folder } = this.currentTarget;
    if (mode !== 'folder' || this.path.dirname(root) !== folder || this.path.basename(root) === EXTERNAL_FOLDER) {
      return undefined;
    }
    const name = this.path.basename(root);
    const type = listedAs ?? (await this.fs.readDirectory(folder)).find(([entry]) => entry === name)?.[1];
    if (type !== 'directory') {
      return undefined;
    }
    const open = this.projects();
    if (open.some((project) => projectStorageRoot(project, this.currentTarget, this.path) === root)) {
      return undefined;
    }
    const project = await readProjectFile(this.fs, this.path, root);
    return project === undefined || open.some((candidate) => candidate.root === project.root) ? undefined : { root, project };
  }

  private isProjectRoot(candidate: string): boolean {
    return this.projects().some((project) => project.root === candidate);
  }

  private splitStorage(filePath: string): ReturnType<typeof splitStoragePath> {
    return splitStoragePath(filePath, this.projects(), this.currentTarget, this.path);
  }

  // Saving

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async save(sourcePath: string, request: SaveRequest): Promise<SaveOutcome> {
    if (this.isHistoryPath(sourcePath)) {
      return { saved: false, reason: 'insideStorage' };
    }
    // A project's root is a folder, so it reports `missing` like any folder. It has no versions, and `locate` would
    // put them into the project itself or straight into the storage folder.
    if (this.isProjectRoot(sourcePath)) {
      return { saved: false, reason: 'missing' };
    }
    const settings = this.deps.settings();
    const content = await this.contentToSave(sourcePath, request, settings.maxFileSizeMB);
    if (typeof content === 'string') {
      return { saved: false, reason: content };
    }

    const time = Math.floor((request.time ?? this.now()) / 1000) * 1000;
    const loc = this.locate(sourcePath);
    const timestamp = formatTimestamp(time);
    const versionName = versionFileName(loc, timestamp);
    const versionPath = this.path.join(loc.versionDir, versionName);
    const existing = await this.versionsOf(loc);
    const newest = existing[0];
    const force = request.force === true;
    if (settings.skipUnchanged && !force && newest !== undefined && (await this.sameAsVersion(newest, content))) {
      return { saved: false, reason: 'unchanged' };
    }

    const note = request.note?.trim();
    const meta: VersionMeta = {
      kind: request.kind,
      ...(note === undefined || note === '' ? {} : { note }),
      ...(request.source === undefined ? {} : { source: request.source }),
    };
    const sameSecond = existing.find((version) => version.versionPath === versionPath);
    // An agent's version is never folded into a neighbour: the user should see it as it was written.
    const mergeable = force || request.source !== undefined ? undefined : mergeTarget(newest, request.kind, note, time, settings.mergeWindow);
    const replaced = sameSecond ?? mergeable;

    await this.writeVersionFiles(loc.versionDir, versionName, content, meta);
    if (replaced !== undefined && replaced.versionPath !== versionPath) {
      await this.deleteWithSidecar(replaced.versionPath);
    }
    if (loc.project !== undefined && this.currentTarget.mode === 'folder') {
      await writeProjectFileIfMissing(this.fs, this.path, loc.storageRoot, loc.project);
    }

    const version = buildVersion(sourcePath, versionPath, { name: loc.name, ext: loc.ext, timestamp, time }, meta);
    const dropped = selectPurge(await this.versionsOf(loc), this.now(), settings, versionPath);
    await this.removeVersions(dropped, false);
    this.deps.notify({ sourcePaths: [sourcePath] });
    return { saved: true, version, ...(replaced === undefined ? {} : { replaced }), purged: dropped.length };
  }

  /**
   * The bytes to save: `request.content`, else the source file's. The size limit is checked against the stat before
   * reading, so a file that is too large is never read.
   */
  private async contentToSave(sourcePath: string, request: SaveRequest, maxFileSizeMB: number): Promise<Uint8Array | 'missing' | 'tooLarge'> {
    const tooLarge = (size: number): boolean => maxFileSizeMB > 0 && size > maxFileSizeMB * 1024 * 1024;
    let content = request.content;
    if (content === undefined) {
      const stat = await this.fs.stat(sourcePath);
      if (stat === undefined || stat.type !== 'file') {
        return 'missing';
      }
      if (tooLarge(stat.size)) {
        return 'tooLarge';
      }
      content = await this.fs.readFile(sourcePath);
    }
    return tooLarge(content.byteLength) ? 'tooLarge' : content;
  }

  /**
   * Writes a version and its sidecar. The sidecar comes first, so the version never shows up without it. A failed
   * write leaves no label behind (see `restoreSidecar`). A version that needs no sidecar clears any sidecar at its
   * name once it is in place.
   */
  private async writeVersionFiles(dir: string, versionName: string, content: Uint8Array, meta: VersionMeta): Promise<void> {
    const versionPath = this.path.join(dir, versionName);
    const sidecarPath = versionPath + META_SUFFIX;
    if (!needsSidecar(meta.kind, meta.note, meta.source)) {
      try {
        await this.writeThenRename(dir, versionName, content);
      } catch (error) {
        // Best effort: the write's error is the one to report.
        await this.dropOrphanSidecar(versionPath).catch(() => undefined);
        throw error;
      }
      // A sidecar at this name (a replaced same-second version's, or one a failed save left) would label this version.
      await this.fs.delete(sidecarPath);
      return;
    }
    const previousSidecar = (await this.fs.stat(sidecarPath)) === undefined ? undefined : await this.fs.readFile(sidecarPath).catch(() => undefined);
    try {
      await this.fs.writeFile(sidecarPath, new TextEncoder().encode(serializeSidecar(meta)));
      await this.writeThenRename(dir, versionName, content);
    } catch (error) {
      // Best effort again.
      await this.restoreSidecar(versionPath, previousSidecar).catch(() => undefined);
      throw error;
    }
  }

  /**
   * After a failed write, puts `previous` back as the sidecar when the version it labelled is still there, and deletes
   * the sidecar otherwise. The adapter's rename deletes an existing version before it moves the new one in, so a failed
   * rename can leave the old version gone, and its sidecar would label nothing.
   */
  private async restoreSidecar(versionPath: string, previous: Uint8Array | undefined): Promise<void> {
    const sidecarPath = versionPath + META_SUFFIX;
    const versionKept = (await this.fs.stat(versionPath).catch(() => undefined)) !== undefined;
    if (previous !== undefined && versionKept) {
      await this.fs.writeFile(sidecarPath, previous);
    } else {
      await this.fs.delete(sidecarPath);
    }
  }

  /** Deletes the sidecar of a version file that no longer exists. */
  private async dropOrphanSidecar(versionPath: string): Promise<void> {
    if ((await this.fs.stat(versionPath)) === undefined) {
      await this.fs.delete(versionPath + META_SUFFIX);
    }
  }

  /** Writes a temp file next to the final one and renames it, so a reader never sees half a version. */
  private async writeThenRename(dir: string, versionName: string, content: Uint8Array): Promise<void> {
    const versionPath = this.path.join(dir, versionName);
    const tempPath = this.path.join(dir, tempFileName(versionName, randomBytes(4).toString('hex')));
    try {
      await this.fs.writeFile(tempPath, content);
      await this.fs.rename(tempPath, versionPath);
    } catch (error) {
      await this.fs.delete(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /** Whether `content` equals the bytes of `version`. Sizes first, so a different size reads nothing. */
  private async sameAsVersion(version: Version, content: Uint8Array): Promise<boolean> {
    const stat = await this.fs.stat(version.versionPath);
    return stat !== undefined && stat.size === content.byteLength && sameBytes(await this.fs.readFile(version.versionPath), content);
  }

  // Listing and deleting. These never queue, so queued methods can call them.

  /** The versions of the file at `loc`, newest first. */
  private async versionsOf(loc: FileLocation): Promise<Version[]> {
    const entries = await this.fs.readDirectory(loc.versionDir);
    const versions = await versionsInEntries(this.folderDeps, loc.versionDir, entries, (parsed) =>
      parsed.name === loc.name && parsed.ext === loc.ext ? loc.sourcePath : undefined,
    );
    return newestFirst(versions);
  }

  /**
   * Deletes versions and their sidecars, then (with `pruneFolders`) the folders that became empty. Returns the source
   * paths touched.
   */
  private async removeVersions(versions: readonly Version[], pruneFolders = true): Promise<string[]> {
    const sourcePaths = new Set<string>();
    const dirs = new Set<string>();
    for (const version of versions) {
      await this.deleteWithSidecar(version.versionPath);
      sourcePaths.add(version.sourcePath);
      dirs.add(this.path.dirname(version.versionPath));
    }
    for (const dir of pruneFolders ? dirs : []) {
      const root = splitStoragePath(dir, this.projects(), this.currentTarget, this.path)?.storageRoot;
      if (root !== undefined) {
        await removeEmptyFolders(this.folderDeps, dir, root);
      }
    }
    return [...sourcePaths];
  }

  private async deleteWithSidecar(versionPath: string): Promise<void> {
    await this.fs.delete(versionPath);
    await this.fs.delete(versionPath + META_SUFFIX);
  }

  /** Each storage root in use with the way back from its folders to source folders, in `storageRoots()` order. */
  private rootsWithSources(): { root: string; sourceDirOf: (relativeDir: string) => string }[] {
    const projectRoots = this.projects().map((project) => ({
      root: projectStorageRoot(project, this.currentTarget, this.path),
      sourceDirOf: (relativeDir: string) => joinRelative(project.root, relativeDir, this.path),
    }));
    const external = { root: externalRoot(this.currentTarget, this.path), sourceDirOf: (relativeDir: string) => externalSourceDir(relativeDir, this.path) };
    return [...projectRoots, external];
  }
}
