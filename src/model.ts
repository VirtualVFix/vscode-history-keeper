// Shared types of History Keeper. No `vscode` import, so core modules and unit tests can use them.

/** Which saved files get history. */
export type EnabledMode = 'never' | 'always' | 'workspace';

/** Where versions of project files live: `.history` in each project, or one folder for all projects. */
export type StorageMode = 'project' | 'folder';

/** Which changes made outside VS Code get a version. */
export type CaptureMode = 'off' | 'tracked' | 'all';

/** Where new versions are written: into one zip per storage root and month, or as plain files. Both are always read. */
export type ArchiveMode = 'monthly' | 'off';

/** Where the History view shows. */
export type TreeLocation = 'explorer' | 'historyKeeper';

/** How a version came to be. Only `save` versions have no sidecar. */
export type VersionKind = 'save' | 'original' | 'disk' | 'beforeRestore' | 'checkpoint';

/** Every `VersionKind`, in the order the docs list them. */
export const VERSION_KINDS: readonly VersionKind[] = ['save', 'original', 'disk', 'beforeRestore', 'checkpoint'];

/** Who wrote a version, when it wasn't History Keeper on the user's behalf. */
export type VersionSource = 'agent';

/** A project: one folder of the workspace. */
export interface ProjectInfo {
  /** The workspace folder's name. */
  readonly name: string;
  /** Absolute path of the folder as `Uri.fsPath` gives it, without a trailing separator. */
  readonly root: string;
}

/** Where one file's versions live. */
export interface FileLocation {
  /** Absolute path of the source file. */
  readonly sourcePath: string;
  /** The project that holds the file, or undefined for a file outside every workspace folder. */
  readonly project?: ProjectInfo;
  /** Absolute path of the storage root: `<project>/.history`, `<folder>/<name>-<hash>` or `<folder>/_external`. */
  readonly storageRoot: string;
  /** Absolute path of the folder inside the storage root that holds this file's versions. */
  readonly versionDir: string;
  /** The source file's name without its extension, split like Node's `path.parse`. */
  readonly name: string;
  /** The source file's extension with its dot, or `''`. */
  readonly ext: string;
}

/** What a sidecar `<version file>.meta.json` holds. */
export interface VersionMeta {
  readonly kind: VersionKind;
  /** One line the user or agent wrote about the version. */
  readonly note?: string;
  /** The SHA-256 (hex) of the whole trimmed note, set only when `note` was cut to the part that is shown. Never stored or shown. */
  readonly noteDigest?: string;
  readonly source?: VersionSource;
}

/** One saved copy of a file. */
export interface Version {
  /** Absolute path of the file this is a version of. */
  readonly sourcePath: string;
  /**
   * Absolute path of the copy. A plain version: `<versionDir>/<name>_<timestamp><ext>`. An archived version: a path
   * through its month's archive, `<storageRoot>/history-YYYY-MM.zip/<folder>/<name>_<timestamp><ext>`, the folder being
   * the version folder relative to the storage root. The extension stays last either way.
   */
  readonly versionPath: string;
  /** 14 digits, `yyyyMMddHHmmss` in local time, as in the file name. */
  readonly timestamp: string;
  /** The timestamp as milliseconds since the epoch, read as local time. */
  readonly time: number;
  readonly kind: VersionKind;
  readonly note?: string;
  /** As in `VersionMeta`: tells two cut notes apart. */
  readonly noteDigest?: string;
  readonly source?: VersionSource;
  /** The version's size in bytes, when known: always for an archived version (from its archive's directory). */
  readonly size?: number;
}

/** A file that has history in a project. */
export interface FileHistory {
  readonly sourcePath: string;
  readonly project: ProjectInfo;
  /** Newest first. */
  readonly versions: readonly Version[];
  /** True when the source file no longer exists. */
  readonly deleted: boolean;
}

/** What the History view lists. */
export type TreeFilter =
  | { readonly kind: 'currentFile' }
  | { readonly kind: 'all' }
  | { readonly kind: 'specificFile'; readonly pattern: string }
  | { readonly kind: 'deletedFiles' };

/** The kind of a `TreeFilter`, as the `historyKeeper.filter` context key holds it. */
export type TreeFilterKind = TreeFilter['kind'];

/** Every `historyKeeper.*` setting, read and checked. */
export interface Settings {
  readonly enabled: EnabledMode;
  readonly storageMode: StorageMode;
  /** As the user wrote it, `~` not expanded yet. Empty means the extension's own storage. */
  readonly storageFolder: string;
  readonly storageArchive: ArchiveMode;
  readonly exclude: readonly string[];
  /** Keep files out of the history when a folder or file name in their path starts with a dot. */
  readonly excludeDotFiles: boolean;
  /** Globs that lift the dot rule for the files they match, matched like `exclude`. `exclude` still wins. */
  readonly includeDotFiles: readonly string[];
  /** 0 keeps everything. */
  readonly daysLimit: number;
  /** 0 means no limit. */
  readonly maxVersionsPerFile: number;
  /** 0 means no limit. */
  readonly maxFileSizeMB: number;
  /** Seconds of the version window: a file keeps its first version and the state at the end of each window. 0 keeps every change. */
  readonly mergeWindow: number;
  readonly skipUnchanged: boolean;
  readonly saveOriginal: boolean;
  readonly trackRenames: boolean;
  readonly captureExternalChanges: CaptureMode;
  /** Watch files outside the workspace folders that are open or got a version in this window, for changes made outside VS Code. */
  readonly watchOutsideFiles: boolean;
  readonly suggestIgnore: boolean;
  /** Empty uses VS Code's language. */
  readonly dateLocale: string;
  readonly treeLocation: TreeLocation;
  readonly treePageSize: number;
  /** Measure the store's work and show it on the metrics page. Off by default; while off nothing is measured. */
  readonly metricsEnabled: boolean;
}

/** The defaults, the same as `package.json`. `test/unit/manifest.test.ts` keeps them in step. */
export const DEFAULT_SETTINGS: Settings = {
  enabled: 'always',
  storageMode: 'project',
  storageFolder: '',
  storageArchive: 'monthly',
  exclude: [
    '**/.history/**',
    '**/.vscode/**',
    '**/node_modules/**',
    '**/typings/**',
    '**/out/**',
    '**/Code/User/**',
    '**/.git/**',
    '**/.playwright-mcp/**',
    '**/__pycache__/**',
    '**/*.pyc',
    '**/*.pyo',
    '**/.venv/**',
    '**/venv/**',
    '**/.pytest_cache/**',
    '**/.mypy_cache/**',
    '**/.ruff_cache/**',
    '**/dist/**',
    '**/target/**',
    '**/coverage/**',
    '**/.next/**',
    '**/.cache/**',
    '**/.gradle/**',
    '**/.idea/**',
    '**/.vscode-test/**',
    '**/*.log',
    '**/*.class',
    '**/*.o',
    '**/.DS_Store',
  ],
  excludeDotFiles: true,
  includeDotFiles: ['**/.github/**', '**/.gitignore', '**/.gitattributes', '**/.editorconfig', '**/.env.example', '**/.prettierrc*', '**/.eslintrc*'],
  daysLimit: 30,
  maxVersionsPerFile: 0,
  maxFileSizeMB: 5,
  mergeWindow: 5,
  skipUnchanged: true,
  saveOriginal: true,
  trackRenames: true,
  captureExternalChanges: 'tracked',
  watchOutsideFiles: true,
  suggestIgnore: true,
  dateLocale: '',
  treeLocation: 'historyKeeper',
  treePageSize: 10,
  metricsEnabled: false,
};

/** Name of the history folder inside a project in `project` mode. */
export const PROJECT_HISTORY_FOLDER = '.history';

/** Folder inside the storage folder for files outside every workspace folder. */
export const EXTERNAL_FOLDER = '_external';

/** File in each `folder` mode storage root that says which project it belongs to. */
export const PROJECT_FILE = 'project.json';

/** Suffix of a version's sidecar, appended to the version's own file name. */
export const META_SUFFIX = '.meta.json';

/** Subfolder of the extension's global storage used when `storage.folder` is empty. */
export const DEFAULT_STORAGE_SUBFOLDER = 'history';
