// The list of files that never get history, applied under the user's `historyKeeper.exclude`. No `vscode` import.

/** One group of the built-in list, as the README lists it. */
export interface BuiltInExcludeGroup {
  readonly name: string;
  readonly patterns: readonly string[];
}

/** The built-in list by group: Common, Python, TS/JS, C/C++, Go, Rust, JVM. */
export const BUILT_IN_EXCLUDE_GROUPS: readonly BuiltInExcludeGroup[] = [
  {
    name: 'Common',
    patterns: ['**/.history/**', '**/.vscode/**', '**/Code/User/**', '**/.git/**', '**/.idea/**', '**/.playwright-mcp/**', '**/.cache/**', '**/*.log', '**/.DS_Store', '**/build/**', '**/bin/**'],
  },
  {
    name: 'Python',
    patterns: [
      '**/__pycache__/**',
      '**/*.pyc',
      '**/*.pyo',
      '**/.venv/**',
      '**/venv/**',
      '**/.pytest_cache/**',
      '**/.mypy_cache/**',
      '**/.ruff_cache/**',
      '**/.tox/**',
      '**/.nox/**',
      '**/*.egg-info/**',
      '**/.ipynb_checkpoints/**',
      '**/htmlcov/**',
    ],
  },
  {
    name: 'TS/JS',
    patterns: [
      '**/node_modules/**',
      '**/out/**',
      '**/dist/**',
      '**/coverage/**',
      '**/typings/**',
      '**/.next/**',
      '**/.nuxt/**',
      '**/.svelte-kit/**',
      '**/.turbo/**',
      '**/.parcel-cache/**',
      '**/.vscode-test/**',
      '**/*.tsbuildinfo',
      '**/*.js.map',
    ],
  },
  {
    name: 'C/C++',
    patterns: ['**/*.o', '**/*.obj', '**/*.a', '**/*.lib', '**/*.so', '**/*.dylib', '**/*.dll', '**/*.exe', '**/*.pdb', '**/*.gch', '**/*.pch', '**/CMakeFiles/**', '**/cmake-build-*/**', '**/CMakeCache.txt'],
  },
  { name: 'Go', patterns: ['**/vendor/**', '**/*.test'] },
  { name: 'Rust', patterns: ['**/target/**', '**/*.rlib', '**/*.rmeta'] },
  { name: 'JVM', patterns: ['**/.gradle/**', '**/*.class'] },
];

/** Every built-in pattern, in group order. */
export const BUILT_IN_EXCLUDES: readonly string[] = BUILT_IN_EXCLUDE_GROUPS.flatMap((group) => group.patterns);
