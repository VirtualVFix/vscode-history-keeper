import { defineConfig } from '@vscode/test-cli';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tests write settings, history and editor state, so every config gets its own fresh copy
// of the fixture and its own user-data dir. The tracked fixture never changes. The copies live in
// .vscode-test/fixtures, not under out/: the default `exclude` has `**/out/**`, and a save inside out/ gets no history.
function freshFixture(name) {
  const copy = `.vscode-test/fixtures/${name}`;
  rmSync(copy, { recursive: true, force: true });
  cpSync('test/fixtures/workspace', copy, { recursive: true });
  return copy;
}

// User settings for every test window. VS Code 1.149 leaves focus in the chat input of a window that
// lacks OS focus, so editor commands like deleteLines or undo miss the editor. Older builds ignore the key.
// Files the tests delete are removed outright instead of landing in the user's Trash.
const TEST_USER_SETTINGS = { 'chat.disableAIFeatures': true, 'files.enableTrash': false };

function common(name) {
  const userDataDir = mkdtempSync(join(tmpdir(), `history-keeper-test-${name}-`));
  mkdirSync(join(userDataDir, 'User'), { recursive: true });
  writeFileSync(join(userDataDir, 'User', 'settings.json'), JSON.stringify(TEST_USER_SETTINGS, null, 2));
  return {
    version: 'stable',
    launchArgs: ['--disable-extensions', '--disable-workspace-trust', `--user-data-dir=${userDataDir}`],
    mocha: { ui: 'bdd', timeout: 20000 },
  };
}

const multi = freshFixture('multi');
const single = freshFixture('single');
// No folder is opened from this copy: the empty window's tests open its files by absolute path.
freshFixture('empty');

export default defineConfig([
  {
    // Two project folders, alpha (with a `.history` folder in the classic format) and beta, plus files outside both in `outside/`.
    ...common('multi'),
    label: 'multi',
    files: 'out/test/integration/{smoke,storage,hooks,commands,tree,e2e}/**/*.test.js',
    workspaceFolder: `${multi}/fixture.code-workspace`,
  },
  {
    // Only the `alpha` folder, opened as a plain folder: one project.
    ...common('single'),
    label: 'single',
    files: 'out/test/integration/single/**/*.test.js',
    workspaceFolder: `${single}/alpha`,
  },
  {
    // No folder at all: every saved file is outside the workspace.
    ...common('empty'),
    label: 'empty',
    files: 'out/test/integration/empty/**/*.test.js',
  },
]);
