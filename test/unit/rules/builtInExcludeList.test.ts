// The built-in exclude list itself: the groups the README lists, the plan's patterns in the plan's order, and the
// 0.3.0 default of `historyKeeper.exclude` kept whole, so a user who never set it loses nothing.
import * as assert from 'node:assert/strict';
import { BUILT_IN_EXCLUDE_GROUPS, BUILT_IN_EXCLUDES } from '../../../src/core/rules/builtInExcludes';
import { DEFAULT_SETTINGS } from '../../../src/model';

/** The built-in list group by group, as the plan gives it (plans/vscode-history-keeper.md, "Built-in list"). */
const PLAN_GROUPS: readonly (readonly [string, readonly string[]])[] = [
  [
    'Common',
    ['**/.history/**', '**/.vscode/**', '**/Code/User/**', '**/.git/**', '**/.idea/**', '**/.playwright-mcp/**', '**/.cache/**', '**/*.log', '**/.DS_Store', '**/build/**', '**/bin/**'],
  ],
  [
    'Python',
    [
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
  ],
  [
    'TS/JS',
    [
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
  ],
  [
    'C/C++',
    ['**/*.o', '**/*.obj', '**/*.a', '**/*.lib', '**/*.so', '**/*.dylib', '**/*.dll', '**/*.exe', '**/*.pdb', '**/*.gch', '**/*.pch', '**/CMakeFiles/**', '**/cmake-build-*/**', '**/CMakeCache.txt'],
  ],
  ['Go', ['**/vendor/**', '**/*.test']],
  ['Rust', ['**/target/**', '**/*.rlib', '**/*.rmeta']],
  ['JVM', ['**/.gradle/**', '**/*.class']],
];

/** The default of `historyKeeper.exclude` in 0.3.0, before the list moved into the code. */
const DEFAULT_EXCLUDE_0_3_0 = [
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
];

describe('BUILT_IN_EXCLUDE_GROUPS and BUILT_IN_EXCLUDES', () => {
  it('names the groups Common, Python, TS/JS, C/C++, Go, Rust and JVM, in that order', () => {
    assert.deepEqual(
      BUILT_IN_EXCLUDE_GROUPS.map((group) => group.name),
      PLAN_GROUPS.map(([name]) => name),
    );
  });

  for (const [name, patterns] of PLAN_GROUPS) {
    it(`gives the ${name} group exactly the plan's patterns, in order`, () => {
      const group = BUILT_IN_EXCLUDE_GROUPS.find((candidate) => candidate.name === name);
      assert.ok(group, `no group ${name}`);
      assert.deepEqual([...group.patterns], patterns);
    });
  }

  it("makes BUILT_IN_EXCLUDES every group's patterns, in group order", () => {
    assert.deepEqual([...BUILT_IN_EXCLUDES], PLAN_GROUPS.flatMap(([, patterns]) => patterns));
  });

  it('lists no pattern twice', () => {
    assert.deepEqual(
      BUILT_IN_EXCLUDES.filter((pattern, index) => BUILT_IN_EXCLUDES.indexOf(pattern) !== index),
      [],
    );
  });

  it('holds every pattern of the 0.3.0 default of historyKeeper.exclude, so no file that was kept out gets history now', () => {
    assert.deepEqual(
      DEFAULT_EXCLUDE_0_3_0.filter((pattern) => !BUILT_IN_EXCLUDES.includes(pattern)),
      [],
    );
  });

  it('starts every pattern with **/, so it matches a path inside the project and never names a full path', () => {
    assert.deepEqual(
      BUILT_IN_EXCLUDES.filter((pattern) => !pattern.startsWith('**/')),
      [],
    );
  });

  it('leaves the default of historyKeeper.exclude empty, since the built-in list applies on its own', () => {
    assert.deepEqual(DEFAULT_SETTINGS.exclude, []);
  });
});
