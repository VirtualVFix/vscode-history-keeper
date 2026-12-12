// historyVerdict decides whether a file gets history; matchesExclude checks the exclude globs on a file's path inside its project, or on the absolute path.
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import { historyVerdict, matchesExclude, type HistoryRuleInput } from '../../../src/core/rules/historyRules';

function input(overrides: Partial<HistoryRuleInput> = {}): HistoryRuleInput {
  return { path: '/p/src/main.ts', enabled: 'always', exclude: [], excludeDotFiles: false, includeDotFiles: [], projectRoot: '/p', isHistoryPath: false, ...overrides };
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

  it('gives excluded when an exclude glob matches the absolute path', () => {
    assert.equal(historyVerdict(input({ path: '/p/node_modules/a.js', exclude: ['**/node_modules/**'] })), 'excluded');
  });

  it('gives excluded for a file outside the workspace that matches exclude when enabled is always', () => {
    assert.equal(historyVerdict(input({ path: '/tmp/build.log', projectRoot: undefined, exclude: ['**/*.log'] })), 'excluded');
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

describe('matchesExclude', () => {
  it('matches nothing when exclude is empty', () => {
    assert.equal(matchesExclude('/p/src/main.ts', []), false);
  });

  it('matches a globstar pattern against the absolute path', () => {
    assert.equal(matchesExclude('/p/node_modules/pkg/index.js', ['**/node_modules/**']), true);
  });

  it('does not match a path the pattern does not cover', () => {
    assert.equal(matchesExclude('/p/src/main.ts', ['**/node_modules/**']), false);
  });

  it('matches inside a dot folder because dot files count', () => {
    assert.equal(matchesExclude('/p/.github/x.ts', ['**/*.ts']), true);
  });

  it('matches a dot file by a wildcard name', () => {
    assert.equal(matchesExclude('/p/.env.local', ['**/*.local']), true);
  });

  it('matches a Windows path with backslashes against a forward-slash glob', () => {
    assert.equal(matchesExclude('C:\\p\\node_modules\\a.js', ['**/node_modules/**']), true);
  });

  it('does not match a Windows path the glob does not cover', () => {
    assert.equal(matchesExclude('C:\\p\\src\\a.js', ['**/node_modules/**']), false);
  });

  it('does not match an absolute path with a pattern that lacks a leading globstar', () => {
    assert.equal(matchesExclude('/p/build.log', ['*.log']), false);
  });

  it('matches an absolute pattern', () => {
    assert.equal(matchesExclude('/p/out/main.js', ['/p/out/**']), true);
  });

  it('matches when any one of several patterns matches', () => {
    assert.equal(matchesExclude('/p/build.log', ['**/node_modules/**', '**/*.log']), true);
  });

  it('matches the default history exclude against a file in .history', () => {
    assert.equal(matchesExclude('/p/.history/src/main_20261129120501.ts', ['**/.history/**']), true);
  });

  it('matches a path with non-ASCII folder names', () => {
    assert.equal(matchesExclude('/p/документы/node_modules/a.js', ['**/node_modules/**']), true);
  });
});

describe('matchesExclude inside a project', () => {
  const home = os.homedir().replace(/\\/g, '/');

  it('keeps a project file whose project sits under a folder named out', () => {
    const root = `${home}/out/app`;
    assert.equal(matchesExclude(`${root}/src/main.ts`, ['**/out/**'], root), false);
  });

  it("excludes the project's own out folder", () => {
    assert.equal(matchesExclude('/w/app/out/x.js', ['**/out/**'], '/w/app'), true);
  });

  it('excludes a nested out folder of the project', () => {
    assert.equal(matchesExclude('/w/app/packages/a/out/x.js', ['**/out/**'], '/w/app'), true);
  });

  it('matches a pattern without a globstar against the path inside the project', () => {
    assert.equal(matchesExclude('/w/app/build.log', ['*.log'], '/w/app'), true);
  });

  it('matches a project path given with backslashes', () => {
    assert.equal(matchesExclude('C:\\w\\app\\out\\x.js', ['**/out/**'], 'C:\\w\\app'), true);
  });

  it('keeps a Windows project under a folder named out', () => {
    assert.equal(matchesExclude('C:\\out\\app\\src\\a.ts', ['**/out/**'], 'C:\\out\\app'), false);
  });

  it('excludes a workspace file with an absolute pattern', () => {
    assert.equal(matchesExclude('/w/app/generated/a.ts', ['/w/app/generated/**'], '/w/app'), true);
  });

  it('excludes a workspace file with a pattern that starts with ~', () => {
    const root = `${home}/proj`;
    assert.equal(matchesExclude(`${root}/gen/a.ts`, ['~/proj/gen/**'], root), true);
  });

  it('excludes a workspace file with a drive letter pattern', () => {
    assert.equal(matchesExclude('C:\\w\\app\\gen\\a.ts', ['C:/w/app/gen/**'], 'C:\\w\\app'), true);
  });

  it('does not match an absolute pattern against the path inside the project', () => {
    assert.equal(matchesExclude('/w/app/gen/a.ts', ['/gen/**'], '/w/app'), false);
  });

  it('excludes an outside settings file by its absolute path', () => {
    assert.equal(matchesExclude(`${home}/Library/Application Support/Code/User/settings.json`, ['**/Code/User/**']), true);
  });
});

describe('historyVerdict with a project root', () => {
  it('keeps a file of a project under a folder named out with the default excludes', () => {
    const verdict = historyVerdict(
      input({ path: '/w/out/app/src/main.ts', projectRoot: '/w/out/app', exclude: ['**/out/**', '**/node_modules/**'] }),
    );
    assert.equal(verdict, 'keep');
  });

  it("excludes a file in the project's out folder", () => {
    assert.equal(historyVerdict(input({ path: '/w/app/out/main.js', projectRoot: '/w/app', exclude: ['**/out/**'] })), 'excluded');
  });

  it('matches an outside file by its absolute path', () => {
    assert.equal(historyVerdict(input({ path: '/tmp/out/a.txt', projectRoot: undefined, exclude: ['**/out/**'] })), 'excluded');
  });
});
