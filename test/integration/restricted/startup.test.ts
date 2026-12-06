// Restricted Mode, the way a user meets it: alpha opened as a plain folder in a window whose workspace trust is on and
// that trusts nothing yet, with History Keeper installed from its .vsix and started by VS Code alone. VS Code never
// gates a development extension on workspace trust, so a window that ran History Keeper as one would pass even if
// package.json stopped declaring Restricted Mode support. The run therefore installs the packed .vsix with VS Code's own
// CLI into a fresh extensions folder made for this run under .vscode-test/restricted/extensions-*, and the development
// extension is an empty stub in test/fixtures/restricted-host. A canary from test/fixtures/restricted-canary, which
// declares no Restricted Mode support, is installed with it: on disk but not loaded shows the trust gate is in force.
// These tests never call activate() and never use the extension's api or its test hooks; they see only what VS Code
// shows and what lands on disk.
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { commands, extensions, Range, Uri, window, workspace } from 'vscode';
import { CONFIG_SECTION, EXTENSION_ID } from '../../../src/constants';

/** The repo: this file runs from out/test/integration/restricted. */
const REPO_ROOT = resolve(__dirname, '../../../..');
/** Where the restricted config packs the .vsix files and makes the fresh extensions folder they are installed into. */
const PACKAGE_DIR = join(REPO_ROOT, '.vscode-test', 'restricted');
/** The env var the restricted config hands this run's fresh extensions folder in. */
const EXTENSIONS_DIR_ENV = 'HK_RESTRICTED_EXTENSIONS_DIR';
/** The canary: installed next to History Keeper, it declares no Restricted Mode support, so VS Code must keep it out. */
const CANARY_MANIFEST = join(REPO_ROOT, 'test', 'fixtures', 'restricted-canary', 'package.json');
/** How long VS Code may take after startup to activate an `onStartupFinished` extension. */
const ACTIVATION_TIMEOUT_MS = 30000;
/** How long a save may take to show up as a version on disk. */
const VERSION_TIMEOUT_MS = 20000;

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Polls `condition` every 100 ms until it holds, failing after `timeoutMs`. */
async function waitUntil(condition: () => boolean, what: string, timeoutMs: number): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
    if (condition()) {
      return;
    }
    await pause(100);
  }
  assert.ok(condition(), `timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** This run's fresh extensions folder, as the restricted config hands it over, with links resolved. */
function runExtensionsDir(): string {
  const value = process.env[EXTENSIONS_DIR_ENV];
  assert.ok(
    value !== undefined && value !== '',
    `${EXTENSIONS_DIR_ENV} is not set in the test env. The restricted config must pass its fresh --extensions-dir in its ` +
      '`env`, which test-cli hands to the extension host.',
  );
  assert.ok(existsSync(value), `the extensions folder ${value} from ${EXTENSIONS_DIR_ENV} does not exist`);
  const dir = realpathSync(value);
  const packageDir = existsSync(PACKAGE_DIR) ? realpathSync(PACKAGE_DIR) : PACKAGE_DIR;
  assert.ok(
    dirname(dir) === packageDir && basename(dir).startsWith('extensions-'),
    `${EXTENSIONS_DIR_ENV} is ${dir}, not an extensions-* folder directly under ${packageDir}`,
  );
  return dir;
}

/** The canary's extension id, `publisher.name`, from its fixture manifest. */
function canaryId(): string {
  const { publisher, name } = JSON.parse(readFileSync(CANARY_MANIFEST, 'utf8')) as { publisher: string; name: string };
  return `${publisher}.${name}`;
}

/** Waits until the extension is active, activated by VS Code: this never calls `activate()`. */
async function untilActive(): Promise<void> {
  assert.ok(extensions.getExtension(EXTENSION_ID), `${EXTENSION_ID} is not loaded in this window`);
  await waitUntil(() => extensions.getExtension(EXTENSION_ID)?.isActive === true, `${EXTENSION_ID} to become active on its own`, ACTIVATION_TIMEOUT_MS);
}

/** `yyyyMMddHHmmss` of `time` from local date parts, as version names carry it. */
function localTimestamp(time: number): string {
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

/** The names in `dir`, or none when it doesn't exist. */
function namesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Each name in `dir` with its size, to tell when writes there have stopped. */
function listingOf(dir: string): string {
  return namesIn(dir)
    .map((name) => `${name}:${statSync(join(dir, name)).size}`)
    .join('\n');
}

/** Waits until the listing of `dir` stays the same for `quietMs`, at most `timeoutMs`. */
async function untilQuiet(dir: string, quietMs = 2000, timeoutMs = 15000): Promise<void> {
  let last = listingOf(dir);
  for (let since = Date.now(), end = Date.now() + timeoutMs; Date.now() < end && Date.now() - since < quietMs; ) {
    await pause(200);
    const now = listingOf(dir);
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
}

describe('HK-24 (63a7ee6): ordinary startup in Restricted Mode', function () {
  this.timeout(90000);

  it('HK-24 (63a7ee6): the workspace is not trusted', () => {
    assert.equal(
      workspace.isTrusted,
      false,
      'the restricted window trusts its workspace, so these tests do not run in Restricted Mode. Its config must leave ' +
        'workspace trust on (no --disable-workspace-trust in the arguments VS Code gets: the spawn wrapper in ' +
        '.vscode-test.mjs drops the one test-electron adds; security.workspace.trust.enabled true) and start from a ' +
        'fresh user-data dir that trusts no folder.',
    );
  });

  // Without this, a pass below could mean the gate was never in force: an installed extension that can't run untrusted
  // must be on disk and still not loaded.
  it("HK-24 (63a7ee6): the trust gate holds: the canary, which declares no Restricted Mode support, is installed in this run's extensions folder but VS Code keeps it out", () => {
    const dir = runExtensionsDir();
    const id = canaryId();
    const installed = namesIn(dir).filter((name) => name.toLowerCase().startsWith(`${id.toLowerCase()}-`) && existsSync(join(dir, name, 'package.json')));
    assert.equal(
      installed.length,
      1,
      `the canary ${id} is not installed in ${dir} (found ${JSON.stringify(namesIn(dir))}). The restricted run must pack ` +
        'test/fixtures/restricted-canary and install its .vsix with History Keeper in the same CLI call.',
    );
    assert.equal(
      extensions.getExtension(id),
      undefined,
      `the canary ${id} is installed and loaded in an untrusted window, so VS Code's trust gate is not in force here and ` +
        'these tests prove nothing about Restricted Mode.',
    );
  });

  it("HK-24 (63a7ee6): History Keeper is installed in this run's own extensions folder, not run as a development extension", () => {
    const extension = extensions.getExtension(EXTENSION_ID);
    assert.ok(
      extension,
      `${EXTENSION_ID} is not installed in this window. The restricted run must install the packed .vsix with VS Code's ` +
        'CLI into the --extensions-dir of its launch before VS Code starts, keep installed extensions on (no ' +
        '--disable-extensions), and package.json must declare capabilities.untrustedWorkspaces.supported so VS Code ' +
        'enables it in Restricted Mode.',
    );
    const dir = runExtensionsDir();
    const extensionPath = realpathSync(extension.extensionPath);
    const [installed, ...rest] = relative(dir, extensionPath).split(sep);
    assert.ok(
      installed !== undefined && installed !== '..' && installed !== '' && rest.length === 0,
      `History Keeper runs from ${extensionPath}, not from a folder directly in this run's extensions folder ${dir}. If ` +
        'that is the repo or another development path, VS Code skips its trust gate and these tests prove nothing about ' +
        'Restricted Mode; if it is another extensions-* folder, an older build ran.',
    );
  });

  it('HK-24 (63a7ee6): the extension becomes active by itself after startup', async () => {
    await untilActive();
  });

  // An installed extension runs in Production mode; a development extension under test runs in Test mode and returns its test hooks.
  it('HK-24 (63a7ee6): History Keeper runs in Production mode: its exports have the store and no test hooks', async () => {
    await untilActive();
    const exported: unknown = extensions.getExtension<unknown>(EXTENSION_ID)?.exports;
    assert.ok(typeof exported === 'object' && exported !== null, `the extension exports ${String(exported)}`);
    assert.ok('store' in exported, `the exports have no store: ${Object.keys(exported).join(', ')}`);
    assert.ok(!('test' in exported), 'the exports carry test hooks, so VS Code runs History Keeper in Test mode, as a development extension');
  });

  describe('HK-24 (63a7ee6): a save in Restricted Mode', () => {
    /** What the test must put back, filled in as it changes things. */
    let restore: { source: string; original: Buffer; historyDir: string; before: ReadonlySet<string>; dirExisted: boolean } | undefined;

    afterEach(async () => {
      const state = restore;
      restore = undefined;
      if (state === undefined) {
        return;
      }
      // Back to the original text through the editor, so the file isn't changed on disk behind the extension's back.
      const document = await workspace.openTextDocument(Uri.file(state.source));
      if (document.getText() !== state.original.toString('utf8')) {
        const editor = await window.showTextDocument(document);
        const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
        await editor.edit((builder) => builder.replace(whole, state.original.toString('utf8')));
        await document.save();
      }
      await untilQuiet(state.historyDir);
      await commands.executeCommand('workbench.action.closeAllEditors');
      const sweep = (): void => {
        if (!state.dirExisted) {
          rmSync(state.historyDir, { recursive: true, force: true });
          return;
        }
        for (const name of namesIn(state.historyDir).filter((n) => !state.before.has(n))) {
          rmSync(join(state.historyDir, name), { recursive: true, force: true });
        }
      };
      sweep();
      if (!readFileSync(state.source).equals(state.original)) {
        // The editor kept other line endings: the bytes go back as they were, and whatever that records goes too.
        writeFileSync(state.source, state.original);
        await untilQuiet(state.historyDir);
        sweep();
      }
    });

    it('HK-24 (63a7ee6): saving hooks/sample.txt in the editor keeps a version with the saved bytes in alpha/.history/hooks', async () => {
      const folders = workspace.workspaceFolders ?? [];
      assert.equal(folders.length, 1, 'the restricted window should have one folder open');
      const [folder] = folders;
      assert.ok(folder);
      assert.equal(folder.name, 'alpha');
      const root = folder.uri.fsPath;
      // The defaults decide where the version lands: every saved file gets history, kept in `.history` in the project.
      const settings = workspace.getConfiguration(CONFIG_SECTION);
      assert.equal(settings.get('enabled'), 'always', 'setup: historyKeeper.enabled is not its default');
      assert.equal(settings.get('storage.mode'), 'project', 'setup: historyKeeper.storage.mode is not its default');
      await untilActive();

      const source = join(root, 'hooks', 'sample.txt');
      const historyDir = join(root, '.history', 'hooks');
      const before = new Set(namesIn(historyDir));
      restore = { source, original: readFileSync(source), historyDir, before, dirExisted: existsSync(historyDir) };

      // One line, so the editor's line endings can't change the bytes, with text outside ASCII.
      const text = `Saved in Restricted Mode ${Math.random().toString(16).slice(2, 10)}: café, 日本語, ✓`;
      const expected = Buffer.from(text, 'utf8');
      const startedAt = localTimestamp(Math.floor(Date.now() / 1000) * 1000);
      const document = await workspace.openTextDocument(Uri.file(source));
      const editor = await window.showTextDocument(document);
      const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
      assert.ok(await editor.edit((builder) => builder.replace(whole, text)), 'the edit failed');
      assert.ok(document.isDirty, 'setup: the edit left the document clean');
      assert.ok(await document.save(), 'the save failed');
      assert.ok(readFileSync(source).equals(expected), 'setup: the file on disk does not hold the saved text');

      const versionName = /^sample_(\d{14})\.txt$/;
      const savedVersion = (): string | undefined =>
        namesIn(historyDir).find((name) => !before.has(name) && versionName.test(name) && readFileSync(join(historyDir, name)).equals(expected));
      await waitUntil(() => savedVersion() !== undefined, `a version of hooks/sample.txt with the saved bytes in ${historyDir}`, VERSION_TIMEOUT_MS);

      const endedAt = localTimestamp(Date.now());
      const name = savedVersion();
      assert.ok(name);
      const timestamp = versionName.exec(name)?.[1] ?? '';
      assert.ok(startedAt <= timestamp && timestamp <= endedAt, `the version ${name} is not stamped with the local time of the save (${startedAt}..${endedAt})`);
    });
  });
});
