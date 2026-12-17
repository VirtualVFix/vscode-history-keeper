// The built-in excludes in the verdict: a fixed list always applied under the user's `historyKeeper.exclude`, which
// adds its own patterns on top, and `!` entries in that setting that take files back from both lists. A take-back only
// answers `exclude`: the dot rule still keeps a dot file out, and only `includeDotFiles` lifts it. The list itself is
// pinned in builtInExcludeList.test.ts.
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import { posix, win32 } from 'node:path';
import { historyVerdict, matchesExclude, type HistoryRuleInput } from '../../../src/core/rules/historyRules';
import { DEFAULT_SETTINGS } from '../../../src/model';

/** The project the files below live in. */
const ROOT = '/w/app';

/**
 * The rule inputs for a file of the project at `/w/app` with an empty user list and the dot rule off, so a verdict comes
 * from the built-in list alone unless the overrides say otherwise. The path comes from a POSIX host.
 */
function input(overrides: Partial<HistoryRuleInput> = {}): HistoryRuleInput {
  return {
    path: `${ROOT}/src/main.ts`,
    enabled: 'always',
    exclude: [],
    excludeDotFiles: false,
    includeDotFiles: [],
    projectRoot: ROOT,
    isHistoryPath: false,
    pathApi: posix,
    ...overrides,
  };
}

/** The verdict of a file of the project at `/w/app`, by its path inside the project. */
function projectVerdict(inside: string, overrides: Partial<HistoryRuleInput> = {}): string {
  return historyVerdict(input({ path: `${ROOT}/${inside}`, ...overrides }));
}

/** The verdict of a file outside every project, by its full path. */
function outsideVerdict(path: string, overrides: Partial<HistoryRuleInput> = {}): string {
  return historyVerdict(input({ path, projectRoot: undefined, ...overrides }));
}

/** The verdict of a file of the project at `C:\w\app` on a Windows host. */
function winVerdict(path: string, overrides: Partial<HistoryRuleInput> = {}): string {
  return historyVerdict(input({ pathApi: win32, path, projectRoot: 'C:\\w\\app', ...overrides }));
}

/** The verdict, or a failed assertion that names what `historyVerdict` threw. */
function verdictWithoutThrow(rule: HistoryRuleInput): string {
  try {
    return historyVerdict(rule);
  } catch (error) {
    assert.fail(`historyVerdict threw: ${String(error)}`);
  }
}

/** Files that a built-in pattern keeps out, by their path inside the project, with the group of that pattern. */
const ONE_PER_GROUP: readonly (readonly [string, string])[] = [
  ['Common', 'build/x.js'],
  ['Common', 'bin/run.sh'],
  ['Common', 'logs/app.log'],
  ['Common', '.DS_Store'],
  ['Python', '__pycache__/m.pyc'],
  ['Python', 'pkg.egg-info/PKG-INFO'],
  ['TS/JS', 'node_modules/a.js'],
  ['TS/JS', 'x.tsbuildinfo'],
  ['TS/JS', 'a.js.map'],
  ['C/C++', 'obj/a.o'],
  ['C/C++', 'CMakeFiles/x.txt'],
  ['C/C++', 'cmake-build-debug/x'],
  ['C/C++', 'CMakeCache.txt'],
  ['Go', 'vendor/m.go'],
  ['Go', 'pkg/x.test'],
  ['Rust', 'target/a.rlib'],
  ['Rust', 'lib.rmeta'],
  ['JVM', 'A.class'],
  ['JVM', '.gradle/caches/x.bin'],
];

describe('historyVerdict: the built-in excludes with an empty user list', () => {
  for (const [group, inside] of ONE_PER_GROUP) {
    it(`gives excluded for ${inside} (${group})`, () => {
      assert.equal(projectVerdict(inside), 'excluded');
    });
  }

  it('keeps an ordinary project file, src/main.ts', () => {
    assert.equal(projectVerdict('src/main.ts'), 'keep');
  });

  it('gives excluded for a built-in folder deep in the project, packages/a/build/x.js', () => {
    assert.equal(projectVerdict('packages/a/build/x.js'), 'excluded');
  });

  it('keeps names that only contain a built-in name: builder.ts, binary.ts, a.test.ts, rebuild/x.ts, vendors.md, map.ts', () => {
    for (const inside of ['src/builder.ts', 'src/binary.ts', 'src/a.test.ts', 'rebuild/x.ts', 'docs/vendors.md', 'src/map.ts']) {
      assert.equal(projectVerdict(inside), 'keep', inside);
    }
  });

  it('keeps a file of a project that sits under a folder named build, checked by its path inside the project', () => {
    assert.equal(historyVerdict(input({ path: '/w/build/app/src/a.ts', projectRoot: '/w/build/app' })), 'keep');
  });

  it('gives excluded for an outside file under a built-in folder, by its full path: /home/u/bin/run.sh', () => {
    assert.equal(outsideVerdict('/home/u/bin/run.sh'), 'excluded');
  });

  it('gives excluded for a built-in folder under a non-ASCII folder, документы/build/x.js', () => {
    assert.equal(projectVerdict('документы/build/x.js'), 'excluded');
  });

  it('gives excluded for a Windows path under a built-in folder, C:\\w\\app\\vendor\\m.go', () => {
    assert.equal(winVerdict('C:\\w\\app\\vendor\\m.go'), 'excluded');
  });

  it('applies the built-ins in matchesExclude too, with an empty user list', () => {
    assert.equal(matchesExclude(`${ROOT}/build/x.js`, [], ROOT, posix), true);
  });

  it('keeps .vscode/settings.json out with the default settings, by the built-in list', () => {
    const verdict = projectVerdict('.vscode/settings.json', {
      exclude: DEFAULT_SETTINGS.exclude,
      excludeDotFiles: DEFAULT_SETTINGS.excludeDotFiles,
      includeDotFiles: DEFAULT_SETTINGS.includeDotFiles,
    });
    assert.equal(verdict, 'excluded');
  });
});

describe('historyVerdict: user patterns on top of the built-ins', () => {
  it('gives excluded for a file a user pattern matches, a.tmp with **/*.tmp', () => {
    assert.equal(projectVerdict('a.tmp', { exclude: ['**/*.tmp'] }), 'excluded');
  });

  it('keeps the built-ins when the user list is not empty: build/x.js with **/*.tmp', () => {
    assert.equal(projectVerdict('build/x.js', { exclude: ['**/*.tmp'] }), 'excluded');
  });

  it('keeps a file neither list matches, src/main.ts with **/*.tmp', () => {
    assert.equal(projectVerdict('src/main.ts', { exclude: ['**/*.tmp'] }), 'keep');
  });
});

describe('historyVerdict: ! entries take files back', () => {
  it('takes back a built-in: build/x.js with !**/build/**', () => {
    assert.equal(projectVerdict('build/x.js', { exclude: ['!**/build/**'] }), 'keep');
  });

  it('takes back only what it matches: bin/run.sh stays out with !**/build/**', () => {
    assert.equal(projectVerdict('bin/run.sh', { exclude: ['!**/build/**'] }), 'excluded');
  });

  it("takes back a user pattern's match: keep.tmp with **/*.tmp and !**/keep.tmp", () => {
    assert.equal(projectVerdict('keep.tmp', { exclude: ['**/*.tmp', '!**/keep.tmp'] }), 'keep');
  });

  it("leaves the rest of a user pattern's matches out: other.tmp with **/*.tmp and !**/keep.tmp", () => {
    assert.equal(projectVerdict('other.tmp', { exclude: ['**/*.tmp', '!**/keep.tmp'] }), 'excluded');
  });

  it('takes back whatever its place in the list: !**/keep.tmp before **/*.tmp', () => {
    assert.equal(projectVerdict('keep.tmp', { exclude: ['!**/keep.tmp', '**/*.tmp'] }), 'keep');
  });

  it('changes nothing for a file no exclude matches: src/main.ts with !**/*.ts', () => {
    assert.equal(projectVerdict('src/main.ts', { exclude: ['!**/*.ts'] }), 'keep');
  });

  it('takes back an outside file by its full path: /tmp/build/x.js with !**/build/**', () => {
    assert.equal(outsideVerdict('/tmp/build/x.js', { exclude: ['!**/build/**'] }), 'keep');
  });

  it('takes back with an absolute pattern: /w/app/build/x.js with !/w/app/build/**', () => {
    assert.equal(projectVerdict('build/x.js', { exclude: ['!/w/app/build/**'] }), 'keep');
  });

  it('does not match an absolute take-back against the path inside the project: build/x.js with !/build/**', () => {
    assert.equal(projectVerdict('build/x.js', { exclude: ['!/build/**'] }), 'excluded');
  });

  it('takes back with a pattern that starts with ~', () => {
    const home = os.homedir().replace(/\\/g, '/');
    const root = `${home}/proj`;
    assert.equal(historyVerdict(input({ path: `${root}/build/x.js`, projectRoot: root, exclude: ['!~/proj/build/**'] })), 'keep');
  });

  it('takes back a Windows path with a relative pattern: C:\\w\\app\\build\\x.js with !**/build/**', () => {
    assert.equal(winVerdict('C:\\w\\app\\build\\x.js', { exclude: ['!**/build/**'] }), 'keep');
  });

  it('takes back a Windows path spelled c: with a drive letter pattern spelled C:', () => {
    const verdict = historyVerdict(input({ pathApi: win32, path: 'c:\\w\\app\\build\\x.js', projectRoot: 'c:\\w\\app', exclude: ['!C:/w/app/build/**'] }));
    assert.equal(verdict, 'keep');
  });

  it('takes back a non-ASCII folder: сборка/build/x.js with !**/сборка/**', () => {
    assert.equal(projectVerdict('сборка/build/x.js', { exclude: ['!**/сборка/**'] }), 'keep');
  });

  it('takes back once when the same ! entry is listed twice', () => {
    assert.equal(projectVerdict('build/x.js', { exclude: ['!**/build/**', '!**/build/**'] }), 'keep');
  });

  it('takes back next to an empty pattern, without throwing', () => {
    assert.equal(verdictWithoutThrow(input({ path: `${ROOT}/build/x.js`, exclude: ['', '!**/build/**'] })), 'keep');
  });

  it('applies take-backs in matchesExclude too: build/x.js with !**/build/** matches nothing', () => {
    assert.equal(matchesExclude(`${ROOT}/build/x.js`, ['!**/build/**'], ROOT, posix), false);
  });

  it('still puts historyPath first: a history path with !**/.history/** is historyPath', () => {
    assert.equal(projectVerdict('.history/src/main_20261201090000.ts', { isHistoryPath: true, exclude: ['!**/.history/**'] }), 'historyPath');
  });

  it('still puts disabled before a take-back: build/x.js with !**/build/** and enabled never', () => {
    assert.equal(projectVerdict('build/x.js', { enabled: 'never', exclude: ['!**/build/**'] }), 'disabled');
  });
});

describe('historyVerdict: ! entries that match nothing', () => {
  it('reads ! alone as matching nothing: build/x.js stays out', () => {
    assert.equal(verdictWithoutThrow(input({ path: `${ROOT}/build/x.js`, exclude: ['!'] })), 'excluded');
  });

  it('reads ! alone as matching nothing: src/main.ts is kept', () => {
    assert.equal(verdictWithoutThrow(input({ path: `${ROOT}/src/main.ts`, exclude: ['!'] })), 'keep');
  });

  it('reads !!**/build/** as matching nothing: build/x.js stays out', () => {
    assert.equal(verdictWithoutThrow(input({ path: `${ROOT}/build/x.js`, exclude: ['!!**/build/**'] })), 'excluded');
  });

  it('reads !!**/build/** as matching nothing, not as everything but build: a.tmp stays out with **/*.tmp', () => {
    assert.equal(verdictWithoutThrow(input({ path: `${ROOT}/a.tmp`, exclude: ['**/*.tmp', '!!**/build/**'] })), 'excluded');
  });

  it('reads !!**/build/** as matching nothing, not as everything but build: lib.so stays out', () => {
    assert.equal(verdictWithoutThrow(input({ path: `${ROOT}/lib.so`, exclude: ['!!**/build/**'] })), 'excluded');
  });
});

describe('historyVerdict: ! entries and the dot rule', () => {
  /** A file of the project with the dot rule on and no exceptions. */
  function dotVerdict(inside: string, overrides: Partial<HistoryRuleInput> = {}): string {
    return projectVerdict(inside, { excludeDotFiles: true, includeDotFiles: [], ...overrides });
  }

  it('does not lift the dot rule: .env with !**/.env is dotFile', () => {
    assert.equal(dotVerdict('.env', { exclude: ['!**/.env'] }), 'dotFile');
  });

  it('takes a built-in dot folder back from exclude only: .venv/x.py with !**/.venv/** is dotFile', () => {
    assert.equal(dotVerdict('.venv/x.py', { exclude: ['!**/.venv/**'] }), 'dotFile');
  });

  it('keeps .venv/x.py with !**/.venv/** and an includeDotFiles exception for it', () => {
    assert.equal(dotVerdict('.venv/x.py', { exclude: ['!**/.venv/**'], includeDotFiles: ['**/.venv/**'] }), 'keep');
  });

  it('keeps .venv/x.py out with an includeDotFiles exception but no take-back, since exclude wins', () => {
    assert.equal(dotVerdict('.venv/x.py', { includeDotFiles: ['**/.venv/**'] }), 'excluded');
  });
});
