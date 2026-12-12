import { defineConfig } from '@vscode/test-cli';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every path below starts from the folder of this file, never from the cwd, so vscode-test run from a subfolder or with
// --config from elsewhere sets up the same run and writes nothing in its cwd. Child processes get this folder as cwd too.
const CONFIG_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));

// The arguments of this run, and whether it only lists the configs (`vscode-test --list-configuration`). Decided first,
// because a listing must change nothing on disk: a suite may be running from the fixture copies, user-data dirs and
// extensions folder this file makes, and a listing started next to it would replace them. A listing still returns the
// same configs, with the paths a normal load would name, but makes none of the folders.
const runArgs = process.argv.slice(2);
const LIST_ONLY = listsConfigurationOnly(runArgs);

// Tests write settings, history and editor state, so every config gets its own fresh copy
// of the fixture and its own user-data dir. The tracked fixture never changes. The copies live in
// .vscode-test/fixtures, not under out/: the default `exclude` has `**/out/**`, and a save inside out/ gets no history.
// The returned path is relative to this file, which is how vscode-test resolves `workspaceFolder`.
// A listing returns the path and leaves the copy as it is.
function freshFixture(name) {
  const copy = `.vscode-test/fixtures/${name}`;
  if (!LIST_ONLY) {
    rmSync(join(CONFIG_DIR, copy), { recursive: true, force: true });
    cpSync(join(CONFIG_DIR, 'test', 'fixtures', 'workspace'), join(CONFIG_DIR, copy), { recursive: true });
  }
  return copy;
}

// User settings for every test window. VS Code 1.149 leaves focus in the chat input of a window that
// lacks OS focus, so editor commands like deleteLines or undo miss the editor. Older builds ignore the key.
// Files the tests delete are removed outright instead of landing in the user's Trash.
// `historyKeeper.mergeWindow` is 0 so a test's idle() never waits for a version held for the end of a window: with
// the real default of 5 s the multi-root suite takes about 32 minutes instead of 6, past CI's limit per attempt.
// The window tests set their own value.
const TEST_USER_SETTINGS = { 'chat.disableAIFeatures': true, 'files.enableTrash': false, 'historyKeeper.mergeWindow': 0 };

// `trustWorkspace` leaves workspace trust on, with `extraSettings` added to the user settings: the restricted window needs both.
// `extensionsDir` gives the window an extensions folder of its own and leaves installed extensions on, for the window that
// runs History Keeper as an installed extension. Every other window disables extensions and runs the repo as a development extension.
// A listing names a user-data dir that it doesn't make, with a suffix no real dir has: a real one ends in random characters.
function common(name, { trustWorkspace = false, extraSettings = {}, extensionsDir = undefined } = {}) {
  let userDataDir;
  if (LIST_ONLY) {
    userDataDir = join(tmpdir(), `history-keeper-test-${name}-list-only`);
  } else {
    userDataDir = mkdtempSync(join(tmpdir(), `history-keeper-test-${name}-`));
    mkdirSync(join(userDataDir, 'User'), { recursive: true });
    writeFileSync(join(userDataDir, 'User', 'settings.json'), JSON.stringify({ ...TEST_USER_SETTINGS, ...extraSettings }, null, 2));
  }
  return {
    version: 'stable',
    launchArgs: [
      ...(extensionsDir === undefined ? ['--disable-extensions'] : [`--extensions-dir=${extensionsDir}`]),
      ...(trustWorkspace ? [] : ['--disable-workspace-trust']),
      `--user-data-dir=${userDataDir}`,
    ],
    mocha: { ui: 'bdd', timeout: 20000 },
  };
}

// The restricted window runs the shipped files: the .vsix that `vsce package` makes, installed into an extensions folder
// made for this load. The extension development path of that window is a stub with no code, see below. A canary
// extension that declares no Restricted Mode support is packed and installed next to it, so the run can prove that VS
// Code's trust gate is in force: the canary must be on disk and not loaded.
const RESTRICTED_DIR = join(CONFIG_DIR, '.vscode-test', 'restricted');
const RESTRICTED_STUB = join(CONFIG_DIR, 'test', 'fixtures', 'restricted-host');
const RESTRICTED_CANARY = join(CONFIG_DIR, 'test', 'fixtures', 'restricted-canary');
const EXTENSIONS_PREFIX = 'extensions-';
const TRUST_FLAG = '--disable-workspace-trust';
const OTHER_LABELS = new Set(['multi', 'single', 'empty']);

/** How long the install of the two .vsix files may take before the launch fails, in milliseconds. */
export const RESTRICTED_INSTALL_TIMEOUT_MS = 120000;

// Set to true once a load has packed both .vsix files. The spawn wrapper reads it at launch time and refuses a restricted
// launch without it, so a run that skipped packing (say, a --label form this file misreads) can't install an older .vsix.
const PACKED = Symbol.for('history-keeper.restrictedPacked');

// The .vsix paths are named after their package.json files. Read when needed, so loading the config never needs a
// package.json just for the path, and a run that doesn't pack or install never reads the canary's.
function vsixIn(dir) {
  const { name } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  return join(RESTRICTED_DIR, `${name}.vsix`);
}

function restrictedVsix() {
  return vsixIn(CONFIG_DIR);
}

function canaryVsix() {
  return vsixIn(RESTRICTED_CANARY);
}

// A token vscode-test's --label (a yargs array) stops at: it starts with `-` and is not a negative number.
function isOption(token) {
  return token.startsWith('-') && !/^-\d+(\.\d+)?$/.test(token);
}

// The labels of this run as vscode-test reads them. Like any yargs array, `--label`, `-l`, `--label=x`, `-l=x` and a
// combined short flag ending in `l` (`-bl`) take every following token up to the next one that starts with `-`; the
// `=` forms also take their own value. `bare` is true when a `--label` took no value at all, which leaves its meaning
// to vscode-test, so the caller treats it as "anything".
function runLabels(args) {
  const labels = [];
  let bare = false;
  for (let i = 0; i < args.length; i++) {
    const match = /^(?:--label|-[A-Za-z]*l)(?:=([\s\S]*))?$/.exec(args[i]);
    if (!match) {
      continue;
    }
    let taken = 0;
    if (match[1] !== undefined) {
      labels.push(match[1]);
      taken++;
    }
    while (i + 1 < args.length && !isOption(args[i + 1])) {
      labels.push(args[++i]);
      taken++;
    }
    bare ||= taken === 0;
  }
  return { labels, bare };
}

// True when the run only lists the configs, as yargs reads a boolean `--list-configuration`: bare or `=true` (the last
// one wins). `=false`, `--no-list-configuration` and a `false` after it all mean a normal run, which needs the .vsix.
function listsConfigurationOnly(args) {
  let listOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--list-configuration') {
      const next = args[i + 1];
      listOnly = next !== 'false';
      if (next === 'true' || next === 'false') {
        i++;
      }
    } else if (arg.startsWith('--list-configuration=')) {
      listOnly = arg.slice('--list-configuration='.length) === 'true';
    } else if (arg === '--no-list-configuration') {
      listOnly = false;
    }
  }
  return listOnly;
}

// True only when every label of the run names, or numerically indexes, the multi, single or empty config. Anything else
// packs: no label at all, a bare --label, a label no config has, an index past the last config. A wrong guess here costs
// a minute of packing, while a missing .vsix fails the restricted run.
function namesOnlyOtherConfigs(args, configs) {
  const { labels, bare } = runLabels(args);
  if (bare || labels.length === 0) {
    return false;
  }
  return labels.every((label) => {
    const name = /^\d+$/.test(label) ? configs[Number(label)]?.label : label;
    return name !== undefined && OTHER_LABELS.has(name);
  });
}

// Clears everything directly under .vscode-test/restricted except `keep`, the names this load owns: its own extensions
// folder and the two .vsix files it is about to write. That takes the extensions folders of earlier loads and anything
// else an older design left there, such as an unpacked extension.
function clearRestrictedDir(keep) {
  for (const entry of readdirSync(RESTRICTED_DIR)) {
    if (!keep.includes(entry)) {
      rmSync(join(RESTRICTED_DIR, entry), { recursive: true, force: true });
    }
  }
}

// Packs History Keeper the way a release does, so the restricted window runs what users get, and the canary next to it.
// vsce runs vscode:prepublish, which leaves the minified bundle in dist/ without source maps, so the bundle the other
// configs run is built again at the end, even when packing failed. Everything the children print goes to stderr: stdout
// stays clean for `vscode-test --list-configuration` and other machine-read output. Only a load that got this far sets
// the packed flag the spawn wrapper checks.
function packageRestrictedExtensions(ownExtensionsDir) {
  const vsix = restrictedVsix();
  const canary = canaryVsix();
  clearRestrictedDir([basename(ownExtensionsDir), basename(vsix), basename(canary)]);
  const vsce = join(CONFIG_DIR, 'node_modules', '@vscode', 'vsce', 'vsce');
  // Through node and not the .bin shim, which is a shell script on Windows. No shell, so nothing parses the paths.
  const pack = (cwd, out) => execFileSync(process.execPath, [vsce, 'package', '--out', out], { cwd, stdio: ['ignore', 2, 2] });
  try {
    pack(CONFIG_DIR, vsix);
    pack(RESTRICTED_CANARY, canary);
  } finally {
    execFileSync(process.execPath, [join(CONFIG_DIR, 'esbuild.js')], { cwd: CONFIG_DIR, stdio: ['ignore', 2, 2] });
  }
  globalThis[PACKED] = true;
}

// The value of `--name` in a launch's arguments, in its `=` or two-argument form; the last one wins, as in VS Code.
function launchArgValue(args, name) {
  let value;
  for (const [i, arg] of args.entries()) {
    if (typeof arg !== 'string') {
      continue;
    }
    if (arg.startsWith(`--${name}=`)) {
      value = arg.slice(name.length + 3);
    } else if (arg === `--${name}` && typeof args[i + 1] === 'string') {
      value = args[i + 1];
    }
  }
  return value;
}

// The extensions folder and user-data dir of a restricted launch, as absolute paths, or an error that names the
// argument. The install goes only into an extensions-* folder made by a load of this config, directly under
// .vscode-test/restricted, so it can never reach the user's own VS Code profile.
function restrictedProfile(args) {
  const extensions = launchArgValue(args, 'extensions-dir');
  if (extensions === undefined || extensions === '') {
    throw new Error('The restricted launch has no --extensions-dir, so installing the .vsix files could reach the default profile. Nothing was installed.');
  }
  const extensionsDir = resolve(extensions);
  if (dirname(extensionsDir) !== RESTRICTED_DIR || !basename(extensionsDir).startsWith(EXTENSIONS_PREFIX) || basename(extensionsDir) === EXTENSIONS_PREFIX) {
    throw new Error(`The restricted launch's --extensions-dir ${extensionsDir} is not an ${EXTENSIONS_PREFIX}* folder directly under ${RESTRICTED_DIR}. Nothing was installed.`);
  }
  const userData = launchArgValue(args, 'user-data-dir');
  if (userData === undefined || userData === '') {
    throw new Error('The restricted launch has no --user-data-dir, so installing the .vsix files could reach the default profile. Nothing was installed.');
  }
  return { extensionsDir, userDataDir: resolve(userData) };
}

// Installs both packed .vsix files in one call of the CLI of the VS Code about to launch, into the extensions folder and
// user-data dir of that launch. --force replaces an install of the same version. The CLI's output goes to stderr, or
// into the error. The time limit keeps a CLI that hangs from hanging the run.
function installRestrictedExtensions(command, args) {
  const { extensionsDir, userDataDir } = restrictedProfile(args);
  const { resolveCliArgsFromVSCodeExecutablePath } = createRequire(import.meta.url)('@vscode/test-electron');
  const [cli] = resolveCliArgsFromVSCodeExecutablePath(command, { reuseMachineInstall: true });
  const vsixFiles = [restrictedVsix(), canaryVsix()];
  const cliArgs = [
    `--extensions-dir=${extensionsDir}`,
    `--user-data-dir=${userDataDir}`,
    ...vsixFiles.flatMap((vsix) => ['--install-extension', vsix]),
    '--force',
  ];
  // The env var is for tests, which shorten the limit instead of waiting out the real one.
  const timeout = Number(process.env.HK_RESTRICTED_INSTALL_TIMEOUT_MS) || RESTRICTED_INSTALL_TIMEOUT_MS;
  // Windows installs VS Code's CLI as code.cmd, which only a shell can run. Quote the way test-electron's innerRunTests does.
  const shell = process.platform === 'win32' && cli.endsWith('.cmd');
  try {
    const output = execFileSync(shell ? `"${cli}"` : cli, shell ? cliArgs.map((arg) => `"${arg}"`) : cliArgs, {
      cwd: CONFIG_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell,
      timeout,
    });
    process.stderr.write(output);
  } catch (error) {
    if (error.code === 'ETIMEDOUT') {
      throw new Error(`Installing ${vsixFiles.join(' and ')} with ${cli} took longer than ${timeout} ms and was stopped.`);
    }
    const detail = [error.stderr, error.stdout].filter((text) => typeof text === 'string' && text !== '').join('\n').trim();
    throw new Error(`Installing ${vsixFiles.join(' and ')} with ${cli} failed:\n${detail || error.message}`);
  }
  return vsixFiles;
}

// VS Code never checks workspace trust for a development extension: `capabilities.untrustedWorkspaces` and the
// Restricted Mode gate apply to installed extensions only. So the restricted window must run History Keeper installed.
// node_modules/@vscode/test-electron/out/runTest.js (3.1.0) can't do that: it always adds `--disable-workspace-trust` to
// the launch, after the config's launchArgs (VS Code reads it as a plain boolean, so launchArgs can't turn trust back on),
// and it needs an extensionDevelopmentPath. So the config gives it a code-free stub folder as that path, and this wraps
// child_process.spawn, which runTest.js reaches through a live binding of its own require. For the one launch whose
// --extensionDevelopmentPath is the stub, it first checks that a load of this config packed the .vsix files in this
// process (the packed flag) and that the launch's extensions folder is a direct extensions-* child of
// .vscode-test/restricted with a user-data folder named too, then installs History Keeper and the canary with that VS
// Code's own CLI, then spawns without the trust flag. If any of that fails it throws and nothing launches. Every other
// spawn passes through untouched. If a newer test-electron stops this from working, the first three tests of the
// restricted run (the workspace is untrusted; the canary is installed but kept out; History Keeper is installed, not
// under development) fail loudly.
const WRAPPED = Symbol.for('history-keeper.restrictedSpawnWrapper');
const DEV_PATH_PREFIX = '--extensionDevelopmentPath=';

// True for a launch whose development path, once resolved, is the stub: a path that only starts with it doesn't count.
function isRestrictedLaunch(args) {
  return (
    Array.isArray(args) &&
    args.some((arg) => typeof arg === 'string' && arg.startsWith(DEV_PATH_PREFIX) && resolve(arg.slice(DEV_PATH_PREFIX.length)) === RESTRICTED_STUB)
  );
}

const childProcess = createRequire(import.meta.url)('child_process');
if (!childProcess.spawn[WRAPPED]) {
  const spawn = childProcess.spawn;
  const wrapped = function (command, args, ...rest) {
    if (!isRestrictedLaunch(args)) {
      return spawn.apply(this, arguments);
    }
    // Read at launch time: the flag is process-wide, so it holds for a launch made by a later evaluation of this file too.
    if (globalThis[PACKED] !== true) {
      throw new Error(
        'This run did not pack the .vsix files, so the restricted window would install an older build or none. Run without --label, or with --label restricted.',
      );
    }
    const vsixFiles = installRestrictedExtensions(command, args);
    console.error(`Restricted test window: installed ${vsixFiles.join(' and ')}, launching without ${TRUST_FLAG}`);
    return spawn.call(this, command, args.filter((arg) => arg !== TRUST_FLAG), ...rest);
  };
  wrapped[WRAPPED] = true;
  childProcess.spawn = wrapped;
}

const multi = freshFixture('multi');
const single = freshFixture('single');
// No folder is opened from this copy: the empty window's tests open its files by absolute path.
freshFixture('empty');
const restricted = freshFixture('restricted');

// A new folder per load, so an install of an earlier build can't survive into this run. A listing only names one.
let restrictedExtensionsDir;
if (LIST_ONLY) {
  restrictedExtensionsDir = join(RESTRICTED_DIR, `${EXTENSIONS_PREFIX}list-only`);
} else {
  mkdirSync(RESTRICTED_DIR, { recursive: true });
  restrictedExtensionsDir = mkdtempSync(join(RESTRICTED_DIR, EXTENSIONS_PREFIX));
}

const configs = [
  {
    // Two project folders, alpha (with a `.history` folder in the classic format) and beta, plus files outside both in `outside/`.
    ...common('multi'),
    label: 'multi',
    files: 'out/test/integration/{smoke,storage,hooks,commands,tree,e2e,metrics}/**/*.test.js',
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
  {
    // Alpha as a plain folder in a window that starts in Restricted Mode: trust is on and no folder is trusted yet.
    // The packaged extension, installed into this config's own extensions folder, is what runs.
    ...common('restricted', {
      trustWorkspace: true,
      // Auto-update would swap the packed build for a gallery one, or fetch a newer canary, in the middle of a run.
      extraSettings: {
        'security.workspace.trust.enabled': true,
        'security.workspace.trust.startupPrompt': 'never',
        'extensions.autoUpdate': false,
        'extensions.autoCheckUpdates': false,
      },
      extensionsDir: restrictedExtensionsDir,
    }),
    label: 'restricted',
    files: 'out/test/integration/restricted/**/*.test.js',
    workspaceFolder: `${restricted}/alpha`,
    extensionDevelopmentPath: RESTRICTED_STUB,
    // test-cli hands this to the extension host, so the tests can tell this run's extensions folder from any other.
    env: { HK_RESTRICTED_EXTENSIONS_DIR: restrictedExtensionsDir },
  },
];

// A run that only lists the configs, or names only other configs, doesn't pay for packing.
if (!LIST_ONLY && !namesOnlyOtherConfigs(runArgs, configs)) {
  packageRestrictedExtensions(restrictedExtensionsDir);
}

export default defineConfig(configs);
