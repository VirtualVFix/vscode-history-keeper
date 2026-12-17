// historyVerdict decides whether a file gets history; matchesExclude checks the exclude globs on a file's path inside its project, or on the absolute path.
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import { posix, win32 } from 'node:path';
import picomatch from 'picomatch';
import { historyVerdict, matchesExclude, type HistoryRuleInput } from '../../../src/core/rules/historyRules';
import { DEFAULT_SETTINGS } from '../../../src/model';

/**
 * The rule inputs with the dot rule off, so the tests written before it keep their meaning. The path comes from a
 * POSIX host unless the overrides pass `pathApi: win32`.
 */
function input(overrides: Partial<HistoryRuleInput> = {}): HistoryRuleInput {
  return {
    path: '/p/src/main.ts',
    enabled: 'always',
    exclude: [],
    excludeDotFiles: false,
    includeDotFiles: [],
    projectRoot: '/p',
    isHistoryPath: false,
    pathApi: posix,
    ...overrides,
  };
}

/** `matchesExclude` for a path from a POSIX host. */
/**
 * `run`'s result while the host reads as Windows: `process.platform` is `win32`, and so is `navigator.platform` where
 * the runtime has a `navigator`. Both are put back afterwards, even when `run` throws.
 */
function asWindowsHost<T>(run: () => T): T {
  const nav: object | undefined = (globalThis as { navigator?: object }).navigator;
  const processPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(processPlatform, 'setup: process.platform has no descriptor');
  const ownNavPlatform = nav === undefined ? undefined : Object.getOwnPropertyDescriptor(nav, 'platform');
  Object.defineProperty(process, 'platform', { ...processPlatform, value: 'win32' });
  if (nav !== undefined) {
    Object.defineProperty(nav, 'platform', { value: 'Win32', configurable: true });
  }
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'platform', processPlatform);
    if (nav !== undefined) {
      if (ownNavPlatform === undefined) {
        Reflect.deleteProperty(nav, 'platform');
      } else {
        Object.defineProperty(nav, 'platform', ownNavPlatform);
      }
    }
  }
}

function matchesPosix(path: string, exclude: readonly string[], projectRoot?: string): boolean {
  return matchesExclude(path, exclude, projectRoot, posix);
}

/** `matchesExclude` for a path from a Windows host. */
function matchesWin(path: string, exclude: readonly string[], projectRoot?: string): boolean {
  return matchesExclude(path, exclude, projectRoot, win32);
}

describe('historyVerdict', () => {
  it('keeps a workspace file with the defaults', () => {
    assert.equal(historyVerdict(input()), 'keep');
  });

  it('gives disabled for every file when enabled is never', () => {
    assert.equal(historyVerdict(input({ enabled: 'never' })), 'disabled');
    assert.equal(historyVerdict(input({ enabled: 'never', projectRoot: undefined })), 'disabled');
  });

  it('keeps a file outside the workspace when enabled is always', () => {
    assert.equal(historyVerdict(input({ path: '/tmp/notes.txt', projectRoot: undefined })), 'keep');
  });

  it('gives outsideWorkspace for a file outside the workspace when enabled is workspace', () => {
    assert.equal(historyVerdict(input({ path: '/tmp/notes.txt', enabled: 'workspace', projectRoot: undefined })), 'outsideWorkspace');
  });

  it('keeps a file inside the workspace when enabled is workspace', () => {
    assert.equal(historyVerdict(input({ enabled: 'workspace' })), 'keep');
  });

  it('gives historyPath for a history path even when exclude is empty', () => {
    assert.equal(historyVerdict(input({ path: '/p/.history/src/main_20261129120501.ts', isHistoryPath: true })), 'historyPath');
  });

  // The paths below avoid the built-in excludes, so each verdict comes from the pattern the test gives.
  it('gives excluded when an exclude glob matches the absolute path', () => {
    assert.equal(historyVerdict(input({ path: '/p/generated/a.js', exclude: ['**/generated/**'] })), 'excluded');
  });

  it('gives excluded for a file outside the workspace that matches exclude when enabled is always', () => {
    assert.equal(historyVerdict(input({ path: '/tmp/build.txt', projectRoot: undefined, exclude: ['**/*.txt'] })), 'excluded');
  });

  it('keeps a file no exclude glob matches', () => {
    assert.equal(historyVerdict(input({ exclude: ['**/node_modules/**', '**/*.log'] })), 'keep');
  });

  it('puts historyPath before disabled', () => {
    assert.equal(historyVerdict(input({ enabled: 'never', isHistoryPath: true })), 'historyPath');
  });

  it('puts historyPath before outsideWorkspace and excluded', () => {
    const verdict = historyVerdict(
      input({ path: '/h/x/main.ts', enabled: 'workspace', projectRoot: undefined, isHistoryPath: true, exclude: ['**/*.ts'] }),
    );
    assert.equal(verdict, 'historyPath');
  });

  it('puts disabled before excluded', () => {
    assert.equal(historyVerdict(input({ enabled: 'never', exclude: ['**/*.ts'] })), 'disabled');
  });

  it('puts outsideWorkspace before excluded', () => {
    const verdict = historyVerdict(input({ path: '/tmp/a.ts', enabled: 'workspace', projectRoot: undefined, exclude: ['**/*.ts'] }));
    assert.equal(verdict, 'outsideWorkspace');
  });
});

// The paths below avoid the built-in excludes, which `matchesExclude` applies too, so each match comes from the
// patterns the test gives.
describe('matchesExclude', () => {
  it('matches nothing when exclude is empty', () => {
    assert.equal(matchesPosix('/p/src/main.ts', []), false);
  });

  it('matches a globstar pattern against the absolute path', () => {
    assert.equal(matchesPosix('/p/generated/pkg/index.js', ['**/generated/**']), true);
  });

  it('does not match a path the pattern does not cover', () => {
    assert.equal(matchesPosix('/p/src/main.ts', ['**/node_modules/**']), false);
  });

  it('matches inside a dot folder because dot files count', () => {
    assert.equal(matchesPosix('/p/.github/x.ts', ['**/*.ts']), true);
  });

  it('matches a dot file by a wildcard name', () => {
    assert.equal(matchesPosix('/p/.env.local', ['**/*.local']), true);
  });

  it('matches a Windows path with backslashes against a forward-slash glob', () => {
    assert.equal(matchesWin('C:\\p\\generated\\a.js', ['**/generated/**']), true);
  });

  it('does not match a Windows path the glob does not cover', () => {
    assert.equal(matchesWin('C:\\p\\src\\a.js', ['**/node_modules/**']), false);
  });

  it('does not match an absolute path with a pattern that lacks a leading globstar', () => {
    assert.equal(matchesPosix('/p/notes.txt', ['*.txt']), false);
  });

  it('matches an absolute pattern', () => {
    assert.equal(matchesPosix('/p/gen/main.js', ['/p/gen/**']), true);
  });

  it('matches when any one of several patterns matches', () => {
    assert.equal(matchesPosix('/p/notes.txt', ['**/generated/**', '**/*.txt']), true);
  });

  it('matches the default history exclude against a file in .history', () => {
    assert.equal(matchesPosix('/p/.history/src/main_20261129120501.ts', ['**/.history/**']), true);
  });

  it('matches a path with non-ASCII folder names', () => {
    assert.equal(matchesPosix('/p/документы/generated/a.js', ['**/generated/**']), true);
  });
});

describe('matchesExclude inside a project', () => {
  const home = os.homedir().replace(/\\/g, '/');

  it('keeps a project file whose project sits under a folder named out', () => {
    const root = `${home}/out/app`;
    assert.equal(matchesPosix(`${root}/src/main.ts`, ['**/out/**'], root), false);
  });

  // `out` is a built-in folder, so the project's own folder below is `gen`: the match must come from the given pattern.
  it("excludes the project's own gen folder", () => {
    assert.equal(matchesPosix('/w/app/gen/x.js', ['**/gen/**'], '/w/app'), true);
  });

  it('excludes a nested gen folder of the project', () => {
    assert.equal(matchesPosix('/w/app/packages/a/gen/x.js', ['**/gen/**'], '/w/app'), true);
  });

  it('matches a pattern without a globstar against the path inside the project', () => {
    assert.equal(matchesPosix('/w/app/notes.txt', ['*.txt'], '/w/app'), true);
  });

  it('matches a project path given with backslashes', () => {
    assert.equal(matchesWin('C:\\w\\app\\gen\\x.js', ['**/gen/**'], 'C:\\w\\app'), true);
  });

  it('keeps a Windows project under a folder named out', () => {
    assert.equal(matchesWin('C:\\out\\app\\src\\a.ts', ['**/out/**'], 'C:\\out\\app'), false);
  });

  it('excludes a workspace file with an absolute pattern', () => {
    assert.equal(matchesPosix('/w/app/generated/a.ts', ['/w/app/generated/**'], '/w/app'), true);
  });

  it('excludes a workspace file with a pattern that starts with ~', () => {
    const root = `${home}/proj`;
    assert.equal(matchesPosix(`${root}/gen/a.ts`, ['~/proj/gen/**'], root), true);
  });

  it('excludes a workspace file with a drive letter pattern', () => {
    assert.equal(matchesWin('C:\\w\\app\\gen\\a.ts', ['C:/w/app/gen/**'], 'C:\\w\\app'), true);
  });

  it('does not match an absolute pattern against the path inside the project', () => {
    assert.equal(matchesPosix('/w/app/gen/a.ts', ['/gen/**'], '/w/app'), false);
  });

  it('excludes an outside settings file by its absolute path', () => {
    assert.equal(matchesPosix(`${home}/Library/Application Support/Code/User/settings.json`, ['**/Code/User/**']), true);
  });
});

describe('historyVerdict with a project root', () => {
  it('keeps a file of a project under a folder named out with the default excludes', () => {
    const verdict = historyVerdict(
      input({ path: '/w/out/app/src/main.ts', projectRoot: '/w/out/app', exclude: ['**/out/**', '**/node_modules/**'] }),
    );
    assert.equal(verdict, 'keep');
  });

  it("excludes a file in the project's gen folder", () => {
    assert.equal(historyVerdict(input({ path: '/w/app/gen/main.js', projectRoot: '/w/app', exclude: ['**/gen/**'] })), 'excluded');
  });

  it('matches an outside file by its absolute path', () => {
    assert.equal(historyVerdict(input({ path: '/tmp/gen/a.txt', projectRoot: undefined, exclude: ['**/gen/**'] })), 'excluded');
  });
});

/**
 * The rule inputs with the dot rule on and the default exceptions, for a file of the project at `/w/app` unless the
 * overrides say otherwise. `exclude` stays empty, so a verdict here comes from the dot rule alone.
 */
function dotInput(overrides: Partial<HistoryRuleInput> = {}): HistoryRuleInput {
  return input({ projectRoot: '/w/app', excludeDotFiles: true, includeDotFiles: DEFAULT_SETTINGS.includeDotFiles, ...overrides });
}

/** The verdict of a file of the project at `/w/app`, by its path inside the project, with the dot rule on. */
function projectVerdict(inside: string, overrides: Partial<HistoryRuleInput> = {}): string {
  return historyVerdict(dotInput({ path: `/w/app/${inside}`, ...overrides }));
}

/** The verdict of a file outside every project, by its full path, with the dot rule on. */
function outsideVerdict(path: string, overrides: Partial<HistoryRuleInput> = {}): string {
  return historyVerdict(dotInput({ path, projectRoot: undefined, ...overrides }));
}

/** The verdict of a file outside every project on a Windows host, by its full path, with the dot rule on. */
function winOutsideVerdict(path: string, overrides: Partial<HistoryRuleInput> = {}): string {
  return outsideVerdict(path, { pathApi: win32, ...overrides });
}

// HK-63: the names of a path are split by the separators of the platform it comes from. On POSIX a backslash is part
// of a name, so `report\.draft.txt` is one ordinary file; on Windows it separates `report` from `.draft.txt`.
describe('historyVerdict: names split by the source platform (HK-63)', () => {
  it('HK-63: keeps a POSIX project file whose name holds a backslash before a dot, report\\.draft.txt', () => {
    assert.equal(projectVerdict('report\\.draft.txt'), 'keep');
  });

  it('HK-63: keeps an outside POSIX file whose name holds a backslash before a dot', () => {
    assert.equal(outsideVerdict('/home/u/report\\.draft.txt'), 'keep');
  });

  it('HK-63: still gives dotFile for an outside POSIX file in a real hidden folder', () => {
    assert.equal(outsideVerdict('/home/u/.hidden/a.txt'), 'dotFile');
  });

  it('HK-63: still gives dotFile for a POSIX project file in a real hidden folder next to a backslash name', () => {
    assert.equal(projectVerdict('notes\\x/.hidden/a.txt'), 'dotFile');
  });

  it('HK-63: gives dotFile for the relative path sub\\.env from a Windows host', () => {
    assert.equal(winOutsideVerdict('sub\\.env'), 'dotFile');
  });

  it('HK-63: keeps the same string sub\\.env from a POSIX host, where it is one name', () => {
    assert.equal(outsideVerdict('sub\\.env'), 'keep');
  });

  it('HK-63: gives dotFile for C:\\x\\.env from a Windows host', () => {
    assert.equal(winOutsideVerdict('C:\\x\\.env'), 'dotFile');
  });

  it('HK-63: keeps C:\\w\\app\\report.draft.txt in a Windows project, a name with an inner dot', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\w\\app\\report.draft.txt', projectRoot: 'C:\\w\\app' })), 'keep');
  });

  it('HK-63: an exclude pattern still matches the POSIX backslash name', () => {
    assert.equal(projectVerdict('report\\.draft.txt', { exclude: ['**/*.txt'] }), 'excluded');
  });

  it('HK-63: an exclude pattern still matches a Windows path by its names', () => {
    assert.equal(matchesWin('C:\\w\\app\\gen\\x.js', ['**/gen/**'], 'C:\\w\\app'), true);
  });

  it('HK-63: an exclude folder pattern does not split a POSIX backslash name into folders', () => {
    assert.equal(matchesPosix('/w/app/out\\x.js', ['**/out/**'], '/w/app'), false);
  });

  // The glob library takes its own Windows mode from the host unless told (`navigator.platform` first, then
  // `process.platform`), and in that mode it turns every backslash of the path into a slash. Both are faked as Windows
  // for one fresh list, so its matchers are built and run under a Windows host.
  it('HK-63: a POSIX backslash name stays one name on a Windows host too: the platform, not the host, decides', () => {
    assert.equal(
      asWindowsHost(() => matchesPosix('/w/app/out\\x.js', ['**/out/**', '**/hk63-windows-host/**'], '/w/app')),
      false,
    );
  });

  it('HK-63 control: the faked Windows host is what the glob library sees', () => {
    assert.equal(
      asWindowsHost(() => picomatch('**/out/**', { dot: true })('/w/app/out\\x.js')),
      true,
    );
  });

  it('HK-63: an exception still lifts the dot rule for a POSIX file in a hidden folder', () => {
    assert.equal(outsideVerdict('/home/u/.config/app/a.json', { includeDotFiles: ['~/.config/app/**', '/home/u/.config/app/**'] }), 'keep');
  });
});

describe('historyVerdict: the dot rule (excludeDotFiles)', () => {
  it('gives dotFile for a dot file in a project, .env', () => {
    assert.equal(projectVerdict('.env'), 'dotFile');
  });

  it('gives dotFile for a dot file in a subfolder of a project, src/.env.local', () => {
    assert.equal(projectVerdict('src/.env.local'), 'dotFile');
  });

  it('gives dotFile for a file in a dot folder of a project, .claude/x.md', () => {
    assert.equal(projectVerdict('.claude/x.md'), 'dotFile');
  });

  it('gives dotFile for a file deep under a dot folder of a project, tools/.cache-x/a/b/c.ts', () => {
    assert.equal(projectVerdict('tools/.cache-x/a/b/c.ts'), 'dotFile');
  });

  it('keeps a project file with no dot at the start of any name', () => {
    assert.equal(projectVerdict('src/app/main.ts'), 'keep');
  });

  it('keeps a project file whose names hold dots only after their first character', () => {
    assert.equal(projectVerdict('src/v1.2/file.name.test.ts'), 'keep');
    assert.equal(projectVerdict('notes./a.md'), 'keep');
  });

  it('keeps a file of a project that sits under a dot folder, checked by its path inside the project', () => {
    const verdict = historyVerdict(dotInput({ path: '/home/u/.dotfiles/app/src/a.ts', projectRoot: '/home/u/.dotfiles/app' }));
    assert.equal(verdict, 'keep');
  });

  it('keeps a file of a project root given with a trailing slash that sits under a dot folder', () => {
    const verdict = historyVerdict(dotInput({ path: '/home/u/.dotfiles/app/src/a.ts', projectRoot: '/home/u/.dotfiles/app/' }));
    assert.equal(verdict, 'keep');
  });

  it('gives dotFile for a dot file of a project that sits under a dot folder', () => {
    const verdict = historyVerdict(dotInput({ path: '/home/u/.dotfiles/app/.env', projectRoot: '/home/u/.dotfiles/app' }));
    assert.equal(verdict, 'dotFile');
  });

  it('gives dotFile for an outside dot file, /home/u/.zshrc', () => {
    assert.equal(outsideVerdict('/home/u/.zshrc'), 'dotFile');
  });

  it('gives dotFile for a file in an outside dot folder, /home/u/.claude/notes.md', () => {
    assert.equal(outsideVerdict('/home/u/.claude/notes.md'), 'dotFile');
  });

  it('gives dotFile for an outside file whose dot folder is high up its full path', () => {
    assert.equal(outsideVerdict('/srv/.hidden/projects/app/src/main.ts'), 'dotFile');
  });

  it('keeps an outside file with no dot at the start of any name', () => {
    assert.equal(outsideVerdict('/tmp/notes/today.txt'), 'keep');
  });

  it('gives dotFile for a dot folder with a non-ASCII name, and keeps a non-ASCII path without one', () => {
    assert.equal(projectVerdict('.конфиг/настройки.md'), 'dotFile');
    assert.equal(projectVerdict('документы/заметки.md'), 'keep');
  });

  it('keeps .env when the dot rule is off', () => {
    assert.equal(projectVerdict('.env', { excludeDotFiles: false }), 'keep');
  });

  it('keeps an outside dot file when the dot rule is off', () => {
    assert.equal(outsideVerdict('/home/u/.zshrc', { excludeDotFiles: false }), 'keep');
  });

  it('keeps every dot file when the dot rule is off, even with no exceptions', () => {
    assert.equal(projectVerdict('.claude/x.md', { excludeDotFiles: false, includeDotFiles: [] }), 'keep');
  });
});

describe('historyVerdict: exceptions to the dot rule (includeDotFiles)', () => {
  it('keeps .github/workflows/ci.yml with the default exceptions', () => {
    assert.equal(projectVerdict('.github/workflows/ci.yml'), 'keep');
  });

  it('gives dotFile for .github/workflows/ci.yml with no exceptions', () => {
    assert.equal(projectVerdict('.github/workflows/ci.yml', { includeDotFiles: [] }), 'dotFile');
  });

  it('keeps .gitignore with the default exceptions', () => {
    assert.equal(projectVerdict('.gitignore'), 'keep');
  });

  it('gives dotFile for .gitignore with no exceptions', () => {
    assert.equal(projectVerdict('.gitignore', { includeDotFiles: [] }), 'dotFile');
  });

  it('keeps .prettierrc.json with the default exceptions', () => {
    assert.equal(projectVerdict('.prettierrc.json'), 'keep');
  });

  it('keeps .env.example with the default exceptions', () => {
    assert.equal(projectVerdict('.env.example'), 'keep');
  });

  it('keeps .gitattributes, .editorconfig and .eslintrc.js with the default exceptions', () => {
    for (const name of ['.gitattributes', '.editorconfig', '.eslintrc.js']) {
      assert.equal(projectVerdict(name), 'keep', name);
    }
  });

  it('keeps an excepted dot file in a subfolder, packages/web/.gitignore', () => {
    assert.equal(projectVerdict('packages/web/.gitignore'), 'keep');
  });

  it('gives dotFile for .env with the default exceptions', () => {
    assert.equal(projectVerdict('.env'), 'dotFile');
  });

  it('gives dotFile for .env.local and .claude/settings.json with the default exceptions', () => {
    assert.equal(projectVerdict('.env.local'), 'dotFile');
    assert.equal(projectVerdict('.claude/settings.json'), 'dotFile');
  });

  it('keeps a dot file inside an excepted dot folder, .github/.secret, since exceptions match dot names too', () => {
    assert.equal(projectVerdict('.github/.secret'), 'keep');
  });

  it('gives dotFile for a file of a dot folder that the exception does not match, .github/.secret with **/.github/*.yml', () => {
    assert.equal(projectVerdict('.github/.secret', { includeDotFiles: ['**/.github/*.yml'] }), 'dotFile');
  });

  it('matches an exception against the path inside the project, not the full path', () => {
    // The project sits under `.github`, so the full path matches `**/.github/**`; its own `.env` must not.
    const verdict = historyVerdict(dotInput({ path: '/w/.github/app/.env', projectRoot: '/w/.github/app' }));
    assert.equal(verdict, 'dotFile');
  });

  it('matches an exception without a globstar against the path inside the project', () => {
    assert.equal(projectVerdict('.tool-versions', { includeDotFiles: ['.tool-versions'] }), 'keep');
  });

  it('matches an exception against the full path of an outside file', () => {
    assert.equal(outsideVerdict('/home/u/.config/tool/a.json', { includeDotFiles: ['**/.config/tool/**'] }), 'keep');
  });

  it('lifts the dot rule for a workspace file with an absolute exception', () => {
    assert.equal(projectVerdict('.claude/x.md', { includeDotFiles: ['/w/app/.claude/**'] }), 'keep');
  });

  it('does not match an absolute exception against the path inside the project', () => {
    assert.equal(projectVerdict('.claude/x.md', { includeDotFiles: ['/.claude/**'] }), 'dotFile');
  });

  it('lifts the dot rule for an outside file under home with an exception that starts with ~', () => {
    const home = os.homedir().replace(/\\/g, '/');
    assert.equal(outsideVerdict(`${home}/.config/app/settings.json`, { includeDotFiles: ['~/.config/app/**'] }), 'keep');
  });

  it('gives dotFile for that outside file under home without the ~ exception', () => {
    const home = os.homedir().replace(/\\/g, '/');
    assert.equal(outsideVerdict(`${home}/.config/app/settings.json`), 'dotFile');
  });

  it('gives dotFile for another file under home that the ~ exception does not cover', () => {
    const home = os.homedir().replace(/\\/g, '/');
    assert.equal(outsideVerdict(`${home}/.config/other/settings.json`, { includeDotFiles: ['~/.config/app/**'] }), 'dotFile');
  });

  it('lifts the dot rule only: exclude still keeps out a file an exception matches, .vscode/settings.json', () => {
    const verdict = projectVerdict('.vscode/settings.json', { exclude: ['**/.vscode/**'], includeDotFiles: ['**/.vscode/**'] });
    assert.equal(verdict, 'excluded');
  });

  it('keeps .vscode/settings.json out with the default exclude and the default exceptions', () => {
    assert.equal(projectVerdict('.vscode/settings.json', { exclude: DEFAULT_SETTINGS.exclude }), 'excluded');
  });
});

describe('historyVerdict: the dot rule with Windows paths', () => {
  it('gives dotFile for .env in a project with a drive letter root', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\w\\app\\.env', projectRoot: 'C:\\w\\app' })), 'dotFile');
  });

  it('keeps a file of a Windows project with no dot at the start of any name', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\w\\app\\src\\a.ts', projectRoot: 'C:\\w\\app' })), 'keep');
  });

  it('gives dotFile for an outside Windows file in a dot folder, C:\\Users\\me\\.ssh\\config', () => {
    assert.equal(winOutsideVerdict('C:\\Users\\me\\.ssh\\config'), 'dotFile');
  });

  it('keeps a file of a Windows project under a dot folder, spelled with the same drive letter case', () => {
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: 'C:\\Users\\me\\.dotfiles\\app\\src\\a.ts', projectRoot: 'C:\\Users\\me\\.dotfiles\\app' }));
    assert.equal(verdict, 'keep');
  });

  it('keeps a file of a Windows project under a dot folder when the file spells the drive letter in another case than the root', () => {
    // `projectFor` folds case on Windows, so this file is in the project; the dot rule must check its inside path too.
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: 'C:\\Users\\me\\.dotfiles\\app\\src\\a.ts', projectRoot: 'c:\\Users\\me\\.dotfiles\\app' }));
    assert.equal(verdict, 'keep');
  });

  it('keeps a file of a Windows project under a dot folder when folder names differ in case from the root', () => {
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: 'c:\\users\\ME\\.Dotfiles\\App\\src\\a.ts', projectRoot: 'C:\\Users\\me\\.dotfiles\\app' }));
    assert.equal(verdict, 'keep');
  });

  it('gives dotFile for a dot file of a Windows project whose root differs in case from the file', () => {
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: 'C:\\Users\\me\\.dotfiles\\app\\.env', projectRoot: 'c:\\Users\\me\\.dotfiles\\app' }));
    assert.equal(verdict, 'dotFile');
  });

  it('lifts the dot rule for an outside Windows file with a drive letter exception', () => {
    assert.equal(winOutsideVerdict('C:\\Users\\me\\.config\\tool\\a.json', { includeDotFiles: ['C:/Users/me/.config/**'] }), 'keep');
  });

  it('gives dotFile for that outside Windows file without the drive letter exception', () => {
    assert.equal(winOutsideVerdict('C:\\Users\\me\\.config\\tool\\a.json'), 'dotFile');
  });

  it('keeps an excepted dot file of a Windows project, .github\\workflows\\ci.yml', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\w\\app\\.github\\workflows\\ci.yml', projectRoot: 'C:\\w\\app' })), 'keep');
  });

  it('keeps a file of a UNC project', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: '\\\\server\\share\\proj\\src\\a.ts', projectRoot: '\\\\server\\share\\proj' })), 'keep');
  });

  it('keeps a file of a UNC project whose server name differs in case from the root', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: '\\\\SERVER\\share\\proj\\src\\a.ts', projectRoot: '\\\\server\\share\\proj' })), 'keep');
  });

  it('keeps a file of a UNC project under a dot folder whose server name differs in case from the root', () => {
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: '\\\\SERVER\\share\\.dotfiles\\proj\\src\\a.ts', projectRoot: '\\\\server\\share\\.dotfiles\\proj' }));
    assert.equal(verdict, 'keep');
  });

  it('gives dotFile for a dot file of a UNC project', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: '\\\\server\\share\\proj\\.env', projectRoot: '\\\\server\\share\\proj' })), 'dotFile');
  });
});

describe('historyVerdict: where the dot rule comes in the order', () => {
  it('puts historyPath before dotFile', () => {
    assert.equal(projectVerdict('.history/.env_20261201090000', { isHistoryPath: true }), 'historyPath');
  });

  it('puts disabled before dotFile', () => {
    assert.equal(projectVerdict('.env', { enabled: 'never' }), 'disabled');
  });

  it('puts outsideWorkspace before dotFile', () => {
    assert.equal(outsideVerdict('/home/u/.zshrc', { enabled: 'workspace' }), 'outsideWorkspace');
  });

  it('puts excluded before dotFile', () => {
    assert.equal(projectVerdict('.env', { exclude: ['**/.env'] }), 'excluded');
  });

  it('gives dotFile, not excluded, for a dot file exclude does not match', () => {
    assert.equal(projectVerdict('.env', { exclude: ['**/node_modules/**'] }), 'dotFile');
  });
});

/** The verdict, or a failed assertion that names what `historyVerdict` threw. */
function verdictWithoutThrow(rule: HistoryRuleInput): string {
  try {
    return historyVerdict(rule);
  } catch (error) {
    assert.fail(`historyVerdict threw: ${String(error)}`);
  }
}

// `Uri.fsPath` writes the drive letter in lower case, while `os.homedir()` and the patterns users type keep `C:`. Windows
// paths ignore case, so a drive letter pattern matches a path with the drive letter in either case. (`~` on Windows
// isn't pinned here: the home folder comes from `os.homedir()`, which a unit test can't set without stubbing `os`.)
describe('historyVerdict: the case of the drive letter in absolute patterns', () => {
  it('lifts the dot rule for an outside file spelled c: with an exception spelled C:', () => {
    assert.equal(winOutsideVerdict('c:\\Users\\me\\.config\\tool\\a.json', { includeDotFiles: ['C:/Users/me/.config/**'] }), 'keep');
  });

  it('lifts the dot rule for an outside file spelled C: with an exception spelled c:', () => {
    assert.equal(winOutsideVerdict('C:\\Users\\me\\.config\\tool\\a.json', { includeDotFiles: ['c:/Users/me/.config/**'] }), 'keep');
  });

  // `build` is a built-in folder, so the project files below sit in `gen`: the verdict must come from the drive letter pattern.
  it('excludes a project file spelled c: with an exclude pattern spelled C:', () => {
    const verdict = historyVerdict(input({ pathApi: win32, path: 'c:\\w\\app\\gen\\x.txt', projectRoot: 'c:\\w\\app', exclude: ['C:/w/app/gen/**'] }));
    assert.equal(verdict, 'excluded');
  });

  it('excludes an outside file spelled c: with an exclude pattern spelled C:', () => {
    const verdict = historyVerdict(input({ pathApi: win32, path: 'c:\\tmp\\gen\\x.txt', projectRoot: undefined, exclude: ['C:/tmp/gen/**'] }));
    assert.equal(verdict, 'excluded');
  });

  it('matchesExclude matches a path spelled c: against a pattern spelled C:', () => {
    assert.equal(matchesWin('c:\\w\\app\\gen\\x.txt', ['C:/w/app/gen/**'], 'c:\\w\\app'), true);
  });

  it('keeps matching a drive letter pattern of the same case, C: and C:', () => {
    const verdict = historyVerdict(input({ pathApi: win32, path: 'C:\\w\\app\\gen\\x.txt', projectRoot: 'C:\\w\\app', exclude: ['C:/w/app/gen/**'] }));
    assert.equal(verdict, 'excluded');
  });

  it('does not match a drive letter pattern of another drive, D: against c:', () => {
    const verdict = historyVerdict(input({ pathApi: win32, path: 'c:\\w\\app\\gen\\x.txt', projectRoot: 'c:\\w\\app', exclude: ['D:/w/app/gen/**'] }));
    assert.equal(verdict, 'keep');
  });
});

// A list from the settings can hold an empty string, which picomatch refuses: it matches nothing, and the other
// patterns of the list still work.
describe('historyVerdict: an empty pattern in a list', () => {
  it('gives dotFile for .env when includeDotFiles holds only an empty pattern, without throwing', () => {
    assert.equal(verdictWithoutThrow(dotInput({ path: '/w/app/.env', includeDotFiles: [''] })), 'dotFile');
  });

  it('keeps .env when includeDotFiles holds an empty pattern and **/.env', () => {
    assert.equal(verdictWithoutThrow(dotInput({ path: '/w/app/.env', includeDotFiles: ['', '**/.env'] })), 'keep');
  });

  it('keeps a plain file when exclude holds only an empty pattern, without throwing', () => {
    assert.equal(verdictWithoutThrow(input({ path: '/p/src/main.ts', exclude: [''] })), 'keep');
  });

  // `*.log` is built in, so these use `*.tmp`: the verdict must come from the pattern next to the empty one.
  it('excludes a.tmp when exclude holds an empty pattern and **/*.tmp', () => {
    assert.equal(verdictWithoutThrow(input({ path: '/p/a.tmp', exclude: ['', '**/*.tmp'] })), 'excluded');
  });

  it('excludes an outside a.tmp when exclude holds an empty pattern and **/*.tmp', () => {
    assert.equal(verdictWithoutThrow(input({ path: '/tmp/a.tmp', projectRoot: undefined, exclude: ['', '**/*.tmp'] })), 'excluded');
  });

  it('matchesExclude matches nothing for a list of one empty pattern, without throwing', () => {
    assert.doesNotThrow(() => matchesPosix('/p/src/main.ts', ['']));
    assert.equal(matchesPosix('/p/src/main.ts', ['']), false);
  });
});

describe('historyVerdict: the dot rule at the edges of a project root', () => {
  it('gives dotFile for /.env in a project at /', () => {
    assert.equal(historyVerdict(dotInput({ path: '/.env', projectRoot: '/' })), 'dotFile');
  });

  it('keeps /src/a.ts in a project at /', () => {
    assert.equal(historyVerdict(dotInput({ path: '/src/a.ts', projectRoot: '/' })), 'keep');
  });

  it('gives dotFile for C:\\.env in a project at the drive root C:\\', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\.env', projectRoot: 'C:\\' })), 'dotFile');
  });

  it('keeps C:\\src\\a.ts in a project at the drive root C:\\', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\src\\a.ts', projectRoot: 'C:\\' })), 'keep');
  });

  it('gives dotFile for C:\\w\\app\\.env in a project whose root is written with forward slashes, C:/w/app', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\w\\app\\.env', projectRoot: 'C:/w/app' })), 'dotFile');
  });

  it('keeps C:\\w\\app\\src\\a.ts in a project whose root is written with forward slashes, C:/w/app', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\w\\app\\src\\a.ts', projectRoot: 'C:/w/app' })), 'keep');
  });

  it('keeps a file of a forward-slash Windows root under a dot folder, C:/Users/me/.dotfiles/app', () => {
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: 'C:\\Users\\me\\.dotfiles\\app\\src\\a.ts', projectRoot: 'C:/Users/me/.dotfiles/app' }));
    assert.equal(verdict, 'keep');
  });

  it('keeps a path equal to the project root, even when the root sits under a dot folder', () => {
    assert.equal(historyVerdict(dotInput({ path: '/home/u/.dotfiles/app', projectRoot: '/home/u/.dotfiles/app' })), 'keep');
  });

  it('keeps a Windows path equal to its project root under a dot folder', () => {
    assert.equal(historyVerdict(dotInput({ pathApi: win32, path: 'C:\\Users\\me\\.dotfiles\\app', projectRoot: 'C:\\Users\\me\\.dotfiles\\app' })), 'keep');
  });

  it('keeps a file spelled c: of a project whose root is spelled C:, under a dot folder', () => {
    const verdict = historyVerdict(dotInput({ pathApi: win32, path: 'c:\\Users\\me\\.dotfiles\\app\\src\\a.ts', projectRoot: 'C:\\Users\\me\\.dotfiles\\app' }));
    assert.equal(verdict, 'keep');
  });

  it('checks a file of a sibling folder that starts with the root name by its full path, /w/.hidden/app-old against /w/.hidden/app', () => {
    // Taken for a project file, it would be checked as `-old/a.ts` and kept.
    assert.equal(historyVerdict(dotInput({ path: '/w/.hidden/app-old/a.ts', projectRoot: '/w/.hidden/app' })), 'dotFile');
  });
});
