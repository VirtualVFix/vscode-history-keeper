// Checks the `restricted` test config of .vscode-test.mjs without starting VS Code. It opens alpha from its own fixture
// copy in a window whose workspace trust is on and nothing is trusted yet, so the window starts in Restricted Mode. VS
// Code never gates a development extension on workspace trust, so History Keeper must not be one there: the config packs
// the .vsix, and its spawn wrapper installs it with that VS Code's own CLI into a fresh extensions folder made for this
// load, then launches with a small stub folder as the development extension. A canary extension that declares no
// Restricted Mode support is packed and installed with it, so the run can prove the trust gate holds. A run that didn't
// pack refuses the restricted launch rather than install an older .vsix. The config is loaded the way vscode-test loads
// it, in a child node process, with the run's arguments in argv.
import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, type Stats, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { resolveCliArgsFromVSCodeExecutablePath } from '@vscode/test-electron';

const ROOT = path.resolve(__dirname, '../../../..');
const CONFIG_FILE = path.join(ROOT, '.vscode-test.mjs');
/** Where the restricted config packs the .vsix and makes its fresh extensions folders. */
const PACKAGE_DIR = path.join(ROOT, '.vscode-test', 'restricted');
/** The .vsix the restricted config packs, named after package.json. */
const VSIX = path.join(PACKAGE_DIR, `${readManifest<{ name: string }>(ROOT).name}.vsix`);
/** The stub development extension the restricted window runs the tests next to. */
const STUB_HOST = path.join(ROOT, 'test', 'fixtures', 'restricted-host');
/** The canary: a tiny extension that declares no Restricted Mode support, installed next to History Keeper. */
const CANARY_DIR = path.join(ROOT, 'test', 'fixtures', 'restricted-canary');
/** The canary's .vsix the restricted config packs next to History Keeper's, named after the canary's package.json. */
const CANARY_VSIX = path.join(PACKAGE_DIR, `${readManifest<{ name: string }>(CANARY_DIR).name}.vsix`);
/**
 * The process-wide flag a load sets on `globalThis` under `Symbol.for(PACKED_FLAG)` once it has packed both .vsix files.
 * The spawn wrapper refuses a restricted launch unless it is `true`.
 */
const PACKED_FLAG = 'history-keeper.restrictedPacked';
/** The env var the restricted config hands its fresh extensions folder to the tests in. */
const EXTENSIONS_DIR_ENV = 'HK_RESTRICTED_EXTENSIONS_DIR';
/** The env var that shortens the install time limit, for tests only. */
const INSTALL_TIMEOUT_ENV = 'HK_RESTRICTED_INSTALL_TIMEOUT_MS';
/** What the wrapper's refusal of a restricted launch in a run that didn't pack must tell the user. */
const NOT_PACKED_MESSAGE = /pack[\s\S]*--label restricted|--label restricted[\s\S]*pack/i;
/** Fixture copies the configs make, one folder per config. */
const FIXTURE_COPIES = path.join(ROOT, '.vscode-test', 'fixtures');
/** Labels only configs other than restricted, so a load skips packaging and reads the config only. */
const SKIP_PACKAGING = ['--label', 'multi'];
const TRUST_FLAG = '--disable-workspace-trust';
/** The line prefix the loader prints the configs of each evaluation after. */
const CONFIGS_MARKER = 'HK_RESTRICTED_CONFIGS=';
/** The line prefix the loader prints the result of its body after. */
const RESULT_MARKER = 'HK_RESTRICTED_RESULT=';

/** User-data dirs under the OS temp dir that loaded configs made, removed after each test. */
const madeDataDirs: string[] = [];
/** Fresh `extensions-*` folders under PACKAGE_DIR that loaded configs made, removed after each test. */
const madeExtensionDirs: string[] = [];
/** Anything else a test made and must remove, even when it fails. */
const madePaths: string[] = [];

/** One test-cli config, with the fields these tests read. */
interface LoadedConfig {
  label?: string;
  files?: string | string[];
  launchArgs?: string[];
  workspaceFolder?: string;
  extensionDevelopmentPath?: string | string[];
  env?: Record<string, string | undefined>;
}

/** What one load of the config in a child node process gave. */
interface ConfigRun {
  /** The configs of the first evaluation. */
  configs: LoadedConfig[];
  /** What the loader's body returned, as JSON. */
  result: unknown;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  /** The loader's cwd; the repo by default. */
  cwd?: string;
  /** How many times the config module is evaluated in the one process. */
  evaluations?: number;
  /** ES module code run after the configs are loaded, with `configs`, `require`, `path` and `configFile` in scope. Its return value comes back as `result`. */
  body?: string;
  timeout?: number;
  /** Variables added to the loader's env. */
  env?: Record<string, string>;
  /** The config file to load; the repo's .vscode-test.mjs by default. */
  configFile?: string;
}

/** Every value of `--name` in `args`, in its `=` or two-argument form. */
function argValues(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (const [i, arg] of args.entries()) {
    if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(name.length + 3));
    } else if (arg === `--${name}`) {
      const next = args[i + 1];
      if (next !== undefined) {
        values.push(next);
      }
    }
  }
  return values;
}

/** The `--user-data-dir` of a config's launchArgs. */
function userDataDir(config: LoadedConfig): string | undefined {
  return argValues(config.launchArgs ?? [], 'user-data-dir')[0];
}

/** The `--extensions-dir` of a config's launchArgs, resolved against the repo. */
function extensionsDir(config: LoadedConfig): string | undefined {
  const value = argValues(config.launchArgs ?? [], 'extensions-dir')[0];
  return value === undefined ? undefined : path.resolve(ROOT, value);
}

/** Notes the user-data dirs and fresh extensions folders `configs` made, so afterEach removes them. */
function collectMadeDirs(configs: readonly LoadedConfig[]): void {
  for (const config of configs) {
    const dataDir = userDataDir(config);
    if (dataDir !== undefined && path.resolve(dataDir).startsWith(tmpdir())) {
      madeDataDirs.push(dataDir);
    }
    const extensions = extensionsDir(config);
    if (extensions !== undefined && path.dirname(extensions) === PACKAGE_DIR && path.basename(extensions).startsWith('extensions-')) {
      madeExtensionDirs.push(extensions);
    }
  }
}

/** The lines of `stdout` that are not the loader's own marker lines. */
function unmarkedLines(stdout: string): string[] {
  return stdout.split('\n').filter((l) => l.trim() !== '' && !l.startsWith(CONFIGS_MARKER) && !l.startsWith(RESULT_MARKER));
}

/**
 * Loads .vscode-test.mjs in a child node process by its absolute path, with `argv` after the config path as
 * vscode-test sees `--label` and the other options, then runs `options.body` in that process. Every user-data dir and
 * extensions folder the configs made is noted for removal before anything is checked.
 */
function runConfig(argv: readonly string[], options: RunOptions = {}): ConfigRun {
  const script = [
    'const { pathToFileURL } = await import("node:url");',
    'const { createRequire } = await import("node:module");',
    'const path = await import("node:path");',
    'const configFile = process.argv[1];',
    'const configUrl = pathToFileURL(configFile).href;',
    'const require = createRequire(configUrl);',
    'const loaded = [];',
    `for (let i = 0; i < ${options.evaluations ?? 1}; i++) {`,
    '  const mod = await import(i === 0 ? configUrl : `${configUrl}?evaluation=${i}`);',
    '  const exported = await Promise.all([mod.default].flat());',
    '  loaded.push(exported.flatMap((c) => (Array.isArray(c.tests) ? c.tests : [c])));',
    '}',
    'const pick = (c) => ({ label: c.label, files: c.files, launchArgs: c.launchArgs, workspaceFolder: c.workspaceFolder, extensionDevelopmentPath: c.extensionDevelopmentPath, env: c.env });',
    `console.log(${JSON.stringify(CONFIGS_MARKER)} + JSON.stringify(loaded.map((tests) => tests.map(pick))));`,
    'const configs = loaded[0];',
    `const result = await (async () => { ${options.body ?? 'return null;'} })();`,
    `console.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(result ?? null));`,
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, options.configFile ?? CONFIG_FILE, ...argv], {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    timeout: options.timeout ?? 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = child.stdout ?? '';
  const stderr = child.stderr ?? '';
  const configsLine = stdout.split('\n').find((l) => l.startsWith(CONFIGS_MARKER));
  const evaluations = configsLine === undefined ? [] : (JSON.parse(configsLine.slice(CONFIGS_MARKER.length)) as LoadedConfig[][]);
  collectMadeDirs(evaluations.flat());
  assert.equal(child.status, 0, `the config loader failed (${child.error?.message ?? `exit ${child.status}`}):\n${stderr}\n${stdout}`);
  assert.ok(configsLine, `the config loader printed no configs:\n${stdout}`);
  const resultLine = stdout.split('\n').find((l) => l.startsWith(RESULT_MARKER));
  assert.ok(resultLine, `the config loader printed no result:\n${stdout}\n${stderr}`);
  return { configs: evaluations[0] ?? [], result: JSON.parse(resultLine.slice(RESULT_MARKER.length)) as unknown, stdout, stderr };
}

/** Loads the config with `argv` and returns its configs. */
function loadConfigs(argv: readonly string[], cwd?: string): LoadedConfig[] {
  return runConfig(argv, cwd === undefined ? {} : { cwd }).configs;
}

/** The user settings a config's user-data dir starts with. */
function userSettings(config: LoadedConfig): Record<string, unknown> {
  const dataDir = userDataDir(config);
  assert.ok(dataDir, `${config.label}: no --user-data-dir in launchArgs ${JSON.stringify(config.launchArgs)}`);
  const file = path.join(path.resolve(ROOT, dataDir), 'User', 'settings.json');
  assert.ok(existsSync(file), `${config.label}: no ${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

/** The config labelled `label`. */
function configNamed(configs: readonly LoadedConfig[], label: string): LoadedConfig {
  const found = configs.filter((c) => c.label === label);
  assert.equal(found.length, 1, `expected one config labelled ${label}, got labels ${JSON.stringify(configs.map((c) => c.label))}`);
  const [config] = found;
  assert.ok(config);
  return config;
}

/** Loads the config with `argv` and returns the restricted config. */
function loadRestricted(argv: readonly string[], cwd?: string): LoadedConfig {
  return configNamed(loadConfigs(argv, cwd), 'restricted');
}

/** Checks that `config` opens alpha of the restricted fixture copy, and returns that folder. */
function assertOpensRestrictedAlpha(config: LoadedConfig): string {
  assert.ok(config.workspaceFolder, 'restricted: no workspaceFolder');
  const folder = path.resolve(ROOT, config.workspaceFolder);
  assert.equal(folder, path.join(FIXTURE_COPIES, 'restricted', 'alpha'));
  assert.ok(existsSync(path.join(folder, 'hooks', 'sample.txt')), `the fixture copy ${folder} lacks hooks/sample.txt`);
  return folder;
}

/** True when an argument turns workspace trust off, in any form (`--disable-workspace-trust`, `=true`). */
function disablesTrust(arg: string): boolean {
  return arg === TRUST_FLAG || arg.startsWith(`${TRUST_FLAG}=`);
}

/** The single path of an `extensionDevelopmentPath`, resolved against the config file's folder as test-cli does. */
function developmentPath(config: LoadedConfig): string | undefined {
  const value = config.extensionDevelopmentPath;
  if (value === undefined) {
    return undefined;
  }
  const paths = Array.isArray(value) ? value : [value];
  assert.equal(paths.length, 1, `${config.label}: extensionDevelopmentPath ${JSON.stringify(value)}`);
  const [only] = paths;
  assert.ok(only !== undefined);
  return path.resolve(ROOT, only);
}

/** The inode, mtime and size of a file, so a file written, rewritten or replaced gets a new stamp. */
function stampOf(stat: Stats): string {
  return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
}

/**
 * Every file under `dir` with its stamp, so a file written, rewritten, replaced or removed shows as a change.
 * Directories alone are left out: the empty extensions folder every load makes is no sign of packaging.
 */
function fileSnapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        files[path.relative(dir, full)] = stampOf(stat);
      }
    }
  };
  if (existsSync(dir)) {
    walk(dir);
  }
  return files;
}

/** The stamp of one file, or `absent`. */
function fileStamp(file: string): string {
  return existsSync(file) ? stampOf(lstatSync(file)) : 'absent';
}

/** The parsed package.json in `dir`. */
function readManifest<T>(dir: string): T {
  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as T;
}

/** A random value for the fake VS Code to log back, to show the test env reached it. */
function randomEnvMarker(): string {
  return `hk-env-${Math.random().toString(16).slice(2, 10)}`;
}

/** A directory under the OS temp dir for one test, removed after it. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  madePaths.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------

describe('HK-24 (63a7ee6): the restricted test config', () => {
  afterEach(() => {
    for (const dir of [...madeDataDirs.splice(0), ...madeExtensionDirs.splice(0), ...madePaths.splice(0)]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HK-24 (63a7ee6): .vscode-test.mjs has a config labelled restricted', function () {
    this.timeout(60000);
    loadRestricted(SKIP_PACKAGING);
  });

  it('HK-24 (63a7ee6): the restricted config runs the tests in out/test/integration/restricted', function () {
    this.timeout(60000);
    const config = loadRestricted(SKIP_PACKAGING);
    assert.equal(config.files, 'out/test/integration/restricted/**/*.test.js');
  });

  it('HK-24 (63a7ee6): the restricted config keeps workspace trust on, with no --disable-workspace-trust in its launchArgs', function () {
    this.timeout(60000);
    const config = loadRestricted(SKIP_PACKAGING);
    const args = config.launchArgs ?? [];
    assert.deepEqual(args.filter(disablesTrust), [], `restricted launchArgs: ${JSON.stringify(args)}`);
  });

  // --disable-extensions would turn off History Keeper too, now that it is installed and not under development.
  it('HK-24 (63a7ee6): the restricted config leaves installed extensions on, with no --disable-extensions in its launchArgs', function () {
    this.timeout(60000);
    const config = loadRestricted(SKIP_PACKAGING);
    const args = config.launchArgs ?? [];
    assert.deepEqual(
      args.filter((a) => a === '--disable-extensions' || a.startsWith('--disable-extensions=')),
      [],
      `restricted launchArgs: ${JSON.stringify(args)}`,
    );
  });

  it('HK-24 (63a7ee6): every other config still disables workspace trust', function () {
    this.timeout(60000);
    const others = loadConfigs(SKIP_PACKAGING).filter((c) => c.label !== 'restricted');
    assert.ok(others.length >= 3, `expected the multi, single and empty configs, got ${JSON.stringify(others.map((c) => c.label))}`);
    for (const config of others) {
      assert.ok((config.launchArgs ?? []).some(disablesTrust), `${config.label}: launchArgs ${JSON.stringify(config.launchArgs)}`);
    }
  });

  it('HK-24 (63a7ee6): the restricted config has a user-data dir of its own', function () {
    this.timeout(60000);
    const configs = loadConfigs(SKIP_PACKAGING);
    const config = configNamed(configs, 'restricted');
    const own = userDataDir(config);
    assert.ok(own, `restricted: no --user-data-dir in launchArgs ${JSON.stringify(config.launchArgs)}`);
    for (const other of configs.filter((c) => c !== config)) {
      assert.notEqual(userDataDir(other), own, `restricted shares its user-data dir with ${other.label}`);
    }
  });

  it('HK-24 (63a7ee6): the restricted config has an empty extensions folder of its own under .vscode-test/restricted, named extensions-*', function () {
    this.timeout(60000);
    const config = loadRestricted(SKIP_PACKAGING);
    const values = argValues(config.launchArgs ?? [], 'extensions-dir');
    assert.equal(values.length, 1, `restricted: expected one --extensions-dir in launchArgs ${JSON.stringify(config.launchArgs)}`);
    const dir = extensionsDir(config);
    assert.ok(dir);
    assert.equal(path.dirname(dir), PACKAGE_DIR, `the extensions folder ${dir} is not directly under ${PACKAGE_DIR}`);
    assert.match(path.basename(dir), /^extensions-./, `the extensions folder ${dir} is not named extensions-*`);
    assert.ok(existsSync(dir) && lstatSync(dir).isDirectory(), `the extensions folder ${dir} was not made`);
    assert.deepEqual(readdirSync(dir), [], `the extensions folder ${dir} is not empty`);
  });

  it('HK-24 (63a7ee6): each load of the config makes a new extensions folder for the restricted config', function () {
    this.timeout(60000);
    const first = extensionsDir(loadRestricted(SKIP_PACKAGING));
    const second = extensionsDir(loadRestricted(SKIP_PACKAGING));
    assert.ok(first && second, 'setup: the restricted config has no --extensions-dir');
    assert.notEqual(second, first, 'two loads share one extensions folder, so an older install can survive into the next run');
  });

  it('HK-24 (63a7ee6): only the restricted config gets an extensions folder', function () {
    this.timeout(60000);
    for (const config of loadConfigs(SKIP_PACKAGING).filter((c) => c.label !== 'restricted')) {
      assert.deepEqual(argValues(config.launchArgs ?? [], 'extensions-dir'), [], `${config.label}: launchArgs ${JSON.stringify(config.launchArgs)}`);
    }
  });

  it('HK-24 (63a7ee6): the restricted user settings turn workspace trust on and its startup prompt off', function () {
    this.timeout(60000);
    const settings = userSettings(loadRestricted(SKIP_PACKAGING));
    assert.equal(settings['security.workspace.trust.enabled'], true, `settings: ${JSON.stringify(settings)}`);
    assert.equal(settings['security.workspace.trust.startupPrompt'], 'never', `settings: ${JSON.stringify(settings)}`);
  });

  it('HK-24 (63a7ee6): the restricted user settings keep every setting the other test windows get', function () {
    this.timeout(60000);
    const configs = loadConfigs(SKIP_PACKAGING);
    const restricted = userSettings(configNamed(configs, 'restricted'));
    const usual = userSettings(configNamed(configs, 'multi'));
    assert.ok(Object.keys(usual).length > 0, 'setup: the multi window has no user settings');
    for (const [key, value] of Object.entries(usual)) {
      assert.deepEqual(restricted[key], value, `restricted ${key}`);
    }
  });

  // An update mid-run would swap the packed build for a gallery one, or try to install the canary's newer version.
  it('HK-24 (63a7ee6): the restricted user settings turn extension auto-update and update checks off', function () {
    this.timeout(60000);
    const settings = userSettings(loadRestricted(SKIP_PACKAGING));
    assert.equal(settings['extensions.autoUpdate'], false, `settings: ${JSON.stringify(settings)}`);
    assert.equal(settings['extensions.autoCheckUpdates'], false, `settings: ${JSON.stringify(settings)}`);
  });

  // test-cli hands a config's env to the extension host, so the restricted tests can tell this run's folder from any
  // other extensions-* folder.
  it(`HK-24 (63a7ee6): the restricted config passes its extensions folder to the tests in env.${EXTENSIONS_DIR_ENV}, the same folder as its --extensions-dir`, function () {
    this.timeout(60000);
    const config = loadRestricted(SKIP_PACKAGING);
    const dir = extensionsDir(config);
    assert.ok(dir, `setup: restricted has no --extensions-dir in ${JSON.stringify(config.launchArgs)}`);
    const value = config.env?.[EXTENSIONS_DIR_ENV];
    assert.ok(typeof value === 'string' && path.isAbsolute(value), `restricted env.${EXTENSIONS_DIR_ENV}: ${JSON.stringify(config.env)}`);
    assert.equal(path.resolve(value), dir);
  });

  it('HK-24 (63a7ee6): the install of the restricted .vsix files has a time limit of 120 s by default (RESTRICTED_INSTALL_TIMEOUT_MS)', function () {
    this.timeout(60000);
    const run = runConfig(SKIP_PACKAGING, { body: 'const mod = await import(pathToFileURL(configFile).href); return mod.RESTRICTED_INSTALL_TIMEOUT_MS ?? null;' });
    assert.equal(run.result, 120000, '.vscode-test.mjs exports no RESTRICTED_INSTALL_TIMEOUT_MS of 120000');
  });

  it('HK-24 (63a7ee6): the restricted config opens alpha of its own fixture copy as a plain folder', function () {
    this.timeout(60000);
    const configs = loadConfigs(SKIP_PACKAGING);
    const config = configNamed(configs, 'restricted');
    const folder = assertOpensRestrictedAlpha(config);
    for (const other of configs.filter((c) => c !== config && c.workspaceFolder !== undefined)) {
      const otherFolder = path.resolve(ROOT, other.workspaceFolder ?? '');
      assert.ok(!folder.startsWith(path.dirname(otherFolder) + path.sep), `restricted opens a folder of the ${other.label} copy`);
    }
  });

  it('HK-24 (63a7ee6): the restricted config runs the stub in test/fixtures/restricted-host as its development extension, not History Keeper', function () {
    this.timeout(60000);
    const config = loadRestricted(SKIP_PACKAGING);
    assert.equal(developmentPath(config), STUB_HOST);
  });

  it("HK-24 (63a7ee6): the other configs still run the repo's own bundle", function () {
    this.timeout(60000);
    for (const config of loadConfigs(SKIP_PACKAGING).filter((c) => c.label !== 'restricted')) {
      const dev = developmentPath(config);
      assert.ok(dev === undefined || dev === ROOT, `${config.label}: extensionDevelopmentPath ${dev}`);
    }
  });

  describe('HK-24 (63a7ee6): the stub development extension', () => {
    interface Manifest {
      name?: string;
      publisher?: string;
      engines?: { vscode?: string };
      main?: string;
      browser?: string;
    }
    const stub = (): Manifest => readManifest<Manifest>(STUB_HOST);
    const repo = (): Manifest => readManifest<Manifest>(ROOT);

    it('HK-24 (63a7ee6): the stub folder holds only a package.json', () => {
      assert.deepEqual(readdirSync(STUB_HOST), ['package.json']);
    });

    it('HK-24 (63a7ee6): the stub has its own name and publisher, so its id is not History Keeper', () => {
      const manifest = stub();
      assert.ok(manifest.name && manifest.publisher, `stub manifest: ${JSON.stringify(manifest)}`);
      assert.notEqual(manifest.name, repo().name);
      assert.notEqual(manifest.publisher, repo().publisher);
    });

    it('HK-24 (63a7ee6): the stub runs on the same VS Code versions as History Keeper, ^1.81.0', () => {
      assert.equal(stub().engines?.vscode, '^1.81.0');
      assert.equal(repo().engines?.vscode, '^1.81.0');
    });

    it('HK-24 (63a7ee6): the stub has no code to run: no main and no browser entry', () => {
      const manifest = stub();
      assert.equal(manifest.main, undefined);
      assert.equal(manifest.browser, undefined);
    });
  });

  // Installed next to History Keeper, the canary declares no Restricted Mode support. The restricted run checks that it is
  // on disk but not loaded, which proves VS Code's trust gate is in force for installed extensions in that window.
  describe('HK-24 (63a7ee6): the canary extension', () => {
    interface CanaryManifest {
      name?: string;
      publisher?: string;
      version?: string;
      engines?: { vscode?: string };
      main?: string;
      activationEvents?: string[];
      capabilities?: { untrustedWorkspaces?: { supported?: unknown } };
    }
    const canary = (): CanaryManifest => readManifest<CanaryManifest>(CANARY_DIR);

    it('HK-24 (63a7ee6): the canary has a name of its own and the same test publisher as the stub, at version 0.0.1', () => {
      const manifest = canary();
      const stub = readManifest<CanaryManifest>(STUB_HOST);
      assert.ok(manifest.name, `canary manifest: ${JSON.stringify(manifest)}`);
      assert.notEqual(manifest.name, stub.name);
      assert.notEqual(manifest.name, readManifest<CanaryManifest>(ROOT).name);
      assert.equal(manifest.publisher, stub.publisher);
      assert.equal(manifest.version, '0.0.1');
    });

    it('HK-24 (63a7ee6): the canary declares no Restricted Mode support: capabilities.untrustedWorkspaces.supported is false', () => {
      assert.equal(canary().capabilities?.untrustedWorkspaces?.supported, false);
    });

    it('HK-24 (63a7ee6): the canary runs on ^1.81.0 and asks to start once startup has finished', () => {
      const manifest = canary();
      assert.equal(manifest.engines?.vscode, '^1.81.0');
      assert.deepEqual(manifest.activationEvents, ['onStartupFinished']);
    });

    // Code to run is what makes VS Code gate it: an extension with nothing to start would prove nothing.
    it('HK-24 (63a7ee6): the canary has a main entry, ./extension.js, that exports activate and deactivate', () => {
      const manifest = canary();
      assert.equal(manifest.main, './extension.js');
      const entry = path.join(CANARY_DIR, 'extension.js');
      assert.ok(existsSync(entry), `no ${entry}`);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const loaded = require(entry) as { activate?: unknown; deactivate?: unknown };
      assert.equal(typeof loaded.activate, 'function');
      assert.equal(typeof loaded.deactivate, 'function');
    });

    it('HK-24 (63a7ee6): the canary packs with a plain vsce package, offline and with no prompt', function () {
      this.timeout(120000);
      const out = path.join(tempDir('history-keeper-canary-pack-'), 'canary.vsix');
      const vsce = path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
      const child = spawnSync(process.execPath, [vsce, 'package', '--out', out], { cwd: CANARY_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 });
      assert.equal(child.status, 0, `vsce package failed in ${CANARY_DIR}:\n${child.stderr}\n${child.stdout}`);
      const entries = execFileSync('unzip', ['-Z1', out], { encoding: 'utf8' }).split('\n');
      assert.ok(entries.includes('extension/extension.js'), `the canary .vsix holds no extension/extension.js: ${entries.join(', ')}`);
    });
  });

  // Every path the config makes or names comes from the config file's folder, so vscode-test run from a subfolder or
  // with --config from elsewhere sets up the same run.
  describe('HK-24 (63a7ee6): paths are anchored on the config file, not the cwd', () => {
    it('HK-24 (63a7ee6): loaded from another cwd, the config makes a fresh fixture copy in the repo and nothing in that cwd', function () {
      this.timeout(60000);
      const cwd = tempDir('history-keeper-other-cwd-');
      const stale = path.join(FIXTURE_COPIES, 'restricted', 'hk-stale-marker.txt');
      mkdirSync(path.dirname(stale), { recursive: true });
      writeFileSync(stale, 'left by an earlier run\n');
      madePaths.push(stale);
      assertOpensRestrictedAlpha(loadRestricted(SKIP_PACKAGING, cwd));
      assert.ok(!existsSync(stale), 'the restricted fixture copy in the repo was not made fresh by this load');
      assert.deepEqual(readdirSync(cwd), [], `the load wrote into its cwd ${cwd}`);
    });

    it('HK-24 (63a7ee6): loaded from another cwd, the restricted config names the same stub and an extensions folder in the repo', function () {
      this.timeout(60000);
      const cwd = tempDir('history-keeper-other-cwd-');
      const config = loadRestricted(SKIP_PACKAGING, cwd);
      assert.equal(developmentPath(config), STUB_HOST);
      const dir = extensionsDir(config);
      assert.ok(dir, `restricted: no --extensions-dir in launchArgs ${JSON.stringify(config.launchArgs)}`);
      assert.equal(path.dirname(dir), PACKAGE_DIR);
      assert.ok(existsSync(dir), `the extensions folder ${dir} was not made`);
    });

    // VS Code resolves a relative --extensions-dir or --user-data-dir against its own cwd, which is vscode-test's.
    it('HK-24 (63a7ee6): the restricted --extensions-dir and --user-data-dir are absolute paths', function () {
      this.timeout(60000);
      const config = loadRestricted(SKIP_PACKAGING);
      const args = config.launchArgs ?? [];
      for (const name of ['extensions-dir', 'user-data-dir']) {
        const values = argValues(args, name);
        assert.equal(values.length, 1, `restricted: --${name} in ${JSON.stringify(args)}`);
        assert.ok(path.isAbsolute(values[0] ?? ''), `restricted: --${name} ${values[0]} is relative`);
      }
    });

    it('HK-24 (63a7ee6): loaded from another cwd with labels that include restricted, the config still packs the .vsix in the repo', function () {
      this.timeout(300000);
      const cwd = tempDir('history-keeper-other-cwd-');
      const before = fileStamp(VSIX);
      loadRestricted(['--label', 'restricted'], cwd);
      assert.notEqual(fileStamp(VSIX), before, `${VSIX} was not written by this load`);
      assert.deepEqual(readdirSync(cwd), [], `the load wrote into its cwd ${cwd}`);
    });
  });

  describe('HK-24 (63a7ee6): packaging at config load', () => {
    /** The labels of the configs in the order the config file lists them, for numeric --label indexes. */
    function configOrder(): string[] {
      return loadConfigs(SKIP_PACKAGING).map((c) => c.label ?? '');
    }

    function indexOf(label: string): string {
      const index = configOrder().indexOf(label);
      assert.ok(index >= 0, `setup: no config labelled ${label}`);
      return String(index);
    }

    function assertSkipsPackaging(argv: readonly string[]): void {
      const before = fileSnapshot(PACKAGE_DIR);
      const configs = loadConfigs(argv);
      // The restricted config is still there, so "nothing packaged" means skipped, not missing.
      configNamed(configs, 'restricted');
      assert.deepEqual(fileSnapshot(PACKAGE_DIR), before, `loading with ${argv.join(' ')} wrote or removed files under ${PACKAGE_DIR}`);
    }

    function assertPackages(argv: readonly string[]): void {
      const before = fileStamp(VSIX);
      loadRestricted(argv);
      assert.notEqual(fileStamp(VSIX), before, `loading with ${JSON.stringify(argv)} did not pack ${VSIX}`);
    }

    // Each form of --label vscode-test accepts, naming only configs other than restricted. test-cli's --label is a yargs
    // array: it takes every following token up to the next one that starts with `-`.
    const OTHERS_ONLY: ReadonlyArray<readonly string[]> = [
      ['--label', 'multi'],
      ['-l', 'single'],
      ['--label=empty'],
      ['--label', 'multi', '-l', 'single'],
      ['--label', 'multi', 'single', 'empty'],
      ['-l', 'multi', 'single'],
      ['--label', 'multi', '--code-version', 'stable'],
      // `--label=x` and `-l=x` take the tokens after them too, up to the next option.
      ['--label=multi', 'single'],
      ['-l=multi', 'empty'],
    ];

    for (const argv of OTHERS_ONLY) {
      it(`HK-24 (63a7ee6): runs no vsce package when the run's labels name only other configs (${argv.join(' ')})`, function () {
        this.timeout(120000);
        assertSkipsPackaging(argv);
      });
    }

    it('HK-24 (63a7ee6): runs no vsce package when a numeric --label indexes another config (--label <index of multi>)', function () {
      this.timeout(120000);
      assertSkipsPackaging(['--label', indexOf('multi')]);
    });

    it('HK-24 (63a7ee6): runs no vsce package when --label=<index> and a name both point at other configs', function () {
      this.timeout(120000);
      assertSkipsPackaging([`--label=${indexOf('single')}`, '-l', 'empty']);
    });

    it('HK-24 (63a7ee6): a run with no --label packs the extension as a release does, then leaves the source-mapped bundle in dist/', function () {
      this.timeout(300000);
      const before = fileStamp(VSIX);
      loadRestricted([]);

      assert.notEqual(fileStamp(VSIX), before, `${VSIX} was not written by this load`);
      const entries = execFileSync('unzip', ['-Z1', VSIX], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
      assert.ok(entries.includes('extension/dist/extension.js'), `the .vsix holds no extension/dist/extension.js: ${entries.join(', ')}`);
      assert.ok(!entries.some((e) => e.startsWith('extension/src/')), 'the .vsix holds src/, so it is not the packaged file list');
      const shipped = execFileSync('unzip', ['-p', VSIX, 'extension/dist/extension.js'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      assert.doesNotMatch(shipped, /sourceMappingURL=/, 'the bundle in the .vsix is not the production build');
      const repoBundle = path.join(ROOT, 'dist', 'extension.js');
      assert.ok(existsSync(repoBundle), `no ${repoBundle} after the load`);
      assert.match(readFileSync(repoBundle, 'utf8'), /sourceMappingURL=extension\.js\.map/, "dist/extension.js isn't the source-mapped build the other configs run");
    });

    it('HK-24 (63a7ee6): a run with a bare --label and no value packs the extension, as every config runs', function () {
      this.timeout(300000);
      assertPackages(['--label']);
    });

    it('HK-24 (63a7ee6): a run whose labels include restricted packs the extension (-l multi --label=restricted)', function () {
      this.timeout(300000);
      assertPackages(['-l', 'multi', '--label=restricted']);
    });

    it('HK-24 (63a7ee6): a run whose one --label takes several names, restricted among them, packs the extension (--label multi restricted)', function () {
      this.timeout(300000);
      assertPackages(['--label', 'multi', 'restricted']);
    });

    it('HK-24 (63a7ee6): a run whose numeric --label indexes the restricted config packs the extension', function () {
      this.timeout(300000);
      assertPackages(['--label', indexOf('restricted')]);
    });

    // yargs reads `--label=x` and `-l=x` as greedy arrays too: the tokens after them that don't start with `-` are labels.
    const GREEDY_EQUALS: ReadonlyArray<readonly string[]> = [
      ['--label=multi', 'restricted'],
      ['-l=multi', 'restricted'],
    ];

    for (const argv of GREEDY_EQUALS) {
      it(`HK-24 (63a7ee6): a run whose --label=<name> takes restricted from the next token packs the extension (${argv.join(' ')})`, function () {
        this.timeout(300000);
        assertPackages(argv);
      });
    }

    it('HK-24 (63a7ee6): a run with a label no config has packs the extension, to fail safe', function () {
      this.timeout(300000);
      assertPackages(['--label', 'multi', 'no-such-config']);
    });

    it('HK-24 (63a7ee6): a run with a numeric --label past the last config packs the extension, to fail safe', function () {
      this.timeout(300000);
      assertPackages(['--label', String(configOrder().length + 5)]);
    });

    it('HK-24 (63a7ee6): packing removes the extensions-* folders of earlier loads and keeps the one this load made', function () {
      this.timeout(300000);
      mkdirSync(PACKAGE_DIR, { recursive: true });
      const stale = mkdtempSync(path.join(PACKAGE_DIR, 'extensions-hk-stale-'));
      madePaths.push(stale);
      writeFileSync(path.join(stale, 'extensions.json'), '[]\n');
      const config = loadRestricted(['--label', 'restricted']);
      assert.ok(!existsSync(stale), `the earlier extensions folder ${stale} is still there`);
      const own = extensionsDir(config);
      assert.ok(own, 'restricted: no --extensions-dir');
      assert.ok(existsSync(own), `this load's extensions folder ${own} was removed`);
    });

    it('HK-24 (63a7ee6): packing writes nothing to stdout: vsce, esbuild and the rest send their output to stderr', function () {
      this.timeout(300000);
      const before = fileStamp(VSIX);
      const run = runConfig(['--label', 'restricted']);
      assert.notEqual(fileStamp(VSIX), before, 'setup: this load did not pack the .vsix');
      assert.deepEqual(unmarkedLines(run.stdout), [], 'the config load wrote to stdout');
    });

    it('HK-24 (63a7ee6): packing also packs the canary into .vscode-test/restricted/<canary name>.vsix, with its manifest and code', function () {
      this.timeout(300000);
      const before = fileStamp(CANARY_VSIX);
      loadRestricted(['--label', 'restricted']);
      assert.notEqual(fileStamp(CANARY_VSIX), before, `${CANARY_VSIX} was not written by this load`);
      const entries = execFileSync('unzip', ['-Z1', CANARY_VSIX], { encoding: 'utf8' }).split('\n');
      assert.ok(entries.includes('extension/extension.js'), `the canary .vsix holds no extension/extension.js: ${entries.join(', ')}`);
      const manifest = JSON.parse(execFileSync('unzip', ['-p', CANARY_VSIX, 'extension/package.json'], { encoding: 'utf8' })) as {
        name?: string;
        capabilities?: { untrustedWorkspaces?: { supported?: unknown } };
      };
      assert.equal(manifest.name, readManifest<{ name: string }>(CANARY_DIR).name);
      assert.equal(manifest.capabilities?.untrustedWorkspaces?.supported, false);
    });

    it(`HK-24 (63a7ee6): a load that packs sets the process-wide packed flag, globalThis[Symbol.for('${PACKED_FLAG}')] === true`, function () {
      this.timeout(300000);
      const before = fileStamp(VSIX);
      const run = runConfig(['--label', 'restricted'], { body: `return globalThis[Symbol.for(${JSON.stringify(PACKED_FLAG)})] ?? null;` });
      assert.notEqual(fileStamp(VSIX), before, 'setup: this load did not pack the .vsix');
      assert.equal(run.result, true);
    });

    it('HK-24 (63a7ee6): a load that skips packing leaves the packed flag unset', function () {
      this.timeout(60000);
      const run = runConfig(SKIP_PACKAGING, { body: `return globalThis[Symbol.for(${JSON.stringify(PACKED_FLAG)})] ?? null;` });
      assert.notEqual(run.result, true);
    });

    // The earlier design unpacked the .vsix into .vscode-test/restricted; none of that may linger next to the new files.
    it("HK-24 (63a7ee6): packing leaves only this load's extensions folder and the two .vsix files in .vscode-test/restricted", function () {
      this.timeout(300000);
      mkdirSync(path.join(PACKAGE_DIR, 'extension'), { recursive: true });
      const leftovers = [
        path.join(PACKAGE_DIR, 'extension'),
        path.join(PACKAGE_DIR, 'extension.vsixmanifest'),
        path.join(PACKAGE_DIR, '[Content_Types].xml'),
        path.join(PACKAGE_DIR, 'hk-stray-file.txt'),
        mkdtempSync(path.join(PACKAGE_DIR, 'extensions-hk-stale-')),
      ];
      madePaths.push(...leftovers);
      writeFileSync(path.join(PACKAGE_DIR, 'extension', 'package.json'), '{}\n');
      for (const file of leftovers.slice(1, 4)) {
        writeFileSync(file, 'left by an earlier run\n');
      }
      const own = extensionsDir(loadRestricted(['--label', 'restricted']));
      assert.ok(own, 'restricted: no --extensions-dir');
      assert.deepEqual(readdirSync(PACKAGE_DIR).sort(), [path.basename(own), path.basename(CANARY_VSIX), path.basename(VSIX)].sort());
    });

    describe('HK-24 (63a7ee6): --list-configuration', () => {
      it('HK-24 (63a7ee6): --list-configuration with no --label runs no vsce package', function () {
        this.timeout(120000);
        assertSkipsPackaging(['--list-configuration']);
      });

      it('HK-24 (63a7ee6): --list-configuration runs no vsce package even when the labels name restricted', function () {
        this.timeout(120000);
        assertSkipsPackaging(['--label', 'restricted', '--list-configuration']);
      });

      it('HK-24 (63a7ee6): --list-configuration=true runs no vsce package', function () {
        this.timeout(120000);
        assertSkipsPackaging(['--list-configuration=true']);
      });

      // yargs reads both as list-configuration false: the run executes, so it needs the .vsix.
      it('HK-24 (63a7ee6): --list-configuration=false packs the extension, as a normal run does', function () {
        this.timeout(300000);
        assertPackages(['--list-configuration=false']);
      });

      it('HK-24 (63a7ee6): --no-list-configuration packs the extension, as a normal run does', function () {
        this.timeout(300000);
        assertPackages(['--no-list-configuration']);
      });

      it('HK-24 (63a7ee6): vscode-test --list-configuration prints only the JSON list of configs', function () {
        this.timeout(300000);
        const bin = path.join(ROOT, 'node_modules', '@vscode', 'test-cli', 'out', 'bin.mjs');
        const child = spawnSync(process.execPath, [bin, '--list-configuration'], { cwd: ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024 });
        let listed: unknown;
        try {
          listed = JSON.parse(child.stdout ?? '');
        } catch {
          listed = undefined;
        }
        if (Array.isArray(listed)) {
          collectMadeDirs(listed.map((entry) => ((entry as { config?: LoadedConfig }).config ?? {}) as LoadedConfig));
        }
        assert.equal(child.status, 0, `vscode-test --list-configuration failed:\n${child.stderr}`);
        assert.ok(Array.isArray(listed), `stdout is not one JSON list:\n${child.stdout}`);
        assert.ok(listed.length >= 4, `expected every config in the list, got ${listed.length}`);
      });
    });
  });

  // Listing the configs must not touch what a running suite uses: its fixture copies, user-data dirs and the restricted
  // folder. These loads run in a copy of the config setup under a temp dir, so a load that still resets the fixtures
  // can't reach the repo's own copies, with vsce and the bundle step replaced by stand-ins that log each call.
  describe('HK-58: a list-only load has no side effects', () => {
    const FIXTURE_NAMES = ['multi', 'single', 'empty', 'restricted'];
    const SENTINEL = 'hk-sentinel.txt';
    const SENTINEL_TEXT = 'left by a running suite\n';

    /** A copy of the config setup in a temp dir, loaded with its own TMPDIR. */
    interface ConfigCopy {
      root: string;
      configFile: string;
      /** The loader's temp dir: the user-data dirs a load makes land here. */
      tmp: string;
      /** The copy's .vscode-test/fixtures. */
      fixtureCopies: string;
      /** The copy's .vscode-test/restricted. */
      restrictedDir: string;
      /** The stand-ins' calls, one line each: `vsce <args>` or `esbuild`. */
      toolCalls(): string[];
    }

    /**
     * Copies .vscode-test.mjs, package.json and the fixtures it reads into a fresh temp dir, links test-cli and
     * test-electron from the repo, and puts a logging stand-in at the paths the config runs vsce and esbuild.js from.
     */
    function makeConfigCopy(): ConfigCopy {
      const root = tempDir('history-keeper-config-copy-');
      const log = path.join(root, 'tool-calls.log');
      cpSync(CONFIG_FILE, path.join(root, '.vscode-test.mjs'));
      cpSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
      for (const fixture of ['workspace', 'restricted-host', 'restricted-canary']) {
        cpSync(path.join(ROOT, 'test', 'fixtures', fixture), path.join(root, 'test', 'fixtures', fixture), { recursive: true });
      }
      const scoped = path.join(root, 'node_modules', '@vscode');
      mkdirSync(scoped, { recursive: true });
      for (const dependency of ['test-cli', 'test-electron']) {
        symlinkSync(path.join(ROOT, 'node_modules', '@vscode', dependency), path.join(scoped, dependency), 'junction');
      }
      const logLine = (prefix: string): string =>
        `require('fs').appendFileSync(${JSON.stringify(log)}, [${JSON.stringify(prefix)}, ...process.argv.slice(2)].join(' ') + '\\n');\n`;
      mkdirSync(path.join(scoped, 'vsce'), { recursive: true });
      writeFileSync(path.join(scoped, 'vsce', 'vsce'), logLine('vsce'));
      writeFileSync(path.join(root, 'esbuild.js'), logLine('esbuild'));
      const tmp = path.join(root, 'tmp');
      mkdirSync(tmp);
      return {
        root,
        configFile: path.join(root, '.vscode-test.mjs'),
        tmp,
        fixtureCopies: path.join(root, '.vscode-test', 'fixtures'),
        restrictedDir: path.join(root, '.vscode-test', 'restricted'),
        toolCalls: () =>
          existsSync(log)
            ? readFileSync(log, 'utf8')
                .split('\n')
                .filter((l) => l !== '')
            : [],
      };
    }

    /** Loads the copy's config with `argv`, its temp dir as TMPDIR, and returns the configs. */
    function loadCopy(copy: ConfigCopy, argv: readonly string[]): LoadedConfig[] {
      return runConfig(argv, { configFile: copy.configFile, env: { TMPDIR: copy.tmp, TMP: copy.tmp, TEMP: copy.tmp } }).configs;
    }

    /** Puts a sentinel file in each of the four fixture copies, as a running suite's own files would be. */
    function placeSentinels(copy: ConfigCopy): void {
      for (const name of FIXTURE_NAMES) {
        mkdirSync(path.join(copy.fixtureCopies, name), { recursive: true });
        writeFileSync(path.join(copy.fixtureCopies, name, SENTINEL), SENTINEL_TEXT);
      }
    }

    /** The fixture copies whose sentinel is gone or changed. */
    function resetFixtures(copy: ConfigCopy): string[] {
      return FIXTURE_NAMES.filter((name) => {
        const file = path.join(copy.fixtureCopies, name, SENTINEL);
        return !existsSync(file) || readFileSync(file, 'utf8') !== SENTINEL_TEXT;
      });
    }

    /** What a list-only and a normal load should both give: everything but the per-load folder paths. */
    function shapeOf(configs: readonly LoadedConfig[]): unknown[] {
      return configs.map((c) => ({
        label: c.label,
        files: c.files,
        workspaceFolder: c.workspaceFolder,
        extensionDevelopmentPath: c.extensionDevelopmentPath,
        launchArgs: (c.launchArgs ?? []).map((arg) => arg.replace(/^(--(?:user-data-dir|extensions-dir)=).*$/, '$1<dir>')),
        envKeys: Object.keys(c.env ?? {}).sort(),
      }));
    }

    const LIST_ONLY: ReadonlyArray<readonly string[]> = [['--list-configuration'], ['--list-configuration=true'], ['--label', 'restricted', '--list-configuration']];

    for (const argv of LIST_ONLY) {
      it(`HK-58: a list-only load keeps the sentinel file in each of the four fixture copies (${argv.join(' ')})`, function () {
        this.timeout(60000);
        const copy = makeConfigCopy();
        placeSentinels(copy);
        loadCopy(copy, argv);
        assert.deepEqual(resetFixtures(copy), [], 'the load replaced these fixture copies');
      });
    }

    it('HK-58: a list-only load in a fresh checkout makes no .vscode-test folder at all', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      loadCopy(copy, ['--list-configuration']);
      assert.ok(!existsSync(path.join(copy.root, '.vscode-test')), `the load made ${path.join(copy.root, '.vscode-test')}`);
    });

    it('HK-58: a list-only load makes no user-data dir in the temp dir', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      loadCopy(copy, ['--list-configuration']);
      assert.deepEqual(readdirSync(copy.tmp), [], `the load wrote into its temp dir ${copy.tmp}`);
    });

    it('HK-58: a list-only load makes no .vscode-test/restricted folder', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      placeSentinels(copy);
      loadCopy(copy, ['--list-configuration']);
      assert.ok(!existsSync(copy.restrictedDir), `the load made ${copy.restrictedDir}`);
    });

    it('HK-58: a list-only load leaves an existing .vscode-test/restricted as it was: no new extensions-* folder, nothing removed', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      const earlier = path.join(copy.restrictedDir, 'extensions-hk-earlier');
      mkdirSync(earlier, { recursive: true });
      writeFileSync(path.join(earlier, 'extensions.json'), '[]\n');
      writeFileSync(path.join(copy.restrictedDir, 'hk-earlier.vsix'), 'an earlier package\n');
      const before = readdirSync(copy.restrictedDir).sort();
      loadCopy(copy, ['--list-configuration']);
      assert.deepEqual(readdirSync(copy.restrictedDir).sort(), before);
      assert.deepEqual(readdirSync(earlier), ['extensions.json'], 'the load changed the earlier extensions folder');
    });

    it('HK-58: a list-only load runs neither vsce nor the bundle step, even with --label restricted', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      loadCopy(copy, ['--label', 'restricted', '--list-configuration']);
      assert.deepEqual(copy.toolCalls(), []);
    });

    it('HK-58: a list-only load still returns the four configs, labelled multi, single, empty and restricted', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      const configs = loadCopy(copy, ['--list-configuration']);
      assert.deepEqual(
        configs.map((c) => c.label),
        ['multi', 'single', 'empty', 'restricted'],
      );
    });

    it('HK-58: a list-only load names the same files, folders, development path and launch flags as a normal load', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      const listed = loadCopy(copy, ['--list-configuration']);
      const normal = loadCopy(copy, SKIP_PACKAGING);
      assert.deepEqual(shapeOf(listed), shapeOf(normal));
    });

    it('HK-58: a normal load (--label multi) still replaces each fixture copy with a fresh one', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      placeSentinels(copy);
      loadCopy(copy, SKIP_PACKAGING);
      assert.deepEqual(resetFixtures(copy), FIXTURE_NAMES, 'these fixture copies kept the sentinel');
      for (const name of ['multi', 'single', 'restricted']) {
        assert.ok(existsSync(path.join(copy.fixtureCopies, name, 'alpha')), `the ${name} fixture copy has no alpha folder`);
      }
    });

    it('HK-58: a normal load (--label multi) still makes one history-keeper-test-* user-data dir per config in the temp dir', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      loadCopy(copy, SKIP_PACKAGING);
      const made = readdirSync(copy.tmp).filter((name) => name.startsWith('history-keeper-test-'));
      assert.equal(made.length, 4, `user-data dirs in ${copy.tmp}: ${readdirSync(copy.tmp).join(', ')}`);
    });

    // yargs reads it as list-configuration false, so the run executes and needs fresh fixtures.
    it('HK-58: --list-configuration=false is a normal load: it replaces each fixture copy with a fresh one', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      placeSentinels(copy);
      loadCopy(copy, ['--label', 'multi', '--list-configuration=false']);
      assert.deepEqual(resetFixtures(copy), FIXTURE_NAMES, 'these fixture copies kept the sentinel');
    });

    // Shows the stand-ins are where the config looks for vsce and esbuild.js, so an empty log above means nothing ran.
    it('HK-58: in the copy, a normal load with --label restricted runs the vsce stand-in for both packages, then the bundle step', function () {
      this.timeout(60000);
      const copy = makeConfigCopy();
      loadCopy(copy, ['--label', 'restricted']);
      const calls = copy.toolCalls();
      assert.equal(calls.filter((call) => call.startsWith('vsce package ')).length, 2, `calls: ${calls.join(' | ')}`);
      assert.equal(calls.at(-1), 'esbuild', `calls: ${calls.join(' | ')}`);
    });
  });

  // @vscode/test-electron always adds --disable-workspace-trust to the VS Code launch, after the config's launchArgs. The
  // config wraps child_process.spawn so that only the restricted window's launch loses it, after the .vsix is installed.
  describe('HK-24 (63a7ee6): the launch of the restricted window', () => {
    /** One call of the fake VS Code, as it logged it. */
    interface FakeCall {
      role: 'launch' | 'cli';
      args: string[];
      envMarker: string | null;
    }

    /** A fake VS Code: an executable and the CLI test-electron resolves from it, both node scripts that log each call. */
    interface FakeCode {
      executable: string;
      cli: string;
      dir: string;
      calls(): FakeCall[];
    }

    /** What the CLI writes to stdout on every call, which must never reach the run's stdout. */
    const CLI_STDOUT = 'HK_FAKE_CLI_STDOUT';
    /** What the CLI writes to stderr when the install fails. */
    const INSTALL_FAILURE = 'HK_FAKE_INSTALL_FAILED: the .vsix is not a valid extension';

    /**
     * Lays out a fake VS Code under a fresh temp dir whose path has a space, so a shell would split it. On macOS that's
     * `Fake Code.app/Contents/MacOS/Electron`, and the CLI goes where test-electron's resolveCliArgsFromVSCodeExecutablePath
     * puts it, `Fake Code.app/Contents/Resources/app/bin/code`; on Linux `Fake Code/code` and `Fake Code/bin/code`.
     */
    function makeFakeCode({ installFails = false, installSleepsMs = 0 } = {}): FakeCode {
      const dir = tempDir('history-keeper-fake-code-');
      const log = path.join(dir, 'calls.jsonl');
      const executable =
        process.platform === 'darwin' ? path.join(dir, 'Fake Code.app', 'Contents', 'MacOS', 'Electron') : path.join(dir, 'Fake Code', 'code');
      const [cli] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
      assert.ok(cli && cli !== executable, `setup: test-electron resolves no separate CLI for ${executable}`);
      const node = /\s/.test(process.execPath) ? '/usr/bin/env node' : process.execPath;
      const script = (role: FakeCall['role']): string =>
        [
          `#!${node}`,
          "const fs = require('fs');",
          `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ role: ${JSON.stringify(role)}, args: process.argv.slice(2), envMarker: process.env.HK_FAKE_ENV_MARKER ?? null }) + '\\n');`,
          role === 'cli' ? `process.stdout.write(${JSON.stringify(`${CLI_STDOUT}\n`)});` : "process.stdout.write('HK_FAKE_LAUNCH_STDOUT\\n');",
          role === 'cli' && installFails
            ? `process.stderr.write(${JSON.stringify(`${INSTALL_FAILURE}\n`)}); process.exit(1);`
            : role === 'cli' && installSleepsMs > 0
              ? `setTimeout(() => process.exit(0), ${installSleepsMs});`
              : 'process.exit(0);',
          '',
        ].join('\n');
      for (const [file, role] of [
        [executable, 'launch'],
        [cli, 'cli'],
      ] as const) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, script(role));
        chmodSync(file, 0o755);
      }
      return {
        executable,
        cli,
        dir,
        calls: () =>
          existsSync(log)
            ? readFileSync(log, 'utf8')
                .split('\n')
                .filter((l) => l !== '')
                .map((l) => JSON.parse(l) as FakeCall)
            : [],
      };
    }

    /** A fresh extensions-* folder directly under .vscode-test/restricted, the only place a restricted install may go. */
    function packageExtensionsDir(): string {
      mkdirSync(PACKAGE_DIR, { recursive: true });
      const dir = mkdtempSync(path.join(PACKAGE_DIR, 'extensions-hk-test-'));
      madePaths.push(dir);
      return dir;
    }

    /** test-electron's launch arguments around a development path, with the profile folder arguments given. */
    function launchArgsWith(profile: readonly string[], devPath: string): string[] {
      return [...profile, '--no-sandbox', TRUST_FLAG, '--extensionTestsPath=/tmp/hk-fake-tests', `--extensionDevelopmentPath=${devPath}`];
    }

    /** test-electron's launch arguments around a development path, with this launch's own profile folders. */
    function launchArgs(fake: FakeCode, devPath: string): string[] {
      return launchArgsWith([`--extensions-dir=${packageExtensionsDir()}`, `--user-data-dir=${path.join(fake.dir, 'user data')}`], devPath);
    }

    /** What a spawn through the loaded config's child_process did. */
    interface SpawnResult {
      /** The message of the error spawn threw, if it threw. */
      threw?: string;
      code?: number | string | null;
      /** The arguments spawn got. */
      args: string[];
      /** How long the spawn call took before it returned or threw. */
      elapsedMs: number;
    }

    interface LaunchOptions {
      /** Added to the env of the spawned VS Code. */
      env?: Record<string, string>;
      evaluations?: number;
      /** The run's arguments; `--label multi` by default, so nothing is packed. */
      argv?: readonly string[];
      /**
       * Sets the packed flag the way a packing load does, before the spawn, so the wrapper treats the load as one that
       * packed without paying for vsce. True by default; false leaves the flag as the load left it.
       */
      packed?: boolean;
      /** Added to the loader's env. */
      loaderEnv?: Record<string, string>;
      timeout?: number;
    }

    /**
     * Loads .vscode-test.mjs `evaluations` times, then spawns the fake VS Code through the same `child_process.spawn`
     * test-electron uses. `args` are the launch arguments, or `restricted-config` for the restricted config's own
     * launchArgs (its fresh extensions folder and user-data dir) around the stub, as test-electron would build them.
     */
    function launchThroughConfig(fake: FakeCode, args: readonly string[] | 'restricted-config', options: LaunchOptions = {}) {
      const { env, evaluations = 1, argv = ['--label', 'multi'], packed = true, loaderEnv, timeout = 60000 } = options;
      const launch = {
        command: fake.executable,
        args: args === 'restricted-config' ? null : args,
        tail: launchArgsWith([], STUB_HOST),
        env: env ?? null,
      };
      const body = [
        'const cp = require("child_process");',
        `const launch = ${JSON.stringify(launch)};`,
        packed ? `globalThis[Symbol.for(${JSON.stringify(PACKED_FLAG)})] = true;` : '',
        'const args = launch.args ?? [...configs.find((c) => c.label === "restricted").launchArgs, ...launch.tail];',
        'const options = { stdio: ["ignore", "pipe", "pipe"] };',
        'if (launch.env) { options.env = { ...process.env, ...launch.env }; }',
        'let child;',
        'const started = Date.now();',
        'try { child = cp.spawn(launch.command, args, options); } catch (error) { return { threw: String((error && error.message) || error), args, elapsedMs: Date.now() - started }; }',
        'const elapsedMs = Date.now() - started;',
        'child.stdout.on("data", (d) => process.stdout.write(d));',
        'child.stderr.on("data", (d) => process.stderr.write(d));',
        'const code = await new Promise((done) => { child.on("close", done); child.on("error", (e) => done("error: " + e.message)); });',
        'return { code, args, elapsedMs };',
      ].join('\n');
      const run = runConfig(argv, { body, evaluations, timeout, ...(loaderEnv === undefined ? {} : { env: loaderEnv }) });
      return { ...run, spawn: run.result as SpawnResult };
    }

    /** Checks that the wrapper refused a restricted launch for want of packing: it threw, and nothing ran. */
    function assertRefusedUnpacked(run: { spawn: SpawnResult }, fake: FakeCode): void {
      assert.ok(run.spawn.threw !== undefined, `spawn did not throw: ${JSON.stringify(run.spawn)}`);
      assert.match(run.spawn.threw, NOT_PACKED_MESSAGE, 'the error does not say the run did not pack and how to rerun');
      assert.deepEqual(fake.calls(), [], 'the CLI or VS Code ran although the run did not pack');
    }

    /** Lines of the run's output that name the trust flag, apart from the loader's own config dump. */
    function trustLines(run: { stdout: string; stderr: string }): string[] {
      return [...unmarkedLines(run.stdout), ...run.stderr.split('\n')].filter((l) => l.includes(TRUST_FLAG));
    }

    /** True for a CLI call that installs an extension. */
    function isInstall(call: FakeCall): boolean {
      return call.role === 'cli' && argValues(call.args, 'install-extension').length > 0;
    }

    function installCalls(fake: FakeCode): FakeCall[] {
      return fake.calls().filter(isInstall);
    }

    // The fake VS Code is a node script with a shebang, which Windows can't spawn without a shell.
    before(function () {
      if (process.platform === 'win32') {
        this.skip();
      }
    });

    it('HK-24 (63a7ee6): a launch with the stub as its development path first installs the .vsix with the CLI of the spawned VS Code', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const run = launchThroughConfig(fake, launchArgs(fake, STUB_HOST));
      assert.equal(run.spawn.threw, undefined, `spawn threw: ${run.spawn.threw}`);
      const calls = fake.calls();
      const install = calls.findIndex(isInstall);
      const launch = calls.findIndex((c) => c.role === 'launch');
      assert.ok(install >= 0, `the CLI ${fake.cli} was not called with --install-extension: ${JSON.stringify(calls)}`);
      assert.ok(launch >= 0, `VS Code was not launched: ${JSON.stringify(calls)}`);
      assert.ok(install < launch, `the install came after the launch: ${JSON.stringify(calls)}`);
    });

    it("HK-24 (63a7ee6): one install call gets the launch's --extensions-dir and --user-data-dir, both packed .vsix files (History Keeper and the canary) and --force", function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const args = launchArgs(fake, STUB_HOST);
      launchThroughConfig(fake, args);
      const installs = installCalls(fake);
      assert.equal(installs.length, 1, `expected one install: ${JSON.stringify(fake.calls())}`);
      const [install] = installs;
      assert.ok(install);
      // One of each: with the machine's own install reused, test-electron adds no default profile folders of its own.
      assert.deepEqual(argValues(install.args, 'extensions-dir').map((p) => path.resolve(p)), argValues(args, 'extensions-dir'), `install args: ${JSON.stringify(install.args)}`);
      assert.deepEqual(argValues(install.args, 'user-data-dir').map((p) => path.resolve(p)), [path.join(fake.dir, 'user data')], `install args: ${JSON.stringify(install.args)}`);
      assert.deepEqual(
        argValues(install.args, 'install-extension')
          .map((p) => path.resolve(ROOT, p))
          .sort(),
        [VSIX, CANARY_VSIX].sort(),
        `install args: ${JSON.stringify(install.args)}`,
      );
      assert.ok(install.args.includes('--force'), `install args: ${JSON.stringify(install.args)}`);
    });

    it('HK-24 (63a7ee6): the launch with the stub as its development path loses --disable-workspace-trust and nothing else', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const args = launchArgs(fake, STUB_HOST);
      launchThroughConfig(fake, args);
      const launches = fake.calls().filter((c) => c.role === 'launch');
      assert.equal(launches.length, 1, `expected one launch: ${JSON.stringify(fake.calls())}`);
      assert.deepEqual(launches[0]?.args, args.filter((a) => a !== TRUST_FLAG));
    });

    it('HK-24 (63a7ee6): the restricted launch prints one line naming the trust flag, so the CI log shows the window started untrusted', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const lines = trustLines(launchThroughConfig(fake, launchArgs(fake, STUB_HOST)));
      assert.equal(lines.length, 1, `expected one line naming ${TRUST_FLAG}, got ${JSON.stringify(lines)}`);
    });

    it("HK-24 (63a7ee6): the CLI's stdout never reaches the run's stdout", function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const run = launchThroughConfig(fake, launchArgs(fake, STUB_HOST));
      assert.equal(installCalls(fake).length, 1, 'setup: the CLI was not called');
      assert.ok(!run.stdout.includes(CLI_STDOUT), `the CLI's output landed on stdout:\n${run.stdout}`);
    });

    it('HK-24 (63a7ee6): the stub path is matched after resolving it, not as written', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const args = launchArgs(fake, path.join(STUB_HOST, '..', 'other', '..', 'restricted-host'));
      launchThroughConfig(fake, args);
      assert.equal(installCalls(fake).length, 1, `expected one install: ${JSON.stringify(fake.calls())}`);
      assert.deepEqual(fake.calls().find((c) => c.role === 'launch')?.args, args.filter((a) => a !== TRUST_FLAG));
    });

    it('HK-24 (63a7ee6): a failing install fails the launch with the CLI output and launches nothing', function () {
      this.timeout(60000);
      const fake = makeFakeCode({ installFails: true });
      const run = launchThroughConfig(fake, launchArgs(fake, STUB_HOST));
      assert.ok(run.spawn.threw !== undefined, `spawn did not throw: ${JSON.stringify(run.spawn)}`);
      assert.ok(run.spawn.threw.includes(INSTALL_FAILURE), `the error does not carry the CLI output: ${run.spawn.threw}`);
      assert.deepEqual(
        fake.calls().filter((c) => c.role === 'launch'),
        [],
        'VS Code was launched after the install failed',
      );
    });

    it('HK-24 (63a7ee6): the restricted launch passes the spawn options through, so the test env reaches VS Code', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const marker = randomEnvMarker();
      launchThroughConfig(fake, launchArgs(fake, STUB_HOST), { env: { HK_FAKE_ENV_MARKER: marker } });
      const launch = fake.calls().find((c) => c.role === 'launch');
      assert.ok(launch, `VS Code was not launched: ${JSON.stringify(fake.calls())}`);
      assert.equal(launch.envMarker, marker);
    });

    it('HK-24 (63a7ee6): with the config evaluated twice in one process, one restricted launch installs once and prints one line', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const run = launchThroughConfig(fake, launchArgs(fake, STUB_HOST), { evaluations: 2 });
      assert.equal(installCalls(fake).length, 1, `installs: ${JSON.stringify(fake.calls())}`);
      const lines = trustLines(run);
      assert.equal(lines.length, 1, `expected one line naming ${TRUST_FLAG}, got ${JSON.stringify(lines)}`);
    });

    // These three load without packing and leave the packed flag unset: the wrapper's refusal is for restricted launches only.
    it("HK-24 (63a7ee6): a launch with the repo's own development path installs nothing, keeps --disable-workspace-trust and prints nothing about it", function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const args = launchArgs(fake, ROOT);
      const run = launchThroughConfig(fake, args, { packed: false });
      assert.deepEqual(fake.calls(), [{ role: 'launch', args, envMarker: null }]);
      assert.deepEqual(trustLines(run), []);
    });

    it('HK-24 (63a7ee6): a development path that only starts with the stub path installs nothing and keeps --disable-workspace-trust', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const args = launchArgs(fake, `${STUB_HOST}-other`);
      launchThroughConfig(fake, args, { packed: false });
      assert.deepEqual(fake.calls(), [{ role: 'launch', args, envMarker: null }]);
    });

    it('HK-24 (63a7ee6): the unpacked package in .vscode-test/restricted/extension is no longer a restricted launch', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      // Where the earlier design unpacked the .vsix to run it as a development extension.
      const args = launchArgs(fake, path.join(PACKAGE_DIR, 'extension'));
      launchThroughConfig(fake, args, { packed: false });
      assert.deepEqual(fake.calls(), [{ role: 'launch', args, envMarker: null }]);
    });

    // The backstop: a gap in the label parsing can only cost time, never run a stale .vsix from an earlier load.
    it('HK-24 (63a7ee6): in a run that did not pack, a restricted launch throws saying so and how to rerun, installs nothing and launches nothing', function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const run = launchThroughConfig(fake, launchArgs(fake, STUB_HOST), { packed: false });
      assertRefusedUnpacked(run, fake);
    });

    // yargs reads `-bl restricted` as -b (bail) and -l restricted. The config may parse that and pack, or miss it and
    // refuse the launch; it must never install what an earlier load packed.
    it('HK-24 (63a7ee6): a run whose combined short flags end in l and name restricted (--label multi -bl restricted) packs, or refuses the restricted launch', function () {
      this.timeout(300000);
      const fake = makeFakeCode();
      const before = fileStamp(VSIX);
      const run = launchThroughConfig(fake, 'restricted-config', { argv: ['--label', 'multi', '-bl', 'restricted'], packed: false, timeout: 240000 });
      if (fileStamp(VSIX) !== before) {
        assert.equal(run.spawn.threw, undefined, `the run packed, yet spawn threw: ${run.spawn.threw}`);
        assert.equal(installCalls(fake).length, 1, `the run packed, yet installed nothing: ${JSON.stringify(fake.calls())}`);
      } else {
        assertRefusedUnpacked(run, fake);
      }
    });

    // No faked flag here: the flag a real packing load sets is the one the wrapper reads.
    it("HK-24 (63a7ee6): after a load that packs, a restricted launch with the config's own folders installs both packed .vsix files, then launches", function () {
      this.timeout(300000);
      const fake = makeFakeCode();
      const run = launchThroughConfig(fake, 'restricted-config', { argv: ['--label', 'restricted'], packed: false, timeout: 240000 });
      assert.equal(run.spawn.threw, undefined, `spawn threw: ${run.spawn.threw}`);
      const calls = fake.calls();
      const installIndex = calls.findIndex(isInstall);
      const launchIndex = calls.findIndex((c) => c.role === 'launch');
      assert.ok(installIndex >= 0 && launchIndex > installIndex, `expected an install, then a launch: ${JSON.stringify(calls)}`);
      const install = calls[installIndex];
      assert.ok(install);
      assert.deepEqual(
        argValues(install.args, 'install-extension')
          .map((p) => path.resolve(ROOT, p))
          .sort(),
        [VSIX, CANARY_VSIX].sort(),
      );
      assert.ok(existsSync(VSIX) && existsSync(CANARY_VSIX), 'the installed .vsix files are not on disk');
    });

    // The install goes only into an extensions-* folder directly under .vscode-test/restricted, never into the user's own profile.
    const PROFILE_CASES: ReadonlyArray<{ what: string; profile: (fake: FakeCode) => string[]; names: RegExp }> = [
      { what: 'no --extensions-dir', profile: (fake) => [`--user-data-dir=${path.join(fake.dir, 'user data')}`], names: /--extensions-dir/ },
      {
        what: 'an --extensions-dir outside .vscode-test/restricted',
        profile: (fake) => [`--extensions-dir=${path.join(fake.dir, 'extensions-elsewhere')}`, `--user-data-dir=${path.join(fake.dir, 'user data')}`],
        names: /--extensions-dir/,
      },
      {
        what: 'an --extensions-dir under .vscode-test/restricted not named extensions-*',
        profile: (fake) => [`--extensions-dir=${path.join(PACKAGE_DIR, 'hk-not-extensions')}`, `--user-data-dir=${path.join(fake.dir, 'user data')}`],
        names: /--extensions-dir/,
      },
      {
        what: 'an --extensions-dir nested inside an extensions-* folder',
        profile: (fake) => [`--extensions-dir=${path.join(packageExtensionsDir(), 'extensions-nested')}`, `--user-data-dir=${path.join(fake.dir, 'user data')}`],
        names: /--extensions-dir/,
      },
      {
        what: '.vscode-test/restricted itself as --extensions-dir',
        profile: (fake) => [`--extensions-dir=${PACKAGE_DIR}`, `--user-data-dir=${path.join(fake.dir, 'user data')}`],
        names: /--extensions-dir/,
      },
      { what: 'no --user-data-dir', profile: () => [`--extensions-dir=${packageExtensionsDir()}`], names: /--user-data-dir/ },
    ];

    for (const { what, profile, names } of PROFILE_CASES) {
      it(`HK-24 (63a7ee6): a restricted launch with ${what} throws naming the argument, installs nothing and launches nothing`, function () {
        this.timeout(60000);
        const fake = makeFakeCode();
        const run = launchThroughConfig(fake, launchArgsWith(profile(fake), STUB_HOST));
        assert.ok(run.spawn.threw !== undefined, `spawn did not throw: ${JSON.stringify(run.spawn)}`);
        assert.match(run.spawn.threw, names);
        assert.deepEqual(fake.calls(), [], 'the CLI or VS Code ran with that profile');
      });
    }

    // A CLI that hangs must not hang the run. The env var shortens the limit so the test needn't wait 120 s.
    it(`HK-24 (63a7ee6): an install that outlasts its time limit (${INSTALL_TIMEOUT_ENV}=1500) fails the launch with a message naming the limit, and launches nothing`, function () {
      this.timeout(90000);
      const fake = makeFakeCode({ installSleepsMs: 20000 });
      const run = launchThroughConfig(fake, launchArgs(fake, STUB_HOST), { loaderEnv: { [INSTALL_TIMEOUT_ENV]: '1500' } });
      assert.ok(run.spawn.threw !== undefined, `spawn did not throw: ${JSON.stringify(run.spawn)}`);
      assert.match(run.spawn.threw, /1500 ?ms|1\.5 ?s/, `the error does not name the limit: ${run.spawn.threw}`);
      assert.ok(run.spawn.elapsedMs < 15000, `spawn took ${run.spawn.elapsedMs} ms, so it waited for the CLI, not for the limit`);
      assert.deepEqual(
        fake.calls().filter((c) => c.role === 'launch'),
        [],
        'VS Code was launched after the install timed out',
      );
    });

    // The live path: test-electron's own runTests, given the restricted config the way test-cli hands it over, with a
    // fake VS Code in place of a download.
    it("HK-24 (63a7ee6): test-electron's runTests with the restricted config installs both .vsix files into the config's extensions folder, then launches without the trust flag", function () {
      this.timeout(60000);
      const fake = makeFakeCode();
      const marker = randomEnvMarker();
      const body = [
        // Stands in for packing, as in launchThroughConfig.
        `globalThis[Symbol.for(${JSON.stringify(PACKED_FLAG)})] = true;`,
        'const { runTests } = require("@vscode/test-electron/out/runTest.js");',
        'const configDir = path.dirname(configFile);',
        'const restricted = configs.find((c) => c.label === "restricted");',
        'const extensionDevelopmentPath = [restricted.extensionDevelopmentPath ?? configDir].flat().map((p) => path.resolve(configDir, p));',
        'const launchArgs = [...(restricted.launchArgs ?? []), path.resolve(configDir, restricted.workspaceFolder)];',
        'const code = await runTests({',
        '  ...restricted,',
        '  launchArgs,',
        '  reuseMachineInstall: undefined,',
        `  vscodeExecutablePath: ${JSON.stringify(fake.executable)},`,
        '  extensionDevelopmentPath,',
        '  extensionTestsPath: path.join(configDir, "hk-fake-runner.cjs"),',
        `  extensionTestsEnv: { HK_FAKE_ENV_MARKER: ${JSON.stringify(marker)} },`,
        '});',
        'return { code, launchArgs: restricted.launchArgs };',
      ].join('\n');
      const run = runConfig(['--label', 'multi'], { body, timeout: 60000 });
      const result = run.result as { code: number; launchArgs: string[] };
      assert.equal(result.code, 0, `runTests: ${JSON.stringify(result)}`);

      const calls = fake.calls();
      const installIndex = calls.findIndex(isInstall);
      const launchIndex = calls.findIndex((c) => c.role === 'launch');
      assert.ok(installIndex >= 0 && launchIndex > installIndex, `expected an install, then a launch: ${JSON.stringify(calls)}`);
      const install = calls[installIndex];
      const launch = calls[launchIndex];
      assert.ok(install && launch);

      const configExtensions = argValues(result.launchArgs, 'extensions-dir');
      const configUserData = argValues(result.launchArgs, 'user-data-dir');
      assert.equal(configExtensions.length, 1, `restricted launchArgs: ${JSON.stringify(result.launchArgs)}`);
      assert.deepEqual(argValues(install.args, 'extensions-dir'), configExtensions, `install args: ${JSON.stringify(install.args)}`);
      assert.deepEqual(argValues(install.args, 'user-data-dir'), configUserData, `install args: ${JSON.stringify(install.args)}`);
      assert.deepEqual(
        argValues(install.args, 'install-extension')
          .map((p) => path.resolve(ROOT, p))
          .sort(),
        [VSIX, CANARY_VSIX].sort(),
      );
      assert.ok(install.args.includes('--force'), `install args: ${JSON.stringify(install.args)}`);

      assert.deepEqual(launch.args.filter(disablesTrust), [], `launch args: ${JSON.stringify(launch.args)}`);
      assert.deepEqual(argValues(launch.args, 'extensions-dir'), configExtensions, `launch args: ${JSON.stringify(launch.args)}`);
      assert.deepEqual(argValues(launch.args, 'extensionDevelopmentPath'), [STUB_HOST], `launch args: ${JSON.stringify(launch.args)}`);
      assert.equal(launch.envMarker, marker, 'the test env did not reach the launch');
    });
  });
});

// VS Code applies `capabilities.untrustedWorkspaces` only to installed extensions, which the unit tests never start. This
// stands in for that gate here; the restricted integration run checks it in a real window. Since HK-79 the support is
// `limited` (four settings read only from the user), which still runs the extension in Restricted Mode.
describe('HK-24 (63a7ee6): the manifest declares Restricted Mode support', () => {
  it('HK-24 (63a7ee6): package.json sets capabilities.untrustedWorkspaces.supported to limited, standing in for the trust gate in unit tests', () => {
    const manifest = readManifest<{ capabilities?: { untrustedWorkspaces?: { supported?: unknown; restrictedConfigurations?: unknown } } }>(ROOT);
    assert.equal(manifest.capabilities?.untrustedWorkspaces?.supported, 'limited');
    assert.deepEqual(manifest.capabilities?.untrustedWorkspaces?.restrictedConfigurations, [
      'historyKeeper.daysLimit',
      'historyKeeper.maxVersionsPerFile',
      'historyKeeper.storage.maxSizeMB',
      'historyKeeper.storage.trimOrder',
    ]);
  });
});
