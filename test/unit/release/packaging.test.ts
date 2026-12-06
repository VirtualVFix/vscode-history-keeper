// Checks how the extension is built, tested and packaged: the test scripts start from an empty out/, the test
// windows get the shared user settings, every integration config runs on the version CI asks for, the bundled
// picomatch keeps its license notice, the .vsix holds the files it should, and the lockfile holds no dev tool
// inside a known advisory range.
import * as assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../..');

/** The parts of package.json these tests read. */
interface PackageJson {
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
}

/** The parts of package-lock.json (lockfileVersion 3) these tests read. */
interface PackageLock {
  packages: Record<string, { version?: string; link?: boolean }>;
}

function readJson<T>(relative: string): T {
  return JSON.parse(readFileSync(path.join(ROOT, relative), 'utf8')) as T;
}

/** A throwaway directory under the OS temp dir, removed after `body`. */
function withTempDir<T>(prefix: string, body: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The files the locked vsce would put in the .vsix, as paths inside its extension/ folder. `vsce ls` doesn't run vscode:prepublish, so it needs no bundle. */
function packagedFiles(): string[] {
  const vsce = path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
  const output = execFileSync(process.execPath, [vsce, 'ls'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  return output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

/** The `&&`-separated commands of a script, with `npm run <name>` replaced by that script's commands. */
function expandScript(scripts: Record<string, string>, name: string, seen: readonly string[] = []): string[] {
  const script = scripts[name];
  assert.ok(script !== undefined, `package.json has no ${name} script`);
  assert.ok(!seen.includes(name), `script loop through ${name}`);
  return script
    .split('&&')
    .map((s) => s.trim())
    .flatMap((command) => {
      const nested = /^npm run ([\w:.-]+)/.exec(command);
      return nested ? expandScript(scripts, nested[1] ?? '', [...seen, name]) : [command];
    });
}

// ---------------------------------------------------------------------------------------------

describe('HK-28: test scripts start from an empty out/', () => {
  /** True for a `node -e` command that removes out/ with fs.rmSync, recursive and forced. */
  function isClearOut(command: string): boolean {
    return (
      /^node (-e|--eval)\b/.test(command) &&
      /rmSync\(\s*['"`](\.\/)?out\/?['"`]/.test(command) &&
      /recursive\s*:\s*true/.test(command) &&
      /force\s*:\s*true/.test(command)
    );
  }

  function isTsc(command: string): boolean {
    return /^(npx )?tsc\b/.test(command);
  }

  for (const name of ['test:unit', 'test:integration']) {
    it(`HK-28: ${name} clears out/ with node -e and fs.rmSync before tsc`, () => {
      const commands = expandScript(readJson<PackageJson>('package.json').scripts, name);
      const clear = commands.findIndex(isClearOut);
      const tsc = commands.findIndex(isTsc);
      assert.ok(clear >= 0, `${name} has no node -e fs.rmSync('out', { recursive: true, force: true }): ${commands.join(' && ')}`);
      assert.ok(tsc >= 0, `${name} runs no tsc: ${commands.join(' && ')}`);
      assert.ok(clear < tsc, `${name} clears out/ after tsc: ${commands.join(' && ')}`);
    });

    it(`HK-28: the clearing command of ${name} removes a stale out/ and passes when out/ is gone`, () => {
      const commands = expandScript(readJson<PackageJson>('package.json').scripts, name);
      const clear = commands.find(isClearOut);
      assert.ok(clear, `${name} has no out/ clearing command`);
      withTempDir('history-keeper-clear-out-', (dir) => {
        const stale = path.join(dir, 'out', 'test', 'unit', 'renamed.test.js');
        mkdirSync(path.dirname(stale), { recursive: true });
        writeFileSync(stale, '// left over from a renamed test\n');
        writeFileSync(path.join(dir, 'keep.txt'), 'outside out/\n');
        execSync(clear, { cwd: dir, stdio: 'pipe' });
        assert.ok(!existsSync(path.join(dir, 'out')), 'out/ is still there');
        assert.ok(existsSync(path.join(dir, 'keep.txt')), 'the command removed a file outside out/');
        execSync(clear, { cwd: dir, stdio: 'pipe' });
      });
    });
  }
});

// ---------------------------------------------------------------------------------------------
// The harness: .vscode-test.mjs loaded the way vscode-test loads it, in a temp copy so the fixture copies it makes
// land there. Each config gets a fresh user-data dir under the OS temp dir, removed after the test.

/** One test-cli config as the harness exports it. */
interface HarnessConfig {
  label?: string;
  version?: string;
  launchArgs?: string[];
  useInstallation?: unknown;
}

/** Loads .vscode-test.mjs in a temp copy of the repo parts it touches and returns its configs. */
function loadHarness(dir: string): HarnessConfig[] {
  cpSync(path.join(ROOT, '.vscode-test.mjs'), path.join(dir, '.vscode-test.mjs'));
  cpSync(path.join(ROOT, 'test', 'fixtures', 'workspace'), path.join(dir, 'test', 'fixtures', 'workspace'), { recursive: true });
  // The stub development extension the restricted config runs the tests next to.
  cpSync(path.join(ROOT, 'test', 'fixtures', 'restricted-host'), path.join(dir, 'test', 'fixtures', 'restricted-host'), { recursive: true });
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const script = [
    'const { pathToFileURL } = await import("node:url");',
    'const mod = await import(pathToFileURL(process.argv[1]).href);',
    'const configs = await Promise.all([mod.default].flat());',
    'const tests = configs.flatMap((c) => (Array.isArray(c.tests) ? c.tests : [c]));',
    'console.log(JSON.stringify(tests.map((c) => ({ label: c.label, version: c.version, launchArgs: c.launchArgs, useInstallation: c.useInstallation }))));',
  ].join('\n');
  // --label multi: a run that names only other configs skips packaging the restricted config's .vsix, which the
  // temp copy (no package.json, no sources) couldn't do. Every config is still defined and returned.
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, path.join(dir, '.vscode-test.mjs'), '--label', 'multi'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30000,
  });
  return JSON.parse(output) as HarnessConfig[];
}

function userDataDir(config: HarnessConfig): string | undefined {
  const args = config.launchArgs ?? [];
  for (const [i, arg] of args.entries()) {
    if (arg.startsWith('--user-data-dir=')) {
      return arg.slice('--user-data-dir='.length);
    }
    if (arg === '--user-data-dir') {
      return args[i + 1];
    }
  }
  return undefined;
}

/** Loads the harness, hands its configs to `body`, then removes every user-data dir it made under the OS temp dir. */
function withHarness(body: (configs: HarnessConfig[]) => void): void {
  const dataDirs: string[] = [];
  try {
    withTempDir('history-keeper-harness-', (dir) => {
      const configs = loadHarness(dir);
      // Collected first, so the finally block removes every profile even when a check fails.
      for (const config of configs) {
        const dataDir = userDataDir(config);
        if (dataDir) {
          dataDirs.push(dataDir);
        }
      }
      body(configs);
    });
  } finally {
    for (const dataDir of dataDirs) {
      if (dataDir.startsWith(tmpdir())) {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  }
}

describe('Harness: test windows disable AI features', () => {
  it('Harness: every test config seeds "chat.disableAIFeatures": true in its user settings', function () {
    this.timeout(40000);
    withHarness((configs) => {
      assert.ok(configs.length >= 3, `expected the multi, single and empty configs, got ${configs.length}`);
      for (const config of configs) {
        const dataDir = userDataDir(config);
        assert.ok(dataDir, `${config.label}: no --user-data-dir in launchArgs`);
        const settingsFile = path.join(dataDir, 'User', 'settings.json');
        assert.ok(existsSync(settingsFile), `${config.label}: no ${settingsFile}`);
        const settings = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>;
        assert.equal(settings['chat.disableAIFeatures'], true, `${config.label}: settings ${JSON.stringify(settings)}`);
      }
    });
  });
});

describe('HK-27: every integration config runs on the version CI asks for', () => {
  it('HK-24 (63a7ee6): .vscode-test.mjs has the multi, single, empty and restricted configs', function () {
    this.timeout(40000);
    withHarness((configs) => {
      assert.deepEqual(configs.map((c) => c.label).sort(), ['empty', 'multi', 'restricted', 'single']);
    });
  });

  // --code-version replaces a config's `version`, but not an installed VS Code it points to.
  it('HK-27: no config is pinned to an installed VS Code, so --code-version reaches each one', function () {
    this.timeout(40000);
    withHarness((configs) => {
      for (const config of configs) {
        assert.equal(config.useInstallation, undefined, `${config.label}: useInstallation ${JSON.stringify(config.useInstallation)}`);
      }
    });
  });

  // npm appends the arguments after `--` to the script's last command, so CI's --code-version must land on vscode-test.
  it('HK-27: test:integration ends with a bare vscode-test, so the --code-version CI passes reaches it', () => {
    const commands = expandScript(readJson<PackageJson>('package.json').scripts, 'test:integration');
    assert.equal(commands[commands.length - 1], 'vscode-test', `test:integration: ${commands.join(' && ')}`);
  });
});

// ---------------------------------------------------------------------------------------------

// esbuild bundles src/extension.ts with only `vscode` left out, so every runtime dependency ships inside
// dist/extension.js and needs its license notice in the .vsix. Adding one fails here first.
describe('HK-21: bundled third-party code keeps its license notice', () => {
  const NOTICE = 'ThirdPartyNotices.txt';
  /** The one runtime dependency: esbuild bundles it into dist/extension.js. */
  const BUNDLED = ['picomatch'];

  /** Every `.ts` file under `dir`, as paths relative to ROOT. */
  function sourceFiles(dir: string): string[] {
    return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return sourceFiles(relative);
      }
      return entry.isFile() && entry.name.endsWith('.ts') ? [relative] : [];
    });
  }

  /**
   * The modules a source text loads: `import ... from`, `export ... from`, bare `import '...'`, `import('...')` and
   * `require('...')`. A dynamic `import()` or `require()` of anything but a plain string comes back as `<dynamic>`.
   */
  function loadedModules(source: string): string[] {
    const patterns = [
      /\bfrom\s*(['"])([^'"\n]+)\1/g,
      /\bimport\s*(['"])([^'"\n]+)\1/g,
      /\b(?:import|require)\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
    ];
    const modules = patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[2] ?? ''));
    const dynamic = [...source.matchAll(/\b(?:import|require)\s*\(\s*(?!['"`][^'"`\n$]*['"`]\s*\))/g)];
    return [...modules, ...dynamic.map(() => '<dynamic>')];
  }

  /** Relative paths, the `vscode` API the editor provides, and Node builtins with the `node:` prefix. */
  function isAllowedModule(name: string): boolean {
    return name.startsWith('./') || name.startsWith('../') || name === 'vscode' || name.startsWith('node:');
  }

  function readNotice(): string {
    const file = path.join(ROOT, NOTICE);
    assert.ok(existsSync(file), `${NOTICE} is missing at the repo root`);
    return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  }

  /** The license text a runtime dependency ships in node_modules. */
  function dependencyLicense(name: string): string {
    const dir = path.join(ROOT, 'node_modules', name);
    const file = readdirSync(dir).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
    assert.ok(file, `node_modules/${name} has no license file`);
    return readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
  }

  it('HK-21: runtime dependencies are only picomatch', () => {
    // If this changes, the notice must cover the new package too.
    assert.deepEqual(Object.keys(readJson<PackageJson>('package.json').dependencies ?? {}), BUNDLED);
  });

  it('HK-21: the import scan flags every way a source can load a package', () => {
    const sample = [
      "import * as vscode from 'vscode';",
      "import { readFile } from 'node:fs/promises';",
      "import type { HistoryVersion } from '../model';",
      "export { store } from './store';",
      'import {',
      '  padStart,',
      "} from 'left-pad';",
      "import 'side-effect';",
      "export * from 'reexported';",
      "const lazy = await import('lazy-package');",
      "const legacy = require(\"legacy-package\");",
      "import eq = require('equals-require');",
      'const anything = require(moduleName);',
      'const templated = await import(`./${name}`);',
    ].join('\n');
    const flagged = loadedModules(sample).filter((name) => !isAllowedModule(name));
    assert.deepEqual(flagged.sort(), ['<dynamic>', '<dynamic>', 'equals-require', 'lazy-package', 'left-pad', 'legacy-package', 'reexported', 'side-effect']);
  });

  it('HK-21: src loads no package but the runtime dependencies, apart from relative paths, vscode and node: builtins', () => {
    const files = sourceFiles('src');
    assert.ok(files.length > 0, 'src holds no .ts files');
    const found = new Set<string>();
    let vscodeImports = 0;
    for (const file of files) {
      for (const name of loadedModules(readFileSync(path.join(ROOT, file), 'utf8'))) {
        if (name === 'vscode') {
          vscodeImports++;
        }
        if (!isAllowedModule(name)) {
          found.add(name);
        }
      }
    }
    assert.ok(vscodeImports > 0, 'the scan found no vscode import, so it reads the sources wrong');
    // Every other module esbuild would bundle must be a runtime dependency, and each dependency must be used.
    assert.deepEqual([...found].sort(), [...BUNDLED].sort());
  });

  it('HK-21: the .vsix ships LICENSE and ThirdPartyNotices.txt', function () {
    this.timeout(90000);
    const files = packagedFiles();
    assert.ok(files.includes('LICENSE'), `packaged: ${files.join(', ')}`);
    assert.ok(files.includes(NOTICE), `packaged: ${files.join(', ')}`);
  });

  for (const name of BUNDLED) {
    it(`HK-21: the notice holds the copyright line of ${name}`, () => {
      const copyright = dependencyLicense(name)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^copyright\b/i.test(l));
      assert.ok(copyright.length > 0, `no copyright line in ${name}'s license`);
      const notice = readNotice().split('\n').map((l) => l.trim());
      for (const line of copyright) {
        assert.ok(notice.includes(line), `${NOTICE} lacks the line ${JSON.stringify(line)}`);
      }
    });

    it(`HK-21: the notice holds the MIT permission text of ${name} word for word`, () => {
      const license = dependencyLicense(name);
      const start = license.indexOf('Permission is hereby granted');
      assert.ok(start >= 0, `${name}'s license has no permission text`);
      const permission = license.slice(start).trim();
      assert.ok(readNotice().includes(permission), `${NOTICE} lacks ${name}'s permission and disclaimer text`);
    });

    it(`HK-21: the notice names the locked version of ${name}`, () => {
      const version = readJson<PackageLock>('package-lock.json').packages[`node_modules/${name}`]?.version;
      assert.ok(version, `${name} is not in package-lock.json`);
      const escaped = `${name} ${version}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(' ', '[^\\n]*?');
      assert.match(readNotice(), new RegExp(escaped), `${NOTICE} names no ${name} ${version}`);
    });
  }
});

// ---------------------------------------------------------------------------------------------

describe('The .vsix file list', () => {
  const WITHOUT_ICON = ['CHANGELOG.md', 'LICENSE', 'README.md', 'ThirdPartyNotices.txt', 'package.json'];

  it('ships only dist/, package.json, README.md, CHANGELOG.md, LICENSE, ThirdPartyNotices.txt, the icon and the activity bar icon', function () {
    this.timeout(90000);
    const files = packagedFiles();
    for (const required of WITHOUT_ICON) {
      assert.ok(files.includes(required), `packaged: ${files.join(', ')}`);
    }
    // dist/extension.js is there only after a bundle, so it isn't required, but nothing else may ship.
    const extra = files.filter(
      (f) => !WITHOUT_ICON.includes(f) && f !== 'images/icon.png' && f !== 'images/activitybar.svg' && f !== 'dist/extension.js',
    );
    assert.deepEqual(extra, [], 'the .vsix would ship files outside the list');
  });

  it('ships images/activitybar.svg, the activity bar icon', function () {
    this.timeout(90000);
    const files = packagedFiles();
    assert.ok(files.includes('images/activitybar.svg'), `packaged: ${files.join(', ')}`);
  });

  it('keeps scripts/, release-notes.md and release-asset.json out of the .vsix', function () {
    this.timeout(90000);
    // The release workflow writes release-notes.md and release-asset.json into the repo root, next to scripts/.
    withTempDir('history-keeper-vsix-files-', (dir) => {
      cpSync(path.join(ROOT, '.vscodeignore'), path.join(dir, '.vscodeignore'));
      cpSync(path.join(ROOT, 'LICENSE'), path.join(dir, 'LICENSE'));
      const pkg = { name: 'sample', version: '1.0.0', publisher: 'sample', engines: { vscode: '^1.81.0' } };
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
      for (const file of ['README.md', 'CHANGELOG.md', 'ThirdPartyNotices.txt', 'release-notes.md', 'release-asset.json']) {
        writeFileSync(path.join(dir, file), 'x\n');
      }
      mkdirSync(path.join(dir, 'scripts'));
      writeFileSync(path.join(dir, 'scripts', 'release-github.mjs'), '// x\n');
      const vsce = path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
      const output = execFileSync(process.execPath, [vsce, 'ls', '--no-dependencies'], { cwd: dir, encoding: 'utf8', timeout: 60000 });
      const files = output.split('\n').map((l) => l.trim()).filter((l) => l !== '');
      assert.deepEqual(files.sort(), ['CHANGELOG.md', 'LICENSE', 'README.md', 'ThirdPartyNotices.txt', 'package.json']);
    });
  });

  it('leaves out every file .vscodeignore does not name, such as a stray local file', function () {
    this.timeout(90000);
    // vsce reads no git ignores, so an untracked file in the checkout ships unless .vscodeignore keeps it out.
    withTempDir('history-keeper-vsix-stray-', (dir) => {
      cpSync(path.join(ROOT, '.vscodeignore'), path.join(dir, '.vscodeignore'));
      cpSync(path.join(ROOT, 'LICENSE'), path.join(dir, 'LICENSE'));
      const pkg = { name: 'sample', version: '1.0.0', publisher: 'sample', engines: { vscode: '^1.81.0' }, icon: 'images/icon.png' };
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
      const shipped = ['README.md', 'CHANGELOG.md', 'ThirdPartyNotices.txt', 'dist/extension.js', 'images/activitybar.svg', 'images/icon.png'];
      const stray = ['notes.txt', '.claude/settings.local.json', '.env', 'dist/extension.js.map', 'dist/other.js', 'images/icon.svg', 'src/extension.ts', 'docs/x.md'];
      for (const file of [...shipped, ...stray]) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), 'x\n');
      }
      const vsce = path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
      const output = execFileSync(process.execPath, [vsce, 'ls', '--no-dependencies'], { cwd: dir, encoding: 'utf8', timeout: 60000 });
      const files = output.split('\n').map((l) => l.trim()).filter((l) => l !== '');
      assert.deepEqual(files.sort(), [
        'CHANGELOG.md',
        'LICENSE',
        'README.md',
        'ThirdPartyNotices.txt',
        'dist/extension.js',
        'images/activitybar.svg',
        'images/icon.png',
        'package.json',
      ]);
    });
  });

  it('is an allowlist: .vscodeignore leaves out everything, then names each shipped file', () => {
    const lines = readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    assert.equal(lines[0], '**');
    assert.deepEqual(lines.slice(1).sort(), [
      '!CHANGELOG.md',
      '!LICENSE',
      '!README.md',
      '!ThirdPartyNotices.txt',
      '!dist/extension.js',
      '!images/activitybar.svg',
      '!images/icon.png',
      '!package.json',
    ]);
  });

  // Fails until images/icon.png is added and package.json points to it.
  it('ships images/icon.png as the icon', function () {
    this.timeout(90000);
    assert.equal(readJson<{ icon?: string }>('package.json').icon, 'images/icon.png');
    assert.ok(existsSync(path.join(ROOT, 'images', 'icon.png')), 'images/icon.png is missing');
    assert.ok(packagedFiles().includes('images/icon.png'), 'extension/images/icon.png is not in the .vsix');
  });
});

// ---------------------------------------------------------------------------------------------

describe('Advisories: no locked dev tool inside a known advisory range', () => {
  /** A numeric x.y.z version; a prerelease sorts before its release. */
  type Version = [number, number, number, string];

  function parseVersion(text: string): Version {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text.trim());
    assert.ok(match, `not a version: ${text}`);
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''];
  }

  /** Negative when a < b, zero when equal, positive when a > b. */
  function compare(a: string, b: string): number {
    const x = parseVersion(a);
    const y = parseVersion(b);
    for (let i = 0; i < 3; i++) {
      const diff = (x[i] as number) - (y[i] as number);
      if (diff !== 0) {
        return diff;
      }
    }
    if (x[3] === y[3]) {
      return 0;
    }
    if (x[3] === '') {
      return 1;
    }
    if (y[3] === '') {
      return -1;
    }
    return x[3] < y[3] ? -1 : 1;
  }

  /** One advisory's vulnerable range, as npm audit reports it. Bounds left out are open. */
  interface Advisory {
    ghsa: string;
    name: string;
    /** Lowest affected version, inclusive. */
    introduced?: string;
    /** First fixed version, exclusive upper bound. */
    fixed?: string;
    /** Highest affected version, inclusive upper bound. */
    lastAffected?: string;
  }

  /** The ranges `npm audit --json` reported on 2026-12-05 for the dev tools our plugins lock. */
  const ADVISORIES: Advisory[] = [
    { ghsa: 'GHSA-5c6j-r48x-rmvq', name: 'serialize-javascript', lastAffected: '7.0.2' },
    { ghsa: 'GHSA-qj8w-gfj5-8c6v', name: 'serialize-javascript', introduced: '5.0.0', fixed: '7.0.5' },
    { ghsa: 'GHSA-m5mm-p8h7-m29v', name: 'serialize-javascript', fixed: '7.1.3' },
    { ghsa: 'GHSA-73rr-hh4g-fpgx', name: 'diff', introduced: '6.0.0', fixed: '8.0.3' },
    { ghsa: 'GHSA-3g3m-2fjr-6pw4', name: 'glob', introduced: '9.0.0', fixed: '13.0.7' },
    { ghsa: 'GHSA-qxr8-q827-836c', name: 'glob', introduced: '13.0.5', lastAffected: '14.0.5' },
  ];

  function affected(advisory: Advisory, version: string): boolean {
    if (advisory.introduced !== undefined && compare(version, advisory.introduced) < 0) {
      return false;
    }
    if (advisory.fixed !== undefined && compare(version, advisory.fixed) >= 0) {
      return false;
    }
    if (advisory.lastAffected !== undefined && compare(version, advisory.lastAffected) > 0) {
      return false;
    }
    return true;
  }

  /** Every locked copy of `name`: its lockfile path and version. */
  function lockedCopies(name: string): Array<{ at: string; version: string }> {
    const lock = readJson<PackageLock>('package-lock.json');
    return Object.entries(lock.packages)
      .filter(([at, entry]) => (at === `node_modules/${name}` || at.endsWith(`/node_modules/${name}`)) && !entry.link)
      .map(([at, entry]) => ({ at, version: entry.version ?? '' }));
  }

  describe('the range check itself', () => {
    it('Advisories: a version on an exclusive fixed bound is outside the range', () => {
      assert.equal(affected({ ghsa: 'x', name: 'p', introduced: '6.0.0', fixed: '8.0.3' }, '8.0.3'), false);
    });

    it('Advisories: a version on an inclusive last-affected bound is inside the range', () => {
      assert.equal(affected({ ghsa: 'x', name: 'p', introduced: '13.0.5', lastAffected: '14.0.5' }, '14.0.5'), true);
    });

    it('Advisories: a version below the introduced bound is outside the range', () => {
      assert.equal(affected({ ghsa: 'x', name: 'p', introduced: '9.0.0', fixed: '13.0.7' }, '8.1.0'), false);
    });

    it('Advisories: a prerelease of the fixed version is still inside the range', () => {
      assert.equal(affected({ ghsa: 'x', name: 'p', fixed: '7.0.5' }, '7.0.5-rc.1'), true);
    });

    it('Advisories: versions compare by number, not as text', () => {
      assert.ok(compare('13.0.10', '13.0.7') > 0);
      assert.ok(compare('9.0.0', '10.0.0') < 0);
    });
  });

  for (const advisory of ADVISORIES) {
    const range = [
      advisory.introduced === undefined ? '' : `>=${advisory.introduced}`,
      advisory.fixed === undefined ? '' : `<${advisory.fixed}`,
      advisory.lastAffected === undefined ? '' : `<=${advisory.lastAffected}`,
    ]
      .filter((p) => p !== '')
      .join(' ');

    it(`Advisories: no locked ${advisory.name} in ${advisory.ghsa} (${range})`, () => {
      const copies = lockedCopies(advisory.name);
      const hits = copies.filter((c) => affected(advisory, c.version));
      assert.deepEqual(
        hits.map((h) => `${h.at}@${h.version}`),
        [],
        `${advisory.name} copies in the lockfile: ${copies.map((c) => `${c.at}@${c.version}`).join(', ')}`,
      );
    });
  }
});
